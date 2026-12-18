'use strict';

const C = require('./_community');
require('./_ui-inline');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { handlePanelCall, panelEventMessage } = require('../host/layer1/panel-messages');
const { createPluginHost, browserPanelMessages } = require('../ui/plugin-host');
const { normalizePanels } = require('../host/layer1/plugin-surface');
const { withoutSecrets } = require('../host/layer1/api/rules');

let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function createDocument() {
  function createElement(tag) {
    const node = {
      tagName: tag,
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      children: [],
      parentNode: null,
      attrs: {},
      listeners: {},
      setAttribute(name, value) {
        this.attrs[name] = String(value);
        if (name === 'value') this.value = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
      },
      addEventListener(type, fn) {
        this.listeners[type] = this.listeners[type] || [];
        this.listeners[type].push(fn);
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        this.children.push(child);
        child.parentNode = this;
        return child;
      },
      removeChild(child) {
        const index = this.children.indexOf(child);
        if (index < 0) return child;
        this.children.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      click() {
        const list = this.listeners.click || [];
        for (let i = 0; i < list.length; i += 1) list[i]({ target: this });
      }
    };
    Object.defineProperty(node, 'firstChild', {
      get: function () { return this.children[0] || null; }
    });
    if (tag === 'iframe') {
      const posted = [];
      node.contentWindow = {
        posted: posted,
        postMessage: function (data, target) { posted.push({ data: data, target: target }); }
      };
    }
    return node;
  }
  const body = createElement('body');
  const document = { body: body, createElement: createElement, execCommand: function () { return true; } };
  const messageListeners = [];
  const clipboard = [];
  const window = {
    document: document,
    navigator: {
      clipboard: {
        writeText: function (text) {
          clipboard.push(text);
          return Promise.resolve();
        }
      }
    },
    addEventListener: function (type, fn) {
      if (type === 'message') messageListeners.push(fn);
    },
    removeEventListener: function (type, fn) {
      const index = messageListeners.indexOf(fn);
      if (index >= 0) messageListeners.splice(index, 1);
    },
    emitMessage: function (event) {
      messageListeners.slice().forEach(function (fn) { fn(event); });
    },
    clipboard: clipboard
  };
  return { document: document, window: window };
}

function createDock(document) {
  let createComponent = function (options) {
    const element = document.createElement('div');
    element.className = 'core';
    element.textContent = options && (options.name || options.id) || '';
    return { element: element, init: function () {}, dispose: function () {} };
  };
  const panels = new Map();
  let onRemove = null;
  let failPosition = false;
  return {
    options: {
      get createComponent() { return createComponent; }
    },
    updateOptions: function (next) {
      if (next && typeof next.createComponent === 'function') createComponent = next.createComponent;
    },
    addPanel: function (opt) {
      if (panels.has(opt.id)) throw new Error('exists ' + opt.id);
      if (failPosition && opt.position) throw new Error('position failed');
      if (opt.position && opt.position.referencePanel && !panels.has(opt.position.referencePanel)) {
        throw new Error('missing reference ' + opt.position.referencePanel);
      }
      const view = createComponent({ id: opt.id, name: opt.component });
      if (view && typeof view.init === 'function') view.init({ params: opt.params || {}, title: opt.title || '' });
      const panel = {
        id: opt.id,
        component: opt.component,
        title: opt.title,
        params: opt.params || null,
        position: opt.position || null,
        view: view
      };
      panels.set(opt.id, panel);
      return panel;
    },
    getPanel: function (id) { return panels.get(id); },
    removePanel: function (panel) {
      const id = typeof panel === 'string' ? panel : panel && panel.id;
      const found = panels.get(id);
      if (!found) return;
      if (found.view && typeof found.view.dispose === 'function') found.view.dispose();
      panels.delete(id);
      if (typeof onRemove === 'function') onRemove({ id: id });
    },
    onDidRemovePanel: function (fn) { onRemove = fn; },
    setFailPosition: function (value) { failPosition = !!value; }
  };
}

const DESCRIBE_METHODS = [
  { method: 'timer.get', permission: 'read' },
  { method: 'engine.status', permission: 'read' },
  { method: 'layout.get', permission: 'read' },
  { method: 'engine.start', permission: 'write' },
  { method: 'hub.fanout', permission: 'write' },
  { method: 'engine.emergencyStop', permission: 'emergency' },
  { method: 'engine.reboot', permission: 'emergency' }
];

function createApi(plugins, reply) {
  const calls = [];
  const subs = [];
  const api = {
    calls: calls,
    call: function (method, params) {
      calls.push({ method: method, params: params });
      if (method === 'hub.getState') return Promise.resolve({ plugins: plugins });
      if (method === 'api.describe') return Promise.resolve({ ok: true, methods: DESCRIBE_METHODS });
      if (typeof reply === 'function') return Promise.resolve(reply(method, params));
      return Promise.resolve({ ok: true, method: method });
    },
    subscribe: function (fn) {
      subs.push(fn);
      return function () {
        const index = subs.indexOf(fn);
        if (index >= 0) subs.splice(index, 1);
      };
    },
    emit: function (name, payload, meta) {
      const msg = { name: name, payload: payload, meta: meta };
      subs.slice().forEach(function (fn) { fn(msg); });
    }
  };
  return api;
}

function walk(el, pred, out) {
  const found = out || [];
  if (!el) return found;
  if (pred(el)) found.push(el);
  const children = el.children || [];
  for (let i = 0; i < children.length; i += 1) walk(children[i], pred, found);
  return found;
}

function frames(root) {
  return walk(root, function (el) { return el.tagName === 'iframe'; });
}

function dump(el) {
  if (!el) return '';
  let text = (el.textContent || '') + ' ' + (el.value || '') + ' ';
  if (typeof el.getAttribute === 'function') text += (el.getAttribute('src') || '') + ' ';
  const children = el.children || [];
  for (let i = 0; i < children.length; i += 1) text += dump(children[i]);
  return text;
}

function userCalls(api) {
  return api.calls.filter(function (row) {
    return row.method !== 'hub.getState' && row.method !== 'api.describe';
  });
}

function plugins() {
  return [
    {
      id: 'sample-v2',
      name: '見本 v2',
      status: 'running',
      subscribes: ['session.*'],
      actions: { remember: 'write' },
      panels: [
        { name: 'main', title: '見本', file: 'ui/panel.html' },
        { name: 'side', title: '横', file: 'ui/side.html' },
        { name: 'bad', title: '悪', file: 'ui/../../secret.html' },
        { name: 'txt', title: '文', file: 'ui/note.txt' }
      ],
      overlays: [{ name: 'clock', file: 'overlay/clock.html', fields: ['title', 'note'] }]
    },
    {
      id: 'other',
      name: '別',
      status: 'running',
      subscribes: ['chat.message'],
      actions: { remember: 'write' },
      panels: [{ name: 'main', title: '別', file: 'ui/panel.html' }],
      overlays: [{ name: 'badge', file: 'overlay/badge.html', fields: ['title'] }]
    },
    {
      id: 'nested',
      status: 'running',
      manifest: {
        name: '入れ子',
        subscribes: ['viewer.count'],
        actions: { ping: 'read' },
        panels: [{ name: 'main', title: '入れ子', file: 'ui/panel.html' }],
        overlays: [{ name: 'lamp', file: 'overlay/lamp.html', fields: ['title'] }]
      }
    },
    {
      id: 'hidden',
      status: 'skip',
      secret: 'sekret-plugin',
      panels: [{ name: 'main', title: '隠し', file: 'ui/panel.html' }],
      overlays: [{ name: 'nope', file: 'overlay/nope.html', fields: ['title'] }]
    }
  ];
}

async function boot(reply) {
  const dom = createDocument();
  const dock = createDock(dom.document);
  const api = createApi(plugins(), reply);
  const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window });
  await host.ready;
  dock.addPanel({ id: 'plugins', component: 'plugins', title: 'プラグイン一覧' });
  await host.openAll();
  return { dom: dom, dock: dock, api: api, host: host };
}

