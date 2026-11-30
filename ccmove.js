#!/usr/bin/env node
// ccmove: move Claude Code sessions, project folders and secrets to another Windows PC.
// Zero dependencies. Node 18+.
'use strict';
// More libuv threads so file opens, reads and frame compression can overlap.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '12';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const http = require('http');
const { pipeline, Transform, Writable, Readable } = require('stream');
const { once } = require('events');
const { spawnSync } = require('child_process');
const { StringDecoder } = require('string_decoder');

const VERSION = 2;
const MAGIC = Buffer.from('CCMOVE01');
const CHUNK = 4 * 1024 * 1024;
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 512 * 1024 * 1024 };

// Folders never worth moving: dependencies and build output, rebuilt on the new PC.
const EXCLUDE_DIRS = new Set([
  'node_modules', '.vs', '.vite', '.next', '.nuxt', '.turbo', '.parcel-cache', '.svelte-kit',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.venv', 'venv',
  '.angular', '.cache',
]);
// Only skipped when the parent folder holds a .NET project file.
const DOTNET_OUTPUT = new Set(['bin', 'obj']);

// Machine-local state inside ~/.claude that must not travel.
const CLAUDE_SKIP_TOP = new Set([
  'daemon', 'session-env', 'shell-snapshots', 'telemetry', 'cache', 'state', 'sessions',
  'backups', 'ide', 'statsig', 'chrome', '.credentials.json',
]);

// Home-folder secrets and tool config, relative to the user profile.
const HOME_EXTRAS = [
  '.ssh', '.gitconfig', '.git-credentials', '.npmrc', '.yarnrc', '.yarnrc.yml', '.cloudflared',
  '.wrangler', '.aws', '.kube', '.docker/config.json', '.netrc', '.pypirc', '.android/debug.keystore',
  '.config/gh', '.config/git',
];
// Relative to %APPDATA%.
const APPDATA_EXTRAS = ['Microsoft/UserSecrets', 'GitHub CLI', 'npm/etc', 'Claude/claude-code-sessions'];

const ENV_SKIP = new Set(['path', 'temp', 'tmp', 'onedrive', 'onedriveconsumer', 'onedrivecommercial',
  'chocolateylastpathupdate']);

const SECRET_RE = /(^\.env($|\.)|\.pem$|\.key$|\.pfx$|\.p12$|\.jks$|\.keystore$|^secrets\.json$|^credentials|^id_(rsa|ed25519|ecdsa)|\.ppk$|\.ovpn$|^service-account.*\.json$)/i;

// ---------------------------------------------------------------- helpers

const log = (...a) => console.log(...a);
const warn = (...a) => console.error('! ' + a.join(' '));
function die(msg) { console.error('ccmove: ' + msg); process.exit(1); }

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + ' ' + u[i];
}

function parseArgs(argv) {
  const out = { _: [], map: [], root: [], skipRoot: [], exclude: [] };
  const multi = new Set(['map', 'root', 'skip-root', 'exclude']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    let [k, v] = a.slice(2).split(/=(.*)/s);
    const flagOnly = ['dry-run', 'include-credentials', 'no-projects', 'no-secrets', 'no-claude', 'force',
      'apply-env', 'yes', 'help', 'no-env', 'json', 'no-open'];
    if (v === undefined && !flagOnly.includes(k)) v = argv[++i];
    if (v === undefined) v = true;
    const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (multi.has(k)) out[key].push(v); else out[key] = v;
  }
  return out;
}

function parseSize(s) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(String(s).trim());
  if (!m) die('bad size: ' + s);
  return Math.floor(parseFloat(m[1]) * 1024 ** ' kmgt'.indexOf((m[2] || ' ').toLowerCase()));
}

const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
const lc = (p) => norm(p).toLowerCase();
function isUnder(child, parent) {
  const c = lc(child), p = lc(parent);
  return c === p || c.startsWith(p + '\\');
}
function trueCase(p) { try { return fs.realpathSync.native(p); } catch { return p; } }

// Claude Code names a project folder by replacing every non-alphanumeric char with '-'.
const encodeProject = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

function askHidden(q) {
  if (process.env.CCMOVE_PASSPHRASE) return Promise.resolve(process.env.CCMOVE_PASSPHRASE);
  if (!process.stdin.isTTY) die('no terminal to ask for the passphrase (or set CCMOVE_PASSPHRASE)');
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(q);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let s = '';
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', on); };
    function on(chunk) {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') { done(); process.stdout.write('\n'); return resolve(s); }
        if (c === '\u0003') { done(); process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') { s = s.slice(0, -1); continue; }
        s += c;
      }
    }
    stdin.on('data', on);
  });
}

function ask(q) {
  return new Promise((resolve) => {
    process.stdout.write(q);
    process.stdin.resume(); process.stdin.setEncoding('utf8');
    process.stdin.once('data', (d) => { process.stdin.pause(); resolve(String(d).trim()); });
  });
}

function claudeRunning() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq claude.exe', '/NH'], { encoding: 'utf8' });
  return /claude\.exe/i.test(r.stdout || '');
}

// ---------------------------------------------------------------- environment

function sourceEnv(args) {
  const home = norm(args.home || os.homedir());
  return {
    home,
    claude: norm(args.claudeDir || path.join(home, '.claude')),
    claudeJson: path.join(home, '.claude.json'),
    appdata: norm(args.appdata || process.env.APPDATA || path.join(home, 'AppData', 'Roaming')),
  };
}

