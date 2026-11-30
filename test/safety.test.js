'use strict';
// Hostile or unusual input: crafted bundles, odd --map values, a lying network peer.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { pipeline } = require('stream');
const { run, write, tempDir, PASS } = require('./helpers');
const { newHeader, deriveKey, Encryptor } = require('../lib/frames');
const { record, fileRecord } = require('../lib/bundle');
const { mapPath, textMapper, movedSessionFolder } = require('../lib/unpack');

// Writes a bundle from raw records, the way a hostile or buggy packer could.
async function craft(file, records, hdr = newHeader()) {
  const enc = new Encryptor(await deriveKey(PASS, hdr), hdr);
  const done = new Promise((res, rej) => pipeline(enc, fs.createWriteStream(file), (e) => (e ? rej(e) : res())));
  for (const r of records) enc.write(r);
  enc.end(record('E', {}));
  await done;
}
const manifest = (home, extra = {}) => record('M', { v: 2, created: 'now', host: 'test', user: 't', home, claude: path.join(home, '.claude'), appdata: home, roots: [], ...extra });

test('a path with backslashes cannot climb out of its folder', async () => {
  const base = tempDir('traversal');
  const home = path.join(base, 'home');
  const bundle = path.join(base, 'evil.ccm');
  await craft(bundle, [manifest(home), fileRecord({ a: 'claude', p: 'projects/a\\..\\..\\..\\evil.txt', m: Date.now(), s: 4 }, Buffer.from('evil'), 1 << 20)]);
  const r = run(['unpack', bundle, '--home', home, '--appdata', home]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /unsafe path/);
  assert.ok(!fs.existsSync(path.join(base, 'evil.txt')));
});

test('a bundle cannot ask for key settings that take hours', async () => {
  const base = tempDir('scrypt');
  const bundle = path.join(base, 'slow.ccm');
  const hdr = { ...newHeader() };
  await craft(bundle, [manifest(base)], hdr);
  // Rewrite the header with bigger settings (frame 0 would also fail, but key derivation runs first).
  const data = fs.readFileSync(bundle);
  const hl = data.readUInt32BE(8);
  const h = JSON.parse(data.subarray(12, 12 + hl).toString());
  const bad = Buffer.from(JSON.stringify({ ...h, p: 2000 }));
  const len = Buffer.alloc(4); len.writeUInt32BE(bad.length);
  fs.writeFileSync(bundle, Buffer.concat([data.subarray(0, 8), len, bad, data.subarray(12 + hl)]));
  const t0 = Date.now();
  const r = run(['verify', bundle]);
  assert.match(r.err, /key settings/);
  assert.ok(Date.now() - t0 < 5000);
});

test('a drive-root map moves the whole drive', () => {
  const maps = [['C:\\', 'D:\\']];
  assert.equal(mapPath('C:\\Dev\\app', maps), 'D:\\Dev\\app');
  assert.equal(textMapper(maps)('{"cwd":"C:\\\\Dev\\\\app"}'), '{"cwd":"D:\\\\Dev\\\\app"}');
  assert.equal(movedSessionFolder('C--Dev-app', { encPath: { 'C--Dev-app': 'C:\\Dev\\app' } }, maps), 'D--Dev-app');
});

test('mapping C:\\Dev leaves neighbors like C:\\Dev2 and C:\\Dev-old alone', () => {
  const maps = [['C:\\Dev', 'D:\\Dev']];
  assert.equal(mapPath('C:\\Dev2\\x', maps), 'C:\\Dev2\\x');
  const t = textMapper(maps);
  assert.equal(t('{"cwd":"C:\\\\Dev2"}'), '{"cwd":"C:\\\\Dev2"}');
  assert.equal(t('"C:\\\\Dev-old\\\\a" "C:\\\\Dev_backup" "C:\\\\Dev.bak"'), '"C:\\\\Dev-old\\\\a" "C:\\\\Dev_backup" "C:\\\\Dev.bak"');
  assert.equal(t('{"cwd":"C:\\\\Dev"} C:/Dev/app'), '{"cwd":"D:\\\\Dev"} D:/Dev/app');
  const m = { encPath: { 'C--Dev2': 'C:\\Dev2', 'C--Dev-old': 'C:\\Dev-old', 'C--Dev-app': 'C:\\Dev\\app' } };
  assert.equal(movedSessionFolder('C--Dev2', m, maps), 'C--Dev2');
  assert.equal(movedSessionFolder('C--Dev-old', m, maps), 'C--Dev-old');
  assert.equal(movedSessionFolder('C--Dev-app', m, maps), 'D--Dev-app');
  // Bundles from before encPath was recorded only move an exact match.
  assert.equal(movedSessionFolder('C--Dev2', {}, maps), 'C--Dev2');
  assert.equal(movedSessionFolder('C--Dev', {}, maps), 'D--Dev');
});

test('a restore onto a missing drive stops before writing anything', async () => {
  const base = tempDir('drive');
  const home = path.join(base, 'home');
  const bundle = path.join(base, 'b.ccm');
  const root = path.join(base, 'proj');
  await craft(bundle, [manifest(home, { roots: [root] }), fileRecord({ a: 'project', b: root, p: 'x.txt', m: Date.now(), s: 1 }, Buffer.from('x'), 1 << 20)]);
  const free = 'QRSTUVWXYZ'.split('').find((l) => !fs.existsSync(l + ':\\'));
  const r = run(['unpack', bundle, '--home', home, '--appdata', home, '--map', `${root}=${free}:\\proj`, '--dry-run']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /doesn't exist on this PC/);
});

test('sessions continued on the new PC are kept; settings are replaced with a backup', async () => {
  const base = tempDir('newer');
  const home = path.join(base, 'home');
  const bundle = path.join(base, 'b.ccm');
  const old = Date.now() - 86400e3;
  await craft(bundle, [manifest(home),
    fileRecord({ a: 'claude', p: 'projects/C--x/s.jsonl', m: old, s: 3 }, Buffer.from('old'), 1 << 20),
    fileRecord({ a: 'claude', p: 'settings.json', m: old, s: 3 }, Buffer.from('old'), 1 << 20)]);
  write(path.join(home, '.claude', 'projects', 'C--x', 's.jsonl'), 'continued here');
  write(path.join(home, '.claude', 'settings.json'), 'new pc');
  const r = run(['unpack', bundle, '--home', home, '--appdata', home]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'projects', 'C--x', 's.jsonl'), 'utf8'), 'continued here');
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), 'old');
  assert.ok(fs.existsSync(path.join(home, '.ccmove-backup')));
});

test('receive only uses the file name the other PC suggests, never its folders', async () => {
  const base = tempDir('rx');
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/info')) return res.end(JSON.stringify({ name: '..\\..\\escaped.ccm', size: 4, id: 'abc' }));
    res.end('data');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'ccmove.js'), 'receive', `127.0.0.1:${server.address().port}`, 'deadbeef'], { cwd: base });
    await new Promise((r) => child.on('close', r));
    assert.ok(fs.existsSync(path.join(base, 'escaped.ccm')));
    assert.ok(!fs.existsSync(path.join(base, '..', '..', 'escaped.ccm')));
  } finally { server.close(); }
});

test('a typo in an option is an error, not a silent swallow of the next argument', () => {
  const r = run(['pack', '--dryrun', 'out.ccm']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /unknown option --dryrun/);
});