function panelFrame(dock, id) {
  const panel = dock.getPanel(id);
  assert.ok(panel, id);
  const found = frames(panel.view.element);
  assert.strictEqual(found.length, 1);
  return found[0];
}

async function main() {
  await test('gateway が menu.key を落としても menuKey から画面の分類名を戻す', async () => {
    const dom = createDocument();
    const dock = createDock(dom.document);
    const panels = normalizePanels([{
      name: 'signal',
      title: '回線の見張り',
      file: 'ui/panel.html',
      menu: { key: 'signal', title: '回線の見張り', in: 'tools', min: 'advanced', orDev: false }
    }], function () {});
    const throughGateway = withoutSecrets([{ id: 'signal-monitor', status: 'running', panels: panels }]);
    assert.strictEqual(throughGateway[0].panels[0].menu.key, undefined);
    assert.strictEqual(throughGateway[0].panels[0].menu.menuKey, 'signal');
    const host = createPluginHost({ api: createApi(throughGateway), dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    assert.strictEqual(host.listPanels()[0].menu.key, 'signal');
    host.dispose();
  });

  await test('ignores postMessage from anywhere but the panel iframe', async () => {
    const bag = await boot();
    try {
      const frame = panelFrame(bag.dock, 'plugin:sample-v2:main');
      const stranger = bag.dom.document.createElement('iframe');
      const preview = bag.dom.document.createElement('iframe'); // オーバーレイの小さなプレビューのような、パネルではない iframe
      const call = { type: 'marust:call', id: '1', method: 'timer.get', params: {} };
      bag.dom.window.emitMessage({ source: stranger.contentWindow, origin: 'null', data: call });
      bag.dom.window.emitMessage({ source: preview.contentWindow, origin: 'null', data: call });
      bag.dom.window.emitMessage({ source: { postMessage: function () {} }, origin: 'https://evil.example', data: call });
      bag.dom.window.emitMessage({ source: frame.contentWindow, origin: 'null', data: { type: 'marust:event', name: 'session.started' } });
      await flush();
      assert.strictEqual(userCalls(bag.api).length, 0);
      assert.strictEqual(frame.contentWindow.posted.length, 0);
    } finally {
      bag.host.dispose();
    }
  });

  await test('popout iframe receives API replies and events from its own parent window', async () => {
    const bag = await boot();
    const popout = createDocument();
    const sent = [];
    popout.window.marustPostToPanel = function (target, message) {
      sent.push(message);
      target.postMessage(message, '*');
    };
    try {
      const frame = panelFrame(bag.dock, 'plugin:other:main');
      frame.ownerDocument = { defaultView: popout.window };
      assert.strictEqual(bag.host.attachWindow(popout.window), true);
      popout.window.emitMessage({ source: frame.contentWindow, data: { type: 'marust:call', id: 'pop-read', method: 'timer.get', params: {} } });
      await flush();
      assert.ok(sent.some((message) => message.type === 'marust:result' && message.id === 'pop-read'));
      bag.api.emit('chat.message', { text: 'hello' }, {});
      assert.ok(sent.some((message) => message.type === 'marust:event' && message.name === 'chat.message'));
      assert.strictEqual(bag.host.detachWindow(popout.window), true);
      frame.ownerDocument = { defaultView: bag.dom.window };
      frame.contentWindow.posted.length = 0;
      bag.dom.window.emitMessage({ source: frame.contentWindow, data: { type: 'marust:call', id: 'back', method: 'timer.get', params: {} } });
      await flush();
      assert.ok(frame.contentWindow.posted.some((row) => row.data.type === 'marust:event' && row.data.name === 'perm'), '本体への復帰後に権限を再送する');
      const before = userCalls(bag.api).length;
      popout.window.emitMessage({ source: frame.contentWindow, data: { type: 'marust:call', id: 'after-close', method: 'timer.get', params: {} } });
      await flush();
      assert.strictEqual(userCalls(bag.api).length, before);
    } finally { bag.host.dispose(); }
  });

  await test('rejects other plugins and write methods without calling the api', async () => {
    const bag = await boot();
    try {
      const frame = panelFrame(bag.dock, 'plugin:sample-v2:main');
      const cases = [
        { id: '3', method: 'plugin.other.remember', params: { key: 'super-secret-key' } },
        { id: '4', method: 'engine.start', params: { id: 'tgt', key: 'super-secret-key' } },
        { id: '5', method: 'hub.fanout', params: { title: '題' } },
        { id: '6', method: 'engine.emergencyStop', params: {} },
        { id: '7', method: 'engine.reboot', params: {} }
      ];
      for (let i = 0; i < cases.length; i += 1) {
        const row = cases[i];
        bag.dom.window.emitMessage({
          source: frame.contentWindow,
          origin: 'null',
          data: { type: 'marust:call', id: row.id, method: row.method, params: row.params, token: 'sibling-secret' }
        });
      }
      await flush();
      assert.strictEqual(userCalls(bag.api).length, 0);
      assert.strictEqual(frame.contentWindow.posted.length, cases.length);
      for (let i = 0; i < cases.length; i += 1) {
        const posted = frame.contentWindow.posted[i];
        assert.strictEqual(posted.target, '*');
        assert.deepStrictEqual(posted.data, {
          type: 'marust:result',
          id: cases[i].id,
          result: { ok: false, error: 'forbidden' }
        });
        assert.strictEqual(JSON.stringify(posted.data).includes('super-secret-key'), false);
        assert.strictEqual(JSON.stringify(posted.data).includes('sibling-secret'), false);
      }
    } finally {
      bag.host.dispose();
    }
  });

  await test('forwards read methods and the plugin own actions', async () => {
    const bag = await boot(function (method, params) {
      return { ok: true, method: method, got: params };
    });
    try {
      const frame = panelFrame(bag.dock, 'plugin:sample-v2:main');
      const other = panelFrame(bag.dock, 'plugin:other:main');
      bag.dom.window.emitMessage({
        source: frame.contentWindow,
        origin: 'null',
        data: { type: 'marust:call', id: '1', method: 'timer.get', params: {}, token: 'sibling-secret' }
      });
      bag.dom.window.emitMessage({
        source: frame.contentWindow,
        data: { type: 'marust:call', id: '8', method: 'engine.status', params: {} }
      });
      bag.dom.window.emitMessage({
        source: frame.contentWindow,
        data: { type: 'marust:call', id: 2, method: 'plugin.sample-v2.remember', params: { note: '見本' } }
      });
      bag.dom.window.emitMessage({
        source: other.contentWindow,
        data: { type: 'marust:call', id: '9', method: 'plugin.other.remember', params: { note: '別' } }
      });
      await flush();
      const calls = userCalls(bag.api);
      assert.deepStrictEqual(calls.map(function (row) { return row.method; }), [
        'timer.get',
        'engine.status',
        'plugin.sample-v2.remember',
        'plugin.other.remember'
      ]);
      assert.deepStrictEqual(calls[0].params, {});
      assert.deepStrictEqual(calls[2].params, { note: '見本' });
      assert.strictEqual(JSON.stringify(calls[0]).includes('sibling-secret'), false);
      assert.deepStrictEqual(frame.contentWindow.posted[0], {
        target: '*',
        data: { type: 'marust:result', id: '1', result: { ok: true, method: 'timer.get', got: {} } }
      });
      assert.strictEqual(frame.contentWindow.posted[2].data.id, 2);
      assert.strictEqual(frame.contentWindow.posted[2].data.result.method, 'plugin.sample-v2.remember');
      assert.strictEqual(other.contentWindow.posted[0].data.result.ok, true);
      assert.strictEqual(JSON.stringify(frame.contentWindow.posted).includes('sibling-secret'), false);
    } finally {
      bag.host.dispose();
    }
  });

  await test('drops events outside subscribes and forwards payload only', async () => {
    const bag = await boot();
    try {
      const main = panelFrame(bag.dock, 'plugin:sample-v2:main');
      const side = panelFrame(bag.dock, 'plugin:sample-v2:side');
      const other = panelFrame(bag.dock, 'plugin:other:main');
      const nested = panelFrame(bag.dock, 'plugin:nested:main');
      bag.api.emit('session.started', { title: '配信' }, { token: 'sekret-meta' });
      bag.api.emit('session.paused', { title: '休' }, {});
      bag.api.emit('stream.started', { title: '流' }, { token: 'sekret-meta' });
      bag.api.emit('chat.message', { text: 'こんにちは' }, { token: 'sekret-meta' });
      bag.api.emit('viewer.count', { count: 3 }, { token: 'sekret-meta' });
      await flush();
      assert.deepStrictEqual(main.contentWindow.posted.map(function (row) { return row.data; }), [
        { type: 'marust:event', name: 'session.started', payload: { title: '配信' } },
        { type: 'marust:event', name: 'session.paused', payload: { title: '休' } }
      ]);
      assert.deepStrictEqual(side.contentWindow.posted.map(function (row) { return row.data.name; }), ['session.started', 'session.paused']);
      assert.deepStrictEqual(other.contentWindow.posted.map(function (row) { return row.data; }), [
        { type: 'marust:event', name: 'chat.message', payload: { text: 'こんにちは' } }
      ]);
      assert.deepStrictEqual(nested.contentWindow.posted.map(function (row) { return row.data; }), [
        { type: 'marust:event', name: 'viewer.count', payload: { count: 3 } }
      ]);
      const all = JSON.stringify(main.contentWindow.posted) + JSON.stringify(other.contentWindow.posted) + JSON.stringify(nested.contentWindow.posted);
      assert.strictEqual(all.includes('sekret-meta'), false);
      main.contentWindow.posted.forEach(function (row) { assert.strictEqual(row.target, '*'); });
      const before = side.contentWindow.posted.length;
      bag.host.close('plugin:sample-v2:side');
      bag.api.emit('session.started', { title: '再' }, {});
      await flush();
      assert.strictEqual(side.contentWindow.posted.length, before);
      assert.strictEqual(main.contentWindow.posted[main.contentWindow.posted.length - 1].data.payload.title, '再');
      bag.dom.window.emitMessage({
        source: side.contentWindow,
        data: { type: 'marust:call', id: '1', method: 'timer.get', params: {} }
      });
      await flush();
      assert.strictEqual(userCalls(bag.api).length, 0);
    } finally {
      bag.host.dispose();
    }
  });

  await test('V0.5: plugin.reloaded / ui.reloadRequested はそのプラグインの iframe だけ src を付け直す', async () => {
    const bag = await boot();
    try {
      const main = panelFrame(bag.dock, 'plugin:sample-v2:main');
      const side = panelFrame(bag.dock, 'plugin:sample-v2:side');
      const other = panelFrame(bag.dock, 'plugin:other:main');
      const base = main.getAttribute('src');
      const otherBase = other.getAttribute('src');
      assert.ok(base && base.indexOf('r=') === -1);
      bag.api.emit('plugin.reloaded', { id: 'sample-v2', result: 'ok' }, {});
      await flush();
      assert.ok(/[?&]r=\d+$/.test(main.getAttribute('src')), main.getAttribute('src'));
      assert.ok(main.getAttribute('src').indexOf(base) === 0);
      assert.ok(/[?&]r=\d+$/.test(side.getAttribute('src')));
      assert.strictEqual(other.getAttribute('src'), otherBase);
      // 2 回目は ?r= が積み上がらない
      bag.api.emit('plugin.reloaded', { id: 'sample-v2', result: 'ok' }, {});
      await flush();
      assert.strictEqual((main.getAttribute('src').match(/r=/g) || []).length, 1);
      // ui.reloadRequested plugin:<id>
      bag.api.emit('ui.reloadRequested', { target: 'plugin:other' }, {});
      await flush();
      assert.ok(/[?&]r=\d+$/.test(other.getAttribute('src')));
      // 変な id・theme・all は iframe に触らない（theme / all は hub.js の仕事）
      const mainNow = main.getAttribute('src');
      bag.api.emit('plugin.reloaded', { id: '../x' }, {});
      bag.api.emit('ui.reloadRequested', { target: 'theme' }, {});
      bag.api.emit('ui.reloadRequested', { target: 'plugin:../x' }, {});
      await flush();
      assert.strictEqual(main.getAttribute('src'), mainNow);
      // '*' は全部
      bag.api.emit('plugin.reloaded', { id: '*' }, {});
      await flush();
      assert.strictEqual(bag.host.reloadPlugin('nobody'), 0);
      // 読み直しの通知は iframe の中へは流さない
      main.contentWindow.posted.forEach(function (row) { assert.ok(row.data.name !== 'plugin.reloaded' && row.data.name !== 'ui.reloadRequested'); });
    } finally {
      bag.host.dispose();
    }
  });

  await test('uses plugin:<id>:<name> panel ids and a sandbox without allow-same-origin', async () => {
    const bag = await boot();
    try {
      assert.strictEqual(bag.host.panelId('sample-v2', 'main'), 'plugin:sample-v2:main');
      assert.strictEqual(bag.host.panelId('Bad', 'main'), '');
      assert.strictEqual(bag.host.parsePanelId('plugin:sample-v2:main').name, 'main');
      assert.strictEqual(bag.host.parsePanelId('plugin:sample-v2'), null);
      const ids = bag.host.listPanels().map(function (row) { return row.id; });
      assert.deepStrictEqual(ids, [
        'plugin:sample-v2:main',
        'plugin:sample-v2:side',
        'plugin:other:main',
        'plugin:nested:main'
      ]);
      assert.strictEqual(ids.includes('plugin:hidden:main'), false);
      const main = bag.dock.getPanel('plugin:sample-v2:main');
      assert.strictEqual(main.component, 'plugin:sample-v2:main');
      assert.strictEqual(main.title, '見本');
      assert.deepStrictEqual(main.params, { pluginId: 'sample-v2', name: 'main', file: 'ui/panel.html' });
      assert.strictEqual(main.position.referencePanel, 'plugins');
      assert.strictEqual(main.position.direction, 'within');
      const frame = panelFrame(bag.dock, 'plugin:sample-v2:main');
      assert.strictEqual(frame.getAttribute('sandbox'), 'allow-scripts');
      assert.strictEqual(frame.getAttribute('sandbox').includes('allow-same-origin'), false);
      assert.strictEqual(frame.getAttribute('src'), '/plugins/sample-v2/ui/panel.html');
      assert.strictEqual(panelFrame(bag.dock, 'plugin:sample-v2:side').getAttribute('src'), '/plugins/sample-v2/ui/side.html');
      assert.strictEqual(bag.host.listPanels().every(function (row) { return row.open === true; }), true);
      const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'plugin-host.js'), 'utf8');
      const overlaySrc = fs.readFileSync(path.join(C.dir('overlay-basic'), 'ui', 'panel.js'), 'utf8');
      assert.strictEqual(hostSrc.includes("require('electron')"), false);
      assert.strictEqual(overlaySrc.includes("require('electron')"), false);
      const css = fs.readFileSync(path.join(__dirname, '..', 'ui', 'plugin-host.css'), 'utf8');
      assert.ok(css.includes('.plugin-host-frame'));
      assert.ok(css.includes('#12141a') || css.includes('var(--bg'));
    } finally {
      bag.host.dispose();
    }
  });

  await test('restores a plugin panel from the dock component id', async () => {
    let release = null;
    const pending = new Promise(function (resolve) { release = resolve; });
    const dom = createDocument();
    const dock = createDock(dom.document);
    const calls = [];
    const subs = [];
    const api = {
      calls: calls,
      call: function (method, params) {
        calls.push({ method: method, params: params });
        if (method === 'hub.getState') return pending;
        return Promise.resolve({ ok: true, method: method });
      },
      subscribe: function (fn) {
        subs.push(fn);
        return function () {};
      },
      emit: function (name, payload) {
        subs.forEach(function (fn) { fn({ name: name, payload: payload, meta: { token: 'sekret-meta' } }); });
      }
    };
    const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window });
    const view = dock.options.createComponent({ id: 'plugin:sample-v2:main', name: 'plugin:sample-v2:main' });
    view.init({ params: { pluginId: 'sample-v2', name: 'main', file: 'ui/panel.html' }, title: '見本' });
    const frame = frames(view.element)[0];
    assert.strictEqual(frame.getAttribute('src'), '/plugins/sample-v2/ui/panel.html');
    assert.strictEqual(frame.getAttribute('sandbox'), 'allow-scripts');
    api.emit('session.started', { title: '早' });
    await flush();
    assert.strictEqual(frame.contentWindow.posted.length, 0);
    release({
      plugins: [{
        id: 'sample-v2',
        subscribes: ['session.*'],
        panels: [{ name: 'main', title: '見本', file: 'ui/panel.html' }]
      }]
    });
    await host.ready;
    api.emit('session.started', { title: '後' });
    await flush();
    const evs = frame.contentWindow.posted.filter(function (row) { return row.data.name !== 'perm'; });
    assert.deepStrictEqual(evs[0].data, {
      type: 'marust:event',
      name: 'session.started',
      payload: { title: '後' }
    });
    assert.strictEqual(JSON.stringify(frame.contentWindow.posted).includes('sekret-meta'), false);
    host.dispose();
  });

  await test('opens a plugin panel when the reference position is rejected', async () => {
    const dom = createDocument();
    const dock = createDock(dom.document);
    dock.setFailPosition(true);
    const api = createApi(plugins());
    const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    dock.addPanel({ id: 'plugins', component: 'plugins', title: 'プラグイン一覧' });
    await host.openAll();
    const panel = dock.getPanel('plugin:sample-v2:main');
    assert.ok(panel);
    assert.strictEqual(panel.position, null);
    host.dispose();
  });

  await test('browser message fallback matches host/core/panel-messages', async () => {
    const browser = browserPanelMessages();
    function permissionFor(method) {
      if (method === 'timer.get' || method === 'engine.status' || method === 'layout.get') return 'read';
      if (method === 'engine.start' || method === 'hub.fanout' || method === 'plugin.reader.remember' || method === 'plugin.other.remember') return 'write';
      if (method === 'engine.emergencyStop') return 'emergency';
      return '';
    }
    const messages = [
      { type: 'marust:call', id: '1', method: 'timer.get', params: {} },
      { type: 'marust:call', id: 2, method: 'plugin.reader.remember' },
      { type: 'marust:call', id: '3', method: 'plugin.other.remember', params: { key: 'nope' } },
      { type: 'marust:call', id: '4', method: 'engine.start', params: { id: 't' } },
      { type: 'marust:call', id: '5', method: 'engine.emergencyStop' },
      { type: 'marust:call', id: '6', method: 'hub.fanout', params: {} },
      { type: 'nope' },
      { type: 'marust:call', id: '', method: 'timer.get' },
      { type: 'marust:call', id: '7', method: 'timer.get', params: [] },
      null
    ];
    for (let i = 0; i < messages.length; i += 1) {
      assert.deepStrictEqual(
        browser.handlePanelCall('reader', messages[i], permissionFor),
        handlePanelCall('reader', messages[i], permissionFor)
      );
    }
    assert.deepStrictEqual(
      browser.panelEventMessage(['session.*'], 'session.started', { title: 'a' }),
      panelEventMessage(['session.*'], 'session.started', { title: 'a' })
    );
    assert.strictEqual(
      browser.panelEventMessage(['session.*'], 'stream.started', { title: 'b' }),
      panelEventMessage(['session.*'], 'stream.started', { title: 'b' })
    );
    assert.deepStrictEqual(
      browser.panelEventMessage(['*'], 'chat.message', { n: 1 }),
      panelEventMessage(['*'], 'chat.message', { n: 1 })
    );
    assert.strictEqual(browser.panelEventMessage([], 'session.started', {}), null);
    assert.strictEqual(panelEventMessage([], 'session.started', {}), null);
  });

  // ---- V7 C1: marust:ui / marust:relay / perm ----
  function v7Plugins() {
    return [
      { id: 'bulk-title', source: 'set', status: 'running', subscribes: [], actions: { save: 'write' },
        manifest: { ui: { relay: ['hub.fanout', 'bad method', 'x'] } },
        panels: [{ name: 'main', title: '題名', file: 'ui/panel.html' }] },
      { id: 'mine', source: 'set', status: 'running', subscribes: [], manifest: { ui: { relay: ['hub.fanout'] } },
        panels: [{ name: 'main', title: '作者', file: 'ui/panel.html' }] },
      { id: 'outsider', source: 'user', status: 'running', subscribes: [], manifest: { ui: { relay: ['hub.fanout'] } },
        panels: [{ name: 'main', title: '外', file: 'ui/panel.html' }] },
      { id: 'plain', source: 'set', status: 'running', subscribes: [],
        panels: [{ name: 'main', title: '宣言なし', file: 'ui/panel.html' }] }
    ];
  }

  async function bootV7(extra, perms) {
    const dom = createDocument();
    const dock = createDock(dom.document);
    const base = createApi(v7Plugins(), function (method, params) { return { ok: true, method: method, got: params }; });
    const api = Object.assign({}, base, {
      call: function (method, params) {
        if (method === 'hub.getState') {
          base.calls.push({ method: method, params: params });
          return Promise.resolve({ plugins: v7Plugins(), permissions: perms || ['read', 'write'] });
        }
        return base.call(method, params);
      }
    });
    const host = createPluginHost(Object.assign({ api: api, dockview: dock, document: dom.document, window: dom.window }, extra || {}));
    await host.ready;
    dock.addPanel({ id: 'plugins', component: 'plugins', title: 'x' });
    await host.openAll();
    return { dom: dom, dock: dock, api: base, host: host };
  }

  function send(bag, id, data) {
    const frame = panelFrame(bag.dock, id);
    bag.dom.window.emitMessage({ source: frame.contentWindow, origin: 'null', data: data });
    return frame;
  }

  await test('V7 C1: parseUiMessage / relayMethods / handleRelayCall の形', async () => {
    const m = require('../host/layer1/panel-messages');
    assert.deepStrictEqual(m.parseUiMessage({ type: 'marust:ui', id: 'a', action: 'toast', text: ' 保存 ' }), { ok: true, ui: { id: 'a', action: 'toast', text: '保存' } });
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: 'a', action: 'toast', text: '' }).ok, false);
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: 'a', action: 'eval', text: 'x' }).error, 'bad-action');
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: '', action: 'toast', text: 'x' }).error, 'bad-id');
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: 1, action: 'toast', text: 'x'.repeat(500) }).ui.text.length, 200);
    const c = m.parseUiMessage({ type: 'marust:ui', id: 1, action: 'confirm', text: '送る？', yes: '送る', no: 'やめる', html: '<b>' });
    assert.deepStrictEqual(c.ui, { id: 1, action: 'confirm', text: '送る？', yes: '送る', no: 'やめる' });
    assert.strictEqual('once' in m.parseUiMessage({ type: 'marust:ui', id: 1, action: 'confirm', text: 'q', once: 'fanout' }).ui, false, 'once は受けない（確認の「1 回だけ」は親が持つ）');
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: 1, action: 'size', height: 99999 }).ui.height, 4000);
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: 1, action: 'size', height: 1 }).ui.height, 40);
    assert.strictEqual(m.parseUiMessage({ type: 'marust:ui', id: 1, action: 'size', height: 'tall' }).error, 'bad-height');
    const manifest = { ui: { relay: ['hub.fanout', 'hub.fanout', 'bad method', 5, '../x'] } };
    assert.deepStrictEqual(m.relayMethods('set', manifest), ['hub.fanout']);
    assert.deepStrictEqual(m.relayMethods('user', manifest), []);
    assert.deepStrictEqual(m.relayMethods('legacy-name', manifest), []);
    assert.deepStrictEqual(m.relayMethods('', manifest), []);
    assert.deepStrictEqual(m.relayMethods('set', { ui: { relay: 'hub.fanout' } }), []);
    assert.deepStrictEqual(m.relayMethods('set', null), []);
    const ok = m.handleRelayCall({ type: 'marust:relay', id: 1, method: 'hub.fanout', params: { a: 1 } }, ['hub.fanout']);
    assert.strictEqual(ok.ok, true);
    const no = m.handleRelayCall({ type: 'marust:relay', id: 1, method: 'engine.start', params: {} }, ['hub.fanout']);
    assert.strictEqual(no.error, 'forbidden');
    assert.deepStrictEqual(no.reply, { type: 'marust:result', id: 1, result: { ok: false, error: 'forbidden' } });
    assert.strictEqual(m.handleRelayCall({ type: 'marust:relay', id: 1, method: 'hub.fanout' }, []).error, 'forbidden');
    assert.deepStrictEqual(m.permMessage(['read', 'write']), { type: 'marust:event', name: 'perm', payload: { read: true, write: true } });
    assert.deepStrictEqual(m.permMessage(['read']).payload, { read: true, write: false });
    assert.deepStrictEqual(m.permMessage(null).payload, { read: false, write: false });
  });

  await test('V7 C1: toast・confirm・size は親が受ける。confirm は窓が無ければ いいえ', async () => {
    const toasts = [];
    const asked = [];
    const bag = await bootV7({
      toast: function (text, who) { toasts.push([text, who]); },
      confirm: function (text, opt) { asked.push([text, opt]); return Promise.resolve(text.indexOf('送る') === 0); }
    });
    try {
      const f = send(bag, 'plugin:plain:main', { type: 'marust:ui', id: 't1', action: 'toast', text: '保存しました' });
      send(bag, 'plugin:plain:main', { type: 'marust:ui', id: 'c1', action: 'confirm', text: '送る？', yes: '送る', no: 'やめる' });
      send(bag, 'plugin:plain:main', { type: 'marust:ui', id: 'c2', action: 'confirm', text: '消す？' });
      send(bag, 'plugin:plain:main', { type: 'marust:ui', id: 's1', action: 'size', height: 300 });
      send(bag, 'plugin:plain:main', { type: 'marust:ui', id: 'bad', action: 'toast', text: '' });
      await flush();
      assert.deepStrictEqual(toasts, [['保存しました', 'plain']]);
      assert.strictEqual(asked.length, 2);
      assert.deepStrictEqual(asked[0][1], { yes: '送る', no: 'やめる', pluginId: 'plain' });
      const by = {};
      f.contentWindow.posted.forEach(function (row) { if (row.data.type === 'marust:result') by[row.data.id] = row.data.result; });
      assert.deepStrictEqual(by.t1, { ok: true });
      assert.deepStrictEqual(by.c1, { ok: true, confirmed: true });
      assert.deepStrictEqual(by.c2, { ok: true, confirmed: false });
      assert.deepStrictEqual(by.s1, { ok: true, height: 300 });
      assert.strictEqual(by.bad, undefined);
      assert.strictEqual(userCalls(bag.api).length, 0);
    } finally { bag.host.dispose(); }
    const bare = await bootV7();
    try {
      const f = send(bare, 'plugin:plain:main', { type: 'marust:ui', id: 'c', action: 'confirm', text: '送る？' });
      await flush();
      const row = f.contentWindow.posted.filter(function (r) { return r.data.id === 'c'; })[0];
      assert.deepStrictEqual(row.data.result, { ok: true, confirmed: false });
    } finally { bare.host.dispose(); }
  });

  await test('V7 C1: relay は ui.relay に書いた method だけ・内蔵と作者用だけ・宣言なしは forbidden', async () => {
    const bag = await bootV7();
    try {
      const a = send(bag, 'plugin:bulk-title:main', { type: 'marust:relay', id: 'r1', method: 'hub.fanout', params: { title: '題' } });
      send(bag, 'plugin:bulk-title:main', { type: 'marust:relay', id: 'r2', method: 'engine.start', params: { key: 'sekret-key' } });
      send(bag, 'plugin:mine:main', { type: 'marust:relay', id: 'r3', method: 'hub.fanout', params: { title: '作' } });
      const out = send(bag, 'plugin:outsider:main', { type: 'marust:relay', id: 'r4', method: 'hub.fanout', params: { title: '外' } });
      const plain = send(bag, 'plugin:plain:main', { type: 'marust:relay', id: 'r5', method: 'hub.fanout', params: { title: '無' } });
      // 直の marust:call では hub.fanout は今までどおり通らない
      send(bag, 'plugin:bulk-title:main', { type: 'marust:call', id: 'r6', method: 'hub.fanout', params: { title: '直' } });
      await flush();
      assert.deepStrictEqual(userCalls(bag.api).map(function (r) { return [r.method, r.params.title || '']; }), [['hub.fanout', '題'], ['hub.fanout', '作']]);
      function res(frame, id) { return frame.contentWindow.posted.filter(function (r) { return r.data.id === id; })[0].data.result; }
      assert.strictEqual(res(a, 'r1').ok, true);
      assert.deepStrictEqual(res(a, 'r2'), { ok: false, error: 'forbidden' });
      assert.deepStrictEqual(res(a, 'r6'), { ok: false, error: 'forbidden' });
      assert.deepStrictEqual(res(out, 'r4'), { ok: false, error: 'forbidden' });
      assert.deepStrictEqual(res(plain, 'r5'), { ok: false, error: 'forbidden' });
      assert.strictEqual(JSON.stringify(a.contentWindow.posted).includes('sekret-key'), false);
    } finally { bag.host.dispose(); }
  });

  await test('V7 C1: perm イベントは取得のあと・iframe の load のあとに read / write で渡る', async () => {
    const bag = await bootV7({}, ['read']);
    try {
      const f = panelFrame(bag.dock, 'plugin:plain:main');
      assert.strictEqual(f.contentWindow.posted.length, 0);
      (f.listeners.load || []).forEach(function (fn) { fn({}); });
      assert.deepStrictEqual(f.contentWindow.posted.map(function (r) { return r.data; }), [
        { type: 'marust:event', name: 'perm', payload: { read: true, write: false } },
        { type: 'marust:panel-activity', active: true, panelId: 'plugin:plain:main' }
      ]);
      // 取り直し（プラグインの読み直しなど）でも、開いているパネルへ最新の権限を渡す
      await bag.host.ready;
      bag.api.emit('plugin.reloaded', { id: 'nobody' }, {});
      await flush();
      assert.ok(f.contentWindow.posted.length >= 1);
    } finally { bag.host.dispose(); }
  });

  await test('V7 C1: ブラウザ側の控えが host/core/panel-messages と同じ答えを返す', async () => {
    const host = require('../host/layer1/panel-messages');
    const browser = browserPanelMessages();
    const uiCases = [
      { type: 'marust:ui', id: 'a', action: 'toast', text: ' hi ' },
      { type: 'marust:ui', id: 'a', action: 'toast', text: '' },
      { type: 'marust:ui', id: 'a', action: 'confirm', text: 'q', yes: 'y'.repeat(40), no: 'n' },
      { type: 'marust:ui', id: 1, action: 'size', height: 10 },
      { type: 'marust:ui', id: 1, action: 'size', height: 123.6 },
      { type: 'marust:ui', id: 1, action: 'size', height: NaN },
      { type: 'marust:ui', id: 1, action: 'nope' },
      { type: 'marust:ui', id: '', action: 'toast', text: 'x' },
      { type: 'x' }, null, []
    ];
    uiCases.forEach(function (m) { assert.deepStrictEqual(browser.parseUiMessage(m), host.parseUiMessage(m)); });
    const manifest = { ui: { relay: ['hub.fanout', 'a b', 'hub.fanout', 3] } };
    ['set', 'user', 'builtin', 'author', 'external', '', undefined].forEach(function (src) {
      assert.deepStrictEqual(browser.relayMethods(src, manifest), host.relayMethods(src, manifest));
    });
    const relays = [
      { type: 'marust:relay', id: 1, method: 'hub.fanout', params: {} },
      { type: 'marust:relay', id: 1, method: 'engine.start' },
      { type: 'marust:relay', id: 1, method: 'hub.fanout', params: [] },
      { type: 'marust:relay', id: '', method: 'hub.fanout' },
      { type: 'marust:call', id: 1, method: 'hub.fanout' }, null
    ];
    relays.forEach(function (m) { assert.deepStrictEqual(browser.handleRelayCall(m, ['hub.fanout']), host.handleRelayCall(m, ['hub.fanout'])); });
    assert.deepStrictEqual(browser.permMessage(['write']), host.permMessage(['write']));
    assert.deepStrictEqual(browser.permMessage(undefined), host.permMessage(undefined));
  });

  await test('V7 C2: popup・settings・slots・menu は dock の一覧に出ず、穴に置ける（後の持ち主が勝つ）', async () => {
    const plugins = [
      { id: 'first', source: 'set', status: 'running', subscribes: [], actions: { open: 'read' },
        panels: [{ name: 'main', title: '1', file: 'ui/panel.html' }],
        ui: {
          popup: [{ name: 'pop', title: '小窓', file: 'ui/pop.html' }],
          settings: { title: '設定', file: 'ui/settings.html' },
          slots: [{ slot: 'home.top', title: '上', file: 'ui/top.html' }],
          menu: [{ label: '開く', openPanel: 'main' }, { label: '操作', method: 'plugin.first.open' }, { label: '他人の', method: 'plugin.second.open' }, { label: '本体', method: 'hub.fanout' }]
        } },
      { id: 'second', source: 'set', status: 'running', subscribes: [],
        ui: { slots: [{ slot: 'home.top', title: '上2', file: 'ui/top2.html' }, { slot: 'nowhere', file: 'ui/x.html' }] } }
    ];
    const dom = createDocument();
    const dock = createDock(dom.document);
    const api = createApi(plugins, function (method, params) { return { ok: true, method: method, got: params }; });
    const toasts = [];
    const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window, toast: function (text, id) { toasts.push([text, id]); } });
    await host.ready;
    assert.deepStrictEqual(host.listPanels().map(function (p) { return p.id; }), ['plugin:first:main']);
    assert.deepStrictEqual(await host.openAll(), ['plugin:first:main']);
    assert.strictEqual(host.hasSlot('home.top'), true);
    assert.strictEqual(host.hasSlot('home.siteCard.footer'), false);
    assert.strictEqual(host.mountSlot('home.siteCard.footer', dom.document.createElement('div')), null);

    const box = dom.document.createElement('div');
    const mount = host.mountSlot('home.top', box);
    assert.ok(mount);
    assert.strictEqual(mount.pluginId, 'second');
    const slotFrame = frames(box.children[0])[0];
    assert.strictEqual(slotFrame.getAttribute('src'), '/plugins/second/ui/top2.html');
    assert.strictEqual(toasts.length, 1);
    // 同じ穴を 2 か所に置いても別々に動く
    const box2 = dom.document.createElement('div');
    const mount2 = host.mountSlot('home.top', box2);
    assert.ok(mount2);
    const frame2 = frames(box2.children[0])[0];
    assert.notStrictEqual(frame2, slotFrame);
    // 穴の iframe も marust:ui の size を受ける
    dom.window.emitMessage({ source: slotFrame.contentWindow, origin: 'null', data: { type: 'marust:ui', id: 's1', action: 'size', height: 90 } });
    await flush();
    const sizeReply = slotFrame.contentWindow.posted.filter(function (m) { return m.data && m.data.type === 'marust:result' && m.data.id === 's1'; })[0];
    assert.deepStrictEqual(sizeReply.data.result, { ok: true, height: 90 });
    mount.dispose();
    assert.strictEqual(box.children.length, 0);
    mount2.dispose();

    // メニューは自分のパネルを開く・自分の操作を呼ぶものだけ
    const menu = host.listMenu();
    assert.deepStrictEqual(menu.map(function (m) { return m.label; }), ['開く', '操作']);
    await host.runMenu(menu[0]);
    assert.ok(dock.getPanel('plugin:first:main'));
    const before = api.calls.length;
    await host.runMenu(menu[1]);
    assert.strictEqual(api.calls[before].method, 'plugin.first.open');
    await host.runMenu({ pluginId: 'first', method: 'hub.fanout' });
    assert.strictEqual(api.calls.length, before + 1);

    // 小窓・設定は名前を指定して開く
    await host.openPopup('first', 'pop');
    assert.ok(dock.getPanel('plugin:first:ui-popup-pop'));
    await host.openSettings('first');
    assert.ok(dock.getPanel('plugin:first:ui-settings'));
  });

  await test('V7: 機能（feature.activation が live）のプラグインは、切（legacy）のあいだ画面を一覧に出さず、開いていれば閉じる', async () => {
    let mode = 'live';
    const rows = function () {
      return [
        { id: 'feat', source: 'set', status: 'running', mode: mode, subscribes: [], feature: { activation: 'live' }, panels: [{ name: 'main', title: '機能', file: 'ui/panel.html' }],
          ui: { slots: [{ slot: 'home.top', file: 'ui/top.html' }], menu: [{ label: 'x', openPanel: 'main' }] } },
        { id: 'plain', source: 'set', status: 'running', mode: 'legacy', subscribes: [], panels: [{ name: 'main', title: '普通', file: 'ui/panel.html' }] }
      ];
    };
    const dom = createDocument();
    const dock = createDock(dom.document);
    const api = createApi(rows());
    const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    await host.openAll();
    assert.ok(dock.getPanel('plugin:feat:main') && dock.getPanel('plugin:plain:main'));
    mode = 'legacy';
    host.sync(rows());
    assert.strictEqual(dock.getPanel('plugin:feat:main'), undefined, '切にしたら閉じる');
    assert.deepStrictEqual(host.listPanels().map(function (r) { return r.id; }), ['plugin:plain:main'], '機能でないプラグインは legacy でも出る');
    assert.strictEqual(host.hasSlot('home.top'), false);
    assert.deepStrictEqual(host.listMenu(), []);
    mode = 'shadow';
    host.sync(rows());
    assert.deepStrictEqual(host.listPanels().map(function (r) { return r.id; }).sort(), ['plugin:feat:main', 'plugin:plain:main']);
    host.dispose();
  });

  await test('V7 評価: 中継は確認の門の欄を捨てる。hub.fanout は親が確認の窓を出し、「はい」のときだけ親が confirmed を付ける', async () => {
    const m = browserPanelMessages();
    const host = require('../host/layer1/panel-messages');
    const dirty = { type: 'marust:relay', id: 1, method: 'sites.setCommentSend', params: { site: 'twitch', on: true, confirmName: 'x', confirmed: true, allowedLiveIds: ['a'], skipConfirm: true } };
    [m, host].forEach(function (impl) {
      const ok = impl.handleRelayCall(dirty, ['sites.setCommentSend']);
      assert.deepStrictEqual(ok.call.params, { site: 'twitch', on: true });
    });
    const asked = [];
    let answer = true;
    const bag = await bootV7({ confirmFanout: function (ids) { asked.push(ids); return Promise.resolve(answer); } });
    try {
      const fanouts = function () { return bag.api.calls.filter(function (c) { return c.method === 'hub.fanout'; }); };
      bag.api.reply = null;
      // api は hub.fanout に needsConfirm を返し、confirmed 付きなら結果を返す
      const baseCall = bag.api.call;
      bag.api.call = function (method, params) {
        if (method !== 'hub.fanout') return baseCall(method, params);
        bag.api.calls.push({ method: method, params: params });
        if (params && params.confirmed === true) return Promise.resolve({ ok: true, results: [], summary: { live: 1 } });
        return Promise.resolve({ ok: true, needsConfirm: true, liveIds: ['site-a'] });
      };
      const frame = send(bag, 'plugin:bulk-title:main', { type: 'marust:relay', id: 'f1', method: 'hub.fanout', params: { title: '題', confirmed: true, allowedLiveIds: ['evil'] } });
      await flush();
      await flush();
      assert.deepStrictEqual(asked, [['site-a']], '親が確認の窓を出す');
      const sent = fanouts();
      assert.strictEqual(sent.length, 2);
      assert.deepStrictEqual(sent[0].params, { title: '題' }, 'iframe の確認の印は捨てる');
      assert.deepStrictEqual(sent[1].params, { title: '題', confirmed: true, allowedLiveIds: ['site-a'] }, '親が付ける');
      answer = false;
      const before = fanouts().length;
      const f2 = send(bag, 'plugin:bulk-title:main', { type: 'marust:relay', id: 'f2', method: 'hub.fanout', params: { title: '題' } });
      await flush();
      await flush();
      assert.strictEqual(fanouts().length, before + 1, 'やめたら呼び直さない');
      const reply = f2.contentWindow.posted.filter(function (r) { return r.data.id === 'f2'; })[0];
      assert.deepStrictEqual(reply.data.result, { ok: true, canceled: true });
      void frame;
    } finally {
      bag.host.dispose();
    }
  });

  await test('V7 評価: 切（legacy）のプラグインの穴・メニューは、外から入れたものも出さない', async () => {
    const rows = function (mode) {
      return [{ id: 'ext', source: 'user', status: 'running', mode: mode, subscribes: [], panels: [{ name: 'main', title: '外', file: 'ui/panel.html' }],
        ui: { slots: [{ slot: 'home.top', file: 'ui/top.html' }], menu: [{ label: 'x', openPanel: 'main' }] } }];
    };
    const dom = createDocument();
    const dock = createDock(dom.document);
    const api = createApi(rows('legacy'));
    const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    assert.strictEqual(host.hasSlot('home.top'), false);
    assert.deepStrictEqual(host.listMenu(), []);
    host.sync(rows('live'));
    assert.strictEqual(host.hasSlot('home.top'), true);
    assert.strictEqual(host.listMenu().length, 1);
    host.dispose();
  });

  await test('V7 評価: プラグインのモードが変わったら api.describe を取り直す（変わらなければ取り直さない）。穴の知らせは組ごとに 1 回', async () => {
    const mk = function (mode) {
      return [
        { id: 'one', source: 'set', status: 'running', mode: mode, subscribes: [], ui: { slots: [{ slot: 'home.top', file: 'ui/a.html' }] } },
        { id: 'two', source: 'set', status: 'running', mode: 'live', subscribes: [], ui: { slots: [{ slot: 'home.top', file: 'ui/b.html' }] } }
      ];
    };
    const dom = createDocument();
    const dock = createDock(dom.document);
    const api = createApi(mk('legacy'));
    const toasts = [];
    const host = createPluginHost({ api: api, dockview: dock, document: dom.document, window: dom.window, toast: function (t) { toasts.push(t); } });
    await host.ready;
    const describes = function () { return api.calls.filter(function (c) { return c.method === 'api.describe'; }).length; };
    host.sync(mk('legacy'));
    const first = describes();
    host.sync(mk('legacy'));
    assert.strictEqual(describes(), first, '変わらなければ取り直さない');
    host.sync(mk('live'));
    assert.strictEqual(describes(), first + 1, 'モードが変わったら取り直す');
    const box = dom.document.createElement('div');
    host.mountSlot('home.top', box);
    host.mountSlot('home.top', dom.document.createElement('div'));
    host.mountSlot('home.top', dom.document.createElement('div'));
    assert.strictEqual(toasts.length, 1, '知らせは 1 回だけ');
    host.dispose();
  });

  await test('V7 評価: 古い配置の id（metadata・chat・uplink・hotkeys・overlays）はプラグインのパネルへ、settings-export は migration へ読み替える', async () => {
    const dockSrc = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'ui-standard', 'shell', 'core', 'dock.js'), 'utf8');
    const table = dockSrc.slice(dockSrc.indexOf('var PANEL_ALIASES = {'), dockSrc.indexOf('};', dockSrc.indexOf('var PANEL_ALIASES = {')));
    assert.ok(table.includes("'settings-export': 'migration'"));
    // プラグインのパネルへ移した昔の id は、パネルが manifest の aliases で名乗る（mergePanelAliases が足す）
    const alias = (plugin, name) => JSON.parse(fs.readFileSync(path.join(require('fs').existsSync(path.join(__dirname, '..', 'plugins', plugin)) ? path.join(__dirname, '..', 'plugins', plugin) : C.dir(plugin), 'manifest.json'), 'utf8')).panels.find((p) => p.name === name).aliases;
    assert.deepStrictEqual([alias('bulk-title', 'main'), alias('comment-send', 'main'), alias('uplink-estimate', 'main'), alias('hotkeys', 'main'), alias('overlay-basic', 'main')], [['metadata'], ['chat'], ['uplink'], ['hotkeys'], ['overlays']]);
  });

  if (failed) {
    console.error('[marust] plugin host tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] plugin host tests passed');
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
