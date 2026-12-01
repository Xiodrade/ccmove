'use strict';
// unpack and verify: read a bundle and put everything back, never deleting anything.
//
// Rules for a file that already exists on this PC (policyFor and decide below are this table):
//   - not a regular file (a folder or link) .......... skip
//   - the Claude login (.credentials.json) ........... keep this PC's
//   - history.jsonl .................................. merge the lines
//   - same size and date ............................. nothing to do
//   - this PC's copy is newer (projects, secrets, and Claude sessions/memory under projects/)
//                                                      keep it, unless --force
//   - otherwise (including Claude settings and plugins) replace it, after copying it to ~/.ccmove-backup
// A file that can't be written (another program has it open) is listed and the restore goes on.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawnSync } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { fail, fmtBytes, lc, isUnder, readJson, retryBusy, askPassphrase, claudeRunning, writeFully } = require('./util');
const { locations, readUserEnv } = require('./discover');
const { areaIncluded } = require('./walk');
const crypto = require('crypto');
const { SMALL_FILE, Decryptor } = require('./frames');
const { openBundle, readRecords, JSON_KIND } = require('./bundle');
const { buildMaps, textMapper, destination, targetDrives } = require('./remap');
const { LIST_CAP, printList } = require('./scan');

const WRITE_PARALLEL = 24;
const WRITE_BYTES_WAITING = 128 << 20;
const SAME_TIME_MS = 2000;         // file dates within this are "the same"; FAT and zips round to 2 s
const TMP = '.ccmove-tmp';
// A short temp name next to the file, so a long file name still fits in a Windows path.
// It starts with the file's own name (cut to 40 characters) so a leftover is easy to recognize.
const tmpFor = (dest) => path.join(path.dirname(dest),
  '~' + path.basename(dest).slice(0, 40) + '.' + crypto.createHash('sha1').update(lc(dest)).digest('hex').slice(0, 8) + TMP);

// How the rules apply to one incoming file.
function policyFor(meta, rel, { mapText, force }) {
  const name = rel[rel.length - 1];
  const top = meta.a === 'claude' && rel.length === 1;
  return {
    isCreds: top && name === '.credentials.json',
    isHistory: top && name === 'history.jsonl',
    whole: top && name === 'history.jsonl', // merged in memory, whatever its size
    newerWins: meta.a !== 'claude' || rel[0] === 'projects',
    force: !!force,
    rewrite: !!mapText && meta.a === 'claude' && /\.(json|jsonl)$/i.test(name),
  };
}

// What to do with an incoming file, given what's at its destination now (null = nothing there).
// `size` is the size it will have here; NaN when that isn't known yet (it's rewritten on the way).
function decide(existing, meta, size, { isCreds, newerWins, force }) {
  if (!existing) return 'write';
  if (existing.isSymbolicLink() || !existing.isFile()) return 'notFile';
  if (isCreds) return 'keepLogin';
  if (existing.size === size && Math.abs(existing.mtimeMs - meta.m) < SAME_TIME_MS) return 'same';
  if (newerWins && !force && existing.mtimeMs > meta.m + SAME_TIME_MS) return 'keptNewer';
  return 'write';
}

const lstatOrNull = (p) => fsp.lstat(p).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });

// Decrypted record stream of a bundle file.
function openDecrypted(src, pass) {
  const raw = openBundle(src);
  const dec = new Decryptor(pass);
  raw.on('error', (e) => dec.destroy(e));
  raw.pipe(dec);
  return readRecords(dec);
}

