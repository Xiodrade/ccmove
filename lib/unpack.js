'use strict';
// unpack and verify: read a bundle and put everything back, never deleting anything.
//
// Rules for a file that already exists on this PC:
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
const { fail, fmtBytes, lc, isUnder, readJson, retryBusy, askPassphrase, claudeRunning } = require('./util');
const { locations, readUserEnv } = require('./discover');
const { areaIncluded } = require('./walk');
const { CHUNK, Decryptor } = require('./frames');
const { openBundle, readRecords, JSON_KIND } = require('./bundle');
const { buildMaps, textMapper, destination, targetDrives } = require('./remap');
const { LIST_CAP } = require('./scan');

const SMALL_FILE = CHUNK;          // same limit pack uses to read files whole
const WRITE_PARALLEL = 24;
const WRITE_BYTES_WAITING = 128 << 20;
const SAME_TIME_MS = 2000;         // file dates within this are "the same"; FAT and zips round to 2 s
const TMP = '.ccmove-tmp';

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

// Everything one restore run tracks, and the steps that change files.
class Restore {
  constructor(loc, args, ui) {
    Object.assign(this, { loc, args, ui, dry: !!args.dryRun, maps: [], mapText: null });
    this.backupDir = path.join(loc.home, '.ccmove-backup', new Date().toISOString().replace(/[:.]/g, '-'));
    this.st = { written: 0, same: 0, keptNewer: 0, merged: 0, backups: 0, bytes: 0, kept: [], skipped: [], failed: [] };
    this.safeDirs = new Set();
    this.tmps = new Set();  // temp files being written; removed if we stop early
    this.pool = new Set();  // small files being written in parallel
    this.poolBytes = 0;
    this.t0 = Date.now();
  }

  tick() { this.ui.progress({ t: 'progress', files: this.st.written + this.st.same, bytes: this.st.bytes }, `${this.st.written + this.st.same} files, ${fmtBytes(this.st.bytes)}`); }
  failed(dest, e) { this.st.failed.push(`${dest}: ${e.code || e.message}`); }
  count(verdict, dest) {
    if (verdict === 'same') this.st.same++;
    else if (verdict === 'keptNewer') { this.st.keptNewer++; this.st.kept.push(dest); }
    else if (verdict === 'notFile') this.st.skipped.push(dest + ' (not a regular file here)');
    else if (verdict === 'keepLogin') this.st.skipped.push(dest + " (kept this PC's own login)");
  }
  rewrite(buf) { return this.mapText ? Buffer.from(this.mapText(buf.toString('utf8')), 'utf8') : buf; }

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

  // Puts a finished temp file in place: backup of what was there, rename, original date.
  // writeTmp writes the temp file first when it isn't written yet (small files).
  async commit(dest, meta, existing, writeTmp) {
    if (!this.dry) {
      const tmp = dest + TMP;
      this.tmps.add(tmp);
      if (writeTmp) await writeTmp(tmp);
      if (existing) await this.backup(dest);
      await retryBusy(() => fsp.rename(tmp, dest));
      this.tmps.delete(tmp);
      const t = new Date(meta.m);
      await fsp.utimes(dest, t, t).catch(() => {});
    }
    this.st.written++;
    this.tick();
  }

  // history.jsonl: keep this PC's lines and add the bundle's new ones.
  async mergeHistory(dest, body) {
    const mine = await fsp.readFile(dest, 'utf8');
    const have = new Set(mine.split(/\r?\n/));
    const add = body.toString('utf8').split(/\r?\n/).filter((l) => l && !have.has(l));
    if (!this.dry && add.length) {
      await this.backup(dest);
      await fsp.writeFile(dest, mine.replace(/\n?$/, '\n') + add.join('\n') + '\n');
    }
    this.st.merged++;
  }

  // Runs a small-file job in the pool, so writes overlap with reading the bundle.
  async inPool(bytes, dest, job) {
    while (this.pool.size >= WRITE_PARALLEL || (this.poolBytes > WRITE_BYTES_WAITING && this.pool.size)) await Promise.race(this.pool);
    this.poolBytes += bytes;
    const p = job()
      .catch(async (e) => { this.failed(dest, e); await this.dropTmp(dest + TMP); })
      .finally(() => { this.pool.delete(p); this.poolBytes -= bytes; });
    this.pool.add(p);
  }

