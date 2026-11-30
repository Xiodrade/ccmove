'use strict';
// Looking without packing: `inventory`, `pack --dry-run`, and the GUI's scan.
// One walk produces the list of pickable items; the text report and the GUI both read that list.

const fs = require('fs');
const path = require('path');
const { fmtBytes, isUnder } = require('./util');
const { SECRET_RE, APPDATA_EXTRAS, locations, readClaudeState, resolveRoots, sessionTitle, readUserEnv, presentExtras } = require('./discover');
const { newStats, walkArea } = require('./walk');

const LIST_CAP = 200;
const DESKTOP_SESSIONS = APPDATA_EXTRAS.find((x) => x.endsWith('claude-code-sessions')).replace(/\//g, '\\');

/**
 * The scan result (the GUI's `scan` event).
 * @typedef {object} Scan
 * @property {string[]} roots                project folders
 * @property {{path:string, why:string}[]} rejected   seen in sessions but not packed
 * @property {Object<string,string>} encPath session folder name -> the folder it belongs to
 * @property {Object<string,number>} excludedByRoot  build folders skipped per root
 * @property {number} excluded               build folders skipped in total
 * @property {Item[]} items
 * @property {string[]} env  user environment variable names
 * @property {string[]} mcp  MCP server names
 * @property {boolean} credentials           a Claude login exists
 * @property {string[]} secrets              secret-looking files inside the packed folders
 * @property {string[]} links  @property {string[]} errors
 * @property {number} files  @property {number} total  @property {number} at
 *
 * @typedef {object} Item  One checkbox. Unchecking it skips `paths`.
 * @property {string} key                    stable id, also used to remember unchecked items
 * @property {'projects'|'sessions'|'settings'|'secrets'} cat   which list it shows in
 * @property {'project'|'session'|'memory'|'other'|'claude'|'secret'|'desktop'} kind
 * @property {string[]} paths  @property {number} size  @property {number} files  @property {number} mtime
 * @property {string} [root] @property {string|null} [name]   project items (name null = loose files)
 * @property {string} [enc]  @property {string} [id]  @property {string|null} [title]   session items
 * @property {string[]} [needs]  session items: the project items that hold its files (any one is enough)
 */
async function scan(loc, state, areas, roots, rejected, onProgress) {
  const stats = newStats();
  const items = new Map();
  const add = (key, init, f) => {
    let it = items.get(key);
    if (!it) { it = { key, ...init, size: 0, files: 0, mtime: 0 }; items.set(key, it); }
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
          cat: 'sessions', enc, id: isSession ? id : parts[2],
          kind: isSession ? 'session' : parts[2] === 'memory' ? 'memory' : 'other',
          paths: isSession ? [path.join(encDir, id + '.jsonl'), path.join(encDir, id)] : [path.join(encDir, parts[2])],
        }, f);
        if (isSession && top) transcripts.set(it, f.abs);
      } else if (a.area === 'claude') {
        // A loose file directly under projects/ is its own item, so unchecking it never skips every session.
        const name = parts[0] === 'projects' ? parts.join('\\') : parts[0];
        add(`c|${name}`, { cat: 'settings', kind: 'claude', name, paths: [path.join(a.base, name)] }, f);
      } else if (a.only) {
        const p = path.join(a.base, a.only);
        const desktop = a.only === DESKTOP_SESSIONS;
        add(`x|${p}`, { cat: desktop ? 'settings' : 'secrets', kind: desktop ? 'desktop' : 'secret', name: p, paths: [p] }, f);
      } else if (parts.length === 1) {
        add(`p|${a.base}|`, { cat: 'projects', kind: 'project', root: a.base, name: null, paths: [] }, f).paths.push(f.abs);
      } else {
        add(`p|${a.base}|${parts[0]}`, { cat: 'projects', kind: 'project', root: a.base, name: parts[0], paths: [path.join(a.base, parts[0])] }, f);
      }
    }
  }
  for (const [it, file] of transcripts) it.title = sessionTitle(file);

  // Which project items a session folder's files live in, so the GUI can warn when they're unchecked:
  // the top folder it ran in, or any item of the root when it ran in the root itself.
  const all = [...items.values()];
  const byRoot = new Map(roots.map((r) => [r, all.filter((x) => x.kind === 'project' && x.root === r)]));
  for (const it of all) {
    const cwd = it.cat === 'sessions' && state.encPath[it.enc];
    const root = cwd && roots.find((r) => isUnder(cwd, r));
    if (!root) continue;
    const top = path.relative(root, cwd).split(path.sep)[0].toLowerCase();
    it.needs = byRoot.get(root).filter((x) => !top || (x.name && x.name.toLowerCase() === top)).map((x) => x.key);
  }

  const excludedByRoot = {};
  for (const x of stats.excluded) { const r = roots.find((root) => isUnder(x, root)); if (r) excludedByRoot[r] = (excludedByRoot[r] || 0) + 1; }
  /** @type {Scan} */
  return {
    roots, rejected, encPath: state.encPath, excludedByRoot, excluded: stats.excluded.length, items: all,
    env: Object.keys(readUserEnv()), mcp: Object.keys((state.json && state.json.mcpServers) || {}),
    credentials: fs.existsSync(path.join(loc.claude, '.credentials.json')),
    secrets: stats.secrets, links: stats.links, errors: stats.errors.slice(0, LIST_CAP),
    files: stats.files, total: stats.bytes, at: Date.now(),
  };
}