// Real project paths come from .claude.json keys and the cwd fields in transcripts:
// the folder-name encoding under ~/.claude/projects is lossy.
function discoverRoots(env) {
  const found = new Map();
  const add = (p, why) => {
    if (!p || typeof p !== 'string') return;
    p = p.replace(/\//g, '\\');
    if (/^[a-z]:$/i.test(p)) p += '\\';
    if (!path.isAbsolute(p)) return;
    const k = lc(p);
    if (!found.has(k)) found.set(k, { path: norm(p), why });
  };
  try {
    const j = JSON.parse(fs.readFileSync(env.claudeJson, 'utf8'));
    for (const k of Object.keys(j.projects || {})) add(k, '.claude.json');
  } catch {}
  const projDir = path.join(env.claude, 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(projDir); } catch {}
  for (const d of dirs) {
    let files = [];
    try { files = fs.readdirSync(path.join(projDir, d)).filter((f) => f.endsWith('.jsonl')); } catch {}
    for (const f of files) {
      try {
        const fd = fs.openSync(path.join(projDir, d, f), 'r');
        const buf = Buffer.alloc(256 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
        const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buf.subarray(0, n).toString('utf8'));
        if (m) add(JSON.parse('"' + m[1] + '"'), 'session');
      } catch {}
    }
  }
  const rejected = [];
  let roots = [];
  const tmp = os.tmpdir();
  for (const r of found.values()) {
    const p = r.path;
    let why = null;
    if (!fs.existsSync(p)) why = 'missing';
    else if (lc(p) === lc(env.home)) why = 'whole home folder';
    else if (/^[a-z]:\\?$/i.test(p)) why = 'whole drive';
    else if (isUnder(p, process.env.SystemRoot || 'C:\\Windows')) why = 'system folder';
    else if (isUnder(p, tmp) || isUnder(p, path.join(env.home, 'AppData'))) why = 'temp/AppData';
    else if (/\\onedrive(\\|$| - )/i.test(p)) why = 'OneDrive (syncs itself; reading would download cloud files)';
    if (why) rejected.push({ path: p, why }); else roots.push(trueCase(p));
  }
  // Keep only outermost roots.
  roots.sort((a, b) => a.length - b.length);
  const kept = [];
  for (const r of roots) if (!kept.some((k) => isUnder(r, k))) kept.push(r);
  return { roots: kept, rejected };
}

function resolveRoots(env, args) {
  let { roots, rejected } = discoverRoots(env);
  if (args.root.length) roots = args.root.map((r) => trueCase(norm(r)));
  roots = roots.filter((r) => !args.skipRoot.some((s) => lc(s) === lc(r)));
  rejected = rejected.filter((x) => !roots.some((r) => lc(r) === lc(x.path)));
  return { roots, rejected };
}

function readUserEnv() {
  if (process.platform !== 'win32') return {};
  const r = spawnSync('reg', ['query', 'HKCU\\Environment'], { encoding: 'utf8' });
  const out = {};
  for (const line of (r.stdout || '').split(/\r?\n/)) {
    const m = /^\s{4}(\S.*?)\s{4}(REG_SZ|REG_EXPAND_SZ)\s{4}(.*)$/.exec(line);
    if (m && !ENV_SKIP.has(m[1].toLowerCase())) out[m[1]] = { type: m[2], value: m[3] };
  }
  return out;
}

// ---------------------------------------------------------------- walking

// Yields { abs, rel, size, mtimeMs } for every file to pack under base.
// Never follows symlinks or junctions.
async function* walk(base, opts, stats, rel = '') {
  const dir = rel ? path.join(base, rel) : base;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { stats.errors.push(`${dir}: ${e.code || e.message}`); return; }
  if (!entries.length && rel) { yield { dir: true, abs: dir, rel }; return; }
  const hasDotnetProj = entries.some((e) => e.isFile() && /\.(cs|fs|vb)proj$/i.test(e.name));
  // Decide what to keep from names alone, then lstat the keepers 16 at a time: on Windows each
  // lstat opens the file, and antivirus makes that slow enough that doing them one by one dominates.
  const keep = [];
  for (const e of entries) {
    const r = rel ? rel + '\\' + e.name : e.name;
    const abs = path.join(base, r);
    if (opts.skipTop && !rel && opts.skipTop.has(e.name)) continue;
    if (opts.skip && opts.skip.has(abs.toLowerCase())) continue;
    if (e.isSymbolicLink()) { stats.links.push(abs); continue; }
    if (e.isDirectory()) {
      const nm = e.name.toLowerCase();
      if (opts.excludeDirs && (opts.excludeDirs.has(nm) || (hasDotnetProj && DOTNET_OUTPUT.has(nm)))) { stats.excluded.push(abs); continue; }
      keep.push({ e, r, abs, isDir: true });
    } else if (e.isFile()) {
      if (/\.ccm(\.\d{3})?$/i.test(e.name) || /\.ccmove-tmp$/.test(e.name)) continue;
      if (opts.skipFile && opts.skipFile(abs)) continue;
      keep.push({ e, r, abs, isDir: false });
    }
  }
  const stat = await mapLimit(keep, 16, (k) => fsp.lstat(k.abs).then((st) => st, (err) => err));
  for (let i = 0; i < keep.length; i++) {
    const k = keep[i], st = stat[i];
    if (st instanceof Error) { if (!k.isDir) stats.errors.push(`${k.abs}: ${st.code}`); continue; }
    if (st.isSymbolicLink()) { stats.links.push(k.abs); continue; }
    if (k.isDir) yield* walk(base, opts, stats, k.r);
    else yield { abs: k.abs, rel: k.r, size: st.size, mtimeMs: st.mtimeMs };
  }
}

// Runs fn over items with at most `limit` in flight; results keep input order.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Every source area, in order. Each area: { area, base, opts }.
function planAreas(env, args, roots) {
  const areas = [];
  const skip = args.selection ? new Set(args.selection.skip.map((p) => norm(p).toLowerCase())) : null;
  if (!args.noClaude) {
    const skipTop = new Set(CLAUDE_SKIP_TOP);
    if (args.includeCredentials) skipTop.delete('.credentials.json');
    for (const n of fs.existsSync(env.claude) ? fs.readdirSync(env.claude) : []) if (n.startsWith('.last-')) skipTop.add(n);
    areas.push({ area: 'claude', base: env.claude, opts: { skipTop, skip } });
  }
  if (!args.noSecrets) {
    for (const x of HOME_EXTRAS) {
      const p = path.join(env.home, x);
      if (fs.existsSync(p)) areas.push({ area: 'home', base: env.home, only: x.replace(/\//g, '\\'), opts: { skip } });
    }
    for (const x of APPDATA_EXTRAS) {
      const p = path.join(env.appdata, x);
      if (fs.existsSync(p)) areas.push({ area: 'appdata', base: env.appdata, only: x.replace(/\//g, '\\'), opts: { skip } });
    }
  }
  if (!args.noProjects) {
    const excludeDirs = new Set(EXCLUDE_DIRS);
    for (const x of args.exclude) excludeDirs.add(String(x).toLowerCase());
    for (const r of roots) areas.push({ area: 'project', base: r, opts: { excludeDirs, skip } });
  }
  return areas;
}

async function* walkArea(a, stats) {
  if (!a.only) { yield* walk(a.base, a.opts, stats); return; }
  const abs = path.join(a.base, a.only);
  if (a.opts.skip && a.opts.skip.has(abs.toLowerCase())) return;
  let st; try { st = await fsp.lstat(abs); } catch { return; }
  if (st.isSymbolicLink()) { stats.links.push(abs); return; }
  if (st.isFile()) { yield { abs, rel: a.only, size: st.size, mtimeMs: st.mtimeMs }; return; }
  for await (const f of walk(abs, a.opts, stats)) yield { ...f, rel: a.only + '\\' + f.rel };
}

// ---------------------------------------------------------------- crypto framing
// Bundle = MAGIC | u32 headerLen | header JSON | frames...
// Frame  = u32 ctLen | u8 flags | ciphertext | 16-byte GCM tag
// Each frame has its own nonce (prefix + counter) and is authenticated before use.
// flags bit 0 = final frame, so a cut-off bundle is detected.
// Plaintext of a frame = u8 method | payload. Method 0 stored as-is, 1 zstd, 2 raw deflate.
// Each 4 MB frame is compressed on its own, several at once on the libuv thread pool;
// frames that don't shrink (photos, video, zips, git packs) are stored as-is.

const HAS_ZSTD = typeof zlib.zstdCompress === 'function';
const COMP_IN_FLIGHT = 4;

function deriveKey(pass, hdr) {
  return new Promise((res, rej) => crypto.scrypt(pass, Buffer.from(hdr.salt, 'base64'), 32,
    { N: hdr.N, r: hdr.r, p: hdr.p, maxmem: SCRYPT.maxmem }, (e, k) => (e ? rej(e) : res(k))));
}
function nonceFor(prefix, n) { const b = Buffer.alloc(12); prefix.copy(b, 0); b.writeBigUInt64BE(BigInt(n), 4); return b; }
function aadFor(n, flags) { const b = Buffer.alloc(9); b.writeBigUInt64BE(BigInt(n)); b[8] = flags; return b; }

function compressFrame(data, mode) {
  const stored = () => Buffer.concat([Buffer.from([0]), data]);
  if (mode === 'none' || !data.length) return Promise.resolve(stored());
  return new Promise((resolve, reject) => {
    const method = mode === 'zstd' ? 1 : 2;
    const done = (err, out) => {
      if (err) return reject(err);
      resolve(out.length < data.length * 0.95 ? Buffer.concat([Buffer.from([method]), out]) : stored());
    };
    if (method === 1) zlib.zstdCompress(data, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } }, done);
    else zlib.deflateRaw(data, { level: 1 }, done);
  });
}

function decompressFrame(pt) {
  const m = pt[0], body = pt.subarray(1);
  if (m === 0) return body;
  if (m === 1) {
    if (!HAS_ZSTD) throw new Error('this bundle needs Node 22.15 or newer to open. Update Node on this PC (nodejs.org) and try again');
    return zlib.zstdDecompressSync(body);
  }
  if (m === 2) return zlib.inflateRawSync(body);
  throw new Error('unknown compression in bundle');
}

class Encryptor extends Transform {
  constructor(key, hdr) {
    super();
    this.key = key; this.prefix = Buffer.from(hdr.prefix, 'base64'); this.n = 0;
    this.mode = hdr.comp; this.queue = [];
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
    const p = compressFrame(data, this.mode);
    p.catch(() => {}); // awaited in order below; avoid an unhandled-rejection warning meanwhile
    this.queue.push(p);
  }
  async drainTo(n) { while (this.queue.length > n) this.frame(await this.queue.shift(), false); }
  _transform(chunk, _e, cb) {
    this.bufs.push(chunk); this.len += chunk.length;
    if (this.len >= CHUNK) {
      const all = Buffer.concat(this.bufs);
      let off = 0;
      while (all.length - off >= CHUNK) { this.enqueue(all.subarray(off, off + CHUNK)); off += CHUNK; }
      const rest = all.subarray(off); this.bufs = rest.length ? [rest] : []; this.len = rest.length;
    }
    if (this.queue.length >= COMP_IN_FLIGHT) this.drainTo(COMP_IN_FLIGHT - 1).then(() => cb(), cb);
    else cb();
  }
  _flush(cb) {
    this.drainTo(0)
      .then(() => compressFrame(Buffer.concat(this.bufs), this.mode))
      .then((last) => { this.frame(last, true); cb(); }, cb);
  }
}

class Decryptor extends Transform {
  constructor(pass) { super(); this.pass = pass; this.buf = Buffer.alloc(0); this.key = null; this.n = 0; this.final = false; }
  async _transform(chunk, _e, cb) {
    try {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      if (!this.key) {
        if (this.buf.length < 12) return cb();
        if (!this.buf.subarray(0, 8).equals(MAGIC)) throw new Error('not a ccmove bundle');
        const hl = this.buf.readUInt32BE(8);
        if (this.buf.length < 12 + hl) return cb();
        this.hdr = JSON.parse(this.buf.subarray(12, 12 + hl).toString());
        if (this.hdr.v !== VERSION) throw new Error(this.hdr.v < VERSION ? 'this bundle was made by an older ccmove. Pack it again with this version' : 'this bundle was made by a newer ccmove. Copy the newer ccmove to this PC');
        if (this.hdr.comp === 'zstd' && !HAS_ZSTD) throw new Error('this bundle needs Node 22.15 or newer to open. Update Node on this PC (nodejs.org) and try again');
        this.prefix = Buffer.from(this.hdr.prefix, 'base64');
        this.key = await deriveKey(this.pass, this.hdr);
        this.buf = this.buf.subarray(12 + hl);
      }
      while (this.buf.length >= 5) {
        const ctLen = this.buf.readUInt32BE(0), flags = this.buf[4];
        if (this.buf.length < 5 + ctLen + 16) break;
        if (this.final) throw new Error('data after the final frame');
        const ct = this.buf.subarray(5, 5 + ctLen), tag = this.buf.subarray(5 + ctLen, 5 + ctLen + 16);
        const d = crypto.createDecipheriv('aes-256-gcm', this.key, nonceFor(this.prefix, this.n));
        d.setAAD(aadFor(this.n, flags)); d.setAuthTag(tag);
        let pt;
        try { pt = Buffer.concat([d.update(ct), d.final()]); }
        catch { throw new Error(this.n === 0 ? 'wrong passphrase (or damaged bundle)' : `bundle damaged at frame ${this.n}`); }
        this.n++; if (flags & 1) this.final = true;
        this.buf = this.buf.subarray(5 + ctLen + 16);
        const out = decompressFrame(pt);
        if (out.length) this.push(out);
      }
      cb();
    } catch (e) { cb(e); }
  }
  _flush(cb) { cb(this.final && !this.buf.length ? null : new Error('bundle is incomplete (cut off during copy or download?)')); }
}

// Writes one file, or .001/.002/... parts of partSize bytes for FAT32 sticks. Writes are async
// so reading and compressing keep going while the disk works.
class SplitWriter extends Writable {
  constructor(base, partSize) { super({ highWaterMark: 16 << 20 }); this.base = base; this.partSize = partSize; this.part = 0; this.fh = null; this.inPart = 0; this.total = 0; }
  async openNext() {
    if (this.fh) await this.fh.close();
    this.part++;
    const p = this.partSize ? `${this.base}.${String(this.part).padStart(3, '0')}` : this.base;
    this.fh = await fsp.open(p, 'w'); this.inPart = 0;
  }
  _write(chunk, _e, cb) {
    (async () => {
      let off = 0;
      while (off < chunk.length) {
        if (!this.fh || (this.partSize && this.inPart >= this.partSize)) await this.openNext();
        const room = this.partSize ? this.partSize - this.inPart : chunk.length - off;
        const n = Math.min(room, chunk.length - off);
        await this.fh.write(chunk, off, n);
        off += n; this.inPart += n; this.total += n;
      }
    })().then(() => cb(), cb);
  }
  _final(cb) { (async () => { if (!this.fh) await this.openNext(); await this.fh.close(); })().then(() => cb(), cb); }
}

function bundleParts(p) {
  if (fs.existsSync(p)) return [p];
  const parts = [];
  for (let i = 1; fs.existsSync(`${p}.${String(i).padStart(3, '0')}`); i++) parts.push(`${p}.${String(i).padStart(3, '0')}`);
  if (!parts.length) die('bundle not found: ' + p);
  return parts;
}
function openBundle(p) {
  const parts = bundleParts(p);
  return Readable.from((async function* () { for (const part of parts) for await (const c of fs.createReadStream(part, { highWaterMark: 1 << 20 })) yield c; })());
}

// ---------------------------------------------------------------- record stream
// Record: u8 type | u32 metaLen | meta JSON | [file body]
//   'M' manifest, 'J' json blob, 'F' file, 'E' end.
// File body: (u32 n | n bytes)* | u32 0 | u8 status (0 ok, 1 read failed: discard)

function rec(type, meta) {
  const m = Buffer.from(JSON.stringify(meta));
  const h = Buffer.alloc(5); h[0] = type.charCodeAt(0); h.writeUInt32BE(m.length, 1);
  return Buffer.concat([h, m]);
}
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }

class ByteReader {
  constructor(stream) { this.it = stream[Symbol.asyncIterator](); this.bufs = []; this.len = 0; }
  async read(n) {
    while (this.len < n) {
      const { value, done } = await this.it.next();
      if (done) throw new Error('unexpected end of bundle data');
      this.bufs.push(value); this.len += value.length;
    }
    const all = this.bufs.length === 1 ? this.bufs[0] : Buffer.concat(this.bufs);
    const out = all.subarray(0, n), rest = all.subarray(n);
    this.bufs = rest.length ? [rest] : []; this.len = rest.length;
    return out;
  }
  async u32() { return (await this.read(4)).readUInt32BE(0); }
}

// ---------------------------------------------------------------- inventory

function cmdInventory(args) {
  const env = sourceEnv(args);
  const { roots, rejected } = resolveRoots(env, args);
  log('Claude Code data');
  log('  ' + env.claude);
  log('  ' + env.claudeJson + (fs.existsSync(env.claudeJson) ? '' : '  (missing)'));
  log('\nProject folders that will be packed (from your Claude sessions):');
  for (const r of roots) log('  + ' + r);
  if (rejected.length) {
    log('\nSeen in sessions but left out (add with --root PATH):');
    for (const r of rejected) log(`  - ${r.path}  [${r.why}]`);
  }
  log('\nSecrets and tool config found (paths only):');
  for (const x of HOME_EXTRAS) { const p = path.join(env.home, x); if (fs.existsSync(p)) log('  + ' + p); }
  for (const x of APPDATA_EXTRAS) { const p = path.join(env.appdata, x); if (fs.existsSync(p)) log('  + ' + p); }
  const cj = (() => { try { return JSON.parse(fs.readFileSync(env.claudeJson, 'utf8')); } catch { return {}; } })();
  const mcp = Object.keys(cj.mcpServers || {});
  if (mcp.length) log('  + MCP servers in .claude.json: ' + mcp.join(', '));
  const ev = Object.keys(readUserEnv());
  if (ev.length) log('  + user environment variables: ' + ev.join(', '));
  log('  ' + (fs.existsSync(path.join(env.claude, '.credentials.json')) ? '~ Claude login (.credentials.json): left out unless --include-credentials' : ''));
  log('\nCannot be moved (Windows locks them to this PC). Sign in again on the new PC:');
  log('  - Claude Code: run `claude`, then /login');
  log('  - Git for Windows credential manager: signs in on your first push');
  log('  - GitHub CLI if it stores its token in the keyring: gh auth login');
  log('  - Azure / az, Docker Desktop, VS Code Settings Sync, browser sign-ins');
  log('  - MCP servers that use OAuth (claude.ai connectors re-link from your account)');
}

// ---------------------------------------------------------------- pack

async function cmdPack(args) {
  const out = args._[1];
  const dry = !!args.dryRun;
  if (!out && !dry) die('usage: ccmove pack <bundle.ccm> [--dry-run] [--split 3900M] ...');
  const env = sourceEnv(args);
  const { roots, rejected } = resolveRoots(env, args);
  if (dry && args.json) return scanJson(env, planAreas(env, args, roots), roots, rejected);
  if (args.select) {
    try { args.selection = JSON.parse(fs.readFileSync(args.select, 'utf8')); } catch (e) { die('cannot read selection file: ' + e.message); }
    args.selection.skip = args.selection.skip || [];
    if (args.selection.includeCredentials) args.includeCredentials = true;
  }
  const areas = planAreas(env, args, roots);
  const outAbs = out ? lc(out) : null;

  if (dry) return dryRun(env, areas, roots, rejected, args);

  if (fs.existsSync(out) || fs.existsSync(out + '.001')) die('bundle already exists: ' + out);
  const pass = await askHidden('Passphrase for the bundle: ');
  if (pass.length < 10) die('use a passphrase of at least 10 characters');
  if (!process.env.CCMOVE_PASSPHRASE && (await askHidden('Repeat passphrase: ')) !== pass) die('passphrases differ');

  const hdr = { v: VERSION, kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: crypto.randomBytes(16).toString('base64'), prefix: crypto.randomBytes(4).toString('base64'), comp: HAS_ZSTD ? 'zstd' : 'deflate' };
  const key = await deriveKey(pass, hdr);

  // Profiling switches: CCMOVE_PROF=1 prints a timing breakdown; CCMOVE_BENCH=discard (no output file), nocomp.
  const bench = new Set(String(process.env.CCMOVE_BENCH || '').split(',').filter(Boolean));
  const prof = { walk: 0, wait: 0, big: 0, drain: 0, puts: 0 };
  const hr = () => Number(process.hrtime.bigint()) / 1e6;
  if (bench.has('nocomp')) hdr.comp = 'none';
  const enc = new Encryptor(key, hdr);
  const writer = bench.has('discard') ? Object.assign(new Writable({ write(c, e, cb) { this.total += c.length; cb(); } }), { total: 0, part: 1 }) : new SplitWriter(out, args.split ? parseSize(args.split) : 0);
  const done = new Promise((res, rej) => pipeline(enc, writer, (e) => (e ? rej(e) : res())));
  let failed = null; done.catch((e) => { failed = e; });
  const put = async (b) => { if (failed) throw failed; prof.puts++; if (!enc.write(b)) { const t = hr(); await once(enc, 'drain'); prof.drain += hr() - t; } };

  if (claudeRunning()) warn('Claude Code is running. Sessions that are open right now are copied as they stand.');

  await put(rec('M', { v: VERSION, created: new Date().toISOString(), host: os.hostname(), user: os.userInfo().username,
    home: env.home, claude: env.claude, appdata: env.appdata, roots }));
  if (!args.noClaude) try {
    const cj = JSON.parse(fs.readFileSync(env.claudeJson, 'utf8'));
    await put(rec('J', { kind: 'claudejson', data: { projects: cj.projects || {}, mcpServers: cj.mcpServers || {}, githubRepoPaths: cj.githubRepoPaths || {} } }));
  } catch {}
  if (!args.noSecrets && !args.noEnv) {
    let ev = readUserEnv();
    const keep = args.selection && Array.isArray(args.selection.env) ? new Set(args.selection.env) : null;
    if (keep) ev = Object.fromEntries(Object.entries(ev).filter(([k]) => keep.has(k)));
    await put(rec('J', { kind: 'env', data: ev }));
  }

  // Small files are read several at a time ahead of where we are, so the per-file open cost
  // (antivirus scanning each file on first open) overlaps instead of adding up. Records still go
  // into the bundle in walk order. Big files stream through one reused buffer.
  const SMALL = 4 << 20, AHEAD_FILES = 48, AHEAD_BYTES = 96 << 20;
  const bigBuf = Buffer.allocUnsafe(CHUNK);
  const readSmall = async (abs) => {
    let fh;
    try { fh = await fsp.open(abs, 'r'); } catch (e) { return { openErr: e.code || e.message }; }
    try { return { data: await fh.readFile() }; } // reads to EOF, so files that grew are complete
    catch (e) { return { readErr: e.code || e.message }; }
    finally { await fh.close().catch(() => {}); }
  };
  const stats = { files: 0, bytes: 0, errors: [], links: [], excluded: [], secrets: [] };
  const t0 = Date.now(); let lastTick = 0;
  const tick = () => {
    if (Date.now() - lastTick > 1000) {
      lastTick = Date.now();
      process.stdout.write(`\r  ${stats.files} files, ${fmtBytes(stats.bytes)} read, ${fmtBytes(writer.total)} written   `);
    }
  };
  const fileMeta = (a, f) => rec('F', { a: a.area, b: a.area === 'project' ? a.base : undefined, p: f.rel.replace(/\\/g, '/'), m: f.mtimeMs, s: f.size });
  const counted = (f, n) => { stats.files++; stats.bytes += n; if (SECRET_RE.test(path.basename(f.abs))) stats.secrets.push(f.abs); };

  for (const a of areas) {
    const it = walkArea(a, stats)[Symbol.asyncIterator]();
    const win = []; let ahead = 0, walking = true;
    const fill = async () => {
      while (walking && win.length < AHEAD_FILES && ahead < AHEAD_BYTES) {
        const tw = hr(); const nx = await it.next(); prof.walk += hr() - tw;
        if (nx.done) { walking = false; break; }
        const f = nx.value;
        if (outAbs && lc(f.abs).startsWith(outAbs)) continue;
        if (f.dir || f.size > SMALL) { win.push({ f }); continue; }
        ahead += f.size;
        win.push({ f, p: readSmall(f.abs) });
      }
    };
    await fill();
    while (win.length) {
      const { f, p } = win.shift();
      if (f.dir) { await put(rec('D', { a: a.area, b: a.area === 'project' ? a.base : undefined, p: f.rel.replace(/\\/g, '/') })); await fill(); continue; }
      if (p) {
        const tw = hr(); const r = await p; prof.wait += hr() - tw;
        ahead -= f.size;
        if (r.openErr) { stats.errors.push(`${f.abs}: ${r.openErr}`); await fill(); continue; }
        if (r.readErr) {
          stats.errors.push(`${f.abs}: ${r.readErr}`);
          await put(Buffer.concat([fileMeta(a, f), u32(0), Buffer.from([1])]));
        } else {
          const parts = [fileMeta(a, f)];
          for (let off = 0; off < r.data.length; off += CHUNK) {
            const piece = r.data.subarray(off, off + CHUNK);
            parts.push(u32(piece.length), piece);
          }
          parts.push(u32(0), Buffer.from([0]));
          await put(Buffer.concat(parts));
          counted(f, r.data.length);
        }
        tick(); await fill(); continue;
      }
      // Big file: stream it. Read until EOF rather than trusting the stat size: open session files keep growing.
      let fh;
      try { fh = await fsp.open(f.abs, 'r'); } catch (e) { stats.errors.push(`${f.abs}: ${e.code}`); await fill(); continue; }
      await put(fileMeta(a, f));
      let status = 0, pos = 0;
      try {
        for (;;) {
          const tb = hr();
          const { bytesRead } = await fh.read(bigBuf, 0, bigBuf.length, pos);
          prof.big += hr() - tb;
          if (!bytesRead) break;
          pos += bytesRead;
          await put(Buffer.concat([u32(bytesRead), bigBuf.subarray(0, bytesRead)])); // copies, so bigBuf is free to reuse
          tick();
        }
      } catch (e) { status = 1; stats.errors.push(`${f.abs}: ${e.code || e.message}`); }
      await fh.close().catch(() => {});
      await put(Buffer.concat([u32(0), Buffer.from([status])]));
      if (!status) counted(f, pos);
      await fill();
    }
  }
  await put(rec('E', {}));
  const tf = hr();
  enc.end();
  await done;
  if (process.env.CCMOVE_PROF) {
    const secs = (Date.now() - t0) / 1000;
    const r = (k) => (prof[k] / 1000).toFixed(1) + 's';
    process.stderr.write(`\nPROF ${[...bench].join('+') || 'normal'}: total ${secs.toFixed(1)}s, ${(stats.bytes / 2 ** 20 / secs).toFixed(0)} MB/s, ${(stats.files / secs).toFixed(0)} files/s, ` +
      `out ${(writer.total / 2 ** 20).toFixed(0)} MB | walk ${r('walk')} small-wait ${r('wait')} big-read ${r('big')} drain ${r('drain')} final-flush ${((hr() - tf) / 1000).toFixed(1)}s puts ${prof.puts}\n`);
  }
  process.stdout.write('\n');
  log(`Packed ${stats.files} files (${fmtBytes(stats.bytes)}) into ${fmtBytes(writer.total)} in ${Math.round((Date.now() - t0) / 1000)}s`);
  log(writer.part > 1 || args.split ? `Parts: ${out}.001 to .${String(writer.part).padStart(3, '0')}` : `Bundle: ${path.resolve(out)}`);
  report(stats);
}

function report(stats) {
  if (stats.secrets.length) log(`Secret-looking files included: ${stats.secrets.length} (see --dry-run for the list)`);
  if (stats.links.length) log(`Skipped ${stats.links.length} symlinks/junctions (recreate by hand if you need them):`), stats.links.slice(0, 20).forEach((l) => log('  ' + l));
  if (stats.errors.length) {
    warn(`${stats.errors.length} files could not be read (locked or in use) and were left out:`);
    stats.errors.slice(0, 30).forEach((e) => log('  ' + e));
    if (stats.errors.length > 30) log(`  ...and ${stats.errors.length - 30} more`);
  }
}

async function dryRun(env, areas, roots, rejected, args) {
  log('Dry run: nothing is written.\n');
  log('Project folders:'); roots.forEach((r) => log('  + ' + r));
  if (rejected.length) { log('Left out (add with --root PATH):'); rejected.forEach((r) => log(`  - ${r.path}  [${r.why}]`)); }
  const stats = { files: 0, bytes: 0, errors: [], links: [], excluded: [], secrets: [] };
  const bySub = new Map(), byArea = new Map();
  let lastTick = 0;
  for (const a of areas) {
    for await (const f of walkArea(a, stats)) {
      if (f.dir) continue;
      stats.files++; stats.bytes += f.size;
      byArea.set(a.area, (byArea.get(a.area) || 0) + f.size);
      const parts = f.rel.split('\\');
      const key = path.join(a.base, parts.slice(0, Math.min(parts.length - 1, a.area === 'claude' ? 3 : 1)).join('\\'));
      bySub.set(key, (bySub.get(key) || 0) + f.size);
      if (SECRET_RE.test(path.basename(f.abs))) stats.secrets.push(f.abs);
      if (Date.now() - lastTick > 1000) { lastTick = Date.now(); process.stdout.write(`\r  scanning... ${stats.files} files, ${fmtBytes(stats.bytes)}   `); }
    }
  }
  process.stdout.write('\r' + ' '.repeat(60) + '\r');
  log(`\nTotal: ${stats.files} files, ${fmtBytes(stats.bytes)} before compression`);
  for (const [k, v] of byArea) log(`  ${k.padEnd(8)} ${fmtBytes(v)}`);
  log('\nLargest folders:');
  [...bySub].sort((x, y) => y[1] - x[1]).slice(0, 20).forEach(([k, v]) => log(`  ${fmtBytes(v).padStart(9)}  ${k}`));
  log(`\nExcluded build/dependency folders: ${stats.excluded.length} (node_modules, bin/obj, .vite, ...)`);
  if (stats.secrets.length) {
    log(`\nSecret-looking files that WILL be packed (encrypted): ${stats.secrets.length}`);
    stats.secrets.slice(0, 60).forEach((s) => log('  ' + s));
    if (stats.secrets.length > 60) log(`  ...and ${stats.secrets.length - 60} more`);
  }
  report({ ...stats, secrets: [] });
}

// Reads a session's title: the last ai-title/custom-title near the end, else its first typed prompt.
function sessionTitle(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const grab = (pos, len) => { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return b.subarray(0, n).toString('utf8'); };
    const tail = grab(Math.max(0, size - 512 * 1024), Math.min(size, 512 * 1024));
    const head = grab(0, Math.min(size, 256 * 1024));
    let t = null;
    for (const m of (head + '\n' + tail).matchAll(/"(?:aiTitle|customTitle)":"((?:[^"\\]|\\.){1,200})"/g)) t = m[1];
    if (!t) {
      for (const line of head.split('\n')) {
        if (!line.includes('"type":"user"')) continue;
        try {
          const o = JSON.parse(line); let c = o.message && o.message.content;
          if (Array.isArray(c)) c = (c.find((x) => x.type === 'text') || {}).text;
          if (typeof c === 'string' && c.trim() && !c.trim().startsWith('<')) { t = JSON.stringify(c.trim().slice(0, 90)).slice(1, -1); break; }
        } catch {}
      }
    }
    return t ? JSON.parse('"' + t + '"') : null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Machine-readable scan for the GUI: every pickable item with its size and the paths to skip it.
async function scanJson(env, areas, roots, rejected) {
  const stats = { files: 0, bytes: 0, errors: [], links: [], excluded: [], secrets: [] };
  const items = new Map();
  const bump = (key, init, f) => {
    let it = items.get(key);
    if (!it) { it = { ...init, size: 0, files: 0, mtime: 0 }; items.set(key, it); }
    it.size += f.size; it.files++; if (f.mtimeMs > it.mtime) it.mtime = f.mtimeMs;
    return it;
  };
  let lastTick = 0;
  for (const a of areas) {
    for await (const f of walkArea(a, stats)) {
      if (f.dir) continue;
      stats.files++; stats.bytes += f.size;
      const parts = f.rel.split('\\');
      if (a.area === 'claude') {
        if (parts[0] === 'projects' && parts.length >= 3) {
          const enc = parts[1];
          const isTop = parts.length === 3;
          const id = isTop ? parts[2].replace(/\.jsonl$/i, '') : parts[2];
          const sess = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id);
          const key = `claude|${enc}|${sess ? id : parts[2]}`;
          const encDir = path.join(a.base, 'projects', enc);
          const paths = sess ? [path.join(encDir, id + '.jsonl'), path.join(encDir, id)] : [path.join(encDir, parts[2])];
          const it = bump(key, { group: 'session', enc, id: sess ? id : parts[2], kind: sess ? 'session' : (parts[2] === 'memory' ? 'memory' : 'other'), paths }, f);
          if (sess && isTop) it.jsonl = f.abs;
        } else {
          // A loose file directly under projects/ gets its own entry so unchecking it never skips every session.
          const nm = parts[0] === 'projects' ? 'projects\\' + parts.slice(1).join('\\') : parts[0];
          bump(`claude|top|${nm}`, { group: 'claude', name: nm, paths: [path.join(a.base, nm)] }, f);
        }
      } else if (a.area === 'home' || a.area === 'appdata') {
        bump(`${a.area}|${a.only}`, { group: 'secret', name: path.join(a.base, a.only), paths: [path.join(a.base, a.only)] }, f);
      } else {
        if (parts.length === 1) {
          const it = bump(`project|${a.base}|<files>`, { group: 'project', root: a.base, name: null, paths: [] }, f);
          it.paths.push(f.abs);
        } else {
          bump(`project|${a.base}|${parts[0]}`, { group: 'project', root: a.base, name: parts[0], paths: [path.join(a.base, parts[0])] }, f);
        }
      }
      if (SECRET_RE.test(path.basename(f.abs))) stats.secrets.push(f.abs);
      if (Date.now() - lastTick > 500) { lastTick = Date.now(); process.stderr.write(`scanning ${stats.files} files ${stats.bytes}\n`); }
    }
  }
  // Real project folder for each session folder, from the cwd in its transcripts.
  const encPath = {};
  for (const it of items.values()) if (it.jsonl && !encPath[it.enc]) {
    try {
      const fd = fs.openSync(it.jsonl, 'r'); const b = Buffer.alloc(256 * 1024); const n = fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd);
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(b.subarray(0, n).toString('utf8'));
      if (m) encPath[it.enc] = JSON.parse('"' + m[1] + '"');
    } catch {}
  }
  for (const it of items.values()) if (it.kind === 'session') { it.title = it.jsonl ? sessionTitle(it.jsonl) : null; delete it.jsonl; }
  const excludedByRoot = {};
  for (const x of stats.excluded) { const r = roots.find((r) => isUnder(x, r)); if (r) excludedByRoot[r] = (excludedByRoot[r] || 0) + 1; }
  let cj = {}; try { cj = JSON.parse(fs.readFileSync(env.claudeJson, 'utf8')); } catch {}
  const out = {
    home: env.home, claude: env.claude, roots, rejected, encPath, excludedByRoot,
    items: [...items.values()],
    env: Object.keys(readUserEnv()),
    mcp: Object.keys(cj.mcpServers || {}),
    credentials: fs.existsSync(path.join(env.claude, '.credentials.json')),
    secrets: stats.secrets, links: stats.links, errors: stats.errors.slice(0, 200),
    total: stats.bytes, files: stats.files,
  };
  process.stdout.write(JSON.stringify(out));
}

// ---------------------------------------------------------------- unpack

function targetEnv(args) {
  const home = norm(args.home || os.homedir());
  return { home, claude: norm(args.claudeDir || path.join(home, '.claude')), claudeJson: path.join(home, '.claude.json'),
    appdata: norm(args.appdata || process.env.APPDATA || path.join(home, 'AppData', 'Roaming')) };
}

function buildMaps(args, manifest, tgt) {
  const maps = [];
  for (const m of args.map) {
    const i = m.indexOf('=');
    if (i < 1) die('--map takes OLD=NEW, e.g. --map "C:\\Dev=D:\\Dev"');
    maps.push([norm(m.slice(0, i)), norm(m.slice(i + 1))]);
  }
  if (lc(manifest.home) !== lc(tgt.home) && !maps.some(([o]) => lc(o) === lc(manifest.home))) maps.push([manifest.home, tgt.home]);
  maps.sort((a, b) => b[0].length - a[0].length); // longest prefix first
  return maps;
}

function mapPath(p, maps) {
  for (const [o, n] of maps) if (isUnder(p, o)) return n + norm(p).slice(norm(o).length);
  return p;
}

function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// Rewrites old paths inside JSON text: raw, JSON-escaped and forward-slash forms, plus encoded folder names.
function textMapper(maps) {
  if (!maps.length) return null;
  const rules = [];
  for (const [o, n] of maps) {
    const forms = [
      [o, n], [o.replace(/\\/g, '\\\\'), n.replace(/\\/g, '\\\\')], [o.replace(/\\/g, '/'), n.replace(/\\/g, '/')],
      [encodeProject(o), encodeProject(n)],
    ];
    for (const [a, b] of forms) rules.push([new RegExp(escRe(a) + '(?=$|[\\\\/"\\-\'\\s,;:]|[^a-zA-Z0-9])', 'gi'), b]);
  }
  return (s) => rules.reduce((acc, [re, b]) => acc.replace(re, () => b), s);
}

async function cmdUnpack(args) {
  const src = args._[1];
  if (!src) die('usage: ccmove unpack <bundle.ccm> [--dry-run] [--map OLD=NEW] [--apply-env] [--force]');
  const dry = !!args.dryRun;
  const tgt = targetEnv(args);
  if (!dry && !args.home && claudeRunning()) die('close every Claude Code window on this PC first, then run unpack again');
  const pass = await askHidden('Bundle passphrase: ');

  const dec = new Decryptor(pass);
  const raw = openBundle(src);
  const data = raw.pipe(dec);
  let streamErr = null;
  raw.on('error', (e) => { streamErr = e; dec.destroy(e); });
  const rd = new ByteReader(data);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = path.join(tgt.home, '.ccmove-backup', stamp);
  const st = { written: 0, same: 0, keptNewer: 0, backedUp: 0, skipped: [], bytes: 0, conflicts: [], merged: 0 };
  let manifest = null, maps = [], mapText = null, envData = null, cjData = null;
  const safeDirs = new Set();

  const areaBase = (m) => {
    if (m.a === 'claude') return tgt.claude;
    if (m.a === 'home') return tgt.home;
    if (m.a === 'appdata') return tgt.appdata;
    if (m.a === 'project') return mapPath(m.b, maps);
    throw new Error('unknown area ' + m.a);
  };

  // Refuse to write through a junction or symlink anywhere below the area base.
  async function safeParent(base, dest) {
    const dir = path.dirname(dest);
    if (!safeDirs.has(lc(base))) {
      try { const s = await fsp.lstat(base); if (s.isSymbolicLink() || !s.isDirectory()) return false; }
      catch (e) { if (e.code !== 'ENOENT') return false; if (!dry) await fsp.mkdir(base, { recursive: true }); }
      safeDirs.add(lc(base));
    }
    const chain = [];
    for (let d = dir; isUnder(d, base) && lc(d) !== lc(base); d = path.dirname(d)) chain.unshift(d);
    for (const d of chain) {
      if (safeDirs.has(lc(d))) continue;
      try { const s = await fsp.lstat(d); if (s.isSymbolicLink() || !s.isDirectory()) return false; }
      catch (e) { if (e.code !== 'ENOENT') return false; if (!dry) await fsp.mkdir(d); }
      safeDirs.add(lc(d));
    }
    return true;
  }

  const t0 = Date.now(); let lastTick = 0;
  // Parallel writer pool for small files: at most 24 files and 128 MB waiting at once.
  const SMALL_FILE = 4 << 20;
  const tasks = new Set(); let pendBytes = 0, taskErr = null;
  async function schedule(bytes, fn) {
    while (tasks.size >= 24 || (pendBytes > (128 << 20) && tasks.size)) await Promise.race(tasks);
    pendBytes += bytes;
    const p = fn().catch((e) => { taskErr = taskErr || e; }).finally(() => { tasks.delete(p); pendBytes -= bytes; });
    tasks.add(p);
  }
  function tickUnpack() {
    if (Date.now() - lastTick > 1000) { lastTick = Date.now(); process.stdout.write(`\r  ${st.written + st.same} files, ${fmtBytes(st.bytes)}   `); }
  }
  // Same decisions as the streaming path, for a file whose whole body is in memory.
  async function finishSmall({ dest, meta, body, isHistory, isCreds, rewrite }) {
    let existing = null;
    try { existing = await fsp.lstat(dest); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) { st.skipped.push(dest + ' (not a regular file here)'); return; }
    if (existing && isCreds) { st.skipped.push(dest + ' (kept this PC\'s own login)'); return; }
    if (rewrite || (isHistory && mapText)) body = Buffer.from(mapText(body.toString('utf8')), 'utf8');
    if (isHistory && existing) {
      const mine = await fsp.readFile(dest, 'utf8');
      const have = new Set(mine.split(/\r?\n/));
      const add = body.toString('utf8').split(/\r?\n/).filter((l) => l && !have.has(l));
      if (!dry && add.length) {
        await backup(dest);
        await fsp.writeFile(dest, mine.replace(/\n?$/, '\n') + add.join('\n') + '\n');
      }
      st.merged++; return;
    }
    if (existing) {
      if (existing.size === body.length && Math.abs(existing.mtimeMs - meta.m) < 2000) { st.same++; return; }
      if (!args.force && meta.a !== 'claude' && existing.mtimeMs > meta.m + 2000) { st.keptNewer++; st.conflicts.push(dest); return; }
      if (!dry) await backup(dest);
    }
    if (!dry) {
      const tmp = dest + '.ccmove-tmp';
      await fsp.writeFile(tmp, body);
      await fsp.rename(tmp, dest);
      const t = new Date(meta.m); await fsp.utimes(dest, t, t).catch(() => {});
    }
    st.written++;
    tickUnpack();
  }

  try {
    for (;;) {
      const type = String.fromCharCode((await rd.read(1))[0]);
      const meta = JSON.parse((await rd.read(await rd.u32())).toString());
      if (type === 'E') break;
      if (type === 'M') {
        manifest = meta; maps = buildMaps(args, manifest, tgt); mapText = textMapper(maps);
        log(`Bundle from ${meta.host} (${meta.user}), made ${meta.created}`);
        maps.forEach(([o, n]) => log(`  path map: ${o} -> ${n}`));
        continue;
      }
      if (type === 'J') { if (meta.kind === 'env') envData = meta.data; if (meta.kind === 'claudejson') cjData = meta.data; continue; }
      if (type !== 'F' && type !== 'D') throw new Error('bad record ' + type);

      // Work out the destination.
      if (!manifest) throw new Error('manifest missing');
      const rel = meta.p.split('/');
      if (rel.some((s) => s === '..' || s === '' || /[:]/.test(s))) throw new Error('unsafe path in bundle: ' + meta.p);
      if (meta.a === 'claude' && rel[0] === 'projects' && rel.length > 1) {
        // Project folder name encodes the absolute path: re-encode for the new location.
        for (const [o, n] of maps) {
          const eo = encodeProject(o);
          if (rel[1].toLowerCase().startsWith(eo.toLowerCase())) { rel[1] = encodeProject(n) + rel[1].slice(eo.length); break; }
        }
      }
      const base = areaBase(meta);
      const dest = path.join(base, ...rel);
      const off = (meta.a === 'claude' && args.noClaude) || (meta.a === 'project' && args.noProjects) || ((meta.a === 'home' || meta.a === 'appdata') && args.noSecrets);
      if (type === 'D') {
        if (off) continue;
        if (await safeParent(base, path.join(dest, '_')) || dry) continue;
        st.skipped.push(dest + ' (under a symlink/junction)'); continue;
      }
      const name = rel[rel.length - 1];
      const isHistory = meta.a === 'claude' && rel.length === 1 && name === 'history.jsonl';
      const isCreds = meta.a === 'claude' && rel.length === 1 && name === '.credentials.json';
      const rewrite = mapText && meta.a === 'claude' && /\.(json|jsonl)$/i.test(name);

      let ok = !off && await safeParent(base, dest);
      if (!ok && !off) st.skipped.push(dest + ' (under a symlink/junction)');

      // Small files (by the size recorded at pack time) are read into memory and written by the
      // pool below, many at once. Big files stream to disk here, one at a time.
      const small = isHistory || (typeof meta.s === 'number' && meta.s <= SMALL_FILE);
      if (small) {
        const mem = []; let size = 0;
        for (;;) {
          const n = await rd.u32();
          if (!n) break;
          const b = await rd.read(n);
          size += n;
          if (ok) mem.push(b);
        }
        const status = (await rd.read(1))[0];
        st.bytes += size;
        if (status !== 0 || !ok) continue;
        await schedule(size, () => finishSmall({ dest, meta, body: Buffer.concat(mem), isHistory, isCreds, rewrite }));
        if (taskErr) throw taskErr;
        continue;
      }

      const exists = ok && fs.existsSync(dest);
      let existing = null;
      if (exists) { existing = await fsp.lstat(dest); if (existing.isSymbolicLink() || !existing.isFile()) { ok = false; st.skipped.push(dest + ' (not a regular file here)'); } }
      if (ok && isCreds && exists) { ok = false; st.skipped.push(dest + ' (kept this PC\'s own login)'); }

      // Receive the body (always consume it, even when skipping).
      const tmp = dest + '.ccmove-tmp';
      let fh = null; let size = 0, outSize = 0;
      if (ok && !dry) fh = await fsp.open(tmp, 'w');
      // Path rewriting runs line by line so multi-GB transcripts never sit in memory.
      const dec8 = rewrite ? new StringDecoder('utf8') : null; let carry = '';
      const emit = async (b) => { outSize += b.length; if (fh) await fh.write(b); };
      for (;;) {
        const n = await rd.u32();
        if (!n) break;
        const b = await rd.read(n);
        size += n;
        if (!ok) continue;
        if (!dec8) { await emit(b); continue; }
        const text = carry + dec8.write(b);
        const cut = text.lastIndexOf('\n');
        if (cut < 0) { carry = text; continue; }
        carry = text.slice(cut + 1);
        await emit(Buffer.from(mapText(text.slice(0, cut + 1)), 'utf8'));
      }
      if (ok && dec8) { const rest = carry + dec8.end(); if (rest) await emit(Buffer.from(mapText(rest), 'utf8')); }
      const status = (await rd.read(1))[0];
      if (fh) await fh.close();
      st.bytes += size;
      if (status !== 0 || !ok) { if (fh) await fsp.unlink(tmp).catch(() => {}); continue; }

      if (exists) {
        if (existing.size === outSize && Math.abs(existing.mtimeMs - meta.m) < 2000) { st.same++; if (fh) await fsp.unlink(tmp); continue; }
        if (!args.force && meta.a !== 'claude' && existing.mtimeMs > meta.m + 2000) { st.keptNewer++; st.conflicts.push(dest); if (fh) await fsp.unlink(tmp); continue; }
        if (!dry) await backup(dest);
      }
      if (!dry) {
        await fsp.rename(tmp, dest);
        const t = new Date(meta.m); await fsp.utimes(dest, t, t).catch(() => {});
      }
      st.written++;
      tickUnpack();
    }
    await Promise.all(tasks);
    if (taskErr) throw taskErr;
  } catch (e) {
    process.stdout.write('\n');
    die((streamErr || e).message + (st.written && !dry ? `\n${st.written} files were already restored; backups of anything replaced are in ${backupRoot}` : ''));
  }
  process.stdout.write('\r' + ' '.repeat(50) + '\r');

  async function backup(p) {
    const rel = p.replace(/^([a-z]):/i, '$1');
    const b = path.join(backupRoot, rel);
    await fsp.mkdir(path.dirname(b), { recursive: true });
    await fsp.copyFile(p, b);
    st.backedUp++;
  }

  if (cjData && !args.noClaude) await mergeClaudeJson(tgt, cjData, mapText, dry, backup);
  if (envData && !args.noSecrets && !args.noEnv) applyEnv(envData, mapText, args, dry);

  const verb = dry ? 'Would restore' : 'Restored';
  log(`${verb} ${st.written} files (${fmtBytes(st.bytes)} in bundle) in ${Math.round((Date.now() - t0) / 1000)}s. ` +
    `${st.same} already identical, ${st.keptNewer} kept because this PC's copy is newer.`);
  if (st.backedUp) log(`Replaced files were backed up to ${backupRoot}`);
  if (st.conflicts.length) { log('Kept newer local copies (use --force to overwrite):'); st.conflicts.slice(0, 20).forEach((c) => log('  ' + c)); if (st.conflicts.length > 20) log(`  ...and ${st.conflicts.length - 20} more`); }
  if (st.skipped.length) { log('Skipped:'); st.skipped.slice(0, 20).forEach((c) => log('  ' + c)); }
  if (!dry) {
    log('\nNext steps on this PC:');
    log('  1. Run `claude` and /login (your login does not travel).');
    log('  2. Reinstall dependencies per project: npm install, dotnet restore, pip install -r ...');
    if (maps.length) log('  3. Paths changed: in repos that use worktrees run `git worktree repair`.');
    log('  Also sign in again: git push (credential manager), gh auth login, Docker, Azure.');
  }
}

async function mergeClaudeJson(tgt, src, mapText, dry, backup) {
  if (mapText) src = JSON.parse(mapText(JSON.stringify(src)));
  let cur = {};
  const exists = fs.existsSync(tgt.claudeJson);
  if (exists) { try { cur = JSON.parse(await fsp.readFile(tgt.claudeJson, 'utf8')); } catch { warn('could not read ' + tgt.claudeJson + ', leaving it alone'); return; } }
  cur.projects = cur.projects || {};
  const have = new Set(Object.keys(cur.projects).map((k) => k.toLowerCase().replace(/\\/g, '/')));
  let addP = 0, addM = 0;
  for (const [k, v] of Object.entries(src.projects || {})) if (!have.has(k.toLowerCase().replace(/\\/g, '/'))) { cur.projects[k] = v; addP++; }
  cur.mcpServers = cur.mcpServers || {};
  for (const [k, v] of Object.entries(src.mcpServers || {})) if (!(k in cur.mcpServers)) { cur.mcpServers[k] = v; addM++; }
  cur.githubRepoPaths = cur.githubRepoPaths || {};
  for (const [k, v] of Object.entries(src.githubRepoPaths || {})) {
    const a = new Set([...(cur.githubRepoPaths[k] || []), ...(Array.isArray(v) ? v : [])]);
    cur.githubRepoPaths[k] = [...a];
  }
  log(`.claude.json: ${addP} project entries and ${addM} MCP servers added (existing ones kept)`);
  if (dry) return;
  if (exists) await backup(tgt.claudeJson); else await fsp.mkdir(path.dirname(tgt.claudeJson), { recursive: true });
  await fsp.writeFile(tgt.claudeJson + '.ccmove-tmp', JSON.stringify(cur, null, 2));
  await fsp.rename(tgt.claudeJson + '.ccmove-tmp', tgt.claudeJson);
}

function applyEnv(envData, mapText, args, dry) {
  const names = Object.keys(envData);
  if (!names.length) return;
  const cur = readUserEnv();
  const missing = names.filter((n) => !(n in cur) && !Object.keys(cur).some((c) => c.toLowerCase() === n.toLowerCase()));
  if (!missing.length) return;
  if (!args.applyEnv || dry) { log(`User environment variables in the bundle not set here: ${missing.join(', ')}  (add --apply-env to set them)`); return; }
  for (const n of missing) {
    let v = envData[n].value; if (mapText) v = mapText(v);
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      '[Environment]::SetEnvironmentVariable($env:CCM_N, $env:CCM_V, "User")'], { env: { ...process.env, CCM_N: n, CCM_V: v } });
    if (r.status !== 0) warn('could not set ' + n);
  }
  log(`Set user environment variables: ${missing.join(', ')} (open a new terminal to see them)`);
}

