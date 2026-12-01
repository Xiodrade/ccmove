'use strict';
// End-to-end: pack a fake old PC, restore it into a fake new PC, and check what landed where.
// The tests share one bundle and run in order. Run with: npm test

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { run, runAsync, nextEvent, write, makeSource, hashTree, tempDir, encodeProject } = require('./helpers');

let base, src, bundle, dst;

before(() => {
  base = tempDir('roundtrip');
  src = makeSource(base);
  bundle = path.join(base, 'b.ccm');
  dst = {
    home: path.join(base, 'dst', 'home'),
    appdata: path.join(base, 'dst', 'appdata'),
    proj: path.join(base, 'dst', 'D', 'proj'),
  };
  // The new PC already has its own login, history, MCP setup, and newer settings.
  write(path.join(dst.home, '.claude', '.credentials.json'), 'new-pc-login');
  write(path.join(dst.home, '.claude', 'history.jsonl'), '{"display":"from new pc"}\n{"display":"on both"}'); // no newline at the end
  write(path.join(dst.home, '.claude.json'), JSON.stringify({ projects: {}, oauthAccount: { me: 2 }, mcpServers: { m1: { command: 'keep' } } }));
  write(path.join(dst.home, '.claude', 'settings.json'), '{"fresh":1}');
  const later = new Date(Date.now() + 3600e3);
  fs.utimesSync(path.join(dst.home, '.claude', 'settings.json'), later, later);
});

const packArgs = () => ['--home', src.home, '--appdata', src.appdata, '--root', src.proj, '--no-env'];
const unpackArgs = (extra = []) => ['--home', dst.home, '--appdata', dst.appdata, '--map', `${src.proj}=${dst.proj}`, ...extra];

test('pack writes split parts and counts the junction it skipped', () => {
  const r = run(['pack', bundle, '--split', '3M', ...packArgs()]);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(bundle + '.001') && fs.existsSync(bundle + '.002'));
  assert.ok(r.events.packed.parts >= 2);
  if (src.junction) assert.equal(r.events.packed.links, 1);
});

