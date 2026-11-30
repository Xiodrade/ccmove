'use strict';
// pack: walk the chosen folders and write an encrypted bundle.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { pipeline } = require('stream');
const { once } = require('events');
const { fail, fmtBytes, parseSize, lc, askNewPassphrase, claudeRunning } = require('./util');
const { SECRET_RE, locations, readClaudeState, resolveRoots, readUserEnv } = require('./discover');
const { newStats, planAreas, walkArea } = require('./walk');
const { CHUNK, SMALL_FILE, newHeader, deriveKey, Encryptor } = require('./frames');
const { JSON_KIND, partName, bundleExists, removeBundle, SplitWriter, record, fileStart, fileChunk, fileEnd, fileRecord } = require('./bundle');
const { scan, printScan, printProblems } = require('./scan');

// Small files are read whole, several ahead of where we are, so the per-file open cost
// (antivirus scanning each file the first time it's opened) overlaps instead of adding up.
const AHEAD_FILES = 48;
const AHEAD_BYTES = 96 << 20;

function readSelection(file) {
  if (!file) return null;
  let sel;
  try { sel = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail('cannot read selection file: ' + e.message); }
  return { skip: Array.isArray(sel.skip) ? sel.skip : [], env: Array.isArray(sel.env) ? sel.env : null, includeCredentials: !!sel.includeCredentials };
}

// A whole file, or the reason it couldn't be read.
async function readWhole(abs) {
  try { return { data: await fsp.readFile(abs) }; } // reads to EOF, so a file that grew is complete
  catch (e) { return { error: e.code || e.message }; }
}

// Walk results in order, with small files already being read in the background.
// Yields { f, read } where read is a promise of readWhole() for small files, null otherwise.
async function* readAhead(files) {
  const ahead = [];
  let bytes = 0, walking = true;
  const fill = async () => {
    while (walking && ahead.length < AHEAD_FILES && bytes < AHEAD_BYTES) {
      const next = await files.next();
      if (next.done) { walking = false; return; }
      const f = next.value;
      const small = !f.dir && f.size <= SMALL_FILE;
      if (small) bytes += f.size;
      ahead.push({ f, read: small ? readWhole(f.abs) : null });
    }
  };
  for (await fill(); ahead.length; await fill()) {
    const item = ahead.shift();
    if (item.read) bytes -= item.f.size;
    yield item;
  }
}

