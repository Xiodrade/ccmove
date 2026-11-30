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

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { fail, fmtBytes, norm, lc, isUnder, encodeProject, readJson, retryBusy, askHidden, claudeRunning } = require('./util');
const { locations, readUserEnv } = require('./discover');
const { Decryptor } = require('./frames');
const { openBundle, readRecords } = require('./bundle');

const SMALL_FILE = 4 << 20;        // bodies up to this size are written by the parallel pool
const WRITE_PARALLEL = 24;
const WRITE_BYTES_WAITING = 128 << 20;
const SAME_TIME_MS = 2000;         // file dates within this are "the same"; FAT and zips round to 2 s
const TMP = '.ccmove-tmp';

// ---------------------------------------------------------------- moving paths

// --map OLD=NEW pairs plus the automatic old-home -> new-home map, longest first.
function buildMaps(mapArgs, manifest, loc) {
  const maps = mapArgs.map((m) => {
    const i = m.indexOf('=');
    const from = m.slice(0, i), to = m.slice(i + 1);
    if (i < 1 || !path.isAbsolute(from) || !path.isAbsolute(to)) fail('--map takes OLD=NEW full paths, e.g. --map "C:\\Dev=D:\\Dev"');
    return [norm(from), norm(to)];
  });
  if (lc(manifest.home) !== lc(loc.home) && !maps.some(([o]) => lc(o) === lc(manifest.home))) maps.push([norm(manifest.home), loc.home]);
  return maps.sort((a, b) => b[0].length - a[0].length);
}

const matchMap = (p, maps) => maps.find(([o]) => isUnder(p, o)) || null;
function mapPath(p, maps) {
  const m = matchMap(p, maps);
  if (!m) return p;
  const rest = norm(p).slice(norm(m[0]).length).replace(/^[\\/]/, '');
  return rest ? path.join(m[1], rest) : m[1];
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Rewrites old paths inside text (transcripts, .claude.json, env values): the raw, JSON-escaped and
// forward-slash forms. A match must end where a path ends, so mapping C:\Dev leaves C:\Dev2 and
// C:\Dev-old alone. Folder names can contain spaces, so a space doesn't count as an end.
function textMapper(maps) {
  if (!maps.length) return null;
  const end = '(?=$|[\\\\/"\'`;,)\\]}>\\r\\n])';
  const rules = [];
  for (const [o, n] of maps) {
    const forms = [[o, n], [o.replace(/\\/g, '\\\\'), n.replace(/\\/g, '\\\\')], [o.replace(/\\/g, '/'), n.replace(/\\/g, '/')]];
    for (const [a, b] of forms) {
      // A drive root ("C:\") already ends in a separator.
      const re = /[\\/]$/.test(a) ? escRe(a) : escRe(a) + end;
      rules.push([new RegExp(re, 'gi'), b]);
    }
  }
  return (s) => rules.reduce((acc, [re, b]) => acc.replace(re, () => b), s);
}

// The session folder name under ~/.claude/projects for its new location. The real path comes from
// the manifest (bundles made before it was recorded fall back to an exact name match).
function movedSessionFolder(enc, manifest, maps) {
  const cwd = manifest.encPath && manifest.encPath[enc];
  if (cwd) {
    const m = matchMap(cwd, maps);
    if (!m) return enc;
    const eo = encodeProject(norm(m[0]));
    return enc.toLowerCase().startsWith(eo.toLowerCase()) ? encodeProject(m[1]) + enc.slice(eo.length) : encodeProject(mapPath(cwd, maps));
  }
  const exact = maps.find(([o]) => encodeProject(o).toLowerCase() === enc.toLowerCase());
  return exact ? encodeProject(exact[1]) : enc;
}

// Where a record goes on this PC. Throws on anything that would leave its area.
function destination(meta, loc, manifest, maps) {
  const rel = String(meta.p).split(/[\\/]/);
  if (rel.some((s) => s === '..' || s === '.' || s === '' || s.includes(':'))) fail('unsafe path in bundle: ' + meta.p);
  const base = { claude: loc.claude, home: loc.home, appdata: loc.appdata, project: meta.b && mapPath(meta.b, maps) }[meta.a];
  if (!base) fail('bad area in bundle: ' + meta.a);
  if (meta.a === 'claude' && rel[0] === 'projects' && rel.length > 1) rel[1] = movedSessionFolder(rel[1], manifest, maps);
  const dest = path.join(base, ...rel);
  if (!isUnder(dest, base) || lc(dest) === lc(base)) fail('unsafe path in bundle: ' + meta.p);
  return { base, dest, rel };
}

// ---------------------------------------------------------------- deciding

// What to do with an incoming file, given what's at its destination now (null = nothing).
function decide(existing, meta, size, { isCreds, newerWins, force }) {
  if (!existing) return 'write';
  if (existing.isSymbolicLink() || !existing.isFile()) return 'notFile';
  if (isCreds) return 'keepLogin';
  if (existing.size === size && Math.abs(existing.mtimeMs - meta.m) < SAME_TIME_MS) return 'same';
  if (newerWins && !force && existing.mtimeMs > meta.m + SAME_TIME_MS) return 'keptNewer';
  return 'write';
}

const lstatOrNull = (p) => fsp.lstat(p).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });

