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
  // Another profile's AppData lives under that profile, not under the running user's.
  const appdata = args.appdata || (args.home ? path.join(home, 'AppData', 'Roaming') : process.env.APPDATA || path.join(home, 'AppData', 'Roaming'));
  return { home, claude: norm(args.claudeDir || path.join(home, '.claude')), claudeJson: path.join(home, '.claude.json'), appdata: norm(appdata) };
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
    // A file small enough for the tail read to cover it is read once.
    const tailAt = Math.max(0, size - 2 * HEAD_BYTES);
    const tail = grab(tailAt, size - tailAt);
    const head = tailAt === 0 ? tail : grab(0, HEAD_BYTES);
    let title = null;
    for (const m of (tailAt === 0 ? tail : head + '\n' + tail).matchAll(/"(?:aiTitle|customTitle)":"((?:[^"\\]|\\.){1,200})"/g)) title = JSON.parse('"' + m[1] + '"');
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

// Why a folder can't be a project root, or null if it can. Checked on the path as written and on its
// real target, so a junction into OneDrive or the Claude folder is caught too. Folders that hold
// Claude data or secrets are packed by their own rules (login left out, machine state skipped), never
// as a plain project.
const HOLDS = 'holds Claude data or secrets, which are packed separately';
function rootProblem(p, loc) {
  let real;
  try { real = fs.realpathSync.native(p); } catch { return 'missing'; }
  const protectedDirs = [loc.claude, loc.appdata, ...HOME_EXTRAS.map((x) => path.join(loc.home, x))];
  const tmp = os.tmpdir();
  // Checked first: resolveRoots lets an explicit --root through every reason except this one.
  for (const q of new Set([p, real])) {
    if (protectedDirs.some((d) => isUnder(q, d) || isUnder(d, q))) return HOLDS;
  }
  for (const q of new Set([p, real])) {
    if (isUnder(loc.home, q)) return lc(q) === lc(loc.home) ? 'whole home folder' : 'contains your whole home folder';
    if (/^[a-z]:\\?$/i.test(q)) return 'whole drive';
    if (isUnder(q, process.env.SystemRoot || 'C:\\Windows')) return 'system folder';
    if (isUnder(q, tmp) || isUnder(q, path.join(loc.home, 'AppData'))) return 'temp/AppData';
    if (SYNCED_FOLDER.test(q)) return 'OneDrive (syncs itself; reading would download cloud files)';
  }
  return null;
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
  for (const p of found.values()) {
    const why = rootProblem(p, loc);
    if (why) rejected.push({ path: p, why }); else roots.push(trueCase(p));
  }
  // Keep only the outermost folders, comparing real targets so a folder reached through a junction
  // and by its own path is packed once.
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
  const reals = new Map(roots.map((r) => [r, real(r)]));
  roots.sort((a, b) => reals.get(a).length - reals.get(b).length || a.length - b.length);
  const kept = [];
  for (const r of roots) if (!kept.some((k) => isUnder(r, k) || isUnder(reals.get(r), reals.get(k)))) kept.push(r);
  return { roots: kept, rejected };
}

// Discovered roots, or exactly --root when given, minus --skip-root.
function resolveRoots(loc, opts, state) {
  let { roots, rejected } = discoverRoots(loc, state);
  if (opts.root.length) {
    roots = [];
    for (const r of opts.root.map(norm)) {
      const why = rootProblem(r, loc);
      // An explicit --root may be anything except a folder that holds Claude data or secrets.
      if (why === HOLDS) rejected.push({ path: r, why }); else roots.push(trueCase(r));
    }
  }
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

// User environment variables with their registry type (REG_EXPAND_SZ values hold %VAR% references
// and stay unexpanded). Read through .NET with UTF-8 output so non-ASCII values arrive intact.
const READ_ENV_PS = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); $o = @{}; " +
  "foreach ($n in $k.GetValueNames()) { $t = $k.GetValueKind($n).ToString(); if ($t -eq 'String' -or $t -eq 'ExpandString') { " +
  "$o[$n] = @{ type = $(if ($t -eq 'ExpandString') { 'REG_EXPAND_SZ' } else { 'REG_SZ' }); value = $k.GetValue($n, $null, 'DoNotExpandEnvironmentNames') } } }; " +
  '$o | ConvertTo-Json -Compress';
function readUserEnv() {
  if (process.platform !== 'win32') return {};
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', READ_ENV_PS], { encoding: 'utf8' });
  let all = null;
  try { if (r.status === 0) all = JSON.parse(r.stdout || '{}') || {}; } catch {}
  // PowerShell missing or locked down: fall back to reg.exe, which may garble non-ASCII text but
  // still carries the variables and their types.
  if (!all) {
    all = {};
    const q = spawnSync('reg', ['query', 'HKCU\\Environment'], { encoding: 'utf8' });
    for (const line of (q.stdout || '').split(/\r?\n/)) {
      const m = /^\s{4}(\S.*?)\s{4}(REG_SZ|REG_EXPAND_SZ)\s{4}(.*)$/.exec(line);
      if (m) all[m[1]] = { type: m[2], value: m[3] };
    }
  }
  return Object.fromEntries(Object.entries(all).filter(([n]) => !ENV_SKIP.has(n.toLowerCase())));
}

module.exports = {
  CLAUDE_SKIP_TOP, APPDATA_EXTRAS, SECRET_RE, locations, readClaudeState, sessionTitle,
  resolveRoots, presentExtras, readUserEnv,
};
