'use strict';

/**
 * VK Video Live（live.vkvideo.ru / stream.site@1）。
 * 通信先は https://api.live.vkvideo.ru だけ。リダイレクトは追わない。
 * 認証は cookies.vk-main の auth Cookie（accessToken）または vk.config を使う。
 * 先に現在の配信設定を取得し、題名（title_data）・カテゴリだけ差し替えて保存する。
 * legacy は秘密を読まず通信しない。shadow と dryRun も通信しない。
 */

const API_ORIGIN = 'https://api.live.vkvideo.ru';
const LOGIN_URL = 'https://live.vkvideo.ru/';
const COOKIE_SECRET = 'cookies.vk-main';
const CONFIG_SECRET = 'vk.config';
const REQUEST_TIMEOUT_MS = 15000;
const LOGIN_OPEN_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_BODY = 1024 * 1024;
const MAX_SECRET = 64 * 1024;
const MAX_TEXT = 2000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CHANNEL_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const AUTH_OPEN_CODES = new Set(['not-configured', 'unauthorized', 'channel-not-found']);

const KNOWN = new Set([
  'not-configured',
  'needs-title-or-category',
  'category-not-found',
  'channel-not-found',
  'title-not-reflected',
  'category-not-reflected',
  'unauthorized',
  'network'
]);

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function httpCode(status) {
  const n = Number(status);
  if (n === 401 || n === 403) return 'unauthorized';
  if (Number.isInteger(n) && n >= 400 && n <= 599) return 'http-' + n;
  return 'network';
}

function asCode(err) {
  const code = err && err.code;
  if (KNOWN.has(code)) return code;
  if (typeof code === 'string' && /^http-[45]\d\d$/.test(code)) return code;
  return 'network';
}

function clean(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 4096) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function parseJson(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_BODY) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function allowedUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  return parsed.origin === API_ORIGIN;
}

function extractAuthCookieValue(rawCookie) {
  if (typeof rawCookie !== 'string' || !rawCookie || rawCookie.length > MAX_SECRET) return '';
  const trimmed = rawCookie.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const bag = obj.cookies && typeof obj.cookies === 'object' && !Array.isArray(obj.cookies)
          ? obj.cookies
          : obj;
        if (typeof bag.auth === 'string' && bag.auth) return bag.auth;
      }
    } catch (_) {}
  }
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        const hit = arr.find((c) => c && c.name === 'auth' && typeof c.value === 'string');
        if (hit) return hit.value;
      }
    } catch (_) {}
  }
  const pairs = trimmed.split(';');
  for (const part of pairs) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === 'auth') return part.slice(eq + 1).trim();
  }
  return '';
}

function parseAuthTokenFromCookie(rawCookie) {
  const val = extractAuthCookieValue(rawCookie);
  if (!val) return null;
  const candidates = [val];
  try {
    const decoded = decodeURIComponent(val);
    if (decoded !== val) candidates.push(decoded);
  } catch (_) {}
  for (const cand of candidates) {
    const obj = parseJson(cand);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    const accessToken = clean(obj.accessToken || obj.access_token || '');
    if (accessToken) {
      return {
        accessToken,
        refreshToken: clean(obj.refreshToken || obj.refresh_token || ''),
        expiresAt: Number.isFinite(Number(obj.expiresAt)) ? Number(obj.expiresAt) : null
      };
    }
  }
  return null;
}

function parseConfig(rawConfig) {
  if (typeof rawConfig !== 'string' || !rawConfig || rawConfig.length > MAX_SECRET) return {};
  const obj = parseJson(rawConfig);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const ch = clean(obj.channel_url || obj.channelUrl || obj.blog_url || obj.blogUrl || '');
  return {
    accessToken: clean(obj.access_token || obj.accessToken || ''),
    channelUrl: CHANNEL_RE.test(ch) ? ch : ''
  };
}

function buildTitleData(title) {
  return JSON.stringify([
    {
      type: 'text',
      content: JSON.stringify([String(title || '').trim(), 'unstyled', []]),
      modificator: ''
    }
  ]);
}

function extractPlainTitle(rawTitleData) {
  let list = rawTitleData;
  if (typeof rawTitleData === 'string') {
    list = parseJson(rawTitleData);
  }
  if (!Array.isArray(list)) return '';
  const parts = [];
  for (const seg of list) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.type === 'space') {
      parts.push(' ');
      continue;
    }
    if (typeof seg.content === 'string' && seg.content) {
      const tuple = parseJson(seg.content);
      if (Array.isArray(tuple) && typeof tuple[0] === 'string') {
        parts.push(tuple[0]);
      }
    }
  }
  return parts.join('').trim();
}