test('pack skips only its own bundle, not files whose names start the same way', () => {
  const root = path.join(base, 'own');
  for (const f of ['a.txt', 'bundlex.md', 'bundle-notes/n.txt', 'bundle.ccm.old']) write(path.join(root, f), 'keep');
  const emptyHome = path.join(base, 'own-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  const r = run(['pack', path.join(root, 'bundle'), '--home', emptyHome, '--appdata', emptyHome, '--root', root, '--no-env', '--no-secrets', '--no-claude']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.events.packed.files, 4);
});

test('verify accepts the bundle and rejects a wrong passphrase', () => {
  const ok = run(['verify', bundle]);
  assert.equal(ok.code, 0, ok.err);
  assert.ok(ok.events.verified.files > 10);
  const bad = run(['verify', bundle], { pass: 'wrong-wrong-wrong' });
  assert.notEqual(bad.code, 0);
  assert.match(bad.events.error.message, /wrong passphrase/);
});

test('a cut-off, tampered or corrupted bundle is refused', () => {
  const whole = path.join(base, 'whole.ccm');
  const parts = fs.readdirSync(base).filter((f) => /^b\.ccm\.\d{3}$/.test(f)).sort();
  fs.writeFileSync(whole, Buffer.concat(parts.map((p) => fs.readFileSync(path.join(base, p)))));
  const data = fs.readFileSync(whole);
  const refuse = (name, bytes, re) => {
    const f = path.join(base, name);
    fs.writeFileSync(f, bytes);
    const r = run(['verify', f]);
    assert.notEqual(r.code, 0);
    assert.match(r.events.error.message, re);
  };
  refuse('cut.ccm', data.subarray(0, data.length - 100), /incomplete/);
  const tam = Buffer.from(data); tam[5_000_000] ^= 0xff;
  refuse('tam.ccm', tam, /damaged|wrong passphrase/);
  // A corrupted frame length fails right away instead of buffering the rest of the file.
  const len = Buffer.from(data); len.writeUInt32BE(0xfffffff0, 12 + len.readUInt32BE(8));
  refuse('len.ccm', len, /damaged/);
});

test('unpack restores the project byte for byte, minus build output', () => {
  const r = run(['unpack', bundle, ...unpackArgs()]);
  assert.equal(r.code, 0, r.err);
  const skip = (rel) => rel.startsWith('app/node_modules') || rel.startsWith('api/bin') || rel.startsWith('link');
  assert.deepEqual(hashTree(dst.proj), hashTree(src.proj, skip));
  assert.ok(fs.existsSync(path.join(dst.proj, 'empty', 'inner')), 'empty folders survive');
  assert.ok(fs.existsSync(path.join(dst.proj, 'tools', 'bin', 'run.sh')), 'bin without a .NET project is kept');
  assert.equal(r.events.restored.failed, 0);
});

test('git repos still work after the move', { skip: spawnSync('git', ['--version']).status !== 0 }, () => {
  const repo = path.join(dst.proj, 'repo');
  assert.equal(spawnSync('git', ['fsck'], { cwd: repo }).status, 0);
  assert.match(spawnSync('git', ['log', '--oneline'], { cwd: repo, encoding: 'utf8' }).stdout, /one/);
});

test('Claude data: login kept, history merged, .claude.json merged, settings replaced with a backup', () => {
  const c = path.join(dst.home, '.claude');
  assert.equal(fs.readFileSync(path.join(c, '.credentials.json'), 'utf8'), 'new-pc-login');
  // This PC's lines first and untouched, then only the bundle's new line; the shared line is not repeated.
  assert.equal(fs.readFileSync(path.join(c, 'history.jsonl'), 'utf8'), '{"display":"from new pc"}\n{"display":"on both"}\n{"display":"from old pc"}\n');
  const cj = JSON.parse(fs.readFileSync(path.join(dst.home, '.claude.json'), 'utf8'));
  assert.deepEqual(cj.oauthAccount, { me: 2 });
  assert.equal(cj.mcpServers.m1.command, 'keep');
  assert.ok(Object.keys(cj.projects).some((k) => k.toLowerCase() === dst.proj.toLowerCase()), 'project entry remapped');
  assert.equal(fs.readFileSync(path.join(c, 'settings.json'), 'utf8'), '{"src":1}');
  assert.ok(fs.readdirSync(path.join(dst.home, '.ccmove-backup')).length, 'a backup was made');
});

test('session transcripts move to the new project folder and their paths are rewritten', () => {
  const sess = path.join(dst.home, '.claude', 'projects', encodeProject(dst.proj));
  const lines = fs.readFileSync(path.join(sess, 'big.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 20000);
  lines.forEach((l, i) => {
    const o = JSON.parse(l);
    assert.equal(o.cwd, dst.proj);
    assert.equal(o.i, i);
    assert.ok(o.t.startsWith('héllo wörld ✓ 日本語'));
  });
  assert.ok(fs.existsSync(path.join(sess, 'memory', 'MEMORY.md')));
  assert.ok(fs.existsSync(path.join(dst.home, '.ssh', 'id_ed25519')));
  assert.ok(fs.existsSync(path.join(dst.appdata, 'Microsoft', 'UserSecrets', 'abc', 'secrets.json')));
});

test('running unpack again changes nothing', () => {
  const r = run(['unpack', bundle, ...unpackArgs()]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.events.restored.written, 0);
  assert.ok(r.events.restored.same > 10);
});

test('a newer project file on the new PC is kept, and --force replaces it with a backup', () => {
  const f = path.join(dst.proj, 'app', 'index.js');
  fs.writeFileSync(f, 'changed on the new pc');
  const later = new Date(Date.now() + 3600e3); fs.utimesSync(f, later, later);
  const kept = run(['unpack', bundle, ...unpackArgs()]);
  assert.equal(fs.readFileSync(f, 'utf8'), 'changed on the new pc');
  assert.ok(kept.events.restored.kept.some((k) => k.toLowerCase() === f.toLowerCase()));
  run(['unpack', bundle, ...unpackArgs(['--force'])]);
  assert.equal(fs.readFileSync(f, 'utf8'), 'code');
});

test('--no-projects and --no-secrets restore only Claude data', () => {
  const h = path.join(base, 'dst2', 'home');
  run(['unpack', bundle, '--home', h, '--appdata', path.join(base, 'dst2', 'ad'), '--map', `${src.proj}=${path.join(base, 'dst2', 'proj')}`, '--no-projects', '--no-secrets']);
  assert.ok(!fs.existsSync(path.join(base, 'dst2', 'proj')));
  assert.ok(!fs.existsSync(path.join(h, '.ssh')));
  assert.ok(fs.existsSync(path.join(h, '.claude', 'settings.json')));
});

test('send and receive move a bundle over the network and resume a cut-off download', async () => {
  const whole = path.join(base, 'whole.ccm');
  const port = String(40000 + Math.floor(Math.random() * 20000));
  const child = runAsync(['send', whole, '--port', port]);
  try {
    const { code } = await nextEvent(child, 'listening');
    const out = path.join(base, 'rx', 'w.ccm');
    write(out, fs.readFileSync(whole).subarray(0, 4_000_000)); // a download that stopped partway
    write(out + '.id', ''); // ...but from an unknown bundle, so it must start over cleanly
    const rx = runAsync(['receive', `127.0.0.1:${port}`, code, out]);
    const received = await nextEvent(rx, 'received', 60000);
    await new Promise((r) => rx.on('close', r));
    assert.equal(received.size, fs.statSync(whole).size);
    assert.ok(fs.readFileSync(out).equals(fs.readFileSync(whole)));

    assert.ok(!fs.existsSync(out + '.id'), 'a finished download leaves no .id behind');

    // Receiving the same bundle again is already done.
    const same = run(['receive', `127.0.0.1:${port}`, code, out]);
    assert.equal(same.code, 0, same.err);

    // An unfinished download of another bundle with the same size starts over.
    fs.writeFileSync(out, Buffer.alloc(fs.statSync(whole).size, 7));
    fs.writeFileSync(out + '.id', 'older-bundle');
    const again = runAsync(['receive', `127.0.0.1:${port}`, code, out]);
    await nextEvent(again, 'received', 60000);
    await new Promise((r) => again.on('close', r));
    assert.ok(fs.readFileSync(out).equals(fs.readFileSync(whole)));

    // Any other file already at the save path is never deleted.
    const other = path.join(base, 'rx', 'mine.ccm');
    fs.writeFileSync(other, 'someone else\'s file');
    const refused = run(['receive', `127.0.0.1:${port}`, code, other]);
    assert.notEqual(refused.code, 0);
    assert.equal(fs.readFileSync(other, 'utf8'), 'someone else\'s file');
  } finally {
    child.kill();
  }
});
