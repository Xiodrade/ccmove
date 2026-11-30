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
  'force', 'apply-env', 'events', 'no-open', 'help']);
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
`;

async function main() {
  if (typeof zlib.zstdCompress !== 'function') throw new CcmoveError(`ccmove needs Node 22.15 or newer, and this is ${process.version}. Install the current LTS from nodejs.org`);
  const args = parseArgs(process.argv.slice(2));
  const ui = makeUI(args.events);
  const cmd = args._[0];
  if (!cmd || args.help) return ui.say(HELP);
  const commands = {
    inventory: () => {
      const { locations, resolveRoots } = require('./lib/discover');
      const loc = locations(args);
      const { roots, rejected } = resolveRoots(loc, args);
      require('./lib/scan').printInventory(loc, roots, rejected, ui);
    },
    pack: () => require('./lib/pack').cmdPack(args, ui),
    unpack: () => require('./lib/unpack').cmdUnpack(args, ui),
    verify: () => require('./lib/unpack').cmdVerify(args, ui),
    send: () => require('./lib/lan').cmdSend(args, ui),
    receive: () => require('./lib/lan').cmdReceive(args, ui),
    gui: () => require('./gui')(args),
  };
  if (!commands[cmd]) throw new CcmoveError(`unknown command ${cmd}\n${HELP}`);
  await commands[cmd]();
}

// The only place that reports a failure and sets the exit code.
const eventsMode = process.argv.includes('--events');
main().catch((e) => {
  const message = e instanceof CcmoveError || e.code ? e.message : (e.stack || e.message);
  if (eventsMode) process.stdout.write(JSON.stringify({ t: 'error', message: e.message }) + '\n');
  process.stderr.write('\nccmove: ' + message + '\n');
  process.exitCode = 1;
});