// One restore run: built from the bundle's manifest, it places every record and keeps the tally.
class Restore {
  constructor(loc, args, ui, manifest) {
    Object.assign(this, { loc, args, ui, manifest, dry: !!args.dryRun });
    this.maps = buildMaps(args.map, manifest, loc);
    this.mapText = textMapper(this.maps);
    this.backupDir = path.join(loc.home, '.ccmove-backup', new Date().toISOString().replace(/[:.]/g, '-'));
    this.st = { written: 0, same: 0, keptNewer: 0, merged: 0, backups: 0, bytes: 0, kept: [], skipped: [], failed: [] };
    this.safeDirs = new Set();
    this.tmps = new Set();  // temp files being written; removed if we stop early
    this.pool = new Set();  // small files being written in parallel
    this.poolBytes = 0;
    this.t0 = Date.now();
    ui.say(`Bundle from ${manifest.host} (${manifest.user}), made ${manifest.created}`);
    this.maps.forEach(([o, n]) => ui.say(`  path map: ${o} -> ${n}`));
    // Files headed for a drive this PC doesn't have are skipped (and counted), so a folder the person
    // left out, or doesn't need here, never blocks the rest of the restore.
    this.missingDrives = new Map();
    for (const drive of targetDrives(args.noProjects ? { roots: [] } : manifest, this.maps)) {
      if (!fs.existsSync(drive)) { this.missingDrives.set(drive, 0); ui.warn(`drive ${drive} doesn't exist on this PC. Its folders are skipped; use --map OLD=NEW to put them somewhere else`); }
    }
  }

  tick() { this.ui.progress({ t: 'progress', files: this.st.written + this.st.same, bytes: this.st.bytes }, `${this.st.written + this.st.same} files, ${fmtBytes(this.st.bytes)}`); }
  failed(dest, e) { this.st.failed.push(`${dest}: ${e.code || e.message}`); }
  count(verdict, dest) {
    if (verdict === 'same') this.st.same++;
    else if (verdict === 'keptNewer') { this.st.keptNewer++; this.st.kept.push(dest); }
    else if (verdict === 'notFile') this.st.skipped.push(dest + ' (not a regular file here)');
    else if (verdict === 'keepLogin') this.st.skipped.push(dest + " (kept this PC's own login)");
  }

  // Any record after the manifest.
  async record(r) {
    if (!areaIncluded(r.meta.a, this.args)) return r.end();
    const { base, dest, rel } = destination(r.meta, this.loc, this.manifest, this.maps, { folder: r.type === 'D' });
    const drive = path.parse(dest).root.toUpperCase();
    if (this.missingDrives.has(drive)) { this.missingDrives.set(drive, this.missingDrives.get(drive) + 1); return r.end(); }
    if (r.type === 'D') return this.folder(base, dest);
    return this.file(r, base, dest, policyFor(r.meta, rel, { mapText: this.mapText, force: this.args.force }));
  }

  // An empty folder from the old PC.
  async folder(base, dest) {
    try { if (!(await this.safeParent(base, dest))) this.st.skipped.push(dest + ' (under a symlink/junction)'); }
    catch (e) { this.failed(dest, e); }
  }

  // Creates missing folders from base down to dir, refusing to go through a link or junction.
  async safeParent(base, dir) {
    const chain = [];
    for (let d = dir; isUnder(d, base); d = path.dirname(d)) { chain.unshift(d); if (lc(d) === lc(base)) break; }
    for (const d of chain) {
      if (this.safeDirs.has(lc(d))) continue;
      const s = await lstatOrNull(d);
      if (s && (s.isSymbolicLink() || !s.isDirectory())) return false;
      if (!s && !this.dry) await fsp.mkdir(d, { recursive: d === chain[0] });
      this.safeDirs.add(lc(d));
    }
    return true;
  }

  async backup(p) {
    const b = path.join(this.backupDir, p.replace(/^([a-z]):/i, '$1'));
    await fsp.mkdir(path.dirname(b), { recursive: true });
    await fsp.copyFile(p, b);
    this.st.backups++;
  }

  async dropTmp(tmp) { await fsp.unlink(tmp).catch(() => {}); this.tmps.delete(tmp); }

  // Runs a step that changes one file; a failure is listed for that file and the restore goes on.
  guard(dest, step) { return step().catch(async (e) => { this.failed(dest, e); await this.dropTmp(tmpFor(dest)); }); }

  // Puts the finished temp file in place: backup of what was there, rename, original date.
  async commit(dest, meta, existing) {
    if (!this.dry) {
      if (existing) await this.backup(dest);
      await retryBusy(() => fsp.rename(tmpFor(dest), dest));
      this.tmps.delete(tmpFor(dest));
      const t = new Date(meta.m);
      await fsp.utimes(dest, t, t).catch(() => {});
    }
    this.st.written++;
    this.tick();
  }

