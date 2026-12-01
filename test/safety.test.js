'use strict';
// Hostile or unusual input: crafted bundles, odd --map values, a lying network peer.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { pipeline } = require('stream');
const { run, runAsync, nextEvent, write, tempDir, PASS } = require('./helpers');
const { VERSION, newHeader, deriveKey, Encryptor } = require('../lib/frames');
const { record, fileRecord } = require('../lib/bundle');
const { mapPath, textMapper, movedSessionFolder, destination } = require('../lib/remap');
const { decide } = require('../lib/unpack');
const { writeFully } = require('../lib/util');

test('a write that takes only part of a buffer is finished, and one that takes nothing fails', async () => {
  const got = [];
  const slow = { write: async (b, off, len) => { const n = Math.min(3, len); got.push(Buffer.from(b.subarray(off, off + n))); return { bytesWritten: n }; } };
  const data = Buffer.from('0123456789');
  await writeFully(slow, data);
  assert.equal(Buffer.concat(got).toString(), '0123456789');
  got.length = 0;
  await writeFully(slow, data, 2, 5);
  assert.equal(Buffer.concat(got).toString(), '23456');
  await assert.rejects(writeFully({ write: async () => ({ bytesWritten: 0 }) }, data), /could not write/);
});

test('only a frame that is packed data throughout skips compression', () => {
  const { looksPacked } = require('../lib/frames');
  const packed = require('crypto').randomBytes(4 << 20);
  const text = Buffer.from('a line of ordinary text\n'.repeat(200000));
  assert.equal(looksPacked(packed), true);
  assert.equal(looksPacked(text), false);
  // A stretch of text in the middle of packed data is worth compressing the frame for.
  const mixed = Buffer.from(packed); text.copy(mixed, 1 << 20, 0, 1 << 20);
  assert.equal(looksPacked(mixed), false);
  assert.equal(looksPacked(packed.subarray(0, 100000)), false); // small frames are just compressed
});

test('a session title is found in a small transcript and at the end of a big one', () => {
  const { sessionTitle } = require('../lib/discover');
  const dir = tempDir('title');
  const prompt = JSON.stringify({ type: 'user', message: { content: 'fix the build' } });
  const titled = JSON.stringify({ type: 'custom-title', customTitle: 'Build fixes' });
  write(path.join(dir, 'small.jsonl'), prompt + '\n' + titled + '\n');
  write(path.join(dir, 'untitled.jsonl'), prompt + '\n');
  write(path.join(dir, 'big.jsonl'), prompt + '\n' + (JSON.stringify({ type: 'assistant', pad: 'x'.repeat(1000) }) + '\n').repeat(700) + titled + '\n');
  write(path.join(dir, 'empty.jsonl'), '');
  assert.equal(sessionTitle(path.join(dir, 'small.jsonl')), 'Build fixes');
  assert.equal(sessionTitle(path.join(dir, 'untitled.jsonl')), 'fix the build');
  assert.equal(sessionTitle(path.join(dir, 'big.jsonl')), 'Build fixes');
  assert.equal(sessionTitle(path.join(dir, 'empty.jsonl')), null);
});

// Writes a bundle from raw records, the way a hostile or buggy packer could.
async function craft(file, records, hdr = newHeader()) {
  const enc = new Encryptor(await deriveKey(PASS, hdr), hdr);
  const done = new Promise((res, rej) => pipeline(enc, fs.createWriteStream(file), (e) => (e ? rej(e) : res())));
  for (const r of records) enc.write(r);
  enc.end(record('E', {}));
  await done;
}
const manifest = (home, extra = {}) => record('M', { v: VERSION, created: 'now', host: 'test', user: 't', home, claude: path.join(home, '.claude'), appdata: home, roots: [], ...extra });
const file = (meta, text) => fileRecord({ m: Date.now(), s: Buffer.byteLength(text), ...meta }, Buffer.from(text), 1 << 20);

