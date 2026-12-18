'use strict';

/**
 * SOOP の題名更新（stream.site@1）。
 * Cookie は cookies.soop-main。題名保存の本文は capture.soop-main.soop-save。
 * 成功してもファイルにも金庫にも書き戻さない。毎回 capture を土台に題名だけ載せる。
 * 宛先は sooplive.com / sooplive.co.kr（soop.io は不可）。リダイレクトは追わない。
 */

const qs = require('querystring');
const { createRecovery } = require('./recovery');

const COOKIE = 'cookies.soop-main';
const CAPTURE = 'capture.soop-main.soop-save';
const DEFAULT_URL = 'https://api-broadcast.sooplive.com/broad/setting';
const SETTINGS_URL = 'https://api-broadcast.sooplive.com/broad/pc/external-device/settings';
const DASHBOARD_URL = 'https://dashboard.sooplive.com/';
const LOGIN_OPEN_COOLDOWN_MS = 10 * 60 * 1000;
const AUTH_OPEN_ERRORS = new Set(['not-configured', 'unauthorized', 'login-expired', 'redirect', 'bad-response']);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MAX_SECRET = 262144;

// L9b: 転送先（Location）。本物の fetch は headers.get、試験の偽の返事は普通のオブジェクト
function locationOf(res) {
  try {
    const h = res && res.headers;
    if (!h) return '';
    if (typeof h.get === 'function') return String(h.get('location') || '');
    return String(h.location || h.Location || '');
  } catch (_) { return ''; }
}

