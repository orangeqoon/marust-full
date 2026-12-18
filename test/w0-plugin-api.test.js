'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const owners = require('../host/core/owners');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createEventBus } = require('../host/core/event-bus');
const { createStateStore } = require('../host/core/state-store');
const { createSessions, createSessionStore } = require('./_k3-parts');
const { createApi } = require('../host/layer1/api');
const { createGateway, PANEL_CSP, OVERLAY_CSP } = require('../host/layer1/gateway');
const { createCaptureReceiver } = require('../host/layer1/capture-receiver');
const { handlePanelCall, panelEventMessage, parsePanelCall } = require('../host/layer1/panel-messages');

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

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

function tempCore() {
  const real = createCore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w0-'));
  return {
    dir: dir,
    core: { STATE_DIR: dir, atomicWriteJsonSync: real.atomicWriteJsonSync }
  };
}

const PLUGIN = `'use strict';
module.exports = {
  load(ctx) { this.ctx = ctx; },
  start(ctx) { this.started = ctx; },
  stop(ctx) { this.stopped = ctx; },
  destroy(ctx) { this.destroyed = ctx; },
  onEvent() {},
  actions: {
    readNote(params, ctx) { return { ok: true, id: ctx.id, note: params && params.note || '' }; },
    writeNote(params, ctx) { return { ok: true, id: ctx.id }; },
    hidden() { return { ok: true, leaked: true }; }
  }
};
`;

function baseManifest(id, extra) {
  return Object.assign({
    id: id,
    name: id,
    version: '1.0.0',
    manifestVersion: 2,
    runtime: 'inproc',
    main: 'index.js',
    provides: ['ui.panel@1'],
    subscribes: ['session.*', 'viewer.count'],
    secrets: ['demo.token'],
    actions: { readNote: 'read', writeNote: 'write' },
    panels: [{ name: 'main', title: '台', file: 'ui/panel.html' }],
    overlays: [{ name: 'clock', file: 'overlay/clock.html', fields: ['title', 'note'] }],
    defaultMode: 'legacy'
  }, extra || {});
}

function install(root, id, manifest, source) {
  const dir = path.join(root, id);
  writeJson(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(dir, 'index.js'), source || PLUGIN);
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'overlay'), { recursive: true });
  if (!fs.existsSync(path.join(dir, 'ui', 'panel.html'))) {
    fs.writeFileSync(path.join(dir, 'ui', 'panel.html'), '<!DOCTYPE html><title>' + id + '</title>');
  }
  if (!fs.existsSync(path.join(dir, 'overlay', 'clock.html'))) {
    fs.writeFileSync(path.join(dir, 'overlay', 'clock.html'), '<!DOCTYPE html><title>overlay</title>');
  }
  return dir;
}

function openRegistry(bag, root, extra) {
  const logs = [];
  const bus = createEventBus({ logger() {} });
  const registry = createRegistry(Object.assign({
    core: bag.core,
    appRoot: root,
    builtinRoot: root,
    externalRoot: path.join(bag.dir, 'external'),
    bus: bus,
    logger: (level, message) => logs.push(level + ':' + message)
  }, extra || {}));
  return { registry, bus, logs };
}

function request(port, method, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: port,
      path: urlPath,
      method: method,
      headers: Object.assign({ Host: '127.0.0.1:18770' }, headers || {})
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function openSse(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: port,
      path: urlPath,
      method: 'GET',
      headers: { Host: '127.0.0.1:18770', Accept: 'text/event-stream' }
    }, (res) => {
      const events = [];
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const data = raw.split('\n').filter((line) => line.indexOf('data:') === 0).map((line) => line.slice(5).trim()).join('\n');
          if (data) events.push(JSON.parse(data));
          idx = buf.indexOf('\n\n');
        }
      });
      resolve({ req: req, res: res, events: events, status: res.statusCode, headers: res.headers });
    });
    req.on('error', reject);
    req.end();
  });
}

