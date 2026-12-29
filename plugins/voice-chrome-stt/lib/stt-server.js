'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createWsServer, isLoopbackAddress } = require('./ws-server');

const DEFAULT_PORT = 18776;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_VOICE_INLET_URL = 'http://127.0.0.1:18775/voice';
const DEFAULT_DEDUPE_MS = 1500;
const DEFAULT_INTERIM_DEBOUNCE_MS = 80;
const INLET_TIMEOUT_MS = 300;
const MAX_SEEN_IDS = 200;

function createSttServer(options = {}) {
  const host = options.host || DEFAULT_HOST;
  let port = Number.isInteger(options.port) ? options.port : DEFAULT_PORT;
  let voiceInletUrl = typeof options.voiceInletUrl === 'string' && options.voiceInletUrl
    ? options.voiceInletUrl
    : DEFAULT_VOICE_INLET_URL;
  const dedupeMs = Number.isFinite(options.dedupeMs) ? options.dedupeMs : DEFAULT_DEDUPE_MS;
  const fetchFn = options.fetch || globalThis.fetch;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const recognizerDir = options.recognizerDir || path.join(__dirname, 'recognizer');

  const onInterim = typeof options.onInterim === 'function' ? options.onInterim : () => {};
  const onFinal = typeof options.onFinal === 'function' ? options.onFinal : () => {};
  const onRecognizerStatus = typeof options.onRecognizerStatus === 'function' ? options.onRecognizerStatus : () => {};
  const onClientChange = typeof options.onClientChange === 'function' ? options.onClientChange : () => {};

  let forwardToVoiceInlet = options.forwardToVoiceInlet !== false;
  let forwardInterimToVoiceInlet = options.forwardInterimToVoiceInlet !== false;
  const interimDebounceMs = Number.isFinite(options.interimDebounceMs)
    ? Math.max(0, options.interimDebounceMs)
    : DEFAULT_INTERIM_DEBOUNCE_MS;
  let yukaconeBridge = options.yukaconeBridge || null;

  let httpServer = null;
  let wsServer = null;
  let listening = false;
  let lastFinalText = '';
  let lastFinalAt = 0;
  let lastInterimInletText = '';
  let lastInterimInletAt = 0;
  let interimInletTimer = null;
  const seenUtteranceIds = [];
  const seenIdSet = new Set();
  let lastInletWarnAt = 0;

  function clearInterimInletTimer() {
    if (interimInletTimer) {
      clearTimeout(interimInletTimer);
      interimInletTimer = null;
    }
  }

  function isDuplicateFinal(text, utteranceId, nowMs) {
    if (utteranceId && seenIdSet.has(utteranceId)) {
      return true;
    }
    if (lastFinalText === text && nowMs - lastFinalAt < dedupeMs) {
      return true;
    }
    return false;
  }

  function rememberFinal(text, utteranceId, nowMs) {
    lastFinalText = text;
    lastFinalAt = nowMs;
    if (utteranceId) {
      seenIdSet.add(utteranceId);
      seenUtteranceIds.push(utteranceId);
      while (seenUtteranceIds.length > MAX_SEEN_IDS) {
        const oldest = seenUtteranceIds.shift();
        seenIdSet.delete(oldest);
      }
    }
  }

  function forwardToInlet(payload, isInterim = false) {
    if (!forwardToVoiceInlet || typeof fetchFn !== 'function') return;
    const body = JSON.stringify({
      text: payload.text,
      source: 'marust-chrome-stt',
      utteranceId: payload.utteranceId || '',
      isInterim: Boolean(isInterim),
      receivedAt: payload.receivedAt
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), INLET_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    Promise.resolve()
      .then(() =>
        fetchFn(voiceInletUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: controller.signal
        })
      )
      .then((res) => {
        clearTimeout(timer);
        if (res && res.ok === false) {
          const now = Date.now();
          if (now - lastInletWarnAt >= 10000) {
            lastInletWarnAt = now;
            logger('warn', `voice-inlet 転送失敗: HTTP ${res.status}`);
          }
        }
      })
      .catch((err) => {
        clearTimeout(timer);
        const now = Date.now();
        if (now - lastInletWarnAt >= 10000) {
          lastInletWarnAt = now;
          logger('warn', `voice-inlet 転送エラー: ${err && err.message}`);
        }
      });
  }

  function handleWsMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const nowMs = Date.now();
    const receivedAt = typeof msg.at === 'string' && msg.at ? msg.at : new Date(nowMs).toISOString();

    if (msg.type === 'interim') {
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text) return;
      const utteranceId = msg.utteranceId != null ? String(msg.utteranceId).slice(0, 64) : '';
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      if (yukaconeBridge && typeof yukaconeBridge.sendInterim === 'function') {
        yukaconeBridge.sendInterim(text);
      }
      if (forwardToVoiceInlet && forwardInterimToVoiceInlet) {
        clearInterimInletTimer();
        interimInletTimer = setTimeout(() => {
          interimInletTimer = null;
          const now = Date.now();
          if (lastInterimInletText === text && now - lastInterimInletAt < dedupeMs) {
            return;
          }
          lastInterimInletText = text;
          lastInterimInletAt = now;
          forwardToInlet({ text, utteranceId, sessionId, receivedAt }, true);
        }, interimDebounceMs);
        if (typeof interimInletTimer.unref === 'function') {
          interimInletTimer.unref();
        }
      }
      onInterim({ text, utteranceId, sessionId, receivedAt });
      return;
    }

    if (msg.type === 'final') {
      clearInterimInletTimer();
      const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 500) : '';
      if (!text) return;
      const utteranceId = msg.utteranceId != null ? String(msg.utteranceId).slice(0, 64) : '';
      if (isDuplicateFinal(text, utteranceId, nowMs)) return;
      rememberFinal(text, utteranceId, nowMs);

      const record = {
        text,
        utteranceId,
        sessionId: msg.sessionId || '',
        receivedAt
      };

      forwardToInlet(record, false);
      if (yukaconeBridge && typeof yukaconeBridge.sendFinal === 'function') {
        yukaconeBridge.sendFinal(text);
      }
      onFinal(record);
      return;
    }

    if (msg.type === 'status') {
      onRecognizerStatus({
        recognizing: Boolean(msg.recognizing),
        lang: typeof msg.lang === 'string' ? msg.lang : '',
        error: typeof msg.error === 'string' ? msg.error : '',
        receivedAt
      });
      return;
    }

    if (msg.type === 'diag') {
      const event = typeof msg.event === 'string' ? msg.event.slice(0, 40) : 'diag';
      const parts = [];
      if (typeof msg.reason === 'string' && msg.reason) parts.push(`reason=${msg.reason.slice(0, 40)}`);
      if (Number.isFinite(msg.gapMs)) parts.push(`gapMs=${Math.round(msg.gapMs)}`);
      if (Number.isFinite(msg.idleMs)) parts.push(`idleMs=${Math.round(msg.idleMs)}`);
      if (Number.isFinite(msg.count)) parts.push(`count=${Math.round(msg.count)}`);
      if (typeof msg.rawTrack === 'boolean') parts.push(`rawTrack=${msg.rawTrack}`);
      if (typeof msg.detail === 'string' && msg.detail) parts.push(`detail=${msg.detail.slice(0, 80)}`);
      const level = event === 'track-fallback' || event === 'recovered' ? 'warn' : 'info';
      logger(level, `[STT:diag] ${event}${parts.length ? ' ' + parts.join(' ') : ''}`);
    }
  }

  function serveStaticFile(res, fileName, contentType) {
    const filePath = path.join(recognizerDir, fileName);
    try {
      const data = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store'
      });
      res.end(data);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }

  function handleHttpRequest(req, res) {
    const remoteIp = req.socket ? req.socket.remoteAddress : '';
    if (!isLoopbackAddress(remoteIp)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${host}:${port}`).pathname;
    } catch (_) {
      pathname = '/';
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      serveStaticFile(res, 'index.html', 'text/html; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/recognizer.js') {
      serveStaticFile(res, 'recognizer.js', 'application/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, clients: wsServer ? wsServer.clientCount() : 0 }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not-found' }));
  }

  async function start(nextPort) {
    if (Number.isInteger(nextPort) && nextPort >= 1 && nextPort <= 65535) {
      port = nextPort;
    }
    if (listening && httpServer) {
      return { ok: true, already: true, port: getPort() };
    }

    wsServer = createWsServer({
      path: '/ws',
      logger,
      onConnection: () => onClientChange(wsServer.clientCount()),
      onClose: () => onClientChange(wsServer.clientCount()),
      onMessage: handleWsMessage
    });

    return new Promise((resolve, reject) => {
      const srv = http.createServer(handleHttpRequest);
      srv.on('upgrade', (req, socket, head) => wsServer.handleUpgrade(req, socket, head));
      srv.once('error', (err) => {
        listening = false;
        httpServer = null;
        reject(err);
      });
      srv.listen(port, host, () => {
        httpServer = srv;
        listening = true;
        srv.on('error', (err) => {
          logger('warn', `STT HTTP サーバーエラー: ${err && err.message}`);
        });
        const addr = srv.address();
        if (addr && typeof addr === 'object' && Number.isInteger(addr.port)) {
          port = addr.port;
        }
        logger('info', `[STT] interimDebounceMs=${interimDebounceMs} dedupeMs=${dedupeMs} forwardInterim=${forwardInterimToVoiceInlet}`);
        resolve({ ok: true, port, host });
      });
    });
  }

  async function stop() {
    clearInterimInletTimer();
    if (wsServer) {
      wsServer.closeAll();
      wsServer = null;
    }
    if (!httpServer) {
      listening = false;
      return;
    }
    const srv = httpServer;
    httpServer = null;
    listening = false;
    if (typeof srv.closeAllConnections === 'function') {
      try { srv.closeAllConnections(); } catch (_) {}
    }
    await new Promise((resolve) => {
      srv.close(() => resolve());
    });
  }

  function configure(next = {}) {
    if (typeof next.forwardToVoiceInlet === 'boolean') {
      forwardToVoiceInlet = next.forwardToVoiceInlet;
    }
    if (typeof next.voiceInletUrl === 'string' && next.voiceInletUrl.trim()) {
      voiceInletUrl = next.voiceInletUrl.trim();
    }
    if (next.yukaconeBridge !== undefined) {
      yukaconeBridge = next.yukaconeBridge;
    }
  }

  function sendCommandToChrome(cmdObj) {
    if (!wsServer) return 0;
    return wsServer.broadcast(JSON.stringify(cmdObj));
  }

  function getPort() {
    if (httpServer && typeof httpServer.address === 'function') {
      const addr = httpServer.address();
      if (addr && typeof addr === 'object' && Number.isInteger(addr.port)) {
        return addr.port;
      }
    }
    return port;
  }

  return {
    start,
    stop,
    configure,
    sendCommandToChrome,
    injectTextForTest: (text) =>
      handleWsMessage(
        JSON.stringify({
          type: 'final',
          text,
          utteranceId: `test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          at: new Date().toISOString()
        })
      ),
    _handleWsMessageForTest: handleWsMessage,
    isListening: () => listening,
    clientCount: () => (wsServer ? wsServer.clientCount() : 0),
    getPort
  };
}

module.exports = {
  createSttServer,
  DEFAULT_PORT,
  DEFAULT_HOST,
  DEFAULT_VOICE_INLET_URL
};