// ---------------------------------------------------------------- LAN transfer

function lanIPs() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) for (const i of list || []) {
    if (i.family === 'IPv4' && !i.internal && !/^169\.254\./.test(i.address)) out.push(`${i.address}  (${name})`);
  }
  return out;
}

function cmdSend(args) {
  const file = args._[1];
  if (!file) die('usage: ccmove send <bundle.ccm> [--port 47474]');
  if (!fs.existsSync(file)) die(fs.existsSync(file + '.001') ? 'send works on a single bundle file; pack again without --split' : 'not found: ' + file);
  const size = fs.statSync(file).size;
  const port = Number(args.port || 47474);
  const code = crypto.randomBytes(4).toString('hex');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const given = Buffer.from(String(u.searchParams.get('code') || ''));
    if (given.length !== code.length || !crypto.timingSafeEqual(given, Buffer.from(code))) { res.writeHead(403); return res.end('wrong code'); }
    if (u.pathname === '/info') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ name: path.basename(file), size })); }
    if (u.pathname !== '/bundle') { res.writeHead(404); return res.end(); }
    let start = 0;
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) start = Number(m[1]);
    if (start > size) { res.writeHead(416); return res.end(); }
    res.writeHead(m ? 206 : 200, { 'content-length': size - start, 'content-type': 'application/octet-stream',
      ...(m ? { 'content-range': `bytes ${start}-${size - 1}/${size}` } : {}) });
    const who = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    log(start ? `${who} is picking up where it stopped: ${fmtBytes(start)} of ${fmtBytes(size)} already there`
      : `${who} started downloading ${fmtBytes(size)}`);
    const rs = fs.createReadStream(file, { start, highWaterMark: 1 << 20 });
    const t0 = Date.now(); let sent = 0, last = t0;
    rs.on('data', (c) => {
      sent += c.length;
      if (Date.now() - last > 1000) {
        last = Date.now();
        const rate = sent / Math.max(1, (Date.now() - t0) / 1000);
        process.stdout.write(`\r  ${fmtBytes(start + sent)} / ${fmtBytes(size)}  ${fmtBytes(rate)}/s   `);
      }
    });
    rs.pipe(res);
    res.on('close', () => {
      rs.destroy();
      const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
      const took = secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`;
      process.stdout.write('\r' + ' '.repeat(60) + '\r');
      log(res.writableFinished ? `${who} finished: sent ${fmtBytes(sent)} in ${took}. Close this window once the other PC says Done.`
        : `${who} disconnected after ${fmtBytes(start + sent)} of ${fmtBytes(size)}. Running receive again picks up from there.`);
    });
  });
  server.on('error', (e) => die(e.code === 'EADDRINUSE' ? `port ${port} is busy, pick another with --port` : e.message));
  server.listen(port, '0.0.0.0', () => {
    log(`Serving ${path.basename(file)} (${fmtBytes(size)}). Leave this window open.`);
    log(`If Windows Firewall asks, allow Node.js on private networks.\n`);
    log('On the other PC run one of:');
    for (const ip of lanIPs()) log(`  ccmove receive ${ip.split(' ')[0]}:${port} ${code}      # ${ip.split('  ')[1]}`);
    log('\nThe bundle stays encrypted in transit; the code just keeps other devices from fetching it.');
    log('Press Ctrl+C when the other PC says it is done.');
  });
}

