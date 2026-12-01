// ccmove gui: a local web page that starts ccmove commands and shows their progress.
// The CLI does all the work. It runs with --events, so this server reads structured JSON lines
// from its stdout and keeps its human-readable stderr for the page's "Show details" list.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { MIN_PASSPHRASE, SYNCED_FOLDER } = require('./lib/util');
const { bundleExists, removeBundle } = require('./lib/bundle');

const CLI = path.join(__dirname, 'ccmove.js');
const PAGE = path.join(__dirname, 'gui.html');
// Packed as one .exe, exe-entry.mjs sets CCMOVE_PAGE: then the exe itself is the CLI and the page is built in.
const SELF = globalThis.CCMOVE_PAGE ? [] : [CLI];
const page = () => globalThis.CCMOVE_PAGE || fs.readFileSync(PAGE, 'utf8');
const MAX_LINES = 3000;

// Splits a stream into lines and calls onLine for each complete one.
function lineSplitter(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    lines.forEach(onLine);
  });
  stream.on('end', () => { if (buf) onLine(buf); });
}

module.exports = function gui(args) {
  const token = crypto.randomBytes(16).toString('hex');
  // --home / --appdata / --claude-dir / --root are passed on to every command (another profile, or tests).
  const passOn = [];
  for (const k of ['home', 'appdata', 'claudeDir']) if (args[k]) passOn.push('--' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()), String(args[k]));
  for (const r of args.root || []) passOn.push('--root', r);
  const home = args.home ? path.resolve(args.home) : os.homedir();

  let job = null;      // the one running or last finished job
  let lastScan = null; // survives later jobs
  let port = 0;

  function freeName(p) {
    if (!bundleExists(p)) return p;
    const ext = path.extname(p), stem = p.slice(0, -ext.length);
    for (let i = 2; ; i++) { const c = `${stem}-${i}${ext}`; if (!bundleExists(c)) return c; }
  }
  const downloads = path.join(home, 'Downloads');
  const defaultBundle = () => freeName(path.join(fs.existsSync(downloads) ? downloads : home, 'claude-move.ccm'));
  // Where to download to: an unfinished download (it has its .id file) is offered again so it resumes.
  const defaultReceive = () => {
    const dir = fs.existsSync(downloads) ? downloads : home;
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    const partial = names.find((n) => /^claude-move(-\d+)?\.ccm\.id$/i.test(n) && names.includes(n.slice(0, -3)));
    return partial ? path.join(dir, partial.slice(0, -3)) : defaultBundle();
  };

  const publicJob = (j) => j && {
    id: j.id, kind: j.kind, running: j.running, code: j.code, error: j.error, cancelled: !!j.cancelled, events: j.events, peers: j.peers.slice(-20),
    lines: j.lines.slice(-400), lineCount: j.lines.length, started: j.started, info: j.info,
  };

  function run(kind, argv, { passphrase, info, onDone } = {}) {
    const env = { ...process.env };
    delete env.CCMOVE_PASSPHRASE;
    if (passphrase) env.CCMOVE_PASSPHRASE = passphrase; // only in the child's environment, never on its command line
    // stdin stays open so Cancel can ask the command to stop and clean up (see ccmove.js).
    // detached: on Windows, Node kills the processes it starts the moment it exits, with no chance
    // to clean up. Detached, the command outlives this window for the second it needs: it sees the
    // pipe close (--parent-pipe), removes its half-written files and exits.
    const child = spawn(process.execPath, [...SELF, ...argv, ...passOn, '--events', '--parent-pipe'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: true });
    const j = {
      id: crypto.randomBytes(4).toString('hex'), kind, running: true, code: null, error: null, cancelled: false,
      events: {}, peers: [], lines: [], started: Date.now(), info: info || {}, child,
      closed: new Promise((resolve) => child.on('close', resolve)),
    };
    child.stdin.on('error', () => {}); // Cancel can race the command finishing on its own
    lineSplitter(child.stdout, (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.t === 'peer') j.peers.push(ev);
      j.events[ev.t] = ev;
    });
    lineSplitter(child.stderr, (line) => {
      if (!line.trim()) return;
      j.lines.push(line.replace(/\s+$/, ''));
      if (j.lines.length > MAX_LINES) j.lines.splice(0, j.lines.length - MAX_LINES);
    });
    child.on('error', (e) => { j.error = e.message; });
    child.on('close', (code) => {
      Object.assign(j, { running: false, code, child: null });
      if (!j.cancelled && code && !j.error) j.error = (j.events.error && j.events.error.message) || `Stopped with exit code ${code}`;
      try { if (onDone) onDone(j); } catch (e) { j.error = e.message; }
    });
    job = j;
    return j;
  }

  // Asks the running command to stop (it removes its half-written files and exits), and ends it
  // and anything it started by PID if it hasn't gone after a few seconds.
  async function stopJob() {
    if (!job || !job.running || !job.child) return;
    const j = job;
    j.cancelled = true;
    j.child.stdin.end('cancel\n');
    const wait = (ms) => Promise.race([j.closed, new Promise((r) => setTimeout(r, ms))]);
    await wait(4000);
    if (!j.running) return;
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(j.child.pid), '/T', '/F'], { windowsHide: true });
    else j.child.kill();
    await wait(8000);
  }

  const needPath = (p, what) => {
    const s = String(p || '').trim();
    if (!s || !path.isAbsolute(s)) return { error: `Type the full path for ${what}, like C:\\Users\\you\\Downloads\\claude-move.ccm` };
    if (!fs.existsSync(path.dirname(s))) return { error: 'That folder does not exist: ' + path.dirname(s) };
    return { path: s };
  };

  // Each action: what it does, whether it may run while a command is busy, and whether it stops a scan.
  const actions = {
    scan: { run: () => {
      run('scan', ['pack', '--dry-run'], { onDone: (j) => { if (j.code === 0 && j.events.scan) lastScan = j.events.scan; } });
      return { ok: true };
    } },

    pack: { run: (b) => {
      const out = needPath(b.out, 'the bundle');
      if (out.error) return out;
      if (bundleExists(out.path)) return { error: 'A file with that name is already there. Pick another name.' };
      if (typeof b.passphrase !== 'string' || b.passphrase.length < MIN_PASSPHRASE) return { error: `The passphrase needs at least ${MIN_PASSPHRASE} characters.` };
      const sel = { skip: Array.isArray(b.skip) ? b.skip.map(String) : [], env: Array.isArray(b.env) ? b.env.map(String) : [], includeCredentials: !!b.includeCredentials };
      const selFile = path.join(os.tmpdir(), `ccmove-select-${crypto.randomBytes(6).toString('hex')}.json`);
      fs.writeFileSync(selFile, JSON.stringify(sel));
      const dropSel = () => fs.rmSync(selFile, { force: true });
      process.once('exit', dropSel); // also when this window is closed mid-pack
      const argv = ['pack', out.path, '--select', selFile, ...(b.split ? ['--split', '3900M'] : [])];
      run('pack', argv, {
        passphrase: b.passphrase, info: { out: out.path, split: !!b.split },
        onDone: (j) => { dropSel(); process.off('exit', dropSel); if (j.code !== 0) removeBundle(out.path); },
      });
      return { ok: true };
    } },

    unpack: { stopsScan: true, run: (b) => {
      const bundle = String(b.bundle || '').trim();
      if (!bundle || !bundleExists(bundle)) return { error: 'Cannot find that bundle file. Check the path.' };
      if (typeof b.passphrase !== 'string' || !b.passphrase) return { error: 'Type the passphrase you used when you made the bundle.' };
      const argv = ['unpack', bundle];
      for (const [flag, on] of [['--dry-run', b.dry], ['--force', b.force], ['--apply-env', b.applyEnv], ['--no-claude', b.noClaude], ['--no-projects', b.noProjects], ['--no-secrets', b.noSecrets]]) if (on) argv.push(flag);
      for (const m of Array.isArray(b.maps) ? b.maps : []) {
        const from = String(m.from || '').trim(), to = String(m.to || '').trim();
        if (!from && !to) continue;
        if (!path.isAbsolute(from) || !path.isAbsolute(to)) return { error: 'Folder moves need full paths on both sides, like C:\\Dev and D:\\Dev.' };
        argv.push('--map', `${from}=${to}`);
      }
      run(b.dry ? 'preview' : 'unpack', argv, { passphrase: b.passphrase, info: { bundle } });
      return { ok: true };
    } },

    send: { stopsScan: true, run: (b) => {
      const bundle = String(b.bundle || '').trim();
      if (!fs.existsSync(bundle)) return { error: bundleExists(bundle) ? 'Network sharing needs a single file. Make the bundle again without splitting it.' : 'Cannot find that bundle file.' };
      run('send', ['send', bundle, ...(b.port ? ['--port', String(Number(b.port))] : [])], { info: { bundle } });
      return { ok: true };
    } },

    receive: { stopsScan: true, run: (b) => {
      const host = String(b.host || '').trim(), code = String(b.code || '').trim();
      if (!/^[\w.-]+(:\d+)?$/.test(host)) return { error: 'Type the address shown on the old PC, like 192.168.0.20:47474' };
      if (!/^[0-9a-f]{8}$/i.test(code)) return { error: 'The code is the 8 letters and numbers shown on the old PC.' };
      const out = needPath(b.out, 'where to save the bundle');
      if (out.error) return out;
      run('receive', ['receive', host, code, out.path], { info: { out: out.path } });
      return { ok: true };
    } },

    cancel: { whileBusy: true, run: async () => { await stopJob(); return { ok: true }; } },

    space: { whileBusy: true, run: (b) => {
      let dir = path.dirname(String(b.path || ''));
      while (dir && !fs.existsSync(dir)) { const up = path.dirname(dir); if (up === dir) break; dir = up; }
      try { const s = fs.statfsSync(dir); return { free: s.bavail * s.bsize, synced: SYNCED_FOLDER.test(String(b.path || '')) }; }
      catch (e) { return { error: e.message }; }
    } },

    browse: { whileBusy: true, run: (b) => browseDialog(b.kind === 'open' ? 'open' : 'save', String(b.initial || '')) },

    quit: { whileBusy: true, run: async () => { await stopJob(); setTimeout(() => process.exit(0), 200); return { ok: true }; } },
  };

  // ------------------------------------------------------------ server

  const okHost = (h) => h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  const okOrigin = (o) => !o || o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      // Only this PC, only pages served by us, only with this launch's token.
      if (!okHost(req.headers.host || '') || !okOrigin(req.headers.origin)) return send(403, { error: 'bad host' });
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      const given = Buffer.from(String((req.method === 'GET' && u.pathname === '/' ? u.searchParams.get('t') : req.headers['x-ccmove-token']) || ''));
      if (given.length !== token.length || !crypto.timingSafeEqual(given, Buffer.from(token))) return send(403, { error: 'This page needs the link printed when ccmove gui started.' });

      if (req.method === 'GET' && u.pathname === '/') return send(200, page(), 'text/html');
      if (req.method === 'GET' && u.pathname === '/api/state') {
        const have = Number(u.searchParams.get('scanAt') || 0);
        return send(200, { job: publicJob(job), scan: lastScan && lastScan.at !== have ? lastScan : null, scanAt: lastScan ? lastScan.at : 0,
          defaults: { bundle: defaultBundle(), receiveTo: defaultReceive(), home, host: os.hostname(), minPassphrase: MIN_PASSPHRASE } });
      }
      if (req.method !== 'POST' || !u.pathname.startsWith('/api/')) return send(404, { error: 'not found' });
      const action = Object.prototype.hasOwnProperty.call(actions, u.pathname.slice(5)) ? actions[u.pathname.slice(5)] : null;
      if (!action) return send(404, { error: 'unknown action' });
      let body = '';
      for await (const c of req) { body += c; if (body.length > 20e6) return send(413, { error: 'too big' }); }
      let b;
      try { b = body ? JSON.parse(body) : {}; } catch { return send(400, { error: 'bad json' }); }
      // Restore-side actions don't need the scan, so they stop it instead of waiting for it.
      if (job && job.running && job.kind === 'scan' && action.stopsScan) await stopJob();
      if (job && job.running && !action.whileBusy) return send(409, { error: 'Something is still running. Wait for it or cancel it first.' });
      return send(200, await action.run(b));
    } catch (e) { send(500, { error: e.message }); }
  });

  server.listen(Number(args.port) || 0, '127.0.0.1', () => {
    port = server.address().port;
    const url = `http://127.0.0.1:${port}/?t=${token}`;
    console.log('ccmove is open in your browser. Keep this window open while you use it.');
    console.log('If the page did not open, paste this into your browser:\n  ' + url);
    console.log('Close this window (or press Ctrl+C) when you are done.');
    if (!args.noOpen) spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    if (args.urlFile) fs.writeFileSync(args.urlFile, url);
  });
};

