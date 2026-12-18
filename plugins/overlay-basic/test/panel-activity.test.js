'use strict';

/* オーバーレイ一覧の偽メッセージと表示専用ポーリングだけを試す。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'ui', 'panel.js'), 'utf8');

class FakeElement {
  constructor(tag, id) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = id || '';
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.style = {};
    this.hidden = false;
    this.value = '';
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
    this.body = new FakeElement('body');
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

function setupPanel() {
  const document = new FakeDocument();
  document.add('overlay-list', 'ul');
  document.add('overlay-empty', 'p');
  const calls = [];
  const intervals = [];
  const events = [];
  const parent = { postMessage() {} };
  const window = {
    document,
    parent,
    listeners: {},
    addEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn); },
    dispatch(name, event) { (this.listeners[name] || []).forEach((fn) => fn(event)); },
    setInterval(fn) { const handle = { fn }; intervals.push(handle); return handle; },
    marust: {
      call(method) {
        calls.push(method);
        return Promise.resolve({ ok: true, plugins: [] });
      },
      onEvent(fn) { events.push(fn); }
    }
  };
  const context = {
    window,
    document,
    parent,
    setInterval: window.setInterval,
    Promise,
    console
  };
  vm.runInNewContext(SOURCE, context, { filename: 'overlay-basic/ui/panel.js' });
  assert.strictEqual(intervals.length, 1, 'オーバーレイのポーリングタイマーは1本だけ');
  assert.strictEqual(events.length, 1, '通常イベント購読は1本だけ');
  assert.strictEqual((window.listeners.message || []).length, 1, '活動通知購読は1本だけ');
  return { document, window, parent, calls, interval: intervals[0], event: events[0] };
}

(() => {
  const world = setupPanel();
  const initial = world.calls.length;
  assert.strictEqual(initial, 1, '初期表示を1回読む');

  world.document.hidden = true;
  world.document.dispatch('visibilitychange', {});
  world.interval.fn();
  world.event('modes.changed');
  assert.strictEqual(world.calls.length, initial, 'hidden 中はイベントとポーリングを無視する');

  world.window.dispatch('message', { source: {}, data: { type: 'marust:panel-activity', active: false } });
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:panel-activity', active: false } });
  world.interval.fn();
  world.event('modes.changed');
  assert.strictEqual(world.calls.length, initial, '非活動中は表示更新しない');

  world.document.hidden = false;
  world.document.dispatch('visibilitychange', {});
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:panel-activity', active: true } });
  const afterActive = world.calls.length;
  assert.strictEqual(afterActive, initial + 1, '非活動から戻ると一度だけ追いつく');
  world.window.dispatch('message', { source: world.parent, data: { type: 'marust:panel-activity', active: true } });
  assert.strictEqual(world.calls.length, afterActive, '同じ活動通知では二重に追いつかない');

  world.event('modes.changed');
  assert.strictEqual(world.calls.length, afterActive + 1, '活動中の通常イベントは一度更新する');
  world.document.hidden = true;
  world.document.dispatch('visibilitychange', {});
  world.interval.fn();
  assert.strictEqual(world.calls.length, afterActive + 1, 'hidden 中の通常ポーリングを止める');
  world.document.hidden = false;
  world.document.dispatch('visibilitychange', {});
  assert.strictEqual(world.calls.length, afterActive + 2, '表示復帰時に一度追いつく');

  console.log('overlay-basic panel activity tests passed');
})();
