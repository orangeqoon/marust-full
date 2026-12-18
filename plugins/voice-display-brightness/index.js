'use strict';

const { parseBrightnessCommand } = require('./lib/parser');
const { createDeduper } = require('./lib/deduper');
const { createStore } = require('./lib/store');
const { createExecutor } = require('./lib/executor');

const DEFAULT_MAX_LOGS = 50;
const UPDATED_TOPIC = 'voiceDisplayBrightness.updated';
const VOICE_INLET_ID = 'voice-inlet';
const VOICE_UTTERANCE_TOPIC = 'voice.utterance';

const SUPPRESS_MESSAGES = Object.freeze({
  expired: '期限切れの発話のため破棄しました',
  'duplicate-id': '重複した発話IDのためスキップしました',
  cooldown: 'クールダウン中のためスキップしました',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Create a voice-display-brightness Marust v2 plugin instance.
 * Supports dependency injection (store, executor, deduper, now) for deterministic testing.
 * @param {{
 *   store?: object,
 *   executor?: object,
 *   deduper?: object,
 *   now?: () => number,
 *   maxLogs?: number,
 *   env?: Record<string, string | undefined>
 * }} [opts]
 */
function createPlugin(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxLogs =
    Number.isInteger(options.maxLogs) && options.maxLogs >= 1
      ? options.maxLogs
      : DEFAULT_MAX_LOGS;

  let ctx = null;
  let store = null;
  let executor = null;
  let deduper = null;
  let started = false;
  let destroyed = false;
  let logs = [];
  let logSeq = 0;
  let lastVoiceAt = null;
  let lastReceivedAt = null;
  let lastVoiceSource = '';
  let lastMatchAt = null;
  let lastExecutionAt = null;
  let lastAppliedPercent = null;
  let cachedMonitors = [];
  let executionQueue = Promise.resolve();
  let lifecycleGen = 0;

  function enqueueExecution(fn) {
    const expectedGen = lifecycleGen;
    const task = executionQueue.then(() => {
      if (destroyed || expectedGen !== lifecycleGen) {
        return { ok: false, error: 'plugin-destroyed' };
      }
      return fn(expectedGen);
    });
    executionQueue = task.catch((err) => {
      logHost(
        'error',
        `execution queue task failed: ${err && err.message ? err.message : String(err)}`,
      );
    });
    return task;
  }

  function bind(nextCtx) {
    if (nextCtx && !destroyed) {
      ctx = nextCtx;
    }
  }

  function isoNow() {
    return new Date(nowFn()).toISOString();
  }

  function currentMode() {
    if (!ctx || typeof ctx.mode !== 'function') {
      return 'legacy';
    }
    try {
      const value = ctx.mode();
      if (value === 'legacy' || value === 'shadow' || value === 'live') {
        return value;
      }
    } catch (_) {
      return 'legacy';
    }
    return 'legacy';
  }

  function logHost(level, message) {
    if (ctx && typeof ctx.logger === 'function') {
      try {
        ctx.logger(level, String(message || ''));
      } catch (_) {
        // Ignore logger failures
      }
    }
  }

  function safeText(text) {
    const raw = text == null ? '' : String(text);
    if (ctx && typeof ctx.redact === 'function') {
      try {
        return ctx.redact(raw);
      } catch (_) {
        // Fall through
      }
    }
    return raw.slice(0, 300);
  }

  function getStoreDataSafe() {
    if (!store || typeof store.getData !== 'function') {
      return {
        version: 1,
        enabled: true,
        targetScope: 'all',
        minBrightness: 5,
        dedupeSec: 1.5,
        maxUtteranceAgeSec: 30,
      };
    }
    return store.getData();
  }

  function syncDeduperOptions(data) {
    if (!deduper || typeof deduper.setOptions !== 'function' || !data) {
      return;
    }
    deduper.setOptions({
      dedupeSec: data.dedupeSec,
      maxUtteranceAgeSec: data.maxUtteranceAgeSec,
    });
  }

  function publishUpdated(kind) {
    if (destroyed || !ctx || !ctx.bus || typeof ctx.bus.publish !== 'function') {
      return;
    }
    const eventName =
      (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) ||
      'plugin.dataChanged';
    try {
      ctx.bus.publish(eventName, {
        topic: UPDATED_TOPIC,
        kind: String(kind || 'state'),
        at: isoNow(),
      });
    } catch (_) {
      // Ignore event bus failures
    }
  }

  function pushLog(entry) {
    logSeq += 1;
    const record = {
      id: `log-${logSeq}`,
      at: entry.at || isoNow(),
      source: String(entry.source || VOICE_INLET_ID),
      mode: String(entry.mode || currentMode()),
      utteranceId: String(entry.utteranceId || ''),
      text: safeText(entry.text || ''),
      matched: Boolean(entry.matched),
      phrase: entry.phrase || null,
      requestedPercent:
        typeof entry.requestedPercent === 'number' ? entry.requestedPercent : null,
      appliedPercent:
        typeof entry.appliedPercent === 'number' ? entry.appliedPercent : null,
      outcome: String(entry.outcome || ''),
      status: String(entry.status || ''),
      ok: Boolean(entry.ok),
      message: safeText(entry.message || ''),
    };
    logs.unshift(record);
    if (logs.length > maxLogs) {
      logs.length = maxLogs;
    }
    return record;
  }

  function ensureReady(nextCtx) {
    bind(nextCtx);
    return !destroyed && Boolean(store);
  }

  function applyMinGuard(percent, minBrightness) {
    const minVal =
      typeof minBrightness === 'number' && Number.isFinite(minBrightness)
        ? Math.max(0, Math.min(50, Math.round(minBrightness)))
        : 0;
    const effective = Math.max(minVal, percent);
    return {
      effectivePercent: effective,
      clamped: effective !== percent,
      minBrightness: minVal,
    };
  }

  async function processUtterance(utterance, modeSnapshot, gen = lifecycleGen) {
    if (destroyed || gen !== lifecycleGen || !store || !deduper || !executor) {
      return;
    }

    const data = getStoreDataSafe();
    const parsed = parseBrightnessCommand(utterance.text);

    if (!parsed.matched) {
      const guard = deduper.checkUtterance(utterance, false);
      if (!guard.ok) {
        pushLog({
          source: VOICE_INLET_ID,
          mode: modeSnapshot,
          utteranceId: utterance.utteranceId,
          text: utterance.text,
          matched: false,
          requestedPercent: parsed.rawPercent,
          outcome: guard.reason,
          status: guard.reason,
          ok: true,
          message: SUPPRESS_MESSAGES[guard.reason] || guard.reason,
        });
        publishUpdated('logs');
        return;
      }
      deduper.remember(utterance, false);
      const isOutOfRange = parsed.reason === 'out-of-range';
      pushLog({
        source: VOICE_INLET_ID,
        mode: modeSnapshot,
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: false,
        phrase: parsed.phrase,
        requestedPercent: parsed.rawPercent,
        outcome: isOutOfRange ? 'out-of-range' : 'no-match',
        status: isOutOfRange ? 'out-of-range' : 'no-match',
        ok: !isOutOfRange,
        message: isOutOfRange
          ? `範囲外の数値 (${parsed.rawPercent}%) のため無視しました (0〜100のみ対応)`
          : '合言葉に一致しませんでした',
      });
      publishUpdated('logs');
      return;
    }

    lastMatchAt = isoNow();

    const guard = deduper.checkUtterance(utterance, true);
    if (!guard.ok) {
      pushLog({
        source: VOICE_INLET_ID,
        mode: modeSnapshot,
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: true,
        phrase: parsed.phrase,
        requestedPercent: parsed.percent,
        outcome: guard.reason,
        status: guard.reason,
        ok: true,
        message: SUPPRESS_MESSAGES[guard.reason] || guard.reason,
      });
      publishUpdated('logs');
      return;
    }

    const guarded = applyMinGuard(parsed.percent, data.minBrightness);
    const targetPercent = guarded.effectivePercent;

    if (modeSnapshot === 'shadow') {
      deduper.remember(utterance, true);
      pushLog({
        source: VOICE_INLET_ID,
        mode: 'shadow',
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: true,
        phrase: parsed.phrase,
        requestedPercent: parsed.percent,
        appliedPercent: targetPercent,
        outcome: 'dry-run',
        status: 'dry-run',
        ok: true,
        message: `dry-run: ディスプレイ明るさ ${targetPercent}%${guarded.clamped ? ` (下限 ${guarded.minBrightness}% 適用)` : ''}`,
      });
      logHost('info', `shadow match: brightness ${targetPercent}%`);
      publishUpdated('logs');
      return;
    }

    if (!data.enabled) {
      pushLog({
        source: VOICE_INLET_ID,
        mode: modeSnapshot,
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: true,
        phrase: parsed.phrase,
        requestedPercent: parsed.percent,
        appliedPercent: targetPercent,
        outcome: 'disabled',
        status: 'disabled',
        ok: true,
        message: '無効状態のため実行しませんでした',
      });
      publishUpdated('logs');
      return;
    }

    deduper.remember(utterance, true);

    let execRes;
    try {
      execRes = await executor.setBrightness(targetPercent, {
        targetScope: data.targetScope,
      });
    } catch (err) {
      execRes = {
        ok: false,
        status: 'execution-error',
        error: err && err.message ? err.message : String(err),
        message: err && err.message ? err.message : String(err),
      };
    }

    if (destroyed || gen !== lifecycleGen) {
      return;
    }

    lastExecutionAt = isoNow();
    const ok = Boolean(execRes && execRes.ok);
    if (ok) {
      lastAppliedPercent = targetPercent;
    }
    if (execRes && Array.isArray(execRes.monitors)) {
      cachedMonitors = execRes.monitors;
    }

    const clampNote = guarded.clamped
      ? `（要求 ${parsed.percent}% → 下限ガード ${targetPercent}%）`
      : '';
    const message = `${(execRes && (execRes.message || execRes.error)) || (ok ? '実行しました' : '実行に失敗しました')}${clampNote}`;

    pushLog({
      source: VOICE_INLET_ID,
      mode: modeSnapshot,
      utteranceId: utterance.utteranceId,
      text: utterance.text,
      matched: true,
      phrase: parsed.phrase,
      requestedPercent: parsed.percent,
      appliedPercent: ok ? targetPercent : null,
      outcome: ok ? 'executed' : 'failed',
      status: (execRes && execRes.status) || (ok ? 'executed' : 'failed'),
      ok,
      message,
    });
    logHost(ok ? 'info' : 'warn', `brightness ${targetPercent}% -> ${ok ? 'executed' : 'failed'}`);
    publishUpdated('execution');
  }

  function load(nextCtx) {
    lifecycleGen += 1;
    destroyed = false;
    started = false;
    ctx = nextCtx || null;
    logs = [];
    logSeq = 0;
    lastVoiceAt = null;
    lastReceivedAt = null;
    lastVoiceSource = '';
    lastMatchAt = null;
    lastExecutionAt = null;
    lastAppliedPercent = null;
    cachedMonitors = [];
    executionQueue = Promise.resolve();

    const envObj = options.env || process.env;
    if (options.store) {
      store = options.store;
    } else {
      const dataDir = ctx && typeof ctx.dataDir === 'string' ? ctx.dataDir : '';
      if (!dataDir) {
        throw new Error('voice-display-brightness requires ctx.dataDir');
      }
      store = createStore({ dataDir });
    }

    const loadRes = store.load();
    if (loadRes && loadRes.ok === false) {
      logHost('warn', store.getLoadError() || loadRes.error || 'failed to load settings.json');
    }

    const data = getStoreDataSafe();
    if (options.deduper) {
      deduper = options.deduper;
      syncDeduperOptions(data);
    } else {
      deduper = createDeduper({
        dedupeSec: data.dedupeSec,
        maxUtteranceAgeSec: data.maxUtteranceAgeSec,
        now: nowFn,
      });
    }

    executor = options.executor || createExecutor({ env: envObj });
  }

  function start(nextCtx) {
    bind(nextCtx);
    started = true;
  }

  function stop(nextCtx) {
    bind(nextCtx);
    started = false;
  }

  function destroy() {
    lifecycleGen += 1;
    destroyed = true;
    started = false;
    executionQueue = Promise.resolve();
    logs = [];
    cachedMonitors = [];
    ctx = null;
    store = null;
    executor = null;
    deduper = null;
  }

  function health() {
    const ok = !destroyed && Boolean(store);
    const data = ok ? getStoreDataSafe() : null;
    return {
      ok,
      running: ok && started,
      mode: currentMode(),
      enabled: data ? Boolean(data.enabled) : false,
      targetScope: data ? data.targetScope : 'all',
      minBrightness: data ? data.minBrightness : 5,
      lastAppliedPercent,
      loadError:
        ok && typeof store.getLoadError === 'function'
          ? String(store.getLoadError() || '')
          : '',
    };
  }

  function onEvent(name, payload, meta) {
    if (destroyed || !store) {
      return;
    }
    if (name !== 'plugin.dataChanged') {
      return;
    }
    if (!meta || meta.source !== VOICE_INLET_ID) {
      return;
    }
    if (!payload || payload.topic !== VOICE_UTTERANCE_TOPIC) {
      return;
    }
    if (typeof payload.text !== 'string' || !payload.text.trim()) {
      return;
    }

    const mode = currentMode();
    if (mode === 'legacy') {
      return;
    }

    const nowIso = isoNow();
    const receivedAt =
      typeof payload.receivedAt === 'string' && payload.receivedAt.trim()
        ? payload.receivedAt.trim()
        : nowIso;
    const utterance = {
      text: payload.text,
      utteranceId: payload.utteranceId != null ? String(payload.utteranceId) : '',
      receivedAt,
      source: typeof payload.source === 'string' ? payload.source : '',
    };

    lastVoiceAt = nowIso;
    lastReceivedAt = receivedAt;
    lastVoiceSource = utterance.source;

    enqueueExecution((gen) => processUtterance(utterance, mode, gen));
  }

  function actionGetState(_params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const data = getStoreDataSafe();
    return {
      ok: true,
      mode: currentMode(),
      enabled: Boolean(data.enabled),
      targetScope: data.targetScope,
      minBrightness: data.minBrightness,
      dedupeSec: data.dedupeSec,
      maxUtteranceAgeSec: data.maxUtteranceAgeSec,
      loadError:
        typeof store.getLoadError === 'function'
          ? String(store.getLoadError() || '')
          : '',
      lastVoiceAt,
      lastReceivedAt,
      lastVoiceSource,
      lastMatchAt,
      lastExecutionAt,
      lastAppliedPercent,
      monitors: cachedMonitors.slice(),
      logCount: logs.length,
      running: started && !destroyed,
    };
  }

  function actionParsePreview(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    if (!params || typeof params.text !== 'string') {
      return { ok: false, error: 'text must be a string' };
    }
    const data = getStoreDataSafe();
    const parsed = parseBrightnessCommand(params.text);
    const guarded = parsed.matched
      ? applyMinGuard(parsed.percent, data.minBrightness)
      : { effectivePercent: null, clamped: false, minBrightness: data.minBrightness };

    return {
      ok: true,
      text: params.text,
      normalizedText: parsed.normalizedText,
      matched: parsed.matched,
      reason: parsed.reason,
      phrase: parsed.phrase,
      requestedPercent: parsed.matched ? parsed.percent : parsed.rawPercent,
      effectivePercent: guarded.effectivePercent,
      clamped: guarded.clamped,
      minBrightness: guarded.minBrightness,
      globalEnabled: Boolean(data.enabled),
      mode: currentMode(),
    };
  }

  function actionGetLogs(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const rawLimit = params && params.limit;
    const limit =
      Number.isInteger(rawLimit) && rawLimit >= 1
        ? Math.min(rawLimit, maxLogs)
        : maxLogs;
    return {
      ok: true,
      logs: logs.slice(0, limit).map((row) => ({ ...row })),
      total: logs.length,
    };
  }

  async function actionProbeMonitors(_params, nextCtx) {
    if (!ensureReady(nextCtx) || !executor) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    try {
      const res = await executor.probeMonitors();
      if (destroyed) {
        return { ok: false, error: 'plugin-destroyed' };
      }
      if (Array.isArray(res.monitors)) {
        cachedMonitors = res.monitors;
      }
      publishUpdated('monitors');
      return {
        ok: Boolean(res.ok),
        monitors: cachedMonitors.slice(),
        error: res.error || '',
      };
    } catch (err) {
      return {
        ok: false,
        monitors: [],
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  function actionSaveSettings(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const src = isPlainObject(params && params.settings)
      ? params.settings
      : isPlainObject(params)
        ? params
        : null;
    if (!src) {
      return { ok: false, error: 'settings object is required' };
    }
    const res = store.save(src);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    syncDeduperOptions(res.data);
    publishUpdated('settings');
    return {
      ok: true,
      settings: res.data,
    };
  }

  function actionToggleEnabled(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const current = getStoreDataSafe();
    const nextEnabled =
      typeof (params && params.enabled) === 'boolean'
        ? params.enabled
        : !current.enabled;
    const res = store.save({ enabled: nextEnabled });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    publishUpdated('settings');
    return {
      ok: true,
      enabled: res.data.enabled,
      settings: res.data,
    };
  }

  async function actionSetBrightness(params, nextCtx) {
    if (!ensureReady(nextCtx) || !executor) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const rawPercent = params && params.percent;
    const parsedNum = Number(rawPercent);
    if (!Number.isInteger(parsedNum) || parsedNum < 0 || parsedNum > 100) {
      return { ok: false, error: 'percent must be an integer between 0 and 100' };
    }

    return enqueueExecution(async (gen) => {
      if (destroyed || gen !== lifecycleGen || !store || !executor) {
        return { ok: false, error: 'plugin-destroyed' };
      }

      const data = getStoreDataSafe();
      const applyGuard = !(params && params.bypassMinGuard === true);
      const guarded = applyGuard
        ? applyMinGuard(parsedNum, data.minBrightness)
        : { effectivePercent: parsedNum, clamped: false, minBrightness: data.minBrightness };
      const targetPercent = guarded.effectivePercent;
      const scope =
        params && (params.targetScope === 'primary' || params.targetScope === 'all')
          ? params.targetScope
          : data.targetScope;

      let execRes;
      try {
        execRes = await executor.setBrightness(targetPercent, { targetScope: scope });
      } catch (err) {
        execRes = {
          ok: false,
          status: 'execution-error',
          error: err && err.message ? err.message : String(err),
          message: err && err.message ? err.message : String(err),
        };
      }

      if (destroyed || gen !== lifecycleGen) {
        return { ok: false, error: 'plugin-destroyed' };
      }

      lastExecutionAt = isoNow();
      const ok = Boolean(execRes && execRes.ok);
      if (ok) {
        lastAppliedPercent = targetPercent;
      }
      if (execRes && Array.isArray(execRes.monitors)) {
        cachedMonitors = execRes.monitors;
      }

      const clampNote = guarded.clamped
        ? `（指定 ${parsedNum}% → 下限ガード ${targetPercent}%）`
        : '';
      const message = `${(execRes && (execRes.message || execRes.error)) || (ok ? '実行しました' : '実行に失敗しました')}${clampNote}`;

      pushLog({
        source: 'manual-ui',
        mode: currentMode(),
        utteranceId: '',
        text: `手動設定 ${parsedNum}%`,
        matched: true,
        phrase: 'manual',
        requestedPercent: parsedNum,
        appliedPercent: ok ? targetPercent : null,
        outcome: ok ? 'executed' : 'failed',
        status: (execRes && execRes.status) || (ok ? 'executed' : 'failed'),
        ok,
        message,
      });
      logHost(ok ? 'info' : 'warn', `manual brightness ${targetPercent}% -> ${ok ? 'executed' : 'failed'}`);
      publishUpdated('execution');

      return {
        ok,
        percent: targetPercent,
        requestedPercent: parsedNum,
        clamped: guarded.clamped,
        status: (execRes && execRes.status) || (ok ? 'executed' : 'failed'),
        updatedCount: execRes && typeof execRes.updatedCount === 'number' ? execRes.updatedCount : 0,
        skippedCount: execRes && typeof execRes.skippedCount === 'number' ? execRes.skippedCount : 0,
        monitors: cachedMonitors.slice(),
        message,
        error: ok ? '' : (execRes && execRes.error) || message,
      };
    });
  }

  return {
    load,
    start,
    stop,
    destroy,
    health,
    onEvent,
    actions: {
      getState: actionGetState,
      parsePreview: actionParsePreview,
      getLogs: actionGetLogs,
      probeMonitors: actionProbeMonitors,
      saveSettings: actionSaveSettings,
      toggleEnabled: actionToggleEnabled,
      setBrightness: actionSetBrightness,
    },
  };
}

const defaultInstance = createPlugin();
defaultInstance.createPlugin = createPlugin;

module.exports = defaultInstance;
