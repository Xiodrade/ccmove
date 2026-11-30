'use strict';
// How a command talks to the outside. People get sentences; the GUI (run with --events) gets one JSON
// object per line on stdout and the same sentences on stderr for its "Show details" list.
//
// Event types (field names are the contract with gui.html and docs/screenshots/demo-data.js):
//   scan-progress {files, bytes}                 scan {…see scan.js}
//   progress      {files, bytes, written?}       packed {files, bytes, written, secs, out, parts, unreadable, links}
//   listening     {name, size, port, code, addrs:[{ip, nic}]}
//   peer          {who, state: started|resumed|finished|disconnected, done, total, secs}
//   transfer      {done, total, rate}            received {out, size}
//   restored      {dry, written, same, keptNewer, failed, backups, secs, backupDir, kept:[], skipped:[], nextSteps:[]}
//   error         {message}

const { throttle } = require('./util');

function makeUI(eventsMode) {
  const human = eventsMode ? process.stderr : process.stdout;
  let progressShown = false;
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
  };
  return ui;
}

module.exports = { makeUI };
