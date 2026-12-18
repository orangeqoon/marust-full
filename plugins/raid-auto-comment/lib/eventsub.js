'use strict';

const EVENTSUB_WS_URL = 'wss://eventsub.wss.twitch.tv/ws';
const HELIX_USERS_URL = 'https://api.twitch.tv/helix/users';
const HELIX_SUBS_URL = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const SECRET_KEY = 'twitch.oauth';
const REQUEST_TIMEOUT_MS = 15000;
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = 60000;

function cleanStr(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  return trimmed;
}

function parseOauth(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 20000) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      ...parsed,
      client_id: cleanStr(parsed.client_id),
      client_secret: cleanStr(parsed.client_secret),
      refresh_token: cleanStr(parsed.refresh_token),
      access_token: cleanStr(parsed.access_token),
      broadcaster_id: cleanStr(parsed.broadcaster_id),
    };
  } catch (_) {
    return null;
  }
}

function isAllowedUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'wss:' && parsed.hostname.endsWith('.twitch.tv')) return true;
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    if (parsed.origin === 'https://id.twitch.tv' && parsed.pathname === '/oauth2/token') return true;
    if (parsed.origin === 'https://api.twitch.tv') {
      return parsed.pathname === '/helix/users' || parsed.pathname === '/helix/eventsub/subscriptions';
    }
    return false;
  } catch (_) {
    return false;
  }
}

const path = require('node:path');

function resolveWebSocket(customImpl) {
  if (typeof customImpl === 'function') return customImpl;
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  const candidates = ['ws'];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app', 'node_modules', 'ws'));
  }
  candidates.push(path.resolve(__dirname, '..', '..', '..', '..', 'node_modules', 'ws'));
  candidates.push(path.resolve(__dirname, '..', '..', '..', 'resources', 'app', 'node_modules', 'ws'));
  for (const mod of candidates) {
    try {
      const wsPkg = require(mod);
      if (typeof wsPkg === 'function') return wsPkg;
      if (wsPkg && typeof wsPkg.WebSocket === 'function') return wsPkg.WebSocket;
    } catch (_) {}
  }
  return null;
}

/**
 * Twitch EventSub WebSocket client for inbound `channel.raid` events.
 */
