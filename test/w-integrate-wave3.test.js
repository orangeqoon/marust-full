'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { authorModeSource } = require('./helpers/author-modes');
const { createOrchestrator } = require('./_orch');
const { createEventBus } = require('../host/core/event-bus');
const { createStateStore } = require('../host/core/state-store');
const { createSessionStore } = require('./_k3-parts');
const { createSessions } = require('./_k3-parts');
const { createEngineRegistry } = require('../host/core/engine');
const { createObsLocalEngine } = require('../host/core/engine/obs-local');
const { createPreflight } = require('../host/core/engine/preflight');
const { createBroadcast } = require('../host/core/engine/broadcast');
const { createApi } = require('../host/layer1/api');
const { run } = require('../host/core/safe-runner');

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

function slotFor(registry, site) {
  const rows = registry.getRunning();
  for (let i = 0; i < rows.length; i += 1) {
    const rec = rows[i];
    const manifest = rec && rec.manifest;
    const provides = manifest && Array.isArray(manifest.provides) ? manifest.provides : [];
    if (provides.indexOf('stream.slot@1') === -1) continue;
    const sites = manifest && Array.isArray(manifest.slotFor) ? manifest.slotFor : [];
    if (sites.indexOf(site) !== -1 && rec.instance) return rec;
  }
  return null;
}

async function stopRegistry(registry) {
  if (!registry || typeof registry.getRunning !== 'function') return;
  const rows = registry.getRunning();
  for (let i = 0; i < rows.length; i += 1) {
    const rec = rows[i];
    if (!rec || !rec.instance) continue;
    await run(rec.instance, 'destroy', [rec.ctx], { logger: function () {} });
  }
}

