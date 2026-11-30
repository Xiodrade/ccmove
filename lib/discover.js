'use strict';
// Where things live on a PC: the Claude data folder, the project folders sessions worked in,
// secrets next to them, and user environment variables.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { norm, lc, isUnder, trueCase, readJson, SYNCED_FOLDER } = require('./util');

// Machine-local state inside ~/.claude that must not travel.
const CLAUDE_SKIP_TOP = new Set([
  'daemon', 'session-env', 'shell-snapshots', 'telemetry', 'cache', 'state', 'sessions',
  'backups', 'ide', 'statsig', 'chrome', '.credentials.json',
]);
// Secrets and tool config, relative to the user folder and to %APPDATA%.
const HOME_EXTRAS = [
  '.ssh', '.gitconfig', '.git-credentials', '.npmrc', '.yarnrc', '.yarnrc.yml', '.cloudflared',
  '.wrangler', '.aws', '.kube', '.docker/config.json', '.netrc', '.pypirc', '.android/debug.keystore',
  '.config/gh', '.config/git',
];
const APPDATA_EXTRAS = ['Microsoft/UserSecrets', 'GitHub CLI', 'npm/etc', 'Claude/claude-code-sessions'];
const ENV_SKIP = new Set(['path', 'temp', 'tmp', 'onedrive', 'onedriveconsumer', 'onedrivecommercial', 'chocolateylastpathupdate']);
const SECRET_RE = /(^\.env($|\.)|\.pem$|\.key$|\.pfx$|\.p12$|\.jks$|\.keystore$|^secrets\.json$|^credentials|^id_(rsa|ed25519|ecdsa)|\.ppk$|\.ovpn$|^service-account.*\.json$)/i;
const HEAD_BYTES = 256 * 1024;

// The folders this command works on. --home, --appdata and --claude-dir point it somewhere else
// (another user's profile, or a test folder).
function locations(args) {
  const home = norm(args.home || os.homedir());
  return {
    home,
    claude: norm(args.claudeDir || path.join(home, '.claude')),
    claudeJson: path.join(home, '.claude.json'),
    appdata: norm(args.appdata || process.env.APPDATA || path.join(home, 'AppData', 'Roaming')),
  };
}

function readHead(file, bytes = HEAD_BYTES) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(bytes); return b.subarray(0, fs.readSync(fd, b, 0, bytes, 0)).toString('utf8'); }
  finally { fs.closeSync(fd); }
}

// The folder a session ran in, from the first "cwd" in its transcript.
function readSessionCwd(file) {
  try {
    const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(readHead(file));
    return m ? JSON.parse('"' + m[1] + '"') : null;
  } catch { return null; }
}

// Each session folder under ~/.claude/projects and the real path it belongs to.
// The folder name is a lossy encoding of the path, so the path comes from the transcripts.
function sessionFolders(claudeDir) {
  const out = {};
  const dir = path.join(claudeDir, 'projects');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const enc of names) {
    let files = [];
    try { files = fs.readdirSync(path.join(dir, enc)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) { const cwd = readSessionCwd(path.join(dir, enc, f)); if (cwd) { out[enc] = cwd; break; } }
  }
  return out;
}

// A session's title: the last ai-title/custom-title near the end, else its first typed prompt.
function sessionTitle(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const grab = (pos, len) => {
      const b = Buffer.alloc(len);
      return b.subarray(0, fs.readSync(fd, b, 0, len, pos)).toString('utf8');
    };
    const tail = grab(Math.max(0, size - 2 * HEAD_BYTES), Math.min(size, 2 * HEAD_BYTES));
    const head = grab(0, Math.min(size, HEAD_BYTES));
    let title = null;
    for (const m of (head + '\n' + tail).matchAll(/"(?:aiTitle|customTitle)":"((?:[^"\\]|\\.){1,200})"/g)) title = JSON.parse('"' + m[1] + '"');
    if (title) return title;
    for (const line of head.split('\n')) {
      if (!line.includes('"type":"user"')) continue;
      try {
        const o = JSON.parse(line);
        let c = o.message && o.message.content;
        if (Array.isArray(c)) c = (c.find((x) => x.type === 'text') || {}).text;
        if (typeof c === 'string' && c.trim() && !c.trim().startsWith('<')) return c.trim().slice(0, 90);
      } catch {}
    }
    return null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// What this PC's Claude data says, read once per command: .claude.json and each session folder's real path.
function readClaudeState(loc) {
  return { json: readJson(loc.claudeJson, null), encPath: sessionFolders(loc.claude) };
}

// Project folders from .claude.json and the session transcripts, minus the ones that must not be packed.
function discoverRoots(loc, state) {
  const found = new Map();
  const add = (p) => {
    if (typeof p !== 'string' || !p) return;
    p = p.replace(/\//g, '\\');
    if (/^[a-z]:$/i.test(p)) p += '\\';
    if (path.isAbsolute(p) && !found.has(lc(p))) found.set(lc(p), norm(p));
  };
  for (const k of Object.keys((state.json && state.json.projects) || {})) add(k);
  for (const cwd of Object.values(state.encPath)) add(cwd);

  const roots = [], rejected = [];
  const tmp = os.tmpdir();
  for (const p of found.values()) {
    let why = null;
    if (!fs.existsSync(p)) why = 'missing';
    else if (isUnder(loc.home, p)) why = lc(p) === lc(loc.home) ? 'whole home folder' : 'contains your whole home folder';
    else if (/^[a-z]:\\?$/i.test(p)) why = 'whole drive';
    else if (isUnder(p, process.env.SystemRoot || 'C:\\Windows')) why = 'system folder';
    else if (isUnder(p, tmp) || isUnder(p, path.join(loc.home, 'AppData'))) why = 'temp/AppData';
    else if (SYNCED_FOLDER.test(p)) why = 'OneDrive (syncs itself; reading would download cloud files)';
    if (why) rejected.push({ path: p, why }); else roots.push(trueCase(p));
  }
  // Keep only the outermost folders.
  roots.sort((a, b) => a.length - b.length);
  const kept = [];
  for (const r of roots) if (!kept.some((k) => isUnder(r, k))) kept.push(r);
  return { roots: kept, rejected };
}

// Discovered roots, or exactly --root when given, minus --skip-root.
function resolveRoots(loc, opts, state) {
  let { roots, rejected } = discoverRoots(loc, state);
  if (opts.root.length) roots = opts.root.map((r) => trueCase(norm(r)));
  roots = roots.filter((r) => !opts.skipRoot.some((s) => lc(s) === lc(r)));
  rejected = rejected.filter((x) => !roots.some((r) => lc(r) === lc(x.path)));
  return { roots, rejected };
}

// Secrets and tool config that exist here, as { area, base, only } entries.
function presentExtras(loc) {
  const out = [];
  for (const x of HOME_EXTRAS) if (fs.existsSync(path.join(loc.home, x))) out.push({ area: 'home', base: loc.home, only: x.replace(/\//g, '\\') });
  for (const x of APPDATA_EXTRAS) if (fs.existsSync(path.join(loc.appdata, x))) out.push({ area: 'appdata', base: loc.appdata, only: x.replace(/\//g, '\\') });
  return out;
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

module.exports = {
  CLAUDE_SKIP_TOP, APPDATA_EXTRAS, SECRET_RE, locations, readClaudeState, sessionTitle,
  resolveRoots, presentExtras, readUserEnv,
};