// Prints up to `cap` lines of a list, then how many more there were.
function printList(ui, items, cap, line = (x) => '  ' + x) {
  items.slice(0, cap).forEach((x) => ui.say(line(x)));
  if (items.length > cap) ui.say(`  ...and ${items.length - cap} more`);
}

// `pack --dry-run` as text.
function printScan(s, ui) {
  ui.say('Dry run: nothing is written.\n');
  ui.say('Project folders:');
  printList(ui, s.roots, Infinity, (r) => '  + ' + r);
  if (s.rejected.length) { ui.say('Left out (add with --root PATH):'); printList(ui, s.rejected, Infinity, (r) => `  - ${r.path}  [${r.why}]`); }
  ui.say(`\nTotal: ${s.files} files, ${fmtBytes(s.total)} before compression`);
  const byCat = {};
  for (const it of s.items) byCat[it.cat] = (byCat[it.cat] || 0) + it.size;
  for (const [c, v] of Object.entries(byCat)) ui.say(`  ${c.padEnd(9)} ${fmtBytes(v)}`);
  ui.say('\nLargest items:');
  printList(ui, [...s.items].sort((a, b) => b.size - a.size).slice(0, 20), 20, (it) => `  ${fmtBytes(it.size).padStart(9)}  ${it.paths[0] || it.root}`);
  ui.say(`\nSkipped build/dependency folders: ${s.excluded} (node_modules, bin/obj, .vite, ...)`);
  if (s.secrets.length) { ui.say(`\nSecret-looking files that WILL be packed (encrypted): ${s.secrets.length}`); printList(ui, s.secrets, 60); }
  printProblems({ links: s.links, errors: s.errors }, ui);
}

// Symlinks skipped and files that couldn't be read, after a scan or a pack.
function printProblems({ links, errors }, ui) {
  if (links.length) { ui.say(`Skipped ${links.length} symlinks/junctions (recreate by hand if you need them):`); printList(ui, links, 20); }
  if (errors.length) { ui.warn(`${errors.length} files could not be read (locked or in use) and were left out:`); printList(ui, errors, 30); }
}

// `inventory`: what would move, without walking every file.
function printInventory(loc, state, roots, rejected, ui) {
  ui.say('Claude Code data');
  ui.say('  ' + loc.claude);
  ui.say('  ' + loc.claudeJson + (state.json ? '' : '  (missing)'));
  ui.say('\nProject folders that will be packed (from your Claude sessions):');
  printList(ui, roots, Infinity, (r) => '  + ' + r);
  if (rejected.length) { ui.say('\nSeen in sessions but left out (add with --root PATH):'); printList(ui, rejected, Infinity, (r) => `  - ${r.path}  [${r.why}]`); }
  ui.say('\nSecrets and tool config found (paths only):');
  presentExtras(loc).forEach((x) => ui.say('  + ' + path.join(x.base, x.only)));
  const mcp = Object.keys((state.json && state.json.mcpServers) || {});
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

// `inventory`: the command.
function cmdInventory(args, ui) {
  const loc = locations(args);
  const state = readClaudeState(loc);
  const { roots, rejected } = resolveRoots(loc, args, state);
  printInventory(loc, state, roots, rejected, ui);
}

module.exports = { LIST_CAP, scan, printList, printScan, printProblems, cmdInventory };
