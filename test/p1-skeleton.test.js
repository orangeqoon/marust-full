'use strict';

const C = require('./_community');
require('./_ui-inline');
const { hubSource } = require('./_ui-source');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, defaultTimeoutMs, redact } = require('../host/core/safe-runner');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { authorModeSource } = require('./helpers/author-modes');
const { createOrchestrator } = require('./_orch');
const { createCore, PATHS_JS } = require('../host/core/core-bridge');
const { createCaptureReceiver, productPort, assertBindPort, evaluateAccess } = require('../host/layer1/capture-receiver');
const { createObsConnection } = require('../host/core/engine/obs-connection');
const { coerceFanoutInput } = require('../host/layer1/fanout-gate');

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

function isolatedCore(stateRoot) {
  return Object.assign({}, core, {
    STATE_DIR: stateRoot,
    DATA_DIR: path.join(stateRoot, 'data')
  });
}

async function stopRegistry(registry) {
  const running = registry.getRunning();
  for (const rec of running) {
    if (!rec.instance) continue;
    await run(rec.instance, 'destroy', [rec.ctx], { logger() {} });
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

function siteManifest(id, extra) {
  return Object.assign({
    id,
    name: id,
    version: '0.0.1',
    main: 'index.js',
    kind: 'site',
    capabilities: ['title'],
    fanout: { requires: 'title', method: 'updateTitle' }
  }, extra || {});
}

// 外から入れたもの（external）は v2 だけ受ける（★2 M8 の決定 (i)）。外部の見本は v2 の形にする。
const EXTERNAL_V2 = { manifestVersion: 2, runtime: 'inproc' };

function pluginSource(body) {
  return `'use strict';\n${body}\n`;
}

async function waitUntil(pred, ms) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('wait timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// 本物の state/（実際のモードのファイルなど）を読まないよう、一時フォルダに向ける。
const realCore = createCore();
const isolatedState = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-p1-state-'));
const core = Object.assign({}, realCore, {
  via: 'scripts_core',
  legacyRoutes: true,
  STATE_DIR: isolatedState,
  COOKIES_DIR: path.join(isolatedState, 'cookies'),
  SERVICES_DIR: path.join(isolatedState, 'services'),
  DATA_DIR: path.join(isolatedState, 'data')
});

async function main() {
  await test('default timeout is 8000', async () => {
    const prev = process.env.MARUST_PLUGIN_TIMEOUT_MS;
    delete process.env.MARUST_PLUGIN_TIMEOUT_MS;
    assert.strictEqual(defaultTimeoutMs(), 8000);
    process.env.MARUST_PLUGIN_TIMEOUT_MS = '999';
    assert.strictEqual(defaultTimeoutMs(), 8000);
    process.env.MARUST_PLUGIN_TIMEOUT_MS = '60001';
    assert.strictEqual(defaultTimeoutMs(), 8000);
    process.env.MARUST_PLUGIN_TIMEOUT_MS = '1500';
    assert.strictEqual(defaultTimeoutMs(), 1500);
    if (prev == null) delete process.env.MARUST_PLUGIN_TIMEOUT_MS;
    else process.env.MARUST_PLUGIN_TIMEOUT_MS = prev;
  });

  await test('redacts token in error message', async () => {
    const logs = [];
    const out = await run({
      boom() {
        throw new Error('token=abc');
      }
    }, 'boom', [], {
      logger: (level, message) => logs.push(String(message))
    });
    assert.strictEqual(out.result, 'error');
    assert.strictEqual(out.message, 'token=***');
    assert.ok(!logs.join('\n').includes('abc'));
    assert.ok(!out.message.includes('abc'));
  });

  await test('timeout does not block a sibling call', async () => {
    const hang = { go() { return new Promise(() => {}); } };
    const okp = { go() { return 'yes'; } };
    const [a, b] = await Promise.all([
      run(hang, 'go', [], { timeoutMs: 40, logger() {} }),
      run(okp, 'go', [], { timeoutMs: 40, logger() {} })
    ]);
    assert.strictEqual(a.result, 'timeout');
    assert.strictEqual(b.result, 'ok');
    assert.strictEqual(b.value, 'yes');
  });

  await test('runner does not throw on sync exception', async () => {
    const out = await run({ go() { throw new Error('plain'); } }, 'go', [], { logger() {} });
    assert.strictEqual(out.result, 'error');
    assert.strictEqual(out.message, 'plain');
  });

  await test('shipped plugins: sample accepted, timer running', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-p1-ship-'));
    const registry = createRegistry({
      core: isolatedCore(stateRoot),
      appRoot: path.join(__dirname, '..'),
      externalRoot: path.join(os.tmpdir(), 'marust-absent-' + process.pid),
      logger() {}
    });
    try {
      const rows = registry.discover();
      const sample = rows.find((row) => row.id === 'sample');
      const timer = rows.find((row) => row.id === 'timer');
      const gcal = rows.find((row) => row.id === 'gcal');
      const twitch = rows.find((row) => row.id === 'twitch');
      assert.ok(sample);
      assert.strictEqual(sample.source, 'set');
      assert.strictEqual(sample.status, 'accepted');
      assert.ok(timer);
      assert.strictEqual(timer.status, 'accepted');
      assert.strictEqual(timer.manifest.manifestVersion, 2);
      assert.strictEqual(timer.manifest.runtime, 'inproc');
      assert.ok(gcal);
      assert.strictEqual(gcal.status, 'accepted');
      assert.strictEqual(gcal.manifest.defaultMode, 'legacy');
      assert.ok(twitch);
      assert.strictEqual(twitch.source, 'set');
      assert.strictEqual(twitch.status, 'accepted');
      assert.strictEqual(twitch.manifest.kind, 'site');
      assert.strictEqual(twitch.manifest.fanout.method, 'updateStream');
      const siteIds = ['twitch', 'youtube', 'kick', 'kukulu', 'twitcasting', 'niconico', 'fc2', 'picarto', 'rumble', 'soop'];
      for (const id of siteIds) {
        const row = rows.find((item) => item.id === id);
        assert.ok(row, id);
        assert.strictEqual(row.source, 'set', id);
        assert.strictEqual(row.status, 'accepted', id);
        assert.strictEqual(row.manifest.kind, 'site', id);
        assert.ok(row.manifest.fanout && row.manifest.fanout.method, id);
      }
      await registry.loadAll();
      const after = registry.snapshot();
      assert.strictEqual(after.find((row) => row.id === 'timer').status, 'running');
      assert.strictEqual(after.find((row) => row.id === 'gcal').status, 'running');
      assert.strictEqual(after.find((row) => row.id === 'sample').status, 'running');
      assert.strictEqual(after.find((row) => row.id === 'twitch').status, 'running');
      for (const id of ['youtube', 'kick', 'kukulu', 'twitcasting', 'niconico', 'fc2', 'picarto', 'rumble', 'soop']) {
        assert.strictEqual(after.find((row) => row.id === id).status, 'running', id);
      }
      const timerMain = path.join(C.dir('timer'), 'index.js');
      assert.ok(require.cache[require.resolve(timerMain)]);
    } finally {
      await stopRegistry(registry);
      rimraf(stateRoot);
    }
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-p1-'));
  try {
    const builtin = path.join(tmp, 'plugins');
    const external = path.join(tmp, 'external');
    const sharedPath = path.join(tmp, 'shared.js');
    fs.writeFileSync(sharedPath, 'module.exports = { mark: null, n: 0, bump() { this.n += 1; return this.n; } };\n');

    writeJson(path.join(builtin, 'alpha', 'manifest.json'), siteManifest('alpha', {
      capabilities: ['title', 'category'],
      fanout: { requires: 'title-or-category', method: 'updateStream' }
    }));
    fs.writeFileSync(path.join(builtin, 'alpha', 'index.js'), pluginSource(
      `const shared = require(${JSON.stringify(sharedPath)});
       module.exports = {
         load() {},
         start() { shared.bump(); },
         stop() {},
         destroy() {},
         isConfigured() { return true; },
         health() { return { ok: true, detail: 'alpha' }; },
         updateStream(title, category, meta) {
           if (meta && meta.dryRun) return { dryRun: true };
           return { ok: true, title, category };
         }
       };`
    ));

    writeJson(path.join(builtin, 'titleonly', 'manifest.json'), siteManifest('titleonly'));
    fs.writeFileSync(path.join(builtin, 'titleonly', 'index.js'), pluginSource(
      `let calls = 0;
       module.exports = {
         load() {}, start() {}, stop() {}, destroy() {},
         isConfigured() { return true; },
         health() { return { ok: true, detail: 'titleonly' }; },
         updateTitle() { calls += 1; return { ok: true }; },
         getCalls() { return calls; }
       };`
    ));

    writeJson(path.join(builtin, 'sleepy', 'manifest.json'), siteManifest('sleepy', {
      capabilities: ['title', 'obs-start'],
      fanout: { requires: 'title', method: 'updateTitle' }
    }));
    fs.writeFileSync(path.join(builtin, 'sleepy', 'index.js'), pluginSource(
      `module.exports = {
         load() {}, start() {}, stop() {},
         destroy() { return new Promise(() => {}); },
         isConfigured() { return true; },
         health() { return { ok: true, detail: 'sleepy' }; },
         updateTitle() { return { ok: true }; },
         onObsEvent() { return { ok: true }; }
       };`
    ));

    writeJson(path.join(builtin, 'panel', 'manifest.json'), {
      id: 'panel',
      name: 'panel',
      version: '0.0.1',
      kind: 'ui',
      capabilities: []
    });
    fs.writeFileSync(path.join(builtin, 'panel', 'index.js'), 'throw new Error("ui-must-not-load");\n');

    fs.mkdirSync(path.join(builtin, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(builtin, 'broken', 'manifest.json'), '{');

    writeJson(path.join(external, 'alpha', 'manifest.json'), siteManifest('alpha', EXTERNAL_V2));
    fs.writeFileSync(path.join(external, 'alpha', 'index.js'), pluginSource(
      `require('fs').writeFileSync(${JSON.stringify(path.join(external, 'alpha', 'LOADED'))}, '1');
       module.exports = {};`
    ));

    writeJson(path.join(external, 'epsilon', 'manifest.json'), siteManifest('epsilon', EXTERNAL_V2));
    fs.writeFileSync(path.join(external, 'epsilon', 'index.js'), pluginSource(
      `module.exports = {
         load() {}, start() {}, stop() {}, destroy() {},
         isConfigured() { return false; },
         health() { return { ok: true, detail: 'v1' }; },
         updateTitle() { return { ok: true }; }
       };`
    ));

    function runFast(plugin, methodName, args, options) {
      return run(plugin, methodName, args, Object.assign({}, options, { timeoutMs: 40 }));
    }

    const registry = createRegistry({
      core,
      appRoot: tmp,
      builtinRoot: builtin,
      externalRoot: external,
      logger() {},
      run: runFast,
      // 外から入れたものは legacy のあいだ読み込まない。この試験の外部の見本は動かして確かめるので live にする。
      modeFor: (id) => (id === 'epsilon' ? 'live' : 'legacy')
    });

    await test('discover isolates bad json, skips ui, builtin wins id', async () => {
      const rows = registry.discover();
      assert.ok(rows.some((row) => row.id === 'alpha' && row.source === 'set' && row.status === 'accepted'));
      assert.ok(rows.some((row) => row.id === 'broken' && row.reason === 'invalid-json'));
      assert.ok(rows.some((row) => row.id === 'panel' && row.status === 'listed-not-started'));
      const collision = rows.find((row) => row.source === 'user' && row.id === 'alpha');
      assert.ok(collision);
      assert.strictEqual(collision.reason, 'id-collision-skipped');
      assert.ok(rows.some((row) => row.id === 'titleonly' && row.status === 'accepted'));
      assert.ok(rows.some((row) => row.id === 'epsilon' && row.source === 'user'));
    });

    await test('loadAll starts neighbors when one manifest is bad', async () => {
      await registry.loadAll();
      const rows = registry.snapshot();
      assert.strictEqual(rows.find((row) => row.id === 'alpha' && row.source === 'set').status, 'running');
      assert.strictEqual(rows.find((row) => row.id === 'panel').status, 'listed-not-started');
      assert.ok(!fs.existsSync(path.join(external, 'alpha', 'LOADED')));
      assert.ok(!require.cache[path.join(builtin, 'panel', 'index.js')]);
    });

    const orch = createOrchestrator({
      registry,
      core,
      modeSource: authorModeSource(core, { readMode: () => 'orchestrator' }),
      logger() {},
      run: runFast
    });

    await test('title gate and single updateStream', async () => {
      // 外から入れたもの（epsilon）は全体の既定・fanout ファイルに従わない。人が個別に live にしたときだけ動く。
      const modesFile = path.join(core.SERVICES_DIR, 'marust-modes.json');
      fs.mkdirSync(core.SERVICES_DIR, { recursive: true });
      fs.writeFileSync(modesFile, JSON.stringify({ plugins: { epsilon: 'live' } }));
      try {
      const titleOnly = require(path.join(builtin, 'titleonly', 'index.js'));
      const before = titleOnly.getCalls();
      const empty = await orch.fanout({ title: '', category: 'games', source: 'timer-ui', dryRun: false });
      const titleSkip = empty.find((row) => row.id === 'titleonly');
      assert.strictEqual(titleSkip.message, 'needs-title');
      assert.strictEqual(titleOnly.getCalls(), before);
      const both = await orch.fanout({ title: 'hello', category: 'games', source: 'timer-ui', dryRun: false });
      assert.strictEqual(both.find((row) => row.id === 'titleonly').result, 'ok');
      assert.strictEqual(titleOnly.getCalls(), before + 1);
      assert.strictEqual(both.find((row) => row.id === 'alpha').result, 'ok');
      const nico = both.find((row) => row.id === 'epsilon');
      assert.strictEqual(nico.message, 'not-configured');
      } finally { fs.rmSync(modesFile, { force: true }); }
    });

    await test('shadow dry-run does not take the live branch', async () => {
      let live = 0;
      const plugin = {
        isConfigured() { return true; },
        updateStream(title, category, meta) {
          if (meta && meta.dryRun) return { dryRun: true };
          live += 1;
          return { ok: true };
        }
      };
      const shadow = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [{
            id: 'alpha',
            manifest: {
              capabilities: ['title', 'category'],
              fanout: { requires: 'title-or-category', method: 'updateStream' }
            },
            instance: plugin
          }]
        },
        core,
        modeSource: authorModeSource(core, { readMode: () => 'shadow' }),
        logger() {},
        run: runFast
      });
      const rows = await shadow.fanout({ title: 't', category: 'c', source: 'timer-ui', dryRun: false });
      assert.strictEqual(rows[0].result, 'ok');
      assert.strictEqual(live, 0);
    });

    await test('legacy does not call plugins', async () => {
      let live = 0;
      const legacy = createOrchestrator({
        registry: {
          isLoaded: () => false,
          loadAll: async () => { throw new Error('should-not-load'); },
          getRunning: () => []
        },
        core,
        modeSource: authorModeSource(core, { readMode: () => 'legacy' }),
        logger() {}
      });
      const rows = await legacy.fanout({ title: 't', category: 'c', source: 'timer-ui' });
      assert.strictEqual(rows[0].message, 'legacy-mode');
      assert.strictEqual(live, 0);
      const obs = await legacy.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING', title: 't' });
      assert.strictEqual(obs[0].message, 'legacy-mode');
    });

    await test('per-plugin queue keeps only the latest pending intent', async () => {
      let calls = 0;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const plugin = {
        isConfigured() { return true; },
        updateStream() {
          calls += 1;
          if (calls === 1) return gate.then(() => ({ ok: true, n: 1 }));
          return { ok: true, n: calls };
        }
      };
      const queued = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [{
            id: 'alpha',
            manifest: {
              capabilities: ['title'],
              fanout: { requires: 'title', method: 'updateStream' }
            },
            instance: plugin
          }]
        },
        core,
        modeSource: authorModeSource(core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: (plugin, method, args, options) => run(plugin, method, args, Object.assign({}, options, { timeoutMs: 2000 }))
      });
      const first = queued.fanout({ title: 'one', category: '', source: 'timer-ui', dryRun: false });
      await waitUntil(() => calls === 1, 1000);
      const second = queued.fanout({ title: 'two', category: '', source: 'timer-ui', dryRun: false });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const third = queued.fanout({ title: 'three', category: '', source: 'timer-ui', dryRun: false });
      await new Promise((resolve) => setTimeout(resolve, 20)); // 3 回目が列に並ぶまで（isConfigured を挟むので前より少し遅い）
      release();
      const [a, b, c] = await Promise.all([first, second, third]);
      assert.strictEqual(a[0].result, 'ok');
      assert.strictEqual(b[0].message, 'superseded');
      assert.strictEqual(c[0].result, 'ok');
      assert.strictEqual(calls, 2);
    });

    await test('reload swaps external body and keeps outside cache', async () => {
      const shared = require(sharedPath);
      shared.mark = 'keep';
      const before = shared.n;
      assert.ok(before >= 1);
      fs.writeFileSync(path.join(external, 'epsilon', 'index.js'), pluginSource(
        `module.exports = {
           load() {}, start() {}, stop() {}, destroy() {},
           isConfigured() { return false; },
           health() { return { ok: true, detail: 'v2' }; },
           updateTitle() { return { ok: true }; }
         };`
      ));
      const reloaded = await registry.reload('epsilon');
      assert.strictEqual(reloaded.result, 'ok');
      const eps = require(path.join(external, 'epsilon', 'index.js'));
      assert.strictEqual(eps.health().detail, 'v2');
      assert.strictEqual(require(sharedPath).mark, 'keep');
      assert.strictEqual(require(sharedPath).n, before);
    });

    await test('destroy timeout does not block another reload', async () => {
      const started = Date.now();
      const results = await registry.reloadAll();
      const elapsed = Date.now() - started;
      assert.ok(results.some((row) => row.id === 'alpha'));
      assert.ok(results.some((row) => row.id === 'sleepy'));
      assert.ok(elapsed < 2000, 'elapsed ' + elapsed);
    });
  } finally {
    rimraf(tmp);
  }

  await test('shadow dry-run covers all site plugins and makes zero network calls', async () => {
    const https = require('https');
    const http = require('http');
    const childProcess = require('child_process');
    let netCalls = 0;
    const wrap = (obj, key) => {
      const orig = obj[key];
      obj[key] = function patchedNetwork() {
        netCalls += 1;
        throw new Error('network-forbidden-in-marust-test');
      };
      return () => { obj[key] = orig; };
    };
    const restore = [
      wrap(https, 'request'),
      wrap(http, 'request'),
      wrap(https, 'get'),
      wrap(http, 'get'),
      wrap(childProcess, 'spawn'),
      wrap(childProcess, 'execFile'),
      wrap(childProcess, 'exec')
    ];
    if (typeof global.fetch === 'function') {
      const origFetch = global.fetch;
      global.fetch = function patchedFetch() {
        netCalls += 1;
        throw new Error('network-forbidden-in-marust-test');
      };
      restore.push(() => { global.fetch = origFetch; });
    }
    try {
      for (const key of Object.keys(require.cache)) {
        if (key.includes('NeonTimerApp') || key.includes(path.sep + 'plugins' + path.sep) || key.includes(path.sep + 'plugins-author' + path.sep)) {
          delete require.cache[key];
        }
      }
      const siteIds = ['twitch', 'youtube', 'kick', 'kukulu', 'twitcasting', 'niconico', 'fc2', 'picarto', 'rumble', 'soop'];
      for (const id of siteIds) {
        const pluginPath = path.join(__dirname, '..', 'plugins-author', id, 'index.js');
        const source = fs.readFileSync(pluginPath, 'utf8');
        assert.ok(source.includes("require('../_neon-vendor/"), id);
        const methodName = source.includes('updateStream(title, category, meta)') ? 'updateStream' : 'updateTitle';
        const methodAt = source.indexOf(methodName + '(');
        const dryAt = source.indexOf('dryRun === true', methodAt);
        const liveAt = source.indexOf('getSite()', dryAt);
        assert.ok(methodAt >= 0 && dryAt > methodAt && liveAt > dryAt, id + ' dryRun before live');
        const plugin = require(pluginPath);
        plugin.isConfigured();
        const direct = methodName === 'updateStream'
          ? await plugin.updateStream('marust-dry', 'Just Chatting', { dryRun: true, source: 'test' })
          : await plugin.updateTitle('marust-dry', { dryRun: true, source: 'test' });
        assert.deepStrictEqual(direct, { dryRun: true }, id);
      }
      assert.strictEqual(netCalls, 0);

      const registry = createRegistry({
        core,
        appRoot: path.join(__dirname, '..'),
        externalRoot: path.join(os.tmpdir(), 'marust-absent-sites-' + process.pid),
        logger() {}
      });
      await registry.loadAll();
      const shadow = createOrchestrator({
        registry,
        core,
        modeSource: authorModeSource(core, { readMode: () => 'shadow' }),
        logger() {}
      });
      const rows = await shadow.fanout({
        title: 'marust-shadow',
        category: 'Just Chatting',
        source: 'timer-ui',
        dryRun: false
      });
      const expected = ['sample'].concat(siteIds);
      for (const id of expected) {
        const row = rows.find((item) => item.id === id);
        assert.ok(row, id);
        if (row.message === 'not-configured') {
          assert.strictEqual(row.result, 'skip', id);
        } else {
          assert.strictEqual(row.result, 'ok', id);
        }
        const running = registry.getRunning().find((item) => item.id === id);
        assert.ok(running && running.instance, id);
        const again = running.manifest.fanout.method === 'updateStream'
          ? await running.instance.updateStream('x', 'y', { dryRun: true, mode: 'shadow' })
          : await running.instance.updateTitle('x', { dryRun: true, mode: 'shadow' });
        assert.deepStrictEqual(again, { dryRun: true }, id);
      }
      assert.strictEqual(netCalls, 0);
    } finally {
      for (const undo of restore) undo();
    }
  });

  await test('sources do not hardcode the repo drive path', async () => {
    const files = [
      'main.js',
      'electron-main.js',
      'ui/preload.js',
      'ui/hub.html',
      'host/core/safe-runner.js',
      'host/core/core-bridge.js',
      'host/layer1/plugin-registry.js',
      'host/layer1/orchestrator.js',
      'host/layer1/capture-receiver.js',
      'host/core/engine/obs-connection.js',
      'host/layer1/api.js',
      'host/core/engine/emergency-button.js',
      'host/core/engine/index.js',
      'host/core/engine/obs-local.js',
      'plugins-author/sample/index.js',
      '../marust-plugins/plugins/timer/index.js',
      'plugins-author/twitch/index.js',
      'plugins-author/twitch/manifest.json',
      'plugins-author/youtube/index.js',
      'plugins-author/youtube/manifest.json',
      'plugins-author/kick/index.js',
      'plugins-author/kick/manifest.json',
      'plugins-author/kukulu/index.js',
      'plugins-author/kukulu/manifest.json',
      'plugins-author/twitcasting/index.js',
      'plugins-author/twitcasting/manifest.json',
      'plugins-author/niconico/index.js',
      'plugins-author/niconico/manifest.json',
      'plugins-author/fc2/index.js',
      'plugins-author/fc2/manifest.json',
      'plugins-author/picarto/index.js',
      'plugins-author/picarto/manifest.json',
      'plugins-author/rumble/index.js',
      'plugins-author/rumble/manifest.json',
      'plugins-author/soop/index.js',
      'plugins-author/soop/manifest.json',
      'test/p1-skeleton.test.js',
      'README.md'
    ];
    const re = /[a-z]:\\scripts/i;
    for (const rel of files) {
      const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.ok(!re.test(text), rel);
    }
    assert.ok(PATHS_JS.endsWith(path.join('scripts_core', 'js', 'paths.js')));
    assert.ok(fs.existsSync(PATHS_JS));
  });

  await test('registry timer replaces the hub timer panel', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-p1-timer-'));
    const registry = createRegistry({
      core: isolatedCore(stateRoot),
      appRoot: path.join(__dirname, '..'),
      externalRoot: path.join(stateRoot, 'absent'),
      logger() {}
    });
    try {
      await registry.loadAll();
      const timer = registry.getRunning().find((row) => row.id === 'timer');
      assert.ok(timer);
      const state = timer.instance.actions.getState({}, timer.ctx);
      assert.strictEqual(state.ok, true);
      assert.strictEqual(state.mode, 'countdown');
      assert.strictEqual(state.running, false);
      assert.strictEqual(state.durationSec, 300);
      assert.strictEqual(typeof state.display, 'string');
      assert.strictEqual(state.displayMs, undefined);
      assert.strictEqual(state.persisted, undefined);
      assert.strictEqual(typeof timer.instance.actions.stop, 'function');
      assert.strictEqual(typeof timer.instance.actions.start, 'function');
      assert.strictEqual(timer.instance.actions.pause, undefined);
      const timerMain = path.join(C.dir('timer'), 'index.js');
      const timerSrc = fs.readFileSync(timerMain, 'utf8');
      const hub = require('./_ui-source').shellDocument() + '\n' + hubSource();
      const apiSrc = require('./_api-source').read();
      const electronMain = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
      const preload = fs.readFileSync(path.join(__dirname, '..', 'ui', 'preload.js'), 'utf8');
      assert.ok(!hub.includes('id="timer-panel"'));
      assert.ok(!hub.includes('timer.command'));
      assert.ok(!hub.includes('timer.get'));
      assert.ok(hub.includes('createPluginHost'));
      assert.ok(!apiSrc.includes('timer.command'));
      assert.ok(!apiSrc.includes("'timer.get'"));
      assert.ok(!apiSrc.includes('"timer.get"'));
      assert.ok(!electronMain.includes('createTimer'));
      assert.ok(!electronMain.includes('timerCommand'));
      assert.ok(!electronMain.includes('saveTimerSettings'));
      assert.ok(!electronMain.includes('applySavedTimer'));
      assert.ok(!electronMain.includes('listen(18766'));
      for (const text of [timerSrc, hub, electronMain, preload]) {
        assert.ok(!text.includes('user_data.json'), 'user_data');
        assert.ok(!text.includes('neon_timer_user_data'), 'neon timer data');
      }
      const manifest = JSON.parse(fs.readFileSync(path.join(C.dir('timer'), 'manifest.json'), 'utf8'));
      assert.strictEqual(manifest.kind, 'ui');
      assert.strictEqual(manifest.id, 'timer');
      assert.strictEqual(manifest.manifestVersion, 2);
      assert.strictEqual(manifest.runtime, 'inproc');
    } finally {
      await stopRegistry(registry);
      rimraf(stateRoot);
    }
  });

  await test('receiver stays on loopback 18770 and does not touch neon files', async () => {
    const http = require('http');
    assert.strictEqual(productPort(undefined), 18770);
    assert.strictEqual(productPort(''), 18770);
    assert.strictEqual(productPort('18770'), 18770);
    assert.throws(() => productPort('18766'), /18770/);
    assert.throws(() => productPort('18768'), /18770/);
    assert.throws(() => assertBindPort(18766), /18766/);

    const fanoutFile = path.join(core.STATE_DIR, 'services', 'marust-fanout.json');
    const liveFiles = [
      path.join(core.COOKIES_DIR, 'soop-cookies.json'),
      path.join(core.COOKIES_DIR, 'rumble-cookies.json'),
      path.join(core.SERVICES_DIR, 'soop-config.json'),
      path.join(core.SERVICES_DIR, 'soop_captured.json'),
      path.join(core.SERVICES_DIR, 'rumble-config.json'),
      path.join(core.DATA_DIR, 'neon_timer_user_data.json')
    ].filter((file) => fs.existsSync(file));
    const before = new Map(liveFiles.map((file) => [file, fs.statSync(file).mtimeMs]));
    assert.ok(!fs.existsSync(fanoutFile));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-recv-'));
    const fake = {
      via: 'scripts_core',
      STATE_DIR: tmp,
      COOKIES_DIR: path.join(tmp, 'cookies'),
      SERVICES_DIR: path.join(tmp, 'services'),
      DATA_DIR: path.join(tmp, 'data'),
      atomicWriteJsonSync: core.atomicWriteJsonSync
    };
    const receiver = createCaptureReceiver({ core: fake, onStatus: async () => ({ name: 'marust', receiver: true }) });
    const { createGateway } = require('../host/layer1/gateway');
    const gateway = createGateway({ core: fake, receiver, onStatus: async () => ({ name: 'marust', receiver: true }) });
    assert.throws(() => gateway.listen(18766), /18766/);
    const denied = receiver.evaluateAccess({ socket: { remoteAddress: '203.0.113.8' }, headers: {} });
    assert.strictEqual(denied.allow, false);
    const server = await gateway.listen(0);
    const addr = server.address();
    assert.strictEqual(addr.address, '127.0.0.1');
    const logs = [];
    const orig = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    function request(method, urlPath, body, headers) {
      return new Promise((resolve, reject) => {
        const payload = body == null ? null : JSON.stringify(body);
        const req = http.request({
          host: '127.0.0.1',
          port: addr.port,
          path: urlPath,
          method,
          headers: Object.assign({ Host: '127.0.0.1:18770' }, headers || {}, payload == null ? {} : {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
          })
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8')
          }));
        });
        req.on('error', reject);
        if (payload == null) req.end();
        else req.end(payload);
      });
    }
    try {
      const health = await request('GET', '/health');
      assert.strictEqual(health.status, 200);
      assert.strictEqual(JSON.parse(health.body).name, 'marust');
      // 旧い平文の受け口は無い。どのルートも 404 で、何も書かれない（拡張は /ext/* だけ）
      const evil = await request('POST', '/soop_auth', { cookies: { example: 'not-a-secret' } }, { origin: 'https://evil.example' });
      assert.ok(evil.status === 403 || evil.status === 404);
      for (const route of ['/soop_auth', '/api/rumble_cookies', '/twitch_auth', '/api/soop_capture', '/api/rumble_capture']) {
        const res = await request('POST', route, { cookies: { example: 'not-a-secret' }, url: 'https://example.invalid/x' });
        assert.strictEqual(res.status, 404, route);
      }
      assert.ok(!fs.existsSync(path.join(fake.COOKIES_DIR, 'marust')));
      assert.ok(!fs.existsSync(path.join(fake.SERVICES_DIR, 'marust')));
      const joined = logs.join('\n');
      assert.ok(!joined.includes('not-a-secret'));
      assert.ok(!joined.includes('a=b'));
      const src = fs.readFileSync(path.join(__dirname, '..', 'host', 'layer1', 'capture-receiver.js'), 'utf8');
      const gatewaySrc = require('./_gateway-source').read();
      assert.ok(gatewaySrc.includes("listen(n, '127.0.0.1'"));
      assert.ok(!src.includes('updateTitle'));
      assert.ok(!src.includes('updateStream'));
      assert.ok(!src.includes('listen(18766'));
    } finally {
      console.log = orig;
      await new Promise((resolve) => server.close(resolve));
      rimraf(tmp);
    }

    for (const file of liveFiles) {
      assert.strictEqual(fs.statSync(file).mtimeMs, before.get(file), file);
    }
    assert.ok(!fs.existsSync(fanoutFile));
    assert.ok(!fs.existsSync(path.join(core.COOKIES_DIR, 'marust')));
    assert.ok(!fs.existsSync(path.join(core.SERVICES_DIR, 'marust')));
  });

  await test('electron-main does not touch the timer settings or neon user data (the timer plugin owns its settings)', async () => {
    const electronMain = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.ok(!electronMain.includes('saveTimerSettings'));
    assert.ok(!electronMain.includes('loadTimerSettings'));
    assert.ok(electronMain.includes('createCaptureReceiver'));
    assert.ok(!electronMain.includes('user_data.json'));
    assert.ok(!electronMain.includes('neon_timer_user_data'));
    assert.ok(pkg.scripts.build.includes('--out=dist'));
    assert.ok(pkg.scripts.build.includes('marust'));
    assert.ok(pkg.scripts.build.includes('--executable-name=marust'));
    assert.ok(!pkg.scripts.build.includes('NeonTimer'));
  });

  await test('origin hostname must match exactly', async () => {
    function access(origin) {
      return evaluateAccess({ socket: { remoteAddress: '127.0.0.1' }, headers: { origin } }, '', fs);
    }
    assert.strictEqual(access('http://127.0.0.1.evil.example').status, 403);
    assert.strictEqual(access('http://127.0.0.1.evil.example').allow, false);
    assert.strictEqual(access('http://localhost.attacker.test').status, 403);
    assert.strictEqual(access('http://127.0.0.1:5173').allow, true);
    assert.strictEqual(access('http://127.0.0.1:5173').acao, 'http://127.0.0.1:5173');
    assert.strictEqual(access('http://localhost').allow, true);
    assert.strictEqual(access('not a url').status, 403);
    assert.strictEqual(access('https://127.0.0.1').allow, false);
    assert.strictEqual(access('http://[::1]:4455').allow, true);
    assert.strictEqual(access('http://[::1]:4455').acao, 'http://[::1]:4455');
    assert.strictEqual(access('http://[2001:db8::1]').allow, false);
    assert.strictEqual(access('http://[2001:db8::1]').status, 403);
  });

  await test('redact replaces only identifiable secret values', async () => {
    assert.strictEqual(redact('stream_key=abc123'), 'stream_key=***');
    assert.strictEqual(redact('token expired'), 'token expired');
    assert.strictEqual(redact('password: hunter2'), 'password: ***');
    assert.strictEqual(redact('Bearer hunter2'), 'Bearer ***');
    assert.strictEqual(redact('password:'), '[redacted]');
    assert.ok(!redact('stream_key=abc123').includes('abc123'));
    assert.strictEqual(redact('access_token=abcdef123456'), 'access_token=***');
    assert.strictEqual(redact('{"stream_key":"live_abc123"}'), '{"stream_key":"***"}');
    assert.strictEqual(redact('client_secret: xyz789'), 'client_secret: ***');
    assert.strictEqual(redact('?key=SECRETVALUE1234'), '?key=***');
    assert.strictEqual(redact('Authorization: Bearer xyz'), 'Authorization: Bearer ***');
    assert.strictEqual(redact('"password": "p w"'), '"password": "***"');
    assert.strictEqual(redact('token expired'), 'token expired');
    assert.strictEqual(redact('the key is not a secret'), 'the key is not a secret');
    assert.ok(!redact('access_token=abcdef123456').includes('abcdef123456'));
    assert.ok(!redact('{"stream_key":"live_abc123"}').includes('live_abc123'));
    assert.ok(!redact('?key=SECRETVALUE1234').includes('SECRETVALUE1234'));
    assert.ok(!redact('Authorization: Bearer xyz').includes('xyz'));
    assert.ok(!redact('"password": "p w"').includes('p w'));
  });

  await test('invalid manifest timeouts are ignored and the plugin stays', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-timeout-'));
    try {
      const builtin = path.join(tmp, 'plugins', 'slow');
      fs.mkdirSync(builtin, { recursive: true });
      fs.writeFileSync(path.join(builtin, 'manifest.json'), JSON.stringify({
        id: 'slow',
        name: 'slow',
        version: '0.0.1',
        kind: 'site',
        capabilities: ['title'],
        fanout: { requires: 'title', method: 'updateTitle' },
        timeouts: { updateTitle: 90000, onObsEvent: 120001, updateStream: 0, nope: 'x' }
      }));
      fs.writeFileSync(path.join(builtin, 'index.js'), 'module.exports = {};\n');
      const warnings = [];
      const registry = createRegistry({
        core: { STATE_DIR: tmp },
        appRoot: tmp,
        builtinRoot: path.join(tmp, 'plugins'),
        externalRoot: path.join(tmp, 'external'),
        logger: (level, message) => warnings.push(String(message))
      });
      const rows = registry.discover();
      const slow = rows.find((row) => row.id === 'slow');
      assert.strictEqual(slow.status, 'accepted');
      assert.deepStrictEqual(slow.manifest.timeouts, { updateTitle: 90000 });
      const joined = warnings.join('\n');
      assert.ok(joined.includes('ignore timeout slow onObsEvent'));
      assert.ok(joined.includes('ignore timeout slow updateStream'));
      assert.ok(joined.includes('ignore timeout slow nope'));
    } finally {
      rimraf(tmp);
    }
  });

  function tempAuditCore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-audit-'));
    return {
      dir,
      core: {
        STATE_DIR: dir,
        SERVICES_DIR: path.join(dir, 'services'),
        resolveNewestPath() { return null; }
      }
    };
  }

  function runningSite(plugin, extra) {
    return {
      id: 'alpha',
      manifest: Object.assign({
        capabilities: ['title', 'obs-start', 'obs-stop'],
        fanout: { requires: 'title', method: 'updateTitle' }
      }, extra || {}),
      instance: plugin
    };
  }

  function fastRun(plugin, method, args, options) {
    return run(plugin, method, args, Object.assign({}, options, { timeoutMs: 1000 }));
  }

  await test('obs event does not supersede a queued fanout', async () => {
    const bag = tempAuditCore();
    try {
      let fanoutCalls = 0;
      let obsCalls = 0;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const plugin = {
        isConfigured() { return true; },
        updateTitle() {
          fanoutCalls += 1;
          if (fanoutCalls === 1) return gate.then(() => ({ ok: true }));
          return { ok: true };
        },
        onObsEvent() {
          obsCalls += 1;
          return { ok: true };
        }
      };
      const queued = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite(plugin)]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: fastRun
      });
      const first = queued.fanout({ title: 'one', category: '', source: 'timer-ui', dryRun: false });
      await waitUntil(() => fanoutCalls === 1, 1000);
      const second = queued.fanout({ title: 'two', category: '', source: 'timer-ui', dryRun: false });
      const obsPromise = queued.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 'obs-title' });
      try {
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.strictEqual(obsCalls, 1);
      } finally {
        release();
      }
      const obsRows = await obsPromise;
      const [a, b] = await Promise.all([first, second]);
      assert.strictEqual(obsRows[0].result, 'ok');
      assert.strictEqual(a[0].result, 'ok');
      assert.notStrictEqual(b[0].message, 'superseded');
      assert.strictEqual(b[0].result, 'ok');
      assert.strictEqual(fanoutCalls, 2);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('obs-start is delivered once until the stream stops', async () => {
    const bag = tempAuditCore();
    try {
      let n = 0;
      const plugin = {
        isConfigured() { return true; },
        updateTitle() { return { ok: true }; },
        onObsEvent(event) {
          const state = event && event.outputState;
          if (state === 'OBS_WEBSOCKET_OUTPUT_STARTING' || state === 'OBS_WEBSOCKET_OUTPUT_STARTED') n += 1;
          return { ok: true };
        }
      };
      const orch = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite(plugin)]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: fastRun
      });
      await orch.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
      await orch.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', title: 't' });
      assert.strictEqual(n, 1);
      await orch.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING', title: 't' });
      await orch.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
      assert.strictEqual(n, 2);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('manifest timeout is passed and out of range uses the default', async () => {
    const bag = tempAuditCore();
    try {
      const seen = [];
      const plugin = {
        isConfigured() { return true; },
        updateTitle() { return { ok: true }; }
      };
      function spy(plugin, method, args, options) {
        seen.push({ method, timeoutMs: options && options.timeoutMs });
        return fastRun(plugin, method, args, options);
      }
      const inRange = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite(plugin, { timeouts: { updateTitle: 90000 } })]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: spy
      });
      await inRange.fanout({ title: 'hello', category: '', source: 'timer-ui', dryRun: false });
      assert.strictEqual(seen.find((row) => row.method === 'updateTitle').timeoutMs, 90000);
      seen.length = 0;
      const outOfRange = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite(plugin, { timeouts: { updateTitle: 130000 } })]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: spy
      });
      await outOfRange.fanout({ title: 'hello', category: '', source: 'timer-ui', dryRun: false });
      assert.strictEqual(seen.find((row) => row.method === 'updateTitle').timeoutMs, undefined);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('shadow and orchestrator append clipped jsonl and legacy does not', async () => {
    const bag = tempAuditCore();
    try {
      const longTitle = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ12345';
      const plugin = {
        isConfigured() { return true; },
        updateTitle() { throw new Error('stream_key=abc123'); },
        onObsEvent() { return { ok: true }; }
      };
      function make(mode) {
        return createOrchestrator({
          registry: {
            isLoaded: () => true,
            loadAll: async () => {},
            getRunning: () => [runningSite(plugin)]
          },
          core: bag.core,
          modeSource: authorModeSource(bag.core, { readMode: () => mode }),
          logger() {},
          run: fastRun
        });
      }
      const legacy = make('legacy');
      await legacy.fanout({ title: longTitle, category: 'games', source: 'hub-ui' });
      await legacy.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: longTitle });
      assert.ok(!fs.existsSync(path.join(bag.dir, 'logs', 'marust')));
      const shadow = make('shadow');
      const fanRows = await shadow.fanout({ title: longTitle, category: 'games', source: 'hub-ui' });
      assert.strictEqual(fanRows[0].message, 'stream_key=***');
      await shadow.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: longTitle, category: 'games' });
      const live = make('orchestrator');
      await live.fanout({ title: longTitle, category: 'games', source: 'hub-ui' });
      const dir = path.join(bag.dir, 'logs', 'marust');
      const files = fs.readdirSync(dir).filter((name) => /^shadow-\d{8}\.jsonl$/.test(name));
      assert.strictEqual(files.length, 1);
      const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
      assert.ok(!text.includes(longTitle));
      assert.ok(!text.includes('abc123'));
      assert.ok(!text.includes('cookie'));
      const lines = text.trim().split(/\n/).map((line) => JSON.parse(line));
      assert.strictEqual(lines.length, 3);
      const fan = lines.filter((line) => line.kind === 'fanout');
      assert.strictEqual(fan.length, 2);
      assert.strictEqual(fan[0].source, 'hub-ui');
      assert.strictEqual(fan[0].title.length, longTitle.length);
      assert.strictEqual(fan[0].title.head, longTitle.slice(0, 20));
      assert.strictEqual(fan[0].category.length, 'games'.length);
      assert.strictEqual(fan[0].category.head, 'games');
      assert.ok(!Object.prototype.hasOwnProperty.call(fan[0], 'outputState'));
      assert.strictEqual(fan[0].sites[0].id, 'alpha');
      assert.strictEqual(fan[0].sites[0].message, 'stream_key=***');
      const obs = lines.find((line) => line.kind === 'obs');
      assert.strictEqual(obs.outputState, 'OBS_WEBSOCKET_OUTPUT_STARTING');
      assert.strictEqual(obs.source, 'obs');
      assert.strictEqual(obs.title.head, longTitle.slice(0, 20));
      assert.ok(fan[1].ts && obs.ts);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('obs listener forwards one start and rejects other requests', async () => {
    const bag = tempAuditCore();
    try {
      let n = 0;
      const handlers = {};
      const calls = [];
      const client = {
        on(name, fn) { handlers[name] = fn; },
        async connect() {},
        async call(name) {
          calls.push(name);
          return { outputActive: false };
        },
        async disconnect() {}
      };
      const orch = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite({
            isConfigured() { return true; },
            updateTitle() { return { ok: true }; },
            onObsEvent() { n += 1; return { ok: true }; }
          })]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'shadow' }),
        logger() {},
        run: fastRun
      });
      const listener = createObsConnection({
        orchestrator: orch,
        core: bag.core,
        client,
        getTitle: () => 'hub-title',
        logger() {},
        reconnectMs: 60000
      });
      await listener.start();
      handlers.StreamStateChanged({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' });
      handlers.StreamStateChanged({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' });
      await waitUntil(() => n === 1, 1000);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.strictEqual(n, 1);
      const status = await listener.call('GetStreamStatus');
      assert.strictEqual(status.outputActive, false);
      assert.deepStrictEqual(calls, ['GetStreamStatus']);
      await assert.rejects(listener.call('StartStream'), (err) => err && err.code === 'OBS_REQUEST_FORBIDDEN');
      await assert.rejects(listener.call('CallVendorRequest'), (err) => err && err.code === 'OBS_REQUEST_FORBIDDEN');
      assert.deepStrictEqual(calls, ['GetStreamStatus']);
      const src = fs.readFileSync(path.join(__dirname, '..', 'host', 'core', 'engine', 'obs-connection.js'), 'utf8');
      assert.ok(src.includes('GetStreamStatus'));
      assert.ok(!src.includes("call('StartStream'"));
      assert.ok(src.includes('OBS_REQUEST_FORBIDDEN'));
      assert.ok(src.includes('start_all_targets'));
      assert.ok(!src.includes('reveal_secrets: true'));
      await listener.stop();
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('hub fanout input is coerced and legacy wiring does not send', async () => {
    assert.deepStrictEqual(coerceFanoutInput({ title: 12, category: null }), { title: '12', category: '' });
    const limited = coerceFanoutInput({ title: 'a'.repeat(250), category: 'b'.repeat(150) });
    assert.strictEqual(limited.title.length, 200);
    assert.strictEqual(limited.category.length, 100);
    assert.deepStrictEqual(coerceFanoutInput(null), { title: '', category: '' });
    // 題名の画面は bulk-title のパネル（V7）。画面のソースに、プラグインの画面も足して見る
    const hub = require('./_ui-source').shellDocument() + '\n' + hubSource() + '\n' + fs.readFileSync(path.join(__dirname, '..', 'plugins', 'bulk-title', 'ui', 'panel.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'plugins', 'bulk-title', 'ui', 'panel.html'), 'utf8');
    const preload = fs.readFileSync(path.join(__dirname, '..', 'ui', 'preload.js'), 'utf8');
    const electronMain = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
    const cli = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const strs = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'ui-standard', 'shell', 'strings.js'), 'utf8');
    assert.ok(hub.includes('全部のサイトに反映'));
    assert.ok(strs.includes('丸ストからの配信の開始・停止は止めてあります'));
    assert.ok(hub.includes('ドライラン（記録のみ）'));
    assert.ok(hub.includes('window.confirm'));
    assert.ok(!preload.includes('exposeInMainWorld'));
    assert.ok(fs.readFileSync(path.join(__dirname, '..', 'ui', 'api-client.js'), 'utf8').includes('marustApi'));
    assert.ok(!preload.includes("exposeInMainWorld('marust',"));
    assert.ok(hub.includes('needsConfirm'));
    assert.ok(hub.includes('confirmed: true'));
    assert.ok(!hub.includes('window.marust &&'));
    assert.ok(electronMain.includes('needsConfirm'));
    assert.ok(electronMain.includes('confirmed === true'));
    assert.ok(!preload.includes("invoke('marust:call'"));
    assert.ok(fs.readFileSync(path.join(__dirname, '..', 'ui', 'api-client.js'), 'utf8').includes('call(method, params)'));
    assert.ok(electronMain.includes('coerceFanoutInput'));
    assert.ok(electronMain.includes("mode === 'legacy'"));
    assert.ok(electronMain.includes('createOrchestrator'));
    assert.ok(electronMain.includes('createDefaultRegistry'));
    assert.ok(!electronMain.includes('obs-listener'));
    assert.ok(!electronMain.includes('engines/obs-local'));
    assert.ok(cli.includes("includes('--obs')"));
    assert.ok(!cli.includes('StartStream'));
    assert.strictEqual(pkg.dependencies['obs-websocket-js'], '^5.0.8');
    assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'host/core/engine/obs-connection.js')));
    assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'host/layer1/api.js')));
    assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'host/layer1/fanout-gate.js')));
  });

  await test('timeout keeps the same-purpose queue busy until the call settles', async () => {
    const bag = tempAuditCore();
    try {
      let current = 0;
      let max = 0;
      let started = 0;
      const plugin = {
        isConfigured() { return true; },
        updateTitle() {
          started += 1;
          current += 1;
          if (current > max) max = current;
          const delay = started === 1 ? 9000 : 40;
          return new Promise((resolve) => {
            setTimeout(() => {
              current -= 1;
              resolve({ ok: true });
            }, delay);
          });
        }
      };
      const orch = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite(plugin)]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: (plugin, method, args, options) => run(plugin, method, args, Object.assign({}, options, { timeoutMs: 120 }))
      });
      const first = await orch.fanout({ title: 'slow', category: '', source: 'timer-ui', dryRun: false });
      assert.strictEqual(first[0].result, 'timeout');
      assert.strictEqual(started, 1);
      assert.strictEqual(current, 1);
      const second = orch.fanout({ title: 'next', category: '', source: 'timer-ui', dryRun: false });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.strictEqual(started, 1);
      assert.strictEqual(current, 1);
      const secondRows = await second;
      assert.strictEqual(secondRows[0].result, 'ok');
      assert.strictEqual(max, 1);
      assert.strictEqual(started, 2);
      assert.strictEqual(current, 0);
    } finally {
      rimraf(bag.dir);
    }
  });


  await test('isConfigured timeout skips that site and fanout still returns the others', async () => {
    const bag = tempAuditCore();
    try {
      const hang = {
        isConfigured() { return new Promise(() => {}); },
        updateTitle() { throw new Error('hang site must not be called'); }
      };
      const ready = {
        isConfigured() { return true; },
        updateTitle() { return { ok: true }; }
      };
      const orch = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [
            { id: 'hang', manifest: { fanout: { requires: 'title', method: 'updateTitle' } }, instance: hang },
            { id: 'oksite', manifest: { fanout: { requires: 'title', method: 'updateTitle' } }, instance: ready }
          ]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        run: (plugin, method, args, options) => run(plugin, method, args, Object.assign({}, options, { timeoutMs: 40 }))
      });
      const rows = await Promise.race([
        orch.fanout({ title: 'hello', category: '', source: 'timer-ui', dryRun: false }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('fanout hung')), 1000))
      ]);
      assert.strictEqual(rows.length, 2);
      assert.strictEqual(rows[0].id, 'hang');
      assert.strictEqual(rows[0].result, 'skip');
      assert.strictEqual(rows[0].message, 'not-configured-timeout');
      assert.strictEqual(rows[1].id, 'oksite');
      assert.strictEqual(rows[1].result, 'ok');
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('stuck queue skips with plugin-stuck before the production grace', async () => {
    const bag = tempAuditCore();
    try {
      let hang = true;
      let finishHang = null;
      let calls = 0;
      const plugin = {
        isConfigured() { return true; },
        updateTitle() {
          calls += 1;
          if (!hang) return { ok: true };
          return new Promise((resolve) => { finishHang = resolve; });
        },
        health() { return { ok: true }; }
      };
      const orch = createOrchestrator({
        registry: {
          isLoaded: () => true,
          loadAll: async () => {},
          getRunning: () => [runningSite(plugin)]
        },
        core: bag.core,
        modeSource: authorModeSource(bag.core, { readMode: () => 'orchestrator' }),
        logger() {},
        stuckAfterMs: 50,
        run: (plugin, method, args, options) => run(plugin, method, args, Object.assign({}, options, { timeoutMs: 30 }))
      });
      const first = await orch.fanout({ title: 'slow', category: '', source: 'timer-ui', dryRun: false });
      assert.strictEqual(first[0].result, 'timeout');
      assert.strictEqual(calls, 1);
      const second = await Promise.race([
        orch.fanout({ title: 'wait', category: '', source: 'timer-ui', dryRun: false }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('queued fanout hung')), 1000))
      ]);
      assert.strictEqual(second[0].result, 'skip');
      assert.strictEqual(second[0].message, 'plugin-stuck');
      const third = await orch.fanout({ title: 'later', category: '', source: 'timer-ui', dryRun: false });
      assert.strictEqual(third[0].result, 'skip');
      assert.strictEqual(third[0].message, 'plugin-stuck');
      assert.strictEqual(calls, 1);
      const healthRows = await orch.health();
      assert.strictEqual(healthRows[0].id, 'alpha');
      assert.strictEqual(healthRows[0].stuck, true);
      const src = fs.readFileSync(path.join(__dirname, '..', 'host', 'layer1', 'orchestrator.js'), 'utf8');
      assert.ok(src.includes('STUCK_FLOOR_MS = 60000'));
      hang = false;
      finishHang({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const healed = await orch.health();
      assert.strictEqual(healed[0].stuck, false);
      const again = await orch.fanout({ title: 'again', category: '', source: 'timer-ui', dryRun: false });
      assert.strictEqual(again[0].result, 'ok');
      assert.strictEqual(calls, 2);
    } finally {
      rimraf(bag.dir);
    }
  });

  await test('cookie header redacts every value until the next header', async () => {
    assert.strictEqual(redact('cookie=a=b; c=d'), 'cookie=***');
    assert.ok(!redact('cookie=a=b; c=d').includes('c=d'));
    assert.ok(!redact('cookie=a=b; c=d').includes('a=b'));
    assert.strictEqual(redact('set-cookie: a=b; c=d, Authorization: Bearer xyz'), 'set-cookie: ***, Authorization: Bearer ***');
    assert.strictEqual(redact('token expired'), 'token expired');
  });

  if (failed) {
    console.error('[marust] tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
