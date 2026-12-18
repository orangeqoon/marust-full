'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { attachWindowRecovery } = require('../host/layer1/window-recovery');

function makeMockWindow() {
  const win = new EventEmitter();
  const webContents = new EventEmitter();
  let reloads = 0;
  let destroyed = false;
  webContents.isDestroyed = () => destroyed;
  webContents.reloadIgnoringCache = () => { reloads += 1; };
  win.webContents = webContents;
  win.isDestroyed = () => destroyed;
  return {
    win,
    webContents,
    getReloads: () => reloads,
    destroy: () => { destroyed = true; win.emit('closed'); }
  };
}

test('unresponsive triggers reload after graceMs if still unresponsive', async () => {
  const mock = makeMockWindow();
  attachWindowRecovery(mock.win, { graceMs: 15, cooldownMs: 100 });
  mock.win.emit('unresponsive');
  assert.equal(mock.getReloads(), 0);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(mock.getReloads(), 1);
  mock.destroy();
});

test('responsive before graceMs cancels scheduled reload', async () => {
  const mock = makeMockWindow();
  attachWindowRecovery(mock.win, { graceMs: 30, cooldownMs: 100 });
  mock.win.emit('unresponsive');
  mock.win.emit('responsive');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mock.getReloads(), 0);
  mock.destroy();
});

test('render-process-gone reloads on crash and ignores clean-exit', () => {
  let now = 100000;
  const mock = makeMockWindow();
  attachWindowRecovery(mock.win, { graceMs: 10, cooldownMs: 30000, now: () => now });

  mock.webContents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  assert.equal(mock.getReloads(), 0);

  mock.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(mock.getReloads(), 1);

  // Within cooldown -> skipped
  now += 5000;
  mock.webContents.emit('render-process-gone', {}, { reason: 'oom' });
  assert.equal(mock.getReloads(), 1);

  // Past cooldown -> reloads again
  now += 30000;
  mock.webContents.emit('render-process-gone', {}, { reason: 'oom' });
  assert.equal(mock.getReloads(), 2);
  mock.destroy();
});

test('rate limit caps reloads within window and quitting skips reload', () => {
  let now = 100000;
  let quitting = false;
  const mock = makeMockWindow();
  attachWindowRecovery(mock.win, {
    graceMs: 0,
    cooldownMs: 1000,
    windowMs: 60000,
    maxReloadsInWindow: 2,
    now: () => now,
    isQuitting: () => quitting
  });

  mock.win.emit('unresponsive');
  now += 2000;
  mock.win.emit('unresponsive');
  now += 2000;
  mock.win.emit('unresponsive'); // 3rd within window -> capped at 2
  assert.equal(mock.getReloads(), 2);

  now += 70000;
  quitting = true;
  mock.win.emit('unresponsive'); // quitting -> skipped
  assert.equal(mock.getReloads(), 2);
  mock.destroy();
});
