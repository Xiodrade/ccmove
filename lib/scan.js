'use strict';
// Looking without packing: `inventory`, `pack --dry-run`, and the GUI's scan.
// One walk produces the list of pickable items; the text report and the GUI both read that list.

const fs = require('fs');
const path = require('path');
const { fmtBytes, isUnder, readJson } = require('./util');
const { SECRET_RE, sessionFolders, sessionTitle, readUserEnv, presentExtras } = require('./discover');
const { newStats, walkArea } = require('./walk');

/**
 * The scan result (the GUI's `scan` event).
 * @typedef {object} Scan
 * @property {string[]} roots                project folders
 * @property {{path:string, why:string}[]} rejected   seen in sessions but not packed
 * @property {Object<string,string>} encPath session folder name -> the folder it belongs to
 * @property {Object<string,number>} excludedByRoot  build folders skipped per root
 * @property {Item[]} items
 * @property {string[]} env  user environment variable names
 * @property {string[]} mcp  MCP server names
 * @property {boolean} credentials           a Claude login exists
 * @property {string[]} secrets              secret-looking files inside the packed folders
 * @property {string[]} links  @property {string[]} errors
 * @property {number} files  @property {number} total  @property {number} at
 *
 * @typedef {object} Item  One checkbox. Unchecking it skips `paths`.
 * @property {'project'|'session'|'claude'|'secret'} group
 * @property {string[]} paths  @property {number} size  @property {number} files  @property {number} mtime
 * @property {string} [root] @property {string|null} [name]   project items (name null = loose files)
 * @property {string} [enc]  @property {string} [id] @property {'session'|'memory'|'other'} [kind] @property {string|null} [title]
 */
async function scan(loc, areas, roots, rejected, onProgress) {
  const stats = newStats();
  const items = new Map();
  const add = (key, init, f) => {
    let it = items.get(key);
    if (!it) { it = { ...init, size: 0, files: 0, mtime: 0 }; items.set(key, it); }
    it.size += f.size; it.files++;
    if (f.mtimeMs > it.mtime) it.mtime = f.mtimeMs;
    return it;
  };
  const transcripts = new Map(); // session item -> its .jsonl, for the title

  for (const a of areas) {
    for await (const f of walkArea(a, stats)) {
      if (f.dir) continue;
      stats.files++; stats.bytes += f.size;
      if (SECRET_RE.test(path.basename(f.abs))) stats.secrets.push(f.abs);
      onProgress(stats);
      const parts = f.rel.split('\\');
      if (a.area === 'claude' && parts[0] === 'projects' && parts.length >= 3) {
        // projects/<folder>/<session>.jsonl and projects/<folder>/<session>/… are one session.
        const enc = parts[1], top = parts.length === 3;
        const id = top ? parts[2].replace(/\.jsonl$/i, '') : parts[2];
        const isSession = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id);
        const encDir = path.join(a.base, 'projects', enc);
        const it = add(`s|${enc}|${isSession ? id : parts[2]}`, {
          group: 'session', enc, id: isSession ? id : parts[2],
          kind: isSession ? 'session' : parts[2] === 'memory' ? 'memory' : 'other',
          paths: isSession ? [path.join(encDir, id + '.jsonl'), path.join(encDir, id)] : [path.join(encDir, parts[2])],
        }, f);
        if (isSession && top) transcripts.set(it, f.abs);
      } else if (a.area === 'claude') {
        // A loose file directly under projects/ is its own item, so unchecking it never skips every session.
        const name = parts[0] === 'projects' ? parts.join('\\') : parts[0];
        add(`c|${name}`, { group: 'claude', name, paths: [path.join(a.base, name)] }, f);
      } else if (a.only) {
        const p = path.join(a.base, a.only);
        add(`x|${p}`, { group: 'secret', name: p, paths: [p] }, f);
      } else if (parts.length === 1) {
        add(`p|${a.base}|`, { group: 'project', root: a.base, name: null, paths: [] }, f).paths.push(f.abs);
      } else {
        add(`p|${a.base}|${parts[0]}`, { group: 'project', root: a.base, name: parts[0], paths: [path.join(a.base, parts[0])] }, f);
      }
    }
  }
  for (const [it, file] of transcripts) it.title = sessionTitle(file);

  const excludedByRoot = {};
  for (const x of stats.excluded) { const r = roots.find((root) => isUnder(x, root)); if (r) excludedByRoot[r] = (excludedByRoot[r] || 0) + 1; }
  /** @type {Scan} */
  return {
    roots, rejected, encPath: sessionFolders(loc.claude), excludedByRoot, items: [...items.values()],
    env: Object.keys(readUserEnv()), mcp: Object.keys(readJson(loc.claudeJson, {}).mcpServers || {}),
    credentials: fs.existsSync(path.join(loc.claude, '.credentials.json')),
    secrets: stats.secrets, links: stats.links, errors: stats.errors.slice(0, 200),
    excluded: stats.excluded.length, files: stats.files, total: stats.bytes, at: Date.now(),
  };
}

