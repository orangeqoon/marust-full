'use strict';
require('./_ui-inline');
const { hubSource } = require('./_ui-source');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createApi } = require('../host/layer1/api');
const { createAudit } = require('../host/layer1/audit');
const { authorModeSource } = require('./helpers/author-modes');
const { createOrchestrator } = require('./_orch');
const { WINDOW_ID } = require('../host/layer1/clients');
const { setPluginMode, readModesDocument } = require('../host/layer1/modes');

const LEAK = 'LEAK-9f3a-confirm';
const AUDIT_KEYS = ['at', 'clientId', 'error', 'kind', 'method', 'ok', 'paramNames'];
const LIST_KEYS = ['defaultMode', 'defaultSource', 'error', 'forced', 'ok', 'plugins', 'readable'];
const ROW_KEYS = ['audience', 'category', 'chatSource', 'feature', 'for', 'id', 'missing', 'mode', 'name', 'requiresMet', 'send', 'site', 'source', 'stability', 'tags', 'visible']; // R4: 公開版の印と「送る」を足した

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

function rimraf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function tempCore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w20-'));
  const real = createCore();
  return {
    dir: dir,
    core: { STATE_DIR: dir, atomicWriteJsonSync: real.atomicWriteJsonSync }
  };
}

function modesFile(dir) {
  return path.join(dir, 'services', 'marust-modes.json');
}

