'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_YUKACONE_PORT = 30000;
const RECONNECT_MIN_MS = 3000;
const RECONNECT_MAX_MS = 30000;
const CONFLICT_CACHE_MS = 3000;

/**
 * Resolve Yukarinette Connector NEO config directory using %APPDATA%.
 * Never hardcodes user paths.
 */
function getYukaconeDir(env = process.env) {
  const appData = env && typeof env.APPDATA === 'string' ? env.APPDATA.trim() : '';
  if (!appData) return '';
  return path.join(appData, 'YukarinetteConnector');
}

function readYukaconePortFromFile(portJsPath, fsx = fs) {
  if (!portJsPath) return null;
  try {
    if (!fsx.existsSync(portJsPath)) return null;
    const text = fsx.readFileSync(portJsPath, 'utf8');
    const match = text.match(/websocketPort\s*=\s*(\d{2,5})/);
    if (!match) return null;
    const port = Number(match[1]);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch (_) {
    return null;
  }
}

function checkObsVoiceConflict(obsVoiceConfigPath, fsx = fs) {
  if (!obsVoiceConfigPath) {
    return { conflict: false, reason: 'no-config-path', message: '' };
  }
  try {
    if (!fsx.existsSync(obsVoiceConfigPath)) {
      return { conflict: false, reason: 'config-not-found', message: '' };
    }
    const raw = fsx.readFileSync(obsVoiceConfigPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const enabled = Boolean(parsed && parsed.Enabled);
    const bridgeEnabled = Boolean(parsed && parsed.BridgeEnabled);
    if (enabled && bridgeEnabled) {
      return {
        conflict: true,
        reason: 'obsvoice-bridge-enabled',
        message: 'ゆかコネ側 Plugin_OrangeQoon_OBSVoice.config の BridgeEnabled が true のため、ループ防止のため転送をブロックしています。BridgeEnabled を false にしてください。'
      };
    }
    return { conflict: false, reason: 'ok', message: '' };
  } catch (_) {
    return { conflict: false, reason: 'config-unreadable', message: '' };
  }
}

function resolveWebSocketCtor(explicit) {
  if (typeof explicit === 'function') return explicit;
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  try {
    return require('ws');
  } catch (_) {}
  try {
    return require(path.resolve(__dirname, '..', '..', '..', '..', 'marust', 'node_modules', 'ws'));
  } catch (_) {}
  return undefined;
}

/**
 * Low-latency WebSocket client bridging speech results from Marust to Yukarinette Connector NEO.
 * Protocol matches YNC_Neo's standard WebSpeech listener:
 * - interim: "@" + text
 * - final:   text
 * - close:   ws.close() only (never sends "@@QUIT")
 */
function createYukaconeBridge(options = {}) {
  const fsx = options.fs || fs;
  const env = options.env || process.env;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  const WebSocketCtor = resolveWebSocketCtor(options.WebSocket);

  let enabled = Boolean(options.enabled);
  let sendInterimEnabled = options.sendInterim !== false;
  let portMode = options.portMode === 'fixed' ? 'fixed' : 'auto';
  let fixedPort = Number.isInteger(options.fixedPort) ? options.fixedPort : DEFAULT_YUKACONE_PORT;
  let allowLoopRisk = Boolean(options.allowLoopRisk);

  let ws = null;
  let connected = false;
  let connecting = false;
  let activePort = fixedPort;
  let reconnectTimer = null;
  let reconnectDelayMs = RECONNECT_MIN_MS;
  let lastError = '';
  let lastSentAt = null;
  let sentCount = 0;
  let blockedByConflict = false;
  let lastConflict = { conflict: false, reason: 'ok', message: '' };
  let lastConflictCheckAt = 0;
  let lastLogAt = 0;
  let destroyed = false;

  function logWarnThrottled(msg) {
    const now = Date.now();
    if (now - lastLogAt >= 15000) {
      lastLogAt = now;
      logger('warn', msg);
    }
  }

  function resolvePort() {
    if (portMode === 'fixed') return fixedPort;
    const dir = getYukaconeDir(env);
    if (!dir) return fixedPort;
    const portJsPath = path.join(dir, 'Template', 'port.js');
    const detected = readYukaconePortFromFile(portJsPath, fsx);
    return detected || fixedPort || DEFAULT_YUKACONE_PORT;
  }

  function checkConflict(force = false) {
    const now = Date.now();
    if (!force && lastConflictCheckAt > 0 && now - lastConflictCheckAt < CONFLICT_CACHE_MS) {
      return lastConflict;
    }
    const dir = getYukaconeDir(env);
    const configPath = options.obsVoiceConfigPath || (dir ? path.join(dir, 'Plugin_OrangeQoon_OBSVoice.config') : '');
    lastConflict = checkObsVoiceConflict(configPath, fsx);
    lastConflictCheckAt = now;
    blockedByConflict = Boolean(lastConflict.conflict && !allowLoopRisk);
    return lastConflict;
  }

  function emitStatus() {
    try {
      onStatus(getStatus());
    } catch (_) {}
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (destroyed || !enabled || reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    if (typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref();
    }
  }

  function closeSocketOnly() {
    const current = ws;
    ws = null;
    connected = false;
    connecting = false;
    if (current) {
      try {
        current.onopen = null;
        current.onmessage = null;
        current.onclose = null;
        // Keep a no-op error handler attached so closing while CONNECTING never throws uncaught 'error'
        current.onerror = () => {};
        if (typeof current.on === 'function') {
          current.on('error', () => {});
        }
        if (current.readyState === 0 && typeof current.terminate === 'function') {
          current.terminate();
        } else if (current.readyState === 0 || current.readyState === 1) {
          current.close();
        }
      } catch (_) {}
    }
  }

  function connect() {
    if (destroyed || !enabled) return { ok: false, error: 'disabled' };
    if (typeof WebSocketCtor !== 'function') {
      lastError = 'websocket-unavailable';
      emitStatus();
      return { ok: false, error: lastError };
    }

    checkConflict(true);
    activePort = resolvePort();

    if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
      return { ok: true, already: true, port: activePort };
    }

    clearReconnectTimer();
    closeSocketOnly();

    connecting = true;
    lastError = '';
    const url = `ws://127.0.0.1:${activePort}`;
    emitStatus();

    try {
      const sock = new WebSocketCtor(url);
      ws = sock;

      sock.onopen = () => {
        if (ws !== sock || destroyed) return;
        connected = true;
        connecting = false;
        reconnectDelayMs = RECONNECT_MIN_MS;
        lastError = '';
        logger('info', `ゆかコネ WS ブリッジ接続完了 (${url})`);
        emitStatus();
      };

      sock.onerror = () => {
        if (ws !== sock || destroyed) return;
        lastError = 'connect-failed';
        logWarnThrottled(`ゆかコネ WS ブリッジ接続待機中 (${url})`);
      };

      sock.onclose = () => {
        if (ws !== sock) return;
        const wasConnected = connected;
        ws = null;
        connected = false;
        connecting = false;
        if (wasConnected) {
          logger('info', 'ゆかコネ WS ブリッジが切断されました。再接続を待機します。');
        }
        emitStatus();
        scheduleReconnect();
      };

      return { ok: true, port: activePort };
    } catch (err) {
      ws = null;
      connected = false;
      connecting = false;
      lastError = err && err.message ? err.message : 'connect-error';
      emitStatus();
      scheduleReconnect();
      return { ok: false, error: lastError };
    }
  }

  function disconnect() {
    clearReconnectTimer();
    closeSocketOnly();
    emitStatus();
    return { ok: true };
  }

  function reconnect() {
    disconnect();
    reconnectDelayMs = RECONNECT_MIN_MS;
    if (enabled) {
      return connect();
    }
    return { ok: true, enabled: false };
  }

  function configure(next = {}) {
    const prevEnabled = enabled;
    const prevPort = activePort;
    if (typeof next.enabled === 'boolean') enabled = next.enabled;
    if (typeof next.sendInterim === 'boolean') sendInterimEnabled = next.sendInterim;
    if (next.portMode === 'fixed' || next.portMode === 'auto') portMode = next.portMode;
    if (Number.isInteger(next.fixedPort) && next.fixedPort >= 1 && next.fixedPort <= 65535) {
      fixedPort = next.fixedPort;
    }
    if (typeof next.allowLoopRisk === 'boolean') allowLoopRisk = next.allowLoopRisk;

    checkConflict(true);
    const nextPort = resolvePort();

    if (!enabled) {
      disconnect();
    } else if (!prevEnabled || nextPort !== prevPort || !connected) {
      reconnect();
    } else {
      emitStatus();
    }
  }

  function canSend() {
    if (!enabled || !ws || !connected || ws.readyState !== 1) return false;
    checkConflict();
    if (blockedByConflict) {
      logWarnThrottled(lastConflict.message);
      return false;
    }
    return true;
  }

  function sendInterim(text) {
    if (!sendInterimEnabled) return false;
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || !canSend()) return false;
    try {
      ws.send('@' + clean);
      lastSentAt = new Date().toISOString();
      return true;
    } catch (_) {
      return false;
    }
  }

  function sendFinal(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || !canSend()) return false;
    try {
      ws.send(clean);
      sentCount += 1;
      lastSentAt = new Date().toISOString();
      return true;
    } catch (_) {
      return false;
    }
  }

  function getStatus() {
    return {
      enabled,
      connected,
      connecting,
      portMode,
      port: activePort,
      sendInterim: sendInterimEnabled,
      blockedByConflict,
      conflict: lastConflict,
      sentCount,
      lastSentAt,
      lastError
    };
  }

  function destroy() {
    destroyed = true;
    disconnect();
  }

  return {
    connect,
    disconnect,
    reconnect,
    configure,
    checkConflict,
    sendInterim,
    sendFinal,
    getStatus,
    destroy
  };
}

module.exports = {
  DEFAULT_YUKACONE_PORT,
  getYukaconeDir,
  readYukaconePortFromFile,
  checkObsVoiceConflict,
  createYukaconeBridge
};
