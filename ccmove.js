#!/usr/bin/env node
// ccmove: move Claude Code sessions, project folders and secrets to another Windows PC.
// Zero dependencies. Needs Node 22.15 or newer (for zstd).
'use strict';
// More libuv threads so file opens, reads and frame compression overlap. Must run before any fs call.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '12';

const zlib = require('zlib');
const { CcmoveError } = require('./lib/util');
const { makeUI } = require('./lib/ui');

// Every option the CLI accepts. Anything else is an error, so a typo can't swallow the next argument.
const FLAGS = new Set(['dry-run', 'include-credentials', 'no-projects', 'no-secrets', 'no-claude', 'no-env',
  'force', 'apply-env', 'events', 'parent-pipe', 'no-open', 'help']);
const VALUES = new Set(['split', 'select', 'port', 'home', 'appdata', 'claude-dir', 'url-file']);
const LISTS = new Set(['map', 'root', 'skip-root', 'exclude']);

function parseArgs(argv) {
  const out = { _: [], map: [], root: [], skipRoot: [], exclude: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    let [name, value] = a.slice(2).split(/=(.*)/s);
    const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (FLAGS.has(name)) { out[key] = true; continue; }
    if (!VALUES.has(name) && !LISTS.has(name)) throw new CcmoveError(`unknown option --${name}. Run ccmove --help for the list`);
    if (value === undefined) value = argv[++i];
    if (value === undefined) throw new CcmoveError(`--${name} needs a value`);
    if (LISTS.has(name)) out[key].push(value); else out[key] = value;
  }
  return out;
}

const HELP = `ccmove: move Claude Code sessions, projects and secrets to another PC

  ccmove gui                            open the point-and-click version in your browser
  ccmove inventory                      show what would move and what needs a fresh sign-in
  ccmove pack <out.ccm> [options]       make an encrypted bundle (asks for a passphrase)
  ccmove pack --dry-run                 sizes, largest items, secret files, no writing
  ccmove send <bundle.ccm>              share it on the LAN; prints a receive command
  ccmove receive <ip:port> <code> [f]   download it on the new PC (resumes if cut off)
  ccmove unpack <bundle.ccm> [options]  restore on the new PC (asks for the passphrase)
  ccmove verify <bundle.ccm>            check passphrase and integrity, write nothing

pack options
  --root PATH        pack this folder instead of the discovered ones (repeatable)
  --skip-root PATH   leave a discovered folder out (repeatable)
  --exclude NAME     also skip folders with this name (repeatable)
  --split 3900M      write .001/.002 parts (FAT32 USB sticks cap files at 4 GB)
  --include-credentials   also carry the Claude login (default: sign in again instead)
  --no-projects | --no-claude | --no-secrets | --no-env

unpack options
  --dry-run          decrypt and list what would change, write nothing
  --map OLD=NEW      put a folder somewhere else, e.g. --map "C:\\Dev=D:\\Dev" (repeatable)
                     A different Windows user name is mapped automatically.
  --force            overwrite files even where this PC's copy is newer
  --apply-env        set the bundle's user environment variables that are missing here

other options
  --home DIR, --appdata DIR, --claude-dir DIR   use another user profile instead of yours
  --events           machine-readable progress (one JSON object per line), used by the GUI
  --url-file FILE    gui: also write the page's address to FILE (for scripts and tests)
  --no-open          gui: don't open the browser
  --parent-pipe      with --events: stop and clean up when the program that started ccmove closes its pipe
`;

const COMMANDS = {
  inventory: () => require('./lib/scan').cmdInventory,
  pack: () => require('./lib/pack').cmdPack,
  unpack: () => require('./lib/unpack').cmdUnpack,
  verify: () => require('./lib/unpack').cmdVerify,
  send: () => require('./lib/lan').cmdSend,
  receive: () => require('./lib/lan').cmdReceive,
  gui: () => require('./gui'),
};

// The only place that decides the exit code: 0 done, 1 failed, 2 done but some files couldn't be written, 130 interrupted.
async function main(ui) {
  if (typeof zlib.zstdCompress !== 'function') throw new CcmoveError(globalThis.CCMOVE_PAGE ? 'This ccmove.exe was built without zstd support. Get a current copy.' : `ccmove needs Node 22.15 or newer, and this is ${process.version}. Install the current LTS from nodejs.org`);
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) return ui.say(HELP);
  if (!COMMANDS[cmd]) throw new CcmoveError(`unknown command ${cmd}\n${HELP}`);
  const result = await COMMANDS[cmd]()(args, ui);
  if (result && result.failed) process.exitCode = 2;
}

const ui = makeUI(process.argv.includes('--events'));
const stop = () => { ui.interrupted(); process.exit(130); };
// Ctrl+C, Ctrl+Break and closing the console window all clean up half-written files first.
for (const sig of ['SIGINT', 'SIGBREAK', 'SIGHUP']) process.on(sig, stop);
// The GUI asks a command to stop by writing "cancel" to its stdin, and with --parent-pipe the command
// also stops when that pipe closes (the GUI's window went away). unref() keeps the listener from
// holding the process open once the command is done.
if (ui.events && !process.stdin.isTTY) {
  process.stdin.on('data', (d) => { if (String(d).includes('cancel')) stop(); });
  if (process.argv.includes('--parent-pipe')) {
    process.stdin.on('end', stop);
    // Once the parent is gone, writing progress fails with EPIPE; that must clean up too, not crash.
    for (const s of [process.stdout, process.stderr]) s.on('error', stop);
  }
  process.stdin.on('error', () => {});
  if (process.stdin.unref) process.stdin.unref();
}
main(ui).catch((e) => {
  const known = e instanceof CcmoveError || e.code;
  ui.event({ t: 'error', message: e.message });
  process.stderr.write('\nccmove: ' + (known ? e.message : (e.stack || e.message)) + '\n');
  process.exitCode = e.exitCode || 1;
});