test('a path with backslashes cannot climb out of its folder', async () => {
  const base = tempDir('traversal');
  const home = path.join(base, 'home');
  const bundle = path.join(base, 'evil.ccm');
  await craft(bundle, [manifest(home), file({ a: 'claude', p: 'projects/a\\..\\..\\..\\evil.txt' }, 'evil')]);
  const r = run(['unpack', bundle, '--home', home, '--appdata', home]);
  assert.notEqual(r.code, 0);
  assert.match(r.events.error.message, /unsafe path/);
  assert.ok(!fs.existsSync(path.join(base, 'evil.txt')));
});

test('a bundle cannot ask for key settings that take hours', async () => {
  const base = tempDir('scrypt');
  const bundle = path.join(base, 'slow.ccm');
  await craft(bundle, [manifest(base)]);
  const data = fs.readFileSync(bundle);
  const hl = data.readUInt32BE(8);
  const bad = Buffer.from(JSON.stringify({ ...JSON.parse(data.subarray(12, 12 + hl).toString()), p: 2000 }));
  const len = Buffer.alloc(4); len.writeUInt32BE(bad.length);
  fs.writeFileSync(bundle, Buffer.concat([data.subarray(0, 8), len, bad, data.subarray(12 + hl)]));
  const t0 = Date.now();
  assert.match(run(['verify', bundle]).events.error.message, /key settings/);
  assert.ok(Date.now() - t0 < 5000);
});

test('a drive-root map moves the whole drive and leaves URLs alone', () => {
  const maps = [['C:\\', 'D:\\']];
  assert.equal(mapPath('C:\\Dev\\app', maps), 'D:\\Dev\\app');
  const t = textMapper(maps);
  assert.equal(t('{"cwd":"C:\\\\Dev\\\\app"}'), '{"cwd":"D:\\\\Dev\\\\app"}');
  assert.equal(t('grpc://h jdbc:/x vnc://y'), 'grpc://h jdbc:/x vnc://y');
  assert.equal(movedSessionFolder('C--Dev-app', { encPath: { 'C--Dev-app': 'C:\\Dev\\app' } }, maps), 'D--Dev-app');
});

test('mapping C:\\Dev leaves neighbors like C:\\Dev2 and C:\\Dev-old alone', () => {
  const maps = [['C:\\Dev', 'D:\\Dev']];
  assert.equal(mapPath('C:\\Dev2\\x', maps), 'C:\\Dev2\\x');
  const t = textMapper(maps);
  assert.equal(t('"C:\\\\Dev2" "C:\\\\Dev-old\\\\a" "C:\\\\Dev_backup" "C:\\\\Dev.bak"'), '"C:\\\\Dev2" "C:\\\\Dev-old\\\\a" "C:\\\\Dev_backup" "C:\\\\Dev.bak"');
  assert.equal(t('{"cwd":"C:\\\\Dev"} C:/Dev/app'), '{"cwd":"D:\\\\Dev"} D:/Dev/app');
  const m = { encPath: { 'C--Dev2': 'C:\\Dev2', 'C--Dev-old': 'C:\\Dev-old', 'C--Dev-app': 'C:\\Dev\\app' } };
  assert.equal(movedSessionFolder('C--Dev2', m, maps), 'C--Dev2');
  assert.equal(movedSessionFolder('C--Dev-old', m, maps), 'C--Dev-old');
  assert.equal(movedSessionFolder('C--Dev-app', m, maps), 'D--Dev-app');
  // Bundles from before encPath was recorded only move an exact match.
  assert.equal(movedSessionFolder('C--Dev2', {}, maps), 'C--Dev2');
  assert.equal(movedSessionFolder('C--Dev', {}, maps), 'D--Dev');
});

test('overlapping maps rewrite each path once, the same way files are moved', () => {
  const maps = [['C:\\Users\\old', 'C:\\Users\\new'], ['C:\\', 'D:\\']].sort((a, b) => b[0].length - a[0].length);
  assert.equal(mapPath('C:\\Users\\old\\proj', maps), 'C:\\Users\\new\\proj');
  assert.equal(textMapper(maps)('"C:\\\\Users\\\\old\\\\proj" "C:\\\\Dev"'), '"C:\\\\Users\\\\new\\\\proj" "D:\\\\Dev"');
});