function modeOf(box) {
  if (!box) return 'legacy';
  let m = '';
  try {
    m = typeof box.mode === 'function' ? box.mode() : box.mode;
  } catch (_) {
    return 'legacy';
  }
  return m === 'live' || m === 'shadow' || m === 'legacy' ? m : 'legacy';
}

function resolveMode(meta, box) {
  if (meta && meta.dryRun === true) return 'shadow';
  const m = meta && meta.mode;
  if (m === 'live' || m === 'shadow' || m === 'legacy') return m;
  return modeOf(box);
}

function createSiteVk(deps) {
  const options = deps || {};
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : function defaultFetch(url, init) { return globalThis.fetch(url, init); };
  const nowFn = typeof options.now === 'function' ? options.now : function defaultNow() { return new Date(); };

  let ctx = null;
  let chain = Promise.resolve();
  let cachedChannelUrl = '';
  let loginOpenAt = 0;
  let loginOpenForOutage = false;
  const last = { result: '', at: '', error: '' };

  function nowMs() {
    try {
      const v = nowFn();
      const ms = v instanceof Date ? v.getTime() : Number(v);
      if (Number.isFinite(ms)) return ms;
    } catch (_) {}
    return Date.now();
  }

  function nowIso() {
    return new Date(nowMs()).toISOString();
  }

  function log(level, message) {
    try {
      if (ctx && ctx.log && typeof ctx.log[level] === 'function') {
        ctx.log[level](message);
      }
    } catch (_) {}
  }

  function finish(ok, errorCode) {
    last.result = ok ? 'ok' : 'ng';
    last.at = nowIso();
    last.error = ok ? '' : (errorCode || 'network');
    if (ok) {
      loginOpenAt = 0;
      loginOpenForOutage = false;
      return { ok: true };
    }
    const code = errorCode || 'network';
    maybeOpenLogin(code);
    return { ok: false, error: code };
  }

  function maybeOpenLogin(code) {
    if (!AUTH_OPEN_CODES.has(code)) return false;
    if (modeOf(ctx) !== 'live') return false;
    let ext = null;
    try { ext = ctx && ctx.external; } catch (_) { ext = null; }
    if (!ext || typeof ext.open !== 'function') return false;
    const t = nowMs();
    if (loginOpenForOutage && loginOpenAt > 0 && t - loginOpenAt < LOGIN_OPEN_COOLDOWN_MS) {
      return false;
    }
    loginOpenForOutage = true;
    loginOpenAt = t;
    log('info', 'open-login');
    try {
      Promise.resolve(ext.open(LOGIN_URL)).catch(() => {});
    } catch (_) {}
    return true;
  }

  function openLogin(params, passed) {
    const box = passed || ctx;
    let ext = null;
    try { ext = box && box.external; } catch (_) { ext = null; }
    if (!ext || typeof ext.open !== 'function') {
      return Promise.resolve({ ok: false, error: 'unavailable' });
    }
    try {
      return Promise.resolve(ext.open(LOGIN_URL)).then(
        () => ({ ok: true }),
        () => ({ ok: false, error: 'open-failed' })
      );
    } catch (_) {
      return Promise.resolve({ ok: false, error: 'open-failed' });
    }
  }

  function enqueue(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  async function readText(res) {
    const text = res && typeof res.text === 'function' ? await res.text() : '';
    if (typeof text !== 'string') return '';
    return text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text;
  }

  async function requestJson(url, token, opts) {
    if (!allowedUrl(url)) throw fail('network');
    const init = Object.assign({
      method: 'GET',
      redirect: 'manual',
      headers: {}
    }, opts || {});
    init.headers = Object.assign({
      'Accept': 'application/json',
      'User-Agent': UA,
      'Authorization': 'Bearer ' + token
    }, init.headers || {});

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    if (controller) init.signal = controller.signal;
    try {
      const res = await fetchImpl(url, init);
      const text = await readText(res);
      return { status: res ? res.status : 0, json: parseJson(text) };
    } catch (_) {
      throw fail('network');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function readSecretText(target, name) {
    try {
      const got = await target.secrets.get(name);
      if (typeof got === 'string') return got;
      if (got && got.ok === true && typeof got.value === 'string') return got.value;
    } catch (_) {}
    return '';
  }

  function cookieKeyNames(rawCookie) {
    if (typeof rawCookie !== 'string' || !rawCookie || rawCookie.length > MAX_SECRET) return [];
    const trimmed = rawCookie.trim();
    if (trimmed.startsWith('{')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const bag = obj.cookies && typeof obj.cookies === 'object' && !Array.isArray(obj.cookies)
            ? obj.cookies
            : obj;
          return Object.keys(bag).slice(0, 30);
        }
      } catch (_) {}
    }
    return [];
  }

  async function loadAuth(passed) {
    const target = passed || ctx;
    if (!target || !target.secrets || typeof target.secrets.get !== 'function') {
      return { accessToken: '', channelUrl: '', cookieKeys: [] };
    }
    const rawCookie = await readSecretText(target, COOKIE_SECRET);
    const rawConfig = await readSecretText(target, CONFIG_SECRET);
    const fromCookie = parseAuthTokenFromCookie(rawCookie);
    const fromConfig = parseConfig(rawConfig);
    return {
      accessToken: (fromCookie && fromCookie.accessToken) || fromConfig.accessToken || '',
      channelUrl: fromConfig.channelUrl || cachedChannelUrl || '',
      cookieKeys: cookieKeyNames(rawCookie)
    };
  }

  function extractChannelFromUserCurrent(json) {
    const data = json && json.data ? json.data : json;
    if (!data || typeof data !== 'object') return '';
    if (typeof data.blogUrl === 'string' && data.blogUrl.trim()) return data.blogUrl.trim();
    if (Array.isArray(data.managedChannels) && data.managedChannels.length > 0) {
      const owned = data.managedChannels.find((c) => c && (c.moderatorRole === 'OWNER' || c.accessRole === 'OWNER'))
        || data.managedChannels[0];
      if (owned && typeof owned.channelUrl === 'string' && owned.channelUrl.trim()) return owned.channelUrl.trim();
    }
    if (data.channel && typeof data.channel.url === 'string' && data.channel.url.trim()) {
      return data.channel.url.trim();
    }
    if (Array.isArray(data.channels) && data.channels[0] && typeof data.channels[0].url === 'string') {
      return data.channels[0].url.trim();
    }
    return '';
  }

  function extractChannelFromActor(json) {
    const data = json && json.data ? json.data : json;
    const refs = (json && json.refs) || (data && data.refs) || {};
    const channelsMap = refs && refs.channels && typeof refs.channels === 'object' ? refs.channels : {};
    const actor = data && data.actor && typeof data.actor === 'object' ? data.actor : null;
    if (actor && Array.isArray(actor.managedChannels) && actor.managedChannels.length > 0) {
      const owned = actor.managedChannels.find((c) => c && c.accessRole === 'OWNER') || actor.managedChannels[0];
      const chObj = owned && owned.channelId != null ? channelsMap[String(owned.channelId)] : null;
      if (chObj && typeof chObj.url === 'string' && chObj.url.trim()) return chObj.url.trim();
    }
    const keys = Object.keys(channelsMap);
    if (keys.length > 0 && channelsMap[keys[0]] && typeof channelsMap[keys[0]].url === 'string') {
      return channelsMap[keys[0]].url.trim();
    }
    return '';
  }

  async function resolveChannelUrl(token, knownChannel) {
    if (knownChannel && CHANNEL_RE.test(knownChannel)) return knownChannel;
    let res = await requestJson(API_ORIGIN + '/v1/user/current', token);
    if (res.status === 401 || res.status === 403) throw fail('unauthorized');
    let rawUrl = '';
    if (res.status === 200) {
      rawUrl = extractChannelFromUserCurrent(res.json);
    } else if (res.status === 404) {
      res = await requestJson(API_ORIGIN + '/v8/actor', token);
      if (res.status === 401 || res.status === 403) throw fail('unauthorized');
      if (res.status !== 200) throw fail(httpCode(res.status));
      rawUrl = extractChannelFromActor(res.json);
    } else {
      throw fail(httpCode(res.status));
    }
    const ch = clean(String(rawUrl || ''));
    if (!CHANNEL_RE.test(ch)) throw fail('channel-not-found');
    cachedChannelUrl = ch;
    return ch;
  }

  async function fetchManageStream(token, channelUrl) {
    const url = API_ORIGIN + '/v1/channel/' + encodeURIComponent(channelUrl) + '/manage/stream';
    const res = await requestJson(url, token);
    if (res.status === 401 || res.status === 403) throw fail('unauthorized');
    if (res.status === 404) throw fail('channel-not-found');
    if (res.status !== 200) throw fail(httpCode(res.status));
    const stream = (res.json && res.json.data && res.json.data.stream)
      || (res.json && res.json.stream)
      || (res.json && res.json.data)
      || {};
    return typeof stream === 'object' && stream ? stream : {};
  }

  async function searchCategory(token, query) {
    const q = clean(query);
    if (!q) return '';
    const url = API_ORIGIN + '/v1/category/search?query=' + encodeURIComponent(q) + '&limit=20';
    const res = await requestJson(url, token);
    if (res.status === 401 || res.status === 403) throw fail('unauthorized');
    if (res.status !== 200) return '';
    const list = (res.json && res.json.data && Array.isArray(res.json.data.categories) && res.json.data.categories)
      || (res.json && Array.isArray(res.json.data) && res.json.data)
      || [];
    const lower = q.toLowerCase();
    const exact = list.find((c) => c && typeof c.title === 'string' && c.title.trim().toLowerCase() === lower);
    const chosen = exact || list[0];
    return chosen && chosen.id != null ? String(chosen.id) : '';
  }

  async function suggestCategories(query) {
    const mode = modeOf(ctx);
    if (mode !== 'live') return [];
    const auth = await loadAuth();
    if (!auth.accessToken) return [];
    const q = clean(query);
    if (!q) return [];
    try {
      const url = API_ORIGIN + '/v1/category/search?query=' + encodeURIComponent(q) + '&limit=20';
      const res = await requestJson(url, auth.accessToken);
      if (res.status !== 200) return [];
      const list = (res.json && res.json.data && Array.isArray(res.json.data.categories) && res.json.data.categories)
        || (res.json && Array.isArray(res.json.data) && res.json.data)
        || [];
      return list
        .filter((c) => c && typeof c.title === 'string' && c.title.trim())
        .map((c) => ({ id: String(c.id || ''), name: c.title.trim() }));
    } catch (_) {
      return [];
    }
  }

  async function updateMetadata(input, meta) {
    return enqueue(async function () {
      const mode = resolveMode(meta, ctx);
      if (mode === 'legacy') return { ok: true };
      if (mode === 'shadow') return { ok: true, dryRun: true };

      const title = input && typeof input.title === 'string' ? input.title.trim() : '';
      const category = input && typeof input.category === 'string' ? input.category.trim() : '';
      if (!title && !category) return finish(false, 'needs-title-or-category');
      if (title.length > MAX_TEXT || category.length > MAX_TEXT) {
        return finish(false, 'needs-title-or-category');
      }

      try {
        const auth = await loadAuth();
        if (!auth.accessToken) return finish(false, 'not-configured');
        const channelUrl = await resolveChannelUrl(auth.accessToken, auth.channelUrl);
        const current = await fetchManageStream(auth.accessToken, channelUrl);

        let categoryId = current.category && current.category.id != null
          ? String(current.category.id)
          : (current.category_id != null ? String(current.category_id) : '');
        let categoryMissing = false;
        if (category) {
          const foundId = await searchCategory(auth.accessToken, category);
          if (foundId) {
            categoryId = foundId;
          } else {
            categoryMissing = true;
          }
        }
        if (categoryMissing && !title) {
          return finish(false, 'category-not-found');
        }

        const params = new URLSearchParams();
        if (categoryId) params.set('category_id', categoryId);
        if (current.da_nick != null && current.da_nick !== '') params.set('da_nick', String(current.da_nick));
        const subId = current.subscription_level_id;
        params.set('subscription_level_id', subId == null || Number(subId) === 0 ? '' : String(subId));
        if (title) {
          params.set('title_data', buildTitleData(title));
        } else if (current.title_data != null) {
          params.set(
            'title_data',
            typeof current.title_data === 'string' ? current.title_data : JSON.stringify(current.title_data)
          );
        }
        if (current.planned_at != null && current.planned_at !== '') {
          params.set('planned_at', String(current.planned_at));
        }

        const putUrl = API_ORIGIN + '/v1/channel/' + encodeURIComponent(channelUrl) + '/manage/stream';
        const res = await requestJson(putUrl, auth.accessToken, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: params.toString()
        });
        if (res.status === 401 || res.status === 403) return finish(false, 'unauthorized');
        if (res.status < 200 || res.status >= 300) return finish(false, httpCode(res.status));

        log('info', 'update ok');
        finish(true);
        if (categoryMissing) return { ok: true, verified: false, reason: 'category-not-updated' };

        try {
          const verify = await fetchManageStream(auth.accessToken, channelUrl);
          if (title) {
            const actualTitle = extractPlainTitle(verify.title_data || verify.titleData) || clean(String(verify.title || ''));
            if (actualTitle && actualTitle !== title) return finish(false, 'title-not-reflected');
            return actualTitle === title ? { ok: true, verified: true } : { ok: true, verified: false, reason: 'not-verified' };
          }
          if (categoryId) {
            const actualCatId = verify.category && verify.category.id != null
              ? String(verify.category.id)
              : (verify.category_id != null ? String(verify.category_id) : '');
            if (actualCatId && actualCatId !== categoryId) return finish(false, 'category-not-reflected');
            return actualCatId === categoryId ? { ok: true, verified: true } : { ok: true, verified: false, reason: 'not-verified' };
          }
          return { ok: true, verified: true };
        } catch (_) {
          return { ok: true, verified: false, reason: 'not-verified' };
        }
      } catch (err) {
        const code = asCode(err);
        log('warn', 'update ' + code);
        return finish(false, code);
      }
    });
  }

  async function getStatus() {
    return enqueue(async function () {
      if (modeOf(ctx) !== 'live') return {};
      try {
        const auth = await loadAuth();
        if (!auth.accessToken) return {};
        const channelUrl = await resolveChannelUrl(auth.accessToken, auth.channelUrl);
        const current = await fetchManageStream(auth.accessToken, channelUrl);
        const out = {};
        const title = extractPlainTitle(current.title_data || current.titleData) || clean(String(current.title || ''));
        if (title) out.title = title;
        if (current.category && typeof current.category.title === 'string' && current.category.title.trim()) {
          out.category = current.category.title.trim();
        }
        return out;
      } catch (_) {
        return {};
      }
    });
  }

  async function panelStatus(params, passed) {
    const box = passed || ctx;
    const auth = await loadAuth(box);
    return {
      ok: true,
      configured: Boolean(auth.accessToken),
      mode: modeOf(box),
      channelUrl: auth.channelUrl || '',
      cookieKeys: auth.cookieKeys || [],
      lastResult: last.result || 'none',
      lastAt: last.at || '',
      lastError: last.error || ''
    };
  }

  async function checkAuth(params, passed) {
    const box = passed || ctx;
    const auth = await loadAuth(box);
    if (!auth.accessToken) {
      return { ok: true, configured: false, auth: 'missing' };
    }
    try {
      const channelUrl = await resolveChannelUrl(auth.accessToken, auth.channelUrl);
      const current = await fetchManageStream(auth.accessToken, channelUrl);
      const streamTitle = extractPlainTitle(current.title_data || current.titleData) || clean(String(current.title || ''));
      const categoryTitle = current.category && typeof current.category.title === 'string'
        ? current.category.title.trim()
        : '';
      return { ok: true, configured: true, auth: 'ok', channelUrl, streamTitle, categoryTitle };
    } catch (err) {
      return { ok: false, configured: true, auth: 'error', error: asCode(err) };
    }
  }

  async function isConfigured() {
    if (modeOf(ctx) === 'legacy') {
      try {
        return Boolean((await loadAuth()).accessToken);
      } catch (_) {
        return false;
      }
    }
    try {
      return Boolean((await loadAuth()).accessToken);
    } catch (_) {
      return false;
    }
  }

  async function health() {
    const ok = await isConfigured();
    return { ok, detail: ok ? 'configured' : 'not-configured' };
  }

  function updateTitle(title, meta) {
    const category = meta && typeof meta.category === 'string' ? meta.category : '';
    return updateMetadata({ title, category }, meta);
  }

  function onEvent(name, payload) {
    const topic = typeof name === 'string' ? name : (name && name.topic) || '';
    if (topic === 'auth.updated' || topic === 'plugin.dataChanged') {
      cachedChannelUrl = '';
      loginOpenAt = 0;
      loginOpenForOutage = false;
    }
    void payload;
  }

  function load(pluginCtx) {
    ctx = pluginCtx || null;
    cachedChannelUrl = '';
    loginOpenAt = 0;
    loginOpenForOutage = false;
  }

  function start() {}

  function stop() {
    loginOpenAt = 0;
    loginOpenForOutage = false;
  }

  function destroy() {
    ctx = null;
    cachedChannelUrl = '';
    loginOpenAt = 0;
    loginOpenForOutage = false;
  }

  return {
    load,
    start,
    stop,
    destroy,
    health,
    isConfigured,
    updateMetadata,
    updateTitle,
    getStatus,
    suggestCategories,
    onEvent,
    actions: {
      getStatus: panelStatus,
      checkAuth,
      openLogin
    }
  };
}

const singleton = createSiteVk();
singleton.createSiteVk = createSiteVk;
singleton.buildTitleData = buildTitleData;
singleton.extractPlainTitle = extractPlainTitle;
singleton.parseAuthTokenFromCookie = parseAuthTokenFromCookie;
module.exports = singleton;
