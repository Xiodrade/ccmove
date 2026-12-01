// Entry point for the single-file ccmove.exe (built by `npm run build:exe`, which needs Bun).
// Node never runs this file: `node ccmove.js` stays the normal way in.
import page from './gui.html' with { type: 'text' };

globalThis.CCMOVE_PAGE = page;
// Double-clicking the exe opens the browser GUI.
if (process.argv.length <= 2) process.argv.push('gui');
require('./ccmove.js'); // Bun allows require in a module, and bundles what it names