test('a map on a folder inside a packed root moves that folder\'s files too', () => {
  const maps = [['C:\\Dev\\app1', 'D:\\app1']];
  const loc = { home: 'C:\\Users\\t', claude: 'C:\\Users\\t\\.claude', appdata: 'C:\\Users\\t\\AppData\\Roaming' };
  const inside = destination({ a: 'project', b: 'C:\\Dev', p: 'app1/src/x.js' }, loc, {}, maps);
  assert.equal(inside.dest, 'D:\\app1\\src\\x.js');
  assert.equal(inside.base, 'D:\\app1');
  const outside = destination({ a: 'project', b: 'C:\\Dev', p: 'other/y.js' }, loc, {}, maps);
  assert.equal(outside.dest, 'C:\\Dev\\other\\y.js');
});

test('restore decisions: login, links, same, newer', () => {
  const file = (size, mtimeMs) => ({ size, mtimeMs, isFile: () => true, isSymbolicLink: () => false });
  const meta = { m: 1_000_000 };
  const opts = { isCreds: false, newerWins: true, force: false };
  assert.equal(decide(null, meta, 5, opts), 'write');
  assert.equal(decide({ isFile: () => false, isSymbolicLink: () => false }, meta, 5, opts), 'notFile');
  assert.equal(decide(file(5, 1), meta, 5, { ...opts, isCreds: true }), 'keepLogin');
  assert.equal(decide(file(5, 1_000_500), meta, 5, opts), 'same');
  assert.equal(decide(file(9, 9_000_000), meta, 5, opts), 'keptNewer');
  assert.equal(decide(file(9, 9_000_000), meta, 5, { ...opts, force: true }), 'write');
  assert.equal(decide(file(9, 9_000_000), meta, 5, { ...opts, newerWins: false }), 'write');
  assert.equal(decide(file(5, 1_000_500), meta, NaN, opts), 'write', 'unknown size never counts as the same');
});

test('files for a drive this PC lacks are skipped and counted; the rest still restores', async () => {
  const base = tempDir('drive');
  const home = path.join(base, 'home');
  const bundle = path.join(base, 'b.ccm');
  const root = path.join(base, 'proj');
  await craft(bundle, [manifest(home, { roots: [root] }), file({ a: 'project', b: root, p: 'x.txt' }, 'x'),
    file({ a: 'claude', p: 'settings.json' }, '{}')]);
  const free = 'QRSTUVWXYZ'.split('').find((l) => !fs.existsSync(l + ':\\'));
  const r = run(['unpack', bundle, '--home', home, '--appdata', home, '--map', `${root}=${free}:\\proj`]);
  assert.equal(r.code, 2, 'skipped files show in the exit code');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'settings.json')));
  assert.ok(r.events.restored.skipped.some((s) => s.startsWith(`1 files for ${free}:\\`)));
});

test('paths right after a JSON \\n or \\t escape are rewritten too', () => {
  const t = textMapper([['C:\\Users\\alex', 'C:\\Users\\bob']]);
  const out = t('{"t":"Files:\\nC:\\\\Users\\\\alex\\\\a.js\\tC:/Users/alex/b.js\\r\\nC:\\\\Users\\\\alex"}');
  assert.equal(out, '{"t":"Files:\\nC:\\\\Users\\\\bob\\\\a.js\\tC:/Users/bob/b.js\\r\\nC:\\\\Users\\\\bob"}');
  assert.equal(t('"notC:\\\\Users\\\\alex"'), '"notC:\\\\Users\\\\alex"', 'a letter before the path still blocks it');
});