  // The body of a file record, or null if the file couldn't be read when it was packed.
  async collect(r) {
    const parts = [];
    for await (const c of r.chunks()) { parts.push(c); this.st.bytes += c.length; }
    return (await r.end()) ? Buffer.concat(parts) : null;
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

  // One file record. Everything that can be decided before reading the body is; then the body goes to
  // memory (small files, written by the pool) or straight into a temp file (big files).
  async file(r, { base, dest, meta, opts, isHistory, rewrite }) {
    let existing;
    try {
      if (!(await this.safeParent(base, path.dirname(dest)))) { this.st.skipped.push(dest + ' (under a symlink/junction)'); return r.end(); }
      existing = await lstatOrNull(dest);
    } catch (e) { this.failed(dest, e); return r.end(); }

    if (isHistory && existing && existing.isFile()) {
      const body = await this.collect(r);
      if (body) await this.inPool(body.length, dest, () => this.mergeHistory(dest, this.rewrite(body)));
      return;
    }
    const before = decide(existing, meta, rewrite ? NaN : meta.s, opts);
    if (before !== 'write') { if (await r.end()) this.count(before, dest); return; }

    if (isHistory || meta.s <= SMALL_FILE) {
      const body = await this.collect(r);
      if (!body) return;
      await this.inPool(body.length, dest, async () => {
        const data = rewrite ? this.rewrite(body) : body;
        const verdict = decide(existing, meta, data.length, opts);
        if (verdict !== 'write') return this.count(verdict, dest);
        await this.commit(dest, meta, existing, (tmp) => fsp.writeFile(tmp, data));
      });
      return;
    }

    const tmp = dest + TMP;
    let fh = null, writeErr = null, size = 0;
    if (!this.dry) {
      this.tmps.add(tmp);
      try { fh = await fsp.open(tmp, 'w'); } catch (e) { writeErr = e; }
    }
    for await (const piece of this.pieces(r, rewrite)) {
      size += piece.length;
      if (fh && !writeErr) await fh.write(piece).catch((e) => { writeErr = e; });
    }
    if (fh) await fh.close().catch((e) => { writeErr = writeErr || e; });
    const packedOk = await r.end();
    const verdict = packedOk && !writeErr ? decide(existing, meta, size, opts) : null;
    if (verdict !== 'write') {
      await this.dropTmp(tmp);
      if (writeErr) this.failed(dest, writeErr); else if (verdict) this.count(verdict, dest);
      return;
    }
    try { await this.commit(dest, meta, existing, null); } catch (e) { await this.dropTmp(tmp); this.failed(dest, e); }
  }

  async finish() {
    await Promise.all(this.pool);
    for (const t of this.tmps) await this.dropTmp(t); // from files that failed to write
  }

  async abort() {
    await Promise.allSettled(this.pool);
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
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '[Environment]::SetEnvironmentVariable($env:CCM_N, $env:CCM_V, "User")'], { env: { ...process.env, CCM_N: n, CCM_V: v } });
      if (r.status !== 0) this.ui.warn('could not set ' + n);
    }
    this.ui.say(`Set user environment variables: ${missing.join(', ')} (open a new terminal to see them)`);
  }

  report() {
    const { st, dry, ui } = this;
    const nextSteps = dry ? [] : [
      'Run claude and sign in with /login. Your login does not travel.',
      'Reinstall dependencies in each project: npm install, dotnet restore, pip install -r requirements.txt.',
      ...(this.maps.length ? ['Folders moved: in repos that use git worktrees, run git worktree repair.'] : []),
      'Sign in again where Windows keeps the login: git push (credential manager), gh auth login, Docker, Azure.',
    ];
    const secs = Math.round((Date.now() - this.t0) / 1000);
    ui.event({ t: 'restored', dry, written: st.written, same: st.same, keptNewer: st.keptNewer, merged: st.merged, failed: st.failed.length,
      backups: st.backups, secs, backupDir: st.backups ? this.backupDir : null, kept: st.kept.slice(0, LIST_CAP),
      skipped: st.skipped.slice(0, LIST_CAP), failedFiles: st.failed.slice(0, LIST_CAP), nextSteps },
    `${dry ? 'Would restore' : 'Restored'} ${st.written} files (${fmtBytes(st.bytes)} in bundle) in ${secs}s. ` +
      `${st.same} already identical, ${st.keptNewer} kept because this PC's copy is newer.`);
    if (st.backups) ui.say(`Replaced files were backed up to ${this.backupDir}`);
    const list = (title, items) => {
      if (!items.length) return;
      ui.say(title);
      items.slice(0, 20).forEach((x) => ui.say('  ' + x));
      if (items.length > 20) ui.say(`  ...and ${items.length - 20} more`);
    };
    list('Kept newer local copies (use --force to overwrite):', st.kept);
    list('Skipped:', st.skipped);
    list('Could not be written (run unpack again to retry them):', st.failed);
    if (nextSteps.length) { ui.say('\nNext steps on this PC:'); nextSteps.forEach((s, i) => ui.say(`  ${i + 1}. ${s}`)); }
    return { failed: st.failed.length };
  }
}

