'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { findBestMatch } = require('./lib/matcher');
const { loadObsCommandsFile, resolveDefaultCsvPath } = require('./lib/csv-parser');
const {
  setCurrentProgramScene,
  setSourceVisibility,
  setSourceVisibilityAllScenes,
  setInputMute,
  controlRecord,
  inspectProgramSource,
} = require('./lib/obs-client');
const { writeSignalCommand, resolveDefaultDataDir } = require('./lib/signal-writer');
const { createAiLink, DEFAULT_AI_LINK_SETTINGS } = require('./lib/ai-link');

const VOICE_UTTERANCE_TOPIC = 'voice.utterance';
const OBS_SECRET_NAME = 'obs.websocket';
const MAX_LOGS = 80;
const SETTINGS_VERSION = 1;

function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    enabled: true,
    csvPath: '',
    signalDataDir: '',
    cameraSource: 'Logi720',
    dedupeSec: 3,
    maxUtteranceAgeSec: 30,
    headDropEnabled: true,
    maxHeadDrop: 2,
    minRemainingLen: 6,
    maxExtraChars: 2,
    aiLink: { ...DEFAULT_AI_LINK_SETTINGS },
  };
}

function sanitizeSettings(input, current = defaultSettings()) {
  const src = input && typeof input === 'object' ? input : {};
  const aiSrc = src.aiLink && typeof src.aiLink === 'object' ? src.aiLink : {};
  const aiCur = current.aiLink || DEFAULT_AI_LINK_SETTINGS;

  const num = (v, fb, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : fb;
  };

  return {
    version: SETTINGS_VERSION,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : current.enabled,
    csvPath: typeof src.csvPath === 'string' ? src.csvPath.trim().slice(0, 500) : current.csvPath,
    signalDataDir:
      typeof src.signalDataDir === 'string'
        ? src.signalDataDir.trim().slice(0, 500)
        : current.signalDataDir,
    cameraSource:
      typeof src.cameraSource === 'string' && src.cameraSource.trim()
        ? src.cameraSource.trim().slice(0, 120)
        : current.cameraSource,
    dedupeSec: num(src.dedupeSec, current.dedupeSec, 0, 60),
    maxUtteranceAgeSec: num(src.maxUtteranceAgeSec, current.maxUtteranceAgeSec, 0, 300),
    headDropEnabled:
      typeof src.headDropEnabled === 'boolean' ? src.headDropEnabled : current.headDropEnabled,
    maxHeadDrop: Math.floor(num(src.maxHeadDrop, current.maxHeadDrop, 0, 4)),
    minRemainingLen: Math.floor(num(src.minRemainingLen, current.minRemainingLen, 3, 20)),
    maxExtraChars: Math.floor(num(src.maxExtraChars, current.maxExtraChars, 0, 10)),
    aiLink: {
      enabled: typeof aiSrc.enabled === 'boolean' ? aiSrc.enabled : aiCur.enabled,
      sourceName:
        typeof aiSrc.sourceName === 'string' && aiSrc.sourceName.trim()
          ? aiSrc.sourceName.trim().slice(0, 120)
          : aiCur.sourceName,
      pluginUrl:
        typeof aiSrc.pluginUrl === 'string' && aiSrc.pluginUrl.trim()
          ? aiSrc.pluginUrl.trim().slice(0, 300)
          : aiCur.pluginUrl,
      checkIntervalSec: num(aiSrc.checkIntervalSec, aiCur.checkIntervalSec, 3, 300),
      offWhenObsExits:
        typeof aiSrc.offWhenObsExits === 'boolean'
          ? aiSrc.offWhenObsExits
          : aiCur.offWhenObsExits,
      maxDepth: Math.floor(num(aiSrc.maxDepth, aiCur.maxDepth, 1, 6)),
      httpTimeoutSec: num(aiSrc.httpTimeoutSec, aiCur.httpTimeoutSec, 0.5, 15),
    },
  };
}