  // history.jsonl: the bundle's lines this PC doesn't have, as text to add at the end, or null when
  // there's nothing new. The caller copies this PC's file to the temp file and appends, so the merged
  // history is never built in memory, and the live file is replaced like any other (backup, rename).
  async mergeHistory(dest, body) {
    const mine = await fsp.readFile(dest, 'utf8');
    const have = new Set(mine.split(/\r?\n/));
    const add = body.toString('utf8').split(/\r?\n/).filter((l) => l && !have.has(l));
    this.st.merged++;
    return add.length ? (mine === '' || mine.endsWith('\n') ? '' : '\n') + add.join('\n') + '\n' : null;
  }

  // Runs a small-file job in the pool, so writes overlap with reading the bundle.
  async inPool(bytes, dest, job) {
    while (this.pool.size >= WRITE_PARALLEL || (this.poolBytes > WRITE_BYTES_WAITING && this.pool.size)) await Promise.race(this.pool);
    this.poolBytes += bytes;
    const p = this.guard(dest, job).finally(() => { this.pool.delete(p); this.poolBytes -= bytes; });
    this.pool.add(p);
  }

  // The body as pieces to write, with paths rewritten line by line so a multi-GB transcript never sits in memory.
  async *pieces(r, rewrite) {
    const decoder = rewrite ? new StringDecoder('utf8') : null;
    let carry = '';
    for await (const c of r.chunks()) {
      this.st.bytes += c.length;
      if (!decoder) { yield c; continue; }
      const text = carry + decoder.write(c);
      const cut = text.lastIndexOf('\n');
      if (cut < 0) { carry = text; continue; }
      carry = text.slice(cut + 1);
      yield Buffer.from(this.mapText(text.slice(0, cut + 1)), 'utf8');
    }
    if (decoder) { const rest = carry + decoder.end(); if (rest) yield Buffer.from(this.mapText(rest), 'utf8'); }
  }

  // One file. Everything that can be decided before reading the body is; then the body's pieces go to
  // one of two sinks: memory (small files, and files the policy needs whole, written by the pool) or
  // a temp file (big files). Both end in commit().
  async file(r, base, dest, policy) {
    const { meta } = r;
    let safe, existing;
    try {
      safe = await this.safeParent(base, path.dirname(dest));
      existing = safe ? await lstatOrNull(dest) : null;
    } catch (e) { this.failed(dest, e); return r.end(); }
    if (!safe) { this.st.skipped.push(dest + ' (under a symlink/junction)'); return r.end(); }

    const before = decide(existing, meta, policy.rewrite ? NaN : meta.s, policy);
    if (before !== 'write') { if (await r.end()) this.count(before, dest); return; }
    const tmp = tmpFor(dest);

    if (policy.whole || meta.s <= SMALL_FILE) {
      const parts = [];
      for await (const piece of this.pieces(r, policy.rewrite)) parts.push(piece);
      if (!(await r.end())) return;
      const body = Buffer.concat(parts);
      return this.inPool(body.length, dest, async () => {
        const merging = policy.isHistory && existing;
        const data = merging ? await this.mergeHistory(dest, body) : body;
        if (!data) return;
        const verdict = merging ? 'write' : decide(existing, meta, data.length, policy);
        if (verdict !== 'write') return this.count(verdict, dest);
        if (!this.dry) {
          this.tmps.add(tmp);
          if (merging) { await fsp.copyFile(dest, tmp); await fsp.appendFile(tmp, data); } else await fsp.writeFile(tmp, data);
        }
        await this.commit(dest, meta, existing);
      });
    }

    let fh = null, writeErr = null, size = 0;
    if (!this.dry) {
      this.tmps.add(tmp);
      fh = await fsp.open(tmp, 'w').catch((e) => { writeErr = e; return null; });
    }
    try {
      for await (const piece of this.pieces(r, policy.rewrite)) {
        size += piece.length;
        if (fh && !writeErr) await writeFully(fh, piece).catch((e) => { writeErr = e; });
      }
    } finally {
      // Closed even when the bundle breaks mid-file, so drain() can delete the temp file.
      if (fh) await fh.close().catch((e) => { writeErr = writeErr || e; });
    }
    const packedOk = await r.end();
    if (!packedOk || writeErr) { await this.dropTmp(tmp); if (writeErr) this.failed(dest, writeErr); return; }
    const verdict = decide(existing, meta, size, policy);
    if (verdict !== 'write') { await this.dropTmp(tmp); this.count(verdict, dest); return; }
    await this.guard(dest, () => this.commit(dest, meta, existing));
  }

