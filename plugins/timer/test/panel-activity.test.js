'use strict';

/* 時計 iframe の偽メッセージと表示専用ポーリングだけを試す。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'ui', 'clock.js'), 'utf8');

class FakeElement {
  constructor(tag, id) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = id || '';
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.style = {};
    this.classList = { add() {}, remove() {} };
    this.value = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.options = [];
  }

  appendChild(node) {
    if (!node) return node;
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node) {
    const at = this.children.indexOf(node);
    if (at >= 0) this.children.splice(at, 1);
    node.parentNode = null;
    return node;
  }

  addEventListener(name, fn) {
    (this.listeners[name] || (this.listeners[name] = [])).push(fn);
  }

  dispatch(name, event) {
    (this.listeners[name] || []).forEach((fn) => fn(event || {}));
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  get firstChild() { return this.children[0] || null; }
}

class FakeDocument extends FakeElement {
  constructor() {
    super('#document');
    this.byId = {};
    this.hidden = false;
    this.visibilityState = 'visible';
    this.activeElement = null;
    this.body = new FakeElement('body');
    this.documentElement = new FakeElement('html');
    this.appendChild(this.documentElement);
    this.appendChild(this.body);
  }

  add(id, tag) {
    const node = new FakeElement(tag || 'div', id);
    this.byId[id] = node;
    return node;
  }

  getElementById(id) { return this.byId[id] || null; }
  createElement(tag) { return new FakeElement(tag); }
}

function setupClock() {
  const document = new FakeDocument();
  [
    ['display', 'button'], ['status', 'p'], ['legacy', 'p'], ['error', 'p'],
    ['hours', 'input'], ['minutes', 'input'], ['seconds', 'input'],
    ['title', 'input'], ['category', 'input'], ['mode-countdown', 'button'],
    ['mode-countup', 'button'], ['apply-duration', 'button'], ['presets', 'div'],
    ['pause-duration', 'p'], ['duration', 'form'], ['start', 'button'],
    ['stop', 'button'], ['reset', 'button']
  ].forEach(([id, tag]) => document.add(id, tag));

  const calls = [];
  const intervals = [];
  const timeouts = [];
  const parent = { postMessage(message) { calls.push(message); } };
  const window = {
    document,
    parent,
    top: null,
    location: { origin: 'http://test.invalid' },
    listeners: {},
    addEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn); },
    dispatch(name, event) { (this.listeners[name] || []).forEach((fn) => fn(event)); },
    setTimeout(fn) { const handle = { fn, unref() {} }; timeouts.push(handle); return handle; },
    clearTimeout() {},
    setInterval(fn) { const handle = { fn }; intervals.push(handle); return handle; },
    clearInterval() {},
    localStorage: { getItem() { return null; }, setItem() {} }
  };
  window.top = window;
  const context = {
    createCalendarConnection: require('../ui/calendar-connect').createCalendarConnection,
    window,
    document,
    parent,
    location: window.location,
    localStorage: window.localStorage,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    setInterval: window.setInterval,
    clearInterval: window.clearInterval,
    Promise,
    console
  };
  vm.runInNewContext(SOURCE, context, { filename: 'clock.js' });
  assert.strictEqual(intervals.length, 1, '時計のポーリングタイマーは1本だけ');
  return { document, window, parent, calls, context, timeouts, interval: intervals[0] };
}

function count(world, method) {
  return world.calls.filter((message) => message.method === method).length;
}

(() => {
  const world = setupClock();
  const initialStateCalls = count(world, 'plugin.timer.getState');
  assert.strictEqual(initialStateCalls, 1, '初期表示は状態を1回読む');

  world.document.hidden = true;
  world.document.dispatch('visibilitychange', {});
  world.interval.fn();
  assert.strictEqual(count(world, 'plugin.timer.getState'), initialStateCalls, 'hidden 中は表示ポーリングしない');

  world.document.hidden = false;
  world.document.dispatch('visibilitychange', {});
  assert.strictEqual(count(world, 'plugin.timer.getState'), initialStateCalls + 1, '表示復帰時に一度追いつく');

  const beforeInactive = count(world, 'plugin.timer.getState');
  world.window.dispatch('message', { source: {}, data: { type: 'marust:panel-activity', active: false } });
  world.interval.fn();
  assert.strictEqual(count(world, 'plugin.timer.getState'), beforeInactive + 1, '親以外の通知では非活動にならない');

  const beforeParentInactive = count(world, 'plugin.timer.getState');
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:panel-activity', active: false } });
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:event', name: 'timer.changed' } });
  world.interval.fn();
  assert.strictEqual(count(world, 'plugin.timer.getState'), beforeParentInactive, '非活動中は通常イベントとポーリングを無視する');

  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:panel-activity', active: true } });
  const afterActive = count(world, 'plugin.timer.getState');
  assert.strictEqual(afterActive, beforeParentInactive + 1, '非活動から戻ると一度だけ状態を読む');
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:panel-activity', active: true } });
  assert.strictEqual(count(world, 'plugin.timer.getState'), afterActive, '同じ活動通知では二重に追いつかない');
  world.interval.fn();
  assert.strictEqual(count(world, 'plugin.timer.getState'), afterActive + 1, '活動中は通常ポーリングを続ける');

  console.log('timer clock panel activity tests passed');
})();

(() => {
  const world = setupClock();
  const title = world.document.byId.title, category = world.document.byId.category;
  title.value = 'restored unsaved title'; category.value = 'old category';
  world.window.marustPanelFieldDirty = el => el === title;
  const writes = count(world, 'plugin.timer.setTitle');
  world.context.applyTitlePluginState({ title: 'old server title', category: 'new server category' });
  assert.strictEqual(title.value, 'restored unsaved title');
  assert.strictEqual(category.value, 'new server category');
  assert.strictEqual(count(world, 'plugin.timer.setTitle'), writes, 'clean category hydration must not implicitly submit dirty title');
  let released = 0;
  world.window.marustPanelReleaseFields = fields => { released += fields.length; };
  title.dispatch('input', {});
  world.context.apply({ ok: true, title: 'stale response', category: 'stale category' });
  assert.strictEqual(title.value, 'restored unsaved title', 'local edit survives a stale getState before debounce');
  assert.strictEqual(category.value, 'new server category');
  world.timeouts[world.timeouts.length - 1].fn();
  assert.strictEqual(count(world, 'plugin.timer.setTitle'), writes + 1);
  assert.ok(count(world, 'favorites.get') > 0, 'real call returns request ID without breaking subsequent favorites request');
  const saved = world.calls.filter(row => row.method === 'plugin.timer.setTitle').pop();
  world.window.dispatch('message', { source: {}, data: { type: 'marust:result', id: saved.id, result: { ok: true } } });
  assert.strictEqual(released, 0, 'foreign acknowledgement cannot release draft');
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:result', id: saved.id, result: { ok: true } } });
  assert.strictEqual(released, 2, 'authenticated matching save acknowledgement releases only unchanged fields');
  console.log('timer actual call draft save acknowledgement and mixed clean/dirty hydration PASS');
})();
