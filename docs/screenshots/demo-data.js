// Made-up data for the README screenshots. Nothing here comes from a real PC.
// To retake them: run `ccmove gui` against an empty folder (--home), load this file into the page
// (for example with playwright addScriptTag), then call window.__demo(scene) for each scene below
// (start, pick-projects, pick-sessions, pack, move, done) and screenshot at 1440x900.
(() => {
  const GB = 2 ** 30, MB = 2 ** 20, KB = 1024;
  const day = (d) => Date.UTC(2026, 10, d, 15, 0);
  const H = 'C:\\Users\\alex', CODE = H + '\\code', WORK = 'D:\\work';
  const enc = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

  // Items have the shape lib/scan.js produces (see its Item typedef).
  // The project items a session's files live in: the top folder under its root, or the root's loose files when it ran in the root itself.
  const needsOf = (cwd) => {
    const root = [CODE, WORK].find((r) => cwd === r || cwd.startsWith(r + '\\'));
    return ['p|' + root + '|' + (cwd === root ? '' : cwd.slice(root.length + 1).split('\\')[0])];
  };
  const proj = (root, name, size, files) => ({ key: 'p|' + root + '|' + (name || ''), cat: 'projects', kind: 'project', root, name, size, files,
    paths: [name ? root + '\\' + name : root + '\\README.md'], mtime: day(20) });
  const sessItem = (cwd, id, kind, title, size, d) => ({ key: 's|' + enc(cwd) + '|' + id, cat: 'sessions', enc: enc(cwd), id, kind, title, size,
    mtime: day(d), paths: [H + '\\.claude\\projects\\' + enc(cwd) + '\\' + id], needs: needsOf(cwd) });
  const sess = (cwd, id, title, size, d) => sessItem(cwd, id, 'session', title, size, d);
  const mem = (cwd, size) => sessItem(cwd, 'memory', 'memory', null, size, 28);
  const claude = (name, size) => ({ key: 'c|' + name, cat: 'settings', kind: 'claude', name, size, paths: [H + '\\.claude\\' + name], mtime: day(28) });
  const secret = (name, size, desktop) => ({ key: 'x|' + name, cat: desktop ? 'settings' : 'secrets', kind: desktop ? 'desktop' : 'secret', name, size, paths: [name], mtime: day(1) });

  const items = [
    proj(CODE, 'storefront-api', 1.84 * GB, 2210), proj(CODE, 'mobile-app', 1.21 * GB, 1876), proj(CODE, 'design-system', 642 * MB, 930),
    proj(CODE, 'data-pipeline', 414 * MB, 512), proj(CODE, 'docs-site', 183 * MB, 377), proj(CODE, 'invoice-generator', 96 * MB, 214),
    proj(CODE, 'home-automation', 58 * MB, 160), proj(CODE, 'dotfiles', 2.4 * MB, 41), proj(CODE, 'scratch', 1.1 * MB, 18), proj(CODE, null, 38 * KB, 4),
    proj(WORK, 'client-portal', 2.62 * GB, 3120), proj(WORK, 'reporting-service', 870 * MB, 1004), proj(WORK, 'infra', 12 * MB, 96),
    mem(CODE, 48 * KB),
    sess(CODE, 's1', 'Plan the storage layer refactor', 212 * MB, 28),
    sess(CODE, 's2', 'Set up a monorepo with shared types', 96 * MB, 21),
    mem(CODE + '\\storefront-api', 12 * KB),
    sess(CODE + '\\storefront-api', 's3', 'Add retry queue for payment webhooks', 640 * MB, 29),
    sess(CODE + '\\storefront-api', 's4', 'Fix flaky checkout tests', 188 * MB, 25),
    sess(CODE + '\\storefront-api', 's5', 'Upgrade to Postgres 16', 74 * MB, 17),
    sess(CODE + '\\mobile-app', 's6', 'Offline sync for drafts', 431 * MB, 27),
    sess(CODE + '\\mobile-app', 's7', 'Dark mode pass on settings screens', 52 * MB, 19),
    sess(WORK + '\\client-portal', 's8', 'Invite flow and role permissions', 1.07 * GB, 26),
    sess(WORK + '\\client-portal', 's9', 'Speed up the dashboard queries', 233 * MB, 14),
    claude('file-history', 154 * MB), claude('plugins', 61 * MB), claude('paste-cache', 18 * MB), claude('skills', 3.2 * MB),
    claude('history.jsonl', 1.4 * MB), claude('agents', 96 * KB), claude('settings.json', 3 * KB), claude('CLAUDE.md', 2 * KB),
    secret(H + '\\AppData\\Roaming\\Claude\\claude-code-sessions', 31 * KB, true),
    secret(H + '\\.ssh', 4 * KB), secret(H + '\\.gitconfig', 1 * KB), secret(H + '\\AppData\\Roaming\\Microsoft\\UserSecrets', 2 * KB),
  ];
  const encPath = {};
  for (const p of [CODE, CODE + '\\storefront-api', CODE + '\\mobile-app', WORK + '\\client-portal']) encPath[enc(p)] = p;
  const scan = {
    roots: [CODE, WORK], encPath, items,
    rejected: [{ path: H + '\\OneDrive\\Documents\\notes', why: 'OneDrive (syncs itself; reading would download cloud files)' }],
    excludedByRoot: { [CODE]: 214, [WORK]: 61 }, excluded: 275, env: ['JAVA_HOME', 'ANDROID_HOME'], mcp: ['github', 'postgres'],
    credentials: true, secrets: Array(7).fill('x'), links: [], errors: [], files: 18442, total: 0, at: Date.UTC(2026, 10, 30, 17, 5),
  };

  // Freeze the page: no more polling the real ccmove, so injected state stays put.
  window.fetch = () => new Promise(() => {});
  sessionStorage.clear();
  document.getElementById('hostline').textContent = 'Running on DESKTOP-ALEX';
  Object.assign(S.form, { out: 'E:\\claude-move.ccm', sendFile: 'E:\\claude-move.ccm', rxOut: H + '\\Downloads\\claude-move.ccm', unFile: H + '\\Downloads\\claude-move.ccm' });
  S.defaults = { bundle: S.form.out, home: H, host: 'DESKTOP-ALEX', minPassphrase: 10 };

  // Fake jobs have the shape gui.js publishes, carrying the events the CLI sends with --events (see lib/ui.js).
  const job = (kind, o) => ({ id: 'demo-' + kind, kind, running: true, code: null, error: null, cancelled: false, events: {}, peers: [], lines: [], lineCount: 0, started: Date.now() - 95000, info: {}, ...o });
  window.__demo = (scene) => {
    S.dismissed = new Set(); S.job = null; S.msg = {};
    if (scene === 'start') { S.mode = null; S.step = null; }
    if (scene.startsWith('pick')) {
      S.mode = 'old'; S.step = 'pick'; S.visited = new Set(['pick']);
      S.scan = scan; S.scanAt = scan.at; buildLeaves(scan);
      S.cat = scene === 'pick-sessions' ? 'sessions' : 'projects';
      for (const l of S.leaves) if (l.kind === 'project' && (l.name === 'scratch' || l.name === 'infra')) l.checked = false;
    }
    if (scene === 'pack') {
      S.mode = 'old'; S.step = 'pack'; S.visited = new Set(['pick', 'save', 'pack']); S.packTotal = 12.4 * GB;
      S.job = job('pack', { events: { progress: { t: 'progress', files: 9112, bytes: 7.9 * GB, written: 4.1 * GB } } });
    }
    if (scene === 'move') {
      S.mode = 'old'; S.step = 'move'; S.visited = new Set(['pick', 'save', 'pack', 'move']);
      S.job = job('send', {
        events: {
          listening: { t: 'listening', name: 'claude-move.ccm', size: 8.3 * GB, port: 47474, code: '4c7e19a2', addrs: [{ ip: '192.168.1.24', nic: 'Ethernet' }, { ip: '192.168.1.31', nic: 'Wi-Fi' }] },
          transfer: { t: 'transfer', done: 5.2 * GB, total: 8.3 * GB, rate: 141.6 * MB },
        },
        peers: [{ t: 'peer', who: '192.168.1.40', state: 'started', done: 0, total: 8.3 * GB }],
      });
    }
    if (scene === 'done') {
      S.mode = 'new'; S.step = 'restore'; S.visited = new Set(['get', 'what', 'restore']);
      S.job = job('unpack', { running: false, code: 0, lines: ['Bundle from DESKTOP-ALEX (alex), made 2026-11-30T17:08:11.000Z'], events: { restored: {
        t: 'restored', dry: false, written: 18190, same: 0, keptNewer: 0, merged: 1, failed: 0, backups: 0, secs: 74, backupDir: null, kept: [], skipped: [], failedFiles: [],
        nextSteps: ['Run claude and sign in with /login. Your login does not travel.', 'Reinstall dependencies in each project: npm install, dotnet restore, pip install -r requirements.txt.',
          'Sign in again where Windows keeps the login: git push (credential manager), gh auth login, Docker, Azure.'] } } });
    }
    render();
    document.getElementById('hostline').textContent = 'Running on DESKTOP-ALEX';
  };
})();
