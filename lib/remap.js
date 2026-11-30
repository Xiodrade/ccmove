'use strict';
// Putting folders somewhere else on the new PC (--map OLD=NEW, plus old home -> new home).
// Paths are moved by the single longest matching map, the same way for files, session folders
// and text, so they can never disagree.

const path = require('path');
const { fail, norm, lc, isUnder, encodeProject } = require('./util');

// --map OLD=NEW pairs plus the automatic old-home -> new-home map, longest first.
function buildMaps(mapArgs, manifest, loc) {
  const maps = mapArgs.map((m) => {
    const i = m.indexOf('=');
    const from = m.slice(0, i), to = m.slice(i + 1);
    if (i < 1 || !path.isAbsolute(from) || !path.isAbsolute(to)) fail('--map takes OLD=NEW full paths, e.g. --map "C:\\Dev=D:\\Dev"');
    return [norm(from), norm(to)];
  });
  const seen = new Set();
  for (const [o] of maps) { if (seen.has(lc(o))) fail(`--map lists ${o} twice`); seen.add(lc(o)); }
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
const PATH_END = '(?=$|[\\\\/"\'`;,)\\]}>\\r\\n])';

// Rewrites old paths inside text (transcripts, .claude.json, env values) in one pass: every form of
// every map (raw, JSON-escaped, forward slashes) in one regex, longest first, so each spot changes once
// and overlapping maps can't rewrite each other's output. A match must start where a path starts
// (so "grpc://" never looks like "C:/") and end where a path ends (so C:\Dev leaves C:\Dev2 alone).
// Folder names can contain spaces, so a space doesn't count as an end. In JSON text a path often
// follows an escape like \n or \t; that escape counts as a start even though it ends in a letter.
const PATH_START = '(?<=^|[^A-Za-z0-9]|\\\\[nrtbf]|\\\\u[0-9A-Fa-f]{4})';
const SEP = /[\\/]$/;

// Text pairs for one map. When exactly one side is a drive root ("E:\"), both sides get a trailing
// separator so "E:\proj" becomes "D:\Code\proj", not "D:\Codeproj"; the bare folder maps to the root.
function textPairs([o, n]) {
  if (SEP.test(o) && !SEP.test(n)) return [[o, n + '\\']];
  if (!SEP.test(o) && SEP.test(n)) return [[o + '\\', n], [o, n]];
  return [[o, n]];
}

function textMapper(maps) {
  if (!maps.length) return null;
  const forms = [];
  for (const [o, n] of maps.flatMap(textPairs)) {
    forms.push([o, n], [o.replace(/\\/g, '\\\\'), n.replace(/\\/g, '\\\\')], [o.replace(/\\/g, '/'), n.replace(/\\/g, '/')]);
  }
  forms.sort((a, b) => b[0].length - a[0].length);
  // One capture group per form, so the replacement is picked by which group matched, never by
  // re-folding the matched text (which can differ for letters like Greek sigma).
  const alts = forms.map(([a]) => `(${escRe(a)})` + (SEP.test(a) ? '' : PATH_END)); // a form ending in a separator needs no end check
  const re = new RegExp(`${PATH_START}(?:${alts.join('|')})`, 'gi');
  return (s) => s.replace(re, (...m) => forms[m.slice(1, forms.length + 1).findIndex((g) => g !== undefined)][1]);
}

// The session folder name under ~/.claude/projects for its new location. The real path comes from
// the manifest (bundles made before it was recorded fall back to an exact name match).
function movedSessionFolder(enc, manifest, maps) {
  const cwd = manifest.encPath && manifest.encPath[enc];
  if (cwd) return matchMap(cwd, maps) ? encodeProject(mapPath(cwd, maps)) : enc;
  const exact = maps.find(([o]) => encodeProject(o).toLowerCase() === enc.toLowerCase());
  return exact ? encodeProject(exact[1]) : enc;
}

// Where a record goes on this PC, and the folder it must stay inside. Throws on anything that would
// leave its area. Project files are mapped by their full path, so a map on a folder inside a packed
// root moves that folder's files too, not just its sessions. `folder` is set for empty-folder
// records, which may be the mapped folder itself.
function destination(meta, loc, manifest, maps, { folder = false } = {}) {
  const rel = String(meta.p).split(/[\\/]/);
  if (rel.some((s) => s === '..' || s === '.' || s === '' || s.includes(':'))) fail('unsafe path in bundle: ' + meta.p);
  if (meta.a === 'claude' && rel[0] === 'projects' && rel.length > 1) rel[1] = movedSessionFolder(rel[1], manifest, maps);
  let base, dest;
  if (meta.a === 'project') {
    if (!meta.b) fail('bad record in bundle: project file without its folder');
    const src = path.join(meta.b, ...rel);
    const m = matchMap(src, maps);
    dest = mapPath(src, maps);
    // A map strictly inside the packed root wins: the file must stay inside that map's target.
    // Otherwise it stays inside the root's new place.
    base = m && isUnder(m[0], meta.b) && lc(m[0]) !== lc(meta.b) ? m[1] : mapPath(meta.b, maps);
  } else {
    base = { claude: loc.claude, home: loc.home, appdata: loc.appdata }[meta.a];
    if (!base) fail('bad area in bundle: ' + meta.a);
    dest = path.join(base, ...rel);
  }
  if (!isUnder(dest, base) || (lc(dest) === lc(base) && !folder)) fail('unsafe path in bundle: ' + meta.p);
  return { base, dest, rel };
}

// Drives the restore will write to: each project root's new place and each map's target.
function targetDrives(manifest, maps) {
  const places = [...(manifest.roots || []).map((r) => mapPath(r, maps)), ...maps.map(([, n]) => n)];
  return [...new Set(places.map((p) => path.parse(p).root.toUpperCase()))];
}

module.exports = { buildMaps, matchMap, mapPath, textMapper, movedSessionFolder, destination, targetDrives };
