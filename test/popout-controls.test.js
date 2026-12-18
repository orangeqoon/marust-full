'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const main = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
const handler = main.match(/ipcMain\.handle\('marust:popout-toggle', ([\s\S]*?)\n\}\);/);
assert.ok(handler, 'popout IPC handler exists');
let top = false;
let opacity = 1;
const win = {
  isAlwaysOnTop: () => top,
  setAlwaysOnTop: (v) => { top = v; },
  getOpacity: () => opacity,
  setOpacity: (v) => { opacity = v; }
};
const sender = { mainFrame: {} };
const event = { sender, senderFrame: sender.mainFrame };
const allowed = new Set([win]);
const run = vm.runInNewContext('(' + handler[1] + '\n})', { BrowserWindow: { fromWebContents: () => win }, popoutWindows: allowed });
assert.strictEqual(run(event, 'state').pin, false);
assert.strictEqual(run(event, 'pin').enabled, true);
assert.strictEqual(run(event, 'state').pin, true);
assert.strictEqual(run(event, 'pin').enabled, false);
assert.strictEqual(run(event, 'ghost').enabled, true);
assert.strictEqual(opacity, 0.65);
assert.strictEqual(run(event, 'state').ghost, true);
assert.strictEqual(run(event, 'ghost').enabled, false);
assert.strictEqual(opacity, 1);
assert.strictEqual(run(event, 'other').ok, false);
assert.strictEqual(run({ sender, senderFrame: {} }, 'pin').ok, false);
allowed.delete(win);
assert.strictEqual(run(event, 'pin').ok, false);
console.log('[marust] popout controls passed');

const dock = fs.readFileSync(path.join(__dirname, '..', 'plugins/ui-standard/shell/core/dock.js'), 'utf8');
const control = dock.match(/function addPopoutToggle\(symbol, label, action\) \{[\s\S]*?\n      \}/);
assert.ok(control, 'popout toggle UI exists');
(async () => {
  const children = [];
  const attrs = {};
  let click;
  let bridgeCalls = [];
  const button = { ownerDocument: { defaultView: { marustPopout: { toggle: async (action) => { bridgeCalls.push(action); return { ok: true, enabled: true }; } } } }, setAttribute(k, v) { attrs[k] = v; }, addEventListener(name, fn) { if (name === 'click') click = fn; } };
  const ctx = { document: { createElement: () => button }, el: { appendChild: node => children.push(node) }, window: {}, Promise };
  vm.runInNewContext(control[0], ctx);
  ctx.addPopoutToggle('pin', '最前面', 'pin');
  assert.strictEqual(attrs['aria-pressed'], 'false');
  assert.ok(button.textContent.includes('OFF'));
  click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepStrictEqual(bridgeCalls, ['pin']);
  assert.strictEqual(attrs['aria-pressed'], 'true');
  assert.ok(button.textContent.includes('ON'));
  console.log('[marust] popout UI state passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