  // Waits for the pool, then removes temp files left by files that failed or by stopping early.
  async drain() {
    await Promise.all(this.pool); // pool jobs never reject: guard() catches them
    for (const t of this.tmps) await this.dropTmp(t);
  }

  removeTmpsNow() { for (const t of this.tmps) { try { fs.rmSync(t, { force: true }); } catch {} } }

  // .claude.json: add the bundle's projects and MCP servers that this PC doesn't have yet.
  async mergeClaudeJson(src) {
    const { claudeJson } = this.loc;
    if (this.mapText) src = JSON.parse(this.mapText(JSON.stringify(src)));
    const exists = fs.existsSync(claudeJson);
    const cur = exists ? readJson(claudeJson, null) : {};
    if (!cur) { this.ui.warn(`could not read ${claudeJson}, leaving it alone`); return; }
    const key = (k) => k.toLowerCase().replace(/\\/g, '/');
    cur.projects = cur.projects || {};
    const have = new Set(Object.keys(cur.projects).map(key));
    let addedProjects = 0, addedMcp = 0;
    for (const [k, v] of Object.entries(src.projects || {})) if (!have.has(key(k))) { cur.projects[k] = v; addedProjects++; }
    cur.mcpServers = cur.mcpServers || {};
    for (const [k, v] of Object.entries(src.mcpServers || {})) if (!(k in cur.mcpServers)) { cur.mcpServers[k] = v; addedMcp++; }
    cur.githubRepoPaths = cur.githubRepoPaths || {};
    for (const [k, v] of Object.entries(src.githubRepoPaths || {})) {
      cur.githubRepoPaths[k] = [...new Set([...(cur.githubRepoPaths[k] || []), ...(Array.isArray(v) ? v : [])])];
    }
    this.ui.say(`.claude.json: ${addedProjects} project entries and ${addedMcp} MCP servers added (existing ones kept)`);
    if (this.dry) return;
    if (exists) await this.backup(claudeJson); else await fsp.mkdir(path.dirname(claudeJson), { recursive: true });
    await fsp.writeFile(claudeJson + TMP, JSON.stringify(cur, null, 2));
    await retryBusy(() => fsp.rename(claudeJson + TMP, claudeJson));
  }

  // User environment variables in the bundle that this PC doesn't have; set them with --apply-env.
  applyEnv(envData) {
    const cur = Object.keys(readUserEnv()).map((c) => c.toLowerCase());
    const missing = Object.keys(envData).filter((n) => !cur.includes(n.toLowerCase()));
    if (!missing.length) return;
    if (!this.args.applyEnv || this.dry) { this.ui.say(`User environment variables in the bundle not set here: ${missing.join(', ')}  (add --apply-env to set them)`); return; }
    for (const n of missing) {
      const v = this.mapText ? this.mapText(envData[n].value) : envData[n].value;
      // Written with its original type, so %VAR% references in REG_EXPAND_SZ values keep expanding.
      // The last line tells running programs the environment changed.
      const kind = envData[n].type === 'REG_EXPAND_SZ' ? 'ExpandString' : 'String';
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference = 'Stop'; $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true); $k.SetValue($env:CCM_N, $env:CCM_V, [Microsoft.Win32.RegistryValueKind]::$env:CCM_K); " +
        "[Environment]::SetEnvironmentVariable('CCMOVE_SETTING_CHANGED', $null, 'User')"], { env: { ...process.env, CCM_N: n, CCM_V: v, CCM_K: kind } });
      if (r.status !== 0) this.ui.warn('could not set ' + n);
    }
    this.ui.say(`Set user environment variables: ${missing.join(', ')} (open a new terminal to see them)`);
  }

  report() {
    const { st, dry, ui } = this;
    for (const [drive, n] of this.missingDrives) if (n) st.skipped.push(`${n} files for ${drive} (that drive doesn't exist on this PC; restore again with --map to put them elsewhere)`);
    const nextSteps = dry ? [] : [
      'Run claude and sign in with /login. Your login does not travel.',
      'Reinstall dependencies in each project: npm install, dotnet restore, pip install -r requirements.txt.',
      ...(this.maps.length ? ['Folders moved: in repos that use git worktrees, run git worktree repair.'] : []),
      'Sign in again where Windows keeps the login: git push (credential manager), gh auth login, Docker, Azure.',
    ];
    const secs = Math.round((Date.now() - this.t0) / 1000);
    ui.event({ t: 'restored', dry, written: st.written, same: st.same, keptNewer: st.keptNewer, merged: st.merged, failed: st.failed.length,
      backups: st.backups, secs, backupDir: st.backups ? this.backupDir : null, kept: st.kept.slice(0, LIST_CAP),
      skipped: st.skipped.slice(0, LIST_CAP),
      missingDrives: [...this.missingDrives].filter(([, n]) => n).map(([drive, files]) => ({ drive, files })), failedFiles: st.failed.slice(0, LIST_CAP), nextSteps },
    `${dry ? 'Would restore' : 'Restored'} ${st.written} files (${fmtBytes(st.bytes)} in bundle) in ${secs}s. ` +
      `${st.same} already identical, ${st.keptNewer} kept because this PC's copy is newer.`);
    if (st.backups) ui.say(`Replaced files were backed up to ${this.backupDir}`);
    for (const [title, items] of [['Kept newer local copies (use --force to overwrite):', st.kept], ['Skipped:', st.skipped],
      ['Could not be written (run unpack again to retry them):', st.failed]]) {
      if (items.length) { ui.say(title); printList(ui, items, 20); }
    }
    if (nextSteps.length) { ui.say('\nNext steps on this PC:'); nextSteps.forEach((s, i) => ui.say(`  ${i + 1}. ${s}`)); }
    // Files left out for a missing drive count as not restored, so scripts see exit code 2.
    let missing = 0;
    for (const n of this.missingDrives.values()) missing += n;
    return { failed: st.failed.length + missing };
  }
}