test('maps between a drive root and a folder keep exactly one separator', () => {
  const a = [['E:\\', 'D:\\Code']];
  assert.equal(mapPath('E:\\proj1', a), 'D:\\Code\\proj1');
  assert.equal(textMapper(a)('"E:\\\\proj1" E:/proj1'), '"D:\\\\Code\\\\proj1" D:/Code/proj1');
  assert.equal(movedSessionFolder('E--proj1', { encPath: { 'E--proj1': 'E:\\proj1' } }, a), 'D--Code-proj1');
  const b = [['C:\\Dev', 'E:\\']];
  assert.equal(mapPath('C:\\Dev\\proj', b), 'E:\\proj');
  assert.equal(textMapper(b)('"C:\\\\Dev\\\\proj" "C:\\\\Dev" C:/Dev/x C:\\\\Dev2'), '"E:\\\\proj" "E:\\\\" E:/x C:\\\\Dev2');
  assert.equal(movedSessionFolder('C--Dev-proj', { encPath: { 'C--Dev-proj': 'C:\\Dev\\proj' } }, b), 'E--proj');
});

test('a session started in ~/.claude or ~/.ssh never makes that folder a project', () => {
  const { resolveRoots } = require('../lib/discover');
  const base = tempDir('roots');
  const home = path.join(base, 'home');
  for (const d of ['.claude/projects', '.ssh', 'work']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const loc = { home, claude: path.join(home, '.claude'), appdata: path.join(home, 'AppData', 'Roaming'), claudeJson: path.join(home, '.claude.json') };
  const state = { json: null, encPath: { a: path.join(home, '.claude'), b: path.join(home, '.ssh') } };
  const { roots, rejected } = resolveRoots(loc, { root: [], skipRoot: [] }, state);
  assert.deepEqual(roots, []);
  assert.equal(rejected.length, 2);
  const explicit = resolveRoots(loc, { root: [path.join(home, '.claude', 'projects')], skipRoot: [] }, state);
  assert.deepEqual(explicit.roots, [], '--root cannot point into the Claude folder either');
  const around = resolveRoots(loc, { root: [base], skipRoot: [] }, state);
  assert.deepEqual(around.roots, [], '--root on a folder that contains the home folder is refused too');
});

test('a split bundle opened by its .001 name reads all its parts', () => {
  const { baseName } = require('../lib/bundle');
  assert.equal(baseName('E:\\claude-move.ccm.001'), 'E:\\claude-move.ccm');
  assert.equal(baseName('E:\\claude-move.ccm'), 'E:\\claude-move.ccm');
});

test('sessions continued on the new PC are kept; settings are replaced with a backup', async () => {
  const base = tempDir('newer');
  const home = path.join(base, 'home');
  const bundle = path.join(base, 'b.ccm');
  const old = Date.now() - 86400e3;
  await craft(bundle, [manifest(home),
    file({ a: 'claude', p: 'projects/C--x/s.jsonl', m: old }, 'old'),
    file({ a: 'claude', p: 'settings.json', m: old }, 'old')]);
  write(path.join(home, '.claude', 'projects', 'C--x', 's.jsonl'), 'continued here');
  write(path.join(home, '.claude', 'settings.json'), 'new pc');
  const r = run(['unpack', bundle, '--home', home, '--appdata', home]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'projects', 'C--x', 's.jsonl'), 'utf8'), 'continued here');
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), 'old');
  assert.equal(r.events.restored.backups, 1);
});

test('history merge adds only new lines, with no blank line, to a normal file and to an empty one', async () => {
  const base = tempDir('history');
  const bundle = path.join(base, 'b.ccm');
  const cases = { normal: ['mine\nshared\n', 'mine\nshared\nnew\n'], empty: ['', 'shared\nnew\n'] };
  for (const [name, [before, after]] of Object.entries(cases)) {
    const home = path.join(base, name);
    await craft(bundle, [manifest(home), file({ a: 'claude', p: 'history.jsonl' }, 'shared\nnew\n')]);
    write(path.join(home, '.claude', 'history.jsonl'), before);
    const dry = run(['unpack', bundle, '--home', home, '--appdata', home, '--dry-run']);
    assert.equal(dry.code, 0, dry.err);
    assert.equal(fs.readFileSync(path.join(home, '.claude', 'history.jsonl'), 'utf8'), before, 'a dry run writes nothing');
    const r = run(['unpack', bundle, '--home', home, '--appdata', home]);
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(path.join(home, '.claude', 'history.jsonl'), 'utf8'), after);
  }
});