// ---------------------------------------------------------------- unpack

async function cmdUnpack(args, ui) {
  const src = args._[1];
  if (!src) fail('usage: ccmove unpack <bundle.ccm> [--dry-run] [--map OLD=NEW] [--apply-env] [--force]');
  const dry = !!args.dryRun;
  const loc = locations(args);
  if (!dry && claudeRunning()) fail('close every Claude Code window on this PC first, then run unpack again');
  const pass = await askHidden('Bundle passphrase: ');

  const raw = openBundle(src);
  const dec = new Decryptor(pass);
  raw.on('error', (e) => dec.destroy(e));
  raw.pipe(dec);

  const backupDir = path.join(loc.home, '.ccmove-backup', new Date().toISOString().replace(/[:.]/g, '-'));
  const st = { written: 0, same: 0, keptNewer: 0, merged: 0, backups: 0, bytes: 0, kept: [], skipped: [], failed: [] };
  let manifest = null, maps = [], mapText = null, envData = null, cjData = null;
  const safeDirs = new Set();
  const tmps = new Set(); // temp files being written, removed if we stop early
  const t0 = Date.now();
  const tick = () => ui.progress({ t: 'progress', files: st.written + st.same, bytes: st.bytes }, `${st.written + st.same} files, ${fmtBytes(st.bytes)}`);

  // Creates missing folders between base and dest, refusing to go through a link or junction.
  async function safeParent(base, dir) {
    const chain = [];
    for (let d = dir; isUnder(d, base); d = path.dirname(d)) { chain.unshift(d); if (lc(d) === lc(base)) break; }
    for (const d of chain) {
      if (safeDirs.has(lc(d))) continue;
      const s = await lstatOrNull(d);
      if (s && (s.isSymbolicLink() || !s.isDirectory())) return false;
      if (!s && !dry) await fsp.mkdir(d, { recursive: d === chain[0] });
      safeDirs.add(lc(d));
    }
    return true;
  }

  async function backup(p) {
    const b = path.join(backupDir, p.replace(/^([a-z]):/i, '$1'));
    await fsp.mkdir(path.dirname(b), { recursive: true });
    await fsp.copyFile(p, b);
    st.backups++;
  }

  // Applies a decision: count it, or back up and move the finished temp file into place.
  async function settle(verdict, dest, meta, existing, writeTmp) {
    if (verdict === 'same') { st.same++; return; }
    if (verdict === 'keptNewer') { st.keptNewer++; st.kept.push(dest); return; }
    if (verdict === 'notFile') { st.skipped.push(dest + ' (not a regular file here)'); return; }
    if (verdict === 'keepLogin') { st.skipped.push(dest + " (kept this PC's own login)"); return; }
    if (!dry) {
      const tmp = dest + TMP;
      if (writeTmp) { tmps.add(tmp); await writeTmp(tmp); }
      if (existing) await backup(dest);
      await retryBusy(() => fsp.rename(tmp, dest));
      tmps.delete(tmp);
      const t = new Date(meta.m);
      await fsp.utimes(dest, t, t).catch(() => {});
    }
    st.written++;
    tick();
  }

  // Merges history.jsonl: keeps this PC's lines and adds the bundle's new ones.
  async function mergeHistory(dest, body) {
    const mine = await fsp.readFile(dest, 'utf8');
    const have = new Set(mine.split(/\r?\n/));
    const add = body.toString('utf8').split(/\r?\n/).filter((l) => l && !have.has(l));
    if (!dry && add.length) {
      await backup(dest);
      await fsp.writeFile(dest, mine.replace(/\n?$/, '\n') + add.join('\n') + '\n');
    }
    st.merged++;
  }

  // Small files: written by a pool, many at once, without holding up the bundle reader.
  const pool = new Set(); let poolBytes = 0;
  async function inPool(bytes, dest, job) {
    while (pool.size >= WRITE_PARALLEL || (poolBytes > WRITE_BYTES_WAITING && pool.size)) await Promise.race(pool);
    poolBytes += bytes;
    const p = job().catch((e) => { st.failed.push(`${dest}: ${e.code || e.message}`); })
      .finally(() => { pool.delete(p); poolBytes -= bytes; });
    pool.add(p);
  }

  try {
    for await (const r of readRecords(dec)) {
      if (r.type === 'M') {
        manifest = r.meta; maps = buildMaps(args.map, manifest, loc); mapText = textMapper(maps);
        ui.say(`Bundle from ${manifest.host} (${manifest.user}), made ${manifest.created}`);
        maps.forEach(([o, n]) => ui.say(`  path map: ${o} -> ${n}`));
        if (!args.noProjects) {
          for (const root of manifest.roots || []) {
            const drive = path.parse(mapPath(root, maps)).root;
            if (!fs.existsSync(drive)) fail(`drive ${drive} doesn't exist on this PC. Use --map "${root}=<new folder>" to put ${root} somewhere else`);
          }
        }
        continue;
      }
      if (r.type === 'J') { if (r.meta.kind === 'env') envData = r.meta.data; if (r.meta.kind === 'claudejson') cjData = r.meta.data; continue; }
      if (!manifest) fail('manifest missing from bundle');

      const meta = r.meta;
      const { base, dest, rel } = destination(meta, loc, manifest, maps);
      const off = (meta.a === 'claude' && args.noClaude) || (meta.a === 'project' && args.noProjects) ||
        ((meta.a === 'home' || meta.a === 'appdata') && args.noSecrets);
      if (off) continue;
      if (r.type === 'D') {
        if (!(await safeParent(base, dest))) st.skipped.push(dest + ' (under a symlink/junction)');
        continue;
      }

      const name = rel[rel.length - 1];
      const top = meta.a === 'claude' && rel.length === 1;
      const opts = {
        isCreds: top && name === '.credentials.json',
        newerWins: meta.a !== 'claude' || rel[0] === 'projects',
        force: !!args.force,
      };
      const isHistory = top && name === 'history.jsonl';
      const rewrite = mapText && (meta.a === 'claude' && /\.(json|jsonl)$/i.test(name));
      if (!(await safeParent(base, path.dirname(dest)))) { st.skipped.push(dest + ' (under a symlink/junction)'); continue; }

      if (isHistory || (typeof meta.s === 'number' && meta.s <= SMALL_FILE)) {
        const parts = [];
        for await (const c of r.chunks()) { parts.push(c); st.bytes += c.length; }
        if (!(await r.end())) continue;
        let body = Buffer.concat(parts);
        await inPool(body.length, dest, async () => {
          if (rewrite) body = Buffer.from(mapText(body.toString('utf8')), 'utf8');
          const existing = await lstatOrNull(dest);
          if (isHistory && existing && existing.isFile()) return mergeHistory(dest, body);
          await settle(decide(existing, meta, body.length, opts), dest, meta, existing, (tmp) => fsp.writeFile(tmp, body));
        });
        continue;
      }

      // A big file streams into its temp file; paths are rewritten line by line so a multi-GB
      // transcript never sits in memory.
      const existing = await lstatOrNull(dest);
      const early = decide(existing, meta, -1, { ...opts, force: true }); // only notFile/keepLogin are known yet
      const tmp = dest + TMP;
      const writing = !dry && (early === 'write' || early === 'same');
      let fh = null, size = 0, writeErr = null;
      if (writing) { tmps.add(tmp); fh = await fsp.open(tmp, 'w'); }
      const decoder = rewrite ? new StringDecoder('utf8') : null;
      let carry = '';
      const emit = async (b) => { size += b.length; if (fh && !writeErr) await fh.write(b).catch((e) => { writeErr = e; }); };
      for await (const c of r.chunks()) {
        st.bytes += c.length;
        if (!decoder) { await emit(c); continue; }
        const text = carry + decoder.write(c);
        const cut = text.lastIndexOf('\n');
        if (cut < 0) { carry = text; continue; }
        carry = text.slice(cut + 1);
        await emit(Buffer.from(mapText(text.slice(0, cut + 1)), 'utf8'));
      }
      if (decoder) { const rest = carry + decoder.end(); if (rest) await emit(Buffer.from(mapText(rest), 'utf8')); }
      if (fh) await fh.close();
      const packedOk = await r.end();
      const verdict = decide(existing, meta, size, opts);
      if (!packedOk || writeErr || verdict !== 'write') {
        if (fh) { await fsp.unlink(tmp).catch(() => {}); tmps.delete(tmp); }
        if (writeErr) st.failed.push(`${dest}: ${writeErr.code || writeErr.message}`);
        else if (packedOk) await settle(verdict, dest, meta, existing, null);
        continue;
      }
      try { await settle('write', dest, meta, existing, null); }
      catch (e) { st.failed.push(`${dest}: ${e.code || e.message}`); }
    }
    await Promise.all(pool);
    for (const t of tmps) await fsp.unlink(t).catch(() => {}); // left by files that failed to write
  } catch (e) {
    await Promise.allSettled(pool);
    for (const t of tmps) await fsp.unlink(t).catch(() => {});
    ui.endProgress();
    if (st.written && !dry) e.message += `\n${st.written} files were already restored; backups of anything replaced are in ${backupDir}`;
    throw e;
  }
  ui.endProgress();

  if (cjData && !args.noClaude) await mergeClaudeJson(loc, cjData, mapText, dry, backup, ui);
  if (envData && !args.noSecrets && !args.noEnv) applyEnv(envData, mapText, args, dry, ui);

  const nextSteps = dry ? [] : [
    'Run claude and sign in with /login. Your login does not travel.',
    'Reinstall dependencies in each project: npm install, dotnet restore, pip install -r requirements.txt.',
    ...(maps.length ? ['Folders moved: in repos that use git worktrees, run git worktree repair.'] : []),
    'Sign in again where Windows keeps the login: git push (credential manager), gh auth login, Docker, Azure.',
  ];
  const secs = Math.round((Date.now() - t0) / 1000);
  ui.event({ t: 'restored', dry, written: st.written, same: st.same, keptNewer: st.keptNewer, merged: st.merged, failed: st.failed.length,
    backups: st.backups, secs, backupDir: st.backups ? backupDir : null, kept: st.kept.slice(0, 200), skipped: st.skipped.slice(0, 200),
    failedFiles: st.failed.slice(0, 200), nextSteps },
  `${dry ? 'Would restore' : 'Restored'} ${st.written} files (${fmtBytes(st.bytes)} in bundle) in ${secs}s. ` +
    `${st.same} already identical, ${st.keptNewer} kept because this PC's copy is newer.`);
  if (st.backups) ui.say(`Replaced files were backed up to ${backupDir}`);
  const list = (title, items) => { if (!items.length) return; ui.say(title); items.slice(0, 20).forEach((x) => ui.say('  ' + x)); if (items.length > 20) ui.say(`  ...and ${items.length - 20} more`); };
  list('Kept newer local copies (use --force to overwrite):', st.kept);
  list('Skipped:', st.skipped);
  list('Could not be written (run unpack again to retry them):', st.failed);
  if (nextSteps.length) { ui.say('\nNext steps on this PC:'); nextSteps.forEach((s, i) => ui.say(`  ${i + 1}. ${s}`)); }
  if (st.failed.length) process.exitCode = 2;
}