async function cmdUnpack(args, ui) {
  const src = args._[1];
  if (!src) fail('usage: ccmove unpack <bundle.ccm> [--dry-run] [--map OLD=NEW] [--apply-env] [--force]');
  const loc = locations(args);
  // Read the passphrase before the check below starts other programs: reading it removes it from
  // the environment those programs would inherit.
  const pass = await askPassphrase();
  if (!args.dryRun && claudeRunning(loc.claude)) fail('close every Claude Code window on this PC first, then run unpack again');

  let restore = null, envData = null, cjData = null;
  const unregister = ui.onInterrupt(() => restore && restore.removeTmpsNow());
  try {
    for await (const r of openDecrypted(src, pass)) {
      if (r.type === 'M') restore = new Restore(loc, args, ui, r.meta);
      else if (r.type === 'J') {
        if (r.meta.kind === JSON_KIND.env) envData = r.meta.data;
        if (r.meta.kind === JSON_KIND.claudeJson) cjData = r.meta.data;
      } else if (restore) await restore.record(r);
      else break; // a file before the manifest: reported below
    }
    if (!restore) fail('manifest missing from bundle');
    await restore.drain();
  } catch (e) {
    if (restore) {
      await restore.drain();
      if (restore.st.written && !restore.dry) e.message += `\n${restore.st.written} files were already restored; backups of anything replaced are in ${restore.backupDir}`;
    }
    ui.endProgress();
    throw e;
  } finally {
    unregister();
  }
  ui.endProgress();
  if (cjData && !args.noClaude) await restore.mergeClaudeJson(cjData);
  if (envData && !args.noSecrets && !args.noEnv) restore.applyEnv(envData);
  return restore.report();
}

// verify: decrypt and read every record, write nothing.
async function cmdVerify(args, ui) {
  const src = args._[1];
  if (!src) fail('usage: ccmove verify <bundle.ccm>');
  let files = 0, bytes = 0;
  for await (const r of openDecrypted(src, await askPassphrase())) {
    if (r.type !== 'F') continue;
    for await (const c of r.chunks()) bytes += c.length;
    files++;
    ui.progress({ t: 'progress', files, bytes }, `${files} files, ${fmtBytes(bytes)}`);
  }
  ui.endProgress();
  ui.event({ t: 'verified', files, bytes }, `The bundle is fine: ${files} files, ${fmtBytes(bytes)}, passphrase correct.`);
}

module.exports = { cmdUnpack, cmdVerify, decide, policyFor };