// The Windows file picker, through PowerShell. Fails soft: the page always has a text box.
function browseDialog(kind, initial) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ error: 'Browse only works on Windows. Type the path instead.' });
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$d = if ($env:CCM_KIND -eq 'open') { New-Object System.Windows.Forms.OpenFileDialog } else { New-Object System.Windows.Forms.SaveFileDialog }
$d.Filter = 'ccmove bundle (*.ccm;*.ccm.001)|*.ccm;*.ccm.001|All files (*.*)|*.*'
if ($env:CCM_INIT) {
  $dir = Split-Path -Parent $env:CCM_INIT
  if ($dir -and (Test-Path $dir)) { $d.InitialDirectory = $dir }
  $d.FileName = Split-Path -Leaf $env:CCM_INIT
}
# Base64 of the UTF-8 bytes, so non-ASCII folder names survive the console's code page.
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.FileName))) }
`;
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
      { env: { ...process.env, CCM_KIND: kind, CCM_INIT: initial }, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const failed = () => resolve({ error: 'Could not open the file picker. Type the path instead.' });
    child.on('error', failed);
    child.on('close', (code) => {
      if (code !== 0) return failed();
      const p = Buffer.from(out.trim(), 'base64').toString('utf8');
      resolve({ path: (kind === 'open' ? p.replace(/\.001$/i, '') : p) || null });
    });
  });
}