function httpGet(url, headers) {
  return new Promise((res, rej) => { const r = http.get(url, { headers }, res); r.on('error', rej); r.setTimeout(30000, () => r.destroy(new Error('connection timed out'))); });
}

async function cmdReceive(args) {
  const [, hostArg, code, outArg] = args._;
  if (!hostArg || !code) die('usage: ccmove receive <ip:port> <code> [file.ccm]');
  const host = hostArg.includes(':') ? hostArg : hostArg + ':47474';
  const base = `http://${host}`;
  const q = '?code=' + encodeURIComponent(code);
  const info = await httpGet(base + '/info' + q).catch((e) => die(`cannot reach ${host}: ${e.message}. Is send running, and are both PCs on the same network?`));
  if (info.statusCode === 403) die('wrong code');
  let body = ''; for await (const c of info) body += c;
  const { name, size } = JSON.parse(body);
  const out = outArg || name;
  log(`Receiving ${name} (${fmtBytes(size)}) to ${path.resolve(out)}`);
  for (let attempt = 1; ; attempt++) {
    const have = fs.existsSync(out) ? fs.statSync(out).size : 0;
    if (have === size) break;
    if (have > size) die(`${out} is larger than the bundle being sent; move it away and retry`);
    try {
      const res = await httpGet(base + '/bundle' + q, have ? { range: `bytes=${have}-` } : {});
      if (res.statusCode !== 200 && res.statusCode !== 206) throw new Error('HTTP ' + res.statusCode);
      const ws = fs.createWriteStream(out, { flags: have && res.statusCode === 206 ? 'a' : 'w' });
      let got = res.statusCode === 206 ? have : 0, last = 0, t0 = Date.now(), from = got;
      res.on('data', (c) => {
        got += c.length;
        if (Date.now() - last > 1000) {
          last = Date.now();
          const rate = (got - from) / Math.max(1, (Date.now() - t0) / 1000);
          process.stdout.write(`\r  ${fmtBytes(got)} / ${fmtBytes(size)}  ${fmtBytes(rate)}/s   `);
        }
      });
      await new Promise((r, j) => pipeline(res, ws, (e) => (e ? j(e) : r())));
    } catch (e) {
      if (attempt >= 20) die('transfer failed: ' + e.message + '. Run the same command again to resume.');
      warn(`\n${e.message}; resuming in 3s (attempt ${attempt})`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  process.stdout.write('\n');
  log(`Done. Next: ccmove unpack "${out}" --dry-run   then   ccmove unpack "${out}"`);
}

// ---------------------------------------------------------------- main

const HELP = `ccmove: move Claude Code sessions, projects and secrets to another PC

  ccmove gui                            open the point-and-click version in your browser
  ccmove inventory                      show what would move and what needs a fresh sign-in
  ccmove pack <out.ccm> [options]       make an encrypted bundle (asks for a passphrase)
  ccmove pack --dry-run                 sizes, largest folders, secret files, no writing
  ccmove send <bundle.ccm>              share it on the LAN; prints a receive command
  ccmove receive <ip:port> <code> [f]   download it on the new PC (resumes if cut off)
  ccmove unpack <bundle.ccm> [options]  restore on the new PC (asks for the passphrase)
  ccmove verify <bundle.ccm>            check passphrase and integrity, write nothing

pack options
  --root PATH        pack this folder instead of the discovered ones (repeatable)
  --skip-root PATH   leave a discovered folder out (repeatable)
  --exclude NAME     also skip folders with this name (repeatable)
  --split 3900M      write .001/.002 parts (FAT32 USB sticks cap files at 4 GB)
  --include-credentials   also carry the Claude login (default: sign in again instead)
  --no-projects | --no-claude | --no-secrets | --no-env

unpack options
  --dry-run          decrypt and list what would change, write nothing
  --map OLD=NEW      put a folder somewhere else, e.g. --map "C:\\Dev=D:\\Dev" (repeatable)
                     A different Windows user name is mapped automatically.
  --force            overwrite files even where this PC's copy is newer
  --apply-env        set the bundle's user environment variables that are missing here
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) return log(HELP);
  if (cmd === 'inventory') return cmdInventory(args);
  if (cmd === 'pack') return cmdPack(args);
  if (cmd === 'unpack') return cmdUnpack(args);
  if (cmd === 'verify') return cmdUnpack({ ...args, dryRun: true });
  if (cmd === 'send') return cmdSend(args);
  if (cmd === 'receive') return cmdReceive(args);
  if (cmd === 'gui') return require('./gui.js')(args);
  die('unknown command ' + cmd + '\n' + HELP);
}

main().catch((e) => die(e.stack || e.message));
