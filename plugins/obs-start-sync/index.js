'use strict';

/**
 * OBS 側の配信開始ボタン（StreamStateChanged: OBS_WEBSOCKET_OUTPUT_STARTED / outputActive=true）を検知し、
 * Marust で「配信開始に含める」（engine target の enabled=true）になっている
 * 未配信の配信先（リンク済みは destination.start、未リンクは engine.start）を自動開始する Layer 2 プラグイン。
 */

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = 'config.json';
const CONFIG_KEY = 'config';
const MAX_HISTORY = 20;
const RETRY_DELAY_MS = 1500;
const MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_POLL_INTERVAL_MS = 10000;
const DEFAULT_TWITCH_CHECK_INTERVAL_MS = 60000;
const DEFAULT_TWITCH_MAX_DURATION_MS = 47 * 60 * 60 * 1000 + 50 * 60 * 1000; // 47h 50m (10m before Twitch 48h cutoff)
const DEFAULT_TWITCH_STARTUP_GRACE_MS = 3 * 60 * 1000;
const DEFAULT_TWITCH_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_STOP_WAIT_STEP_MS = 500;
const DEFAULT_STOP_WAIT_TIMEOUT_MS = 10000;
const TWITCH_OFFLINE_CONFIRM_COUNT = 2;
const SENDING_STATES = new Set(['live', 'connecting', 'reconnecting']);
const TRANSIENT_ERRORS = new Set(['unsupported', 'not-connected', 'stopping']);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  includeUnlinkedTargets: true,
  excludeDestinationIds: [],
  excludeTargetIds: []
});

function normalizeIdList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item, idx, arr) => item && item.length <= 80 && arr.indexOf(item) === idx)
    .slice(0, 32);
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled !== false,
    includeUnlinkedTargets: src.includeUnlinkedTargets !== false,
    excludeDestinationIds: normalizeIdList(src.excludeDestinationIds),
    excludeTargetIds: normalizeIdList(src.excludeTargetIds)
  };
}

function isStreamStartedPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.outputActive === true) return true;
  return String(payload.outputState || '') === 'OBS_WEBSOCKET_OUTPUT_STARTED';
}