function createSiteSoop(deps) {
  const options = deps || {};
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : function defaultFetch(url, init) { return globalThis.fetch(url, init); };
  const nowFn = typeof options.now === 'function' ? options.now : function defaultNow() { return new Date(); };

  let ctx = null;
  let lastResult = 'none';
  let lastAt = '';
  let seenTitle = '';
  let seenCategory = '';
  let statusNeeds = null, statusNeedsAt = 0;
  let loginOpenAt = 0;
  let loginOpenForOutage = false;

  function resetLoginOpen() {
    loginOpenAt = 0;
    loginOpenForOutage = false;
  }

  function nowMs() {
    try {
      const value = nowFn();
      const ms = value instanceof Date ? value.getTime() : Number(value);
      if (Number.isFinite(ms)) return ms;
    } catch (_) {}
    return Date.now();
  }

  function maybeOpenDashboard(code) {
    if (!AUTH_OPEN_ERRORS.has(code)) return false;
    if (modeOf() !== 'live') return false;
    let ext = null;
    try { ext = ctx && ctx.external; } catch (_) { ext = null; }
    if (!ext || typeof ext.open !== 'function') return false;
    const t = nowMs();
    if (loginOpenForOutage && loginOpenAt > 0 && t - loginOpenAt < LOGIN_OPEN_COOLDOWN_MS) {
      return false;
    }
    loginOpenForOutage = true;
    loginOpenAt = t;
    say('info', 'open-dashboard');
    try {
      Promise.resolve(ext.open(DASHBOARD_URL)).catch(() => {});
    } catch (_) {}
    return true;
  }
  const recovery = createRecovery({
    isLive: () => modeOf() === 'live', ready: loginNeeds,
    latest: async () => {
      if (!ctx || !ctx.api || !ctx.api.call) return null;
      const result = await ctx.api.call('favorites.get', {});
      return result && result.state;
    },
    send: input => performMetadata(input, {}),
    setTimeout: options.setTimeout, clearTimeout: options.clearTimeout
  });

  function nowIso() {
    try {
      const value = nowFn();
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isFinite(date.getTime())) return date.toISOString();
    } catch (err) { /* 時計が壊れても更新自体は続ける */ }
    return new Date().toISOString();
  }

  function say(level, message) {
    if (!ctx || typeof ctx.logger !== 'function') return;
    ctx.logger(level, typeof ctx.redact === 'function' ? ctx.redact(message) : message);
  }

  function note(ok) {
    lastResult = ok ? 'ok' : 'ng';
    lastAt = nowIso();
  }

  function fail(code) {
    return { ok: false, error: code };
  }

  function modeOf() {
    try {
      const mode = ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'legacy';
      if (mode === 'live' || mode === 'shadow' || mode === 'legacy') return mode;
    } catch (err) { /* モードが取れなければ外に出ない */ }
    return 'legacy';
  }

  function held(meta) {
    if (meta && meta.dryRun === true) return { ok: true, dryRun: true };
    const mode = modeOf();
    if (mode === 'shadow') return { ok: true, dryRun: true };
    if (mode !== 'live') return { ok: true };
    return null;
  }

  function parseJson(raw) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_SECRET) return null;
    try {
      return JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (err) {
      return null;
    }
  }

  function allStringValues(obj) {
    const names = Object.keys(obj);
    if (!names.length) return false;
    for (let i = 0; i < names.length; i += 1) {
      if (typeof obj[names[i]] !== 'string') return false;
    }
    return true;
  }

  function cookieHeader(raw) {
    if (typeof raw !== 'string') return '';
    const text = raw.trim();
    if (!text || text.length > MAX_SECRET) return '';
    if (/[\r\n\u0000]/.test(text) && text.charAt(0) !== '{' && text.charAt(0) !== '[') return '';
    const data = parseJson(text);
    if (data == null) {
      if (text.indexOf('=') === -1 || /[\r\n\u0000]/.test(text)) return '';
      return text;
    }
    if (typeof data === 'string') {
      if (!data || data.indexOf('=') === -1 || /[\r\n\u0000]/.test(data)) return '';
      return data;
    }
    if (typeof data !== 'object' || Array.isArray(data)) return '';
    if (typeof data.cookieString === 'string' && data.cookieString.trim()) {
      const value = data.cookieString.trim();
      if (/[\r\n\u0000]/.test(value)) return '';
      return value;
    }
    if (typeof data.cookies === 'string' && data.cookies.trim()) {
      const value = data.cookies.trim();
      if (/[\r\n\u0000]/.test(value)) return '';
      return value;
    }
    let map = null;
    if (data.cookies && typeof data.cookies === 'object' && !Array.isArray(data.cookies)) map = data.cookies;
    else if (data.cookieObj && typeof data.cookieObj === 'object' && !Array.isArray(data.cookieObj)) map = data.cookieObj;
    else if (allStringValues(data)) map = data;
    if (!map) return '';
    const parts = [];
    const names = Object.keys(map);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      const value = map[name];
      if (typeof name !== 'string' || typeof value !== 'string') continue;
      if (!name || name.length > 256 || /[\r\n\u0000;=]/.test(name) || /[\r\n\u0000]/.test(value)) continue;
      parts.push(name + '=' + value);
    }
    return parts.join('; ');
  }

  function formObject(value) {
    if (!value) return null;
    if (typeof value === 'object' && !Array.isArray(value)) {
      return Object.keys(value).length ? value : null;
    }
    if (typeof value !== 'string' || value.indexOf('=') === -1) return null;
    const params = new URLSearchParams(value);
    const out = {};
    for (const pair of params) out[pair[0]] = pair[1];
    return Object.keys(out).length ? out : null;
  }

  function soopHost(host) {
    if (host === 'soop.io' || host.endsWith('.soop.io')) return false;
    return host === 'sooplive.com' || host.endsWith('.sooplive.com')
      || host === 'sooplive.co.kr' || host.endsWith('.sooplive.co.kr');
  }

  // 配信情報取得APIをタイトル保存先として誤採用しない。2xxだけ返すAPIを
  // 保存成功と誤表示しないため、キャプチャのパスも保存APIに限定する。
  function isSaveEndpoint(value) {
    try {
      const parsed = new URL(value);
      return /^\/broad\/setting\/?$/i.test(parsed.pathname || '');
    } catch (_) {
      return false;
    }
  }

  function captureDisabled(raw) {
    const data = parseJson(raw);
    return !!(data && typeof data === 'object' && !Array.isArray(data) && data.enabled === false);
  }

  function templateFromSettings(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      return null;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const info = data.broad_info;
    if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
    const category = info.category != null ? String(info.category) : (info.category_no != null ? String(info.category_no) : '');
    const isWait = info.is_wait === 'Y' ? 'Y' : 'N';
    const hasPwd = data.is_password != null ? String(data.is_password) : (info.broad_pwd ? '1' : '0');
    const endingMsg = info.broad_ending_msg != null
      ? String(info.broad_ending_msg)
      : (info.ending_msg != null ? String(info.ending_msg) : '');
    return {
      url: DEFAULT_URL,
      body: {
        title: info.title != null ? String(info.title) : '',
        category_no: category,
        hashtags: info.hashtags != null ? String(info.hashtags) : '',
        broad_grade: 19 === Number(info.broad_grade) ? '19' : '0',
        broad_hidden: 1 === Number(info.broad_hidden) ? '1' : '0',
        broad_tune_out: 1 === Number(info.broad_tune_out) ? '1' : '0',
        paid_promotion: 1 === Number(info.paid_promotion) ? '1' : '0',
        strm_lang_type: info.strm_lang_type ? String(info.strm_lang_type) : 'ko_KR',
        broad_pwd_chk: hasPwd,
        access_code: info.broad_pwd != null ? String(info.broad_pwd) : '',
        is_wait: isWait,
        waiting_time: isWait === 'Y' ? String(Number(info.waiting_time) || 10) : '',
        water_mark: String(Number(info.water_mark) || 1),
        ending_msg: endingMsg
      }
    };
  }

  function parseCapture(raw) {
    const data = parseJson(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.enabled === false) return null;
    const body = formObject(data.raw_body) || formObject(data.body);
    if (!body) return null;
    const url = typeof data.url === 'string' && data.url.trim() ? data.url.trim() : DEFAULT_URL;
    if (!isSaveEndpoint(url)) return null;
    return { url: url, body: body };
  }

  async function readSecret(name) {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') return '';
    let result;
    try {
      result = await ctx.secrets.get(name);
    } catch (err) {
      return '';
    }
    if (!result || result.ok !== true || typeof result.value !== 'string') return '';
    return result.value;
  }

  function buildFormBody(fields) {
    const out = {};
    const names = Object.keys(fields);
    for (let i = 0; i < names.length; i += 1) {
      const key = names[i];
      const value = fields[key];
      if (value === undefined || value === null) continue;
      out[key] = String(value);
    }
    return qs.stringify(out);
  }

  async function call(url, init) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      return { error: 'network' };
    }
    const host = String(parsed.hostname || '').toLowerCase().replace(/\.+$/, '');
    const pathname = parsed.pathname || '';
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !soopHost(host)
      || (!/^\/broad\/setting\/?$/i.test(pathname) && !/^\/broad\/pc\/external-device\/settings\/?$/i.test(pathname))) {
      return { error: 'network' };
    }
    const options = Object.assign({ redirect: 'manual', cache: 'no-store' }, init || {});
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      options.signal = AbortSignal.timeout(15000);
    }
    let res;
    try {
      res = await fetchImpl(url, options);
    } catch (err) {
      return { error: 'network' };
    }
    const status = res && typeof res.status === 'number' ? res.status : 0;
    if (res && res.type === 'opaqueredirect') return { error: 'redirect', status: status };
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      // L9b: ログイン画面への転送はログイン切れ（Location に login を含む）
      const place = locationOf(res);
      return { error: /login/i.test(place) ? 'unauthorized' : 'redirect', status: status };
    }
    if (status === 401 || status === 403) return { error: 'unauthorized', status: status };
    let text = '';
    try {
      if (res && typeof res.text === 'function') text = await res.text();
    } catch (err) {
      return { error: 'network', status: status };
    }
    if (typeof text !== 'string' || text.length > 1048576) return { error: 'network', status: status };
    return { status: status, text: text };
  }

  function accepted(status, text) {
    if (status < 200 || status >= 300) return false;
    try {
      const parsed = JSON.parse(text);
      if (parsed && (
        (typeof parsed.result === 'number' && parsed.result <= 0)
        || parsed.result === false
        || (typeof parsed.result_code === 'number' && parsed.result_code <= 0)
        || parsed.success === false
      )) {
        return false;
      }
    } catch (err) { /* JSON でなければ 2xx を成功とみなす */ }
    return true;
  }

  async function fetchSettingsTemplate(header) {
    const res = await call(SETTINGS_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://dashboard.sooplive.com',
        Referer: 'https://dashboard.sooplive.com/',
        'User-Agent': UA,
        Cookie: header
      }
    });
    if (res.error) {
      return {
        error: res.error === 'redirect' || res.error === 'unauthorized' ? res.error : 'network',
        status: res.status || 0
      };
    }
    if (res.status < 200 || res.status >= 300) {
      return { error: 'http', status: res.status };
    }
    const template = templateFromSettings(res.text);
    if (!template) return { error: 'bad-response', status: res.status };
    return { status: res.status, template: template };
  }

  // 足りない物を種類だけで答える（値は返さない）。isConfigured はこれの ready と同じ答え
  async function loginNeeds() {
    if (!cookieHeader(await readSecret(COOKIE))) return { ready: false, need: 'cookies', how: 'extension' };
    if (captureDisabled(await readSecret(CAPTURE))) return { ready: false, need: 'config', how: 'extension' };
    return { ready: true, need: null, how: 'extension' };
  }

  async function isConfigured() {
    return (await loginNeeds()).ready;
  }

  async function updateMetadata(input, meta) {
    const stop = held(meta);
    if (stop) return stop;
    if (!input || !input.title) return fail('needs-title');
    const res = await recovery.run(input);
    if (res && res.ok) resetLoginOpen();
    else if (res && res.ok === false) maybeOpenDashboard(res.error);
    return res;
  }

  async function performMetadata(input, meta) {
    const stop = held(meta);
    if (stop) return stop;
    const title = input && input.title != null ? String(input.title) : '';
    if (!title) return fail('needs-title');
    const header = cookieHeader(await readSecret(COOKIE));
    const rawCapture = await readSecret(CAPTURE);
    if (!header || captureDisabled(rawCapture)) {
      note(false);
      say('warn', 'failed not-configured');
      return fail('not-configured');
    }
    let template = parseCapture(rawCapture);
    if (!template) {
      const fetched = await fetchSettingsTemplate(header);
      if (fetched.error) {
        note(false);
        say('warn', 'failed ' + fetched.error);
        return fail(fetched.error);
      }
      template = fetched.template;
    }
    const body = Object.assign({}, template.body);
    body.title = title;
    const category = input && input.category != null ? String(input.category).trim() : '';
    if (/^\d+$/.test(category)) body.category_no = category;
    const postData = buildFormBody(body);
    const res = await call(template.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://dashboard.sooplive.com',
        Referer: 'https://dashboard.sooplive.com/',
        'User-Agent': UA,
        Cookie: header
      },
      body: postData
    });
    if (res.error) {
      note(false);
      say('warn', 'failed ' + res.error);
      return fail(res.error === 'redirect' || res.error === 'unauthorized' ? res.error : 'network');
    }
    if (!accepted(res.status, res.text)) {
      note(false);
      say('warn', 'failed bad-response');
      return fail(res.status >= 200 && res.status < 300 ? 'bad-response' : 'http');
    }
    seenTitle = title;
    seenCategory = /^\d+$/.test(category) ? category : '';
    resetLoginOpen();
    note(true);
    say('info', 'updated');
    return { ok: true };
  }

  function getStatus() {
    const out = {};
    if (seenTitle) out.title = seenTitle;
    if (seenCategory) out.category = seenCategory;
    return out;
  }

  async function panelStatus(params, passed) {
    const box = passed || ctx;
    const previous = ctx;
    ctx = box || null;
    try {
      if (params && params.refresh === true) statusNeeds = null;
      if (!statusNeeds || Date.now() - statusNeedsAt >= 60000) { statusNeeds = await loginNeeds(); statusNeedsAt = Date.now(); }
      const needs = statusNeeds;
      const configured = needs.ready;
      return {
        ok: true,
        configured: configured,
        need: needs.need,
        recovery: recovery.status(),
        lastResult: lastResult,
        lastAt: lastAt,
        mode: modeOf()
      };
    } catch (err) {
      return { ok: false, error: 'unavailable' };
    } finally {
      ctx = previous;
    }
  }

  // 金庫の Cookie だけで settings API の疎通を確認する（題名・秘密・本文は返さない）
  async function checkAuth(params, passed) {
    const box = passed || ctx;
    const previous = ctx;
    ctx = box || null;
    try {
      const header = cookieHeader(await readSecret(COOKIE));
      const rawCapture = await readSecret(CAPTURE);
      const hasCapture = !!parseCapture(rawCapture);
      if (!header) {
        return { ok: true, configured: false, auth: 'missing', status: 0, hasCapture: hasCapture, hasSettingsTemplate: false };
      }
      if (captureDisabled(rawCapture)) {
        return { ok: true, configured: false, auth: 'disabled', status: 0, hasCapture: false, hasSettingsTemplate: false };
      }
      const fetched = await fetchSettingsTemplate(header);
      if (fetched.error) {
        return {
          ok: true,
          configured: true,
          auth: fetched.error,
          status: fetched.status || 0,
          hasCapture: hasCapture,
          hasSettingsTemplate: false
        };
      }
      return {
        ok: true,
        configured: true,
        auth: 'ok',
        status: fetched.status || 200,
        hasCapture: hasCapture,
        hasSettingsTemplate: true
      };
    } catch (err) {
      return { ok: false, error: 'unavailable' };
    } finally {
      ctx = previous;
    }
  }

  function load(passed) {
    recovery.stop();
    statusNeeds = null;
    resetLoginOpen();
    ctx = passed || null;
  }

  function start() { recovery.start(); }

  function stop() { recovery.stop(); resetLoginOpen(); }

  function destroy() {
    recovery.stop();
    resetLoginOpen();
    ctx = null;
    seenTitle = '';
    seenCategory = '';
    lastResult = 'none';
    lastAt = '';
  }

  function health() {
    return { ok: true, detail: 'site-soop' };
  }

  return {
    load: load,
    start: start,
    stop: stop,
    destroy: destroy,
    health: health,
    onEvent(name, payload, meta) {
      if (name === 'auth.updated' && payload && payload.site === 'soop') {
        statusNeeds = null;
        resetLoginOpen();
        recovery.authUpdated();
        return;
      }
      if (name === 'plugin.dataChanged' && meta && meta.source === 'bulk-title'
        && payload && payload.topic === 'site.notConfigured' && payload.site === 'soop') {
        maybeOpenDashboard('not-configured');
      }
    },
    isConfigured: isConfigured,
    loginNeeds: loginNeeds,
    updateMetadata: updateMetadata,
    getStatus: getStatus,
    actions: {
      getStatus: panelStatus,
      checkAuth: checkAuth,
      reconnect() {
        if (modeOf() !== 'live') return fail('legacy');
        statusNeeds = null; recovery.start(); recovery.authUpdated(true);
        return { ok: true, state: 'reconnecting' };
      },
      openDashboard() {
        if (!ctx || !ctx.external) return fail('unavailable');
        return Promise.resolve(ctx.external.open('https://dashboard.sooplive.com/')).then(() => ({ok:true}), () => fail('open-failed'));
      }
    }
  };
}

const singleton = createSiteSoop();
singleton.createSiteSoop = createSiteSoop;
module.exports = singleton;
