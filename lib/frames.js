'use strict';
// The encrypted layer of a bundle.
//
// Bundle = MAGIC | u32 headerLen | header JSON | frames…
// Frame  = u32 ctLen | u8 flags | ciphertext | 16-byte GCM tag
//   Each frame has its own nonce (random prefix + frame counter) and its counter and flags are
//   authenticated, so frames can't be reordered, dropped or spliced. flags bit 0 marks the final
//   frame, so a cut-off bundle is detected. The header isn't authenticated directly, but any change
//   to it changes the key or the nonces, so frame 0 fails.
// Plaintext of a frame = u8 method | payload, method 0 = stored, 1 = zstd. Frames are compressed
// independently, several at once on the libuv thread pool; frames that don't shrink are stored.

const crypto = require('crypto');
const zlib = require('zlib');
const { Transform } = require('stream');
const { CcmoveError, fail } = require('./util');

const VERSION = 2;
const MAGIC = Buffer.from('CCMOVE01');
const CHUNK = 4 * 1024 * 1024;
const SMALL_FILE = CHUNK; // pack reads files up to this size whole; unpack writes them through its pool
const MAX_FRAME = CHUNK + 1024 * 1024; // a stored frame is CHUNK + 1 byte; zstd never grows it by 1 MB
const SCRYPT = { N: 1 << 17, r: 8, p: 1 };
const SCRYPT_MAXMEM = 512 * 1024 * 1024;
const COMPRESS_PARALLEL = 4;
const STORED = 0, ZSTD = 1;

function newHeader() {
  return { v: VERSION, kdf: 'scrypt', ...SCRYPT, salt: crypto.randomBytes(16).toString('base64'),
    prefix: crypto.randomBytes(4).toString('base64'), comp: 'zstd' };
}

// Only our own key settings are accepted: a bundle can't ask for a key derivation that runs for hours.
function deriveKey(pass, hdr) {
  if (hdr.kdf !== 'scrypt' || hdr.N !== SCRYPT.N || hdr.r !== SCRYPT.r || hdr.p !== SCRYPT.p) fail('this bundle uses key settings ccmove does not support');
  return new Promise((res, rej) => crypto.scrypt(pass, Buffer.from(hdr.salt, 'base64'), 32,
    { ...SCRYPT, maxmem: SCRYPT_MAXMEM }, (e, k) => (e ? rej(e) : res(k))));
}
function nonceFor(prefix, n) { const b = Buffer.alloc(12); prefix.copy(b, 0); b.writeBigUInt64BE(BigInt(n), 4); return b; }
function aadFor(n, flags) { const b = Buffer.alloc(9); b.writeBigUInt64BE(BigInt(n)); b[8] = flags; return b; }

const ZSTD_FAST = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } };
const PROBES = 64, PROBE = 1024;

// True for data that is already compressed (zip, video, images): small samples from all over the frame
// don't shrink. Checking them costs a fraction of compressing the whole frame to find that out.
// A few samples of ordinary text among them shrink the lot enough, and then the frame is compressed.
// The samples are spread by the golden ratio, not evenly: even steps can fall in line with a run of
// same-sized files and land on the packed ones every time.
function looksPacked(data) {
  if (data.length < CHUNK) return false;
  const room = data.length - PROBE;
  const sample = Buffer.concat(Array.from({ length: PROBES }, (_, i) => { const at = Math.floor(((i * 0.6180339887) % 1) * room); return data.subarray(at, at + PROBE); }));
  return zlib.zstdCompressSync(sample, ZSTD_FAST).length >= sample.length * 0.99;
}

function compressFrame(data) {
  const stored = () => Buffer.concat([Buffer.from([STORED]), data]);
  if (!data.length || looksPacked(data)) return Promise.resolve(stored());
  return new Promise((resolve, reject) => {
    zlib.zstdCompress(data, ZSTD_FAST, (err, out) => {
      if (err) return reject(err);
      resolve(out.length < data.length * 0.95 ? Buffer.concat([Buffer.from([ZSTD]), out]) : stored());
    });
  });
}

function decompressFrame(pt) {
  if (pt[0] === STORED) return pt.subarray(1);
  if (pt[0] === ZSTD) return zlib.zstdDecompressSync(pt.subarray(1));
  fail('unknown compression in bundle');
}

class Encryptor extends Transform {
  constructor(key, hdr) {
    super();
    this.key = key;
    this.prefix = Buffer.from(hdr.prefix, 'base64');
    this.n = 0;
    this.queue = []; // frames being compressed, in order
    this.bufs = []; this.len = 0;
    const h = Buffer.from(JSON.stringify(hdr));
    const l = Buffer.alloc(4); l.writeUInt32BE(h.length);
    this.push(Buffer.concat([MAGIC, l, h]));
  }