function writeRaw(dir, text) {
  const file = modesFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function readJson(dir) {
  return JSON.parse(fs.readFileSync(modesFile(dir), 'utf8').replace(/^\uFEFF/, ''));
}

function windowCtx() {
  return { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write', 'emergency'] };
}

function browserCtx(extra) {
  return Object.assign({
    clientId: 'browser-pad',
    kind: 'browser',
    permissions: ['read', 'write', 'emergency']
  }, extra || {});
}

function pluginRow(row) {
  return {
    id: row.id,
    name: row.name || row.id,
    mode: row.mode || 'legacy',
    status: row.status || 'running',
    provides: row.provides || [],
    requires: row.requires || []
  };
}

function staticApi(box, plugins, events) {
  const audit = createAudit({ core: box.core, now: function () { return new Date('2026-10-04T03:00:00Z'); } });
  const api = createApi({
    core: box.core,
    audit: audit,
    getState: function () {
      return { plugins: plugins.map(pluginRow), modeSummary: { forced: false, live: 0, shadow: 0, legacy: plugins.length } };
    },
    bus: {
      publish: function (name, payload) {
        events.push({ name: name, payload: payload });
      }
    }
  });
  return { api: api, audit: audit, events: events };
}

function auditLines(audit) {
  const file = audit.fileFor();
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\n/).filter(Boolean).map(function (line) { return JSON.parse(line); });
}

function watchReal() {
  const core = createCore();
  const files = [
    path.join(core.STATE_DIR, 'services', 'marust-modes.json'),
    path.join(core.STATE_DIR, 'services', 'marust-fanout.json')
  ];
  const before = new Map(files.map(function (file) {
    return [file, fs.existsSync(file) ? fs.readFileSync(file) : null];
  }));
  return function check() {
    for (const entry of before) {
      const file = entry[0];
      const bytes = entry[1];
      if (bytes == null) assert.ok(!fs.existsSync(file), 'created ' + path.basename(file));
      else assert.ok(bytes.equals(fs.readFileSync(file)), 'changed ' + path.basename(file));
    }
  };
}

function running(id, manifest) {
  return {
    id: id,
    manifest: manifest,
    instance: { isConfigured: function () { return true; } }
  };
}

async function main() {
  const checkReal = watchReal();
  try {
    await test('read write and validation stay inside the temp directory', async function () {
      const box = tempCore();
      try {
        const events = [];
        const plugins = [
          { id: 'alpha', name: 'Alpha', provides: ['session.controller@1'], requires: [] },
          { id: 'beta', name: 'Beta', provides: [], requires: [] }
        ];
        const bag = staticApi(box, plugins, events);
        const missing = await bag.api.call('modes.list', {}, windowCtx());
        assert.strictEqual(missing.ok, true);
        assert.strictEqual(missing.readable, true);
        assert.strictEqual(missing.defaultMode, '');
        assert.strictEqual(missing.defaultSource, 'defaultMode');
        assert.strictEqual(missing.plugins.length, 2);
        assert.deepStrictEqual(Object.keys(missing).sort(), LIST_KEYS);
        assert.deepStrictEqual(Object.keys(missing.plugins[0]).sort(), ROW_KEYS);
        assert.ok(!fs.existsSync(modesFile(box.dir)));

        const badMode = await bag.api.call('modes.set', { id: 'alpha', mode: 'orchestrator' }, windowCtx());
        assert.strictEqual(badMode.error, 'bad-mode');
        const badId = await bag.api.call('modes.set', { id: '', mode: 'shadow' }, windowCtx());
        assert.strictEqual(badId.error, 'bad-id');
        const unknown = await bag.api.call('modes.set', { id: 'not-a-plugin', mode: 'shadow' }, windowCtx());
        assert.strictEqual(unknown.error, 'unknown-plugin');
        assert.strictEqual(setPluginMode(box.core, '../x', 'shadow').error, 'bad-id');
        assert.strictEqual(setPluginMode(box.core, 'Alpha', 'shadow').error, 'bad-id');
        assert.strictEqual(setPluginMode(box.core, 'alpha', 'orchestrator').error, 'bad-mode');
        assert.ok(!fs.existsSync(modesFile(box.dir)));

        writeRaw(box.dir, JSON.stringify({ note: 'keep', plugins: { beta: 'nope' } }));
        const saved = await bag.api.call('modes.set', { id: 'alpha', mode: 'shadow', confirmName: LEAK }, windowCtx());
        assert.strictEqual(saved.ok, true);
        assert.deepStrictEqual(Object.keys(saved).sort(), ['id', 'mode', 'ok']);
        const data = readJson(box.dir);
        assert.strictEqual(data.note, 'keep');
        assert.strictEqual(data.plugins.alpha, 'shadow');
        assert.strictEqual(data.plugins.beta, 'nope');
        assert.ok(!fs.readdirSync(path.dirname(modesFile(box.dir))).some(function (name) { return name.indexOf('.tmp.') !== -1; }));
        const listed = await bag.api.call('modes.list', {}, windowCtx());
        const alpha = listed.plugins.find(function (row) { return row.id === 'alpha'; });
        const beta = listed.plugins.find(function (row) { return row.id === 'beta'; });
        assert.strictEqual(alpha.mode, 'shadow');
        assert.strictEqual(alpha.source, 'plugins');
        assert.strictEqual(beta.mode, 'legacy');
        assert.strictEqual(beta.source, 'defaultMode');
        const read = readModesDocument(box.core);
        assert.strictEqual(read.ok, true);
        assert.strictEqual(read.data.plugins.alpha, 'shadow');
      } finally {
        rimraf(box.dir);
      }
    });

    await test('a broken modes file is reported and not rewritten', async function () {
      const box = tempCore();
      try {
        const bag = staticApi(box, [{ id: 'alpha', name: 'Alpha' }], []);
        const broken = writeRaw(box.dir, '{');
        const before = fs.readFileSync(broken);
        const names = fs.readdirSync(path.dirname(broken));
        const listed = await bag.api.call('modes.list', {}, windowCtx());
        assert.strictEqual(listed.ok, true);
        assert.strictEqual(listed.readable, false);
        assert.strictEqual(listed.error, 'unreadable');
        assert.strictEqual(listed.plugins[0].mode, 'legacy');
        assert.strictEqual(listed.plugins[0].source, 'defaultMode');
        const denied = await bag.api.call('modes.set', { id: 'alpha', mode: 'shadow' }, windowCtx());
        assert.strictEqual(denied.ok, false);
        assert.strictEqual(denied.error, 'unreadable');
        const deniedDefault = await bag.api.call('modes.setDefault', { mode: 'shadow' }, windowCtx());
        assert.strictEqual(deniedDefault.error, 'unreadable');
        assert.ok(before.equals(fs.readFileSync(broken)));
        assert.deepStrictEqual(fs.readdirSync(path.dirname(broken)), names);

        const shaped = writeRaw(box.dir, JSON.stringify({ plugins: [], default: 'shadow' }));
        const shapedBefore = fs.readFileSync(shaped);
        const shapedList = await bag.api.call('modes.list', {}, windowCtx());
        assert.strictEqual(shapedList.readable, false);
        assert.strictEqual(shapedList.plugins[0].mode, 'shadow');
        assert.strictEqual(shapedList.plugins[0].source, 'default');
        const shapedSet = await bag.api.call('modes.set', { id: 'alpha', mode: 'legacy' }, windowCtx());
        assert.strictEqual(shapedSet.error, 'unreadable');
        assert.ok(shapedBefore.equals(fs.readFileSync(shaped)));
      } finally {
        rimraf(box.dir);
      }
    });

    await test('modes.set and modes.setDefault are forbidden off the window', async function () {
      const box = tempCore();
      try {
        const bag = staticApi(box, [{ id: 'alpha', name: 'Alpha' }], []);
        const denied = await bag.api.call('modes.set', { id: 'alpha', mode: 'shadow', confirmName: LEAK }, browserCtx());
        assert.strictEqual(denied.ok, false);
        assert.strictEqual(denied.error, 'forbidden');
        const deniedDefault = await bag.api.call('modes.setDefault', { mode: 'shadow' }, browserCtx());
        assert.strictEqual(deniedDefault.error, 'forbidden');
        const reader = await bag.api.call('modes.set', { id: 'alpha', mode: 'shadow' }, browserCtx({ permissions: ['read'] }));
        assert.strictEqual(reader.error, 'forbidden');
        const native = await bag.api.call('modes.set', { id: 'alpha', mode: 'live', confirmName: 'alpha' }, {
          clientId: 'native-pad',
          kind: 'native',
          permissions: ['read', 'write']
        });
        assert.strictEqual(native.error, 'forbidden');
        assert.ok(!fs.existsSync(modesFile(box.dir)));
        const lines = auditLines(bag.audit);
        assert.ok(lines.length >= 1);
        assert.ok(lines.every(function (row) {
          return row.ok === false && row.error === 'forbidden' && JSON.stringify(row).indexOf(LEAK) === -1;
        }));
        const setLine = lines.find(function (row) { return row.method === 'modes.set'; });
        assert.deepStrictEqual(setLine.paramNames, ['id', 'mode']);
        assert.deepStrictEqual(Object.keys(setLine).sort(), AUDIT_KEYS);
        const listed = await bag.api.call('modes.list', {}, browserCtx({ permissions: ['read'] }));
        assert.strictEqual(listed.ok, true);
      } finally {
        rimraf(box.dir);
      }
    });

    await test('live requires confirmName to equal the plugin id', async function () {
      const box = tempCore();
      try {
        const events = [];
        const bag = staticApi(box, [{ id: 'alpha', name: 'Alpha' }], events);
        const missing = await bag.api.call('modes.set', { id: 'alpha', mode: 'live' }, windowCtx());
        assert.strictEqual(missing.error, 'confirm-name');
        const wrong = await bag.api.call('modes.set', { id: 'alpha', mode: 'live', confirmName: 'Alpha' }, windowCtx());
        assert.strictEqual(wrong.error, 'confirm-name');
        const spaced = await bag.api.call('modes.set', { id: 'alpha', mode: 'live', confirmName: 'alpha ' }, windowCtx());
        assert.strictEqual(spaced.error, 'confirm-name');
        assert.ok(!fs.existsSync(modesFile(box.dir)));
        assert.strictEqual(events.length, 0);
        const ok = await bag.api.call('modes.set', { id: 'alpha', mode: 'live', confirmName: 'alpha' }, windowCtx());
        assert.strictEqual(ok.ok, true);
        assert.strictEqual(ok.mode, 'live');
        assert.strictEqual(readJson(box.dir).plugins.alpha, 'live');
      } finally {
        rimraf(box.dir);
      }
    });

    await test('setDefault rejects live and keeps the previous file', async function () {
      const box = tempCore();
      try {
        const events = [];
        const bag = staticApi(box, [{ id: 'alpha', name: 'Alpha' }], events);
        const denied = await bag.api.call('modes.setDefault', { mode: 'live' }, windowCtx());
        assert.strictEqual(denied.ok, false);
        assert.strictEqual(denied.error, 'live-default');
        assert.ok(!fs.existsSync(modesFile(box.dir)));
        assert.strictEqual(events.length, 0);
        const saved = await bag.api.call('modes.setDefault', { mode: 'shadow' }, windowCtx());
        assert.strictEqual(saved.ok, true);
        assert.deepStrictEqual(Object.keys(saved).sort(), ['mode', 'ok']);
        assert.strictEqual(readJson(box.dir).default, 'shadow');
        assert.strictEqual(readJson(box.dir).plugins, undefined);
        const listed = await bag.api.call('modes.list', {}, windowCtx());
        assert.strictEqual(listed.defaultMode, 'shadow');
        assert.strictEqual(listed.defaultSource, 'default');
        assert.strictEqual(listed.plugins[0].mode, 'shadow');
        assert.strictEqual(listed.plugins[0].source, 'default');
        const again = await bag.api.call('modes.setDefault', { mode: 'live' }, windowCtx());
        assert.strictEqual(again.error, 'live-default');
        assert.strictEqual(readJson(box.dir).default, 'shadow');
      } finally {
        rimraf(box.dir);
      }
    });

    await test('unmet requires cannot switch to live', async function () {
      const box = tempCore();
      try {
        const events = [];
        const waiting = { id: 'gcal', name: 'カレンダー', provides: ['session.recorder@1'], requires: ['session.controller@1'] };
        const idle = { id: 'timer', name: 'タイマー', status: 'listed-not-started', provides: ['session.controller@1'], requires: [] };
        const bag = staticApi(box, [waiting, idle], events);
        const listed = await bag.api.call('modes.list', {}, windowCtx());
        const gcal = listed.plugins.find(function (row) { return row.id === 'gcal'; });
        assert.strictEqual(gcal.requiresMet, false);
        assert.deepStrictEqual(gcal.missing, ['session.controller@1']);
        const wrongName = await bag.api.call('modes.set', { id: 'gcal', mode: 'live', confirmName: 'timer' }, windowCtx());
        assert.strictEqual(wrongName.error, 'confirm-name');
        const denied = await bag.api.call('modes.set', { id: 'gcal', mode: 'live', confirmName: 'gcal' }, windowCtx());
        assert.strictEqual(denied.error, 'requires-unmet');
        assert.ok(!fs.existsSync(modesFile(box.dir)));
        assert.strictEqual(events.length, 0);
        const shadow = await bag.api.call('modes.set', { id: 'gcal', mode: 'shadow' }, windowCtx());
        assert.strictEqual(shadow.ok, true);
        const running = staticApi(box, [
          waiting,
          { id: 'timer', name: 'タイマー', status: 'running', provides: ['session.controller@1'], requires: [] }
        ], events);
        const allowed = await running.api.call('modes.set', { id: 'gcal', mode: 'live', confirmName: 'gcal' }, windowCtx());
        assert.strictEqual(allowed.ok, true);
        const after = await running.api.call('modes.list', {}, windowCtx());
        assert.strictEqual(after.plugins.find(function (row) { return row.id === 'gcal'; }).requiresMet, true);
      } finally {
        rimraf(box.dir);
      }
    });

    await test('audit and modes.changed carry only the id and the mode', async function () {
      const box = tempCore();
      try {
        const events = [];
        const bag = staticApi(box, [{ id: 'alpha', name: 'Alpha', mode: 'legacy' }], events);
        const params = { id: 'alpha', mode: 'shadow', confirmName: LEAK, name: 'Alpha' };
        const saved = await bag.api.call('modes.set', params, windowCtx());
        assert.strictEqual(saved.ok, true);
        params.mode = 'live';
        params.extra = LEAK;
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].name, 'modes.changed');
        assert.deepStrictEqual(events[0].payload, { id: 'alpha', mode: 'shadow' });
        assert.deepStrictEqual(Object.keys(events[0].payload).sort(), ['id', 'mode']);
        const lines = auditLines(bag.audit);
        assert.strictEqual(lines.length, 1);
        assert.deepStrictEqual(Object.keys(lines[0]).sort(), AUDIT_KEYS);
        assert.strictEqual(lines[0].clientId, WINDOW_ID);
        assert.strictEqual(lines[0].kind, 'window');
        assert.strictEqual(lines[0].method, 'modes.set');
        assert.strictEqual(lines[0].ok, true);
        assert.strictEqual(lines[0].error, '');
        assert.deepStrictEqual(lines[0].paramNames, ['id:alpha', 'from:legacy', 'to:shadow']);
        const raw = fs.readFileSync(bag.audit.fileFor(), 'utf8');
        assert.ok(raw.indexOf(LEAK) === -1);
        assert.ok(raw.indexOf('confirmName') === -1);
        assert.ok(JSON.stringify(events[0].payload).indexOf(LEAK) === -1);

        const next = await bag.api.call('modes.setDefault', { mode: 'legacy' }, windowCtx());
        assert.strictEqual(next.ok, true);
        assert.deepStrictEqual(events[1].payload, { id: '*', mode: 'legacy' });
        assert.deepStrictEqual(Object.keys(events[1].payload).sort(), ['id', 'mode']);
        const more = auditLines(bag.audit);
        assert.deepStrictEqual(more[1].paramNames, ['id:*', 'from:unset', 'to:legacy']);
        assert.deepStrictEqual(Object.keys(more[1]).sort(), AUDIT_KEYS);
        assert.ok(fs.readFileSync(bag.audit.fileFor(), 'utf8').indexOf(LEAK) === -1);
      } finally {
        rimraf(box.dir);
      }
    });

    await test('forceLegacy wins over the modes file and does not rewrite it', async function () {
      const box = tempCore();
      try {
        const rows = [
          running('alpha', { manifestVersion: 2, name: 'Alpha', defaultMode: 'shadow', provides: ['session.controller@1'], requires: [] }),
          running('beta', { name: 'Beta', fanout: { requires: 'title', method: 'updateTitle' }, capabilities: ['title'], provides: ['stream.site@1'], requires: [] })
        ];
        const host = createOrchestrator({
          registry: { getRunning: function () { return rows; }, snapshot: function () { return rows; } },
          core: box.core,
          modeSource: authorModeSource(box.core, { readMode: function () { return 'orchestrator'; } }),
          logger: function () {}
        });
        const events = [];
        const audit = createAudit({ core: box.core, now: function () { return new Date('2026-10-04T03:00:00Z'); } });
        const api = createApi({
          core: box.core,
          audit: audit,
          bus: { publish: function (name, payload) { events.push({ name: name, payload: payload }); } },
          getState: function () {
            return {
              modeSummary: host.summarizeModes(),
              plugins: rows.map(function (rec) {
                return {
                  id: rec.id,
                  name: rec.manifest.name,
                  mode: host.modeFor(rec.id),
                  status: 'running',
                  provides: rec.manifest.provides || [],
                  requires: rec.manifest.requires || []
                };
              })
            };
          }
        });
        const first = await api.call('modes.list', {}, windowCtx());
        const alpha = first.plugins.find(function (row) { return row.id === 'alpha'; });
        const beta = first.plugins.find(function (row) { return row.id === 'beta'; });
        assert.strictEqual(host.modeFor('alpha'), 'shadow');
        assert.strictEqual(alpha.mode, 'shadow');
        assert.strictEqual(alpha.source, 'defaultMode');
        assert.strictEqual(host.modeFor('beta'), 'live');
        assert.strictEqual(beta.mode, 'live');
        assert.strictEqual(beta.source, 'defaultMode');

        const def = await api.call('modes.setDefault', { mode: 'shadow' }, windowCtx());
        assert.strictEqual(def.ok, true);
        assert.strictEqual(host.modeFor('beta'), 'shadow');
        const afterDefault = await api.call('modes.list', {}, windowCtx());
        assert.strictEqual(afterDefault.plugins.find(function (row) { return row.id === 'beta'; }).source, 'default');

        const live = await api.call('modes.set', { id: 'alpha', mode: 'live', confirmName: 'alpha' }, windowCtx());
        assert.strictEqual(live.ok, true);
        assert.strictEqual(host.modeFor('alpha'), 'live');
        const mixed = await api.call('modes.list', {}, windowCtx());
        assert.strictEqual(mixed.plugins.find(function (row) { return row.id === 'alpha'; }).source, 'plugins');
        assert.strictEqual(mixed.plugins.find(function (row) { return row.id === 'beta'; }).mode, 'shadow');
        assert.strictEqual(mixed.plugins.find(function (row) { return row.id === 'beta'; }).source, 'default');
        const before = fs.readFileSync(modesFile(box.dir));

        assert.strictEqual(host.forceLegacy('hub').mode, 'legacy');
        assert.strictEqual(host.modeFor('alpha'), 'legacy');
        assert.strictEqual(host.modeFor('beta'), 'legacy');
        const forced = await api.call('modes.list', {}, windowCtx());
        assert.strictEqual(forced.forced, true);
        assert.ok(forced.plugins.every(function (row) { return row.mode === 'legacy' && row.source === 'forceLegacy'; }));
        assert.strictEqual(forced.defaultMode, 'legacy');
        assert.strictEqual(forced.defaultSource, 'forceLegacy');
        assert.ok(before.equals(fs.readFileSync(modesFile(box.dir))));
        assert.strictEqual(readJson(box.dir).plugins.alpha, 'live');
        assert.strictEqual(readJson(box.dir).default, 'shadow');
      } finally {
        rimraf(box.dir);
      }
    });

    await test('the modes panel is wired for the window only', async function () {
      // K3: モードの画面は dev-shadow のパネル（iframe）。書き込みは親（plugins/ui-standard/shell/core/parent-actions.js）が確認つきで行う
      const shadowUi = path.join(__dirname, '..', 'plugins', 'dev-shadow', 'ui');
      const hub = hubSource() + '\n' + ['modes.js', 'strings.js', 'modes.html'].map(function (n) { return fs.readFileSync(path.join(shadowUi, n), 'utf8'); }).join('\n');
      assert.ok(hub.includes('modes.list'));
      assert.ok(hub.includes('modes.set'));
      assert.ok(hub.includes('modes.setDefault'));
      assert.ok(hub.includes('confirmName'));
      assert.ok(hub.includes('プラグイン id を入力してください'));
      assert.ok(hub.includes('配信中です。live にすると、このプラグインは本番の操作をします。'));
      assert.ok(hub.includes('requires-unmet'));
      assert.ok(hub.includes("state.clientId === 'local-window'"));
      assert.ok(hub.includes('modeSummary'));
      assert.ok(hub.includes('表示のみ'));
      const html = require('./_ui-source').shellDocument();
      assert.ok((html + '\n' + hub).includes('全部 legacy に戻す'));
    });
  } finally {
    checkReal();
  }

  if (failed) {
    console.error('[marust] w20 tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] w20 tests passed');
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
