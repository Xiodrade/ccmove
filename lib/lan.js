'use strict';
// send / receive: move a bundle file over the local network. The bundle is already encrypted;
// the code only keeps other devices on the network from downloading it.

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { CcmoveError, fail, fmtBytes } = require('./util');
const { bundleParts } = require('./bundle');

const DEFAULT_PORT = 47474;
const RETRIES = 20;

function lanAddresses() {
  const out = [];
  for (const [nic, list] of Object.entries(os.networkInterfaces())) {
    // 169.254.x.x is what two PCs joined by a single cable get; label it rather than hide it.
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push({ ip: i.address, nic: /^169\.254\./.test(i.address) ? nic + ', direct cable' : nic });
  }
  return out;
}

// Identifies one particular bundle: its header holds a random salt, so a re-packed bundle gets a new id.
function bundleId(file) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(4096); return crypto.createHash('sha256').update(b.subarray(0, fs.readSync(fd, b, 0, 4096, 0))).digest('hex').slice(0, 16); }
  finally { fs.closeSync(fd); }
}

const duration = (secs) => (secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`);

function cmdSend(args, ui) {
  const file = args._[1];
  if (!file) fail('usage: ccmove send <bundle.ccm> [--port 47474]');
  if (/\.\d{3}$/.test(file) ||!fs.existsSync(file)) fail(bundleParts(file).length ? 'send works on a single bundle file; pack again without --split' : 'not found: ' + file);
  const size = fs.statSync(file).size;
  const name = path.basename(file);
  const id = bundleId(file);
  const port = Number(args.port || DEFAULT_PORT);
  const code = crypto.randomBytes(4).toString('hex');

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const given = Buffer.from(String(u.searchParams.get('code') || ''));
    if (given.length !== code.length || !crypto.timingSafeEqual(given, Buffer.from(code))) { res.writeHead(403); return res.end('wrong code'); }
    if (u.pathname === '/info') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ name, size, id })); }
    if (u.pathname !== '/bundle') { res.writeHead(404); return res.end(); }

    const range = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    if (start > size) { res.writeHead(416); return res.end(); }
    res.writeHead(range ? 206 : 200, { 'content-length': size - start, 'content-type': 'application/octet-stream',
      ...(range ? { 'content-range': `bytes ${start}-${size - 1}/${size}` } : {}) });
    const who = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    ui.event({ t: 'peer', who, state: start ? 'resumed' : 'started', done: start, total: size },
      start ? `${who} is picking up where it stopped: ${fmtBytes(start)} of ${fmtBytes(size)} already there` : `${who} started downloading ${fmtBytes(size)}`);
    const rs = fs.createReadStream(file, { start, highWaterMark: 1 << 20 });
    rs.on('error', (e) => { ui.warn(`could not read ${file}: ${e.code || e.message}`); res.destroy(e); });
    const t0 = Date.now();
    let sent = 0;
    rs.on('data', (c) => {
      sent += c.length;
      const rate = sent / Math.max(1, (Date.now() - t0) / 1000);
      ui.progress({ t: 'transfer', done: start + sent, total: size, rate }, `${fmtBytes(start + sent)} / ${fmtBytes(size)}  ${fmtBytes(rate)}/s`);
    });
    rs.pipe(res);
    res.on('close', () => {
      rs.destroy();
      ui.endProgress();
      const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
      if (res.writableFinished) ui.event({ t: 'peer', who, state: 'finished', done: size, total: size, secs }, `${who} finished: sent ${fmtBytes(sent)} in ${duration(secs)}. Close this window once the other PC says Done.`);
      else ui.event({ t: 'peer', who, state: 'disconnected', done: start + sent, total: size, secs }, `${who} disconnected after ${fmtBytes(start + sent)} of ${fmtBytes(size)}. Running receive again picks up from there.`);
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', (e) => reject(e.code === 'EADDRINUSE' ? new CcmoveError(`port ${port} is busy (probably another ccmove share). Close it, or pick another port with --port`) : e));
    server.listen(port, '0.0.0.0', () => {
      const addrs = lanAddresses();
      ui.event({ t: 'listening', name, size, port, code, addrs },
        `Serving ${name} (${fmtBytes(size)}). Leave this window open.\nIf Windows Firewall asks, allow Node.js on private networks.\n\nOn the other PC run one of:\n` +
        addrs.map((a) => `  ccmove receive ${a.ip}:${port} ${code}      # ${a.nic}`).join('\n') +
        '\n\nThe bundle stays encrypted in transit; the code just keeps other devices from fetching it.\nPress Ctrl+C when the other PC says it is done.');
    });
    // Runs until the process is stopped.
  });
}

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, resolve);
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('connection timed out')));
  });
}

