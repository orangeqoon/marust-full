'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createObsStartSync, isStreamStartedPayload } = require('../index');

function makeMockCtx(opts = {}) {
  const obsHandlers = {};
  const apiCalls = [];
  let mode = opts.mode || 'live';
  let streaming = opts.streaming !== false;
  const targets = opts.targets || [
    { id: 'main', main: true, enabled: true, linked: true, destinationId: 'obs-main', state: 'live' },
    { id: '2977938964', main: false, enabled: true, linked: true, destinationId: 'youtube-main', state: 'stopped' },
    { id: '2122707740', main: false, enabled: true, linked: true, destinationId: 'niconico-main', state: 'live' },
    { id: '2268470169', main: false, enabled: false, linked: true, destinationId: 'twitch-main', state: 'stopped' },
    { id: '967142761', main: false, enabled: true, linked: false, destinationId: '', state: 'stopped' },
    { id: '1790727002', main: false, enabled: true, linked: true, destinationId: 'kick-main', state: 'stopped' }
  ];

  const ctx = {
    mode: () => mode,
    logger: () => {},
    dataDir: opts.dataDir || '',
    obs: {
      isStreaming: async () => streaming,
      on: (ev, fn) => {
        obsHandlers[ev] = fn;
        return () => { delete obsHandlers[ev]; };
      }
    },
    api: {
      call: async (method, params) => {
        apiCalls.push({ method, params });
        if (method === 'engine.listTargets') return targets;
        if (method === 'destination.start' || method === 'engine.start') {
          if (opts.failId && params.id === opts.failId) return { ok: false, error: 'failed' };
          return { ok: true };
        }
        return { ok: false, error: 'unknown-method' };
      }
    }
  };

  return {
    ctx,
    obsHandlers,
    apiCalls,
    setMode: (m) => { mode = m; },
    setStreaming: (s) => { streaming = s; }
  };
}

