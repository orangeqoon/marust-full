'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createEventBus } = require('../host/core/event-bus');
process.env.MARUST_NOTIFY_DISCORD = '1'; // 凍結中は環境変数 1 のときだけ送る。docs/FROZEN.md
const { createStateStore } = require('../host/core/state-store');
const { createObservedBridge } = require('../host/core/engine/observed-bridge');
const { isKnownEvent } = require('../host/core/events');
const { createChat } = require('./_k3-parts');
const { createApi } = require('../host/layer1/api');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createOrchestrator } = require('./_orch');
const { run } = require('../host/core/safe-runner');

const REQUIRED = ['notify-discord', 'ext-viewers', 'ext-monitor', 'ext-nico'];
const AT = '2026-10-04T03:00:00.000Z';
const OLDER = '2026-10-04T02:00:00.000Z';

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
  const real = createCore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w5-'));
  return {
    dir: dir,
    core: {
      STATE_DIR: dir,
      DATA_DIR: path.join(dir, 'data'),
      atomicWriteJsonSync: real.atomicWriteJsonSync
    }
  };
}

function noop() {}

function destination(id, site, siteLive) {
  return {
    id: id,
    site: site,
    accountId: id,
    enabled: true,
    desired: { title: '題', category: 'Talk', live: siteLive === true },
    actual: { siteLive: siteLive }
  };
}

function siteLiveOf(store, id) {
  const snap = store.snapshot();
  const row = snap.destinations.find(function (item) { return item && item.id === id; });
  return row && row.actual ? row.actual.siteLive : undefined;
}

function observedOf(store, id) {
  const snap = store.snapshot();
  const row = snap.destinations.find(function (item) { return item && item.id === id; });
  if (!row || !row.actual || !row.actual.observed) return null;
  return row.actual.observed.siteLive || null;
}

function isChatRelated(row) {
  const id = row && row.id ? String(row.id) : '';
  if (id === 'chat' || id.indexOf('chat-') === 0) return true;
  const manifest = row && row.manifest ? row.manifest : {};
  const provides = Array.isArray(manifest.provides) ? manifest.provides : [];
  if (provides.indexOf('chat.source@1') !== -1 || provides.indexOf('chat.sink@1') !== -1) return true;
  const subs = Array.isArray(manifest.subscribes) ? manifest.subscribes : [];
  for (let i = 0; i < subs.length; i += 1) {
    const name = subs[i];
    if (typeof name === 'string' && (name === 'chat.message' || name.indexOf('chat.') === 0)) return true;
  }
  return false;
}

function isWatched(row) {
  const id = row && row.id ? String(row.id) : '';
  // chat-inlet は受け口の道具（K3）。既定で入っていて、外へは何もしない
  if (id === 'chat-inlet') return false;
  if (id === 'notify-discord' || id.indexOf('ext-') === 0) return true;
  return isChatRelated(row);
}

function secretName(query) {
  if (query && typeof query === 'object') return query.name == null ? '' : String(query.name);
  return query == null ? '' : String(query);
}

async function stopRegistry(registry) {
  if (!registry || typeof registry.getRunning !== 'function') return;
  const rows = registry.getRunning();
  for (let i = 0; i < rows.length; i += 1) {
    const rec = rows[i];
    if (!rec || !rec.instance) continue;
    await run(rec.instance, 'destroy', [rec.ctx], { logger: noop });
  }
}

