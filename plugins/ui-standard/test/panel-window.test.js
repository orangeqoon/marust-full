'use strict';

const assert = require('assert');
const createPanelWindowManager = require('../shell/core/panel-window');

function fakeWindow(name) {
  const listeners = new Map();
  const target = {
    name,
    closed: false,
    Event: function Event(type) { this.type = type; },
    document: { defaultView: null },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      const bucket = listeners.get(type);
      if (!bucket) return;
      bucket.delete(listener);
      if (!bucket.size) listeners.delete(type);
    },
    dispatchEvent(event) {
      const bucket = listeners.get(event.type);
      if (bucket) [...bucket].forEach((listener) => listener.call(target, event));
      return true;
    },
    listenerCount(type) {
      const bucket = listeners.get(type);
      return bucket ? bucket.size : 0;
    },
    fire(type) {
      target.dispatchEvent(new target.Event(type));
    }
  };
  target.document.defaultView = target;
  return target;
}

function main() {
  const attached = [];
  const detached = [];
  const themed = [];
  const changed = [];
  const fallback = fakeWindow('fallback');
  const host = {
    attachWindow(target) { attached.push(target.name); },
    detachWindow(target) { detached.push(target.name); }
  };
  const manager = createPanelWindowManager({
    pluginHost: host,
    window: fallback,
    applyTheme(target) { themed.push(target.name); }
  });

  const closed = fakeWindow('closed-before-attach');
  closed.closed = true;
  assert.strictEqual(manager.attach(closed), false, 'closed windows are rejected');
  assert.strictEqual(closed.listenerCount('unload'), 0);

  const windows = [];
  for (let i = 0; i < 10; i += 1) {
    const target = fakeWindow(`window-${i}`);
    windows.push(target);
    target.addEventListener('marust:panel-window-changed', () => changed.push(target.name));
    assert.strictEqual(manager.attach(target), true);
    assert.strictEqual(manager.attach(target), false, 'duplicate attach is idempotent');
    assert.strictEqual(target.listenerCount('unload'), 1);
  }
  assert.deepStrictEqual(attached, windows.map((target) => target.name));
  assert.deepStrictEqual(themed, windows.map((target) => target.name));

  const element = { ownerDocument: { defaultView: windows[0] } };
  assert.strictEqual(manager.owner(element), windows[0]);
  element.ownerDocument.defaultView = windows[1];
  assert.strictEqual(manager.owner(element), windows[1], 'owner is resolved after the element moves');
  assert.strictEqual(manager.owner({}), fallback, 'owner falls back without a document');

  assert.strictEqual(manager.refresh(), 10);
  assert.strictEqual(themed.length, 20);
  assert.strictEqual(changed.length, 10);
  assert.strictEqual(changed.filter((name) => name === 'window-0').length, 1);

  windows[0].closed = true;
  windows[4].closed = true;
  assert.strictEqual(manager.refresh(), 8, 'refresh prunes closed windows');
  assert.deepStrictEqual(detached.sort(), ['window-0', 'window-4']);
  assert.strictEqual(windows[0].listenerCount('unload'), 0);
  assert.strictEqual(windows[4].listenerCount('unload'), 0);
  assert.strictEqual(themed.length, 28, 'closed windows are not themed');
  assert.strictEqual(changed.length, 18, 'closed windows do not receive refresh events');

  const unloaded = fakeWindow('unloaded');
  manager.attach(unloaded);
  assert.strictEqual(unloaded.listenerCount('unload'), 1);
  unloaded.fire('unload');
  assert.strictEqual(unloaded.listenerCount('unload'), 0, 'unload listener unregisters itself');
  assert.deepStrictEqual(detached.sort(), ['unloaded', 'window-0', 'window-4']);
  assert.strictEqual(manager.detach(unloaded), false, 'unload is detached only once');

  const quiet = fakeWindow('quiet');
  delete quiet.Event;
  manager.attach(quiet);
  assert.doesNotThrow(() => manager.refresh(), 'refresh tolerates windows without Event');

  manager.dispose();
  assert.strictEqual(windows[1].listenerCount('unload'), 0, 'dispose removes unload listeners');
  assert.strictEqual(windows[2].listenerCount('unload'), 0);
  assert.strictEqual(quiet.listenerCount('unload'), 0);
  assert.strictEqual(detached.length, 12);
  assert.strictEqual(manager.attach(fakeWindow('after-dispose')), false);
  assert.strictEqual(manager.refresh(), 0);
  manager.dispose();
  assert.strictEqual(detached.length, 12, 'dispose is idempotent');

  console.log('panel-window lifecycle/theme/owner/cleanup PASS');
}

try {
  main();
} catch (error) {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
}
