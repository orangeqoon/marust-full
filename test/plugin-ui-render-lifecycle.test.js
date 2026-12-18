'use strict';

const assert = require('assert');
const { createPluginHost } = require('../ui/plugin-host');

function createWindow(hidden) {
  const listeners = {};
  const document = {
    hidden: hidden === true,
    defaultView: null,
    createElement: createElement,
    addEventListener: function (type, fn) {
      (this._listeners[type] || (this._listeners[type] = [])).push(fn);
    },
    removeEventListener: function (type, fn) {
      const list = this._listeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    _listeners: {}
  };
  const window = {
    document: document,
    addEventListener: function (type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    removeEventListener: function (type, fn) {
      const list = listeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    emit: function (type, event) {
      (listeners[type] || []).slice().forEach(function (fn) { fn(event || {}); });
    },
    listenerCount: function (type) { return (listeners[type] || []).length; }
  };
  document.defaultView = window;

  function createElement(tag) {
    const node = {
      tagName: tag,
      className: '',
      style: {},
      attrs: {},
      children: [],
      parentNode: null,
      listeners: {},
      setAttribute: function (name, value) { this.attrs[name] = String(value); },
      getAttribute: function (name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      addEventListener: function (type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); },
      removeEventListener: function (type, fn) {
        const list = this.listeners[type] || [];
        const index = list.indexOf(fn);
        if (index >= 0) list.splice(index, 1);
      },
      appendChild: function (child) {
        if (child.parentNode && typeof child.parentNode.removeChild === 'function') child.parentNode.removeChild(child);
        this.children.push(child);
        child.parentNode = this;
        return child;
      },
      removeChild: function (child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        child.parentNode = null;
        return child;
      }
    };
    if (tag === 'iframe') {
      node.contentWindow = {
        posted: [],
        postMessage: function (data, target) { this.posted.push({ data: data, target: target }); }
      };
    }
    return node;
  }

  return { window: window, document: document };
}

function makeGroup(id, owner, visible) {
  const activeListeners = [];
  const visibilityListeners = [];
  const group = {
    id: id,
    panels: [],
    activePanel: null,
    api: {
      isVisible: visible !== false,
      getWindow: function () { return owner; },
      onDidActivePanelChange: function (fn) {
        activeListeners.push(fn);
        return function () {
          const index = activeListeners.indexOf(fn);
          if (index >= 0) activeListeners.splice(index, 1);
        };
      },
      onDidVisibilityChange: function (fn) {
        visibilityListeners.push(fn);
        return function () {
          const index = visibilityListeners.indexOf(fn);
          if (index >= 0) visibilityListeners.splice(index, 1);
        };
      }
    },
    activate: function (panel) {
      group.activePanel = panel;
      activeListeners.slice().forEach(function (fn) { fn({ panel: panel }); });
    },
    setVisible: function (next) {
      group.api.isVisible = next === true;
      visibilityListeners.slice().forEach(function (fn) { fn({ isVisible: group.api.isVisible }); });
    },
    listenerCounts: function () {
      return { active: activeListeners.length, visibility: visibilityListeners.length, location: 0 };
    }
  };
  return group;
}

function makeDock(dom, groupsById) {
  const panels = new Map();
  const activeListeners = [];
  const addGroupListeners = [];
  const removeGroupListeners = [];
  const removePanelListeners = [];
  let createComponent = null;
  const groups = Object.keys(groupsById).map(function (key) { return groupsById[key]; });
  return {
    options: {},
    get groups() { return groups; },
    updateOptions: function (next) {
      if (next && typeof next.createComponent === 'function') createComponent = next.createComponent;
    },
    addPanel: function (opt) {
      if (panels.has(opt.id)) throw new Error('exists');
      const group = groupsById[opt.id] || groups[0];
      const panel = {
        id: opt.id,
        group: group,
        api: {
          renderer: opt.renderer,
          setRendererCalls: [],
          setRenderer: function (renderer) {
            this.renderer = renderer;
            this.setRendererCalls.push(renderer);
          }
        }
      };
      const view = createComponent({ id: opt.id, name: opt.component });
      panel.view = view;
      if (view && typeof view.init === 'function') view.init({ params: opt.params || {}, title: opt.title || '' });
      panels.set(opt.id, panel);
      group.panels.push(panel);
      if (!group.activePanel) group.activePanel = panel;
      return panel;
    },
    getPanel: function (id) { return panels.get(id); },
    removePanel: function (panel) {
      const id = typeof panel === 'string' ? panel : panel && panel.id;
      const found = panels.get(id);
      if (!found) return;
      if (found.view && typeof found.view.dispose === 'function') found.view.dispose();
      panels.delete(id);
      const group = found.group;
      const index = group.panels.indexOf(found);
      if (index >= 0) group.panels.splice(index, 1);
      removePanelListeners.slice().forEach(function (fn) { fn({ id: id, panel: found }); });
    },
    onDidRemovePanel: function (fn) { removePanelListeners.push(fn); return function () { removePanelListeners.splice(removePanelListeners.indexOf(fn), 1); }; },
    onDidActivePanelChange: function (fn) { activeListeners.push(fn); return function () { activeListeners.splice(activeListeners.indexOf(fn), 1); }; },
    onDidAddGroup: function (fn) { addGroupListeners.push(fn); return function () { addGroupListeners.splice(addGroupListeners.indexOf(fn), 1); }; },
    onDidRemoveGroup: function (fn) { removeGroupListeners.push(fn); return function () { removeGroupListeners.splice(removeGroupListeners.indexOf(fn), 1); }; },
    emitActive: function (panel) { activeListeners.slice().forEach(function (fn) { fn({ panel: panel }); }); },
    emitRemoveGroup: function (group) {
      for (let i = groups.length - 1; i >= 0; i -= 1) if (groups[i] === group) groups.splice(i, 1);
      removeGroupListeners.slice().forEach(function (fn) { fn({ group: group }); });
    },
    listenerCounts: function () { return { active: activeListeners.length, addGroup: addGroupListeners.length, removeGroup: removeGroupListeners.length, removePanel: removePanelListeners.length }; },
    listenerCountsFor: function () { return { active: activeListeners.length, addGroup: addGroupListeners.length, removeGroup: removeGroupListeners.length, removePanel: removePanelListeners.length }; }
  };
}

function makeApi(plugins) {
  const subscriptions = [];
  return {
    call: function (method) {
      if (method === 'hub.getState') return Promise.resolve({ plugins: plugins, permissions: ['read'] });
      if (method === 'api.describe') return Promise.resolve({ ok: true, methods: [] });
      return Promise.resolve({ ok: true });
    },
    subscribe: function (fn) {
      subscriptions.push(fn);
      return function () {
        const index = subscriptions.indexOf(fn);
        if (index >= 0) subscriptions.splice(index, 1);
      };
    }
  };
}

function plugins(names) {
  return [{
    id: 'life',
    source: 'set',
    status: 'running',
    subscribes: [],
    panels: names.map(function (name) { return { name: name, title: name, file: 'ui/' + name + '.html' }; })
  }];
}

function frameFor(dock, id) {
  const panel = dock.getPanel(id);
  assert.ok(panel, id);
  return panel.view.element.children[0];
}

function activity(frame) {
  const rows = frame.contentWindow.posted.filter(function (row) {
    return row.data && row.data.type === 'marust:panel-activity';
  });
  return rows.length ? rows[rows.length - 1].data.active : undefined;
}

async function test(name, fn) {
  try {
    await fn();
    console.log('ok ' + name);
  } catch (err) {
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

(async function () {
  await test('new plugin panels request always rendering', async function () {
    const dom = createWindow(false);
    const group = makeGroup('one', dom.window, true);
    const dock = makeDock(dom, {
      'plugin:life:one': group
    });
    const host = createPluginHost({ api: makeApi(plugins(['one'])), dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    await host.open('life', 'one');
    assert.strictEqual(dock.getPanel('plugin:life:one').api.renderer, 'always');
    host.dispose();
  });

  await test('restored plugin panels use the public renderer setter', async function () {
    const dom = createWindow(false);
    const panel = { id: 'plugin:life:one', api: { renderer: 'onlyWhenVisible', setRendererCalls: [], setRenderer: function (value) { this.renderer = value; this.setRendererCalls.push(value); } } };
    const dock = {
      getPanel: function (id) { return id === panel.id ? panel : null; },
      addPanel: function () { throw new Error('should not add a restored panel'); },
      onDidRemovePanel: function () {}
    };
    const host = createPluginHost({ api: makeApi(plugins(['one'])), dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    await host.open('life', 'one');
    await host.open('life', 'one');
    assert.deepStrictEqual(panel.api.setRendererCalls, ['always']);
    host.dispose();
  });

  await test('activity follows every visible split group and owner-window visibility', async function () {
    const main = createWindow(true);
    const popout = createWindow(false);
    const groups = {
      'plugin:life:a1': makeGroup('main', main.window, true),
      'plugin:life:a2': null,
      'plugin:life:b1': makeGroup('popout', popout.window, true),
      'plugin:life:b2': null
    };
    groups['plugin:life:a2'] = groups['plugin:life:a1'];
    groups['plugin:life:b2'] = groups['plugin:life:b1'];
    const dock = makeDock(main, groups);
    const host = createPluginHost({ api: makeApi(plugins(['a1', 'a2', 'b1', 'b2'])), dockview: dock, document: main.document, window: main.window });
    await host.ready;
    await host.openAll();
    const a1 = frameFor(dock, 'plugin:life:a1');
    const a2 = frameFor(dock, 'plugin:life:a2');
    const b1 = frameFor(dock, 'plugin:life:b1');
    const b2 = frameFor(dock, 'plugin:life:b2');
    [a1, a2, b1, b2].forEach(function (frame) {
      (frame.listeners.load || []).slice().forEach(function (fn) { fn({}); });
    });
    groups['plugin:life:a1'].activate(dock.getPanel('plugin:life:a2'));
    groups['plugin:life:b1'].activate(dock.getPanel('plugin:life:b1'));
    dock.emitActive(dock.getPanel('plugin:life:a2'));
    assert.strictEqual(activity(a1), false);
    assert.strictEqual(activity(a2), false, 'hidden owner window pauses its active panel');
    assert.strictEqual(activity(b1), true);
    assert.strictEqual(activity(b2), false);
    main.document.hidden = false;
    main.window.emit('visibilitychange');
    assert.strictEqual(activity(a1), false);
    assert.strictEqual(activity(a2), true, 'visible owner window restores its group activity');
    host.dispose();
  });

  await test('inaccessible popup owner cannot interrupt other split groups', async function () {
    const main = createWindow(false);
    const popout = createWindow(false);
    const one = makeGroup('one', main.window, true);
    const two = makeGroup('two', popout.window, true);
    const dock = makeDock(main, { 'plugin:life:one': one, 'plugin:life:two': two });
    const host = createPluginHost({ api: makeApi(plugins(['one', 'two'])), dockview: dock, document: main.document, window: main.window });
    await host.ready;
    await host.openAll();
    ['plugin:life:one', 'plugin:life:two'].forEach(id => {
      const frame = frameFor(dock, id);
      (frame.listeners.load || []).forEach(fn => fn({}));
    });
    Object.defineProperty(popout.window, 'document', { configurable: true, get() { throw new Error('SecurityError'); } });
    assert.doesNotThrow(() => dock.emitActive(dock.getPanel('plugin:life:one')));
    assert.strictEqual(activity(frameFor(dock, 'plugin:life:two')), false);
    assert.strictEqual(activity(frameFor(dock, 'plugin:life:one')), true);
    host.dispose();
  });

  await test('dispose removes activity listeners', async function () {
    const dom = createWindow(false);
    const group = makeGroup('one', dom.window, true);
    const dock = makeDock(dom, { 'plugin:life:one': group });
    const host = createPluginHost({ api: makeApi(plugins(['one'])), dockview: dock, document: dom.document, window: dom.window });
    await host.ready;
    await host.open('life', 'one');
    host.dispose();
    assert.deepStrictEqual(dock.listenerCounts(), { active: 0, addGroup: 0, removeGroup: 0, removePanel: 0 });
    assert.strictEqual(dom.window.listenerCount('visibilitychange'), 0);
    group.setVisible(false);
    dock.emitActive(null);
  });

  await test('removing a split group releases its group and owner listeners', async function () {
    const main = createWindow(false);
    const popout = createWindow(false);
    const mainGroup = makeGroup('main', main.window, true);
    const popoutGroup = makeGroup('popout', popout.window, true);
    const dock = makeDock(main, {
      'plugin:life:main': mainGroup,
      'plugin:life:popout': popoutGroup
    });
    const host = createPluginHost({ api: makeApi(plugins(['main', 'popout'])), dockview: dock, document: main.document, window: main.window });
    await host.ready;
    await host.openAll();
    assert.strictEqual(popout.window.listenerCount('visibilitychange'), 1);
    assert.strictEqual(main.window.listenerCount('visibilitychange'), 1);
    assert.strictEqual(popoutGroup.listenerCounts().active, 1);
    dock.emitRemoveGroup(popoutGroup);
    assert.strictEqual(popout.window.listenerCount('visibilitychange'), 0);
    assert.strictEqual(popoutGroup.listenerCounts().active, 0);
    assert.strictEqual(main.window.listenerCount('visibilitychange'), 1, 'a live main group keeps the shared owner listener');
    host.dispose();
  });
}());