function createObsStartSync(options = {}) {
  const pollIntervalMs = Number.isInteger(options.pollIntervalMs) && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : DEFAULT_POLL_INTERVAL_MS;
  const retryDelayMs = Number.isInteger(options.retryDelayMs) && options.retryDelayMs >= 0
    ? options.retryDelayMs
    : RETRY_DELAY_MS;
  const twitchCheckIntervalMs = Number.isInteger(options.twitchCheckIntervalMs) && options.twitchCheckIntervalMs > 0
    ? options.twitchCheckIntervalMs
    : DEFAULT_TWITCH_CHECK_INTERVAL_MS;
  const twitchMaxDurationMs = Number.isInteger(options.twitchMaxDurationMs) && options.twitchMaxDurationMs > 0
    ? options.twitchMaxDurationMs
    : DEFAULT_TWITCH_MAX_DURATION_MS;
  const twitchStartupGraceMs = Number.isInteger(options.twitchStartupGraceMs) && options.twitchStartupGraceMs >= 0
    ? options.twitchStartupGraceMs
    : DEFAULT_TWITCH_STARTUP_GRACE_MS;
  const twitchCooldownMs = Number.isInteger(options.twitchCooldownMs) && options.twitchCooldownMs >= 0
    ? options.twitchCooldownMs
    : DEFAULT_TWITCH_COOLDOWN_MS;
  const stopWaitStepMs = Number.isInteger(options.stopWaitStepMs) && options.stopWaitStepMs > 0
    ? options.stopWaitStepMs
    : DEFAULT_STOP_WAIT_STEP_MS;
  const stopWaitTimeoutMs = Number.isInteger(options.stopWaitTimeoutMs) && options.stopWaitTimeoutMs > 0
    ? options.stopWaitTimeoutMs
    : DEFAULT_STOP_WAIT_TIMEOUT_MS;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  let ctx = null;
  let generation = 0;
  let chain = Promise.resolve();
  let unsubs = [];
  let pollTimer = null;
  let pollBusy = false;
  let wasStreaming = false;
  let twitchMainStartedAt = 0;
  let lastTwitchCheckAt = 0;
  let lastTwitchReconnectAt = 0;
  let twitchOfflineStreak = 0;
  let twitchFailoverTargetId = '';
  let reconnectingMain = false;
  let config = normalizeConfig(DEFAULT_CONFIG);
  let state = {
    lastAction: 'none',
    lastReason: '',
    lastTrigger: '',
    lastAt: '',
    startedIds: [],
    skippedIds: [],
    failedIds: [],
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

  function record(action, reason, extra) {
    const entry = Object.assign({
      at: new Date().toISOString(),
      action,
      reason
    }, extra || {});
    state.lastAction = action;
    state.lastReason = reason;
    state.lastTrigger = entry.trigger || '';
    state.lastAt = entry.at;
    state.history.unshift(entry);
    if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;
    return entry;
  }

  function enqueue(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function configFilePath() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return '';
    return path.join(ctx.dataDir, CONFIG_FILE);
  }

  async function callWithRetry(method, params, expectedGen) {
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
      if (!ctx || expectedGen !== generation) return null;
      let res;
      try {
        res = await ctx.api.call(method, params);
      } catch (err) {
        res = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      if (!ctx || expectedGen !== generation) return null;
      if (Array.isArray(res) || (res && res.ok === true)) return res;
      const errCode = res && res.error ? String(res.error) : '';
      if (!TRANSIENT_ERRORS.has(errCode) || attempt === MAX_TRANSIENT_RETRIES) {
        return res;
      }
      await sleep(retryDelayMs);
    }
    return null;
  }

  async function syncEnabledTargets(trigger, expectedGen) {
    if (!ctx || expectedGen !== generation) return null;
    const mode = modeOf();
    if (!config.enabled) {
      return record('skip-disabled', 'プラグイン設定で無効化されています', { trigger });
    }
    if (mode === 'legacy') {
      return record('skip-legacy', 'legacy モードのため制御しません', { trigger });
    }
    if (!ctx.obs || typeof ctx.obs.isStreaming !== 'function') {
      return record('no-obs', 'OBS 状態を取得できません', { trigger });
    }
    let streaming = false;
    try {
      streaming = (await ctx.obs.isStreaming()) === true;
    } catch (_) {
      streaming = false;
    }
    if (expectedGen !== generation) return null;
    if (!streaming) {
      return record('skip-offline', 'OBS が配信中ではないため開始しません', { trigger });
    }
    if (!ctx.api || typeof ctx.api.call !== 'function') {
      return record('error', 'api.call が利用できません', { trigger });
    }

    const targetsRes = await callWithRetry('engine.listTargets', {}, expectedGen);
    if (!targetsRes) return null;
    const targets = Array.isArray(targetsRes)
      ? targetsRes
      : (targetsRes && Array.isArray(targetsRes.targets) ? targetsRes.targets : null);
    if (!targets) {
      return record('error', 'engine.listTargets の結果が不正です', { trigger });
    }

    const startedIds = [];
    const skippedIds = [];
    const failedIds = [];
    const excludeDestSet = new Set(config.excludeDestinationIds);
    const excludeTargetSet = new Set(config.excludeTargetIds);

    for (const target of targets) {
      if (!target || target.main === true) continue;
      if (target.enabled !== true) continue;

      const targetId = target.id != null ? String(target.id) : '';
      const isLinked = target.linked === true && Boolean(target.destinationId);

      if (!isLinked && !config.includeUnlinkedTargets) continue;

      const actionId = isLinked ? String(target.destinationId) : targetId;
      if (!actionId) continue;

      if ((isLinked && excludeDestSet.has(actionId)) || (targetId && excludeTargetSet.has(targetId))) {
        skippedIds.push(actionId);
        continue;
      }
      if (SENDING_STATES.has(String(target.state || ''))) {
        skippedIds.push(actionId);
        continue;
      }
      if (mode === 'shadow') {
        startedIds.push(actionId);
        continue;
      }

      const method = isLinked ? 'destination.start' : 'engine.start';
      const startRes = await callWithRetry(method, { id: actionId }, expectedGen);
      if (!startRes) return null;
      if (startRes.ok === true) {
        startedIds.push(actionId);
        log('info', `obs-start-sync: started ${actionId} via ${method} on ${trigger}`);
      } else {
        failedIds.push({ id: actionId, method, error: String(startRes.error || 'unknown') });
        log('warn', `obs-start-sync: failed to start ${actionId} via ${method}: ${startRes.error || 'unknown'}`);
      }
    }

    state.startedIds = startedIds;
    state.skippedIds = skippedIds;
    state.failedIds = failedIds;

    if (mode === 'shadow') {
      return record('shadow-would-start', `[shadow] 開始予定: ${startedIds.length}件`, {
        trigger,
        startedIds,
        skippedIds
      });
    }
    if (failedIds.length > 0 && startedIds.length === 0) {
      return record('error', `配信開始に失敗しました (${failedIds.length}件)`, {
        trigger,
        startedIds,
        skippedIds,
        failedIds
      });
    }
    return record(
      startedIds.length > 0 ? 'started' : 'noop',
      startedIds.length > 0
        ? `OBS配信開始に連動して ${startedIds.length}件を開始しました`
        : '開始対象の未配信先はありませんでした',
      { trigger, startedIds, skippedIds, failedIds }
    );
  }

  async function loadConfigFromStorage() {
    const file = configFilePath();
    if (file) {
      try {
        if (fs.existsSync(file)) {
          const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
          config = normalizeConfig(raw);
          return;
        }
      } catch (err) {
        log('warn', `obs-start-sync: config read failed: ${err && err.message ? err.message : String(err)}`);
      }
    }
    if (ctx && ctx.storage && typeof ctx.storage.get === 'function') {
      try {
        const saved = await ctx.storage.get(CONFIG_KEY);
        config = normalizeConfig(saved || DEFAULT_CONFIG);
        return;
      } catch (_) { /* fall through */ }
    }
    config = normalizeConfig(DEFAULT_CONFIG);
  }

  async function saveConfigToStorage(nextConfig) {
    config = normalizeConfig(nextConfig);
    const file = configFilePath();
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
      return config;
    }
    if (ctx && ctx.storage && typeof ctx.storage.set === 'function') {
      await ctx.storage.set(CONFIG_KEY, config);
    }
    return config;
  }

  async function load(pluginCtx) {
    ctx = pluginCtx;
    await loadConfigFromStorage();
  }

  async function fetchTwitchSiteLive() {
    if (!ctx || !ctx.peers || typeof ctx.peers.run !== 'function') return null;
    try {
      const res = await ctx.peers.run('site-twitch', 'getStatus', []);
      if (res && res.result === 'ok' && res.value && typeof res.value.live === 'boolean') {
        return res.value.live;
      }
      if (res && typeof res.live === 'boolean') {
        return res.live;
      }
    } catch (_) { /* ignore peer read errors */ }
    return null;
  }

  async function fetchTargetStatsMap() {
    const map = new Map();
    if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') return map;
    try {
      const res = await ctx.api.call('engine.targetStats', {});
      const list = res && Array.isArray(res.targets) ? res.targets : [];
      for (const row of list) {
        if (row && typeof row.id === 'string') map.set(row.id, row);
      }
    } catch (_) { /* stats optional */ }
    return map;
  }

  async function restoreFailoverTarget(expectedGen) {
    const targetId = twitchFailoverTargetId;
    if (!targetId) return;
    twitchFailoverTargetId = '';
    if (!ctx || expectedGen !== generation || modeOf() !== 'live') return;
    if (!ctx.api || typeof ctx.api.call !== 'function') return;
    try {
      await ctx.api.call('engine.setEnabled', { id: targetId, enabled: false });
      log('info', `obs-start-sync: restored twitch failover target ${targetId} enabled=false`);
    } catch (err) {
      log('warn', `obs-start-sync: restore failover target failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  async function executeTwitchReconnect(expectedGen, mainTarget, subTarget, reason) {
    lastTwitchReconnectAt = nowFn();
    twitchOfflineStreak = 0;

    if (subTarget && SENDING_STATES.has(subTarget.state)) {
      try {
        await ctx.api.call('engine.stop', { id: subTarget.id });
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
        if (!ctx || expectedGen !== generation) return { ok: false, error: 'reloaded' };
        const startRes = await ctx.api.call('engine.start', { id: subTarget.id });
        const ok = startRes && startRes.ok === true;
        log(ok ? 'info' : 'warn', `obs-start-sync: ${reason} target=${subTarget.id} ok=${ok}`);
        record(ok ? 'twitch-reconnect' : 'error', reason, { targetId: subTarget.id, ok });
        return { ok, targetId: subTarget.id, reason };
      } catch (err) {
        log('warn', `obs-start-sync: ${reason} error: ${err && err.message ? err.message : String(err)}`);
        record('error', reason, { targetId: subTarget.id, ok: false });
        return { ok: false, targetId: subTarget.id, reason };
      }
    }

    if (!mainTarget || !SENDING_STATES.has(mainTarget.state)) {
      return { ok: true, skipped: 'not-sending' };
    }

    reconnectingMain = true;
    try {
      try {
        await ctx.api.call('plugin.raid-twitch.suppressNext', { ms: 30000, reason });
      } catch (err) {
        log('warn', `obs-start-sync: raid-twitch suppressNext failed: ${err && err.message ? err.message : String(err)}`);
      }
      const stopRes = await ctx.api.call('engine.stop', { id: mainTarget.id });
      if (!stopRes || stopRes.ok !== true) {
        log('warn', `obs-start-sync: ${reason} engine.stop(main) failed`);
        record('error', reason, { targetId: mainTarget.id, ok: false });
        return { ok: false, targetId: mainTarget.id, reason };
      }
      const waitDeadline = Date.now() + stopWaitTimeoutMs;
      while (Date.now() < waitDeadline) {
        if (!ctx || expectedGen !== generation) return { ok: false, error: 'reloaded' };
        let stillStreaming = false;
        try {
          stillStreaming = ctx.obs && typeof ctx.obs.isStreaming === 'function'
            ? (await ctx.obs.isStreaming()) === true
            : false;
        } catch (_) {
          stillStreaming = false;
        }
        if (!stillStreaming) break;
        await new Promise((r) => setTimeout(r, stopWaitStepMs));
      }
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
      if (!ctx || expectedGen !== generation) return { ok: false, error: 'reloaded' };

      let ok = false;
      let lastError = '';
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (!ctx || expectedGen !== generation) return { ok: false, error: 'reloaded' };
        let startRes;
        try {
          startRes = await ctx.api.call('engine.start', { id: mainTarget.id });
        } catch (err) {
          startRes = { ok: false, error: err && err.message ? err.message : String(err) };
        }
        if (startRes && startRes.ok === true) {
          ok = true;
          lastError = '';
          break;
        }
        lastError = startRes && startRes.error ? String(startRes.error) : 'unknown';
        await new Promise((r) => setTimeout(r, Math.max(retryDelayMs, 500)));
      }
      if (ok) {
        twitchMainStartedAt = nowFn();
      }
      log(ok ? 'info' : 'warn', `obs-start-sync: ${reason} target=${mainTarget.id} ok=${ok}${lastError ? ` error=${lastError}` : ''}`);
      record(ok ? 'twitch-main-reconnect' : 'error', reason, ok ? { targetId: mainTarget.id, ok } : { targetId: mainTarget.id, ok, error: lastError });
      return ok ? { ok, targetId: mainTarget.id, reason } : { ok, targetId: mainTarget.id, reason, error: lastError };
    } catch (err) {
      log('warn', `obs-start-sync: ${reason} error: ${err && err.message ? err.message : String(err)}`);
      record('error', reason, { targetId: mainTarget.id, ok: false });
      return { ok: false, targetId: mainTarget.id, reason };
    } finally {
      reconnectingMain = false;
    }
  }

  async function checkTwitchHealth(expectedGen) {
    if (!ctx || expectedGen !== generation) return;
    if (!config.enabled || modeOf() !== 'live') return;
    if (!ctx.api || typeof ctx.api.call !== 'function') return;

    const now = nowFn();
    if (now - lastTwitchCheckAt < twitchCheckIntervalMs) return;
    lastTwitchCheckAt = now;
    if (lastTwitchReconnectAt > 0 && now - lastTwitchReconnectAt < twitchCooldownMs) return;

    let targets;
    try {
      targets = await ctx.api.call('engine.listTargets', {});
    } catch (_) {
      return;
    }
    if (!Array.isArray(targets) || !ctx || expectedGen !== generation) return;

    const mainTarget = targets.find((t) => t && t.main === true && t.site === 'twitch');
    const subTarget = targets.find((t) => t && t.main !== true && t.site === 'twitch');
    if (!mainTarget && !subTarget) return;

    const statsMap = await fetchTargetStatsMap();
    if (!ctx || expectedGen !== generation) return;

    const subSending = !!(subTarget && SENDING_STATES.has(subTarget.state));
    const mainSending = !!(mainTarget && SENDING_STATES.has(mainTarget.state));
    if (!mainSending && !subSending) {
      twitchOfflineStreak = 0;
      return;
    }

    const siteLive = await fetchTwitchSiteLive();
    if (!ctx || expectedGen !== generation) return;
    if (siteLive === true) {
      twitchOfflineStreak = 0;
    } else if (siteLive === false) {
      twitchOfflineStreak += 1;
    }

    // Case 1: Twitch sub-target is active; stop+start only that sub-target (0s impact on other streams, no auto-raid).
    if (subSending) {
      const subStat = statsMap.get(subTarget.id);
      const subDuration = subStat && Number.isFinite(subStat.durationMs) ? subStat.durationMs : 0;
      const hitLimit = subDuration >= twitchMaxDurationMs;
      const confirmedOffline = siteLive === false && twitchOfflineStreak >= TWITCH_OFFLINE_CONFIRM_COUNT && subDuration >= twitchStartupGraceMs;
      if (!hitLimit && !confirmedOffline) return;
      const reason = hitLimit ? 'twitch-48h-sub-reconnect' : 'twitch-offline-sub-reconnect';
      await executeTwitchReconnect(expectedGen, mainTarget, subTarget, reason);
      return;
    }

    // Case 2: Main output (obs-main) is Twitch; proactively suppress raid-twitch and briefly restart OBS main output at 47h50m (or confirmed offline).
    if (!twitchMainStartedAt) twitchMainStartedAt = now;
    const inferredElapsedMs = Math.max(0, now - twitchMainStartedAt);

    const hitMainLimit = inferredElapsedMs >= twitchMaxDurationMs;
    const confirmedMainOffline = siteLive === false && twitchOfflineStreak >= TWITCH_OFFLINE_CONFIRM_COUNT && inferredElapsedMs >= twitchStartupGraceMs;
    if (!hitMainLimit && !confirmedMainOffline) return;

    const reason = hitMainLimit ? 'twitch-48h-main-reconnect' : 'twitch-offline-main-reconnect';
    await executeTwitchReconnect(expectedGen, mainTarget, subTarget, reason);
  }

  async function handleNotifyTwitchOffline(expectedGen) {
    if (!ctx || expectedGen !== generation) return { ok: false, skipped: 'reloaded' };
    if (!config.enabled || modeOf() !== 'live') return { ok: true, skipped: 'inactive' };
    if (reconnectingMain) return { ok: true, skipped: 'reconnecting' };
    const now = nowFn();
    if (lastTwitchReconnectAt > 0 && now - lastTwitchReconnectAt < twitchCooldownMs) {
      return { ok: true, skipped: 'cooldown' };
    }
    let streaming = false;
    try {
      streaming = ctx.obs && typeof ctx.obs.isStreaming === 'function'
        ? (await ctx.obs.isStreaming()) === true
        : false;
    } catch (_) {
      streaming = false;
    }
    if (!streaming) return { ok: true, skipped: 'obs-stopped' };
    if (twitchMainStartedAt > 0 && now - twitchMainStartedAt < Math.min(twitchStartupGraceMs, 30000)) {
      return { ok: true, skipped: 'startup-grace' };
    }
    if (!ctx.api || typeof ctx.api.call !== 'function') return { ok: false, skipped: 'api-unavailable' };

    let targets;
    try {
      targets = await ctx.api.call('engine.listTargets', {});
    } catch (_) {
      return { ok: false, error: 'list-targets-failed' };
    }
    if (!Array.isArray(targets) || !ctx || expectedGen !== generation) return { ok: false, skipped: 'reloaded' };

    const mainTarget = targets.find((t) => t && t.main === true && t.site === 'twitch');
    const subTarget = targets.find((t) => t && t.main !== true && t.site === 'twitch');
    if (!mainTarget && !subTarget) return { ok: true, skipped: 'no-twitch-target' };

    const reason = subTarget && SENDING_STATES.has(subTarget.state)
      ? 'twitch-eventsub-sub-reconnect'
      : 'twitch-eventsub-main-reconnect';
    log('info', `obs-start-sync: EventSub stream.offline triggered ${reason}`);
    return executeTwitchReconnect(expectedGen, mainTarget, subTarget, reason);
  }

  async function pollStreamingTransition(expectedGen) {
    if (!ctx || expectedGen !== generation || pollBusy) return;
    if (!ctx.obs || typeof ctx.obs.isStreaming !== 'function') return;
    pollBusy = true;
    try {
      let streaming = false;
      try {
        streaming = (await ctx.obs.isStreaming()) === true;
      } catch (_) {
        streaming = false;
      }
      if (!ctx || expectedGen !== generation) return;
      if (streaming && !wasStreaming) {
        wasStreaming = true;
        twitchMainStartedAt = nowFn();
        twitchOfflineStreak = 0;
        enqueue(() => syncEnabledTargets('obs-poll-fallback', expectedGen));
      } else if (streaming && wasStreaming) {
        enqueue(() => checkTwitchHealth(expectedGen));
      } else if (!streaming) {
        if (wasStreaming && !reconnectingMain) {
          wasStreaming = false;
          twitchMainStartedAt = 0;
          twitchOfflineStreak = 0;
          enqueue(() => restoreFailoverTarget(expectedGen));
        }
      }
    } finally {
      pollBusy = false;
    }
  }

  async function start() {
    if (!ctx) return;
    generation += 1;
    unsubs = [];
    wasStreaming = false;
    pollBusy = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    if (ctx.obs && typeof ctx.obs.on === 'function') {
      unsubs.push(ctx.obs.on('StreamStateChanged', (payload) => {
        if (isStreamStartedPayload(payload)) {
          wasStreaming = true;
          twitchMainStartedAt = nowFn();
          twitchOfflineStreak = 0;
          const expectedGen = generation;
          enqueue(() => syncEnabledTargets('obs-stream-started', expectedGen));
          return;
        }
        if (payload && payload.outputActive === false && !reconnectingMain) {
          wasStreaming = false;
          twitchMainStartedAt = 0;
          twitchOfflineStreak = 0;
          const expectedGen = generation;
          enqueue(() => restoreFailoverTarget(expectedGen));
        }
      }));
    }

    const expectedGen = generation;
    pollTimer = setInterval(() => {
      pollStreamingTransition(expectedGen);
    }, pollIntervalMs);
    if (pollTimer && typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  async function stop() {
    generation += 1;
    wasStreaming = false;
    pollBusy = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const list = unsubs.slice();
    unsubs = [];
    for (const unsub of list) {
      try { if (typeof unsub === 'function') unsub(); } catch (_) { /* ignore */ }
    }
  }

  async function destroy() {
    await stop();
    ctx = null;
  }

  function health() {
    return {
      ok: true,
      mode: modeOf(),
      enabled: config.enabled,
      lastAction: state.lastAction,
      lastAt: state.lastAt
    };
  }

  async function getStatus() {
    return {
      ok: true,
      mode: modeOf(),
      config,
      state
    };
  }

  async function saveConfig(params) {
    const saved = await saveConfigToStorage(params);
    return { ok: true, config: saved };
  }

  async function syncNow() {
    const expectedGen = generation;
    const entry = await enqueue(() => syncEnabledTargets('manual-sync', expectedGen));
    return { ok: true, entry, state };
  }

  async function notifyTwitchOffline() {
    const expectedGen = generation;
    return enqueue(() => handleNotifyTwitchOffline(expectedGen));
  }

  async function onAction(action, params) {
    if (action === 'getStatus') return getStatus();
    if (action === 'saveConfig') return saveConfig(params);
    if (action === 'syncNow') return syncNow();
    if (action === 'notifyTwitchOffline') return notifyTwitchOffline();
    return { ok: false, error: 'unknown-action' };
  }

  const actions = {
    getStatus,
    saveConfig,
    syncNow,
    notifyTwitchOffline
  };

  return { load, start, stop, destroy, health, actions, onAction };
}

const instance = createObsStartSync();

module.exports = {
  load: (ctx) => instance.load(ctx),
  start: () => instance.start(),
  stop: () => instance.stop(),
  destroy: () => instance.destroy(),
  health: () => instance.health(),
  actions: instance.actions,
  onAction: (action, params) => instance.onAction(action, params),
  createObsStartSync,
  normalizeConfig,
  isStreamStartedPayload
};