function waitFor(pred, ms) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) {
        resolve();
        return;
      }
      if (Date.now() - start > ms) {
        reject(new Error('timeout'));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

async function main() {
  await test('ctx is one object, manifest is frozen, and undeclared subscribe is refused', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      install(root, 'reader', baseManifest('reader'));
      const opened = openRegistry(bag, root, { modeFor: () => 'shadow' });
      await opened.registry.loadAll();
      const running = opened.registry.getRunning().find((row) => row.id === 'reader');
      const ctx = running.instance.ctx;
      assert.strictEqual(ctx, running.instance.started);
      assert.strictEqual(ctx.id, 'reader');
      assert.strictEqual(ctx.mode(), 'shadow');
      assert.notStrictEqual(ctx.manifest, running.manifest);
      assert.throws(() => { ctx.manifest.name = 'changed'; });
      assert.strictEqual(opened.registry.snapshot().find((row) => row.id === 'reader').manifest.name, 'reader');
      ctx.logger('info', 'token=supersecret');
      assert.ok(!opened.logs.join('\n').includes('supersecret'));
      ctx.emit('ping', { n: 1 });
      assert.strictEqual(opened.registry.events[0].eventName, 'ping');
      assert.strictEqual(typeof ctx.pluginDir, 'string');
      let refusedHit = false;
      assert.strictEqual(ctx.bus.subscribe('stream.started', () => { refusedHit = true; }), null);
      assert.strictEqual(ctx.bus.subscribe('*', () => {}), null);
      assert.ok(opened.logs.some((line) => line.includes('subscribe refused')));
      let allowed = 0;
      const unsub = ctx.bus.subscribe('session.started', () => { allowed += 1; });
      assert.strictEqual(typeof unsub, 'function');
      assert.strictEqual(typeof ctx.bus.subscribe('session.*', () => {}), 'function');
      let meta = null;
      opened.bus.subscribe('viewer.count', (_name, _payload, info) => { meta = info; });
      ctx.bus.publish('viewer.count', { n: 1 }, { correlationId: 'c1', source: 'nope' });
      // 持ち主のあるイベント（session.*）は、持ち主のプラグイン以外は出せない（K3。持ち主は内蔵の manifest の owns が名乗る。ここでは名乗りを直接入れる）
      owners.claim('session', { events: ['session.*'] });
      assert.strictEqual(ctx.bus.publish('session.retitled', { title: 'z' }, {}), 0);
      opened.bus.publish('session.started', { title: 't' }, { source: 'session' });
      opened.bus.publish('stream.started', { title: 'no' });
      await opened.bus.flush();
      assert.strictEqual(refusedHit, false);
      assert.strictEqual(allowed, 1);
      assert.strictEqual(meta.source, 'reader');
      assert.strictEqual(meta.correlationId, 'c1');
      const first = running.instance;
      const reloaded = await opened.registry.reload('reader');
      assert.strictEqual(reloaded.result, 'ok');
      assert.strictEqual(first.destroyed, ctx);
      assert.strictEqual(first.stopped, ctx);
      const next = opened.registry.getRunning().find((row) => row.id === 'reader');
      assert.notStrictEqual(next.instance.ctx, ctx);
      assert.strictEqual(next.instance.ctx, next.instance.started);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('only a session controller can change a session', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    const bus = createEventBus({ logger() {} });
    const store = createSessionStore({ dir: bag.dir });
    const sessions = createSessions({ store: store, bus: bus, recover: false, heartbeatMs: 60000 });
    try {
      install(root, 'reader', baseManifest('reader'));
      install(root, 'controller', baseManifest('controller', {
        provides: ['session.controller@1'],
        subscribes: [],
        secrets: [],
        actions: {},
        overlays: []
      }));
      const opened = openRegistry(bag, root, {
        bus: bus,
        sessions: {
          view: () => sessions.view(),
          start: (input) => sessions.start(input),
          pause: () => sessions.pause(),
          resume: () => sessions.resume(),
          end: (input) => sessions.end(input),
          retitle: (title) => sessions.retitle(title)
        }
      });
      await opened.registry.loadAll();
      const reader = opened.registry.getRunning().find((row) => row.id === 'reader').instance.ctx;
      const controller = opened.registry.getRunning().find((row) => row.id === 'controller').instance.ctx;
      assert.deepStrictEqual(reader.sessions.start({ title: 'x', source: 'manual' }), { ok: false, error: 'not-controller' });
      assert.deepStrictEqual(reader.sessions.pause(), { ok: false, error: 'not-controller' });
      assert.deepStrictEqual(reader.sessions.resume(), { ok: false, error: 'not-controller' });
      assert.deepStrictEqual(reader.sessions.end(), { ok: false, error: 'not-controller' });
      assert.deepStrictEqual(reader.sessions.retitle('y'), { ok: false, error: 'not-controller' });
      assert.strictEqual(sessions.view().active, false);
      assert.strictEqual(reader.sessions.view().active, false);
      const started = controller.sessions.start({ title: 'live', source: 'manual' });
      assert.strictEqual(started.ok, true);
      assert.strictEqual(reader.sessions.view().title, 'live');
      assert.strictEqual(reader.sessions.view().active, true);
    } finally {
      sessions.stop();
      rimraf(bag.dir);
    }
  });

  await test('secrets: set rejects undeclared names; get of undeclared is no longer refused (L8g); the stub is unavailable', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      install(root, 'reader', baseManifest('reader'));
      const plain = openRegistry(bag, root);
      await plain.registry.loadAll();
      const plainCtx = plain.registry.getRunning()[0].instance.ctx;
      assert.deepStrictEqual(await plainCtx.secrets.get('other.name'), { ok: false, error: 'unavailable' });
      assert.deepStrictEqual(await plainCtx.secrets.get('demo.token'), { ok: false, error: 'unavailable' });
      assert.deepStrictEqual(await plainCtx.secrets.set('other.name', 'kept-secret'), { ok: false, error: 'not-declared' });
      assert.deepStrictEqual(await plainCtx.secrets.set('demo.token', 'kept-secret'), { ok: false, error: 'unavailable' });
      rimraf(path.join(bag.dir, 'external'));
      const calls = [];
      const hooked = openRegistry(bag, root, {
        secrets: {
          getFor(pluginId, name) {
            calls.push({ pluginId, name });
            if (name === 'boom') throw new Error('token=supersecret');
            return { ok: true, value: 'kept-secret' };
          }
        }
      });
      await hooked.registry.loadAll();
      const ctx = hooked.registry.getRunning().find((row) => row.id === 'reader').instance.ctx;
      assert.deepStrictEqual(await ctx.secrets.get('nope'), { ok: true, value: 'kept-secret' });
      assert.deepStrictEqual(calls.pop(), { pluginId: 'reader', name: 'nope' });
      assert.strictEqual(calls.length, 0);
      assert.deepStrictEqual(await ctx.secrets.get('demo.token'), { ok: true, value: 'kept-secret' });
      assert.deepStrictEqual(calls[0], { pluginId: 'reader', name: 'demo.token' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('secrets.set stores a declared name and the audit omits the value', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    const logs = [];
    try {
      install(root, 'reader', baseManifest('reader'));
      const { createSecretProvider } = require('../host/core/vault');
      const { createFakeBackend } = require('../host/core/vault-backends/fake');
      const vault = createSecretProvider({
        core: bag.core,
        backend: createFakeBackend(),
        allowFake: true,
        logger: function (level, message) { logs.push(String(level) + ':' + String(message)); }
      });
      const opened = openRegistry(bag, root, { secrets: vault });
      await opened.registry.loadAll();
      const ctx = opened.registry.getRunning()[0].instance.ctx;
      const secret = 'super-secret-value';
      assert.deepStrictEqual(await ctx.secrets.set('other.name', secret), { ok: false, error: 'not-declared' });
      assert.deepStrictEqual(await ctx.secrets.set('demo.token', secret), { ok: true });
      assert.deepStrictEqual(await ctx.secrets.get('demo.token'), { ok: true, value: secret });
      // K6 (g): ctx を一周たどっても、生の金庫（set・getFor・coreReader を持つもの）に届かない
      const seen = new Set();
      const queue = [ctx];
      while (queue.length) {
        const node = queue.pop();
        if (!node || (typeof node !== 'object' && typeof node !== 'function') || seen.has(node)) continue;
        seen.add(node);
        const keys = Object.getOwnPropertyNames(node);
        for (const bad of ['getFor', 'coreReader', 'bindDeclared', 'attachStore', 'migrateStore']) assert.ok(!keys.includes(bad), 'vault door reachable from ctx: ' + bad);
        assert.notStrictEqual(node, vault, 'vault itself reachable from ctx');
        for (const key of keys) {
          let value;
          try { value = node[key]; } catch (_) { continue; }
          if (typeof value === 'function' && key !== 'constructor') seen.add(value);
          else queue.push(value);
        }
      }
      const folder = path.join(bag.dir, 'logs', 'marust');
      const text = fs.readdirSync(folder).map(function (name) {
        return fs.readFileSync(path.join(folder, name), 'utf8');
      }).join('\n');
      assert.ok(text.indexOf('"action":"set"') !== -1);
      assert.ok(text.indexOf('demo.token') !== -1);
      assert.strictEqual(text.indexOf(secret), -1);
      assert.strictEqual(text.indexOf('other.name'), -1);
      assert.strictEqual(logs.join('\n').indexOf(secret), -1);
      assert.strictEqual(opened.logs.join('\n').indexOf(secret), -1);
      const thrown = openRegistry(bag, root, {
        secrets: {
          get: function () { return { ok: false, error: 'unavailable' }; },
          set: function () { throw new Error('value=' + secret); }
        }
      });
      await thrown.registry.loadAll();
      const again = thrown.registry.getRunning()[0].instance.ctx;
      assert.deepStrictEqual(await again.secrets.set('demo.token', secret), { ok: false, error: 'unavailable' });
      assert.strictEqual(thrown.logs.join('\n').indexOf(secret), -1);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('dataDir is created only for that plugin', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      install(root, 'reader', baseManifest('reader'));
      install(root, 'controller', baseManifest('controller', { subscribes: [], provides: ['ui.panel@1'] }));
      const opened = openRegistry(bag, root);
      await opened.registry.loadAll();
      const reader = opened.registry.getRunning().find((row) => row.id === 'reader').instance.ctx;
      const controller = opened.registry.getRunning().find((row) => row.id === 'controller').instance.ctx;
      const readerDir = path.join(bag.dir, 'data', 'marust', 'plugins', 'reader');
      const controllerDir = path.join(bag.dir, 'data', 'marust', 'plugins', 'controller');
      assert.ok(!fs.existsSync(readerDir));
      assert.ok(!fs.existsSync(controllerDir));
      assert.strictEqual(reader.dataDir, readerDir);
      assert.strictEqual(controller.dataDir, controllerDir);
      assert.ok(fs.existsSync(readerDir));
      assert.ok(fs.existsSync(controllerDir));
      assert.notStrictEqual(reader.dataDir, controller.dataDir);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('v1 ui stays listed and v2 inproc ui starts', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      const v1 = path.join(root, 'oldui');
      writeJson(path.join(v1, 'manifest.json'), {
        id: 'oldui',
        name: 'old',
        version: '0.1.0',
        kind: 'ui',
        capabilities: []
      });
      fs.writeFileSync(path.join(v1, 'index.js'), 'require("fs").writeFileSync(require("path").join(__dirname, "STARTED"), "1");\n');
      install(root, 'newui', baseManifest('newui', { kind: 'ui', subscribes: [], secrets: [], actions: {}, overlays: [] }));
      const opened = openRegistry(bag, root);
      const rows = await opened.registry.loadAll();
      assert.strictEqual(rows.find((row) => row.id === 'oldui').status, 'listed-not-started');
      assert.ok(!fs.existsSync(path.join(v1, 'STARTED')));
      assert.strictEqual(rows.find((row) => row.id === 'newui').status, 'running');
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('overlay publish keeps only allowed scalar fields', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      install(root, 'reader', baseManifest('reader'));
      const opened = openRegistry(bag, root);
      await opened.registry.loadAll();
      const ctx = opened.registry.getRunning()[0].instance.ctx;
      const first = ctx.overlay.publish('clock', {
        title: 'a',
        note: 'x'.repeat(201),
        extra: { z: 1 },
        n: 1,
        flag: false
      });
      assert.deepStrictEqual(first, { ok: true, values: { title: 'a' } });
      assert.deepStrictEqual(opened.registry.overlayHub.getLatest('reader', 'clock'), { title: 'a' });
      const second = ctx.overlay.publish('clock', { title: 'c' });
      assert.deepStrictEqual(second.values, { title: 'c' });
      assert.deepStrictEqual(opened.registry.overlayHub.getLatest('reader', 'clock'), { title: 'c' });
      assert.deepStrictEqual(ctx.overlay.publish('missing', { title: 'a' }), { ok: false, error: 'unknown-overlay' });
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('secret-like overlay field names reject the manifest', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      const dir = path.join(root, 'badfield');
      writeJson(path.join(dir, 'manifest.json'), baseManifest('badfield', {
        overlays: [{ name: 'clock', file: 'overlay/clock.html', fields: ['title', 'apiToken'] }]
      }));
      fs.writeFileSync(path.join(dir, 'index.js'), 'require("fs").writeFileSync(require("path").join(__dirname, "STARTED"), "1");\n');
      const opened = openRegistry(bag, root);
      const rows = await opened.registry.loadAll();
      const row = rows.find((item) => item.id === 'badfield');
      assert.strictEqual(row.status, 'skip');
      assert.strictEqual(row.reason, 'forbidden-overlay-field');
      assert.ok(!fs.existsSync(path.join(dir, 'STARTED')));
      assert.ok(opened.logs.some((line) => line.includes('forbidden-overlay-field')));
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('actions follow the declared read or write permission', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    try {
      install(root, 'reader', baseManifest('reader'));
      const opened = openRegistry(bag, root);
      const api = createApi({});
      await opened.registry.loadAll();
      opened.registry.attachApi(api);
      assert.deepStrictEqual(
        await api.call('plugin.reader.readNote', { note: 'n' }, { permissions: ['read'] }),
        { ok: true, id: 'reader', note: 'n' }
      );
      assert.strictEqual((await api.call('plugin.reader.readNote', {}, { permissions: ['write'] })).error, 'forbidden');
      assert.strictEqual((await api.call('plugin.reader.writeNote', {}, { permissions: ['read'] })).error, 'forbidden');
      assert.strictEqual((await api.call('plugin.reader.writeNote', {}, { permissions: ['read', 'write'] })).ok, true);
      assert.strictEqual((await api.call('plugin.reader.hidden', {})).error, 'unknown-method');
      assert.strictEqual((await api.call('plugin.reader.nope', {})).error, 'unknown-method');
      assert.strictEqual((await opened.registry.reload('reader')).result, 'ok');
      assert.strictEqual((await api.call('plugin.reader.readNote', { note: 'again' }, { permissions: ['read'] })).note, 'again');
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('panel postMessage allows read methods and the plugin own actions', async () => {
    function permissionFor(method) {
      if (method === 'timer.get') return 'read';
      if (method === 'hub.fanout') return 'write';
      if (method === 'engine.emergencyStop') return 'emergency';
      if (method === 'plugin.reader.writeNote') return 'write';
      if (method === 'plugin.other.writeNote') return 'write';
      return '';
    }
    const read = handlePanelCall('reader', { type: 'marust:call', id: '1', method: 'timer.get', params: {} }, permissionFor);
    assert.strictEqual(read.ok, true);
    assert.strictEqual(read.call.params && typeof read.call.params, 'object');
    const own = handlePanelCall('reader', { type: 'marust:call', id: 2, method: 'plugin.reader.writeNote' }, permissionFor);
    assert.strictEqual(own.ok, true);
    assert.strictEqual(own.call.id, 2);
    const other = handlePanelCall('reader', { type: 'marust:call', id: '3', method: 'plugin.other.writeNote' }, permissionFor);
    assert.deepStrictEqual(other.reply, { type: 'marust:result', id: '3', result: { ok: false, error: 'forbidden' } });
    const fanout = handlePanelCall('reader', { type: 'marust:call', id: '4', method: 'hub.fanout', params: {} }, permissionFor);
    assert.strictEqual(fanout.reply.result.error, 'forbidden');
    const emergency = handlePanelCall('reader', { type: 'marust:call', id: '5', method: 'engine.emergencyStop' }, permissionFor);
    assert.strictEqual(emergency.ok, false);
    assert.strictEqual(parsePanelCall({ type: 'nope' }).ok, false);
    assert.strictEqual(parsePanelCall({ type: 'marust:call', id: '', method: 'timer.get' }).error, 'bad-id');
    assert.deepStrictEqual(panelEventMessage(['session.*'], 'session.started', { title: 'a' }), {
      type: 'marust:event',
      name: 'session.started',
      payload: { title: 'a' }
    });
    assert.strictEqual(panelEventMessage(['session.*'], 'stream.started', { title: 'b' }), null);
  });

  await test('gateway serves plugin ui and overlay inside the plugin only', async () => {
    const bag = tempCore();
    const root = path.join(bag.dir, 'plugins');
    const openedReqs = [];
    let server = null;
    try {
      fs.cpSync(path.join(__dirname, '..', 'plugins-author', 'sample-v2'), path.join(root, 'sample-v2'), { recursive: true });
      fs.writeFileSync(path.join(root, 'sample-v2', 'ui', 'note.txt'), 'secret-text');
      fs.writeFileSync(path.join(root, 'sample-v2', 'secret.json'), '{"secret":true}');
      install(root, 'otherplug', baseManifest('otherplug'));
      fs.writeFileSync(path.join(root, 'otherplug', 'ui', 'secret.html'), 'other-secret');
      const badDir = path.join(root, 'badfield');
      writeJson(path.join(badDir, 'manifest.json'), baseManifest('badfield', {
        overlays: [{ name: 'clock', file: 'overlay/clock.html', fields: ['streamKey'] }]
      }));
      fs.writeFileSync(path.join(badDir, 'index.js'), 'require("fs").writeFileSync(require("path").join(__dirname, "STARTED"), "1");\n');
      const opened = openRegistry(bag, root);
      await opened.registry.loadAll();
      const sample = opened.registry.getRunning().find((row) => row.id === 'sample-v2');
      assert.strictEqual(sample.status, 'running');
      assert.strictEqual(sample.ctx.mode(), 'legacy');
      const started = JSON.parse(fs.readFileSync(path.join(sample.ctx.dataDir, 'started.json'), 'utf8'));
      assert.strictEqual(started.id, 'sample-v2');
      assert.strictEqual(started.mode, 'legacy');
      assert.ok(!fs.existsSync(path.join(badDir, 'STARTED')));
      const receiver = createCaptureReceiver({
        core: {
          STATE_DIR: bag.dir,
          COOKIES_DIR: path.join(bag.dir, 'cookies'),
          SERVICES_DIR: path.join(bag.dir, 'services'),
          atomicWriteJsonSync: bag.core.atomicWriteJsonSync
        }
      });
      const gateway = createGateway({
        core: bag.core,
        receiver: receiver,
        plugins: opened.registry,
        overlayHub: opened.registry.overlayHub,
        uiRoot: path.join(__dirname, '..', 'ui')
      });
      server = await gateway.listen(0);
      const port = server.address().port;
      const evil = await request(port, 'GET', '/overlay/sample-v2/clock', { Host: 'evil.example' });
      assert.strictEqual(evil.status, 421);
      const panel = await request(port, 'GET', '/plugins/sample-v2/ui/panel.html');
      assert.strictEqual(panel.status, 200);
      assert.strictEqual(panel.headers['content-security-policy'], PANEL_CSP);
      assert.ok(panel.body.includes('panel.js'));
      const script = await request(port, 'GET', '/plugins/sample-v2/ui/panel.js');
      assert.strictEqual(script.status, 200);
      assert.ok(script.body.includes('marust:call'));
      const overlay = await request(port, 'GET', '/overlay/sample-v2/clock');
      assert.strictEqual(overlay.status, 200);
      assert.strictEqual(overlay.headers['content-security-policy'], OVERLAY_CSP);
      assert.ok(overlay.body.includes('EventSource'));
      assert.strictEqual((await request(port, 'GET', '/overlay/timer')).status, 404);
      assert.strictEqual((await request(port, 'GET', '/plugins/sample-v2/ui/note.txt')).status, 404);
      assert.strictEqual((await request(port, 'GET', '/plugins/sample-v2/ui/../secret.json')).status, 404);
      assert.strictEqual((await request(port, 'GET', '/plugins/sample-v2/ui/%2e%2e%2fsecret.json')).status, 404);
      assert.strictEqual((await request(port, 'GET', '/plugins/sample-v2/ui/%2e%2e%2f%2e%2e%2fotherplug%2fui%2fsecret.html')).status, 404);
      const encoded = await request(port, 'GET', '/plugins/sample-v2/ui/%2e%2e/secret.json');
      assert.strictEqual(encoded.status, 404);
      assert.strictEqual((await request(port, 'GET', '/plugins/otherplug/ui/secret.html')).status, 200);
      assert.strictEqual((await request(port, 'GET', '/overlay/badfield/clock')).status, 404);
      assert.strictEqual((await request(port, 'GET', '/plugins/missing/ui/panel.html')).status, 404);

      sample.ctx.overlay.publish('clock', {
        title: 'こんにちは',
        note: 'n',
        password: 'nope',
        extra: { a: 1 },
        big: 'y'.repeat(201)
      });
      const first = await openSse(port, '/overlay/sample-v2/clock/events');
      openedReqs.push(first);
      await waitFor(() => first.events.length >= 1, 1000);
      assert.deepStrictEqual(first.events[0], { title: 'こんにちは', note: 'n' });
      sample.ctx.overlay.publish('clock', { title: '次' });
      await waitFor(() => first.events.length >= 2, 1000);
      assert.deepStrictEqual(first.events[1], { title: '次' });

      const more = [];
      for (let i = 0; i < 19; i += 1) {
        const row = await openSse(port, '/overlay/sample-v2/clock/events');
        more.push(row);
        openedReqs.push(row);
        assert.strictEqual(row.status, 200);
      }
      const blocked = await request(port, 'GET', '/overlay/sample-v2/clock/events');
      assert.strictEqual(blocked.status, 429);
      assert.strictEqual(JSON.parse(blocked.body).error, 'too-many');
      more[0].req.destroy();
      await waitFor(() => true, 50);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const after = await openSse(port, '/overlay/sample-v2/clock/events');
      openedReqs.push(after);
      assert.strictEqual(after.status, 200);
    } finally {
      for (const row of openedReqs) {
        try { row.req.destroy(); } catch (_) { /* already closed */ }
      }
      if (server) await new Promise((resolve) => server.close(resolve));
      rimraf(bag.dir);
    }
  });

  if (failed) {
    console.error('[marust] w0 plugin api tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] w0 plugin api tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
