'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const sharp = require('sharp');
const { createThumbnail: createImageThumbnail } = require('./lib/image');
const { validateInput, MAX_PIXELS } = require('./lib/validation');
const { createJobStore, MAX_IMPORT_BYTES, MAX_CHUNK_BASE64, MAX_IMPORTS, IMPORT_TTL_MS } = require('./lib/jobs');
const { createContextMenuBridge } = require('./lib/context-menu');
const { VERSION: SETTINGS_VERSION, SITES, defaults: settingsDefaults, normalizeSettings, targetIdLooksValid, createSettingsStore } = require('./lib/settings');

const SECRET = 'youtube.oauth';
const NICONICO_SECRET = 'cookies.niconico-main';
const FC2_COOKIE_SECRET = 'cookies.fc2-main';
const FC2_CONFIG_SECRET = 'fc2.config';
const FC2_PAGE_SECRET = 'capture.fc2-main.page';
const FC2_HTTP_SECRET = 'capture.fc2-main.fc2-http';
const TWITCASTING_COOKIE_SECRET = 'cookies.twitcasting-main';
const TWITCASTING_CONFIG_SECRET = 'twitcasting.config';
const TWITCASTING_PAGE_SECRET = 'capture.twitcasting-main.page';
const VK_COOKIE_SECRET = 'cookies.vk-main';
const VK_CONFIG_SECRET = 'vk.config';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const BROADCASTS_URL = 'https://youtube.googleapis.com/youtube/v3/liveBroadcasts';
const THUMBNAIL_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const NICONICO_THUMBNAIL_URL = 'https://live2.nicovideo.jp/unama/api/v2/programs/thumbnails';
const NICONICO_PROGRAMS_URL = 'https://live2.nicovideo.jp/unama/api/v2/programs';
const FC2_THUMBNAIL_URL = 'https://live.fc2.com/thumbuploader.php';
const TWITCASTING_VERIFY_URL = 'https://apiv2.twitcasting.tv/verify_credentials';
const TWITCASTING_FRONTEND_URL = 'https://frontendapi.twitcasting.tv';
const VK_API_ORIGIN = 'https://api.live.vkvideo.ru';
const FC2_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const MAX_BYTES = 32 * 1024 * 1024;
const IMAGE_TYPES = Object.freeze({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' });
const IMAGE_PROFILES = Object.freeze({
  youtube: Object.freeze({ width: 1280, height: 720, position: 'centre' }),
  niconico: Object.freeze({ width: 1280, height: 720, position: 'centre' }),
  fc2: Object.freeze({ width: 640, height: 360, position: 'centre', format: 'png' }),
  twitcasting: Object.freeze({ width: 640, height: 360, position: 'centre', quality: 75 }),
  vk: Object.freeze({ width: 1280, height: 720, position: 'centre' }),
  whowatch: Object.freeze({ width: 1280, height: 720, position: 'centre' })
});
const MAX_IMAGE_DATA = 8 * 1024 * 1024;

function clean(value, max) {
  if (typeof value !== 'string') return '';
  const out = value.trim();
  return out && out.length <= (max || 4096) && !/[\u0000-\u001f\u007f]/.test(out) ? out : '';
}
function parseOauth(value) {
  if (typeof value !== 'string' || value.length > 20000) return null;
  let parsed; try { parsed = JSON.parse(value); } catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = { client_id: clean(parsed.client_id), client_secret: clean(parsed.client_secret), refresh_token: clean(parsed.refresh_token), access_token: clean(parsed.access_token), expiry_date: Number.isFinite(Number(parsed.expiry_date)) ? Number(parsed.expiry_date) : 0 };
  return out.client_id && out.client_secret && out.refresh_token ? out : null;
}
function allowedUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    return (u.origin === 'https://oauth2.googleapis.com' && u.pathname === '/token')
      || (u.origin === 'https://youtube.googleapis.com' && u.pathname === '/youtube/v3/liveBroadcasts')
      || (u.origin === 'https://www.googleapis.com' && u.pathname === '/upload/youtube/v3/thumbnails/set')
      || (u.origin === 'https://live2.nicovideo.jp' && (u.pathname === '/unama/api/v2/programs/latest' || u.pathname === '/unama/api/v2/programs/thumbnails' || /^\/unama\/api\/v2\/programs\/lv[0-9]{1,16}$/.test(u.pathname)))
      || (u.origin === 'https://live.fc2.com' && (u.pathname === '/thumbuploader.php' || /^\/[0-9]{1,16}\/$/.test(u.pathname)))
      || (u.origin === 'https://apiv2.twitcasting.tv' && u.pathname === '/verify_credentials')
      || (u.origin === 'https://frontendapi.twitcasting.tv' && /^\/movies\/[0-9]{1,20}\/thumbnail$/.test(u.pathname))
      || (u.origin === 'https://api.live.vkvideo.ru' && (
        u.pathname === '/v1/user/current'
        || u.pathname === '/v8/actor'
        || u.pathname === '/v1/media_data/image/'
        || /^\/v8\/channel\/[A-Za-z0-9_.-]{1,64}\/streams$/.test(u.pathname)
        || /^\/v8\/channel\/[A-Za-z0-9_.-]{1,64}\/manage\/stream\/slot\/[0-9]{1,16}$/.test(u.pathname)
        || /^\/v1\/channel\/[A-Za-z0-9_.-]{1,64}\/manage\/stream$/.test(u.pathname)
        || /^\/v1\/channel\/[A-Za-z0-9_.-]{1,64}\/manage\/stream\/slot\/[0-9]{1,16}$/.test(u.pathname)
      ));
  } catch (_) { return false; }
}
function responseJson(res) { return res && typeof res.text === 'function' ? res.text().then((text) => { try { return text ? JSON.parse(text) : {}; } catch (_) { return {}; } }) : Promise.resolve({}); }
function httpError(status) { if (status === 401) return 'unauthorized'; if (status === 403) return 'forbidden'; if (status === 413) return 'file-too-large'; if (Number.isInteger(status) && status >= 400 && status <= 599) return 'http-' + status; return 'network'; }
function imageProfile(site) { return IMAGE_PROFILES[site] || IMAGE_PROFILES.youtube; }
function normalizeSites(value) {
  const values = Array.isArray(value) ? value : [value];
  return Array.from(new Set(values.filter((site) => SITES.includes(site))));
}
function backendClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createThumbnailBackend(options) {
  const opts = options || {};
  const optionFetch = typeof opts.fetch === 'function' ? opts.fetch : null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 15000;
  const contextMenu = createContextMenuBridge({
    spawn: opts.contextMenuSpawn,
    powershell: opts.contextMenuPowerShell,
    scriptPath: opts.contextMenuScriptPath,
    timeoutMs: opts.contextMenuTimeoutMs,
    now
  });
  const backendMaxFile = 2048;
  const maxPreviewBytes = 512 * 1024;
  const importDirName = 'thumbnail-imports';
  let ctx = null;
  let memory = null;
  let settings = settingsDefaults();
  let settingsStore = null;
  let jobs = null;
  let pendingFile = '';
  let last = { ok: null, error: '', at: '', stage: '' };
  let sendChain = Promise.resolve();
  let jobChain = Promise.resolve();
  let started = false;
  let watcher = null;
  let watcherState = { enabled: false, running: false, state: 'stopped', error: '', at: '' };
  let previewFiles = new Set();
  const imports = new Map();
  const queuedJobs = new Map();
  let lifecycleGeneration = 0;
  let acceptingWork = true;
  let credentialView = null;
  let credentialViewAt = 0;

  function backendDataDir() {
    try {
      return ctx && typeof ctx.dataDir === 'string' && ctx.dataDir ? ctx.dataDir : '';
    } catch (_) {
      return '';
    }
  }

  function backendMode() {
    try {
      return ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'legacy';
    } catch (_) {
      return 'legacy';
    }
  }

  function backendIso() {
    try { return new Date(now()).toISOString(); } catch (_) { return ''; }
  }

  function backendReceiverPath() {
    if (typeof opts.receiverPath === 'string' && opts.receiverPath) return opts.receiverPath;
    const releasesRoot = path.resolve(__dirname, 'receiver', 'releases');
    const pointer = path.join(__dirname, 'windows', 'out', 'active-receiver.txt');
    try {
      const value = fs.readFileSync(pointer, 'utf8').trim();
      if (value) {
        const resolved = path.resolve(__dirname, value);
        const candidate = path.extname(resolved).toLowerCase() === '.exe'
          ? resolved
          : path.join(resolved, 'MarustThumbnailReceiver.exe');
        if (candidate.indexOf(releasesRoot + path.sep) === 0 && fs.existsSync(candidate)) return candidate;
      }
    } catch (_) {}
    return path.join(__dirname, 'receiver', 'publish', 'MarustThumbnailReceiver.exe');
  }

  function backendWatcherView() {
    return Object.assign({}, watcherState);
  }

  function backendStopWatcher() {
    const current = watcher;
    watcher = null;
    if (current) {
      try { current.kill(); } catch (_) {}
    }
    watcherState = Object.assign({}, watcherState, {
      enabled: settings.clipboardEnabled === true,
      running: false,
      state: 'stopped',
      at: backendIso()
    });
  }

  function backendStartWatcher() {
    watcherState = Object.assign({}, watcherState, { enabled: settings.clipboardEnabled === true });
    if (!started || !settings.clipboardEnabled) {
      if (!settings.clipboardEnabled) backendStopWatcher();
      return backendWatcherView();
    }
    if (watcher) return backendWatcherView();
    const executable = backendReceiverPath();
    if (!fs.existsSync(executable)) {
      watcherState = Object.assign({}, watcherState, {
        running: false,
        state: 'failed',
        error: 'receiver-not-found',
        at: backendIso()
      });
      return backendWatcherView();
    }
    try {
      const rootFile = path.join(path.dirname(executable), 'receiver-root.txt');
      try { fs.writeFileSync(rootFile, path.resolve(path.join(__dirname, '..', '..')) + '\n', 'utf8'); } catch (_) {}
      const spawn = typeof opts.spawn === 'function' ? opts.spawn : childProcess.spawn;
      watcher = spawn(executable, ['--clipboard'], {
        cwd: path.dirname(executable),
        windowsHide: true,
        stdio: 'ignore'
      });
      watcherState = Object.assign({}, watcherState, {
        running: true,
        state: 'running',
        error: '',
        at: backendIso()
      });
      if (watcher && typeof watcher.once === 'function') {
        watcher.once('error', () => {
          watcher = null;
          watcherState = Object.assign({}, watcherState, {
            running: false,
            state: 'failed',
            error: 'watcher-failed',
            at: backendIso()
          });
        });
        watcher.once('exit', (code) => {
          watcher = null;
          watcherState = Object.assign({}, watcherState, {
            running: false,
            state: code === 0 ? 'stopped' : 'failed',
            error: code === 0 ? '' : 'watcher-exited',
            at: backendIso()
          });
        });
      }
    } catch (_) {
      watcher = null;
      watcherState = Object.assign({}, watcherState, {
        running: false,
        state: 'failed',
        error: 'watcher-start-failed',
        at: backendIso()
      });
    }
    return backendWatcherView();
  }

  function backendSettingsSnapshot(overrides) {
    const input = overrides && typeof overrides === 'object' ? overrides : {};
    const selected = normalizeSites(input.sites == null ? settings.sites : input.sites);
    return normalizeSettings({
      version: SETTINGS_VERSION,
      sites: selected.length ? selected : settings.sites,
      immediate: input.immediate == null ? settings.immediate === true : input.immediate === true,
      clipboardEnabled: settings.clipboardEnabled === true,
      contextMenuEnabled: settings.contextMenuEnabled === true,
      targets: input.targets || settings.targets
    });
  }

  function backendDedupeKey(snapshot) {
    return JSON.stringify({
      sites: snapshot.sites,
      immediate: snapshot.immediate === true,
      targets: snapshot.targets
    });
  }

  function backendSettingsTarget(site, snapshot) {
    const target = snapshot && snapshot.targets && snapshot.targets[site];
    if (!target || target.video === 'live') return { ok: true, video: 'live' };
    const id = clean(target.videoId, 120);
    if (target.video !== 'explicit' || !targetIdLooksValid(site, id)) {
      return { ok: false, site, error: 'invalid-target' };
    }
    return { ok: true, video: id };
  }

  function backendInputTarget(site, input) {
    const source = input && input.targets;
    let raw = null;
    if (Array.isArray(source)) raw = source.find((row) => row && row.site === site) || null;
    else if (source && typeof source === 'object') raw = source[site];
    if (source != null && raw == null) return { ok: false, site, error: 'target-required' };
    if (raw == null) {
      const video = input && input.video;
      if (video == null || video === '' || video === 'live') return { ok: true, video: 'live' };
      raw = video === 'explicit' ? { video: 'explicit', videoId: input && input.videoId } : video;
    }
    if (typeof raw === 'string') {
      if (raw === 'live') return { ok: true, video: 'live' };
      return targetIdLooksValid(site, raw)
        ? { ok: true, video: raw }
        : { ok: false, site, error: 'invalid-target' };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, site, error: 'invalid-target' };
    }
    if (raw.video === 'live') return { ok: true, video: 'live' };
    const id = clean(raw.videoId == null ? raw.id : raw.videoId, 120);
    if ((raw.video !== 'explicit' && raw.video !== undefined && raw.video !== id)
      || !targetIdLooksValid(site, id)) {
      return { ok: false, site, error: 'invalid-target' };
    }
    return { ok: true, video: id };
  }

  function backendResolveTargets(input, sites, snapshot) {
    return sites.map((site) => Object.assign(
      { site },
      snapshot ? backendSettingsTarget(site, snapshot) : backendInputTarget(site, input)
    ));
  }

  async function backendSecret() {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') return null;
    let got;
    try { got = await ctx.secrets.get(SECRET); } catch (_) { return null; }
    const parsed = got && got.ok === true ? parseOauth(got.value) : null;
    if (parsed) {
      memory = Object.assign({}, memory || {});
      ['client_id', 'client_secret', 'refresh_token'].forEach((key) => {
        if (parsed[key]) memory[key] = parsed[key];
      });
      if (parsed.access_token) memory.access_token = parsed.access_token;
      if (parsed.expiry_date) memory.expiry_date = parsed.expiry_date;
    }
    return memory || parsed;
  }

  async function backendNiconicoSession() {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') return '';
    let got;
    try { got = await ctx.secrets.get(NICONICO_SECRET); } catch (_) { return ''; }
    if (!got || got.ok !== true) return '';
    let parsed;
    try { parsed = typeof got.value === 'string' ? JSON.parse(got.value) : got.value; } catch (_) { return ''; }
    const cookies = parsed && parsed.cookies && typeof parsed.cookies === 'object' ? parsed.cookies : parsed;
    return cookies && typeof cookies.user_session === 'string' ? cookies.user_session.trim() : '';
  }

  function backendNiconicoHeaders(session, extra) {
    return Object.assign({
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-niconico-session': session,
      Cookie: 'user_session=' + session
    }, extra || {});
  }

  function backendRequireActive(generation) {
    if (!acceptingWork || generation !== lifecycleGeneration || backendMode() !== 'live') throw new Error('stopped');
  }

  function backendIsActive(generation) {
    return acceptingWork && generation === lifecycleGeneration && backendMode() === 'live';
  }

  function backendGenerationActive(generation) {
    return acceptingWork && generation === lifecycleGeneration;
  }

  async function backendRaw(url, init, generation) {
    if (!allowedUrl(url)) throw new Error('network');
    const requestGeneration = Number.isInteger(generation) ? generation : lifecycleGeneration;
    backendRequireActive(requestGeneration);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      const fetchImpl = optionFetch
        || (ctx && typeof ctx.fetch === 'function' ? ctx.fetch : null)
        || globalThis.fetch;
      res = await fetchImpl(url, Object.assign({
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal
      }, init));
    } catch (_) {
      if (controller.signal.aborted) throw new Error('timeout');
      throw new Error('network');
    } finally {
      clearTimeout(timer);
    }
    backendRequireActive(requestGeneration);
    if (!res || typeof res.status !== 'number') throw new Error('network');
    if (res.status >= 300 && res.status < 400) throw new Error('network');
    return res;
  }

  async function backendToken(generation) {
    const box = await backendSecret();
    if (!box) throw new Error('no-credentials');
    const expiry = box.expiry_date > 0 && box.expiry_date < 1e12
      ? box.expiry_date * 1000
      : box.expiry_date;
    if (box.access_token && (!expiry || expiry > now() + 60000)) return box.access_token;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: box.refresh_token,
      client_id: box.client_id,
      client_secret: box.client_secret
    });
    const res = await backendRaw(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: body.toString()
    }, generation);
    if (res.status !== 200) {
      throw new Error(res.status === 400 || res.status === 401 ? 'refresh-failed' : httpError(res.status));
    }
    const json = await responseJson(res);
    if (!json.access_token) throw new Error('refresh-failed');
    memory.access_token = String(json.access_token);
    memory.expiry_date = now() + (Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600) * 1000;
    if (json.refresh_token) memory.refresh_token = String(json.refresh_token);
    if (ctx.secrets && typeof ctx.secrets.set === 'function') {
      try { await ctx.secrets.set(SECRET, JSON.stringify(memory)); } catch (_) {}
    }
    return memory.access_token;
  }

  async function backendGetVideoId(video, generation) {
    const requested = clean(video, 120);
    if (requested && requested !== 'live') return requested;
    const access = await backendToken(generation);
    const res = await backendRaw(BROADCASTS_URL + '?part=snippet&broadcastStatus=active&maxResults=5', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + access, Accept: 'application/json' }
    }, generation);
    if (res.status !== 200) throw new Error(httpError(res.status));
    const json = await responseJson(res);
    const items = json && Array.isArray(json.items) ? json.items : [];
    if (items.length > 1) throw new Error('ambiguous-broadcast');
    const item = items[0];
    if (!item || typeof item.id !== 'string' || !item.id) throw new Error('no-live-broadcast');
    return item.id;
  }

  async function backendNiconicoProgramId(video, session, generation) {
    const requested = clean(video, 120);
    if (requested && requested !== 'live') {
      return /^lv[0-9]{1,16}$/.test(requested) ? requested : '';
    }
    const res = await backendRaw(NICONICO_PROGRAMS_URL + '/latest', {
      method: 'GET',
      headers: backendNiconicoHeaders(session)
    }, generation);
    if (res.status !== 200) throw new Error(httpError(res.status));
    const json = await responseJson(res);
    const id = json && json.data && json.data.id;
    return typeof id === 'string' && /^lv[0-9]{1,16}$/.test(id) ? id : '';
  }

  async function backendSetNiconico(input, normalizedFile, generation) {
    const session = await backendNiconicoSession();
    if (!session) throw new Error('no-credentials');
    const programId = await backendNiconicoProgramId(input.video, session, generation);
    if (!programId) throw new Error('no-live-program');
    const data = fs.readFileSync(normalizedFile).toString('base64');
    const uploaded = await backendRaw(NICONICO_THUMBNAIL_URL, {
      method: 'POST',
      headers: backendNiconicoHeaders(session),
      body: JSON.stringify({ data })
    }, generation);
    if (uploaded.status < 200 || uploaded.status >= 300) throw new Error(httpError(uploaded.status));
    const thumbnail = await responseJson(uploaded);
    const resourceUrl = thumbnail && thumbnail.data && thumbnail.data['640x360'];
    if (typeof resourceUrl !== 'string' || !resourceUrl) throw new Error('invalid-thumbnail-response');
    const updated = await backendRaw(NICONICO_PROGRAMS_URL + '/' + encodeURIComponent(programId), {
      method: 'PATCH',
      headers: backendNiconicoHeaders(session, { Origin: 'https://live.nicovideo.jp' }),
      body: JSON.stringify({ useHugeThumbnail: true })
    }, generation);
    if (updated.status < 200 || updated.status >= 300) throw new Error(httpError(updated.status));
    return { site: 'niconico', videoId: programId };
  }

  function cleanFc2Channel(value) {
    const text = typeof value === 'number' && Number.isInteger(value) ? String(value) : clean(value, 32);
    return /^[0-9]{1,16}$/.test(text) ? text : '';
  }

  async function backendFc2Read(name) {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') return '';
    let got;
    try { got = await ctx.secrets.get(name); } catch (_) { return ''; }
    if (!got || got.ok !== true || typeof got.value !== 'string' || got.value.length > 65536) return '';
    return got.value;
  }

  function parseFc2CookieBag(text) {
    if (!text) return { cookieHeader: '', channel: '' };
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) { return { cookieHeader: '', channel: '' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { cookieHeader: '', channel: '' };
    const wrapped = parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies);
    const source = wrapped ? parsed.cookies : parsed;
    const parts = [];
    for (const key of Object.keys(source)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!/^[!#$%&'*+\-.0-9A-Z^_`a-z|~]{1,128}$/.test(key)) continue;
      const val = source[key];
      if (typeof val !== 'string' || !val || /[\r\n\u0000;]/.test(val)) continue;
      parts.push(key + '=' + val);
    }
    return {
      cookieHeader: parts.join('; '),
      channel: wrapped ? cleanFc2Channel(parsed.channel_id) : ''
    };
  }

  function parseFc2ChannelFromHttp(text) {
    if (!text) return '';
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) { return ''; }
    if (!parsed || typeof parsed !== 'object') return '';
    if (typeof parsed.body === 'string') {
      const m = parsed.body.match(/(?:^|[&?])(?:streamid|channel_id)=(\d{1,16})(?:&|$)/);
      return m ? m[1] : '';
    }
    if (!Array.isArray(parsed.body)) return '';
    let stream = '';
    let channel = '';
    for (const row of parsed.body) {
      if (!row || typeof row !== 'object') continue;
      const val = cleanFc2Channel(row.value);
      if (!val) continue;
      if (row.key === 'streamid') stream = val;
      if (row.key === 'channel_id') channel = val;
    }
    return stream || channel;
  }

  async function backendFc2Auth(video) {
    const bag = parseFc2CookieBag(await backendFc2Read(FC2_COOKIE_SECRET));
    const requested = clean(video, 120);
    let channel = requested && requested !== 'live' ? cleanFc2Channel(requested) : '';
    if (!channel) {
      try {
        const cfg = JSON.parse((await backendFc2Read(FC2_CONFIG_SECRET)) || '{}');
        channel = cleanFc2Channel(cfg && cfg.channel_id);
      } catch (_) {}
    }
    if (!channel) channel = parseFc2ChannelFromHttp(await backendFc2Read(FC2_HTTP_SECRET));
    if (!channel) {
      try {
        const page = JSON.parse((await backendFc2Read(FC2_PAGE_SECRET)) || '{}');
        const m = typeof page.page_url === 'string' ? page.page_url.match(/^https:\/\/live\.fc2\.com\/(\d{1,16})(?:\/|$|\?)/) : null;
        if (m) channel = m[1];
      } catch (_) {}
    }
    if (!channel) channel = bag.channel;
    return { cookieHeader: bag.cookieHeader, channel };
  }

  async function backendFc2Configured() {
    const auth = await backendFc2Auth('live');
    return !!(auth.cookieHeader && auth.channel);
  }

  async function backendSetFc2(input, normalizedFile, generation) {
    const auth = await backendFc2Auth(input && input.video);
    if (!auth.cookieHeader) throw new Error('no-credentials');
    if (!auth.channel) throw new Error('no-live-program');
    const channelUrl = 'https://live.fc2.com/' + auth.channel + '/';
    const pageRes = await backendRaw(channelUrl, {
      method: 'GET',
      headers: { Cookie: auth.cookieHeader, 'User-Agent': FC2_UA }
    }, generation);
    if (pageRes.status < 200 || pageRes.status >= 300) throw new Error(httpError(pageRes.status));
    const html = typeof pageRes.text === 'function' ? await pageRes.text() : '';
    const tokenMatch = html.match(/loginToken:\s*['"]([a-f0-9]{32,64})['"]/i) || html.match(/token:\s*['"]([a-f0-9]{32,64})['"]/i);
    const token = tokenMatch ? tokenMatch[1] : '';
    if (!token) throw new Error('token-missing');
    const data = fs.readFileSync(normalizedFile);
    const form = new FormData();
    form.append('image', new Blob([data], { type: 'image/png' }), auth.channel + '.png');
    form.append('streamid', auth.channel);
    form.append('token', token);
    const uploaded = await backendRaw(FC2_THUMBNAIL_URL, {
      method: 'POST',
      headers: {
        Cookie: auth.cookieHeader,
        'X-Requested-With': 'XMLHttpRequest',
        Origin: 'https://live.fc2.com',
        Referer: channelUrl,
        'User-Agent': FC2_UA
      },
      body: form
    }, generation);
    if (uploaded.status < 200 || uploaded.status >= 300) throw new Error(httpError(uploaded.status));
    const resText = typeof uploaded.text === 'function' ? await uploaded.text() : '';
    if (resText) {
      try {
        const json = JSON.parse(resText);
        if (json && (json.status === 0 || json.result === false || json.ok === false)) {
          const msg = Array.isArray(json.msg) ? json.msg.join(' ') : String(json.msg || json.error || '');
          throw new Error(/ログイン|login/i.test(msg) ? 'unauthorized' : 'invalid-thumbnail-response');
        }
      } catch (err) {
        if (err && (err.message === 'unauthorized' || err.message === 'invalid-thumbnail-response')) throw err;
      }
    }
    return { site: 'fc2', videoId: auth.channel };
  }

  function cleanTwitcastingId(value) {
    const text = typeof value === 'number' && Number.isInteger(value) ? String(value) : clean(value, 64);
    return /^[0-9]{1,20}$/.test(text) ? text : '';
  }

  function parseTwitcastingCookies(text) {
    if (!text) return { cookieHeader: '', csrf: '' };
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) { return { cookieHeader: '', csrf: '' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { cookieHeader: '', csrf: '' };
    const wrapped = parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies);
    const source = wrapped ? parsed.cookies : parsed;
    const parts = [];
    for (const key of Object.keys(source)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!/^[!#$%&'*+\-.0-9A-Z^_`a-z|~]{1,128}$/.test(key)) continue;
      const val = source[key];
      if (typeof val !== 'string' || !val || /[\r\n\u0000;]/.test(val)) continue;
      parts.push(key + '=' + val);
    }
    const csrf = (wrapped ? clean(parsed.csrf_token, 4096) : '') || clean(source.tc_token, 4096);
    return { cookieHeader: parts.join('; '), csrf };
  }

  async function backendTwitcastingAuth() {
    const bag = parseTwitcastingCookies(await backendFc2Read(TWITCASTING_COOKIE_SECRET));
    let token = '';
    try {
      const cfg = JSON.parse((await backendFc2Read(TWITCASTING_CONFIG_SECRET)) || '{}');
      token = clean(cfg && cfg.access_token, 4096);
    } catch (_) {}
    let pageCsrf = '';
    try {
      const page = JSON.parse((await backendFc2Read(TWITCASTING_PAGE_SECRET)) || '{}');
      pageCsrf = clean(page && page.csrf_token, 4096);
    } catch (_) {}
    return { cookieHeader: bag.cookieHeader, token, csrf: pageCsrf || bag.csrf };
  }

  async function backendTwitcastingConfigured() {
    const auth = await backendTwitcastingAuth();
    return !!(auth.cookieHeader && auth.token);
  }

  async function backendTwitcastingMovieId(video, auth, generation) {
    const requested = clean(video, 120);
    if (requested && requested !== 'live') return cleanTwitcastingId(requested);
    if (!auth.token) throw new Error('no-credentials');
    const res = await backendRaw(TWITCASTING_VERIFY_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Api-Version': '2.0',
        Authorization: 'Bearer ' + auth.token
      }
    }, generation);
    if (res.status < 200 || res.status >= 300) throw new Error(httpError(res.status));
    const json = await responseJson(res);
    const user = json && json.user && typeof json.user === 'object' ? json.user : null;
    if (!user || user.is_live === false) return '';
    return cleanTwitcastingId(user.last_movie_id);
  }

  async function backendSetTwitcasting(input, normalizedFile, generation) {
    const auth = await backendTwitcastingAuth();
    if (!auth.cookieHeader) throw new Error('no-credentials');
    const movieId = await backendTwitcastingMovieId(input && input.video, auth, generation);
    if (!movieId) throw new Error('no-live-program');
    const data = fs.readFileSync(normalizedFile);
    const form = new FormData();
    form.append('file', new Blob([data], { type: 'image/jpeg' }), path.basename(normalizedFile));
    if (auth.csrf) form.append('cs_session_id', auth.csrf);
    const headers = {
      Cookie: auth.cookieHeader,
      Origin: 'https://twitcasting.tv',
      Referer: 'https://twitcasting.tv/',
      'User-Agent': FC2_UA
    };
    if (auth.csrf) headers['X-CSRF-TOKEN'] = auth.csrf;
    const uploaded = await backendRaw(TWITCASTING_FRONTEND_URL + '/movies/' + encodeURIComponent(movieId) + '/thumbnail', {
      method: 'POST',
      headers,
      body: form
    }, generation);
    if (uploaded.status < 200 || uploaded.status >= 300) throw new Error(httpError(uploaded.status));
    return { site: 'twitcasting', videoId: movieId };
  }

  function cleanVkSlotId(value) {
    const text = typeof value === 'number' && Number.isInteger(value) ? String(value) : clean(value, 32);
    return /^[0-9]{1,16}$/.test(text) ? text : '';
  }

  function parseVkAuthCookie(text) {
    if (!text) return '';
    const trimmed = String(text).trim();
    let authVal = '';
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const bag = parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies)
            ? parsed.cookies
            : parsed;
          if (typeof bag.auth === 'string' && bag.auth) authVal = bag.auth;
        }
      } catch (_) {}
    } else if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) {
          const hit = arr.find((c) => c && c.name === 'auth' && typeof c.value === 'string');
          if (hit) authVal = hit.value;
        }
      } catch (_) {}
    }
    if (!authVal) return '';
    const candidates = [authVal];
    try {
      const decoded = decodeURIComponent(authVal);
      if (decoded !== authVal) candidates.push(decoded);
    } catch (_) {}
    for (const cand of candidates) {
      try {
        const obj = JSON.parse(cand);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const tok = clean(obj.accessToken || obj.access_token || '', 4096);
          if (tok) return tok;
        }
      } catch (_) {}
    }
    return '';
  }

  async function backendVkAuth() {
    let accessToken = parseVkAuthCookie(await backendFc2Read(VK_COOKIE_SECRET));
    let channelUrl = '';
    try {
      const cfg = JSON.parse((await backendFc2Read(VK_CONFIG_SECRET)) || '{}');
      if (!accessToken) accessToken = clean(cfg && (cfg.access_token || cfg.accessToken), 4096);
      const ch = clean(cfg && (cfg.channel_url || cfg.channelUrl || cfg.blog_url || cfg.blogUrl), 64);
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(ch)) channelUrl = ch;
    } catch (_) {}
    return { accessToken, channelUrl };
  }

  async function backendVkConfigured() {
    const auth = await backendVkAuth();
    return !!auth.accessToken;
  }

  async function backendVkChannelUrl(auth, generation) {
    if (auth.channelUrl) return auth.channelUrl;
    let res = await backendRaw(VK_API_ORIGIN + '/v1/user/current', {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + auth.accessToken, 'User-Agent': FC2_UA }
    }, generation);
    if (res.status === 401 || res.status === 403) throw new Error('unauthorized');
    if (res.status === 200) {
      const json = await responseJson(res);
      const data = json && json.data ? json.data : json;
      const ch = clean(data && data.blogUrl, 64)
        || (Array.isArray(data && data.managedChannels) && data.managedChannels[0] && clean(data.managedChannels[0].channelUrl, 64))
        || (data && data.channel && clean(data.channel.url, 64))
        || (Array.isArray(data && data.channels) && data.channels[0] && clean(data.channels[0].url, 64))
        || '';
      if (ch && /^[A-Za-z0-9_.-]{1,64}$/.test(ch)) return ch;
    }
    if (res.status === 404) {
      res = await backendRaw(VK_API_ORIGIN + '/v8/actor', {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + auth.accessToken, 'User-Agent': FC2_UA }
      }, generation);
      if (res.status === 401 || res.status === 403) throw new Error('unauthorized');
      if (res.status !== 200) throw new Error(httpError(res.status));
      const json = await responseJson(res);
      const refs = (json && json.refs) || (json && json.data && json.data.refs) || {};
      const map = refs && refs.channels && typeof refs.channels === 'object' ? refs.channels : {};
      const actor = json && json.data && json.data.actor;
      if (actor && Array.isArray(actor.managedChannels) && actor.managedChannels[0]) {
        const chObj = map[String(actor.managedChannels[0].channelId)];
        if (chObj && clean(chObj.url, 64)) return clean(chObj.url, 64);
      }
      const firstKey = Object.keys(map)[0];
      if (firstKey && map[firstKey] && clean(map[firstKey].url, 64)) return clean(map[firstKey].url, 64);
    } else if (res.status !== 200) {
      throw new Error(httpError(res.status));
    }
    throw new Error('no-live-program');
  }

  async function backendVkSlotId(video, channelUrl, auth, generation) {
    const requested = clean(video, 120);
    if (requested && requested !== 'live') return cleanVkSlotId(requested);
    try {
      const res = await backendRaw(VK_API_ORIGIN + '/v8/channel/' + encodeURIComponent(channelUrl) + '/streams', {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + auth.accessToken, 'User-Agent': FC2_UA }
      }, generation);
      if (res.status === 200) {
        const json = await responseJson(res);
        const list = (json && json.data && Array.isArray(json.data.streams) && json.data.streams)
          || (json && Array.isArray(json.data) && json.data)
          || [];
        const active = list.find((item) => item && item.slotId != null) || list[0];
        if (active && active.slotId != null) {
          const parsed = cleanVkSlotId(active.slotId);
          if (parsed) return parsed;
        }
      }
    } catch (_) {}
    return '0';
  }

  async function backendSetVk(input, normalizedFile, generation) {
    const auth = await backendVkAuth();
    if (!auth.accessToken) throw new Error('no-credentials');
    const channelUrl = await backendVkChannelUrl(auth, generation);
    const slotId = await backendVkSlotId(input && input.video, channelUrl, auth, generation);
    if (!slotId) throw new Error('invalid-target');

    const imgData = fs.readFileSync(normalizedFile);
    const uploadRes = await backendRaw(VK_API_ORIGIN + '/v1/media_data/image/?container_type=channel_stream_slot_cover_image', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + auth.accessToken,
        Accept: 'application/json',
        'Content-Type': 'image/jpeg',
        'User-Agent': FC2_UA
      },
      body: imgData
    }, generation);
    if (uploadRes.status === 401 || uploadRes.status === 403) throw new Error(httpError(uploadRes.status));
    if (uploadRes.status < 200 || uploadRes.status >= 300) throw new Error(httpError(uploadRes.status));
    const uploadJson = await responseJson(uploadRes);
    const imageId = clean(String((uploadJson && uploadJson.data && uploadJson.data.id) || (uploadJson && uploadJson.id) || ''), 128);
    if (!imageId) throw new Error('invalid-thumbnail-response');

    let current = {};
    try {
      const stRes = await backendRaw(VK_API_ORIGIN + '/v1/channel/' + encodeURIComponent(channelUrl) + '/manage/stream', {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + auth.accessToken, 'User-Agent': FC2_UA }
      }, generation);
      if (stRes.status === 200) {
        const stJson = await responseJson(stRes);
        current = (stJson && stJson.data && stJson.data.stream) || (stJson && stJson.stream) || (stJson && stJson.data) || {};
      }
    } catch (_) {}

    const rawTitleData = current.title_data != null ? current.title_data : current.titleData;
    const titleData = typeof rawTitleData === 'string'
      ? rawTitleData
      : (rawTitleData && typeof rawTitleData === 'object' ? JSON.stringify(rawTitleData) : '');
    const categoryId = current.category && current.category.id != null
      ? String(current.category.id)
      : (current.category_id != null ? String(current.category_id) : '');
    const subId = current.subscription_level_id != null ? current.subscription_level_id : current.subscriptionLevelId;
    const plannedAt = current.planned_at != null ? current.planned_at : current.plannedAt;

    const v8Stream = {};
    if (titleData) v8Stream.titleData = titleData;
    if (categoryId) v8Stream.categoryId = categoryId;
    if (subId != null && Number(subId) !== 0) v8Stream.subscriptionLevelId = Number(subId);
    if (plannedAt != null && plannedAt !== '') v8Stream.plannedAt = plannedAt;

    let slotRes = await backendRaw(VK_API_ORIGIN + '/v8/channel/' + encodeURIComponent(channelUrl) + '/manage/stream/slot/' + encodeURIComponent(slotId), {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + auth.accessToken,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': FC2_UA
      },
      body: JSON.stringify({
        slot: { coverImageId: imageId, useStreamPreviewMode: false },
        stream: v8Stream
      })
    }, generation);

    if (slotRes.status === 404 || slotRes.status === 405) {
      const form = new URLSearchParams();
      form.set('cover_image_id', imageId);
      form.set('use_stream_preview_mode', 'false');
      if (categoryId) form.set('category_id', categoryId);
      if (titleData) form.set('title_data', titleData);
      form.set('subscription_level_id', subId == null || Number(subId) === 0 ? '' : String(subId));
      if (plannedAt != null && plannedAt !== '') form.set('planned_at', String(plannedAt));
      slotRes = await backendRaw(VK_API_ORIGIN + '/v1/channel/' + encodeURIComponent(channelUrl) + '/manage/stream/slot/' + encodeURIComponent(slotId), {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + auth.accessToken,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': FC2_UA
        },
        body: form.toString()
      }, generation);
    }

    if (slotRes.status < 200 || slotRes.status >= 300) throw new Error(httpError(slotRes.status));
    return { site: 'vk', videoId: slotId };
  }

  async function backendWhowatchConfigured() {
    try {
      const cookie = await backendFc2Read('cookies.whowatch-main');
      const capture = await backendFc2Read('capture.whowatch-main.whowatch-http');
      return !!(cookie && capture);
    } catch (_) {
      return false;
    }
  }

  async function backendSetWhowatch(input, normalizedFile) {
    if (!ctx || !ctx.peers || typeof ctx.peers.run !== 'function') {
      throw new Error('whowatch-peer-unavailable');
    }
    const data = fs.readFileSync(normalizedFile);
    const params = { imageBase64: data.toString('base64') };
    if (input && input.video === 'explicit' && clean(input.videoId, 64)) {
      params.liveId = clean(input.videoId, 64);
    }
    const ran = await ctx.peers.run('site-whowatch', 'uploadSnapshot', [params]);
    if (!ran || ran.result !== 'ok') {
      throw new Error(ran && ran.message ? String(ran.message) : 'whowatch-upload-failed');
    }
    const value = ran.value;
    if (!value || value.ok !== true) {
      throw new Error(value && value.error ? String(value.error) : 'whowatch-upload-failed');
    }
    return { site: 'whowatch', videoId: value.liveId || params.liveId || 'active' };
  }

  function backendValidateFile(file) {
    const target = clean(file, backendMaxFile);
    if (!target) return { ok: false, error: 'file-required' };
    let stat;
    try { stat = fs.statSync(target); } catch (_) { return { ok: false, error: 'file-not-found' }; }
    if (!stat.isFile()) return { ok: false, error: 'file-not-found' };
    if (stat.size < 1 || stat.size > MAX_BYTES) return { ok: false, error: 'file-too-large' };
    const ext = path.extname(target).toLowerCase();
    if (!IMAGE_TYPES[ext]) return { ok: false, error: 'unsupported-image' };
    return { ok: true, file: target, type: IMAGE_TYPES[ext], size: stat.size };
  }

  async function backendUploadOne(input, site, generation) {
    const checked = await validateInput(input.file);
    if (!checked.ok) return Object.assign({ site }, checked);
    let converted = '';
    try {
      const base = backendDataDir() || os.tmpdir();
      const profile = imageProfile(site);
      const ext = profile.format === 'png' ? '.png' : '.jpg';
      converted = path.join(base, 'thumbnail-upload-' + process.pid + '-' + Date.now() + '-' + site + ext);
      const normalized = await createImageThumbnail(checked.file, converted, profile);
      if (!normalized.ok) return Object.assign({ site }, normalized);
      if (site === 'niconico') return await backendSetNiconico(input, normalized.file, generation);
      if (site === 'fc2') return await backendSetFc2(input, normalized.file, generation);
      if (site === 'twitcasting') return await backendSetTwitcasting(input, normalized.file, generation);
      if (site === 'vk') return await backendSetVk(input, normalized.file, generation);
      if (site === 'whowatch') return await backendSetWhowatch(input, normalized.file);
      const access = await backendToken(generation);
      const videoId = await backendGetVideoId(input.video, generation);
      const data = fs.readFileSync(normalized.file);
      const form = new FormData();
      form.append('media', new Blob([data], { type: 'image/jpeg' }), path.basename(normalized.file));
      const res = await backendRaw(THUMBNAIL_URL + '?videoId=' + encodeURIComponent(videoId), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + access, Accept: 'application/json' },
        body: form
      }, generation);
      if (res.status < 200 || res.status >= 300) throw new Error(httpError(res.status));
      return { site: 'youtube', videoId };
    } finally {
      if (converted) {
        try { fs.unlinkSync(converted); } catch (_) {}
      }
    }
  }

  function backendResult(site, ok, extra) {
    return Object.assign({ site, ok: ok === true }, extra || {});
  }

  async function backendPerformSet(input, meta) {
    const mode = meta && meta.dryRun === true ? 'shadow' : backendMode();
    const generation = meta && Number.isInteger(meta.generation) ? meta.generation : lifecycleGeneration;
    const sites = normalizeSites(input && (input.sites || input.site));
    if (!sites.length) return { ok: false, error: 'unsupported-site', results: [] };
    if (mode === 'legacy') {
      return {
        ok: false,
        skipped: true,
        reason: 'legacy-mode',
        results: sites.map((site) => backendResult(site, false, { skipped: true, error: 'legacy-mode' }))
      };
    }
    const targets = backendResolveTargets(input, sites, meta && meta.snapshot);
    if (mode === 'shadow') {
      const results = targets.map((target) => target.ok
        ? backendResult(target.site, true, { dryRun: true, skipped: true })
        : backendResult(target.site, false, { error: target.error }));
      return {
        ok: results.every((row) => row.ok),
        dryRun: true,
        skipped: true,
        reason: 'shadow-mode',
        results
      };
    }
    const results = [];
    for (const target of targets) {
      if (!target.ok) {
        results.push(backendResult(target.site, false, { error: target.error }));
        continue;
      }
      try {
        backendRequireActive(generation);
        const row = await backendUploadOne(Object.assign({}, input, { video: target.video }), target.site, generation);
        results.push(backendResult(target.site, true, row));
      } catch (err) {
        results.push(backendResult(target.site, false, {
          error: err && err.message ? String(err.message) : 'network'
        }));
        if (err && err.message === 'stopped') break;
      }
    }
    const failed = results.filter((row) => !row.ok);
    const result = sites.length === 1 ? results[0] : { ok: failed.length === 0, results };
    last = {
      ok: result.ok,
      error: failed.length ? failed[0].error : '',
      at: backendIso(),
      stage: 'upload'
    };
    return result;
  }

  async function backendSet(input, meta) {
    const generation = lifecycleGeneration;
    const run = sendChain.then(() => backendPerformSet(input || {}, Object.assign({}, meta || {}, { generation })));
    sendChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function backendHashFile(file) {
    const hash = crypto.createHash('sha256');
    let canonical;
    try {
      canonical = await sharp(file, { limitInputPixels: MAX_PIXELS })
        .rotate()
        .flatten({ background: { r: 0, g: 0, b: 0, alpha: 1 } })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    } catch (_) {
      throw new Error('invalid-image');
    }
    hash.update(Buffer.from(JSON.stringify({ width: canonical.info.width, height: canonical.info.height, channels: canonical.info.channels })));
    hash.update(canonical.data);
    return hash.digest('hex');
  }

  function backendSafeExtension(fileName) {
    const ext = path.extname(typeof fileName === 'string' ? fileName : '').toLowerCase();
    return IMAGE_TYPES[ext] ? ext : '.bin';
  }

  function backendCopyManaged(source, jobId, store) {
    const owner = store || jobs;
    if (!owner) return { ok: false, error: 'not-loaded' };
    const target = owner.managedFile(jobId, backendSafeExtension(source));
    const temp = target + '.tmp-' + process.pid + '-' + Date.now();
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, temp);
      fs.renameSync(temp, target);
      return { ok: true, file: target };
    } catch (_) {
      try { fs.unlinkSync(temp); } catch (_) {}
      try { fs.unlinkSync(target); } catch (_) {}
      return { ok: false, error: 'capture-save-failed' };
    }
  }

  function backendRemoveManaged(file, store) {
    const owner = store || jobs;
    if (!owner || !owner.isManagedFile(file)) return;
    try { fs.unlinkSync(file); } catch (_) {}
  }

  function backendRemoveImportIfManaged(file) {
    const dir = backendDataDir();
    if (!dir || !file) return;
    const root = path.resolve(path.join(dir, importDirName));
    const target = path.resolve(file);
    if (target === root || target.indexOf(root + path.sep) !== 0) return;
    try { fs.unlinkSync(target); } catch (_) {}
  }

  function backendJobResponse(job) {
    return { ok: true, jobId: job.id, state: job.state, file: job.file || '' };
  }

  function backendSettingsForCapture(input) {
    const overrides = {};
    if (input && input.sites != null) overrides.sites = input.sites;
    if (input && input.targets != null) overrides.targets = input.targets;
    return backendSettingsSnapshot(overrides);
  }

  async function backendCaptureReady(input) {
    if (settingsStore && settingsStore.error()) return { ok: false, error: settingsStore.error() };
    const checked = backendValidateFile(input && input.file);
    if (!checked.ok) return checked;
    const store = jobs;
    const generation = lifecycleGeneration;
    if (!store) return { ok: false, error: 'not-loaded' };
    const validated = await validateInput(checked.file);
    if (!validated.ok) return validated;
    if (backendMode() === 'live' && !backendGenerationActive(generation)) {
      return { ok: false, error: 'stopped' };
    }
    let hash;
    try { hash = await backendHashFile(checked.file); } catch (err) {
      return { ok: false, error: err && err.message === 'invalid-image' ? 'invalid-image' : 'file-read-failed' };
    }
    const snapshot = backendSettingsForCapture(input);
    const key = backendDedupeKey(snapshot);
    const at = Number(now());
    const existing = store.duplicate(hash, key, Number.isFinite(at) ? at : Date.now());
    if (existing) {
      pendingFile = existing.state === 'pending' ? existing.file : pendingFile;
      return backendJobResponse(existing);
    }
    const jobId = jobs.newId();
    const copied = backendCopyManaged(checked.file, jobId, store);
    if (!copied.ok) return copied;
    const created = store.create({
      id: jobId,
      source: clean(input && input.source, 32) || 'share',
      requestId: clean(input && input.requestId, 160),
      file: copied.file,
      hash,
      dedupeKey: key,
      settingsSnapshot: snapshot,
      results: []
    });
    if (!created.ok) {
      backendRemoveManaged(copied.file, store);
      return { ok: false, error: created.error };
    }
    const job = created.job;
    if (job.file !== copied.file) backendRemoveManaged(copied.file, store);
    pendingFile = job.file;
    if (snapshot.immediate === true && !(input && input.defer)) {
      enqueueJob(job.id).catch(() => undefined);
    }
    return backendJobResponse(job);
  }

  function backendFailedSites(job, requested) {
    const selected = requested && requested.length ? requested : null;
    const rows = Array.isArray(job.results) ? job.results : [];
    const all = job.settingsSnapshot && Array.isArray(job.settingsSnapshot.sites)
      ? job.settingsSnapshot.sites
      : [];
    const candidates = all.filter((site) => !rows.some((row) => row && row.site === site && row.ok === true));
    return (selected ? candidates.filter((site) => selected.indexOf(site) !== -1) : candidates)
      .filter((site) => SITES.indexOf(site) !== -1);
  }

  function backendMergeResults(previous, next) {
    const map = new Map();
    (Array.isArray(previous) ? previous : []).forEach((row) => {
      if (row && row.site) map.set(row.site, row);
    });
    (Array.isArray(next) ? next : []).forEach((row) => {
      if (row && row.site) map.set(row.site, row);
    });
    return Array.from(map.values());
  }

  function backendJobState(results, sites) {
    const rows = Array.isArray(results) ? results : [];
    const expected = Array.isArray(sites) ? sites : [];
    const failures = rows.filter((row) => !row.ok);
    const successes = rows.filter((row) => row.ok);
    if (expected.length && expected.every((site) => rows.some((row) => row.site === site && row.ok === true))) return 'succeeded';
    if (successes.length) return 'partial';
    return 'failed';
  }

  async function backendProcessJob(jobId, retrySites, generationOverride, storeOverride) {
    const store = storeOverride || jobs;
    const generation = Number.isInteger(generationOverride) ? generationOverride : lifecycleGeneration;
    const current = store && store.get(jobId);
    if (!current) return { ok: false, jobId, error: 'job-not-found' };
    if (current.state === 'processing') return { ok: false, jobId, error: 'job-processing', state: current.state };
    if (current.state === 'succeeded') return { ok: true, jobId, state: current.state, results: current.results };
    if (!current.file) return { ok: false, jobId, error: 'file-not-found' };
    if (!backendGenerationActive(generation)) return { ok: false, jobId, error: 'stopped', state: current.state };
    const marked = store.update(jobId, {
      state: 'processing',
      startedAt: Number(now()) || Date.now(),
      error: ''
    });
    if (!marked.ok) return { ok: false, jobId, error: marked.error };
    const snapshot = current.settingsSnapshot || backendSettingsSnapshot();
    const sites = retrySites && retrySites.length ? retrySites : normalizeSites(snapshot.sites);
    let merged = backendMergeResults(current.results, []);
    const targets = backendResolveTargets({ sites, targets: snapshot.targets }, sites, snapshot);
    let interrupted = false;
    for (const target of targets) {
      if (merged.some((row) => row.site === target.site && row.ok === true)) continue;
      let row;
      try {
        if (backendMode() !== 'live') {
          row = backendResult(target.site, false, { skipped: true, error: 'mode-disabled' });
        } else {
          backendRequireActive(generation);
          const uploaded = target.ok
            ? await backendUploadOne({ file: current.file, video: target.video }, target.site, generation)
            : null;
          row = target.ok
            ? backendResult(target.site, true, uploaded)
            : backendResult(target.site, false, { error: target.error });
        }
      } catch (err) {
        if (err && err.message === 'stopped') interrupted = true;
        row = backendResult(target.site, false, {
          error: err && err.message === 'stopped' ? 'interrupted' : (err && err.message ? String(err.message) : 'network')
        });
      }
      merged = backendMergeResults(merged, [row]);
      const checkpoint = store.update(jobId, {
        state: 'processing',
        results: merged,
        error: row.ok ? '' : row.error
      });
      if (!checkpoint.ok) return { ok: false, jobId, error: checkpoint.error, state: 'processing', results: merged };
      if (!backendGenerationActive(generation)) {
        interrupted = true;
        break;
      }
    }
    const allSites = normalizeSites(snapshot.sites);
    if (!backendGenerationActive(generation)) interrupted = true;
    const state = interrupted ? 'failed' : backendJobState(merged, allSites);
    const error = interrupted
      ? { error: 'interrupted' }
      : merged.find((row) => !row.ok && row.error);
    const finished = store.update(jobId, {
      state,
      results: merged,
      error: error ? error.error : '',
      finishedAt: Number(now()) || Date.now(),
      interrupted
    });
    if (!finished.ok) {
      return { ok: false, jobId, error: finished.error, state: 'processing', results: merged };
    }
    const finalJob = finished.job;
    last = {
      ok: state === 'succeeded',
      error: finalJob.error || '',
      at: backendIso(),
      stage: 'job'
    };
    if (state === 'succeeded') {
      backendRemoveManaged(finalJob.file, store);
      const cleared = store.update(jobId, { file: '' });
      if (cleared.ok) {
        if (pendingFile === finalJob.file) pendingFile = '';
        backendCleanupPreviews();
      }
    }
    return {
      ok: state === 'succeeded',
      jobId,
      state,
      results: finalJob.results,
      error: finalJob.error || undefined
    };
  }

  function enqueueJob(jobId, retrySites) {
    if (queuedJobs.has(jobId)) return queuedJobs.get(jobId);
    const generation = lifecycleGeneration;
    const store = jobs;
    const run = jobChain
      .then(() => backendProcessJob(jobId, retrySites, generation, store))
      .catch((err) => ({ ok: false, jobId, error: err && err.message ? String(err.message) : 'job-failed' }));
    queuedJobs.set(jobId, run);
    jobChain = run.then(() => undefined, () => undefined);
    run.then(() => {
      if (queuedJobs.get(jobId) === run) queuedJobs.delete(jobId);
    }, () => {
      if (queuedJobs.get(jobId) === run) queuedJobs.delete(jobId);
    });
    return run;
  }

  function backendImportRoot() {
    const dir = backendDataDir();
    return dir ? path.join(dir, importDirName) : path.join(os.tmpdir(), 'marust-thumbnail-imports');
  }

  function backendExpireImports() {
    const at = Number(now()) || Date.now();
    Array.from(imports.values()).forEach((session) => {
      if (at - session.lastAt <= IMPORT_TTL_MS) return;
      imports.delete(session.id);
    });
  }

  function backendDecodeChunk(data) {
    if (typeof data !== 'string' || !data || data.length > MAX_CHUNK_BASE64) return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 === 1) return null;
    let decoded;
    try { decoded = Buffer.from(data, 'base64'); } catch (_) { return null; }
    return decoded.length ? decoded : null;
  }

  function backendImportBegin(input) {
    backendExpireImports();
    if (imports.size >= MAX_IMPORTS) return { ok: false, error: 'too-many-imports' };
    const name = clean(input && input.name, 255);
    const bytes = Number(input && input.bytes);
    if (!name || !Number.isInteger(bytes) || bytes < 1 || bytes > MAX_IMPORT_BYTES) {
      return { ok: false, error: 'invalid-import' };
    }
    const ext = backendSafeExtension(name);
    if (ext === '.bin') return { ok: false, error: 'unsupported-image' };
    let id;
    try { id = 'import-' + crypto.randomBytes(9).toString('hex'); } catch (_) {
      id = 'import-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    }
    const at = Number(now()) || Date.now();
    imports.set(id, {
      id,
      name,
      ext,
      bytes,
      received: 0,
      nextIndex: 0,
      chunks: [],
      createdAt: at,
      lastAt: at
    });
    return { ok: true, importId: id };
  }

  function backendImportChunk(input) {
    backendExpireImports();
    const id = clean(input && input.importId, 160);
    const session = imports.get(id);
    if (!session) return { ok: false, error: 'import-not-found' };
    const index = Number(input && input.index);
    if (!Number.isInteger(index) || index !== session.nextIndex) {
      return { ok: false, error: 'chunk-order' };
    }
    const chunk = backendDecodeChunk(input && input.data);
    if (!chunk) return { ok: false, error: 'invalid-chunk' };
    if (session.received + chunk.length > session.bytes
      || session.received + chunk.length > MAX_IMPORT_BYTES) {
      return { ok: false, error: 'import-too-large' };
    }
    session.chunks.push(chunk);
    session.received += chunk.length;
    session.nextIndex += 1;
    session.lastAt = Number(now()) || Date.now();
    return {
      ok: true,
      importId: id,
      index,
      received: session.received,
      bytes: session.bytes
    };
  }

  function backendImportCommit(input) {
    backendExpireImports();
    const id = clean(input && input.importId, 160);
    const session = imports.get(id);
    if (!session) return { ok: false, error: 'import-not-found' };
    if (session.nextIndex < 1 || session.received !== session.bytes) {
      return { ok: false, error: 'import-incomplete' };
    }
    const file = path.join(backendImportRoot(), id + session.ext);
    const temp = file + '.tmp-' + process.pid + '-' + Date.now();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, Buffer.concat(session.chunks, session.received));
      fs.renameSync(temp, file);
      imports.delete(id);
      return { ok: true, file, bytes: session.received, name: session.name };
    } catch (_) {
      try { fs.unlinkSync(temp); } catch (_) {}
      return { ok: false, error: 'import-save-failed' };
    }
  }

  async function backendPreview(input) {
    const job = input && input.jobId && jobs ? jobs.get(input.jobId) : null;
    const source = clean(input && input.file, backendMaxFile) || (job && job.file);
    const target = path.join(
      backendDataDir() || os.tmpdir(),
      'thumbnail-preview-' + process.pid + '-' + Date.now() + '.jpg'
    );
    const result = await createImageThumbnail(source, target, imageProfile(input && input.site));
    if (!result.ok) return result;
    previewFiles.add(result.file);
    let width = 640;
    let height = 360;
    let quality = 72;
    let display = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      display = await sharp(result.file)
        .resize({ width, height, fit: 'fill' })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
      if (display.length <= maxPreviewBytes) break;
      width = Math.max(160, Math.floor(width * 0.75));
      height = Math.max(90, Math.floor(height * 0.75));
      quality = Math.max(40, quality - 8);
    }
    return {
      ok: true,
      file: result.file,
      width: result.width,
      height: result.height,
      bytes: result.bytes,
      previewDataUrl: 'data:image/jpeg;base64,' + display.toString('base64')
    };
  }

  function backendCleanupPreviews() {
    Array.from(previewFiles).forEach((file) => {
      try { fs.unlinkSync(file); } catch (_) {}
    });
    previewFiles = new Set();
  }

  async function backendImportImage(input) {
    const data = input && typeof input.data === 'string' ? input.data : '';
    const match = data.match(/^data:image\/(jpeg|jpg|png);base64,([A-Za-z0-9+/=]+)$/);
    if (!match || match[2].length > MAX_IMAGE_DATA) {
      return { ok: false, error: 'invalid-image-data' };
    }
    let buffer;
    try { buffer = Buffer.from(match[2], 'base64'); } catch (_) {
      return { ok: false, error: 'invalid-image-data' };
    }
    if (!buffer.length || buffer.length > MAX_IMPORT_BYTES) {
      return { ok: false, error: 'invalid-image-data' };
    }
    const file = path.join(
      backendImportRoot(),
      'legacy-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + (match[1] === 'png' ? '.png' : '.jpg')
    );
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buffer);
      return { ok: true, file };
    } catch (_) {
      return { ok: false, error: 'capture-save-failed' };
    }
  }

  async function backendCheck(input) {
    const checked = await validateInput(input && input.file);
    if (!checked.ok) return checked;
    const profile = imageProfile(input && input.site);
    return {
      ok: true,
      type: checked.type,
      bytes: checked.bytes,
      width: checked.width,
      height: checked.height,
      targetWidth: profile.width,
      targetHeight: profile.height,
      fit: 'cover',
      position: profile.position
    };
  }

  function backendPreferences(input) {
    const source = input && typeof input === 'object' ? input : {};
    let candidate = Object.assign({}, settings, source);
    if (source.targets == null && (
      Object.prototype.hasOwnProperty.call(source, 'video')
      || Object.prototype.hasOwnProperty.call(source, 'videoId')
    )) {
      delete candidate.version;
      delete candidate.targets;
    } else {
      candidate.version = SETTINGS_VERSION;
    }
    const result = settingsStore
      ? settingsStore.save(candidate)
      : { ok: true, settings: normalizeSettings(candidate) };
    if (!result.ok) return result;
    settings = result.settings;
    if (started) backendStartWatcher();
    return { ok: true, settings: backendClone(settings) };
  }

  async function backendContextMenuEnabled(input) {
    if (!input || typeof input.enabled !== 'boolean') return { ok: false, error: 'bad-enabled' };
    const saved = backendPreferences({ contextMenuEnabled: input.enabled });
    if (!saved.ok) return saved;
    const result = await contextMenu.run(input.enabled ? 'repair' : 'uninstall');
    return Object.assign({}, result, { enabled: settings.contextMenuEnabled === true });
  }

  async function backendStatus() {
    if (!credentialView || Number(now()) - credentialViewAt >= 60000) {
      credentialView = {
        youtube: !!(await backendSecret()),
        niconico: !!(await backendNiconicoSession()),
        fc2: await backendFc2Configured(),
        twitcasting: await backendTwitcastingConfigured(),
        vk: await backendVkConfigured(),
        whowatch: await backendWhowatchConfigured()
      };
      credentialViewAt = Number(now());
    }
    const { youtube, niconico, fc2, twitcasting, vk, whowatch } = credentialView;
    const currentJobs = jobs ? jobs.list() : [];
    return {
      ok: true,
      mode: backendMode(),
      configured: youtube || niconico || fc2 || twitcasting || vk || whowatch,
      credentials: { youtube, niconico, fc2, twitcasting, vk, whowatch },
      settings: backendClone(settings),
      settingsError: settingsStore && typeof settingsStore.error === 'function' ? settingsStore.error() : '',
      jobs: currentJobs,
      jobsError: jobs ? jobs.lastError() : '',
      watcher: backendWatcherView(),
      contextMenu: contextMenu.status(),
      pendingFile,
      lastOk: last.ok,
      lastError: last.error,
      lastAt: last.at,
      lastStage: last.stage
    };
  }

  async function backendApplyFile(input) {
    if (settingsStore && settingsStore.error()) return { ok: false, error: settingsStore.error() };
    const requestedJob = clean(input && input.jobId, 160);
    const requestedSites = normalizeSites(input && input.sites);
    if (requestedJob) {
      let job = jobs && jobs.get(requestedJob);
      if (!job) return { ok: false, error: 'job-not-found', jobId: requestedJob };
      if (job.state === 'pending') {
        const selected = requestedSites.length ? requestedSites : settings.sites;
        const snapshot = backendSettingsSnapshot({ sites: selected });
        const refreshed = jobs.update(job.id, {
          settingsSnapshot: snapshot,
          dedupeKey: backendDedupeKey(snapshot)
        });
        if (!refreshed.ok) return { ok: false, error: refreshed.error, jobId: job.id, state: job.state };
        return enqueueJob(job.id);
      }
      if (job.state === 'processing') return { ok: false, error: 'job-processing', jobId: job.id, state: job.state };
      if (job.state !== 'failed' && job.state !== 'partial') {
        return { ok: false, error: 'retry-failed-only', jobId: requestedJob, state: job.state };
      }
      const active = queuedJobs.get(job.id);
      if (active) {
        try { await active; } catch (_) {}
        let cleanupTurns = 0;
        while (queuedJobs.get(job.id) === active && cleanupTurns < 3) {
          await new Promise((resolve) => setImmediate(resolve));
          cleanupTurns += 1;
        }
        const settled = jobs && jobs.get(job.id);
        if (!settled) return { ok: false, error: 'job-not-found', jobId: requestedJob };
        job = settled;
        if (job.state === 'succeeded') {
          return { ok: true, jobId: job.id, state: job.state, results: job.results };
        }
        if (job.state === 'processing') {
          return { ok: false, error: 'job-processing', jobId: requestedJob, state: job.state };
        }
        if (job.state !== 'failed' && job.state !== 'partial') {
          return { ok: false, error: 'retry-failed-only', jobId: requestedJob, state: job.state };
        }
      }
      const sites = backendFailedSites(job, requestedSites);
      if (!sites.length) return { ok: false, error: 'no-failed-sites', jobId: requestedJob, state: job.state };
      return enqueueJob(requestedJob, sites);
    }
    const file = clean(input && input.file, backendMaxFile);
    if (!file) return { ok: false, error: 'file-required' };
    const captured = await backendCaptureReady({
      file,
      source: 'manual',
      sites: requestedSites.length ? requestedSites : settings.sites,
      defer: true
    });
    if (!captured.ok) return captured;
    const created = jobs.get(captured.jobId);
    if (!created) return { ok: false, error: 'job-not-found', jobId: captured.jobId };
    if (created.state === 'succeeded') {
      return { ok: true, jobId: created.id, state: created.state, results: created.results };
    }
    if (created.state === 'processing') {
      return { ok: false, error: 'job-processing', jobId: created.id, state: created.state };
    }
    if (created.state === 'failed' || created.state === 'partial') {
      return backendApplyFile({ jobId: created.id, sites: requestedSites });
    }
    return enqueueJob(captured.jobId, requestedSites.length ? requestedSites : undefined);
  }

  function backendClearPending(input) {
    if (!input || !input.file || input.file === pendingFile) pendingFile = '';
    return { ok: true };
  }

  function backendLoad(passed) {
    credentialView = null;
    lifecycleGeneration += 1;
    acceptingWork = true;
    ctx = passed || null;
    contextMenu.reset();
    pendingFile = '';
    settingsStore = createSettingsStore({ ctx });
    settings = settingsStore.get();
    jobs = createJobStore({ dir: backendDataDir(), now });
    const pending = jobs.list().find((job) => (
      job.state === 'pending' || job.state === 'partial' || job.state === 'failed'
    ));
    if (pending) pendingFile = pending.file || '';
    if (ctx && ctx.api) this.registerApi(ctx.api);
  }

  function backendStart() {
    lifecycleGeneration += 1;
    acceptingWork = true;
    started = true;
    backendStartWatcher();
    if (settings.contextMenuEnabled === true) contextMenu.check().then((result) => {
      if (!result.ok && started && settings.contextMenuEnabled === true) return contextMenu.repair();
    }).catch(() => {});
  }

  function backendStop() {
    lifecycleGeneration += 1;
    acceptingWork = false;
    started = false;
    backendStopWatcher();
  }

  function backendDestroy() {
    credentialView = null;
    backendStop();
    contextMenu.reset();
    queuedJobs.clear();
    backendCleanupPreviews();
    ctx = null;
    memory = null;
    settingsStore = null;
    jobs = null;
    pendingFile = '';
    settings = settingsDefaults();
    last = { ok: null, error: '', at: '', stage: '' };
    imports.clear();
  }

  const plugin = {
    load: backendLoad,
    start: backendStart,
    stop: backendStop,
    destroy: backendDestroy,
    health: () => backendSecret().then((configured) => ({
      ok: !!configured,
      detail: configured ? 'configured' : 'no-credentials'
    })),
    set: backendSet,
    setBatch: backendSet,
    applyFile: backendApplyFile,
    check: backendCheck,
    preview: backendPreview,
    status: backendStatus,
    preferences: backendPreferences,
    contextMenuStatus: () => contextMenu.status(),
    contextMenuRepair: () => contextMenu.repair(),
    contextMenuSetEnabled: backendContextMenuEnabled,
    importImage: backendImportImage,
    importBegin: backendImportBegin,
    importChunk: backendImportChunk,
    importCommit: backendImportCommit,
    captureReady: backendCaptureReady,
    clearPending: backendClearPending,
    registerApi(api) {
      if (!api || typeof api.register !== 'function') return;
      api.register('thumbnail.set', (params) => backendSet(params), { access: 'write', windowOnly: false, description: 'YouTube またはニコ生の配信サムネイルを画像ファイルから変更する', params: { site: { type: 'string', required: true, max: 10, enum: ['youtube', 'niconico'], error: 'unsupported-site' }, video: { type: 'string', required: true, max: 120 }, file: { type: 'string', required: true, max: backendMaxFile } } });
      api.register('thumbnail.setBatch', (params) => backendSet(params), { access: 'write', windowOnly: false, description: '複数サイトへ同じ画像を順番に反映する', params: { sites: { type: 'array', required: true }, targets: { type: 'object', required: false }, video: { type: 'string', required: false, max: 120 }, file: { type: 'string', required: true, max: backendMaxFile } } });
      api.register('thumbnail.applyFile', (params) => backendApplyFile(params), { access: 'write', windowOnly: false, description: '保存済み設定または指定ジョブでサムネイルを明示的に反映する', params: { jobId: { type: 'string', required: false, max: 160 }, sites: { type: 'array', required: false }, file: { type: 'string', required: false, max: backendMaxFile } } });
      api.register('thumbnail.check', (params) => backendCheck(params), { access: 'read', windowOnly: false, description: 'サイト別のサムネイル画像条件を事前確認する', params: { site: { type: 'string', required: false, max: 10, enum: ['youtube', 'niconico'], error: 'unsupported-site' }, file: { type: 'string', required: true, max: backendMaxFile } } });
      api.register('thumbnail.preview', (params) => backendPreview(params), { access: 'read', windowOnly: false, description: 'サイト別のサムネイル切り抜きプレビューを作る', params: { jobId: { type: 'string', required: false, max: 160 }, site: { type: 'string', required: false, max: 10, enum: ['youtube', 'niconico'], error: 'unsupported-site' }, file: { type: 'string', required: false, max: backendMaxFile } } });
      api.register('thumbnail.status', () => backendStatus(), { access: 'read', windowOnly: false, description: 'YouTube サムネイル設定・受信ジョブ・右クリックメニュー状態を返す', params: {} });
      api.register('thumbnail.contextMenuStatus', () => contextMenu.status(), { access: 'read', windowOnly: false, description: '画像右クリックメニューの登録状態を返す', params: {} });
      api.register('thumbnail.contextMenuSetEnabled', backendContextMenuEnabled, { access: 'write', windowOnly: false, description: '画像右クリックメニューの有効状態を保存して登録または解除する', params: { enabled: { type: 'boolean', required: true } } });
      api.register('thumbnail.contextMenuRepair', () => contextMenu.repair(), { access: 'write', windowOnly: false, description: '画像右クリックメニューを明示的に修復する', params: {} });
      api.register('thumbnail.preferences', (params) => backendPreferences(params), { access: 'write', windowOnly: false, description: 'サムネイル画面の対象サイト・即時反映・監視設定を保存する', params: { sites: { type: 'array', required: true }, immediate: { type: 'boolean', required: true }, clipboardEnabled: { type: 'boolean', required: false }, contextMenuEnabled: { type: 'boolean', required: false }, targets: { type: 'object', required: false }, video: { type: 'string', required: false, enum: ['live', 'explicit'] }, videoId: { type: 'string', required: false, max: 120 } } });
      api.register('thumbnail.importImage', (params) => backendImportImage(params), { access: 'write', windowOnly: false, description: '小さい画像を互換形式で一時画像として取り込む', params: { data: { type: 'string', required: true, max: MAX_IMAGE_DATA } } });
      api.register('thumbnail.importBegin', (params) => backendImportBegin(params), { access: 'write', windowOnly: false, description: '大きい画像の分割取り込みを開始する', params: { name: { type: 'string', required: true, max: 255 }, bytes: { type: 'number', required: true, max: MAX_IMPORT_BYTES } } });
      api.register('thumbnail.importChunk', (params) => backendImportChunk(params), { access: 'write', windowOnly: false, description: '大きい画像のbase64チャンクを順番に追加する', params: { importId: { type: 'string', required: true, max: 160 }, index: { type: 'number', required: true }, data: { type: 'string', required: true, max: MAX_CHUNK_BASE64 } } });
      api.register('thumbnail.importCommit', (params) => backendImportCommit(params), { access: 'write', windowOnly: false, description: '分割取り込みを画像ファイルへ確定する', params: { importId: { type: 'string', required: true, max: 160 } } });
      api.register('thumbnail.captureReady', (params) => backendCaptureReady(params), { access: 'write', windowOnly: false, description: 'Windowsの共有・クリップボードから受け取った画像をジョブとして受理する', params: { file: { type: 'string', required: true, max: backendMaxFile }, requestId: { type: 'string', required: false, max: 160 } } });
      api.register('thumbnail.clearPending', (params) => backendClearPending(params), { access: 'write', windowOnly: false, description: '互換用の保留画像表示を消す', params: { file: { type: 'string', required: false, max: backendMaxFile } } });
    }
  };
  return plugin;
}
const singleton = createThumbnailBackend();
singleton.createThumbnail = createThumbnailBackend;
singleton.constants = Object.freeze({ MAX_INPUT_BYTES: MAX_BYTES, MAX_PREVIEW_BYTES: 512 * 1024, IMPORTS: { MAX_IMPORT_BYTES, MAX_CHUNK_BASE64, MAX_IMPORTS, IMPORT_TTL_MS } });
module.exports = singleton;
