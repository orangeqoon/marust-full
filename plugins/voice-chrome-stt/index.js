'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createSttServer, DEFAULT_PORT, DEFAULT_VOICE_INLET_URL } = require('./lib/stt-server');
const { createYukaconeBridge, DEFAULT_YUKACONE_PORT } = require('./lib/yukacone-bridge');
const { createChromeLauncher } = require('./lib/chrome-launcher');

const SETTINGS_VERSION = 1;
const MAX_RECENT = 30;
const EVENT_NAME_FALLBACK = 'plugin.dataChanged';

function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    lang: 'ja-JP',
    port: DEFAULT_PORT,
    autoStart: false,
    chromePath: '',
    forwardToVoiceInlet: true,
    voiceInletUrl: DEFAULT_VOICE_INLET_URL,
    yukaconeBridge: {
      enabled: false,
      sendInterim: true,
      portMode: 'auto',
      fixedPort: DEFAULT_YUKACONE_PORT,
      allowLoopRisk: false
    }
  };
}

function sanitizeSettings(input, current = defaultSettings()) {
  const src = input && typeof input === 'object' ? input : {};
  const ybSrc = src.yukaconeBridge && typeof src.yukaconeBridge === 'object' ? src.yukaconeBridge : {};
  const ybCur = current.yukaconeBridge || defaultSettings().yukaconeBridge;

  const port = Number.isInteger(Number(src.port)) && Number(src.port) >= 1024 && Number(src.port) <= 65535
    ? Number(src.port)
    : current.port;
  const fixedPort = Number.isInteger(Number(ybSrc.fixedPort)) && Number(ybSrc.fixedPort) >= 1 && Number(ybSrc.fixedPort) <= 65535
    ? Number(ybSrc.fixedPort)
    : ybCur.fixedPort;

  const lang = typeof src.lang === 'string' && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(src.lang.trim())
    ? src.lang.trim()
    : current.lang;

  return {
    version: SETTINGS_VERSION,
    lang,
    port,
    autoStart: typeof src.autoStart === 'boolean' ? src.autoStart : current.autoStart,
    chromePath: typeof src.chromePath === 'string' ? src.chromePath.trim().slice(0, 500) : current.chromePath,
    forwardToVoiceInlet: typeof src.forwardToVoiceInlet === 'boolean' ? src.forwardToVoiceInlet : current.forwardToVoiceInlet,
    voiceInletUrl: typeof src.voiceInletUrl === 'string' && src.voiceInletUrl.trim()
      ? src.voiceInletUrl.trim().slice(0, 200)
      : current.voiceInletUrl,
    yukaconeBridge: {
      enabled: typeof ybSrc.enabled === 'boolean' ? ybSrc.enabled : ybCur.enabled,
      sendInterim: typeof ybSrc.sendInterim === 'boolean' ? ybSrc.sendInterim : ybCur.sendInterim,
      portMode: ybSrc.portMode === 'fixed' ? 'fixed' : (ybSrc.portMode === 'auto' ? 'auto' : ybCur.portMode),
      fixedPort,
      allowLoopRisk: typeof ybSrc.allowLoopRisk === 'boolean' ? ybSrc.allowLoopRisk : ybCur.allowLoopRisk
    }
  };
}

