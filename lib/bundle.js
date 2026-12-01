'use strict';
// The bundle file (one .ccm, or .ccm.001, .002, … pieces) and the record stream inside the encryption.
//
// Record = u8 type | u32 metaLen | meta JSON | body
//   'M' manifest   'J' JSON blob (.claude.json parts, user env vars)
//   'D' empty dir  'F' file       'E' end
// File body = (u32 n | n bytes)* | u32 0 | u8 status (0 = ok, 1 = read failed: discard the file)

const fs = require('fs');
const fsp = fs.promises;
const { Writable, Readable } = require('stream');
const { fail, writeFully } = require('./util');

// The kinds of 'J' records.
const JSON_KIND = { claudeJson: 'claudejson', env: 'env' };

const partName = (base, i) => `${base}.${String(i).padStart(3, '0')}`;

// The files a bundle is made of: the .ccm itself, or its numbered pieces.
// A path ending in .001 means the split bundle it starts.
const baseName = (p) => p.replace(/\.001$/i, '');

function bundleParts(p) {
  p = baseName(p);
  if (fs.existsSync(p)) return [p];
  const parts = [];
  for (let i = 1; fs.existsSync(partName(p, i)); i++) parts.push(partName(p, i));
  return parts;
}
const bundleExists = (p) => bundleParts(p).length > 0;
function removeBundle(p) { for (const f of bundleParts(p)) fs.rmSync(f, { force: true }); }

function openBundle(p) {
  p = baseName(p);
  if (fs.existsSync(p) && fs.existsSync(partName(p, 1))) fail(`both ${p} and ${partName(p, 1)} are here, so it isn't clear which bundle to read. Move the old one away and try again`);
  const parts = bundleParts(p);
  if (!parts.length) fail('bundle not found: ' + p);
  return Readable.from((async function* () {
    for (const part of parts) for await (const c of fs.createReadStream(part, { highWaterMark: 1 << 20 })) yield c;
  })());
}

// Writes one file, or pieces of partSize bytes for FAT32 sticks. Writes are async so reading
// and compressing keep going while the disk works.
class SplitWriter extends Writable {
  constructor(base, partSize) {
    super({ highWaterMark: 16 << 20 });
    Object.assign(this, { base, partSize, part: 0, fh: null, inPart: 0, total: 0 });
  }

  async openNext() {
    if (this.fh) await this.fh.close();
    this.part++;
    this.fh = await fsp.open(this.partSize ? partName(this.base, this.part) : this.base, 'w');
    this.inPart = 0;
  }

  async writeAll(chunk) {
    let off = 0;
    while (off < chunk.length) {
      if (!this.fh || (this.partSize && this.inPart >= this.partSize)) await this.openNext();
      const n = Math.min(this.partSize ? this.partSize - this.inPart : chunk.length - off, chunk.length - off);
      await writeFully(this.fh, chunk, off, n);
      off += n; this.inPart += n; this.total += n;
    }
  }

  _write(chunk, _enc, cb) { this.writeAll(chunk).then(() => cb(), cb); }

  _final(cb) {
    (async () => { if (!this.fh) await this.openNext(); await this.fh.close(); })().then(() => cb(), cb);
  }

  _destroy(err, cb) { if (this.fh) this.fh.close().then(() => cb(err), () => cb(err)); else cb(err); }
}

// ---------------------------------------------------------------- writing records

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

function record(type, meta) {
  const m = Buffer.from(JSON.stringify(meta));
  const h = Buffer.alloc(5); h[0] = type.charCodeAt(0); h.writeUInt32BE(m.length, 1);
  return Buffer.concat([h, m]);
}

const fileStart = (meta) => record('F', meta);
const fileChunk = (data) => Buffer.concat([u32(data.length), data]); // data must be non-empty
const fileEnd = (ok) => Buffer.concat([u32(0), Buffer.from([ok ? 0 : 1])]);

// A whole small file as one buffer. Pieces stay under the frame size.
function fileRecord(meta, data, pieceSize) {
  const parts = [fileStart(meta)];
  for (let off = 0; off < data.length; off += pieceSize) parts.push(fileChunk(data.subarray(off, off + pieceSize)));
  parts.push(fileEnd(true));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- reading records

class ByteReader {
  constructor(stream) { this.it = stream[Symbol.asyncIterator](); this.bufs = []; this.len = 0; }
  async read(n) {
    while (this.len < n) {
      const { value, done } = await this.it.next();
      if (done) fail('unexpected end of bundle data');
      this.bufs.push(value); this.len += value.length;
    }
    const all = this.bufs.length === 1 ? this.bufs[0] : Buffer.concat(this.bufs);
    this.bufs = all.length > n ? [all.subarray(n)] : []; this.len = all.length - n;
    return all.subarray(0, n);
  }
  async u32() { return (await this.read(4)).readUInt32BE(0); }
}

// Yields { type, meta, chunks(), end() } until the 'E' record. For files, read the body with
// `for await (const c of r.chunks())`, then `await r.end()` returns true if the file was read fully
// when it was packed. A body nobody reads is skipped automatically.
async function* readRecords(stream) {
  const rd = new ByteReader(stream);
  for (;;) {
    const type = String.fromCharCode((await rd.read(1))[0]);
    const meta = JSON.parse((await rd.read(await rd.u32())).toString());
    if (type === 'E') return;
    if (!'MJDF'.includes(type)) fail('bad record in bundle: ' + type);
    let bodyDone = type !== 'F', ok = true;
    const r = {
      type, meta,
      async *chunks() {
        while (!bodyDone) {
          const n = await rd.u32();
          if (!n) { bodyDone = true; ok = (await rd.read(1))[0] === 0; return; }
          yield await rd.read(n);
        }
      },
      async end() { for await (const _ of r.chunks()); return ok; },
    };
    yield r;
    await r.end();
  }
}

module.exports = {
  JSON_KIND, baseName, partName, bundleParts, bundleExists, removeBundle, openBundle, SplitWriter,
  record, fileStart, fileChunk, fileEnd, fileRecord, readRecords,
};