async function cmdReceive(args, ui) {
  const [, hostArg, code, outArg] = args._;
  if (!hostArg || !code) fail('usage: ccmove receive <ip:port> <code> [file.ccm]');
  const host = hostArg.includes(':') ? hostArg : `${hostArg}:${DEFAULT_PORT}`;
  const base = `http://${host}`;
  const q = '?code=' + encodeURIComponent(code);

  let info;
  try { info = await httpGet(base + '/info' + q); }
  catch (e) { fail(`cannot reach ${host}: ${e.message}. Is send running, and are both PCs on the same network?`); }
  if (info.statusCode === 403) fail('wrong code');
  let body = '';
  for await (const c of info) body += c;
  const { name, size, id } = JSON.parse(body);
  // The name comes from the other PC: only a plain file name is used, always ending in .ccm.
  const suggested = path.basename(String(name || ''));
  const out = outArg || (/^[\w .-]+\.ccm$/i.test(suggested) && !suggested.startsWith('.') ? suggested : 'claude-move.ccm');
  const idFile = out + '.id';
  ui.say(`Receiving ${name} (${fmtBytes(size)}) to ${path.resolve(out)}`);

  // The .id file exists only while a download is unfinished. A partial download of another bundle
  // is started over; any other file at the output path is never deleted.
  if (fs.existsSync(out)) {
    const partialOf = fs.existsSync(idFile) ? fs.readFileSync(idFile, 'utf8').trim() : null;
    if (partialOf === null) {
      if (!(id && fs.statSync(out).size === size && bundleId(out) === id)) fail(`${out} already exists and isn't this bundle. Pick another file name, or move it away`);
    } else if (!id || partialOf !== id) {
      ui.say(`The unfinished download in ${out} is from a different bundle, so it starts over.`);
      fs.rmSync(out);
    }
  }
  if (id && !(fs.existsSync(out) && !fs.existsSync(idFile))) fs.writeFileSync(idFile, id);

  for (let attempt = 1; ; attempt++) {
    const have = fs.existsSync(out) ? fs.statSync(out).size : 0;
    if (have === size) break;
    if (have > size) fail(`${out} is larger than the bundle being sent; move it away and try again`);
    try {
      const res = await httpGet(base + '/bundle' + q, have ? { range: `bytes=${have}-` } : {});
      if (res.statusCode !== 200 && res.statusCode !== 206) throw new Error('HTTP ' + res.statusCode);
      const resumed = have && res.statusCode === 206;
      const ws = fs.createWriteStream(out, { flags: resumed ? 'a' : 'w' });
      const from = resumed ? have : 0, t0 = Date.now();
      let got = from;
      res.on('data', (c) => {
        got += c.length;
        const rate = (got - from) / Math.max(1, (Date.now() - t0) / 1000);
        ui.progress({ t: 'transfer', done: got, total: size, rate }, `${fmtBytes(got)} / ${fmtBytes(size)}  ${fmtBytes(rate)}/s`);
      });
      await new Promise((r, j) => pipeline(res, ws, (e) => (e ? j(e) : r())));
    } catch (e) {
      if (attempt >= RETRIES) fail('transfer failed: ' + e.message + '. Run the same command again to resume.');
      ui.warn(`${e.message}; resuming in 3s (attempt ${attempt})`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  ui.endProgress();
  fs.rmSync(idFile, { force: true }); // finished: no longer a partial download
  ui.event({ t: 'received', out: path.resolve(out), size }, `Done. Next: ccmove unpack "${out}" --dry-run   then   ccmove unpack "${out}"`);
}

module.exports = { cmdSend, cmdReceive };
