'use strict';
// Small shared helpers. Nothing in lib/ exits the process: problems are thrown as CcmoveError,
// and only ccmove.js decides how to report them.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

class CcmoveError extends Error {
  constructor(message, exitCode = 1) { super(message); this.exitCode = exitCode; }
}
const fail = (message) => { throw new CcmoveError(message); };

const MIN_PASSPHRASE = 10;
const SYNCED_FOLDER = /\\onedrive(\\|$| - )/i;

function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + ' ' + units[i];
}

function parseSize(s) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(String(s).trim());
  if (!m) fail('bad size: ' + s);
  return Math.floor(parseFloat(m[1]) * 1024 ** ' kmgt'.indexOf((m[2] || ' ').toLowerCase()));
}

// Absolute path without a trailing separator, except a drive root keeps its "\" ("C:\", not "C:",
// which Windows reads as "the current folder on drive C").
function norm(p) {
  const r = path.resolve(p);
  return r === path.parse(r).root ? r : r.replace(/[\\/]+$/, '');
}
const lc = (p) => norm(p).toLowerCase();
function isUnder(child, parent) {
  const c = lc(child), p = lc(parent);
  return c === p || c.startsWith(p.endsWith('\\') ? p : p + '\\');
}
// The path with each folder name in its on-disk letter case. Unlike realpath, it doesn't follow
// junctions or mapped drives, so the path stays the one Claude's sessions used.
function trueCase(p) {
  const full = norm(p);
  if (full.startsWith('\\\\')) return full; // network paths: leave as written
  const root = path.parse(full).root.toUpperCase();
  let cur = root;
  for (const part of full.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    let name = part;
    try { name = fs.readdirSync(cur).find((n) => n.toLowerCase() === part.toLowerCase()) || part; } catch {}
    cur = path.join(cur, name);
  }
  return cur;
}

// Claude Code names a session folder by replacing every non-alphanumeric character of its path with '-'.
const encodeProject = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// Calls fn at most once per `ms`; the last call in a burst may be dropped, which is fine for progress.
function throttle(ms, fn) {
  let last = 0;
  return (...a) => { const now = Date.now(); if (now - last >= ms) { last = now; fn(...a); } };
}

// Runs fn over items with at most `limit` in flight; results keep input order.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Retries an fs call that antivirus or the indexer briefly blocks right after a file was written.
async function retryBusy(fn) {
  for (const wait of [100, 300, 800, 0]) {
    try { return await fn(); } catch (e) {
      if (!wait || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Reads a passphrase without echoing it.
function promptHidden(question) {
  if (!process.stdin.isTTY) fail('no terminal to ask for the passphrase (or set CCMOVE_PASSPHRASE)');
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let s = '';
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData); process.stdout.write('\n'); };
    function onData(chunk) {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') { done(); return resolve(s); }
        if (c === '\u0003') { done(); return reject(new CcmoveError('cancelled', 130)); }
        if (c === '\u007f' || c === '\b') { s = s.slice(0, -1); continue; }
        s += c;
      }
    }
    stdin.on('data', onData);
  });
}

// The passphrase comes from CCMOVE_PASSPHRASE (the GUI sets it for its child) or a hidden prompt.
// It is removed from the environment right away so programs we start don't inherit it.
function takeEnvPassphrase() {
  const p = process.env.CCMOVE_PASSPHRASE;
  delete process.env.CCMOVE_PASSPHRASE;
  return p || null;
}

// The passphrase for an existing bundle.
async function askPassphrase() {
  return takeEnvPassphrase() || promptHidden('Bundle passphrase: ');
}

// A new passphrase: long enough, and typed twice when a person types it.
async function askNewPassphrase() {
  const given = takeEnvPassphrase();
  const pass = given || await promptHidden('Passphrase for the bundle: ');
  if (pass.length < MIN_PASSPHRASE) fail(`use a passphrase of at least ${MIN_PASSPHRASE} characters`);
  if (!given && (await promptHidden('Repeat passphrase: ')) !== pass) fail('passphrases differ');
  return pass;
}

// True if Claude Code is running and using this Claude folder: the native claude.exe, or an npm
// install running under node.exe. A folder that isn't this user's own (another profile, a test
// folder) is never in use, so it isn't checked.
function claudeRunning(claudeDir) {
  const own = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  if (process.platform !== 'win32' || lc(claudeDir) !== lc(own)) return false;
  const native = spawnSync('tasklist', ['/FI', 'IMAGENAME eq claude.exe', '/NH'], { encoding: 'utf8' });
  if (/claude\.exe/i.test(native.stdout || '')) return true;
  const ps = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { $_.CommandLine }"], { encoding: 'utf8' });
  return /[\\/]@anthropic-ai[\\/]claude-code[\\/]/i.test(ps.stdout || '');
}

// Writes all of buf[off, off+len). A single write() may take only part of a buffer, so this keeps going
// until every byte is on disk, and fails if a write makes no progress.
async function writeFully(fh, buf, off = 0, len = buf.length - off) {
  while (len > 0) {
    const { bytesWritten } = await fh.write(buf, off, len);
    if (!bytesWritten) throw new Error('could not write: the disk took no more data');
    off += bytesWritten; len -= bytesWritten;
  }
}

module.exports = {
  writeFully,
  CcmoveError, fail, MIN_PASSPHRASE, SYNCED_FOLDER, fmtBytes, parseSize, norm, lc, isUnder, trueCase,
  encodeProject, readJson, throttle, mapLimit, retryBusy, askPassphrase, askNewPassphrase, claudeRunning,
};
