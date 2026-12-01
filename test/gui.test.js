'use strict';
// The GUI server: who may talk to it, and what it refuses before starting a command.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { CLI, tempDir } = require('./helpers');

let child, port, token, base;

before(async () => {
  base = tempDir('gui');
  const urlFile = path.join(base, 'url.txt');
  child = spawn(process.execPath, [CLI, 'gui', '--no-open', '--url-file', urlFile, '--home', base, '--appdata', base], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(urlFile); i++) await new Promise((r) => setTimeout(r, 100));
  const url = new URL(fs.readFileSync(urlFile, 'utf8'));
  port = Number(url.port); token = url.searchParams.get('t');
});

after(() => child.kill());

function call(pathname, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method,
      headers: { 'x-ccmove-token': token, host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: data.startsWith('{') ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('refuses requests without the launch token, from another host name, or from another site', async () => {
  assert.equal((await call('/api/state', { headers: { 'x-ccmove-token': 'nope' } })).status, 403);
  assert.equal((await call('/api/state', { headers: { host: 'evil.example:' + port } })).status, 403);
  assert.equal((await call('/api/scan', { method: 'POST', body: {}, headers: { origin: 'http://evil.example' } })).status, 403);
  const ok = await call('/api/state');
  assert.equal(ok.status, 200);
  assert.ok(ok.json.defaults.minPassphrase >= 10);
});

test('checks a pack request before starting anything', async () => {
  const out = path.join(base, 'x.ccm');
  assert.match((await call('/api/pack', { method: 'POST', body: { out: 'relative.ccm', passphrase: 'long-enough-pass' } })).json.error, /full path/);
  assert.match((await call('/api/pack', { method: 'POST', body: { out, passphrase: 'short' } })).json.error, /at least/);
  assert.match((await call('/api/unpack', { method: 'POST', body: { bundle: path.join(base, 'missing.ccm'), passphrase: 'x' } })).json.error, /Cannot find/);
  assert.match((await call('/api/receive', { method: 'POST', body: { host: '127.0.0.1:1', code: 'zz', out } })).json.error, /8 letters/);
  assert.equal((await call('/api/state')).json.job, null, 'no command was started');
});

test('unknown actions are refused', async () => {
  assert.equal((await call('/api/constructor', { method: 'POST', body: {} })).status, 404);
});