test('receive only uses a plain .ccm name from the other PC, never its folders', async () => {
  const base = tempDir('rx');
  for (const [name, expect] of [['..\\..\\escaped.ccm', 'escaped.ccm'], ['ccmove.js', 'claude-move.ccm'], ['..', 'claude-move.ccm']]) {
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/info')) return res.end(JSON.stringify({ name, size: 4, id: 'abc' }));
      res.end('data');
    }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const child = runAsync(['receive', `127.0.0.1:${server.address().port}`, 'deadbeef'], { cwd: base });
      const got = await nextEvent(child, 'received');
      await new Promise((r) => child.on('close', r));
      assert.equal(path.basename(got.out), expect);
      assert.equal(path.dirname(got.out).toLowerCase(), fs.realpathSync.native(base).toLowerCase());
      fs.rmSync(got.out);
    } finally { server.close(); }
  }
});

test('a typo in an option is an error, not a silent swallow of the next argument', () => {
  const r = run(['pack', '--dryrun', 'out.ccm']);
  assert.notEqual(r.code, 0);
  assert.match(r.events.error.message, /unknown option --dryrun/);
});

test('names that fold case differently (Greek final sigma) are rewritten, never turned into "undefined"', () => {
  const t = textMapper([['C:\\Users\\Σοφος', 'C:\\Users\\x']]);
  const out = t('"C:\\\\Users\\\\Σοφοσ\\\\a" "C:\\\\Users\\\\Σοφος\\\\b"');
  assert.ok(!out.includes('undefined'));
  assert.ok(out.includes('C:\\\\Users\\\\x\\\\b'));
});

test('mapping an empty folder from the old PC creates it at the new place', () => {
  const loc = { home: 'C:\\Users\\t', claude: 'C:\\Users\\t\\.claude', appdata: 'C:\\Users\\t\\AppData\\Roaming' };
  const maps = [['C:\\Dev\\A\\newproj', 'E:\\newproj']];
  const d = destination({ a: 'project', b: 'C:\\Dev\\A', p: 'newproj' }, loc, {}, maps, { folder: true });
  assert.equal(d.dest, 'E:\\newproj');
  assert.throws(() => destination({ a: 'project', b: 'C:\\Dev\\A', p: 'newproj' }, loc, {}, maps), /unsafe path/, "a file can never take the folder's own place");
});

test('per-file rules: login, history, which files keep the newer copy, which are rewritten', () => {
  const { policyFor } = require('../lib/unpack');
  const map = { mapText: (s) => s, force: false };
  assert.equal(policyFor({ a: 'claude' }, ['.credentials.json'], map).isCreds, true);
  assert.equal(policyFor({ a: 'claude' }, ['history.jsonl'], map).isHistory, true);
  assert.equal(policyFor({ a: 'claude' }, ['settings.json'], map).newerWins, false);
  assert.equal(policyFor({ a: 'claude' }, ['projects', 'C--x', 's.jsonl'], map).newerWins, true);
  assert.equal(policyFor({ a: 'project' }, ['a.json'], map).rewrite, false, 'project files are never rewritten');
  assert.equal(policyFor({ a: 'claude' }, ['settings.json'], { mapText: null }).rewrite, false, 'nothing to rewrite without a map');
});

test('a running command stops cleanly when the GUI asks it to cancel', async () => {
  const base = tempDir('cancel');
  const f = path.join(base, 'b.ccm');
  fs.writeFileSync(f, 'not really a bundle, but send only serves bytes');
  const child = runAsync(['send', f, '--port', String(40000 + Math.floor(Math.random() * 20000))]);
  child.stdin.on('error', () => {});
  await nextEvent(child, 'listening');
  child.stdin.end('cancel\n');
  assert.equal(await new Promise((r) => child.on('close', r)), 130);
});