// `pack --dry-run` as text.
function printScan(s, ui) {
  ui.say('Dry run: nothing is written.\n');
  ui.say('Project folders:');
  s.roots.forEach((r) => ui.say('  + ' + r));
  if (s.rejected.length) { ui.say('Left out (add with --root PATH):'); s.rejected.forEach((r) => ui.say(`  - ${r.path}  [${r.why}]`)); }
  ui.say(`\nTotal: ${s.files} files, ${fmtBytes(s.total)} before compression`);
  const byGroup = {};
  for (const it of s.items) byGroup[it.group] = (byGroup[it.group] || 0) + it.size;
  for (const [g, v] of Object.entries(byGroup)) ui.say(`  ${g.padEnd(8)} ${fmtBytes(v)}`);
  ui.say('\nLargest items:');
  [...s.items].sort((a, b) => b.size - a.size).slice(0, 20).forEach((it) => ui.say(`  ${fmtBytes(it.size).padStart(9)}  ${it.paths[0] || it.root}`));
  ui.say(`\nSkipped build/dependency folders: ${s.excluded} (node_modules, bin/obj, .vite, ...)`);
  if (s.secrets.length) {
    ui.say(`\nSecret-looking files that WILL be packed (encrypted): ${s.secrets.length}`);
    s.secrets.slice(0, 60).forEach((p) => ui.say('  ' + p));
    if (s.secrets.length > 60) ui.say(`  ...and ${s.secrets.length - 60} more`);
  }
  printProblems({ links: s.links, errors: s.errors }, ui);
}

// Symlinks skipped and files that couldn't be read, after a scan or a pack.
function printProblems({ links, errors }, ui) {
  if (links.length) { ui.say(`Skipped ${links.length} symlinks/junctions (recreate by hand if you need them):`); links.slice(0, 20).forEach((l) => ui.say('  ' + l)); }
  if (errors.length) {
    ui.warn(`${errors.length} files could not be read (locked or in use) and were left out:`);
    errors.slice(0, 30).forEach((e) => ui.say('  ' + e));
    if (errors.length > 30) ui.say(`  ...and ${errors.length - 30} more`);
  }
}

// `inventory`: what would move, without walking every file.
function printInventory(loc, roots, rejected, ui) {
  ui.say('Claude Code data');
  ui.say('  ' + loc.claude);
  ui.say('  ' + loc.claudeJson + (fs.existsSync(loc.claudeJson) ? '' : '  (missing)'));
  ui.say('\nProject folders that will be packed (from your Claude sessions):');
  roots.forEach((r) => ui.say('  + ' + r));
  if (rejected.length) { ui.say('\nSeen in sessions but left out (add with --root PATH):'); rejected.forEach((r) => ui.say(`  - ${r.path}  [${r.why}]`)); }
  ui.say('\nSecrets and tool config found (paths only):');
  presentExtras(loc).forEach((x) => ui.say('  + ' + path.join(x.base, x.only)));
  const mcp = Object.keys(readJson(loc.claudeJson, {}).mcpServers || {});
  if (mcp.length) ui.say('  + MCP servers in .claude.json: ' + mcp.join(', '));
  const env = Object.keys(readUserEnv());
  if (env.length) ui.say('  + user environment variables: ' + env.join(', '));
  if (fs.existsSync(path.join(loc.claude, '.credentials.json'))) ui.say('  ~ Claude login (.credentials.json): left out unless --include-credentials');
  ui.say('\nCannot be moved (Windows locks them to this PC). Sign in again on the new PC:');
  ui.say('  - Claude Code: run `claude`, then /login');
  ui.say('  - Git for Windows credential manager: signs in on your first push');
  ui.say('  - GitHub CLI if it stores its token in the keyring: gh auth login');
  ui.say('  - Azure / az, Docker Desktop, VS Code Settings Sync, browser sign-ins');
  ui.say('  - MCP servers that use OAuth (claude.ai connectors re-link from your account)');
}

module.exports = { scan, printScan, printProblems, printInventory };