function createVoiceChromeStt(opts = {}) {
  const fsx = opts.fs || fs;
  let ctx = null;
  let settings = defaultSettings();
  let sttServer = null;
  let yukaconeBridge = null;
  let chromeLauncher = null;

  let recentFinals = [];
  let currentInterim = '';
  let lastInterimAt = null;
  let chromeRecognizing = false;
  let chromeClients = 0;
  let lastRecognizerError = '';
  let totalFinals = 0;
  let running = false;

  function log(level, message) {
    if (ctx && typeof ctx.logger === 'function') {
      try {
        ctx.logger(level, message);
      } catch (_) {}
    }
  }

  function modeOf() {
    try {
      return ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'legacy';
    } catch (_) {
      return 'legacy';
    }
  }

  function publish(topic, extra = {}) {
    if (!ctx || !ctx.bus || typeof ctx.bus.publish !== 'function') return;
    const eventName = (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) || EVENT_NAME_FALLBACK;
    try {
      ctx.bus.publish(eventName, Object.assign({ topic }, extra));
    } catch (_) {}
  }

  function settingsFile() {
    try {
      const dir = ctx && ctx.dataDir ? String(ctx.dataDir) : '';
      return dir ? path.join(dir, 'settings.json') : '';
    } catch (_) {
      return '';
    }
  }

  function loadSettings() {
    const file = settingsFile();
    if (!file) return;
    try {
      if (!fsx.existsSync(file)) return;
      const raw = JSON.parse(fsx.readFileSync(file, 'utf8'));
      settings = sanitizeSettings(raw, defaultSettings());
    } catch (err) {
      log('warn', `設定読込エラー: ${err && err.message}`);
    }
  }

  function saveSettingsToDisk() {
    const file = settingsFile();
    if (!file) return { ok: false, error: 'no-storage' };
    try {
      fsx.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fsx.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
      fsx.renameSync(tmp, file);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'settings-write-failed' };
    }
  }

  function ensureComponents() {
    if (!yukaconeBridge) {
      yukaconeBridge = opts.yukaconeBridge || createYukaconeBridge({
        enabled: settings.yukaconeBridge.enabled,
        sendInterim: settings.yukaconeBridge.sendInterim,
        portMode: settings.yukaconeBridge.portMode,
        fixedPort: settings.yukaconeBridge.fixedPort,
        allowLoopRisk: settings.yukaconeBridge.allowLoopRisk,
        fs: fsx,
        logger: log,
        onStatus: () => publish('voice.stt.status', getStatus())
      });
    }

    if (!chromeLauncher) {
      chromeLauncher = opts.chromeLauncher || createChromeLauncher({
        fs: fsx,
        logger: log
      });
    }

    if (!sttServer) {
      sttServer = opts.sttServer || createSttServer({
        port: settings.port,
        voiceInletUrl: settings.voiceInletUrl,
        forwardToVoiceInlet: settings.forwardToVoiceInlet,
        yukaconeBridge,
        fetch: opts.fetch,
        logger: log,
        onInterim: (ev) => {
          currentInterim = ev.text;
          lastInterimAt = ev.receivedAt;
          publish('voice.stt.interim', ev);
        },
        onFinal: (ev) => {
          currentInterim = '';
          totalFinals += 1;
          recentFinals.unshift(ev);
          if (recentFinals.length > MAX_RECENT) {
            recentFinals.pop();
          }
          publish('voice.stt.final', ev);
        },
        onRecognizerStatus: (ev) => {
          chromeRecognizing = Boolean(ev.recognizing);
          lastRecognizerError = ev.error || '';
          publish('voice.stt.status', getStatus());
        },
        onClientChange: (count) => {
          chromeClients = count;
          if (count === 0) {
            chromeRecognizing = false;
            currentInterim = '';
          }
          publish('voice.stt.status', getStatus());
        }
      });
    }
  }

  async function startRecognition(actionOpts = {}) {
    if (modeOf() === 'legacy' && !actionOpts.allowInLegacy) {
      return {
        ok: false,
        error: 'mode-legacy',
        note: '丸ストで voice-chrome-stt を「使う (live)」にしてから開始してください。'
      };
    }

    ensureComponents();
    await sttServer.start(settings.port);
    running = true;

    yukaconeBridge.configure(settings.yukaconeBridge);
    if (settings.yukaconeBridge.enabled) {
      yukaconeBridge.connect();
    }

    if (actionOpts.launchChrome !== false) {
      if (sttServer.clientCount() > 0 && !actionOpts.forceLaunch) {
        log('info', '既存の音声認識 Chrome セッションを再利用します。');
        sttServer.sendCommandToChrome({ type: 'start' });
      } else {
        const dataDir = ctx && ctx.dataDir ? ctx.dataDir : process.cwd();
        const launched = chromeLauncher.launch({
          configuredPath: settings.chromePath,
          dataDir,
          port: sttServer.getPort(),
          lang: settings.lang
        });
        if (!launched.ok) {
          return {
            ok: false,
            error: launched.error,
            status: getStatus()
          };
        }
        log('info', `音声認識 Chrome を起動しました (port=${sttServer.getPort()}, lang=${settings.lang})`);
      }
    }

    publish('voice.stt.status', getStatus());
    return { ok: true, status: getStatus() };
  }

  async function stopRecognition(actionOpts = {}) {
    running = false;
    chromeRecognizing = false;
    currentInterim = '';

    if (sttServer && actionOpts.closeChrome !== false && sttServer.clientCount() > 0) {
      sttServer.sendCommandToChrome({ type: 'close' });
      // Allow Chrome a brief window to exit cleanly so the profile is not marked Crashed
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    if (chromeLauncher && actionOpts.closeChrome !== false) {
      chromeLauncher.stopOwned();
    }
    if (yukaconeBridge) {
      yukaconeBridge.disconnect();
    }
    if (sttServer) {
      await sttServer.stop();
    }

    publish('voice.stt.status', getStatus());
    return { ok: true, status: getStatus() };
  }

  async function restartChrome() {
    if (modeOf() === 'legacy') {
      return { ok: false, error: 'mode-legacy' };
    }
    ensureComponents();
    if (!sttServer.isListening()) {
      await sttServer.start(settings.port);
      running = true;
    }
    yukaconeBridge.configure(settings.yukaconeBridge);
    if (settings.yukaconeBridge.enabled) {
      yukaconeBridge.connect();
    }
    if (sttServer.clientCount() > 0) {
      sttServer.sendCommandToChrome({ type: 'close' });
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    const dataDir = ctx && ctx.dataDir ? ctx.dataDir : process.cwd();
    await chromeLauncher.killProfileProcesses(dataDir);
    const launched = chromeLauncher.launch({
      configuredPath: settings.chromePath,
      dataDir,
      port: sttServer.getPort(),
      lang: settings.lang
    });
    if (!launched.ok) {
      return { ok: false, error: launched.error, status: getStatus() };
    }
    publish('voice.stt.status', getStatus());
    return { ok: true, status: getStatus() };
  }

  function getStatus() {
    const serverListening = Boolean(sttServer && sttServer.isListening());
    const serverPort = sttServer ? sttServer.getPort() : settings.port;
    const conflict = yukaconeBridge ? yukaconeBridge.checkConflict() : { conflict: false, reason: 'uninitialized', message: '' };

    return {
      ok: true,
      mode: modeOf(),
      running,
      server: {
        listening: serverListening,
        port: serverPort,
        clients: sttServer ? sttServer.clientCount() : chromeClients
      },
      chrome: {
        connected: (sttServer ? sttServer.clientCount() : chromeClients) > 0,
        recognizing: chromeRecognizing,
        lastError: lastRecognizerError,
        launcher: chromeLauncher ? chromeLauncher.getState() : null
      },
      yukacone: yukaconeBridge ? yukaconeBridge.getStatus() : {
        enabled: settings.yukaconeBridge.enabled,
        connected: false,
        conflict
      },
      totalFinals,
      currentInterim,
      lastInterimAt
    };
  }

  function getRecent(params = {}) {
    const limit = Number.isInteger(params.limit) && params.limit > 0
      ? Math.min(params.limit, MAX_RECENT)
      : MAX_RECENT;
    return {
      ok: true,
      currentInterim,
      lastInterimAt,
      finals: recentFinals.slice(0, limit)
    };
  }

  function getSettings() {
    return {
      ok: true,
      settings: JSON.parse(JSON.stringify(settings))
    };
  }

  async function saveSettingsAction(params = {}) {
    const prevPort = settings.port;
    const prevLang = settings.lang;
    const next = sanitizeSettings(params.settings || params, settings);
    settings = next;
    const saved = saveSettingsToDisk();
    if (!saved.ok) {
      return saved;
    }

    ensureComponents();
    sttServer.configure({
      forwardToVoiceInlet: settings.forwardToVoiceInlet,
      voiceInletUrl: settings.voiceInletUrl,
      yukaconeBridge
    });
    yukaconeBridge.configure(settings.yukaconeBridge);

    if (running && prevPort !== settings.port) {
      await sttServer.stop();
      await sttServer.start(settings.port);
    }
    if (running && (prevPort !== settings.port || prevLang !== settings.lang) && chromeLauncher && chromeLauncher.isOwnedRunning()) {
      await restartChrome();
    }

    publish('voice.stt.status', getStatus());
    return { ok: true, settings: JSON.parse(JSON.stringify(settings)), status: getStatus() };
  }

  function checkYukaconeConflict() {
    ensureComponents();
    return Object.assign({ ok: true }, yukaconeBridge.checkConflict());
  }

  function reconnectYukacone() {
    ensureComponents();
    yukaconeBridge.configure(settings.yukaconeBridge);
    const res = yukaconeBridge.reconnect();
    return Object.assign({ ok: res.ok !== false }, res, { status: getStatus() });
  }

  function testEmit(params = {}) {
    if (modeOf() === 'legacy' && !params.allowInLegacy) {
      return { ok: false, error: 'mode-legacy' };
    }
    const text = typeof params.text === 'string' ? params.text.trim() : '';
    if (!text) return { ok: false, error: 'empty-text' };
    ensureComponents();
    sttServer.injectTextForTest(text);
    return { ok: true, text, status: getStatus() };
  }

  return {
    load(passedCtx) {
      ctx = passedCtx || null;
      loadSettings();
      ensureComponents();
    },
    async start() {
      if (settings.autoStart && modeOf() === 'live') {
        await startRecognition({ launchChrome: true });
      }
    },
    async stop() {
      await stopRecognition({ closeChrome: true });
    },
    async destroy() {
      await stopRecognition({ closeChrome: true });
      if (yukaconeBridge) {
        yukaconeBridge.destroy();
        yukaconeBridge = null;
      }
      sttServer = null;
      chromeLauncher = null;
      recentFinals = [];
      currentInterim = '';
      ctx = null;
    },
    health() {
      return {
        ok: true,
        running,
        clients: sttServer ? sttServer.clientCount() : 0
      };
    },
    actions: {
      getStatus: () => getStatus(),
      getRecent: (p) => getRecent(p),
      getSettings: () => getSettings(),
      checkYukaconeConflict: () => checkYukaconeConflict(),
      start: (p) => startRecognition(p),
      stop: (p) => stopRecognition(p),
      restartChrome: () => restartChrome(),
      saveSettings: (p) => saveSettingsAction(p),
      reconnectYukacone: () => reconnectYukacone(),
      testEmit: (p) => testEmit(p)
    }
  };
}

const singleton = createVoiceChromeStt();
singleton.createVoiceChromeStt = createVoiceChromeStt;
singleton.defaultSettings = defaultSettings;
singleton.sanitizeSettings = sanitizeSettings;
module.exports = singleton;