test('isStreamStartedPayload detects started events only', () => {
  assert.equal(isStreamStartedPayload({ outputActive: true }), true);
  assert.equal(isStreamStartedPayload({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }), true);
  assert.equal(isStreamStartedPayload({ outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputActive: false }), false);
  assert.equal(isStreamStartedPayload({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' }), false);
  assert.equal(isStreamStartedPayload(null), false);
});

test('StreamStateChanged started triggers destination.start and engine.start for enabled stopped targets', async () => {
  const plugin = createObsStartSync();
  const mock = makeMockCtx();
  await plugin.load(mock.ctx);
  await plugin.start();

  mock.obsHandlers.StreamStateChanged({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputActive: true });
  await new Promise((r) => setTimeout(r, 20));

  const destCalls = mock.apiCalls.filter((c) => c.method === 'destination.start').map((c) => c.params.id);
  const engineCalls = mock.apiCalls.filter((c) => c.method === 'engine.start').map((c) => c.params.id);
  assert.deepEqual(destCalls, ['youtube-main', 'kick-main']);
  assert.deepEqual(engineCalls, ['967142761']);

  const st = await plugin.actions.getStatus();
  assert.equal(st.ok, true);
  assert.equal(st.state.lastAction, 'started');
  assert.deepEqual(st.state.startedIds, ['youtube-main', '967142761', 'kick-main']);
  assert.deepEqual(st.state.skippedIds, ['niconico-main']);
  assert.equal(plugin.health().ok, true);
  await plugin.destroy();
});

test('skips when OBS is not streaming (offline guard)', async () => {
  const plugin = createObsStartSync();
  const mock = makeMockCtx({ streaming: false });
  await plugin.load(mock.ctx);
  await plugin.start();

  mock.obsHandlers.StreamStateChanged({ outputActive: true });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(mock.apiCalls.filter((c) => c.method === 'destination.start').length, 0);
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.start').length, 0);
  const st = await plugin.actions.getStatus();
  assert.equal(st.state.lastAction, 'skip-offline');
  await plugin.destroy();
});

test('shadow mode records planned starts without calling destination.start or engine.start', async () => {
  const plugin = createObsStartSync();
  const mock = makeMockCtx({ mode: 'shadow' });
  await plugin.load(mock.ctx);
  await plugin.start();

  const res = await plugin.actions.syncNow();
  assert.equal(res.ok, true);
  assert.equal(res.entry.action, 'shadow-would-start');
  assert.deepEqual(res.entry.startedIds, ['youtube-main', '967142761', 'kick-main']);
  assert.equal(mock.apiCalls.filter((c) => c.method === 'destination.start').length, 0);
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.start').length, 0);
  await plugin.destroy();
});

test('persists config to ctx.dataDir and respects includeUnlinkedTargets and exclude lists', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-start-sync-'));
  try {
    const plugin1 = createObsStartSync();
    const mock1 = makeMockCtx({ mode: 'legacy', dataDir: tmpDir });
    await plugin1.load(mock1.ctx);
    await plugin1.start();

    const legacyRes = await plugin1.actions.syncNow();
    assert.equal(legacyRes.entry.action, 'skip-legacy');

    await plugin1.actions.saveConfig({
      enabled: true,
      includeUnlinkedTargets: false,
      excludeDestinationIds: ['kick-main']
    });
    await plugin1.destroy();

    const plugin2 = createObsStartSync();
    const mock2 = makeMockCtx({ mode: 'live', dataDir: tmpDir });
    await plugin2.load(mock2.ctx);
    await plugin2.start();

    const liveRes = await plugin2.actions.syncNow();
    assert.equal(liveRes.entry.action, 'started');
    assert.deepEqual(liveRes.entry.startedIds, ['youtube-main']);
    assert.deepEqual(liveRes.entry.skippedIds, ['niconico-main', 'kick-main']);
    await plugin2.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('poll fallback starts targets when StreamStateChanged was missed after OBS reconnect/restart', async () => {
  const plugin = createObsStartSync({ pollIntervalMs: 15 });
  const mock = makeMockCtx({ streaming: false });
  await plugin.load(mock.ctx);
  await plugin.start();

  // Offline initially: no starts
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(mock.apiCalls.length, 0);

  // OBS restarts & starts streaming without StreamStateChanged reaching plugin
  mock.setStreaming(true);
  await new Promise((r) => setTimeout(r, 35));

  const destCalls = mock.apiCalls.filter((c) => c.method === 'destination.start').map((c) => c.params.id);
  assert.deepEqual(destCalls, ['youtube-main', 'kick-main']);
  const st1 = await plugin.actions.getStatus();
  assert.equal(st1.state.lastAction, 'started');
  assert.equal(st1.state.lastTrigger, 'obs-poll-fallback');

  // While streaming remains true, poll does not re-trigger repeatedly
  const countAfterFirst = mock.apiCalls.length;
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(mock.apiCalls.length, countAfterFirst);

  // OBS disconnects/stops and restarts streaming again: triggers again
  mock.setStreaming(false);
  await new Promise((r) => setTimeout(r, 25));
  mock.setStreaming(true);
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(mock.apiCalls.length > countAfterFirst);

  await plugin.destroy();
});

test('retries transient stopping errors and starts targets once stopping clears', async () => {
  const plugin = createObsStartSync({ retryDelayMs: 5 });
  const mock = makeMockCtx();
  const origCall = mock.ctx.api.call;
  let stoppingRemaining = 2;
  mock.ctx.api.call = async (method, params) => {
    if (method === 'destination.start' || method === 'engine.start') {
      if (stoppingRemaining > 0) {
        stoppingRemaining -= 1;
        return { ok: false, error: 'stopping' };
      }
    }
    return origCall(method, params);
  };
  await plugin.load(mock.ctx);
  await plugin.start();

  mock.obsHandlers.StreamStateChanged({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputActive: true });
  await new Promise((r) => setTimeout(r, 40));

  const st = await plugin.actions.getStatus();
  assert.equal(st.state.lastAction, 'started');
  assert.deepEqual(st.state.startedIds, ['youtube-main', '967142761', 'kick-main']);
  assert.deepEqual(st.state.failedIds, []);
  await plugin.destroy();
});

test('main-output Twitch at 47h50m suppresses raid-twitch and briefly restarts OBS main output', async () => {
  let now = 1000000;
  const peerCalls = [];
  const targets = [
    { id: 'main', main: true, site: 'twitch', enabled: true, linked: true, destinationId: 'obs-main', state: 'live' },
    { id: '2122707740', main: false, site: 'niconico', syncStart: true, enabled: true, linked: true, destinationId: 'niconico-main', state: 'live' },
    { id: '2268470169', main: false, site: 'twitch', syncStart: true, enabled: false, linked: true, destinationId: 'twitch-main', state: 'stopped' }
  ];
  const mock = makeMockCtx({ streaming: true, targets });
  const baseCall = mock.ctx.api.call;
  mock.ctx.api.call = async (method, params) => {
    if (method === 'engine.targetStats') {
      mock.apiCalls.push({ method, params });
      return { ok: true, targets: [{ id: '2122707740', state: 'live', durationMs: 49 * 3600 * 1000 }] };
    }
    if (method === 'engine.stop') {
      mock.apiCalls.push({ method, params });
      if (params.id === 'main') mock.setStreaming(false);
      return { ok: true };
    }
    if (method === 'engine.start') {
      mock.apiCalls.push({ method, params });
      if (params.id === 'main') mock.setStreaming(true);
      return { ok: true };
    }
    if (method === 'plugin.raid-twitch.suppressNext') {
      peerCalls.push({ id: 'raid-twitch', method: 'suppressNext', args: [params] });
      return { ok: true };
    }
    return baseCall(method, params);
  };
  mock.ctx.peers = {
    run: async (id, method, args) => {
      if (id === 'site-twitch' && method === 'getStatus') return { result: 'ok', value: { live: true } };
      return { result: 'skip' };
    }
  };

  const plugin = createObsStartSync({
    pollIntervalMs: 10,
    twitchCheckIntervalMs: 10,
    twitchMaxDurationMs: 1000,
    twitchStartupGraceMs: 0,
    twitchCooldownMs: 60000,
    stopWaitStepMs: 5,
    stopWaitTimeoutMs: 200,
    retryDelayMs: 5,
    now: () => { now += 250; return now; }
  });
  await plugin.load(mock.ctx);
  await plugin.start();

  // Even when a sub-target (e.g. VK Live) has 49h durationMs, does NOT trigger before twitchMaxDurationMs on main
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.stop').length, 0);

  // Wait until main's own elapsed >= twitchMaxDurationMs (1000ms in test clock)
  await new Promise((r) => setTimeout(r, 80));

  const suppressCalls = peerCalls.filter((c) => c.id === 'raid-twitch' && c.method === 'suppressNext');
  const stops = mock.apiCalls.filter((c) => c.method === 'engine.stop' && c.params.id === 'main');
  const starts = mock.apiCalls.filter((c) => c.method === 'engine.start' && c.params.id === 'main');
  assert.equal(suppressCalls.length, 1);
  assert.equal(stops.length, 1);
  assert.equal(starts.length, 1);

  const st = await plugin.actions.getStatus();
  assert.equal(st.state.lastAction, 'twitch-main-reconnect');

  await plugin.destroy();
});

test('raid-twitch suppressNext skips stream.stopping without firing a raid', async () => {
  const { createRaidTwitch } = require('../../../../marust-plugins/plugins/raid-twitch/index');
  let fetchCalled = false;
  let now = 1000000;
  const raid = createRaidTwitch({
    now: () => new Date(now),
    fetch: async () => { fetchCalled = true; throw new Error('must not fetch'); }
  });
  raid.load({
    mode: () => 'live',
    logger: () => {},
    secrets: { get: async () => ({ ok: true, value: JSON.stringify({ client_id: 'c', access_token: 't', broadcaster_id: '1' }) }) }
  });

  const sup = raid.suppressNext({ ms: 30000, reason: 'twitch-48h-reconnect' });
  assert.equal(sup.ok, true);

  const res = await raid.onEvent('stream.stopping', { reason: 'obs' }, {});
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'twitch-48h-reconnect');
  assert.equal(fetchCalled, false);
});

test('sub-target Twitch hitting 48h reconnects only that sub-target', async () => {
  let now = 1000000;
  const targets = [
    { id: 'main', main: true, site: 'twitch', enabled: true, linked: true, destinationId: 'obs-main', state: 'live' },
    { id: '2268470169', main: false, site: 'twitch', syncStart: true, enabled: true, linked: true, destinationId: 'twitch-main', state: 'live' }
  ];
  const mock = makeMockCtx({ streaming: true, targets });
  const baseCall = mock.ctx.api.call;
  mock.ctx.api.call = async (method, params) => {
    if (method === 'engine.targetStats') {
      mock.apiCalls.push({ method, params });
      return { ok: true, targets: [{ id: '2268470169', state: 'live', durationMs: 48 * 3600 * 1000 + 1000 }] };
    }
    if (method === 'engine.stop') {
      mock.apiCalls.push({ method, params });
      return { ok: true };
    }
    return baseCall(method, params);
  };
  mock.ctx.peers = {
    run: async () => ({ result: 'ok', value: { live: true } })
  };

  const plugin = createObsStartSync({
    pollIntervalMs: 10,
    twitchCheckIntervalMs: 10,
    twitchCooldownMs: 60000,
    retryDelayMs: 5,
    now: () => { now += 100; return now; }
  });
  await plugin.load(mock.ctx);
  await plugin.start();

  await new Promise((r) => setTimeout(r, 60));

  const stops = mock.apiCalls.filter((c) => c.method === 'engine.stop');
  const starts = mock.apiCalls.filter((c) => c.method === 'engine.start' && c.params.id === '2268470169');
  assert.equal(stops.length, 1);
  assert.deepEqual(stops[0].params, { id: '2268470169' });
  assert.equal(starts.length, 1);
  const st = await plugin.actions.getStatus();
  assert.equal(st.state.lastAction, 'twitch-reconnect');

  await plugin.destroy();
});

test('notifyTwitchOffline triggers immediate reconnect when OBS is streaming and skips when OBS is stopped', async () => {
  let now = 1000000;
  const suppressCalls = [];
  const targets = [
    { id: 'main', main: true, site: 'twitch', enabled: true, linked: true, destinationId: 'obs-main', state: 'live' }
  ];
  const mock = makeMockCtx({ streaming: false, targets });
  const baseCall = mock.ctx.api.call;
  mock.ctx.api.call = async (method, params) => {
    if (method === 'engine.stop') {
      mock.apiCalls.push({ method, params });
      if (params.id === 'main') mock.setStreaming(false);
      return { ok: true };
    }
    if (method === 'engine.start') {
      mock.apiCalls.push({ method, params });
      if (params.id === 'main') mock.setStreaming(true);
      return { ok: true };
    }
    if (method === 'plugin.raid-twitch.suppressNext') {
      suppressCalls.push(params);
      return { ok: true };
    }
    return baseCall(method, params);
  };

  const plugin = createObsStartSync({
    pollIntervalMs: 1000,
    twitchStartupGraceMs: 0,
    twitchCooldownMs: 60000,
    stopWaitStepMs: 5,
    stopWaitTimeoutMs: 200,
    retryDelayMs: 5,
    now: () => { now += 100; return now; }
  });
  await plugin.load(mock.ctx);
  await plugin.start();

  // Skips when OBS is not streaming (e.g. manual stop)
  const skipped = await plugin.actions.notifyTwitchOffline();
  assert.equal(skipped.skipped, 'obs-stopped');
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.stop').length, 0);

  // When OBS is streaming, triggers immediate reconnect + raid suppression
  mock.setStreaming(true);
  const res = await plugin.actions.notifyTwitchOffline();
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'twitch-eventsub-main-reconnect');
  assert.equal(suppressCalls.length, 1);
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.stop' && c.params.id === 'main').length, 1);
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.start' && c.params.id === 'main').length, 1);

  await plugin.destroy();
});

test('executeTwitchReconnect records lastError when engine.start fails repeatedly', async () => {
  let now = 1000000;
  const targets = [
    { id: 'main', main: true, site: 'twitch', enabled: true, linked: true, destinationId: 'obs-main', state: 'live' }
  ];
  const mock = makeMockCtx({ streaming: true, targets });
  const baseCall = mock.ctx.api.call;
  mock.ctx.api.call = async (method, params) => {
    if (method === 'engine.stop') {
      mock.apiCalls.push({ method, params });
      mock.setStreaming(false);
      return { ok: true };
    }
    if (method === 'engine.start') {
      mock.apiCalls.push({ method, params });
      return { ok: false, error: 'stopping' };
    }
    if (method === 'plugin.raid-twitch.suppressNext') return { ok: true };
    return baseCall(method, params);
  };

  const plugin = createObsStartSync({
    pollIntervalMs: 1000,
    twitchStartupGraceMs: 0,
    twitchCooldownMs: 60000,
    stopWaitStepMs: 5,
    stopWaitTimeoutMs: 50,
    retryDelayMs: 1,
    now: () => { now += 100; return now; }
  });
  await plugin.load(mock.ctx);
  await plugin.start();

  const res = await plugin.actions.notifyTwitchOffline();
  assert.equal(res.ok, false);
  assert.equal(res.error, 'stopping');
  assert.equal(mock.apiCalls.filter((c) => c.method === 'engine.start' && c.params.id === 'main').length, 5);
  const st = await plugin.actions.getStatus();
  assert.equal(st.state.history[0].error, 'stopping');

  await plugin.destroy();
});