  frame(data, final) {
    const flags = final ? 1 : 0;
    const c = crypto.createCipheriv('aes-256-gcm', this.key, nonceFor(this.prefix, this.n));
    c.setAAD(aadFor(this.n, flags));
    const ct = Buffer.concat([c.update(data), c.final()]);
    const h = Buffer.alloc(5); h.writeUInt32BE(ct.length); h[4] = flags;
    this.n++;
    this.push(Buffer.concat([h, ct, c.getAuthTag()]));
  }

  enqueue(data) {
    const p = compressFrame(data);
    p.catch(() => {}); // awaited in order by drainTo; this only silences the early-rejection warning
    this.queue.push(p);
  }

  async drainTo(n) { while (this.queue.length > n) this.frame(await this.queue.shift(), false); }

  _transform(chunk, _enc, cb) {
    this.bufs.push(chunk); this.len += chunk.length;
    if (this.len >= CHUNK) {
      const all = Buffer.concat(this.bufs);
      let off = 0;
      while (all.length - off >= CHUNK) { this.enqueue(all.subarray(off, off + CHUNK)); off += CHUNK; }
      const rest = all.subarray(off);
      this.bufs = rest.length ? [rest] : []; this.len = rest.length;
    }
    if (this.queue.length >= COMPRESS_PARALLEL) this.drainTo(COMPRESS_PARALLEL - 1).then(() => cb(), cb);
    else cb();
  }

  _flush(cb) {
    this.drainTo(0)
      .then(() => compressFrame(Buffer.concat(this.bufs)))
      .then((last) => { this.frame(last, true); cb(); }, cb);
  }
}

class Decryptor extends Transform {
  constructor(pass) { super(); this.pass = pass; this.buf = Buffer.alloc(0); this.key = null; this.n = 0; this.final = false; }

  async readHeader() {
    if (!this.buf.subarray(0, 8).equals(MAGIC)) fail('not a ccmove bundle');
    const hl = this.buf.readUInt32BE(8);
    if (hl > 64 * 1024) fail('not a ccmove bundle');
    if (this.buf.length < 12 + hl) return false;
    const hdr = JSON.parse(this.buf.subarray(12, 12 + hl).toString());
    if (hdr.v !== VERSION) fail(hdr.v < VERSION ? 'this bundle was made by an older ccmove. Pack it again with this version' : 'this bundle was made by a newer ccmove. Copy the newer ccmove to this PC');
    if (hdr.comp !== 'zstd') fail('this bundle was packed on an older Node without zstd. Pack it again with Node 22.15 or newer');
    this.prefix = Buffer.from(hdr.prefix, 'base64');
    this.key = await deriveKey(this.pass, hdr);
    this.buf = this.buf.subarray(12 + hl);
    return true;
  }

  async _transform(chunk, _enc, cb) {
    try {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      if (!this.key && (this.buf.length < 12 || !(await this.readHeader()))) return cb();
      while (this.buf.length >= 5) {
        const ctLen = this.buf.readUInt32BE(0), flags = this.buf[4];
        if (ctLen > MAX_FRAME || flags > 1) fail(`bundle damaged at frame ${this.n}`);
        if (this.buf.length < 5 + ctLen + 16) break;
        if (this.final) fail('data after the final frame');
        const d = crypto.createDecipheriv('aes-256-gcm', this.key, nonceFor(this.prefix, this.n));
        d.setAAD(aadFor(this.n, flags));
        d.setAuthTag(this.buf.subarray(5 + ctLen, 5 + ctLen + 16));
        let pt;
        try { pt = Buffer.concat([d.update(this.buf.subarray(5, 5 + ctLen)), d.final()]); }
        catch { fail(this.n === 0 ? 'wrong passphrase (or damaged bundle)' : `bundle damaged at frame ${this.n}`); }
        this.n++;
        if (flags & 1) this.final = true;
        this.buf = this.buf.subarray(5 + ctLen + 16);
        const out = decompressFrame(pt);
        if (out.length) this.push(out);
      }
      cb();
    } catch (e) { cb(e); }
  }

  _flush(cb) { cb(this.final && !this.buf.length ? null : new CcmoveError('bundle is incomplete (cut off during copy or download?)')); }
}

module.exports = { VERSION, CHUNK, SMALL_FILE, newHeader, deriveKey, looksPacked, Encryptor, Decryptor };