function createVoiceObsControl(opts = {}) {
  const fsx = opts.fs || fs;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const obsClients = opts.obsClients || {
    setCurrentProgramScene,
    setSourceVisibility,
    setSourceVisibilityAllScenes,
    setInputMute,
    controlRecord,
    inspectProgramSource,
  };
  const writeSignal = opts.writeSignalCommand || writeSignalCommand;

  let ctx = null;
  let settings = defaultSettings();
  let commands = [];
  let csvPath = resolveDefaultCsvPath();
  let csvMtimeMs = 0;
  let csvWarnings = [];
  let loadError = '';
  let logs = [];
  let running = false;
  let busUnsub = null;
  let aiTimer = null;
  let aiLink = null;

  let lastVoiceAt = null;
  let lastVoiceSource = '';
  let lastMatchAt = null;
  let lastExecutionAt = null;
  let logSeq = 0;

  const seenUtteranceIds = new Set();
  const utteranceQueue = [];
  const seenFinalIds = new Set();
  const finalIdQueue = [];
  const succeededUtteranceCmds = new Set();
  const utteranceCmdQueue = [];
  const lastSuccessByTarget = new Map();
  const targetQueues = new Map();

  function log(level, message) {
    if (ctx && typeof ctx.logger === 'function') {
      try {
        ctx.logger(level, message);
      } catch (_) {}
    }
  }

  function modeOf() {
    try {
      return ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'shadow';
    } catch (_) {
      return 'shadow';
    }
  }

  function pushLog(entry) {
    logSeq += 1;
    logs.unshift({
      id: `obs-log-${logSeq}`,
      at: new Date(nowFn()).toISOString(),
      ...entry,
    });
    if (logs.length > MAX_LOGS) {
      logs.length = MAX_LOGS;
    }
  }

  function settingsFile() {
    try {
      return ctx && ctx.dataDir ? path.join(String(ctx.dataDir), 'settings.json') : '';
    } catch (_) {
      return '';
    }
  }

  function loadSettings() {
    const file = settingsFile();
    if (!file) return;
    try {
      if (!fsx.existsSync(file)) return;
      const parsed = JSON.parse(fsx.readFileSync(file, 'utf8'));
      settings = sanitizeSettings(parsed, defaultSettings());
    } catch (err) {
      log('warn', `設定読込エラー: ${(err && err.message) || String(err)}`);
    }
  }

  function saveSettingsToDisk() {
    const file = settingsFile();
    if (!file) return { ok: false, error: 'no-data-dir' };
    try {
      fsx.mkdirSync(path.dirname(file), { recursive: true });
      fsx.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'save-failed' };
    }
  }

  function reloadCsv(force = false) {
    const targetPath = settings.csvPath || resolveDefaultCsvPath();
    if (!force && targetPath === csvPath && csvMtimeMs > 0) {
      try {
        if (fsx.existsSync(targetPath)) {
          const st = fsx.statSync(targetPath);
          if (Number(st.mtimeMs || 0) === csvMtimeMs) {
            return { ok: true, unchanged: true, commandCount: commands.length };
          }
        }
      } catch (_) {}
    }

    const res = loadObsCommandsFile(targetPath, fsx);
    csvPath = res.path;
    csvMtimeMs = res.mtimeMs;
    csvWarnings = res.warnings || [];
    if (!res.ok) {
      loadError = res.error || 'csv-load-failed';
      return { ok: false, error: loadError, path: csvPath };
    }
    loadError = '';
    commands = res.commands;
    return { ok: true, path: csvPath, commandCount: commands.length, warnings: csvWarnings };
  }

  async function readObsEndpoint() {
    const fallback = { host: 'localhost', port: 4455, password: '' };
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') {
      return fallback;
    }
    try {
      const got = await ctx.secrets.get(OBS_SECRET_NAME);
      if (!got || got.ok !== true || typeof got.value !== 'string' || !got.value) {
        return fallback;
      }
      const parsed = JSON.parse(got.value);
      if (!parsed || typeof parsed !== 'object') return fallback;
      return {
        host:
          typeof parsed.host === 'string' && parsed.host.trim()
            ? parsed.host.trim()
            : 'localhost',
        port: Number.isFinite(Number(parsed.port)) ? Number(parsed.port) : 4455,
        password: typeof parsed.password === 'string' ? parsed.password : '',
      };
    } catch (_) {
      return fallback;
    }
  }

  function ensureAiLink() {
    if (!aiLink) {
      aiLink = createAiLink({
        config: settings.aiLink,
        inspectSource: (cfg, sourceName, maxDepth) =>
          obsClients.inspectProgramSource(cfg, sourceName, maxDepth),
        fetch: opts.fetch,
        logger: log,
      });
    } else {
      aiLink.configure(settings.aiLink);
    }
  }

  function stopAiTimer() {
    if (aiTimer) {
      clearInterval(aiTimer);
      aiTimer = null;
    }
  }

  function startAiTimer() {
    stopAiTimer();
    if (!running || modeOf() !== 'live' || !settings.aiLink.enabled) return;
    const ms = Math.max(3000, Math.round((settings.aiLink.checkIntervalSec || 15) * 1000));
    aiTimer = setInterval(() => {
      runAiLinkCheck('poll', false);
    }, ms);
    if (typeof aiTimer.unref === 'function') aiTimer.unref();
  }

  async function runAiLinkCheck(reason = 'manual', force = true) {
    ensureAiLink();
    if (modeOf() !== 'live' && reason !== 'manual') {
      return { ok: true, skipped: 'not-live' };
    }
    const obsCfg = await readObsEndpoint();
    return aiLink.evaluate(obsCfg, reason, force);
  }

  async function executeCommand(cmd) {
    if (!cmd) return { ok: false, error: 'missing-command' };
    if (cmd.kind === 'signal') {
      const dataDir = settings.signalDataDir || resolveDefaultDataDir();
      return writeSignal(dataDir, cmd.target, cmd.mode, fsx);
    }

    const obsCfg = await readObsEndpoint();
    if (cmd.kind === 'scene') {
      const res = await obsClients.setCurrentProgramScene(obsCfg, cmd.target);
      if (res.ok && settings.aiLink.enabled && modeOf() === 'live') {
        runAiLinkCheck('scene-switch', true).catch(() => {});
      }
      return res;
    }
    if (cmd.kind === 'source') {
      const res = cmd.allScenes
        ? await obsClients.setSourceVisibilityAllScenes(obsCfg, cmd.target, cmd.mode)
        : await obsClients.setSourceVisibility(obsCfg, cmd.scene, cmd.target, cmd.mode);
      if (
        res.ok &&
        cmd.target === settings.aiLink.sourceName &&
        settings.aiLink.enabled &&
        modeOf() === 'live'
      ) {
        runAiLinkCheck('ai-source-toggle', true).catch(() => {});
      }
      return res;
    }
    if (cmd.kind === 'mute') {
      return obsClients.setInputMute(obsCfg, cmd.target, cmd.mode);
    }
    if (cmd.kind === 'record') {
      return obsClients.controlRecord(obsCfg, cmd.mode);
    }
    return { ok: false, error: `unsupported-kind:${cmd.kind}` };
  }

  function pushFifo(set, queue, key, limit = 500) {
    if (!key || set.has(key)) return;
    set.add(key);
    queue.push(key);
    while (queue.length > limit) {
      set.delete(queue.shift());
    }
  }

  function targetKeyOf(cmd) {
    if (!cmd) return '';
    if (cmd.kind === 'scene') return 'scene';
    if (cmd.kind === 'record') return 'record';
    return `${cmd.kind}:${cmd.target || cmd.id}`;
  }

  function targetStateOf(cmd) {
    if (!cmd) return '';
    return cmd.kind === 'scene' ? cmd.target : cmd.mode || cmd.id;
  }

  function checkDedupe(utterance, cmd) {
    const uid = utterance.utteranceId ? String(utterance.utteranceId) : '';
    const isInterim = Boolean(utterance.isInterim);

    if (uid && isInterim && seenFinalIds.has(uid)) {
      return { ok: false, reason: 'stale-interim' };
    }
    if (settings.maxUtteranceAgeSec > 0 && utterance.receivedAt) {
      const ts = Date.parse(String(utterance.receivedAt));
      if (Number.isFinite(ts) && nowFn() - ts > settings.maxUtteranceAgeSec * 1000) {
        return { ok: false, reason: 'expired' };
      }
    }
    if (uid && cmd && succeededUtteranceCmds.has(`${uid}\0${cmd.id}`)) {
      return { ok: false, reason: isInterim ? 'same-utterance-success' : 'after-interim' };
    }
    if (cmd && settings.dedupeSec > 0) {
      const tKey = targetKeyOf(cmd);
      const tState = targetStateOf(cmd);
      const prev = lastSuccessByTarget.get(tKey);
      if (prev && nowFn() - prev.at < settings.dedupeSec * 1000) {
        // 発話IDが異なり、かつ操作状態が反転/変化している場合（ON->OFF->ON, 顔面->練習->顔面）は許可
        const isDistinctStateChange =
          uid && prev.utteranceId && prev.utteranceId !== uid && prev.state !== tState;
        const isSameCmdRepeatWithDistinctId =
          uid && prev.utteranceId && prev.utteranceId !== uid && prev.state === tState;
        if (!isDistinctStateChange && !isSameCmdRepeatWithDistinctId) {
          if (prev.commandId === cmd.id) {
            if (!isInterim && prev.isInterim) {
              return { ok: false, reason: 'after-interim' };
            }
            return { ok: false, reason: 'cooldown' };
          }
        }
      }
    }
    return { ok: true };
  }

  function rememberDedupe(utterance, cmd) {
    const uid = utterance.utteranceId ? String(utterance.utteranceId) : '';
    const isInterim = Boolean(utterance.isInterim);
    if (uid) {
      pushFifo(seenUtteranceIds, utteranceQueue, uid, 500);
      if (!isInterim) {
        pushFifo(seenFinalIds, finalIdQueue, uid, 500);
      }
      if (cmd) {
        pushFifo(succeededUtteranceCmds, utteranceCmdQueue, `${uid}\0${cmd.id}`, 500);
      }
    }
    if (cmd) {
      lastSuccessByTarget.set(targetKeyOf(cmd), {
        commandId: cmd.id,
        state: targetStateOf(cmd),
        at: nowFn(),
        isInterim,
        utteranceId: uid,
      });
    }
  }

  function enqueueByTarget(targetKey, taskFn) {
    const prev = targetQueues.get(targetKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(taskFn);
    targetQueues.set(targetKey, next);
    next.finally(() => {
      if (targetQueues.get(targetKey) === next) {
        targetQueues.delete(targetKey);
      }
    });
    return next;
  }

  async function handleUtterance(payload) {
    const mode = modeOf();
    if (mode === 'legacy' || !settings.enabled) return;

    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) return;
    const isInterim = Boolean(payload.isInterim);
    const uid = payload.utteranceId ? String(payload.utteranceId) : '';

    lastVoiceAt = new Date(nowFn()).toISOString();
    lastVoiceSource = typeof payload.source === 'string' ? payload.source : 'voice-inlet';

    reloadCsv(false);

    if (uid && isInterim && seenFinalIds.has(uid)) {
      pushLog({
        mode,
        text,
        isInterim,
        utteranceId: uid,
        source: lastVoiceSource,
        matched: false,
        outcome: 'skipped',
        message: 'final到達後の遅延interimを破棄',
      });
      return;
    }

    const hit = findBestMatch(text, commands, {
      headDropEnabled: settings.headDropEnabled,
      maxHeadDrop: settings.maxHeadDrop,
      minRemainingLen: settings.minRemainingLen,
      maxExtraChars: settings.maxExtraChars,
      interimOnly: isInterim,
    });

    if (!hit) {
      if (uid && !isInterim) {
        pushFifo(seenFinalIds, finalIdQueue, uid, 500);
      }
      if (isInterim) return;
      pushLog({
        mode,
        text,
        isInterim,
        utteranceId: uid,
        source: lastVoiceSource,
        matched: false,
        outcome: 'no-match',
        message: '一致するコマンドなし',
      });
      return;
    }

    const cmd = hit.command;
    const tKey = targetKeyOf(cmd);

    return enqueueByTarget(tKey, async () => {
      const dedupe = checkDedupe(payload, cmd);
      if (!dedupe.ok) {
        const skipMsg =
          dedupe.reason === 'after-interim'
            ? 'interim先行実行済みのためfinalを抑止'
            : dedupe.reason === 'same-utterance-success'
              ? '同一発話IDで実行済みのため抑止'
              : dedupe.reason === 'stale-interim'
                ? 'final到達後の遅延interimを破棄'
                : `重複・期限切れ (${dedupe.reason})`;
        pushLog({
          mode,
          text,
          isInterim,
          utteranceId: uid,
          source: lastVoiceSource,
          matched: true,
          commandId: cmd.id,
          kind: cmd.kind,
          target: cmd.target,
          matchedBy: hit.matchedBy,
          outcome: 'skipped',
          message: skipMsg,
        });
        return;
      }

      lastMatchAt = new Date(nowFn()).toISOString();

      if (mode !== 'live') {
        rememberDedupe(payload, cmd);
        pushLog({
          mode,
          text,
          isInterim,
          utteranceId: uid,
          source: lastVoiceSource,
          matched: true,
          commandId: cmd.id,
          kind: cmd.kind,
          target: cmd.target,
          phrase: hit.phrase,
          matchedBy: hit.matchedBy,
          outcome: 'shadow',
          message: `[shadow] 実行予定: ${cmd.id}`,
        });
        return;
      }

      let res;
      try {
        res = await executeCommand(cmd);
      } catch (err) {
        res = { ok: false, error: (err && err.message) || 'execute-exception' };
      }
      if (res && res.ok) {
        rememberDedupe(payload, cmd);
        lastExecutionAt = new Date(nowFn()).toISOString();
      } else if (uid && !isInterim) {
        // 失敗時は成功済み登録しない（再試行可能にする）が、遅延 interim は抑止する
        pushFifo(seenFinalIds, finalIdQueue, uid, 500);
      }
      pushLog({
        mode,
        text,
        isInterim,
        utteranceId: uid,
        source: lastVoiceSource,
        matched: true,
        commandId: cmd.id,
        kind: cmd.kind,
        target: cmd.target,
        phrase: hit.phrase,
        matchedBy: hit.matchedBy,
        outcome: res && res.ok ? 'executed' : 'failed',
        message:
          res && res.ok
            ? `実行完了${isInterim ? ' (interim先行)' : ''}: ${cmd.id}`
            : `実行失敗: ${(res && res.error) || 'unknown'}`,
      });
    });
  }

  function matchPreview(params = {}) {
    reloadCsv(false);
    const text = typeof params.text === 'string' ? params.text : '';
    const hit = findBestMatch(text, commands, {
      headDropEnabled: settings.headDropEnabled,
      maxHeadDrop: settings.maxHeadDrop,
      minRemainingLen: settings.minRemainingLen,
      maxExtraChars: settings.maxExtraChars,
    });
    return {
      ok: true,
      text,
      matched: Boolean(hit),
      match: hit
        ? {
            commandId: hit.command.id,
            kind: hit.command.kind,
            target: hit.command.target,
            mode: hit.command.mode,
            allScenes: hit.command.allScenes,
            phrase: hit.phrase,
            matchedBy: hit.matchedBy,
            length: hit.length,
          }
        : null,
    };
  }

  function getState() {
    ensureAiLink();
    return {
      ok: true,
      running,
      mode: modeOf(),
      enabled: settings.enabled,
      csvPath,
      commandCount: commands.length,
      warnings: csvWarnings,
      loadError,
      lastVoiceAt,
      lastVoiceSource,
      lastMatchAt,
      lastExecutionAt,
      logCount: logs.length,
      aiLink: aiLink.getState(),
    };
  }

  function onEvent(eventName, payload, meta) {
    if (!running || !payload || typeof payload !== 'object') return;
    if (eventName && eventName !== 'plugin.dataChanged') return;
    if (meta && meta.source && meta.source !== 'voice-inlet') return;
    if (payload.topic !== VOICE_UTTERANCE_TOPIC) return;
    handleUtterance(payload).catch((err) => {
      log('warn', `発話処理例外: ${(err && err.message) || String(err)}`);
    });
  }

  return {
    load(passedCtx) {
      ctx = passedCtx || null;
      loadSettings();
      reloadCsv(true);
      ensureAiLink();
    },
    start() {
      running = true;
      reloadCsv(true);
      ensureAiLink();
      if (modeOf() === 'live' && settings.aiLink.enabled) {
        runAiLinkCheck('startup', true).catch(() => {});
        startAiTimer();
      }
    },
    stop() {
      running = false;
      stopAiTimer();
    },
    destroy() {
      this.stop();
      commands = [];
      logs = [];
      aiLink = null;
      ctx = null;
    },
    health() {
      return { ok: true, running, commandCount: commands.length, loadError };
    },
    onEvent,
    actions: {
      getState: () => getState(),
      listCommands: () => {
        reloadCsv(false);
        return { ok: true, csvPath, commands };
      },
      matchPreview: (p) => matchPreview(p),
      getLogs: (p = {}) => {
        const limit =
          Number.isInteger(Number(p.limit)) && Number(p.limit) > 0
            ? Math.min(Number(p.limit), MAX_LOGS)
            : 30;
        return { ok: true, logs: logs.slice(0, limit), total: logs.length };
      },
      getSettings: () => ({ ok: true, settings: JSON.parse(JSON.stringify(settings)) }),
      saveSettings: (p = {}) => {
        settings = sanitizeSettings(p.settings || p, settings);
        const saved = saveSettingsToDisk();
        if (!saved.ok) return saved;
        reloadCsv(true);
        ensureAiLink();
        startAiTimer();
        return { ok: true, settings: JSON.parse(JSON.stringify(settings)), state: getState() };
      },
      reloadCsv: () => {
        const r = reloadCsv(true);
        return { ...r, state: getState() };
      },
      testCommand: async (p = {}) => {
        reloadCsv(false);
        const id = typeof p.commandId === 'string' ? p.commandId : '';
        const cmd = commands.find((c) => c.id === id);
        if (!cmd) return { ok: false, error: 'command-not-found' };
        const res = await executeCommand(cmd);
        return { ok: res.ok, result: res };
      },
      checkAiLink: async () => {
        const res = await runAiLinkCheck('manual', true);
        return { ok: Boolean(res && res.ok), result: res, aiLink: aiLink.getState() };
      },
    },
    _handleUtteranceForTest: handleUtterance,
  };
}

const singleton = createVoiceObsControl();
singleton.createVoiceObsControl = createVoiceObsControl;
singleton.defaultSettings = defaultSettings;
singleton.sanitizeSettings = sanitizeSettings;
module.exports = singleton;