function createEventSubClient(opts = {}) {
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : (u, i) => globalThis.fetch(u, i);
  const WebSocketImpl = resolveWebSocket(opts.WebSocket);
  const setTimer = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
  const clearTimer = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;
  const onRaid = typeof opts.onRaid === 'function' ? opts.onRaid : () => {};
  const onStreamOffline = typeof opts.onStreamOffline === 'function' ? opts.onStreamOffline : () => {};
  const onStatusChange = typeof opts.onStatusChange === 'function' ? opts.onStatusChange : () => {};
  const log = typeof opts.logger === 'function' ? opts.logger : () => {};

  let secretsApi = null;
  let active = false;
  let ws = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let status = {
    state: 'idle',
    sessionId: '',
    subscriptionId: '',
    broadcasterId: '',
    lastError: '',
  };

  function setStatus(patch) {
    status = { ...status, ...patch };
    try {
      onStatusChange({ ...status });
    } catch (_) {}
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocket() {
    if (!ws) return;
    const target = ws;
    ws = null;
    try {
      target.onopen = null;
      target.onmessage = null;
      target.onerror = null;
      target.onclose = null;
      target.close();
    } catch (_) {}
  }

  async function readOauth() {
    if (!secretsApi || typeof secretsApi.get !== 'function') return null;
    try {
      const got = await secretsApi.get(SECRET_KEY);
      const raw = typeof got === 'string'
        ? got
        : (got && got.ok === true && typeof got.value === 'string' ? got.value : '');
      const parsed = parseOauth(raw);
      if (!parsed || !parsed.client_id || !parsed.access_token) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  async function fetchJson(url, init) {
    if (!isAllowedUrl(url)) throw new Error('disallowed-url');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimer(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchImpl(url, { ...init, signal: controller ? controller.signal : undefined });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_) {}
      return { ok: res.ok, status: res.status, data };
    } finally {
      if (timer) clearTimer(timer);
    }
  }

  async function refreshOauth(oauth) {
    if (!oauth || !oauth.refresh_token || !oauth.client_id || !oauth.client_secret) return null;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: oauth.refresh_token,
      client_id: oauth.client_id,
      client_secret: oauth.client_secret,
    });
    const res = await fetchJson(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok || !res.data || !cleanStr(res.data.access_token)) return null;
    const updated = {
      ...oauth,
      access_token: cleanStr(res.data.access_token),
      refresh_token: cleanStr(res.data.refresh_token) || oauth.refresh_token,
    };
    if (secretsApi && typeof secretsApi.set === 'function') {
      try {
        await secretsApi.set(SECRET_KEY, JSON.stringify(updated));
      } catch (_) {}
    }
    return updated;
  }

  async function helixWithRefresh(oauth, url, init) {
    const makeHeaders = (tok) => ({
      'Client-Id': tok.client_id,
      Authorization: `Bearer ${tok.access_token}`,
      ...(init && init.headers ? init.headers : {}),
    });
    let res = await fetchJson(url, { ...init, headers: makeHeaders(oauth) });
    if (res.status === 401) {
      const refreshed = await refreshOauth(oauth);
      if (refreshed) {
        res = await fetchJson(url, { ...init, headers: makeHeaders(refreshed) });
        return { res, oauth: refreshed };
      }
    }
    return { res, oauth };
  }

  async function ensureBroadcasterId(oauth) {
    if (oauth.broadcaster_id) return { broadcasterId: oauth.broadcaster_id, oauth };
    const { res, oauth: nextOauth } = await helixWithRefresh(oauth, HELIX_USERS_URL, { method: 'GET' });
    if (!res.ok || !res.data || !Array.isArray(res.data.data) || !res.data.data[0]) {
      throw new Error(res.status === 401 ? 'unauthorized' : `helix-users-${res.status}`);
    }
    const id = cleanStr(String(res.data.data[0].id || ''));
    if (!id) throw new Error('no-broadcaster');
    return { broadcasterId: id, oauth: nextOauth };
  }

  async function subscribeChannelRaid(sessionId) {
    const oauth = await readOauth();
    if (!oauth) {
      setStatus({ state: 'no-credentials', lastError: 'no-credentials' });
      return;
    }
    try {
      const { broadcasterId, oauth: activeOauth } = await ensureBroadcasterId(oauth);
      const { res } = await helixWithRefresh(activeOauth, HELIX_SUBS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'channel.raid',
          version: '1',
          condition: { to_broadcaster_user_id: broadcasterId },
          transport: { method: 'websocket', session_id: sessionId },
        }),
      });
      if (!res.ok) {
        const msg = res.data && res.data.message ? String(res.data.message).slice(0, 120) : `http-${res.status}`;
        setStatus({ state: 'error', broadcasterId, lastError: msg });
        log('warn', `EventSub subscribe failed: ${res.status}`);
        return;
      }
      const subRow = res.data && Array.isArray(res.data.data) ? res.data.data[0] : null;
      reconnectAttempts = 0;
      setStatus({
        state: 'connected',
        sessionId,
        broadcasterId,
        subscriptionId: subRow && subRow.id ? String(subRow.id) : '',
        lastError: '',
      });
      log('info', 'EventSub channel.raid subscribed');
      try {
        const offlineOut = await helixWithRefresh(activeOauth, HELIX_SUBS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'stream.offline',
            version: '1',
            condition: { broadcaster_user_id: broadcasterId },
            transport: { method: 'websocket', session_id: sessionId },
          }),
        });
        if (offlineOut.res && offlineOut.res.ok) {
          log('info', 'EventSub stream.offline subscribed');
        } else {
          const st = offlineOut.res ? offlineOut.res.status : 'err';
          log('warn', `EventSub stream.offline subscribe failed: ${st}`);
        }
      } catch (err) {
        log('warn', `EventSub stream.offline subscribe error: ${err && err.message ? err.message : 'failed'}`);
      }
    } catch (err) {
      const code = err && err.message ? err.message : 'subscribe-failed';
      setStatus({ state: 'error', lastError: code });
      log('warn', `EventSub subscribe error: ${code}`);
    }
  }

  function scheduleReconnect() {
    clearReconnectTimer();
    if (!active) return;
    reconnectAttempts += 1;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
    setStatus({ state: 'reconnecting' });
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (active) connect(EVENTSUB_WS_URL);
    }, delay);
    if (reconnectTimer && typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  async function handleMessage(rawData) {
    let msg;
    try {
      msg = JSON.parse(typeof rawData === 'string' ? rawData : String(rawData));
    } catch (_) {
      return;
    }
    const meta = msg && msg.metadata ? msg.metadata : {};
    const payload = msg && msg.payload ? msg.payload : {};
    const type = meta.message_type;

    if (type === 'session_welcome') {
      const sessionId = payload.session && payload.session.id ? String(payload.session.id) : '';
      if (sessionId) {
        setStatus({ state: 'subscribing', sessionId });
        await subscribeChannelRaid(sessionId);
      }
      return;
    }

    if (type === 'session_reconnect') {
      const nextUrl = payload.session && payload.session.reconnect_url ? String(payload.session.reconnect_url) : '';
      if (nextUrl && isAllowedUrl(nextUrl)) {
        connect(nextUrl);
      }
      return;
    }

    if (type === 'revocation') {
      setStatus({ state: 'error', lastError: 'revoked' });
      return;
    }

    if (type === 'notification' && meta.subscription_type === 'stream.offline') {
      const ev = payload.event && typeof payload.event === 'object' ? payload.event : {};
      const messageId = cleanStr(String(meta.message_id || ''));
      const broadcasterId = cleanStr(String(ev.broadcaster_user_id || ''));
      onStreamOffline({
        messageId,
        broadcasterId,
        at: new Date().toISOString(),
      });
      return;
    }

    if (type === 'notification' && meta.subscription_type === 'channel.raid') {
      const ev = payload.event && typeof payload.event === 'object' ? payload.event : {};
      const fromLogin = cleanStr(ev.from_broadcaster_user_login || '').toLowerCase();
      const fromName = cleanStr(ev.from_broadcaster_user_name || '') || fromLogin;
      const fromId = cleanStr(String(ev.from_broadcaster_user_id || ''));
      const viewers = Number.isFinite(Number(ev.viewers)) ? Number(ev.viewers) : 0;
      const messageId = cleanStr(String(meta.message_id || ''));
      if (!fromLogin && !fromName) return;
      onRaid({
        messageId,
        fromId,
        fromLogin,
        fromName,
        url: fromLogin ? `https://www.twitch.tv/${fromLogin}` : '',
        viewers,
      });
    }
  }

  function connect(url) {
    closeSocket();
    clearReconnectTimer();
    if (!active) return;
    if (typeof WebSocketImpl !== 'function') {
      setStatus({ state: 'error', lastError: 'websocket-unavailable' });
      return;
    }
    if (!isAllowedUrl(url)) {
      setStatus({ state: 'error', lastError: 'disallowed-url' });
      return;
    }
    setStatus({ state: 'connecting', lastError: '' });
    try {
      const socket = new WebSocketImpl(url);
      ws = socket;
      socket.onmessage = (ev) => {
        if (ws !== socket) return;
        Promise.resolve(handleMessage(ev && ev.data !== undefined ? ev.data : ev)).catch(() => {});
      };
      socket.onerror = () => {
        if (ws !== socket) return;
        setStatus({ lastError: 'websocket-error' });
      };
      socket.onclose = () => {
        if (ws !== socket) return;
        ws = null;
        if (active) scheduleReconnect();
      };
    } catch (err) {
      setStatus({ state: 'error', lastError: err && err.message ? err.message : 'connect-failed' });
      scheduleReconnect();
    }
  }

  async function start(secrets) {
    secretsApi = secrets || secretsApi;
    active = true;
    const oauth = await readOauth();
    if (!oauth) {
      setStatus({ state: 'no-credentials', lastError: 'no-credentials' });
      return { ok: false, reason: 'no-credentials' };
    }
    connect(EVENTSUB_WS_URL);
    return { ok: true };
  }

  function stop() {
    active = false;
    clearReconnectTimer();
    closeSocket();
    setStatus({ state: 'idle', sessionId: '', subscriptionId: '' });
  }

  return {
    start,
    stop,
    getStatus: () => ({ ...status }),
    _handleMessage: handleMessage,
  };
}

module.exports = {
  EVENTSUB_WS_URL,
  createEventSubClient,
};
