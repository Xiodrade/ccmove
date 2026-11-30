'use strict';
// pack: walk the chosen folders and write an encrypted bundle.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { pipeline } = require('stream');
const { once } = require('events');
const { fail, fmtBytes, parseSize, lc, readJson, askHidden, claudeRunning, MIN_PASSPHRASE } = require('./util');
const { SECRET_RE, locations, resolveRoots, readUserEnv, sessionFolders } = require('./discover');
const { newStats, planAreas, walkArea } = require('./walk');
const { CHUNK, newHeader, deriveKey, Encryptor } = require('./frames');
const { bundleExists, removeBundle, SplitWriter, record, fileStart, fileChunk, fileEnd, fileRecord } = require('./bundle');
const { scan, printScan, printProblems } = require('./scan');

// Small files are read several at a time ahead of where we are, so the per-file open cost
// (antivirus scanning each file the first time it's opened) overlaps instead of adding up.
const SMALL_FILE = CHUNK;
const AHEAD_FILES = 48;
const AHEAD_BYTES = 96 << 20;

function readSelection(file) {
  if (!file) return null;
  let sel;
  try { sel = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail('cannot read selection file: ' + e.message); }
  return { skip: Array.isArray(sel.skip) ? sel.skip : [], env: Array.isArray(sel.env) ? sel.env : null, includeCredentials: !!sel.includeCredentials };
}

async function readWhole(abs) {
  let fh;
  try { fh = await fsp.open(abs, 'r'); } catch (e) { return { error: e.code || e.message, opened: false }; }
  try { return { data: await fh.readFile() }; } // reads to EOF, so a file that grew is complete
  catch (e) { return { error: e.code || e.message, opened: true }; }
  finally { await fh.close().catch(() => {}); }
}

async function cmdPack(args, ui) {
  const out = args._[1];
  const loc = locations(args);
  const { roots, rejected } = resolveRoots(loc, args);
  const selection = readSelection(args.select);
  const areas = planAreas(loc, args, roots, selection);

  if (args.dryRun) {
    const s = await scan(loc, areas, roots, rejected, (st) => ui.progress({ t: 'scan-progress', files: st.files, bytes: st.bytes }, `scanning... ${st.files} files, ${fmtBytes(st.bytes)}`));
    ui.endProgress();
    if (ui.events) ui.event({ t: 'scan', ...s }); else printScan(s, ui);
    return;
  }
  if (!out) fail('usage: ccmove pack <bundle.ccm> [--dry-run] [--split 3900M] ...');
  if (bundleExists(out)) fail('bundle already exists: ' + out);
  const typed = !process.env.CCMOVE_PASSPHRASE; // the GUI and scripts pass it in, people type it twice
  const pass = await askHidden('Passphrase for the bundle: ');
  if (pass.length < MIN_PASSPHRASE) fail(`use a passphrase of at least ${MIN_PASSPHRASE} characters`);
  if (typed && (await askHidden('Repeat passphrase: ')) !== pass) fail('passphrases differ');

  const hdr = newHeader();
  const enc = new Encryptor(await deriveKey(pass, hdr), hdr);
  const writer = new SplitWriter(out, args.split ? parseSize(args.split) : 0);
  const done = new Promise((res, rej) => pipeline(enc, writer, (e) => (e ? rej(e) : res())));
  let failed = null;
  done.catch((e) => { failed = e; });
  const put = async (b) => { if (failed) throw failed; if (!enc.write(b)) await once(enc, 'drain'); };

  // A pack that fails or is interrupted leaves no half-written bundle behind.
  const cleanup = () => { writer.destroy(); try { removeBundle(out); } catch {} };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.once('SIGINT', onSignal);
  try {
    if (claudeRunning()) ui.warn('Claude Code is running. Sessions that are open right now are copied as they stand.');
    await put(record('M', { v: hdr.v, created: new Date().toISOString(), host: os.hostname(), user: os.userInfo().username,
      home: loc.home, claude: loc.claude, appdata: loc.appdata, roots, encPath: args.noClaude ? {} : sessionFolders(loc.claude) }));
    if (!args.noClaude) {
      const cj = readJson(loc.claudeJson, null);
      if (cj) await put(record('J', { kind: 'claudejson', data: { projects: cj.projects || {}, mcpServers: cj.mcpServers || {}, githubRepoPaths: cj.githubRepoPaths || {} } }));
    }
    if (!args.noSecrets && !args.noEnv) {
      let env = readUserEnv();
      if (selection && selection.env) env = Object.fromEntries(Object.entries(env).filter(([k]) => selection.env.includes(k)));
      await put(record('J', { kind: 'env', data: env }));
    }

    const stats = newStats();
    const t0 = Date.now();
    const outAbs = lc(out);
    const tick = () => ui.progress({ t: 'progress', files: stats.files, bytes: stats.bytes, written: writer.total },
      `${stats.files} files, ${fmtBytes(stats.bytes)} read, ${fmtBytes(writer.total)} written`);
    const counted = (f, n) => { stats.files++; stats.bytes += n; if (SECRET_RE.test(path.basename(f.abs))) stats.secrets.push(f.abs); tick(); };
    const bigBuf = Buffer.allocUnsafe(CHUNK);

    for (const a of areas) {
      const meta = (f, extra) => ({ a: a.area, b: a.area === 'project' ? a.base : undefined, p: f.rel.replace(/\\/g, '/'), ...extra });
      const files = walkArea(a, stats)[Symbol.asyncIterator]();
      const ahead = []; let aheadBytes = 0, walking = true;
      const fill = async () => {
        while (walking && ahead.length < AHEAD_FILES && aheadBytes < AHEAD_BYTES) {
          const next = await files.next();
          if (next.done) { walking = false; break; }
          const f = next.value;
          if (lc(f.abs).startsWith(outAbs)) continue;
          const small = !f.dir && f.size <= SMALL_FILE;
          if (small) aheadBytes += f.size;
          ahead.push({ f, read: small ? readWhole(f.abs) : null });
        }
      };

      for (await fill(); ahead.length; await fill()) {
        const { f, read } = ahead.shift();
        if (f.dir) { await put(record('D', meta(f))); continue; }
        if (read) {
          const r = await read;
          aheadBytes -= f.size;
          if (r.error) {
            stats.errors.push(`${f.abs}: ${r.error}`);
            if (r.opened) await put(Buffer.concat([fileStart(meta(f, { m: f.mtimeMs, s: f.size })), fileEnd(false)]));
            continue;
          }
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
      (parts ? `Parts: ${out}.001 to .${String(parts).padStart(3, '0')}` : `Bundle: ${path.resolve(out)}`));
    if (stats.secrets.length) ui.say(`Secret-looking files included: ${stats.secrets.length} (see --dry-run for the list)`);
    printProblems(stats, ui);
  } catch (e) {
    cleanup();
    throw e;
  } finally {
    process.removeListener('SIGINT', onSignal);
  }
}

module.exports = { cmdPack };
