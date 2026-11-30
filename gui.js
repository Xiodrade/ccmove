// ccmove gui: a local web page that builds ccmove commands and shows their output.
// The CLI does all the work; this only starts it and relays what it prints.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const CLI = path.join(__dirname, 'ccmove.js');
const PAGE = path.join(__dirname, 'gui.html');
const MAX_LINES = 3000;

module.exports = function gui(args) {
  const token = crypto.randomBytes(16).toString('hex');
  // Test hooks: point every command at a fake home.
  const pass = [];
  for (const k of ['home', 'appdata', 'claudeDir']) if (args[k]) pass.push('--' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()), String(args[k]));
  for (const r of args.root || []) pass.push('--root', r);
  const home = args.home ? path.resolve(args.home) : os.homedir();

  let job = null;      // the one running or last-finished job
  let lastScan = null; // scan result survives later jobs
  let port = 0;

  function freeName(p) {
    if (!fs.existsSync(p) && !fs.existsSync(p + '.001')) return p;
    const ext = path.extname(p), base = p.slice(0, -ext.length);
    for (let i = 2; ; i++) { const c = `${base}-${i}${ext}`; if (!fs.existsSync(c) && !fs.existsSync(c + '.001')) return c; }
  }
  const downloads = path.join(home, 'Downloads');
  const defaultBundle = () => freeName(path.join(fs.existsSync(downloads) ? downloads : home, 'claude-move.ccm'));

  function publicJob(j) {
    if (!j) return null;
    return { id: j.id, kind: j.kind, running: j.running, code: j.code, error: j.error, lines: j.lines.slice(-400),
      lineCount: j.lines.length, progress: j.progress, started: j.started, ended: j.ended, info: j.info };
  }

  function run(kind, argv, { passphrase, info, onDone, collectStdout } = {}) {
    const j = { id: crypto.randomBytes(4).toString('hex'), kind, running: true, code: null, error: null,
      lines: [], progress: null, started: Date.now(), ended: null, info: info || {}, stdout: '' };
    const env = { ...process.env };
    delete env.CCMOVE_PASSPHRASE;
    if (passphrase) env.CCMOVE_PASSPHRASE = passphrase;
    const child = spawn(process.execPath, [CLI, ...argv, ...pass], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    j.child = child;
    const take = (text) => {
      for (const raw of text.split(/\r|\n/)) {
        const line = raw.replace(/\s+$/, '');
        if (!line.trim()) continue;
        // Live counters overwrite one status line instead of filling the log.
        if (/^\s+(\d+ files,|scanning\.\.\.|[\d.]+ [KMGT]?B \/ )/.test(line) || /^scanning \d+ files \d+$/.test(line)) { j.progress = line.trim(); continue; }
        j.lines.push(line);
        if (j.lines.length > MAX_LINES) j.lines.splice(0, j.lines.length - MAX_LINES);
      }
    };
    let outBuf = '', errBuf = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (collectStdout) { j.stdout += d; return; }
      outBuf += d; const cut = Math.max(outBuf.lastIndexOf('\n'), outBuf.lastIndexOf('\r'));
      if (cut >= 0) { take(outBuf.slice(0, cut)); outBuf = outBuf.slice(cut + 1); }
    });
    child.stderr.on('data', (d) => {
      errBuf += d; const cut = Math.max(errBuf.lastIndexOf('\n'), errBuf.lastIndexOf('\r'));
      if (cut >= 0) { take(errBuf.slice(0, cut)); errBuf = errBuf.slice(cut + 1); }
    });
    child.on('error', (e) => { j.error = e.message; });
    child.on('close', (code) => {
      take(outBuf); take(errBuf);
      j.running = false; j.code = code; j.ended = Date.now(); j.child = null;
      if (j.cancelled) j.error = 'Cancelled.';
      else if (code !== 0 && !j.error) j.error = (j.lines.filter((l) => /^ccmove: /.test(l)).pop() || `Stopped with exit code ${code}`).replace(/^ccmove: /, '');
      try { onDone && onDone(j); } catch (e) { j.error = e.message; }
      delete j.stdout;
    });
    job = j;
    return j;
  }

  // ------------------------------------------------------------ actions

  const actions = {
    async scan() {
      run('scan', ['pack', '--dry-run', '--json'], {
        collectStdout: true,
        onDone: (j) => { if (j.code === 0) { lastScan = JSON.parse(j.stdout); lastScan.at = Date.now(); } },
      });
      return { ok: true };
    },

    async pack(b) {
      const out = String(b.out || '').trim();
      if (!out || !path.isAbsolute(out)) return { error: 'Type the full path for the bundle, like C:\\Users\\you\\Downloads\\claude-move.ccm' };
      if (fs.existsSync(out) || fs.existsSync(out + '.001')) return { error: 'A file with that name is already there. Pick another name.' };
      if (!fs.existsSync(path.dirname(out))) return { error: 'That folder does not exist: ' + path.dirname(out) };
      if (typeof b.passphrase !== 'string' || b.passphrase.length < 10) return { error: 'The passphrase needs at least 10 characters.' };
      const sel = { skip: Array.isArray(b.skip) ? b.skip.map(String) : [], env: Array.isArray(b.env) ? b.env.map(String) : [], includeCredentials: !!b.includeCredentials };
      const selFile = path.join(os.tmpdir(), `ccmove-select-${crypto.randomBytes(6).toString('hex')}.json`);
      fs.writeFileSync(selFile, JSON.stringify(sel));
      const argv = ['pack', out, '--select', selFile];
      if (b.split) argv.push('--split', '3900M');
      if (b.noClaude) argv.push('--no-claude');
      run('pack', argv, {
        passphrase: b.passphrase, info: { out, split: !!b.split },
        onDone: (j) => {
          fs.rmSync(selFile, { force: true });
          if (j.code !== 0) removeBundle(out);
        },
      });
      return { ok: true };
    },

    async unpack(b) {
      const bundle = String(b.bundle || '').trim();
      if (!bundle || (!fs.existsSync(bundle) && !fs.existsSync(bundle + '.001'))) return { error: 'Cannot find that bundle file. Check the path.' };
      if (typeof b.passphrase !== 'string' || !b.passphrase) return { error: 'Type the passphrase you used when you made the bundle.' };
      const argv = ['unpack', bundle];
      if (b.dry) argv.push('--dry-run');
      if (b.force) argv.push('--force');
      if (b.applyEnv) argv.push('--apply-env');
      if (b.noClaude) argv.push('--no-claude');
      if (b.noProjects) argv.push('--no-projects');
      if (b.noSecrets) argv.push('--no-secrets');
      for (const m of Array.isArray(b.maps) ? b.maps : []) {
        const from = String(m.from || '').trim(), to = String(m.to || '').trim();
        if (!from && !to) continue;
        if (!path.isAbsolute(from) || !path.isAbsolute(to)) return { error: 'Folder moves need full paths on both sides, like C:\\Dev and D:\\Dev.' };
        argv.push('--map', `${from}=${to}`);
      }
      run(b.dry ? 'preview' : 'unpack', argv, { passphrase: b.passphrase, info: { bundle } });
      return { ok: true };
    },

    async send(b) {
      const bundle = String(b.bundle || '').trim();
      if (!fs.existsSync(bundle)) return { error: fs.existsSync(bundle + '.001') ? 'Network sharing needs a single file. Make the bundle again without splitting it.' : 'Cannot find that bundle file.' };
      const argv = ['send', bundle];
      if (b.port) argv.push('--port', String(Number(b.port)));
      run('send', argv, { info: { bundle } });
      return { ok: true };
    },

    async receive(b) {
      const host = String(b.host || '').trim(), code = String(b.code || '').trim(), out = String(b.out || '').trim();
      if (!/^[\w.-]+(:\d+)?$/.test(host)) return { error: 'Type the address shown on the old PC, like 192.168.0.20:47474' };
      if (!/^[0-9a-f]{8}$/i.test(code)) return { error: 'The code is the 8 letters and numbers shown on the old PC.' };
      if (!out || !path.isAbsolute(out)) return { error: 'Type the full path to save the bundle to.' };
      if (!fs.existsSync(path.dirname(out))) return { error: 'That folder does not exist: ' + path.dirname(out) };
      run('receive', ['receive', host, code, out], { info: { out } });
      return { ok: true };
    },

    async cancel() { await stopJob(); return { ok: true }; },

    async space(b) {
      let dir = path.dirname(String(b.path || ''));
      while (dir && !fs.existsSync(dir)) { const up = path.dirname(dir); if (up === dir) break; dir = up; }
      try { const s = fs.statfsSync(dir); return { free: s.bavail * s.bsize, dir }; } catch (e) { return { error: e.message }; }
    },

    async browse(b) {
      return browseDialog(b.kind === 'open' ? 'open' : 'save', String(b.initial || ''));
    },

    async quit() { await stopJob(); setTimeout(() => process.exit(0), 200); return { ok: true }; },
  };

  // Ends the running child (and anything it started) by PID, then waits for it to close.
  function stopJob() {
    if (!job || !job.running || !job.child) return Promise.resolve();
    const j = job; j.cancelled = true;
    const closed = new Promise((r) => { const t = setInterval(() => { if (!j.running) { clearInterval(t); r(); } }, 100); setTimeout(() => { clearInterval(t); r(); }, 8000); });
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(j.child.pid), '/T', '/F'], { windowsHide: true });
    else j.child.kill();
    return closed;
  }

  function removeBundle(out) {
    fs.rmSync(out, { force: true });
    for (let i = 1; i < 1000; i++) {
      const p = `${out}.${String(i).padStart(3, '0')}`;
      if (!fs.existsSync(p)) break;
      fs.rmSync(p, { force: true });
    }
  }

  // ------------------------------------------------------------ server

  const page = () => fs.readFileSync(PAGE, 'utf8');
  const okHost = (h) => h === `127.0.0.1:${port}` || h === `localhost:${port}`;

  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      if (!okHost(req.headers.host || '')) return send(403, { error: 'bad host' });
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return send(403, { error: 'bad origin' });
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      const given = req.method === 'GET' && u.pathname === '/' ? u.searchParams.get('t') : req.headers['x-ccmove-token'];
      const g = Buffer.from(String(given || '')), t = Buffer.from(token);
      if (g.length !== t.length || !crypto.timingSafeEqual(g, t)) return send(403, { error: 'This page needs the link printed when ccmove gui started.' });

      if (req.method === 'GET' && u.pathname === '/') return send(200, page(), 'text/html');
      if (req.method === 'GET' && u.pathname === '/api/state') {
        const have = Number(u.searchParams.get('scanAt') || 0);
        return send(200, { job: publicJob(job), scan: lastScan && lastScan.at !== have ? lastScan : null, scanAt: lastScan ? lastScan.at : 0, defaults: { bundle: defaultBundle(), home, host: os.hostname() } });
      }
      if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
        const name = u.pathname.slice(5);
        if (!Object.prototype.hasOwnProperty.call(actions, name)) return send(404, { error: 'unknown action' });
        let body = '';
        for await (const c of req) { body += c; if (body.length > 20e6) return send(413, { error: 'too big' }); }
        let b = {}; try { b = body ? JSON.parse(body) : {}; } catch { return send(400, { error: 'bad json' }); }
        // Restore-side actions don't need the scan, so they stop it instead of waiting for it.
        if (job && job.running && job.kind === 'scan' && ['unpack', 'receive', 'send'].includes(name)) await stopJob();
        const busy = job && job.running;
        if (busy && !['cancel', 'space', 'browse', 'quit'].includes(name)) return send(409, { error: 'Something is still running. Wait for it or cancel it first.' });
        return send(200, await actions[name](b));
      }
      send(404, { error: 'not found' });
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

// Native Windows file dialog through PowerShell. Fails soft: the page always has a text box.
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
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.FileName) }
`;
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
      { env: { ...process.env, CCM_KIND: kind, CCM_INIT: initial }, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve({ error: 'Could not open the file picker. Type the path instead.' }));
    child.on('close', (code) => {
      let p = out.trim();
      if (code !== 0) return resolve({ error: 'Could not open the file picker. Type the path instead.' });
      if (kind === 'open') p = p.replace(/\.001$/i, '');
      resolve({ path: p || null });
    });
  });
}
