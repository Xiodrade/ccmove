'use strict';
// How a command talks to the outside. People get sentences; the GUI (run with --events) gets one JSON
// object per line on stdout and the same sentences on stderr for its "Show details" list.
//
// Event types. Field names are the contract with gui.html and docs/screenshots/demo-data.js.
//   scan-progress {files, bytes}
//   scan          the scan result, see the Scan typedef in scan.js
//   progress      {files, bytes, written?}            pack, unpack and verify while they run
//   packed        {files, bytes, written, secs, out, parts, unreadable, links}
//   listening     {name, size, port, code, addrs: [{ip, nic}]}
//   peer          {who, state: started|resumed|finished|disconnected, done, total, secs?}
//   transfer      {done, total, rate}                 send and receive while bytes move
//   received      {out, size}
//   restored      {dry, written, same, keptNewer, merged, failed, backups, secs, backupDir,
//                  kept: [path], skipped: [text], failedFiles: [text], nextSteps: [text]}
//   verified      {files, bytes}
//   error         {message}

const { throttle } = require('./util');

function makeUI(eventsMode) {
  const human = eventsMode ? process.stderr : process.stdout;
  let progressShown = false;
  const cleanups = new Set();
  const ui = {
    events: !!eventsMode,
    say(text = '') { if (progressShown) ui.endProgress(); human.write(text + '\n'); },
    warn(text) { if (progressShown) ui.endProgress(); process.stderr.write('! ' + text + '\n'); },
    // A finished fact: an event for the GUI, a sentence for people.
    event(ev, text) {
      if (eventsMode) process.stdout.write(JSON.stringify(ev) + '\n');
      if (text) ui.say(text);
    },
    // A live counter: one JSON line for the GUI, or one self-overwriting line in a terminal.
    progress: throttle(eventsMode ? 400 : 1000, (ev, text) => {
      if (eventsMode) return process.stdout.write(JSON.stringify(ev) + '\n');
      process.stdout.write('\r  ' + text + '   ');
      progressShown = true;
    }),
    endProgress() {
      if (progressShown && !eventsMode) process.stdout.write('\r' + ' '.repeat(70) + '\r');
      progressShown = false;
    },
    // Work to undo if the person presses Ctrl+C (half-written bundles, temp files). Returns an unregister function.
    onInterrupt(fn) { cleanups.add(fn); return () => cleanups.delete(fn); },
    interrupted() { for (const fn of cleanups) { try { fn(); } catch {} } },
  };
  return ui;
}

module.exports = { makeUI };
