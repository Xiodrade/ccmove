'use strict';
// Test helpers: build a fake "old PC" (home folder, Claude data, projects) in a temp folder,
// run the CLI against it, and compare folder contents by hash. Nothing touches the real home folder.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');

const CLI = path.join(__dirname, '..', 'ccmove.js');
// CCMOVE_EXE=<path to ccmove.exe> runs the same tests against the packed exe instead of node ccmove.js.
const EXE = process.env.CCMOVE_EXE ? path.resolve(process.env.CCMOVE_EXE) : null;
const BIN = EXE || process.execPath;
const SELF = EXE ? [] : [CLI];
const PASS = 'correct-horse-battery';

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ccmove-${name}-`));
}

// Runs the CLI with --events and returns { code, events, err }: events keyed by type (the last of each),
// plus all of them in order as events.all. Tests read facts from events, not from English sentences.
function run(args, opts = {}) {
  const r = spawnSync(BIN, [...SELF, ...args, '--events'], {
    encoding: 'utf8', cwd: opts.cwd, input: '',
    env: { ...process.env, CCMOVE_PASSPHRASE: opts.pass ?? PASS },
    timeout: opts.timeout || 120000,
  });
  const all = (r.stdout || '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const events = { all };
  for (const e of all) events[e.t] = e;
  return { code: r.status, events, err: r.stderr || '' };
}

function runAsync(args, opts = {}) {
  return spawn(BIN, [...SELF, ...args, '--events'], { cwd: opts.cwd, env: { ...process.env, CCMOVE_PASSPHRASE: PASS } });
}

// The first event of type t from a running child.
function nextEvent(child, t, ms = 15000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('no ' + t + ' event')), ms);
    child.stdout.on('data', (d) => {
      buf += d;
      for (const line of buf.split('\n')) { try { const e = JSON.parse(line); if (e.t === t) { clearTimeout(to); resolve(e); } } catch {} }
    });
  });
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

const { encodeProject } = require('../lib/util');

// A small but realistic old PC. Returns the paths the tests need.
function makeSource(base) {
  const home = path.join(base, 'src', 'home');
  const appdata = path.join(base, 'src', 'appdata');
  const proj = path.join(base, 'src', 'proj');
  const enc = encodeProject(proj);
  const sessDir = path.join(home, '.claude', 'projects', enc);

  // Claude data
  write(path.join(sessDir, 's1.jsonl'), JSON.stringify({ cwd: proj, sessionId: 's1' }) + '\n');
  let big = '';
  for (let i = 0; i < 20000; i++) big += JSON.stringify({ cwd: proj, i, t: 'héllo wörld ✓ 日本語 ' + 'x'.repeat(i % 97) }) + '\n';
  write(path.join(sessDir, 'big.jsonl'), big); // over 4 MB, so it takes the streaming path
  write(path.join(sessDir, 'memory', 'MEMORY.md'), 'memory notes\n');
  write(path.join(home, '.claude', 'settings.json'), '{"src":1}');
  write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), '{"plugins":"src"}');
  write(path.join(home, '.claude', 'history.jsonl'), '{"display":"from old pc"}\n');
  write(path.join(home, '.claude', '.credentials.json'), 'old-pc-login');
  write(path.join(home, '.claude.json'), JSON.stringify({ projects: { [proj]: {} }, mcpServers: { m1: { command: 'x' } } }));

  // Secrets
  write(path.join(home, '.ssh', 'id_ed25519'), 'key');
  write(path.join(appdata, 'Microsoft', 'UserSecrets', 'abc', 'secrets.json'), '{"a":1}');

  // Project folder
  write(path.join(proj, 'app', '.env'), 'SECRET=1');
  write(path.join(proj, 'app', 'index.js'), 'code');
  write(path.join(proj, 'app', 'node_modules', 'x', 'i.js'), 'dependency');
  write(path.join(proj, 'api', 'api.csproj'), '<Project/>');
  write(path.join(proj, 'api', 'bin', 'a.dll'), 'build output');
  write(path.join(proj, 'tools', 'bin', 'run.sh'), 'kept: no .NET project next to it');
  write(path.join(proj, 'big.bin'), crypto.randomBytes(9 * 1024 * 1024));
  write(path.join(proj, 'zero.txt'), '');
  fs.mkdirSync(path.join(proj, 'empty', 'inner'), { recursive: true });

  const git = spawnSync('git', ['--version']).status === 0;
  if (git) {
    const repo = path.join(proj, 'repo');
    fs.mkdirSync(repo);
    const g = (...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
    g('init', '-q'); write(path.join(repo, 'a.txt'), 'a'); g('add', '.'); g('commit', '-qm', 'one');
    g('pack-refs', '--all'); g('gc', '-q');
  }
  const junction = process.platform === 'win32' &&
    spawnSync('cmd', ['/c', 'mklink', '/J', path.join(proj, 'link'), home]).status === 0;

  return { home, appdata, proj, enc, sessDir, git, junction };
}

// sha1 of every file under dir, keyed by path relative to dir (forward slashes).
function hashTree(dir, skip = () => false) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      const rel = path.relative(dir, abs).replace(/\\/g, '/');
      if (skip(rel) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out[rel] = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

module.exports = { CLI, BIN, SELF, PASS, tempDir, run, runAsync, nextEvent, write, makeSource, hashTree, encodeProject };
