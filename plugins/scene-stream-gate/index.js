'use strict';

/**
 * OBS のシーン変更・配信開始イベントを受け取り、
 * 指定した停止シーン（例: "寝る"）のときは対象配信先（vk-main / rumble-main 等）を停止し、
 * それ以外のシーンで配信中（または配信開始時）に配信を開始・再開する。
 * Rumble 等、枠準備が必要な配信先は開始前に slot-rumble へ準備イベントを送る。
 * VK Live 等、対象以外の配信先や未リンク出力には触れない。
 */

const CONFIG_KEY = 'config';
const MAX_HISTORY = 20;
const RETRY_DELAY_MS = 1500;
const MAX_TRANSIENT_RETRIES = 3;
const SENDING_STATES = new Set(['live', 'reconnecting', 'connecting']);
const STARTUP_TRIGGERS = new Set(['startup', 'obs-connected']);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  destinationId: 'vk-main',
  destinationIds: ['vk-main'],
  sleepScenes: ['寝る'],
  requireOtherLiveForStart: true
});

function normalizeList(raw, fallback, maxLen = 80, maxItems = 32) {
  const source = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\r\n,]+/)
      : fallback;
  const out = [];
  for (let i = 0; i < source.length && out.length < maxItems; i += 1) {
    const item = typeof source[i] === 'string' ? source[i].trim() : '';
    if (!item || item.length > maxLen) continue;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function normalizeSleepScenes(raw) {
  const out = normalizeList(raw, DEFAULT_CONFIG.sleepScenes, 120, 32);
  return out.length > 0 ? out : DEFAULT_CONFIG.sleepScenes.slice();
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const singleId = typeof src.destinationId === 'string' && src.destinationId.trim()
    ? src.destinationId.trim().slice(0, 80)
    : '';
  let destinationIds = [];
  if (Array.isArray(src.destinationIds) || typeof src.destinationIds === 'string') {
    destinationIds = normalizeList(src.destinationIds, [], 80, 16);
  } else if (singleId) {
    destinationIds = [singleId];
  } else {
    destinationIds = DEFAULT_CONFIG.destinationIds.slice();
  }
  if (destinationIds.length === 0) {
    destinationIds = DEFAULT_CONFIG.destinationIds.slice();
  }

  return {
    enabled: src.enabled !== false,
    destinationId: destinationIds[0],
    destinationIds,
    sleepScenes: normalizeSleepScenes(src.sleepScenes),
    requireOtherLiveForStart: src.requireOtherLiveForStart !== false
  };
}

function createSceneStreamGate() {
  let ctx = null;
  let generation = 0;
  let chain = Promise.resolve();
  let unsubs = [];
  let config = normalizeConfig(DEFAULT_CONFIG);
  let state = {
    currentScene: '',
    lastAction: 'none',
    lastReason: '',
    lastTrigger: '',
    lastAt: '',
    targetStatus: '',
    targetStatuses: {},
    history: []
  };

  function modeOf() {
    try {
      const m = ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'legacy';
      if (m === 'live' || m === 'shadow' || m === 'legacy') return m;
    } catch (_) { /* default legacy */ }
    return 'legacy';
  }

  function log(level, message) {
    if (!ctx || typeof ctx.logger !== 'function') return;
    try { ctx.logger(level, message); } catch (_) { /* ignore */ }
  }

  function formatTargetSummary(statuses) {
    return config.destinationIds.map((id) => `${id}:${statuses[id] || 'unknown'}`).join(', ');
  }

  function record(action, reason, extra) {
    const entry = Object.assign({
      at: new Date().toISOString(),
      action,
      reason: reason || '',
      scene: state.currentScene,
      destinationId: config.destinationIds.join(','),
      targetStatus: state.targetStatus,
      trigger: ''
    }, extra || {});
    state.lastAction = entry.action;
    state.lastReason = entry.reason;
    state.lastTrigger = entry.trigger;
    state.lastAt = entry.at;
    if (typeof entry.scene === 'string') state.currentScene = entry.scene;
    if (typeof entry.targetStatus === 'string') state.targetStatus = entry.targetStatus;
    state.history = [entry].concat(state.history).slice(0, MAX_HISTORY);
    return entry;
  }

  function enqueue(work) {
    const job = chain.then(() => work());
    chain = job.then(() => {}, () => {});
    return job;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function callWithRetry(method, params, expectedGen) {
    let res = await ctx.api.call(method, params);
    for (let i = 0; i < MAX_TRANSIENT_RETRIES; i += 1) {
      if (expectedGen !== generation) return null;
      const err = res && res.error ? String(res.error) : '';
      if ((res && res.ok === true) || (err !== 'unsupported' && err !== 'not-connected')) {
        return res;
      }
      await sleep(RETRY_DELAY_MS);
      if (expectedGen !== generation) return null;
      res = await ctx.api.call(method, params);
    }
    return res;
  }

  async function loadConfigFromStorage() {
    if (!ctx || !ctx.storage || typeof ctx.storage.get !== 'function') return;
    try {
      const saved = await ctx.storage.get(CONFIG_KEY);
      if (saved && typeof saved === 'object') {
        config = normalizeConfig(saved);
      }
    } catch (err) {
      log('warn', 'loadConfig failed: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function persistConfig(nextConfig) {
    config = normalizeConfig(nextConfig);
    if (ctx && ctx.storage && typeof ctx.storage.set === 'function') {
      await ctx.storage.set(CONFIG_KEY, config);
    }
    return config;
  }

  async function checkCanStart(destinations, trigger, expectedGen) {
    if (STARTUP_TRIGGERS.has(trigger)) {
      return { ok: false, action: 'skip-startup-no-auto-start', reason: '起動・接続時のため自動開始しません（配信開始時に開始）' };
    }
    if (ctx.obs && typeof ctx.obs.isStreaming === 'function') {
      let obsStreaming = false;
      try {
        obsStreaming = (await ctx.obs.isStreaming()) === true;
      } catch (_) {
        obsStreaming = false;
      }
      if (expectedGen !== generation) return null;
      if (!obsStreaming) {
        return { ok: false, action: 'skip-obs-not-streaming', reason: 'OBS本体が配信中でないため自動開始を待機' };
      }
      return { ok: true };
    }
    const targetSet = new Set(config.destinationIds);
    const otherLive = destinations.some((d) => d && !targetSet.has(d.id) && SENDING_STATES.has(String(d.status || '')));
    if (config.requireOtherLiveForStart && !otherLive) {
      return { ok: false, action: 'skip-offline-guard', reason: '他の配信が停止中のため自動開始を待機' };
    }
    return { ok: true };
  }

  async function handleTargetStop(destId, status, mode, trigger, expectedGen) {
    if (!SENDING_STATES.has(status)) {
      return record('skip-already-stopped', `停止シーン "${state.currentScene}"（${destId} は既に停止中）`, { trigger, destinationId: destId, targetStatus: status });
    }
    if (mode === 'shadow') {
      return record('shadow-would-stop', `[shadow] "${state.currentScene}" のため ${destId} を停止予定`, { trigger, destinationId: destId, targetStatus: status });
    }
    const stopRes = await callWithRetry('destination.stop', { id: destId }, expectedGen);
    if (!stopRes) return null;
    if (stopRes.ok === true) {
      state.targetStatuses[destId] = 'stopped';
      log('info', `Stopped ${destId} on sleep scene "${state.currentScene}"`);
      return record('stopped', `シーン "${state.currentScene}" のため ${destId} を停止しました`, { trigger, destinationId: destId, targetStatus: 'stopped' });
    }
    return record('error', `${destId} destination.stop 失敗: ${stopRes.error || 'unknown'}`, { trigger, destinationId: destId, targetStatus: status });
  }

  async function handleTargetStart(destId, status, mode, trigger, expectedGen) {
    if (SENDING_STATES.has(status)) {
      return record('skip-already-live', `通常シーン "${state.currentScene}"（${destId} は既に配信中）`, { trigger, destinationId: destId, targetStatus: status });
    }
    if (mode === 'shadow') {
      return record('shadow-would-start', `[shadow] "${state.currentScene}" のため ${destId} を開始予定`, { trigger, destinationId: destId, targetStatus: status });
    }
    const startRes = await callWithRetry('destination.start', { id: destId }, expectedGen);
    if (!startRes) return null;
    if (startRes.ok === true) {
      state.targetStatuses[destId] = 'live';
      log('info', `Started ${destId} on scene "${state.currentScene}"`);
      return record('started', `シーン "${state.currentScene}" のため ${destId} を開始しました`, { trigger, destinationId: destId, targetStatus: 'live' });
    }
    return record('error', `${destId} destination.start 失敗: ${startRes.error || 'unknown'}`, { trigger, destinationId: destId, targetStatus: status });
  }

  async function evaluateScene(sceneName, trigger, expectedGen) {
    if (!ctx || expectedGen !== generation) return null;
    const mode = modeOf();
    const resolvedScene = typeof sceneName === 'string' ? sceneName.trim() : '';
    if (resolvedScene) state.currentScene = resolvedScene;

    if (!config.enabled) {
      return record('skip-disabled', 'プラグイン設定で無効化されています', { trigger, scene: state.currentScene });
    }
    if (mode === 'legacy') {
      return record('skip-legacy', 'legacy モードのため制御しません', { trigger, scene: state.currentScene });
    }
    if (!state.currentScene) {
      return record('no-obs', 'OBS の現在シーンが未取得です', { trigger, scene: '' });
    }
    if (!ctx.api || typeof ctx.api.call !== 'function') {
      return record('error', 'api.call が利用できません', { trigger, scene: state.currentScene });
    }

    let listRes;
    try {
      listRes = await ctx.api.call('destination.list', {});
    } catch (err) {
      return record('error', 'destination.list 失敗: ' + (err && err.message ? err.message : String(err)), { trigger });
    }
    if (expectedGen !== generation) return null;

    const destinations = listRes && Array.isArray(listRes.destinations) ? listRes.destinations : null;
    if (!destinations) {
      return record('error', 'destination.list の結果が不正です', { trigger });
    }

    const nextStatuses = {};
    for (const id of config.destinationIds) {
      const found = destinations.find((d) => d && d.id === id);
      nextStatuses[id] = found ? String(found.status || '') : 'missing';
    }
    state.targetStatuses = nextStatuses;
    state.targetStatus = formatTargetSummary(nextStatuses);

    const isSleepScene = config.sleepScenes.includes(state.currentScene);
    let startGate = null;
    if (!isSleepScene) {
      startGate = await checkCanStart(destinations, trigger, expectedGen);
      if (!startGate) return null;
      if (!startGate.ok) {
        return record(startGate.action, startGate.reason, { trigger, targetStatus: state.targetStatus });
      }
    }

    let lastEntry = null;
    for (const destId of config.destinationIds) {
      const target = destinations.find((d) => d && d.id === destId);
      if (!target) {
        lastEntry = record('no-destination', `配信先 "${destId}" が見つかりません`, { trigger, destinationId: destId, targetStatus: 'missing' });
        continue;
      }
      const status = String(target.status || '');
      lastEntry = isSleepScene
        ? await handleTargetStop(destId, status, mode, trigger, expectedGen)
        : await handleTargetStart(destId, status, mode, trigger, expectedGen);
      if (!lastEntry) return null;
    }

    state.targetStatus = formatTargetSummary(state.targetStatuses);
    return lastEntry;
  }

  function scheduleEvaluate(sceneName, trigger) {
    const expectedGen = generation;
    return enqueue(() => evaluateScene(sceneName, trigger, expectedGen));
  }

  async function syncFromObs(trigger) {
    const expectedGen = generation;
    if (!ctx || !ctx.obs || typeof ctx.obs.getCurrentProgramScene !== 'function') {
      return enqueue(() => evaluateScene('', trigger, expectedGen));
    }
    let sceneInfo = null;
    try {
      sceneInfo = await ctx.obs.getCurrentProgramScene();
    } catch (_) {
      sceneInfo = null;
    }
    if (expectedGen !== generation) return null;
    const name = sceneInfo && typeof sceneInfo.sceneName === 'string' ? sceneInfo.sceneName : '';
    return scheduleEvaluate(name, trigger);
  }

  async function load(pluginCtx) {
    ctx = pluginCtx;
    await loadConfigFromStorage();
  }

  async function start() {
    if (!ctx) return;
    generation += 1;
    unsubs = [];

    if (ctx.obs && typeof ctx.obs.on === 'function') {
      unsubs.push(ctx.obs.on('CurrentProgramSceneChanged', (payload) => {
        const sceneName = payload && typeof payload.sceneName === 'string' ? payload.sceneName : '';
        scheduleEvaluate(sceneName, 'obs-event');
      }));
      unsubs.push(ctx.obs.on('Connected', () => {
        syncFromObs('obs-connected');
      }));
      unsubs.push(ctx.obs.on('StreamStateChanged', (payload) => {
        if (payload && payload.outputActive === true) {
          syncFromObs('obs-stream-started');
        }
      }));
    }

    // 起動直後に既に OBS が接続済みであればシーン同期のみ行う（自動開始はしない）
    void syncFromObs('startup');
  }

  async function stop() {
    generation += 1;
    for (const off of unsubs) {
      try { if (typeof off === 'function') off(); } catch (_) { /* ignore */ }
    }
    unsubs = [];
  }

  async function destroy() {
    await stop();
    ctx = null;
  }

  function health() {
    return { ok: true, lastAction: state.lastAction, currentScene: state.currentScene };
  }

  async function getStatus() {
    let scenes = [];
    let liveScene = state.currentScene;
    if (ctx && ctx.obs && typeof ctx.obs.getSceneList === 'function') {
      try {
        const list = await ctx.obs.getSceneList();
        if (list) {
          if (Array.isArray(list.scenes)) scenes = list.scenes.slice();
          if (typeof list.currentProgramSceneName === 'string' && list.currentProgramSceneName) {
            liveScene = list.currentProgramSceneName;
            state.currentScene = liveScene;
          }
        }
      } catch (_) { /* ignore */ }
    }

    let destinations = [];
    if (ctx && ctx.api && typeof ctx.api.call === 'function') {
      try {
        const res = await ctx.api.call('destination.list', {});
        if (res && Array.isArray(res.destinations)) {
          destinations = res.destinations.map((d) => ({
            id: d.id,
            site: d.site,
            account: d.account,
            status: d.status,
            main: Boolean(d.main)
          }));
          const nextStatuses = {};
          for (const id of config.destinationIds) {
            const found = destinations.find((d) => d.id === id);
            nextStatuses[id] = found ? String(found.status || '') : 'missing';
          }
          state.targetStatuses = nextStatuses;
          state.targetStatus = formatTargetSummary(nextStatuses);
        }
      } catch (_) { /* ignore */ }
    }

    return {
      ok: true,
      mode: modeOf(),
      config: Object.assign({}, config, {
        destinationIds: config.destinationIds.slice(),
        sleepScenes: config.sleepScenes.slice()
      }),
      currentScene: liveScene,
      targetStatus: state.targetStatus,
      targetStatuses: Object.assign({}, state.targetStatuses),
      lastAction: state.lastAction,
      lastReason: state.lastReason,
      lastTrigger: state.lastTrigger,
      lastAt: state.lastAt,
      scenes,
      destinations,
      history: state.history.slice()
    };
  }

  async function saveConfig(params) {
    const next = await persistConfig(params);
    const evaluated = await syncFromObs('config-saved');
    return { ok: true, config: next, evaluated };
  }

  async function syncNow() {
    const evaluated = await syncFromObs('manual-sync');
    return { ok: true, evaluated };
  }

  function onEvent(nameOrEvent) {
    if (!ctx) return;
    const name = typeof nameOrEvent === 'string'
      ? nameOrEvent
      : (nameOrEvent && (nameOrEvent.type || nameOrEvent.name || nameOrEvent.event)
        ? String(nameOrEvent.type || nameOrEvent.name || nameOrEvent.event)
        : '');
    if (name === 'broadcast.started' || name === 'stream.started') {
      void syncFromObs('event-' + name);
    }
  }

  return {
    load,
    onEvent,
    start,
    stop,
    destroy,
    health,
    actions: {
      getStatus,
      saveConfig,
      syncNow
    },
    _internal: {
      normalizeConfig,
      evaluateScene,
      syncFromObs
    }
  };
}

const instance = createSceneStreamGate();

module.exports = {
  load: instance.load,
  onEvent: instance.onEvent,
  start: instance.start,
  stop: instance.stop,
  destroy: instance.destroy,
  health: instance.health,
  actions: instance.actions,
  createSceneStreamGate
};