async function mergeClaudeJson(loc, src, mapText, dry, backup, ui) {
  if (mapText) src = JSON.parse(mapText(JSON.stringify(src)));
  const exists = fs.existsSync(loc.claudeJson);
  const cur = exists ? readJson(loc.claudeJson, null) : {};
  if (!cur) { ui.warn(`could not read ${loc.claudeJson}, leaving it alone`); return; }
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
  ui.say(`.claude.json: ${addedProjects} project entries and ${addedMcp} MCP servers added (existing ones kept)`);
  if (dry) return;
  if (exists) await backup(loc.claudeJson); else await fsp.mkdir(path.dirname(loc.claudeJson), { recursive: true });
  await fsp.writeFile(loc.claudeJson + TMP, JSON.stringify(cur, null, 2));
  await retryBusy(() => fsp.rename(loc.claudeJson + TMP, loc.claudeJson));
}

function applyEnv(envData, mapText, args, dry, ui) {
  const cur = Object.keys(readUserEnv()).map((c) => c.toLowerCase());
  const missing = Object.keys(envData).filter((n) => !cur.includes(n.toLowerCase()));
  if (!missing.length) return;
  if (!args.applyEnv || dry) { ui.say(`User environment variables in the bundle not set here: ${missing.join(', ')}  (add --apply-env to set them)`); return; }
  const { spawnSync } = require('child_process');
  for (const n of missing) {
    const v = mapText ? mapText(envData[n].value) : envData[n].value;
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      '[Environment]::SetEnvironmentVariable($env:CCM_N, $env:CCM_V, "User")'], { env: { ...process.env, CCM_N: n, CCM_V: v } });
    if (r.status !== 0) ui.warn('could not set ' + n);
  }
  ui.say(`Set user environment variables: ${missing.join(', ')} (open a new terminal to see them)`);
}

// verify: decrypt and read every record, write nothing.
async function cmdVerify(args, ui) {
  const src = args._[1];
  if (!src) fail('usage: ccmove verify <bundle.ccm>');
  const pass = await askHidden('Bundle passphrase: ');
  const raw = openBundle(src);
  const dec = new Decryptor(pass);
  raw.on('error', (e) => dec.destroy(e));
  raw.pipe(dec);
  let files = 0, bytes = 0;
  for await (const r of readRecords(dec)) {
    if (r.type !== 'F') continue;
    for await (const c of r.chunks()) bytes += c.length;
    files++;
    ui.progress({ t: 'progress', files, bytes }, `${files} files, ${fmtBytes(bytes)}`);
  }
  ui.endProgress();
  ui.event({ t: 'verified', files, bytes }, `The bundle is fine: ${files} files, ${fmtBytes(bytes)}, passphrase correct.`);
}

module.exports = { cmdUnpack, cmdVerify, buildMaps, mapPath, textMapper, movedSessionFolder, destination };