async function main() {
  await test('missing mode file keeps broadcast, rumble-slot, and obs-engine legacy', async function () {
    const real = createCore();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w3-'));
    const core = {
      STATE_DIR: dir,
      DATA_DIR: path.join(dir, 'data'),
      atomicWriteJsonSync: real.atomicWriteJsonSync
    };
    const modesFile = path.join(dir, 'services', 'marust-modes.json');
    const fanoutFile = path.join(dir, 'services', 'marust-fanout.json');
    assert.strictEqual(fs.existsSync(modesFile), false);
    assert.strictEqual(fs.existsSync(fanoutFile), false);

    const fetches = [];
    const secretGets = [];
    const writes = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = function (url) {
      const target = url && typeof url === 'object' && typeof url.url === 'string' ? url.url : String(url);
      fetches.push(target);
      return Promise.reject(new Error('blocked'));
    };

    const bus = createEventBus({ logger: function () {} });
    const store = createStateStore({ core: core, bus: bus, logger: function () {} });
    store.putDestination({
      id: 'rumble-main',
      site: 'rumble',
      accountId: 'rumble-main',
      engine: { id: 'obs-local', targetId: 't-rumble' },
      enabled: true,
     
      desired: { title: '安全確認', category: 'Talk', live: false }
    });
    const secrets = {
      describe: function () { return { ok: false }; },
      get: function (query) {
        const name = query && typeof query === 'object' ? query.name : query;
        secretGets.push(name == null ? '' : String(name));
        return { ok: false, error: 'missing' };
      }
    };
    let sessions = null;
    let orchestrator = null;
    const registry = createRegistry({
      core: core,
      appRoot: path.join(__dirname, '..'),
      externalRoot: path.join(dir, 'no-external-plugins'),
      bus: bus,
      secrets: secrets,
      sessions: {
        view: function () {
          return sessions ? sessions.view() : { active: false, title: '', state: 'none', elapsedMs: 0 };
        },
        start: function (input) { return sessions ? sessions.start(input) : { ok: false, error: 'unavailable' }; },
        pause: function () { return sessions ? sessions.pause() : { ok: false, error: 'unavailable' }; },
        resume: function () { return sessions ? sessions.resume() : { ok: false, error: 'unavailable' }; },
        end: function (input) { return sessions ? sessions.end(input) : { ok: false, error: 'unavailable' }; },
        retitle: function (title) { return sessions ? sessions.retitle(title) : { ok: false, error: 'unavailable' }; }
      },
      modeFor: function (id) { return orchestrator ? orchestrator.modeFor(id) : 'legacy'; },
      logger: function () {}
    });
    orchestrator = createOrchestrator({ registry: registry, core: core, modeSource: authorModeSource(core), logger: function () {} });
    sessions = createSessions({ store: createSessionStore({ dir: dir }), bus: bus, recover: false, heartbeatMs: 60000 });

    const fakeEngine = {
      id: 'obs-local',
      modeId: 'obs-engine',
      status: function () {
        return { connected: true, supported: true, mode: 'legacy', profileWarning: false, missing: [] };
      },
      listTargets: function () { return [{ id: 't-rumble', state: 'stopped' }]; },
      setKey: function (id, settings, flags) {
        writes.push({ op: 'setKey', id: id, restart: !!(flags && flags.restartIfActive) });
        return { ok: true };
      },
      start: function (id) {
        writes.push({ op: 'start', id: id });
        return { ok: true };
      },
      stop: function (id) {
        writes.push({ op: 'stop', id: id });
        return { ok: true };
      },
      create: function () {
        writes.push({ op: 'create' });
        return { ok: true };
      },
      remove: function (id) {
        writes.push({ op: 'remove', id: id });
        return { ok: true };
      },
      setEnabled: function (id) {
        writes.push({ op: 'setEnabled', id: id });
        return { ok: true };
      }
    };
    const engineRegistry = createEngineRegistry();
    engineRegistry.register('obs-local', fakeEngine);
    const obs = createObsLocalEngine({
      core: core,
      store: store,
      bus: bus,
      orchestrator: orchestrator,
      logger: function () {},
      client: {
        connect: function () { writes.push({ op: 'obs-connect' }); return Promise.resolve(); },
        disconnect: function () { return Promise.resolve(); }
      }
    });

    let result = null;
    try {
      await registry.loadAll();
      assert.strictEqual(orchestrator.modeFor('broadcast'), 'legacy');
      assert.strictEqual(orchestrator.modeFor('slot-rumble'), 'legacy');
      assert.strictEqual(orchestrator.modeFor('obs-engine'), 'legacy');
      assert.strictEqual(obs.status().mode, 'legacy');

      const slot = slotFor(registry, 'rumble');
      assert.ok(slot, 'running rumble slot');
      assert.strictEqual(slot.id, 'slot-rumble');
      assert.strictEqual(typeof slot.instance.prepareBroadcast, 'function');
      assert.strictEqual(typeof slot.instance.endBroadcast, 'function');
      assert.strictEqual(slot.ctx.mode(), 'legacy');
      const panel = await slot.instance.actions.getStatus({}, slot.ctx);
      assert.strictEqual(panel.ok, true);
      assert.strictEqual(panel.mode, 'legacy');

      const preflight = createPreflight({
        registry: registry,
        engines: engineRegistry,
        store: store,
        secrets: secrets,
        orchestrator: orchestrator
      });
      const broadcast = createBroadcast({
        preflight: preflight,
        registry: registry,
        engines: engineRegistry,
        store: store,
        sessions: sessions,
        bus: bus,
        orchestrator: orchestrator,
        logger: function () {}
      });
      const getsBeforeStart = secretGets.length;
      const fetchesBeforeStart = fetches.length;
      const api = createApi({
        getState: function () { return {}; },
        fanout: function () { return { mode: 'legacy', sent: false, results: [] }; },
        forceLegacy: function () { return { mode: 'legacy' }; },
        engine: fakeEngine,
        registry: engineRegistry,
        sessions: sessions,
        store: store,
        bus: bus,
        core: core,
        secrets: secrets,
        preflight: preflight,
        broadcast: broadcast
      });
      result = await api.call('broadcast.start', {
        destinationIds: ['rumble-main'],
        title: '安全確認',
        category: 'Talk',
        confirmed: true
      });
      assert.strictEqual(fs.existsSync(modesFile), false);
      assert.strictEqual(fs.existsSync(fanoutFile), false);
      assert.strictEqual(secretGets.length, getsBeforeStart);
      assert.strictEqual(fetches.length, fetchesBeforeStart);
    } finally {
      globalThis.fetch = previousFetch;
      obs.shutdown();
      await stopRegistry(registry);
      rimraf(dir);
    }

    assert.deepStrictEqual(result, {
      ok: false,
      error: 'legacy',
      mode: 'legacy',
      correlationId: '',
      items: []
    });
    assert.deepStrictEqual(writes, []);
    assert.deepStrictEqual(fetches, []);
  });

  if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
  }
  console.log('all passed');
}

main().catch(function (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
