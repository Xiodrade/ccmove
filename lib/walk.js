'use strict';
// Walking the folders to pack. One walker serves pack, the dry run and the GUI scan.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { norm, mapLimit } = require('./util');
const { CLAUDE_SKIP_TOP, presentExtras } = require('./discover');

// Folders never worth moving: dependencies and build output, rebuilt on the new PC.
const EXCLUDE_DIRS = new Set([
  'node_modules', '.vs', '.vite', '.next', '.nuxt', '.turbo', '.parcel-cache', '.svelte-kit',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.venv', 'venv', '.angular', '.cache',
]);
const DOTNET_OUTPUT = new Set(['bin', 'obj']); // only next to a .NET project file
const OWN_FILES = /\.ccm(\.\d{3})?$|\.ccmove-tmp$/i; // our own bundles and temp files
const STAT_PARALLEL = 16;

const newStats = () => ({ files: 0, bytes: 0, errors: [], links: [], excluded: [], secrets: [] });

// Yields { abs, rel, size, mtimeMs } per file, and { dir: true, abs, rel } per empty folder.
// Never follows symlinks or junctions.
async function* walk(base, opts, stats, rel = '') {
  const dir = rel ? path.join(base, rel) : base;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { stats.errors.push(`${dir}: ${e.code || e.message}`); return; }
  if (!entries.length && rel) { yield { dir: true, abs: dir, rel }; return; }
  const dotnet = entries.some((e) => e.isFile() && /\.(cs|fs|vb)proj$/i.test(e.name));

  // Decide from names first, then lstat the keepers in parallel: on Windows each lstat opens the
  // file, and antivirus makes doing them one by one the slowest part of a pack.
  const keep = [];
  for (const e of entries) {
    const r = rel ? rel + '\\' + e.name : e.name;
    const abs = path.join(base, r);
    if (!rel && opts.skipTop && opts.skipTop.has(e.name)) continue;
    if (opts.skip && opts.skip.has(abs.toLowerCase())) continue;
    if (e.isSymbolicLink()) { stats.links.push(abs); continue; }
    if (e.isDirectory()) {
      const nm = e.name.toLowerCase();
      if (opts.excludeDirs && (opts.excludeDirs.has(nm) || (dotnet && DOTNET_OUTPUT.has(nm)))) { stats.excluded.push(abs); continue; }
      keep.push({ r, abs, isDir: true });
    } else if (e.isFile() && !OWN_FILES.test(e.name)) {
      keep.push({ r, abs, isDir: false });
    }
  }
  const st = await mapLimit(keep, STAT_PARALLEL, (k) => fsp.lstat(k.abs).catch((err) => err));
  for (let i = 0; i < keep.length; i++) {
    const k = keep[i], s = st[i];
    if (s instanceof Error) { if (!k.isDir) stats.errors.push(`${k.abs}: ${s.code}`); continue; }
    if (s.isSymbolicLink()) { stats.links.push(k.abs); continue; }
    if (k.isDir) yield* walk(base, opts, stats, k.r);
    else yield { abs: k.abs, rel: k.r, size: s.size, mtimeMs: s.mtimeMs };
  }
}

// Which --no-* option leaves each area out. Pack and unpack both use this.
const areaIncluded = (area, opts) => ({ claude: !opts.noClaude, project: !opts.noProjects, home: !opts.noSecrets, appdata: !opts.noSecrets })[area];

// Every source area, in order: Claude data, secrets, then project folders.
// `skip` holds absolute paths the person unchecked in the GUI.
function planAreas(loc, opts, roots, selection) {
  const skip = selection ? new Set(selection.skip.map((p) => norm(p).toLowerCase())) : null;
  const areas = [];
  if (areaIncluded('claude', opts) && fs.existsSync(loc.claude)) {
    const skipTop = new Set(CLAUDE_SKIP_TOP);
    if (opts.includeCredentials) skipTop.delete('.credentials.json');
    for (const n of fs.readdirSync(loc.claude)) if (n.startsWith('.last-')) skipTop.add(n);
    areas.push({ area: 'claude', base: loc.claude, opts: { skipTop, skip } });
  }
  if (areaIncluded('home', opts)) for (const x of presentExtras(loc)) areas.push({ ...x, opts: { skip } });
  if (areaIncluded('project', opts)) {
    const excludeDirs = new Set([...EXCLUDE_DIRS, ...opts.exclude.map((x) => String(x).toLowerCase())]);
    for (const r of roots) areas.push({ area: 'project', base: r, opts: { excludeDirs, skip } });
  }
  return areas;
}

// Walks one area. Secret entries name a single file or folder ("only") inside their base.
async function* walkArea(a, stats) {
  if (!a.only) { yield* walk(a.base, a.opts, stats); return; }
  const abs = path.join(a.base, a.only);
  if (a.opts.skip && a.opts.skip.has(abs.toLowerCase())) return;
  let st;
  try { st = await fsp.lstat(abs); } catch { return; }
  if (st.isSymbolicLink()) { stats.links.push(abs); return; }
  if (st.isFile()) { yield { abs, rel: a.only, size: st.size, mtimeMs: st.mtimeMs }; return; }
  for await (const f of walk(abs, a.opts, stats)) yield { ...f, rel: a.only + '\\' + f.rel };
}

module.exports = { newStats, areaIncluded, planAreas, walkArea };