async function cmdPack(args, ui) {
  const out = args._[1];
  const loc = locations(args);
  const state = readClaudeState(loc);
  const { roots, rejected } = resolveRoots(loc, args, state);
  const selection = readSelection(args.select);
  const opts = { ...args, includeCredentials: !!(args.includeCredentials || (selection && selection.includeCredentials)) };
  const areas = planAreas(loc, opts, roots, selection);

  if (args.dryRun) {
    const s = await scan(loc, state, areas, roots, rejected, (st) => ui.progress({ t: 'scan-progress', files: st.files, bytes: st.bytes }, `scanning... ${st.files} files, ${fmtBytes(st.bytes)}`));
    ui.endProgress();
    if (ui.events) ui.event({ t: 'scan', ...s }); else printScan(s, ui);
    return;
  }
  if (!out) fail('usage: ccmove pack <bundle.ccm> [--dry-run] [--split 3900M] ...');
  if (bundleExists(out)) fail('bundle already exists: ' + out);
  const pass = await askNewPassphrase();

  const hdr = newHeader();
  const enc = new Encryptor(await deriveKey(pass, hdr), hdr);
  const writer = new SplitWriter(out, args.split ? parseSize(args.split) : 0);
  const done = new Promise((res, rej) => pipeline(enc, writer, (e) => (e ? rej(e) : res())));
  let failed = null;
  done.catch((e) => { failed = e; });
  const put = async (b) => { if (failed) throw failed; if (!enc.write(b)) await once(enc, 'drain'); };

  // A pack that fails or is interrupted leaves no half-written bundle behind.
  const cleanup = () => { writer.destroy(); try { removeBundle(out); } catch {} };
  const unregister = ui.onInterrupt(cleanup);
  try {
    if (claudeRunning(loc.claude)) ui.warn('Claude Code is running. Sessions that are open right now are copied as they stand.');
    await put(record('M', { v: hdr.v, created: new Date().toISOString(), host: os.hostname(), user: os.userInfo().username,
      home: loc.home, claude: loc.claude, appdata: loc.appdata, roots: args.noProjects ? [] : roots, encPath: args.noClaude ? {} : state.encPath }));
    if (!args.noClaude && state.json) {
      const cj = state.json;
      await put(record('J', { kind: JSON_KIND.claudeJson, data: { projects: cj.projects || {}, mcpServers: cj.mcpServers || {}, githubRepoPaths: cj.githubRepoPaths || {} } }));
    }
    if (!args.noSecrets && !args.noEnv) {
      let env = readUserEnv();
      if (selection && selection.env) env = Object.fromEntries(Object.entries(env).filter(([k]) => selection.env.includes(k)));
      await put(record('J', { kind: JSON_KIND.env, data: env }));
    }

    const stats = newStats();
    const t0 = Date.now();
    // Only the bundle itself and its numbered parts are skipped, not files that merely start with its name.
    const outAbs = lc(path.resolve(out));
    const isOwnBundle = (p) => p === outAbs || (p.startsWith(outAbs + '.') && /^\.\d{3}$/.test(p.slice(outAbs.length)));
    const tick = () => ui.progress({ t: 'progress', files: stats.files, bytes: stats.bytes, written: writer.total },
      `${stats.files} files, ${fmtBytes(stats.bytes)} read, ${fmtBytes(writer.total)} written`);
    const counted = (f, n) => { stats.files++; stats.bytes += n; if (SECRET_RE.test(path.basename(f.abs))) stats.secrets.push(f.abs); tick(); };
    const bigBuf = Buffer.allocUnsafe(CHUNK);

    for (const a of areas) {
      const meta = (f, extra) => ({ a: a.area, b: a.area === 'project' ? a.base : undefined, p: f.rel.replace(/\\/g, '/'), ...extra });
      for await (const { f, read } of readAhead(walkArea(a, stats)[Symbol.asyncIterator]())) {
        if (isOwnBundle(lc(f.abs))) continue;
        if (f.dir) { await put(record('D', meta(f))); continue; }
        if (read) {
          const r = await read;
          if (r.error) { stats.errors.push(`${f.abs}: ${r.error}`); continue; }
          await put(fileRecord(meta(f, { m: f.mtimeMs, s: f.size }), r.data, CHUNK));
          counted(f, r.data.length);
          continue;
        }
        // A big file streams through one buffer. It's read until EOF rather than to its listed size,
        // because session files that are open right now keep growing.
        let fh;
        try { fh = await fsp.open(f.abs, 'r'); } catch (e) { stats.errors.push(`${f.abs}: ${e.code}`); continue; }
        await put(fileStart(meta(f, { m: f.mtimeMs, s: f.size })));
        let ok = true, pos = 0;
        try {
          for (;;) {
            const { bytesRead } = await fh.read(bigBuf, 0, bigBuf.length, pos);
            if (!bytesRead) break;
            pos += bytesRead;
            await put(fileChunk(bigBuf.subarray(0, bytesRead))); // copies, so bigBuf can be reused
            tick();
          }
        } catch (e) { ok = false; stats.errors.push(`${f.abs}: ${e.code || e.message}`); }
        await fh.close().catch(() => {});
        await put(fileEnd(ok));
        if (ok) counted(f, pos);
      }
    }
    await put(record('E', {}));
    enc.end();
    await done;
    ui.endProgress();

    const secs = Math.round((Date.now() - t0) / 1000);
    const parts = args.split ? writer.part : 0;
    ui.event({ t: 'packed', files: stats.files, bytes: stats.bytes, written: writer.total, secs, out: path.resolve(out), parts,
      unreadable: stats.errors.length, links: stats.links.length },
    `Packed ${stats.files} files (${fmtBytes(stats.bytes)}) into ${fmtBytes(writer.total)} in ${secs}s\n` +
      (parts ? `Parts: ${partName(out, 1)} to ${partName(out, parts)}` : `Bundle: ${path.resolve(out)}`));
    if (stats.secrets.length) ui.say(`Secret-looking files included: ${stats.secrets.length} (see --dry-run for the list)`);
    printProblems(stats, ui);
  } catch (e) {
    cleanup();
    throw e;
  } finally {
    unregister();
  }
}

module.exports = { cmdPack };
