'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const KICK_CHANNELS_URL = 'https://api.kick.com/public/v1/channels';
const KICK_TOKEN_URL = 'https://id.kick.com/oauth/token';
const KICK_AUTH_CONN_URL = 'https://web.kick.com/api/v1/realtime/auth/connection';
const DEFAULT_CENTRIFUGO_URL = 'wss://realtime.us-west-2.platform.kick.com/connection/websocket';
const KICK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const SLUG_RE = /^[a-zA-Z0-9_-]{1,60}$/;

function resolveWebSocketClass(explicit) {
  if (typeof explicit === 'function') return explicit;
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  const candidates = ['ws'];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app', 'node_modules', 'ws'));
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'node_modules', 'ws'));
  }
  candidates.push(path.resolve(__dirname, '..', '..', '..', '..', 'marust', 'node_modules', 'ws'));
  candidates.push(path.resolve(__dirname, '..', '..', '..', 'node_modules', 'ws'));
  for (const id of candidates) {
    try {
      const mod = require(id);
      if (typeof mod === 'function') return mod;
      if (mod && typeof mod.WebSocket === 'function') return mod.WebSocket;
    } catch (_) {}
  }
  return null;
}

function parseSecretPayload(raw) {
  let obj = raw;
  if (obj && typeof obj === 'object' && obj.ok === true && typeof obj.value === 'string') {
    obj = obj.value;
  }
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (_) { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const accessToken = typeof obj.access_token === 'string' ? obj.access_token.trim() : '';
  const refreshToken = typeof obj.refresh_token === 'string' ? obj.refresh_token.trim() : '';
  const clientId = typeof obj.client_id === 'string' ? obj.client_id.trim() : '';
  const clientSecret = typeof obj.client_secret === 'string' ? obj.client_secret.trim() : '';
  if (!accessToken) return null;
  return { raw: obj, accessToken, refreshToken, clientId, clientSecret };
}

async function fetchKickChannelV2(slug) {
  const clean = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  if (!SLUG_RE.test(clean)) return null;
  try {
    const { stdout } = await execFileAsync('curl.exe', [
      '-s',
      '--max-time', '8',
      '-H', `User-Agent: ${KICK_UA}`,
      '-H', 'Accept: application/json',
      `https://kick.com/api/v2/channels/${clean}`,
    ], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    if (!stdout || !stdout.trim().startsWith('{')) return null;
    const data = JSON.parse(stdout);
    if (!data || typeof data !== 'object' || data.error) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function extractHostEvent(pubData) {
  if (!pubData || typeof pubData !== 'object') return null;
  const eventName = typeof pubData.event === 'string' ? pubData.event : '';
  if (!/StreamHostEvent|ChatroomHostEvent|HostEvent/i.test(eventName)) return null;

  let payload = pubData.data;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (_) { return null; }
  }
  if (!payload || typeof payload !== 'object') return null;

  const fromLogin = String(
    payload.host_vanity_url
    || payload.host_username
    || payload.host_slug
    || payload.slug
    || payload.username
    || ''
  ).trim().toLowerCase();
  if (!fromLogin) return null;

  const fromName = String(payload.host_username || payload.username || fromLogin).trim();
  const viewers = Number(payload.number_viewers ?? payload.viewers ?? 0);
  const optionalMessage = typeof payload.optional_message === 'string' ? payload.optional_message.trim() : '';
  const id = String(payload.id || `${fromLogin}:${payload.chatroom_id || ''}:${Math.floor(Date.now() / 1000)}`);

  return {
    id,
    fromLogin,
    fromName,
    viewers: Number.isFinite(viewers) ? Math.max(0, Math.floor(viewers)) : 0,
    optionalMessage,
  };
}

function createKickRealtimeClient({
  secrets,
  logger,
  onHost,
  onStatus,
  getSlugOverride,
  fetchImpl = globalThis.fetch,
  fetchChannelV2 = fetchKickChannelV2,
  WebSocketImpl,
}) {
  let ws = null;
  let stopped = false;
  let reconnectTimer = null;
  let backoffMs = 2000;
  let state = 'disconnected';
  let lastError = '';
  let channelSlug = '';
  let channelId = '';
  let chatroomId = '';

  function log(level, msg) {
    if (logger && typeof logger[level] === 'function') logger[level](msg);
  }

  function emitStatus(nextState, errMsg = '') {
    state = nextState;
    lastError = errMsg;
    if (typeof onStatus === 'function') {
      onStatus({
        state,
        lastError,
        channelSlug,
        channelId,
        chatroomId,
      });
    }
  }

  async function refreshOAuth(oauth) {
    if (!oauth || !oauth.refreshToken || !oauth.clientId || !oauth.clientSecret) return null;
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: oauth.refreshToken,
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
      });
      const res = await fetchImpl(KICK_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': KICK_UA },
        body: body.toString(),
      });
      if (!res.ok) return null;
      const refreshed = await res.json();
      if (!refreshed || !refreshed.access_token) return null;
      const nextRaw = {
        ...oauth.raw,
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token || oauth.refreshToken,
        expires_in: refreshed.expires_in || oauth.raw.expires_in,
        expiry_date: Date.now() + (Number(refreshed.expires_in || 3600) * 1000),
      };
      if (secrets && typeof secrets.set === 'function') {
        await secrets.set('kick.oauth', JSON.stringify(nextRaw));
      }
      return parseSecretPayload(nextRaw);
    } catch (_) {
      return null;
    }
  }

  async function resolveOwnSlug() {
    const override = typeof getSlugOverride === 'function' ? getSlugOverride() : '';
    if (override && SLUG_RE.test(override)) return override.toLowerCase();

    if (!secrets || typeof secrets.get !== 'function') return '';
    let oauth = parseSecretPayload(await secrets.get('kick.oauth'));
    if (!oauth) return '';

    const callChannels = async (token) => fetchImpl(KICK_CHANNELS_URL, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': KICK_UA, Accept: 'application/json' },
    });

    let res = await callChannels(oauth.accessToken);
    if (res.status === 401) {
      const refreshed = await refreshOAuth(oauth);
      if (refreshed) {
        oauth = refreshed;
        res = await callChannels(oauth.accessToken);
      }
    }
    if (!res.ok) return '';
    const json = await res.json();
    const row = json && Array.isArray(json.data) ? json.data[0] : null;
    return row && typeof row.slug === 'string' ? row.slug.trim().toLowerCase() : '';
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 60000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) connect();
    }, wait);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  function cleanupWs() {
    if (!ws) return;
    try { ws.close(); } catch (_) {}
    ws = null;
  }

  async function connect() {
    if (stopped) return;
    cleanupWs();
    emitStatus('connecting', '');

    const WsClass = resolveWebSocketClass(WebSocketImpl);
    if (!WsClass) {
      emitStatus('error', 'WebSocket が利用できません');
      return;
    }

    try {
      const slug = await resolveOwnSlug();
      if (!slug) {
        emitStatus('no-credentials', 'Kickチャンネル名または kick.oauth が未設定です');
        return;
      }
      channelSlug = slug;

      const v2 = await fetchChannelV2(slug);
      if (!v2 || !v2.id || !v2.chatroom || !v2.chatroom.id) {
        emitStatus('error', `Kickチャンネル情報取得失敗: ${slug}`);
        scheduleReconnect();
        return;
      }
      channelId = String(v2.id);
      chatroomId = String(v2.chatroom.id);

      const clientId = crypto.randomUUID();
      const authRes = await fetchImpl(KICK_AUTH_CONN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KICK_UA },
        body: JSON.stringify({ client_id: clientId }),
      });
      if (!authRes.ok) {
        emitStatus('error', `Kick Realtime Auth HTTP ${authRes.status}`);
        scheduleReconnect();
        return;
      }
      const authJson = await authRes.json();
      const token = authJson && authJson.data && authJson.data.token ? authJson.data.token : '';
      if (!token) {
        emitStatus('error', 'Kick Realtime トークンが空です');
        scheduleReconnect();
        return;
      }

      let wsUrl = DEFAULT_CENTRIFUGO_URL;
      try {
        const connRes = await fetchImpl(`https://web.kick.com/api/v1/realtime/channels/${encodeURIComponent(channelId)}/chat/connection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KICK_UA },
          body: JSON.stringify({
            client: { id: clientId, type: 'web' },
            capabilities: { accepted_providers: [{ provider: 'centrifugo' }, { provider: 'pusher' }] },
          }),
        });
        if (connRes.ok) {
          const connJson = await connRes.json();
          const first = connJson && connJson.data && Array.isArray(connJson.data.connections) ? connJson.data.connections[0] : null;
          if (first && first.credentials && typeof first.credentials.url === 'string' && first.credentials.url.startsWith('wss://')) {
            wsUrl = first.credentials.url;
          }
        }
      } catch (_) {}

      const socket = new WsClass(wsUrl);
      ws = socket;

      const onOpen = () => {
        if (stopped || ws !== socket) return;
        socket.send(JSON.stringify({ id: 1, connect: { token } }));
      };

      const onMessage = (rawData) => {
        if (stopped || ws !== socket) return;
        const text = typeof rawData === 'string' ? rawData : (rawData && rawData.data ? String(rawData.data) : String(rawData));
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg;
          try { msg = JSON.parse(trimmed); } catch (_) { continue; }

          if (Object.keys(msg).length === 0) {
            try { socket.send('{}'); } catch (_) {}
            continue;
          }

          if (msg.id === 1 && msg.connect) {
            backoffMs = 2000;
            emitStatus('connected', '');
            log('info', `kick realtime connected (${channelSlug})`);
            try {
              socket.send(JSON.stringify({ id: 2, subscribe: { channel: `chatrooms.${chatroomId}.v2` } }));
              socket.send(JSON.stringify({ id: 3, subscribe: { channel: `channel.${channelId}` } }));
            } catch (_) {}
            continue;
          }

          if (msg.push && msg.push.pub && msg.push.pub.data) {
            const host = extractHostEvent(msg.push.pub.data);
            if (host && typeof onHost === 'function') {
              Promise.resolve(onHost(host)).catch((err) => {
                log('warn', `kick host handler error: ${err && err.message ? err.message : String(err)}`);
              });
            }
          }
        }
      };

      const onClose = () => {
        if (ws === socket) ws = null;
        if (!stopped) {
          emitStatus('reconnecting', lastError);
          scheduleReconnect();
        }
      };

      const onError = () => {
        log('warn', 'kick realtime websocket error');
      };

      if (typeof socket.on === 'function') {
        socket.on('open', onOpen);
        socket.on('message', (buf) => onMessage(buf.toString('utf8')));
        socket.on('close', onClose);
        socket.on('error', onError);
      } else {
        socket.addEventListener('open', onOpen);
        socket.addEventListener('message', onMessage);
        socket.addEventListener('close', onClose);
        socket.addEventListener('error', onError);
      }
    } catch (err) {
      emitStatus('error', err && err.message ? err.message : 'connect failed');
      scheduleReconnect();
    }
  }

  function start() {
    stopped = false;
    connect();
  }

  function stop() {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    cleanupWs();
    emitStatus('disconnected', '');
  }

  function reconnect() {
    backoffMs = 2000;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    stopped = false;
    connect();
  }

  function getStatus() {
    return { state, lastError, channelSlug, channelId, chatroomId };
  }

  return { start, stop, reconnect, getStatus };
}

module.exports = {
  fetchKickChannelV2,
  extractHostEvent,
  createKickRealtimeClient,
};
