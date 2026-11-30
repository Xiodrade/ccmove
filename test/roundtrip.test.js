'use strict';
// End-to-end: pack a fake old PC, restore it into a fake new PC, and check what landed where.
// Run with: node --test test/

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { run, runAsync, write, makeSource, hashTree, tempDir, encodeProject } = require('./helpers');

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
  // The new PC already has its own login, history, MCP setup, and newer settings files.
  write(path.join(dst.home, '.claude', '.credentials.json'), 'new-pc-login');
  write(path.join(dst.home, '.claude', 'history.jsonl'), '{"display":"from new pc"}\n');
  write(path.join(dst.home, '.claude.json'), JSON.stringify({ projects: {}, oauthAccount: { me: 2 }, mcpServers: { m1: { command: 'keep' } } }));
  write(path.join(dst.home, '.claude', 'settings.json'), '{"fresh":1}');
  const later = new Date(Date.now() + 3600e3);
  fs.utimesSync(path.join(dst.home, '.claude', 'settings.json'), later, later);
});

const packArgs = () => ['--home', src.home, '--appdata', src.appdata, '--root', src.proj, '--no-env'];
const unpackArgs = (extra = []) => ['--home', dst.home, '--appdata', dst.appdata, '--map', `${src.proj}=${dst.proj}`, ...extra];

test('pack writes split parts and reports the junction it skipped', () => {
  const r = run(['pack', bundle, '--split', '3M', ...packArgs()]);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(bundle + '.001') && fs.existsSync(bundle + '.002'));
  if (src.junction) assert.match(r.out, /Skipped 1 symlinks/);
});

test('verify accepts the bundle and rejects a wrong passphrase', () => {
  assert.equal(run(['verify', bundle]).code, 0);
  const bad = run(['verify', bundle], { pass: 'wrong-wrong-wrong' });
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /wrong passphrase/);
});

test('a cut-off or tampered bundle is refused', () => {
  const whole = path.join(base, 'whole.ccm');
  const parts = fs.readdirSync(base).filter((f) => /^b\.ccm\.\d{3}$/.test(f)).sort();
  fs.writeFileSync(whole, Buffer.concat(parts.map((p) => fs.readFileSync(path.join(base, p)))));
  const data = fs.readFileSync(whole);

  const cut = path.join(base, 'cut.ccm');
  fs.writeFileSync(cut, data.subarray(0, data.length - 100));
  assert.match(run(['verify', cut]).err, /incomplete/);

  const tam = path.join(base, 'tam.ccm');
  const t = Buffer.from(data); t[5_000_000] ^= 0xff;
  fs.writeFileSync(tam, t);
  assert.match(run(['verify', tam]).err, /damaged|wrong passphrase/);

  // A corrupted frame length must fail cleanly instead of buffering the rest of the file.
  const len = path.join(base, 'len.ccm');
  const l = Buffer.from(data); const hl = l.readUInt32BE(8); l.writeUInt32BE(0xfffffff0, 12 + hl);
  fs.writeFileSync(len, l);
  assert.match(run(['verify', len]).err, /damaged|incomplete/);
});

test('unpack restores the project byte for byte, minus build output', () => {
  const r = run(['unpack', bundle, ...unpackArgs()]);
  assert.equal(r.code, 0, r.err);
  const skip = (rel) => rel.startsWith('app/node_modules') || rel.startsWith('api/bin') || rel.startsWith('link');
  assert.deepEqual(hashTree(dst.proj), hashTree(src.proj, skip));
  assert.ok(fs.existsSync(path.join(dst.proj, 'empty', 'inner')), 'empty folders survive');
  assert.ok(fs.existsSync(path.join(dst.proj, 'tools', 'bin', 'run.sh')), 'bin without a .NET project is kept');
});

test('git repos still work after the move', { skip: spawnSync('git', ['--version']).status !== 0 }, () => {
  const repo = path.join(dst.proj, 'repo');
  if (!fs.existsSync(repo)) return;
  assert.equal(spawnSync('git', ['fsck'], { cwd: repo }).status, 0);
  assert.match(spawnSync('git', ['log', '--oneline'], { cwd: repo, encoding: 'utf8' }).stdout, /one/);
});

test('Claude data: login kept, history merged, .claude.json merged, settings replaced with a backup', () => {
  const c = path.join(dst.home, '.claude');
  assert.equal(fs.readFileSync(path.join(c, '.credentials.json'), 'utf8'), 'new-pc-login');
  const hist = fs.readFileSync(path.join(c, 'history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(hist.length, 2);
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
  assert.match(r.out, /Restored 0 files/);
});

test('a newer project file on the new PC is kept, and --force replaces it with a backup', () => {
  const f = path.join(dst.proj, 'app', 'index.js');
  fs.writeFileSync(f, 'changed on the new pc');
  const later = new Date(Date.now() + 3600e3); fs.utimesSync(f, later, later);
  run(['unpack', bundle, ...unpackArgs()]);
  assert.equal(fs.readFileSync(f, 'utf8'), 'changed on the new pc');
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
    let text = '';
    const code = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('send never printed a code')), 15000);
      const look = (d) => { text += d; const m = /receive \S+ ([0-9a-f]{8})/.exec(text); if (m) { clearTimeout(to); resolve(m[1]); } };
      child.stdout.on('data', look); child.stderr.on('data', look);
    });
    const out = path.join(base, 'rx', 'w.ccm');
    write(out, fs.readFileSync(whole).subarray(0, 4_000_000)); // a download that stopped partway
    const r = await new Promise((resolve) => {
      const c = runAsync(['receive', `127.0.0.1:${port}`, code, out]);
      c.on('close', (status) => resolve(status));
    });
    assert.equal(r, 0);
    assert.ok(fs.readFileSync(out).equals(fs.readFileSync(whole)));
  } finally {
    child.kill();
  }
});
