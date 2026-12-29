'use strict';

/**
 * ふわっち（Whowatch）コメント送信（chat.sink@1）。
 * - comment-send から ctx.peers 経由で sendComment が呼ばれる。
 * - Cookie とキャプチャ済み X-WHOWATCH-DEVICE-ID を使い、
 *   POST https://api.whowatch.tv/lives/{liveId}/comments（last_updated_at 付き）へ送る。
 * - 秘密値はログ・UI・返却値へ一切出さない。
 */

const {
  parseCookieHeader,
  extractDeviceId,
  validLiveId,
  extractUserPath,
  fetchActiveLiveId,
  sendComment: apiSendComment
} = require('./lib/whowatch-api');

const SITE = 'whowatch';
const COOKIE_SECRET = 'cookies.whowatch-main';
const CAPTURE_SECRET = 'capture.whowatch-main.whowatch-http';
const MAX_TEXT = 200;
const ERROR_RE = /^[a-z0-9-]{1,40}$/;

function normalizeError(code) {
  const raw = String(code == null ? '' : code).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (raw && ERROR_RE.test(raw)) return raw;
  return 'failed';
}

function createSinkWhowatch(options = {}) {
  const fetchFn = typeof options.fetch === 'function' ? options.fetch : undefined;
  let ctx = null;
  let last = { result: '', at: '', configured: false, lastError: '' };

  function modeOf() {
    try {
      const m = ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'shadow';
      if (m === 'live' || m === 'shadow' || m === 'legacy') return m;
    } catch (_) {}
    return 'shadow';
  }

  async function readAuth() {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') {
      return { hasCookie: false, hasDeviceId: false, cookie: null, capture: null };
    }
    let cookie = null;
    let capture = null;
    try { cookie = await ctx.secrets.get(COOKIE_SECRET); } catch (_) { cookie = null; }
    try { capture = await ctx.secrets.get(CAPTURE_SECRET); } catch (_) { capture = null; }
    return {
      hasCookie: Boolean(parseCookieHeader(cookie)),
      hasDeviceId: Boolean(extractDeviceId(capture)),
      cookie,
      capture
    };
  }

  async function resolveLiveId(input, meta) {
    const direct = validLiveId((meta && meta.liveId) || (input && input.liveId));
    if (direct) return direct;

    let userPath = '';
    if (ctx && ctx.peers && typeof ctx.peers.run === 'function') {
      try {
        const stRan = await ctx.peers.run('site-whowatch', 'getStatus', []);
        const st = stRan && stRan.result === 'ok' ? stRan.value : null;
        if (st && typeof st === 'object') {
          const fromSite = validLiveId(st.activeLiveId);
          if (fromSite) return fromSite;
          if (!userPath) userPath = extractUserPath(st.userPath);
        }
      } catch (_) {}
      try {
        const slotRan = await ctx.peers.run('slot-whowatch', 'getSlotStatus', []);
        const slot = slotRan && slotRan.result === 'ok' ? slotRan.value : null;
        if (slot && typeof slot === 'object') {
          const fromSlot = validLiveId(slot.lastLiveId);
          if (fromSlot) return fromSlot;
          if (!userPath) userPath = extractUserPath(slot.userPath);
        }
      } catch (_) {}
    }

    if (userPath) {
      try {
        const synced = await fetchActiveLiveId({ userPath, fetch: fetchFn });
        if (synced && synced.ok === true && synced.liveId) {
          return validLiveId(synced.liveId);
        }
      } catch (_) {}
    }
    return '';
  }

  async function sendComment(input, meta) {
    if (!input || input.site !== SITE) {
      return { ok: false, error: 'wrong-site' };
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) return { ok: false, error: 'bad-text' };
    if (Array.from(text).length > MAX_TEXT) return { ok: false, error: 'text-length' };

    if (meta && meta.dryRun === true) return { ok: true, dryRun: true };
    const mode = modeOf();
    if (mode === 'legacy') return { ok: false, error: 'legacy' };
    if (mode === 'shadow') return { ok: true, dryRun: true };

    const auth = await readAuth();
    const nowIso = new Date().toISOString();
    if (!auth.hasCookie || !auth.hasDeviceId) {
      last = { result: 'ng', at: nowIso, configured: false, lastError: 'no-credentials' };
      return { ok: false, error: 'no-credentials' };
    }

    const liveId = await resolveLiveId(input, meta);
    if (!liveId) {
      last = { result: 'ng', at: nowIso, configured: true, lastError: 'not-live' };
      return { ok: false, error: 'not-live' };
    }

    const res = await apiSendComment({
      liveId,
      message: text,
      cookie: auth.cookie,
      capture: auth.capture,
      fetch: fetchFn
    });
    if (res && res.ok === true) {
      last = { result: 'ok', at: nowIso, configured: true, lastError: '' };
      return { ok: true };
    }
    const err = normalizeError(res && res.error ? res.error : 'failed');
    last = { result: 'ng', at: nowIso, configured: true, lastError: err };
    return { ok: false, error: err };
  }

  async function getStatus() {
    const auth = await readAuth();
    const configured = auth.hasCookie && auth.hasDeviceId;
    return {
      ok: true,
      site: SITE,
      mode: modeOf(),
      configured,
      hasCookie: auth.hasCookie,
      hasDeviceId: auth.hasDeviceId,
      result: last.result,
      lastError: last.lastError,
      at: last.at
    };
  }

  async function health() {
    const auth = await readAuth();
    const ok = auth.hasCookie && auth.hasDeviceId;
    return { ok, detail: ok ? 'sink-whowatch' : 'not-configured' };
  }

  return {
    load(pluginCtx) {
      ctx = pluginCtx || null;
    },
    start() {},
    stop() {},
    destroy() {
      ctx = null;
    },
    health,
    sendComment,
    getStatus,
    actions: {
      getStatus
    }
  };
}

const singleton = createSinkWhowatch();
singleton.createSinkWhowatch = createSinkWhowatch;
module.exports = singleton;
