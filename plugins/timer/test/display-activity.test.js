'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
// Execute the real display polling initialization, with only browser/API boundaries replaced.
const source = fs.readFileSync(path.join(__dirname, '../ui/clock.js'), 'utf8');
const calls = [], events = {}, parent = {}, docEvents = {};
let tick;
const document = { hidden: false, addEventListener(name, fn) { docEvents[name] = fn; } };
vm.runInNewContext(source.slice(source.lastIndexOf('\nloadSavedSettings();')), {
  loadSavedSettings() {}, call(method) { calls.push(method); }, parent, document,
  window: { addEventListener(name, fn) { events[name] = fn; } },
  setInterval(fn) { tick = fn; return 1; }
});
const initial = calls.length;
if (events.message) events.message({ source: parent, data: { type: 'marust:panel-activity', active: false } });
tick(); tick(); tick();
assert.strictEqual(calls.length, initial, 'hidden tab must not poll timer or favorites');
events.message({ source: {}, data: { type: 'marust:panel-activity', active: true } });
tick();
assert.strictEqual(calls.length, initial, 'untrusted activity message cannot resume polling');
events.message({ source: parent, data: { type: 'marust:panel-activity', active: true } });
assert.strictEqual(calls.length, initial + 2, 'reactivation refreshes timer and favorites once');
document.hidden = true;
const beforeHidden = calls.length;
for (let i = 0; i < 20; i++) tick();
assert.strictEqual(calls.length, beforeHidden, 'hidden owner window must not poll');
document.hidden = false; docEvents.visibilitychange();
assert.strictEqual(calls.length, beforeHidden + 2);
const beforeTicks = calls.filter(name => name === 'favorites.get').length;
for (let i = 0; i < 15; i++) tick();
assert.strictEqual(calls.filter(name => name === 'favorites.get').length - beforeTicks, 1, 'favorites refresh no faster than15seconds');
assert.ok(calls.every(name => name === 'plugin.timer.getState' || name === 'favorites.get'), 'visibility never starts/stops the timer');
console.log('timer display activity tests passed');
