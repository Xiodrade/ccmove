// Entry point for the single-file ccmove.exe (built by `npm run build:exe`, which needs Bun).
// Node never runs this file: `node ccmove.js` stays the normal way in.
import page from './gui.html' with { type: 'text' };

globalThis.CCMOVE_PAGE = page;
// Double-clicking the exe opens the browser GUI.
if (process.argv.length <= 2) {
  process.argv.push('gui');
  // A double-clicked window that fails stays open long enough to read why.
  process.on('exit', (code) => { if (code === 1 || code === 2) require('child_process').spawnSync('cmd', ['/c', 'pause'], { stdio: 'inherit' }); });
}
require('./ccmove.js'); // Bun allows require in a module, and bundles what it names