async function cmdUnpack(args, ui) {
  const src = args._[1];
  if (!src) fail('usage: ccmove unpack <bundle.ccm> [--dry-run] [--map OLD=NEW] [--apply-env] [--force]');
  const loc = locations(args);
  const pass = await askPassphrase(); // first, so the check below doesn't hand it to the programs it starts
  if (!args.dryRun && claudeRunning(loc.claude)) fail('close every Claude Code window on this PC first, then run unpack again');

  const restore = new Restore(loc, args, ui);
  const unregister = ui.onInterrupt(() => restore.removeTmpsNow());
  let manifest = null, envData = null, cjData = null;
  try {
    for await (const r of openDecrypted(src, pass)) {
      if (r.type === 'M') {
        manifest = r.meta;
        restore.maps = buildMaps(args.map, manifest, loc);
        restore.mapText = textMapper(restore.maps);
        ui.say(`Bundle from ${manifest.host} (${manifest.user}), made ${manifest.created}`);
        restore.maps.forEach(([o, n]) => ui.say(`  path map: ${o} -> ${n}`));
        for (const drive of targetDrives(args.noProjects ? { roots: [] } : manifest, restore.maps)) {
          if (!fs.existsSync(drive)) fail(`drive ${drive} doesn't exist on this PC. Use --map OLD=NEW to put those folders somewhere else`);
        }
        continue;
      }
      if (r.type === 'J') {
        if (r.meta.kind === JSON_KIND.env) envData = r.meta.data;
        if (r.meta.kind === JSON_KIND.claudeJson) cjData = r.meta.data;
        continue;
      }
      if (!manifest) fail('manifest missing from bundle');
      if (!areaIncluded(r.meta.a, args)) continue;
      const { base, dest, rel } = destination(r.meta, loc, manifest, restore.maps);
      if (r.type === 'D') {
        try { if (!(await restore.safeParent(base, dest))) restore.st.skipped.push(dest + ' (under a symlink/junction)'); }
        catch (e) { restore.failed(dest, e); }
        continue;
      }
      const name = rel[rel.length - 1];
      const top = r.meta.a === 'claude' && rel.length === 1;
      await restore.file(r, {
        base, dest, meta: r.meta,
        opts: { isCreds: top && name === '.credentials.json', newerWins: r.meta.a !== 'claude' || rel[0] === 'projects', force: !!args.force },
        isHistory: top && name === 'history.jsonl',
        rewrite: !!restore.mapText && r.meta.a === 'claude' && /\.(json|jsonl)$/i.test(name),
      });
    }
    await restore.finish();
  } catch (e) {
    await restore.abort();
    ui.endProgress();
    if (restore.st.written && !restore.dry) e.message += `\n${restore.st.written} files were already restored; backups of anything replaced are in ${restore.backupDir}`;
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

module.exports = { cmdUnpack, cmdVerify, decide };
