'use strict';

/**
 * openPanel の popout グループ対応を検証する単体テスト。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('node:test');

const dockSrc = fs.readFileSync(
  path.join(__dirname, '..', 'shell', 'core', 'dock.js'),
  'utf8'
);

function makeHarness({ panels = {}, groups = [], activeGroup = null } = {}) {
  const removed = [];
  const added = [];
  const dockApi = {
    panels: Object.values(panels),
    groups,
    activeGroup,
    getPanel(id) { return panels[id] || null; },
    addPanel(opt) {
      added.push(opt);
      const made = {
        id: opt.id,
        group: groups.find((g) => !g.api || g.api.location.type !== 'popout') || activeGroup,
        api: { setActive() { made.activated = true; } },
        activated: false
      };
      panels[opt.id] = made;
      return made;
    },
    removePanel(panel) {
      removed.push(panel.id);
      delete panels[panel.id];
    }
  };

  const sandbox = {
    window: { innerWidth: 1200, addEventListener() {} },
    document: { body: { classList: { add() {} } } },
    PANEL_ALIASES: {},
    pluginHost: null,
    dockApi,
    titleOf: (id) => id,
    console
  };
  sandbox.window = sandbox;
  vm.runInNewContext(dockSrc, sandbox, { filename: 'dock.js' });
  return { openPanel: sandbox.openPanel, panels, removed, added };
}

test('adds panel to main window when activeGroup is a popout group', () => {
  const mainGroup = { api: { location: { type: 'grid' } }, activePanel: { id: 'home' }, panels: [{ id: 'home' }] };
  const popoutGroup = { api: { location: { type: 'popout' } }, activePanel: null, panels: [] };
  const home = { id: 'home', group: mainGroup, api: { setActive() {} } };

  const h = makeHarness({
    panels: { home },
    groups: [mainGroup, popoutGroup],
    activeGroup: popoutGroup
  });
  h.openPanel('secrets');

  assert.strictEqual(h.added.length, 1);
  assert.strictEqual(h.added[0].id, 'secrets');
  assert.deepEqual(h.added[0].position, { referencePanel: 'home', direction: 'within' });
});

test('focuses live popout window when existing panel is in an open popout', () => {
  let focused = false;
  let activated = false;
  const popoutWin = { closed: false, focus() { focused = true; } };
  const popoutGroup = { api: { location: { type: 'popout' } } };
  const secrets = {
    id: 'secrets',
    group: popoutGroup,
    api: { setActive() { activated = true; } },
    view: { content: { element: { ownerDocument: { defaultView: popoutWin } } } }
  };

  const h = makeHarness({ panels: { secrets }, groups: [popoutGroup], activeGroup: popoutGroup });
  h.openPanel('secrets');

  assert.strictEqual(activated, true);
  assert.strictEqual(focused, true);
  assert.strictEqual(h.removed.length, 0);
  assert.strictEqual(h.added.length, 0);
});

test('popoutRestoreDelayMs returns 0 without popoutGroups and scales with popout count', () => {
  const sandbox = {
    window: { innerWidth: 1200, addEventListener() {} },
    document: { body: { classList: { add() {} } } },
    PANEL_ALIASES: {},
    pluginHost: null,
    dockApi: null,
    titleOf: (id) => id,
    console
  };
  sandbox.window = sandbox;
  vm.runInNewContext(dockSrc, sandbox, { filename: 'dock.js' });
  assert.strictEqual(sandbox.popoutRestoreDelayMs(null), 0);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: {} }), 0);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: { popoutGroups: [] } }), 0);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: { popoutGroups: [{ id: '5' }] } }), 750);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: { popoutGroups: new Array(20).fill({}) } }), 2500);
});

test('re-opens panel in main window when existing popout window is closed', () => {
  const mainGroup = { api: { location: { type: 'grid' } }, activePanel: { id: 'home' }, panels: [{ id: 'home' }] };
  const popoutGroup = { api: { location: { type: 'popout' } } };
  const closedWin = { closed: true, focus() { throw new Error('should not focus closed window'); } };
  const home = { id: 'home', group: mainGroup, api: { setActive() {} } };
  const secrets = {
    id: 'secrets',
    group: popoutGroup,
    api: { setActive() {} },
    view: { content: { element: { ownerDocument: { defaultView: closedWin } } } }
  };

  const h = makeHarness({
    panels: { home, secrets },
    groups: [mainGroup, popoutGroup],
    activeGroup: popoutGroup
  });
  h.openPanel('secrets');

  assert.deepStrictEqual(h.removed, ['secrets']);
  assert.strictEqual(h.added.length, 1);
  assert.deepEqual(h.added[0].position, { referencePanel: 'home', direction: 'within' });
});

test('activates existing main-window panel directly without removing', () => {
  let activated = false;
  const mainGroup = { api: { location: { type: 'grid' } } };
  const secrets = { id: 'secrets', group: mainGroup, api: { setActive() { activated = true; } } };

  const h = makeHarness({ panels: { secrets }, groups: [mainGroup], activeGroup: mainGroup });
  h.openPanel('secrets');

  assert.strictEqual(activated, true);
  assert.strictEqual(h.removed.length, 0);
  assert.strictEqual(h.added.length, 0);
});

test('popoutRestoreDelayMs returns 0 without popoutGroups and scales with popout count', () => {
  const sandbox = {
    window: { innerWidth: 1200, addEventListener() {} },
    document: { body: { classList: { add() {} } } },
    PANEL_ALIASES: {},
    pluginHost: null,
    dockApi: null,
    titleOf: (id) => id,
    console
  };
  sandbox.window = sandbox;
  vm.runInNewContext(dockSrc, sandbox, { filename: 'dock.js' });
  assert.strictEqual(sandbox.popoutRestoreDelayMs(null), 0);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: {} }), 0);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: { popoutGroups: [] } }), 0);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: { popoutGroups: [{ id: '5' }] } }), 750);
  assert.strictEqual(sandbox.popoutRestoreDelayMs({ dockview: { popoutGroups: new Array(20).fill({}) } }), 2500);
});