async function main() {
  await test('destination.observed updates only boolean siteLive on matching destinations', async function () {
    const box = tempCore();
    const warnings = [];
    const bus = createEventBus({
      logger: function (level, message) {
        if (level === 'warn') warnings.push(String(message));
      }
    });
    const store = createStateStore({ core: box.core, bus: bus, logger: noop });
    store.putDestination(destination('youtube-main', 'youtube', true));
    store.putDestination(destination('youtube-sub', 'youtube', true));
    store.putDestination(destination('twitch-main', 'twitch', true));
    store.putDestination(destination('niconico-main', 'niconico', false));
    store.putDestination(destination('fc2-main', 'fc2', true));
    const before = store.snapshot().destinations.length;
    const bridge = createObservedBridge({ bus: bus, stateStore: store });
    try {
      assert.strictEqual(isKnownEvent('destination.observed'), true);
      bus.publish('destination.observed', { at: AT, obsStreaming: false, readings: [] });
      await bus.flush();
      assert.strictEqual(siteLiveOf(store, 'youtube-main'), true);
      assert.strictEqual(siteLiveOf(store, 'twitch-main'), true);
      assert.strictEqual(siteLiveOf(store, 'fc2-main'), true);

      bus.publish('destination.observed', {
        at: AT,
        obsStreaming: true,
        readings: [
          { name: 'YouTube', site: 'youtube', kind: 'frame', status: 'NO_FRAME', siteLive: false, detail: '' },
          { name: 'Twitch', site: 'twitch', kind: 'send', status: 'DISCONNECTED', siteLive: null, detail: '' },
          { name: 'わんコメ', site: '', kind: 'comment', status: 'DISCONNECTED', siteLive: false, detail: '' },
          { name: 'ニコ生', site: 'niconico', kind: 'frame', status: 'NO_FRAME', siteLive: true, detail: '' },
          { name: '不明', site: 'rumble', kind: 'frame', status: 'NO_FRAME', siteLive: false, detail: '' }
        ]
      });
      await bus.flush();

      assert.strictEqual(siteLiveOf(store, 'youtube-main'), false);
      assert.strictEqual(siteLiveOf(store, 'youtube-sub'), false);
      assert.strictEqual(siteLiveOf(store, 'twitch-main'), true);
      assert.strictEqual(siteLiveOf(store, 'niconico-main'), true);
      assert.strictEqual(siteLiveOf(store, 'fc2-main'), true);
      assert.strictEqual(store.snapshot().destinations.length, before);
      const mark = observedOf(store, 'youtube-main');
      assert.strictEqual(mark.source, 'site-observed');
      assert.strictEqual(mark.at, AT);
      assert.strictEqual(observedOf(store, 'twitch-main'), null);

      bus.publish('destination.observed', {
        at: OLDER,
        obsStreaming: true,
        readings: [{ site: 'youtube', siteLive: true }]
      });
      await bus.flush();
      assert.strictEqual(siteLiveOf(store, 'youtube-main'), false);
      assert.deepStrictEqual(warnings, []);
    } finally {
      bridge.unsubscribe();
      rimraf(box.dir);
    }
  });

  await test('missing mode file keeps notify, ext, and chat legacy with no outbound fetch', async function () {
    const box = tempCore();
    const modesFile = path.join(box.dir, 'services', 'marust-modes.json');
    const fanoutFile = path.join(box.dir, 'services', 'marust-fanout.json');
    assert.strictEqual(fs.existsSync(modesFile), false);
    assert.strictEqual(fs.existsSync(fanoutFile), false);

    const fetches = [];
    const secretGets = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = function (url, init) {
      const target = url && typeof url === 'object' && typeof url.url === 'string' ? url.url : String(url);
      const method = init && init.method ? String(init.method) : 'GET';
      fetches.push(method + ' ' + target);
      return Promise.reject(new Error('blocked'));
    };

    const bus = createEventBus({ logger: noop });
    const chat = createChat({ bus: bus, logger: noop });
    const secrets = {
      describe: function () { return { ok: false }; },
      get: function (query) {
        const name = secretName(query);
        secretGets.push(name);
        if (name === 'notify.discord-webhook') {
          return { ok: true, value: 'https://discord.com/api/webhooks/1/token' };
        }
        return { ok: false, error: 'missing' };
      }
    };
    let orchestrator = null;
    const registry = createRegistry({
      core: box.core,
      appRoot: path.join(__dirname, '..'),
      externalRoot: path.join(box.dir, 'no-external-plugins'),
      bus: bus,
      chat: chat,
      secrets: secrets,
      modeFor: function (id) { return orchestrator ? orchestrator.modeFor(id) : 'legacy'; },
      logger: noop
    });
    orchestrator = createOrchestrator({ registry: registry, core: box.core, logger: noop });
    const api = createApi({ chat: chat, bus: bus, core: box.core });

    try {
      await registry.loadAll();
      const snap = registry.snapshot();
      const watched = snap.filter(isWatched);
      const running = {};
      const rows = registry.getRunning();
      for (let i = 0; i < rows.length; i += 1) running[rows[i].id] = rows[i];
      for (let i = 0; i < REQUIRED.length; i += 1) {
        assert.ok(running[REQUIRED[i]], REQUIRED[i] + ' running');
      }
      assert.ok(watched.length >= REQUIRED.length);
      for (let i = 0; i < watched.length; i += 1) {
        const row = watched[i];
        assert.strictEqual(orchestrator.modeFor(row.id), 'legacy', row.id);
        const rec = running[row.id];
        if (!rec) continue;
        assert.strictEqual(rec.ctx.mode(), 'legacy', row.id);
        if (row.id === 'notify-discord') {
          const provides = row.manifest && row.manifest.provides ? row.manifest.provides : [];
          assert.ok(provides.indexOf('notify.sink@1') !== -1);
        }
      }

      const ingested = chat.ingest({
        id: 'c-wave5',
        site: 'youtube',
        account: 'main',
        userId: 'u1',
        name: 'なまえ',
        text: 'こんにちは',
        badges: [],
        isOwner: false,
        hasGift: false
      }, { source: 'sample' });
      assert.strictEqual(ingested.ok, true);
      bus.publish('engine.target.changed', { state: 'stopped', lastError: 'connect-failed', name: 'youtube' });
      bus.publish('broadcast.result', {
        ok: false,
        error: 'failed',
        items: [{ destinationId: 'youtube-main', ok: false, step: 'start', error: 'failed' }]
      });
      bus.publish('stream.stopping', { reason: 'emergency' });
      bus.publish('chat.message', { id: 'c-wave5', site: 'youtube', text: 'こんにちは', source: 'sample' });
      await bus.flush();

      const recent = await api.call('chat.recent', { limit: 5 });
      assert.strictEqual(recent.ok, true);
      assert.strictEqual(recent.messages.length, 1);
      assert.strictEqual(recent.messages[0].text, 'こんにちは');
      assert.strictEqual(recent.messages[0].source, 'sample');
      assert.deepStrictEqual(fetches, []);
      assert.strictEqual(secretGets.indexOf('notify.discord-webhook'), -1);

      for (let i = 0; i < REQUIRED.length; i += 1) {
        const rec = running[REQUIRED[i]];
        const actions = rec.instance && rec.instance.actions ? rec.instance.actions : {};
        if (typeof actions.getStatus === 'function') {
          const status = await actions.getStatus({}, rec.ctx);
          assert.strictEqual(status.mode, 'legacy', rec.id);
        }
        if (rec.id === 'notify-discord' && typeof actions.sendTest === 'function') {
          const sent = await actions.sendTest({}, rec.ctx);
          assert.strictEqual(sent.ok, false);
          assert.strictEqual(sent.error, 'not-live');
        }
      }
      await bus.flush();
      assert.deepStrictEqual(fetches, []);
      assert.strictEqual(fs.existsSync(modesFile), false);
      assert.strictEqual(fs.existsSync(fanoutFile), false);
    } finally {
      globalThis.fetch = previousFetch;
      await stopRegistry(registry);
      rimraf(box.dir);
    }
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
