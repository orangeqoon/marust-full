'use strict';

const { normalizePhrase } = require('./lib/normalizer');
const { findBestMatch, createDeduper } = require('./lib/matcher');
const { createStore } = require('./lib/store');
const { createExecutor } = require('./lib/executor');

const DEFAULT_MAX_LOGS = 50;
const UPDATED_TOPIC = 'voiceAppControl.updated';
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
 * Create a voice-app-control Marust v2 plugin instance.
 * Supports dependency injection (store, executor, deduper, now) for deterministic testing.
 * @param {{
 *   store?: object,
 *   executor?: object,
 *   deduper?: object,
 *   now?: () => number,
 *   maxLogs?: number,
 *   pluginDir?: string,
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
    // Keep the shared queue alive even if a queued task rejects unexpectedly.
    executionQueue = task.catch((err) => {
      logHost('error', `execution queue task failed: ${err && err.message ? err.message : String(err)}`);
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
        // Logging failures must not break plugin execution
      }
    }
  }

  function safeText(text) {
    const raw = text == null ? '' : String(text);
    if (ctx && typeof ctx.redact === 'function') {
      try {
        return ctx.redact(raw);
      } catch (_) {
        // Fall through to bounded raw string
      }
    }
    return raw.slice(0, 300);
  }

  function getStoreDataSafe() {
    if (!store || typeof store.getData !== 'function') {
      return {
        version: 1,
        enabled: false,
        dedupeSec: 3.0,
        maxUtteranceAgeSec: 30,
        importedCsvPaths: [],
        commands: [],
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
      // Event bus publish failures must not break actions or queue
    }
  }

  function pushLog(entry) {
    logSeq += 1;
    const record = {
      id: `log-${logSeq}`,
      at: entry.at || isoNow(),
      source: String(entry.source || 'voice-inlet'),
      mode: String(entry.mode || currentMode()),
      utteranceId: String(entry.utteranceId || ''),
      text: safeText(entry.text || ''),
      matched: Boolean(entry.matched),
      commandId: entry.commandId || null,
      commandName: entry.commandName || null,
      actionType: entry.actionType || null,
      phrase: entry.phrase || null,
      matchedBy: entry.matchedBy || null,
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

  async function processUtterance(utterance, modeSnapshot, gen = lifecycleGen) {
    if (destroyed || gen !== lifecycleGen || !store || !deduper) {
      return;
    }

    const data = getStoreDataSafe();
    const isInterim = Boolean(utterance.isInterim);
    const match = findBestMatch(utterance.text, data.commands, { interimOnly: isInterim });

    if (!match) {
      if (isInterim) {
        return;
      }
      const guard = deduper.checkUtterance(utterance, '');
      if (!guard.ok) {
        pushLog({
          source: VOICE_INLET_ID,
          mode: modeSnapshot,
          utteranceId: utterance.utteranceId,
          text: utterance.text,
          matched: false,
          outcome: guard.reason,
          status: guard.reason,
          ok: true,
          message: SUPPRESS_MESSAGES[guard.reason] || guard.reason,
        });
        publishUpdated('logs');
        return;
      }
      deduper.remember(utterance, '');
      pushLog({
        source: VOICE_INLET_ID,
        mode: modeSnapshot,
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: false,
        outcome: 'no-match',
        status: 'no-match',
        ok: true,
        message: '一致するコマンドなし',
      });
      publishUpdated('logs');
      return;
    }

    const cmd = match.command;
    lastMatchAt = isoNow();

    const guard = deduper.checkUtterance(utterance, cmd.id);
    if (!guard.ok) {
      pushLog({
        source: VOICE_INLET_ID,
        mode: modeSnapshot,
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: true,
        commandId: cmd.id,
        commandName: cmd.name,
        actionType: cmd.actionType,
        phrase: match.phrase,
        matchedBy: match.matchedBy,
        outcome: guard.reason,
        status: guard.reason,
        ok: true,
        message: SUPPRESS_MESSAGES[guard.reason] || guard.reason,
      });
      publishUpdated('logs');
      return;
    }

    if (modeSnapshot === 'shadow') {
      deduper.remember(utterance, cmd.id);
      pushLog({
        source: VOICE_INLET_ID,
        mode: 'shadow',
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: true,
        commandId: cmd.id,
        commandName: cmd.name,
        actionType: cmd.actionType,
        phrase: match.phrase,
        matchedBy: match.matchedBy,
        outcome: 'dry-run',
        status: 'dry-run',
        ok: true,
        message: `dry-run: ${cmd.actionType} (${cmd.name})`,
      });
      logHost('info', `shadow match: ${cmd.id} (${cmd.actionType})`);
      publishUpdated('logs');
      return;
    }

    if (!data.enabled || cmd.enabled === false) {
      pushLog({
        source: VOICE_INLET_ID,
        mode: modeSnapshot,
        utteranceId: utterance.utteranceId,
        text: utterance.text,
        matched: true,
        commandId: cmd.id,
        commandName: cmd.name,
        actionType: cmd.actionType,
        phrase: match.phrase,
        matchedBy: match.matchedBy,
        outcome: 'disabled',
        status: 'disabled',
        ok: true,
        message: '無効状態のため実行しませんでした',
      });
      publishUpdated('logs');
      return;
    }

    deduper.remember(utterance, cmd.id);

    let execRes;
    try {
      execRes = await executor.execute(cmd);
    } catch (err) {
      execRes = {
        ok: false,
        status: 'execution-error',
        code: 'execution-error',
        message: err && err.message ? err.message : String(err),
      };
    }

    if (destroyed || gen !== lifecycleGen) {
      return;
    }

    lastExecutionAt = isoNow();
    const ok = Boolean(execRes && execRes.ok);
    const status =
      (execRes && (execRes.status || execRes.code)) ||
      (ok ? 'executed' : 'failed');
    const message =
      (execRes && (execRes.message || execRes.error)) ||
      (ok ? '実行しました' : '実行に失敗しました');

    pushLog({
      source: VOICE_INLET_ID,
      mode: modeSnapshot,
      utteranceId: utterance.utteranceId,
      text: utterance.text,
      matched: true,
      commandId: cmd.id,
      commandName: cmd.name,
      actionType: cmd.actionType,
      phrase: match.phrase,
      matchedBy: match.matchedBy,
      outcome: ok ? 'executed' : 'failed',
      status,
      ok,
      message,
    });
    logHost(ok ? 'info' : 'warn', `${cmd.id} -> ${status}`);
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
    executionQueue = Promise.resolve();

    const envObj = options.env || process.env;
    const pluginDir =
      (ctx && typeof ctx.pluginDir === 'string' && ctx.pluginDir) ||
      options.pluginDir ||
      __dirname;

    if (options.store) {
      store = options.store;
    } else {
      const dataDir = ctx && typeof ctx.dataDir === 'string' ? ctx.dataDir : '';
      if (!dataDir) {
        throw new Error('voice-app-control requires ctx.dataDir');
      }
      store = createStore({
        dataDir,
        pluginDir,
        env: envObj,
        now: nowFn,
      });
    }

    const loadRes = store.load();
    if (loadRes && loadRes.ok === false) {
      logHost('warn', store.getLoadError() || loadRes.error || 'failed to load commands.json');
    } else if (loadRes && loadRes.autoImported) {
      logHost('info', `auto-imported commands from CSV (${store.getData().commands.length})`);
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
      commandCount: data ? data.commands.length : 0,
      loadError: ok && typeof store.getLoadError === 'function' ? String(store.getLoadError() || '') : '',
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
      isInterim: Boolean(payload.isInterim),
      receivedAt,
      source: typeof payload.source === 'string' ? payload.source : '',
    };

    lastVoiceAt = nowIso;
    lastReceivedAt = receivedAt;
    lastVoiceSource = utterance.source;

    // Enqueue serially without returning a blocking Promise to the host event bus.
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
      dedupeSec: data.dedupeSec,
      maxUtteranceAgeSec: data.maxUtteranceAgeSec,
      commandCount: Array.isArray(data.commands) ? data.commands.length : 0,
      importedCsvPaths: Array.isArray(data.importedCsvPaths) ? data.importedCsvPaths.slice() : [],
      loadError: typeof store.getLoadError === 'function' ? String(store.getLoadError() || '') : '',
      lastVoiceAt,
      lastReceivedAt,
      lastVoiceSource,
      lastMatchAt,
      lastExecutionAt,
      logCount: logs.length,
      running: started && !destroyed,
    };
  }

  function actionListCommands(_params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const data = getStoreDataSafe();
    return {
      ok: true,
      enabled: Boolean(data.enabled),
      dedupeSec: data.dedupeSec,
      maxUtteranceAgeSec: data.maxUtteranceAgeSec,
      loadError: typeof store.getLoadError === 'function' ? String(store.getLoadError() || '') : '',
      commands: Array.isArray(data.commands) ? data.commands : [],
    };
  }

  function actionMatchPreview(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    if (!params || typeof params.text !== 'string') {
      return { ok: false, error: 'text must be a string' };
    }
    const data = getStoreDataSafe();
    const found = findBestMatch(params.text, data.commands);
    return {
      ok: true,
      text: params.text,
      normalizedText: normalizePhrase(params.text),
      globalEnabled: Boolean(data.enabled),
      mode: currentMode(),
      matched: Boolean(found),
      match: found
        ? {
            commandId: found.command.id,
            commandName: found.command.name,
            actionType: found.command.actionType,
            target: found.command.target,
            phrase: found.phrase,
            matchedBy: found.matchedBy,
            length: found.length,
            command: found.command,
          }
        : null,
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

  async function actionDetectRunning(params, nextCtx) {
    if (!ensureReady(nextCtx) || !executor) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const data = getStoreDataSafe();
    const filterId =
      params && typeof params.commandId === 'string' ? params.commandId.trim() : '';
    const targetCommands = filterId
      ? data.commands.filter((cmd) => cmd.id === filterId)
      : data.commands;
    try {
      const detected = await executor.detectStatus(targetCommands);
      return {
        ok: true,
        byCommandId: (detected && detected.byCommandId) || {},
        smtcSessions:
          detected && Array.isArray(detected.smtcSessions)
            ? detected.smtcSessions
            : [],
      };
    } catch (err) {
      return {
        ok: false,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  function actionSaveCommands(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const current = getStoreDataSafe();
    const src = isPlainObject(params && params.data)
      ? params.data
      : isPlainObject(params)
        ? params
        : null;
    if (!src || !Array.isArray(src.commands)) {
      return { ok: false, error: 'commands array is required' };
    }

    const nextData = {
      version: src.version !== undefined ? src.version : current.version,
      enabled: src.enabled !== undefined ? src.enabled : current.enabled,
      dedupeSec: src.dedupeSec !== undefined ? src.dedupeSec : current.dedupeSec,
      maxUtteranceAgeSec:
        src.maxUtteranceAgeSec !== undefined
          ? src.maxUtteranceAgeSec
          : current.maxUtteranceAgeSec,
      importedCsvPaths:
        src.importedCsvPaths !== undefined
          ? src.importedCsvPaths
          : current.importedCsvPaths,
      commands: src.commands,
    };

    const res = store.save(nextData);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    syncDeduperOptions(res.data);
    publishUpdated('commands');
    return {
      ok: true,
      data: res.data,
      commands: res.data.commands,
    };
  }

  function actionUpsertCommand(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const rawCmd = isPlainObject(params && params.command) ? params.command : params;
    const res = store.upsert(rawCmd);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    publishUpdated('commands');
    return {
      ok: true,
      command: res.command,
      data: res.data,
      commands: res.data.commands,
    };
  }

  function actionDeleteCommand(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const id = params && typeof params.id === 'string' ? params.id : '';
    const res = store.remove(id);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    publishUpdated('commands');
    return {
      ok: true,
      removedId: res.removedId,
      data: res.data,
      commands: res.data.commands,
    };
  }

  function actionToggleEnabled(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const data = getStoreDataSafe();
    const targetId = params && typeof params.id === 'string' ? params.id.trim() : '';

    if (targetId) {
      const existing = data.commands.find((cmd) => cmd.id === targetId);
      if (!existing) {
        return { ok: false, error: `Command "${targetId}" not found` };
      }
      const nextEnabled =
        typeof (params && params.enabled) === 'boolean'
          ? params.enabled
          : !existing.enabled;
      const res = store.upsert({ ...existing, enabled: nextEnabled });
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      publishUpdated('commands');
      return {
        ok: true,
        id: targetId,
        enabled: res.command.enabled,
        command: res.command,
        data: res.data,
        commands: res.data.commands,
      };
    }

    const nextGlobal =
      typeof (params && params.enabled) === 'boolean'
        ? params.enabled
        : !data.enabled;
    const res = store.toggleEnabled(nextGlobal);
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    publishUpdated('settings');
    return {
      ok: true,
      enabled: res.enabled,
      data: res.data,
      commands: res.data.commands,
    };
  }

  async function actionTestCommand(params, nextCtx) {
    if (!ensureReady(nextCtx) || !executor) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const targetId =
      params && typeof params.id === 'string'
        ? params.id.trim()
        : params && typeof params.commandId === 'string'
          ? params.commandId.trim()
          : '';
    if (!targetId) {
      return { ok: false, error: 'Command id is required' };
    }

    const initialData = getStoreDataSafe();
    if (!initialData.commands.some((entry) => entry.id === targetId)) {
      return { ok: false, error: `Command "${targetId}" not found` };
    }

    return enqueueExecution(async (gen) => {
      if (destroyed || gen !== lifecycleGen || !store || !executor) {
        return { ok: false, error: 'plugin-destroyed' };
      }

      const data = getStoreDataSafe();
      const cmd = data.commands.find((entry) => entry.id === targetId);
      if (!cmd) {
        return { ok: false, error: `Command "${targetId}" not found` };
      }

      let result;
      try {
        result = await executor.execute(cmd);
      } catch (err) {
        result = {
          ok: false,
          status: 'execution-error',
          code: 'execution-error',
          error: err && err.message ? err.message : String(err),
          message: err && err.message ? err.message : String(err),
        };
      }

      if (destroyed || gen !== lifecycleGen) {
        return { ok: false, error: 'plugin-destroyed' };
      }

      lastExecutionAt = isoNow();
      const ok = Boolean(result && result.ok);
      const status =
        (result && (result.status || result.code)) ||
        (ok ? 'executed' : 'failed');
      const message =
        (result && (result.message || result.error)) ||
        (ok ? 'テスト実行しました' : 'テスト実行に失敗しました');

      pushLog({
        source: 'manual-test',
        mode: currentMode(),
        utteranceId: '',
        text: (cmd.phrases && cmd.phrases[0]) || cmd.name,
        matched: true,
        commandId: cmd.id,
        commandName: cmd.name,
        actionType: cmd.actionType,
        phrase: (cmd.phrases && cmd.phrases[0]) || null,
        matchedBy: 'manual',
        outcome: ok ? 'executed' : 'failed',
        status,
        ok,
        message,
      });
      logHost(ok ? 'info' : 'warn', `manual test ${cmd.id} -> ${status}`);
      publishUpdated('test');

      if (!ok) {
        return {
          ok: false,
          error: (result && (result.error || result.message)) || status,
          status,
          code: (result && result.code) || status,
          command: cmd,
          result,
        };
      }

      return {
        ok: true,
        status,
        code: (result && result.code) || status,
        command: cmd,
        result,
      };
    });
  }

  function actionImportCsv(params, nextCtx) {
    if (!ensureReady(nextCtx)) {
      return { ok: false, error: 'plugin-not-loaded' };
    }
    const p = isPlainObject(params) ? params : {};
    let res;
    if (typeof p.text === 'string') {
      if (!p.text.trim()) {
        return { ok: false, error: 'CSV text is empty' };
      }
      const sourceTag =
        typeof p.sourceTag === 'string' && p.sourceTag.trim()
          ? p.sourceTag.trim()
          : 'manual-paste';
      res = store.importFromCsvText(p.text, sourceTag);
    } else {
      const filePath =
        typeof p.filePath === 'string'
          ? p.filePath
          : typeof p.path === 'string'
            ? p.path
            : '';
      if (!filePath.trim()) {
        return { ok: false, error: 'CSV text or filePath is required' };
      }
      res = store.importFromCsvFile(filePath);
    }

    if (!res.ok) {
      return { ok: false, error: res.error };
    }

    publishUpdated('commands');
    return {
      ok: true,
      addedCommands: res.addedCommands,
      addedPhrases: res.addedPhrases,
      skippedDuplicates: res.skippedDuplicates,
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      data: res.data,
      commands: res.data.commands,
    };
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
      listCommands: actionListCommands,
      matchPreview: actionMatchPreview,
      getLogs: actionGetLogs,
      detectRunning: actionDetectRunning,
      saveCommands: actionSaveCommands,
      upsertCommand: actionUpsertCommand,
      deleteCommand: actionDeleteCommand,
      toggleEnabled: actionToggleEnabled,
      testCommand: actionTestCommand,
      importCsv: actionImportCsv,
    },
  };
}

const defaultInstance = createPlugin();
defaultInstance.createPlugin = createPlugin;

module.exports = defaultInstance;
