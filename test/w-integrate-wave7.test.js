'use strict';
const { hubSource } = require('./_ui-source');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EVENTS, isKnownEvent } = require('../host/core/events');
const { createEventBus } = require('../host/core/event-bus');
const { createApi } = require('../host/layer1/api');
const { WINDOW_ID } = require('../host/layer1/clients');
const { createCore } = require('../host/core/core-bridge');
const { readAppSettings, writeAppSettings, applyOpenAtLogin } = require('../host/layer1/tray');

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

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'w7-integrate-'));
}

function settingsPath(dir) {
  return path.join(dir, 'data', 'marust', 'app-settings.json');
}

function storeFor(dir) {
  return {
    STATE_DIR: dir,
    atomicWriteJsonSync: function (file, obj) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const text = JSON.stringify(obj);
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
    }
  };
}

function windowCtx(permissions) {
  return {
    clientId: WINDOW_ID,
    kind: 'window',
    permissions: permissions || ['read', 'write', 'emergency']
  };
}

function browserCtx() {
  return {
    clientId: 'browser-1',
    kind: 'browser',
    permissions: ['read', 'write', 'emergency']
  };
}

function watchReal() {
  const core = createCore();
  const files = [
    path.join(core.STATE_DIR, 'services', 'marust-modes.json'),
    path.join(core.STATE_DIR, 'services', 'marust-fanout.json'),
    path.join(core.STATE_DIR, 'data', 'marust', 'app-settings.json')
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

function apiFor(dir, app, calls) {
  const store = storeFor(dir);
  return createApi({
    appSettings: {
      get: function () {
        return readAppSettings(store);
      },
      set: function (openAtLogin) {
        const next = writeAppSettings(store, { openAtLogin: openAtLogin });
        applyOpenAtLogin(app, next.openAtLogin);
        if (calls) calls.push({ openAtLogin: next.openAtLogin });
        return next;
      }
    }
  });
}

async function main() {
  const checkReal = watchReal();
  try {
    await test('modes.changed is a known event', async function () {
      assert.strictEqual(EVENTS.MODES_CHANGED, 'modes.changed');
      assert.strictEqual(isKnownEvent('modes.changed'), true);
      const logs = [];
      const bus = createEventBus({
        logger: function (level, message) { logs.push(level + ':' + message); }
      });
      bus.publish('modes.changed', { id: '*', mode: 'legacy' });
      assert.ok(!logs.some(function (line) { return line.indexOf('unknown event') !== -1; }));
      bus.publish('not.a.real.event', {});
      assert.ok(logs.some(function (line) { return line === 'warn:unknown event count=1'; }));
    });

    await test('app.settings stays off until the window saves it', async function () {
      const dir = tempDir();
      const seen = [];
      const calls = [];
      const app = {
        isPackaged: true,
        setLoginItemSettings: function (options) { seen.push(options); }
      };
      try {
        const api = apiFor(dir, app, calls);
        const described = await api.call('api.describe', {}, windowCtx());
        const getRow = described.methods.find(function (row) { return row.method === 'app.settings.get'; });
        const setRow = described.methods.find(function (row) { return row.method === 'app.settings.set'; });
        assert.strictEqual(getRow.permission, 'read');
        assert.strictEqual(getRow.windowOnly, false);
        assert.deepStrictEqual(getRow.params, {});
        assert.strictEqual(setRow.permission, 'write');
        assert.strictEqual(setRow.windowOnly, true);
        assert.strictEqual(setRow.params.openAtLogin.type, 'boolean');
        assert.strictEqual(setRow.params.openAtLogin.required, true);

        const first = await api.call('app.settings.get', {}, browserCtx());
        assert.deepStrictEqual(first, { ok: true, openAtLogin: false });
        assert.ok(!fs.existsSync(settingsPath(dir)));
        assert.strictEqual(calls.length, 0);

        const denied = await api.call('app.settings.set', { openAtLogin: true }, browserCtx());
        assert.strictEqual(denied.ok, false);
        assert.strictEqual(denied.error, 'forbidden');
        const noCtx = await api.call('app.settings.set', { openAtLogin: true });
        assert.strictEqual(noCtx.error, 'forbidden');
        const readOnly = await api.call('app.settings.set', { openAtLogin: true }, windowCtx(['read']));
        assert.strictEqual(readOnly.error, 'forbidden');
        assert.ok(!fs.existsSync(settingsPath(dir)));
        assert.strictEqual(seen.length, 0);

        fs.mkdirSync(path.dirname(settingsPath(dir)), { recursive: true });
        fs.writeFileSync(settingsPath(dir), JSON.stringify({ openAtLogin: false, keep: 'yes' }), 'utf8');
        const bad = await api.call('app.settings.set', { openAtLogin: 'true' }, windowCtx());
        assert.strictEqual(bad.ok, false);
        assert.strictEqual(bad.error, 'open-at-login-type');
        assert.strictEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')).keep, 'yes');
        assert.strictEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')).openAtLogin, false);

        const saved = await api.call('app.settings.set', { openAtLogin: true }, windowCtx());
        assert.deepStrictEqual(saved, { ok: true, openAtLogin: true });
        assert.deepStrictEqual(seen, [{ openAtLogin: true }]);
        assert.deepStrictEqual(calls, [{ openAtLogin: true }]);
        const file = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
        assert.strictEqual(file.openAtLogin, true);
        assert.strictEqual(file.keep, 'yes');
        const after = await api.call('app.settings.get', {}, windowCtx());
        assert.deepStrictEqual(after, { ok: true, openAtLogin: true });

        const off = await api.call('app.settings.set', { openAtLogin: false }, windowCtx());
        assert.deepStrictEqual(off, { ok: true, openAtLogin: false });
        assert.deepStrictEqual(seen[1], { openAtLogin: false });
        assert.strictEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')).openAtLogin, false);
        assert.strictEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')).keep, 'yes');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await test('missing or failing settings do not throw', async function () {
      const bare = createApi({});
      const missing = await bare.call('app.settings.get', {}, windowCtx());
      assert.deepStrictEqual(missing, { ok: false, error: 'unavailable' });
      const missingSet = await bare.call('app.settings.set', { openAtLogin: true }, windowCtx());
      assert.deepStrictEqual(missingSet, { ok: false, error: 'unavailable' });
      const broken = createApi({
        appSettings: {
          get: function () { throw new Error('disk'); },
          set: function () { throw new Error('disk'); }
        }
      });
      assert.strictEqual((await broken.call('app.settings.get', {}, windowCtx())).error, 'unavailable');
      assert.strictEqual((await broken.call('app.settings.set', { openAtLogin: true }, windowCtx())).error, 'unavailable');
    });

    await test('the window checkbox and the main process are wired', async function () {
      const root = path.join(__dirname, '..');
      const html = require('./_ui-source').shellDocument();
      const hub = hubSource();
      const main = fs.readFileSync(path.join(root, 'electron-main.js'), 'utf8');
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      assert.ok(html.includes('Windows の起動時に marust を開く'));
      const input = html.slice(html.indexOf('id="open-at-login"'), html.indexOf('Windows の起動時に marust を開く'));
      assert.ok(input.indexOf('checked') === -1);
      assert.ok(html.includes('id="login-item" hidden'));
      assert.ok(html.includes('id="menubar"'));
      assert.ok(html.indexOf('orchestrator だけ') === -1);
      assert.ok(main.indexOf('orchestrator だけ') === -1);
      const fn = hub.slice(hub.indexOf('function initOpenAtLogin'), hub.indexOf('function initAbout'));
      assert.ok(fn.includes('app.settings.get'));
      assert.ok(fn.includes('app.settings.set'));
      assert.ok(fn.includes("state.clientId === 'local-window'"));
      assert.ok(fn.includes('box.hidden = !isWindow'));
      const save = main.slice(main.indexOf('function saveOpenAtLogin'), main.indexOf('function startTray'));
      assert.ok(save.indexOf('writeAppSettings(') !== -1);
      assert.ok(save.indexOf('applyOpenAtLogin(') !== -1);
      assert.ok(save.indexOf('writeAppSettings(') < save.indexOf('applyOpenAtLogin('));
      assert.ok(main.includes('set: saveOpenAtLogin'));
      assert.ok(pkg.scripts.test.includes('test/run-all.js'));
      assert.ok(fs.existsSync(path.join(root, 'test', 'w20-modes-ui.test.js')));
      assert.ok(fs.existsSync(path.join(root, 'test', 'w-integrate-wave7.test.js')));
      assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'host/layer1/modes.js')));
      assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'test/w20-modes-ui.test.js')));
      assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'test/w-integrate-wave7.test.js')));
      assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    });
  } finally {
    checkReal();
  }

  if (failed) {
    console.error('[marust] wave7 integrate tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] wave7 integrate tests passed');
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
