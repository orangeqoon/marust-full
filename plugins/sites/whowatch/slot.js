'use strict';

/**
 * ふわっち（Whowatch）枠開始プラグイン（stream.slot@1）。
 * - ブラウザ常駐ゼロで POST https://api.whowatch.tv/lives を叩く。
 * - legacy: 何もしない。
 * - shadow: 設定・認証チェックと送信予定フォーム項目のドライランのみ（枠を作らない）。
 * - live: publishNow() アクションで実際に枠を開始する。
 *   ※autoRestart 有効時のみ、OBS 送信中かつ明確に not-live と確認できた場合にクールダウン・上限付きで自動再開する。
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_SLOT_CONFIG,
  classifyWhowatchCategory,
  normalizeSlotConfig,
  parseCookieHeader,
  extractDeviceId,
  buildPublishForm,
  validLiveId,
  extractLiveId,
  extractUserPath,
  fetchActiveLiveId,
  fetchGameTitles,
  publishLive,
  endPublish: apiEndPublish
} = require('./lib/whowatch-api');
const { createKvStore } = require('./lib/kv-store');

const COOKIE_SECRET = 'cookies.whowatch-main';
const CAPTURE_SECRET = 'capture.whowatch-main.whowatch-http';
const CONFIG_KEY = 'slotConfig';
const ACTIVE_LIVE_ID_KEY = 'activeLiveId';
const USER_PATH_KEY = 'userPath';
const LAST_LIVE_TITLE_KEY = 'lastLiveTitle';
const DEFAULT_TICK_MS = 30 * 1000;
const DEFAULT_COOLDOWN_MS = 60 * 1000;
const DEFAULT_MAX_FAILS = 5;
const DEFAULT_ONECOMME_SERVICES_URL = 'http://127.0.0.1:11180/api/services';
const DEFAULT_ONECOMME_RECONNECT_DELAY_MS = 2000;
const DEFAULT_ONECOMME_COOLDOWN_MS = 120 * 1000;

function createSlotWhowatch(options = {}) {
  const fetchFn = typeof options.fetch === 'function' ? options.fetch : undefined;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const sleepFn = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const oneCommeServicesUrl = typeof options.oneCommeServicesUrl === 'string'
    ? options.oneCommeServicesUrl
    : DEFAULT_ONECOMME_SERVICES_URL;
  const oneCommeReconnectDelayMs = Number.isInteger(options.oneCommeReconnectDelayMs) && options.oneCommeReconnectDelayMs >= 0
    ? options.oneCommeReconnectDelayMs
    : DEFAULT_ONECOMME_RECONNECT_DELAY_MS;
  const oneCommeCooldownMs = Number.isInteger(options.oneCommeCooldownMs) && options.oneCommeCooldownMs >= 0
    ? options.oneCommeCooldownMs
    : DEFAULT_ONECOMME_COOLDOWN_MS;
  const tickMs = Number.isInteger(options.tickMs) && options.tickMs > 0 ? options.tickMs : DEFAULT_TICK_MS;
  const cooldownMs = Number.isInteger(options.cooldownMs) && options.cooldownMs >= 0 ? options.cooldownMs : DEFAULT_COOLDOWN_MS;
  const maxFails = Number.isInteger(options.maxFails) && options.maxFails > 0 ? options.maxFails : DEFAULT_MAX_FAILS;
  let ctx = null;
  const kv = createKvStore(() => ctx, 'slot-state.json');
  let config = normalizeSlotConfig(DEFAULT_SLOT_CONFIG);
  let lastResult = 'none';
  let lastError = '';
  let lastAt = '';
  let lastLiveId = '';
  let lastLiveUrl = '';
  let userPath = '';
  let lastLiveTitle = '';
  let gameTitlesCache = null;
  let gameTitlesCacheAt = 0;
  let tickTimer = null;
  let unsubs = [];
  let runEpoch = 0;
  let autoTickBusy = false;
  let autoStartBusy = false;
  let manualStopped = false;
  let consecutiveFails = 0;
  let lastAutoAttemptAt = 0;
  let autoRestartCount = 0;
  let lastAutoRestartAt = '';
  let lastAutoCheckAt = '';
  let lastAutoAction = '';
  let lastAutoError = '';
  let lastOneCommeReconnectAt = 0;
  let lastOneCommeReconnectedLiveId = '';
  const GAME_CACHE_TTL_MS = 10 * 60 * 1000;

  function modeOf() {
    try {
      const m = ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'shadow';
      if (m === 'live' || m === 'shadow' || m === 'legacy') return m;
    } catch (_) {}
    return 'shadow';
  }

  async function loadConfig() {
    try {
      const saved = await kv.get(CONFIG_KEY);
      config = normalizeSlotConfig(saved || DEFAULT_SLOT_CONFIG);
    } catch (_) {
      config = normalizeSlotConfig(DEFAULT_SLOT_CONFIG);
    }
    try {
      const savedId = validLiveId(await kv.get(ACTIVE_LIVE_ID_KEY));
      lastLiveId = savedId;
      lastLiveUrl = savedId ? ('https://whowatch.tv/viewer/' + savedId) : '';
    } catch (_) {
      lastLiveId = '';
      lastLiveUrl = '';
    }
    try {
      userPath = extractUserPath(await kv.get(USER_PATH_KEY));
    } catch (_) {
      userPath = '';
    }
    try {
      const savedTitle = await kv.get(LAST_LIVE_TITLE_KEY);
      lastLiveTitle = typeof savedTitle === 'string' ? savedTitle.trim() : '';
    } catch (_) {
      lastLiveTitle = '';
    }
  }

  async function saveLastLiveTitle(title) {
    const cleaned = typeof title === 'string' ? title.trim() : '';
    if (!cleaned || cleaned === lastLiveTitle) return;
    lastLiveTitle = cleaned;
    try { await kv.set(LAST_LIVE_TITLE_KEY, lastLiveTitle); } catch (_) {}
  }

  function readBulkCurrentTitle() {
    const dir = ctx && typeof ctx.dataDir === 'string' ? ctx.dataDir : '';
    if (!dir) return '';
    try {
      const bulkFile = path.resolve(dir, '..', 'bulk-title', 'title-state.json');
      if (!fs.existsSync(bulkFile)) return '';
      const raw = String(fs.readFileSync(bulkFile, 'utf8')).replace(/^\uFEFF/, '');
      const st = JSON.parse(raw);
      if (!st || typeof st !== 'object') return '';
      const siteTitle = st.siteTitles && typeof st.siteTitles.whowatch === 'string' ? st.siteTitles.whowatch.trim() : '';
      if (siteTitle) return siteTitle;
      if (typeof st.title === 'string' && st.title.trim()) return st.title.trim();
      if (typeof st.lastTitle === 'string' && st.lastTitle.trim()) return st.lastTitle.trim();
    } catch (_) {}
    return '';
  }

  async function resolveCurrentTitle() {
    if (ctx && ctx.peers && typeof ctx.peers.run === 'function') {
      try {
        const stRan = await ctx.peers.run('site-whowatch', 'getStatus', []);
        const stVal = stRan && stRan.result === 'ok' ? stRan.value : null;
        if (stVal && typeof stVal.lastTitle === 'string' && stVal.lastTitle.trim()) {
          return stVal.lastTitle.trim();
        }
      } catch (_) {}
    }
    const bulkTitle = readBulkCurrentTitle();
    if (bulkTitle) return bulkTitle;
    if (lastLiveTitle) return lastLiveTitle;
    return config.title;
  }

  async function readAuthMeta() {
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

  async function getSlotStatus() {
    const auth = await readAuthMeta();
    return {
      ok: true,
      site: 'whowatch',
      mode: modeOf(),
      hasCookie: auth.hasCookie,
      hasDeviceId: auth.hasDeviceId,
      config: Object.assign({}, config),
      lastResult,
      lastError,
      lastAt,
      lastLiveId,
      lastLiveUrl,
      userPath,
      lastLiveTitle,
      manualStopped,
      consecutiveFails,
      autoRestartPaused: manualStopped || consecutiveFails >= maxFails,
      autoRestartCount,
      lastAutoRestartAt,
      lastAutoCheckAt,
      lastAutoAction,
      lastAutoError,
      hasApiCall: (() => { try { return Boolean(ctx && ctx.api && typeof ctx.api.call === 'function'); } catch (_) { return false; } })(),
      hasObsRead: (() => { try { return Boolean(ctx && ctx.obs && typeof ctx.obs.getStreamStatus === 'function'); } catch (_) { return false; } })()
    };
  }

  async function setActiveLiveId(params) {
    const raw = params && params.liveId != null ? params.liveId : '';
    if (String(raw).trim() === '') {
      lastLiveId = '';
      lastLiveUrl = '';
      try { await kv.set(ACTIVE_LIVE_ID_KEY, ''); } catch (_) {}
      return { ok: true, liveId: '', liveUrl: '' };
    }
    const id = extractLiveId(raw);
    if (!id) return { ok: false, error: 'invalid-live-id' };
    lastLiveId = id;
    lastLiveUrl = 'https://whowatch.tv/viewer/' + id;
    try { await kv.set(ACTIVE_LIVE_ID_KEY, id); } catch (_) {}
    return { ok: true, liveId: lastLiveId, liveUrl: lastLiveUrl };
  }

  async function syncLiveId(params) {
    const inputPath = params && params.userPath != null ? extractUserPath(params.userPath) : userPath;
    if (!inputPath) return { ok: false, error: 'invalid-user-path' };
    userPath = inputPath;
    try { await kv.set(USER_PATH_KEY, userPath); } catch (_) {}
    const res = await fetchActiveLiveId({ userPath: inputPath, fetch: fetchFn });
    if (!res || res.ok !== true) return res || { ok: false, error: 'sync-failed' };
    lastLiveId = res.liveId;
    lastLiveUrl = res.liveUrl;
    if (res.title) await saveLastLiveTitle(res.title);
    try { await kv.set(ACTIVE_LIVE_ID_KEY, lastLiveId); } catch (_) {}
    return { ok: true, userPath, liveId: lastLiveId, liveUrl: lastLiveUrl, title: res.title || '' };
  }

  async function getGameTitles(params) {
    const force = Boolean(params && params.force === true);
    const now = Date.now();
    if (force || !Array.isArray(gameTitlesCache) || (now - gameTitlesCacheAt) > GAME_CACHE_TTL_MS) {
      const auth = await readAuthMeta();
      const res = await fetchGameTitles({ cookie: auth.cookie, capture: auth.capture, fetch: fetchFn });
      if (!res || res.ok !== true) return res || { ok: false, error: 'game-titles-failed' };
      gameTitlesCache = res.items;
      gameTitlesCacheAt = now;
    }
    const q = params && typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    const items = q
      ? gameTitlesCache.filter((g) =>
        g.title.toLowerCase().includes(q)
        || g.kana.toLowerCase().includes(q)
        || g.gameCompanyName.toLowerCase().includes(q))
      : gameTitlesCache;
    return { ok: true, items, total: gameTitlesCache.length };
  }

  async function saveSlotConfig(params) {
    const src = params && typeof params === 'object' ? params : {};
    const prevAutoRestart = config.autoRestart === true;
    const merged = Object.assign({}, config, src);
    config = normalizeSlotConfig(merged);
    if ((!prevAutoRestart && config.autoRestart === true) || src.resumeAutoRestart === true) {
      manualStopped = false;
      consecutiveFails = 0;
    }
    if (src.userPath != null) {
      const nextPath = extractUserPath(src.userPath);
      if (nextPath) {
        userPath = nextPath;
        try { await kv.set(USER_PATH_KEY, userPath); } catch (_) {}
      }
    }
    await kv.set(CONFIG_KEY, config);
    return {
      ok: true,
      config: Object.assign({}, config),
      manualStopped,
      consecutiveFails,
      autoRestartPaused: manualStopped || consecutiveFails >= maxFails
    };
  }

  async function publishNow(params) {
    const mode = modeOf();
    const hasExplicitTitle = Boolean(params && typeof params.title === 'string' && params.title.trim());
    const merged = Object.assign({}, config, params && typeof params === 'object' ? params : {});
    if (!hasExplicitTitle) {
      merged.title = await resolveCurrentTitle();
    }
    const effective = normalizeSlotConfig(merged);
    const nowIso = new Date().toISOString();

    if (mode === 'legacy') {
      lastResult = 'skipped';
      lastError = 'legacy-mode';
      lastAt = nowIso;
      return { ok: false, error: 'legacy-mode', mode };
    }

    const auth = await readAuthMeta();
    if (mode === 'shadow') {
      if (effective.liveType === 'GAME' && !(effective.gameTitleId > 0)) {
        lastResult = 'ng';
        lastError = 'game-title-required';
        lastAt = nowIso;
        return { ok: false, error: 'game-title-required', mode };
      }
      lastResult = 'dry-run';
      lastError = '';
      lastAt = nowIso;
      return {
        ok: true,
        dryRun: true,
        mode,
        hasCookie: auth.hasCookie,
        hasDeviceId: auth.hasDeviceId,
        config: effective,
        formPreview: buildPublishForm(effective)
      };
    }

    if (effective.liveType === 'GAME' && !(effective.gameTitleId > 0)) {
      lastResult = 'ng';
      lastError = 'game-title-required';
      lastAt = nowIso;
      return { ok: false, error: 'game-title-required', mode };
    }
    if (!auth.hasCookie) {
      lastResult = 'ng';
      lastError = 'not-configured';
      lastAt = nowIso;
      return { ok: false, error: 'not-configured', mode };
    }
    if (!auth.hasDeviceId) {
      lastResult = 'ng';
      lastError = 'missing-device-id';
      lastAt = nowIso;
      return { ok: false, error: 'missing-device-id', mode };
    }

    const res = await publishLive({
      cookie: auth.cookie,
      capture: auth.capture,
      config: effective,
      fetch: fetchFn
    });
    lastAt = nowIso;
    if (res && res.ok === true) {
      lastResult = 'ok';
      lastError = '';
      manualStopped = false;
      consecutiveFails = 0;
      lastLiveId = res.liveId || '';
      lastLiveUrl = res.liveUrl || '';
      if (!lastLiveId && userPath) {
        const synced = await fetchActiveLiveId({ userPath, fetch: fetchFn });
        if (synced && synced.ok === true && synced.liveId) {
          lastLiveId = synced.liveId;
          lastLiveUrl = synced.liveUrl;
        }
      }
      if (lastLiveId) {
        try { await kv.set(ACTIVE_LIVE_ID_KEY, lastLiveId); } catch (_) {}
      }
      return {
        ok: true,
        mode,
        status: res.status,
        liveId: lastLiveId,
        liveUrl: lastLiveUrl
      };
    }
    lastResult = 'ng';
    lastError = (res && res.error) ? String(res.error) : 'publish-failed';
    return {
      ok: false,
      mode,
      status: res && res.status ? res.status : 0,
      error: lastError
    };
  }

  async function endNow(params) {
    const mode = modeOf();
    if (mode === 'legacy') return { ok: false, error: 'legacy-mode', mode };
    if (mode === 'shadow') return { ok: true, dryRun: true, mode };
    const auth = await readAuthMeta();
    const liveId = validLiveId((params && params.liveId) || lastLiveId);
    if (!liveId) return { ok: false, error: 'not-live', mode };
    const res = await apiEndPublish({
      liveId,
      mark: params && params.mark,
      cookie: auth.cookie,
      capture: auth.capture,
      fetch: fetchFn
    });
    if (res && res.ok === true) {
      manualStopped = true;
      lastLiveId = '';
      lastLiveUrl = '';
      try { await kv.set(ACTIVE_LIVE_ID_KEY, ''); } catch (_) {}
    }
    return res;
  }

  async function isObsWhowatchSending() {
    try {
      if (ctx && ctx.api && typeof ctx.api.call === 'function') {
        const res = await ctx.api.call('engine.listTargets', {});
        const list = Array.isArray(res) ? res : (res && Array.isArray(res.targets) ? res.targets : []);
        const target = list.find((t) => t && !t.main && t.site === 'whowatch')
          || list.find((t) => t && !t.main && typeof t.name === 'string' && t.name.includes('ふわっち'));
        if (target) {
          lastAutoError = 'obs-state=' + String(target.state || '');
          return target.state === 'live' || target.state === 'connecting' || target.state === 'reconnecting';
        }
      }
    } catch (_) {}
    try {
      if (ctx && ctx.obs && typeof ctx.obs.getStreamStatus === 'function') {
        const st = await ctx.obs.getStreamStatus();
        const active = Boolean(st && (st.outputActive === true || st.active === true || st.streaming === true));
        lastAutoError = 'obs-main-active=' + String(active);
        return active;
      }
    } catch (err) {
      lastAutoError = 'obs-read-err:' + String((err && err.message) || err || 'unknown').slice(0, 80);
      return false;
    }
    lastAutoError = 'no-obs-source';
    return false;
  }

  async function reconnectOneCommeWhowatch(targetLiveId, onlyIfStale) {
    if (modeOf() !== 'live') return { ok: false, skipped: 'mode' };
    const fetcher = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
    if (typeof fetcher !== 'function') return { ok: false, skipped: 'no-fetch' };
    const now = nowFn();
    if (onlyIfStale && lastOneCommeReconnectAt > 0 && (now - lastOneCommeReconnectAt) < oneCommeCooldownMs) {
      return { ok: false, skipped: 'cooldown' };
    }
    try {
      const listResp = await fetcher(oneCommeServicesUrl, { method: 'GET', headers: { Accept: 'application/json' } });
      if (!listResp || listResp.status < 200 || listResp.status >= 300) {
        return { ok: false, skipped: 'list-http' };
      }
      const raw = typeof listResp.text === 'function' ? await listResp.text() : '';
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return { ok: false, skipped: 'bad-list' };
      const svc = list.find((s) => s && s.enabled === true && typeof s.url === 'string' && s.url.includes('whowatch.tv'));
      if (!svc || !svc.id) return { ok: false, skipped: 'service-not-found' };

      if (onlyIfStale && targetLiveId) {
        const metaUrl = svc.meta && typeof svc.meta.url === 'string' ? svc.meta.url : '';
        if (metaUrl.includes('/viewer/' + targetLiveId)) {
          return { ok: true, skipped: 'already-matched' };
        }
        if (svc.meta && (svc.meta.isConnecting === true || svc.meta.isReconnecting === true)) {
          return { ok: true, skipped: 'connecting' };
        }
      }

      const svcUrl = oneCommeServicesUrl.replace(/\/+$/, '') + '/' + encodeURIComponent(String(svc.id));
      await fetcher(svcUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({}, svc, { enabled: false }))
      });
      await sleepFn(oneCommeReconnectDelayMs);
      await fetcher(svcUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({}, svc, { enabled: true }))
      });
      lastOneCommeReconnectAt = nowFn();
      lastOneCommeReconnectedLiveId = targetLiveId || '';
      return { ok: true, reconnected: true, serviceId: String(svc.id), liveId: targetLiveId || '' };
    } catch (_) {
      return { ok: false, skipped: 'error' };
    }
  }

  async function tickAutoRestart() {
    lastAutoCheckAt = new Date(nowFn()).toISOString();
    if (autoTickBusy || autoStartBusy) { lastAutoAction = 'busy'; return { ok: true, action: 'busy' }; }
    if (modeOf() !== 'live') { lastAutoAction = 'skip-mode'; return { ok: true, action: 'skip-mode' }; }
    if (!config.autoRestart) { lastAutoAction = 'disabled'; return { ok: true, action: 'disabled' }; }
    if (manualStopped) { lastAutoAction = 'manual-stopped'; return { ok: true, action: 'manual-stopped' }; }
    if (consecutiveFails >= maxFails) { lastAutoAction = 'max-fails'; return { ok: true, action: 'max-fails' }; }
    if (!userPath) { lastAutoAction = 'no-user-path'; return { ok: true, action: 'no-user-path' }; }

    const now = nowFn();
    if (lastAutoAttemptAt > 0 && (now - lastAutoAttemptAt) < cooldownMs) {
      lastAutoAction = 'cooldown';
      return { ok: true, action: 'cooldown' };
    }

    const epoch = runEpoch;
    autoTickBusy = true;
    try {
      const sending = await isObsWhowatchSending();
      if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
      if (!sending) { lastAutoAction = 'obs-stopped'; return { ok: true, action: 'obs-stopped' }; }

      const live = await fetchActiveLiveId({ userPath, fetch: fetchFn });
      if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
      if (live && live.ok === true && live.liveId) {
        consecutiveFails = 0;
        lastAutoError = '';
        if (live.title) await saveLastLiveTitle(live.title);
        const liveChanged = live.liveId !== lastLiveId;
        if (liveChanged) {
          lastLiveId = live.liveId;
          lastLiveUrl = live.liveUrl || ('https://whowatch.tv/viewer/' + live.liveId);
          try { await kv.set(ACTIVE_LIVE_ID_KEY, lastLiveId); } catch (_) {}
          if (ctx && ctx.peers && typeof ctx.peers.run === 'function') {
            try { await ctx.peers.run('site-whowatch', 'setActiveLiveId', [{ liveId: lastLiveId }]); } catch (_) {}
          }
        }
        if (liveChanged || lastOneCommeReconnectedLiveId !== live.liveId) {
          await reconnectOneCommeWhowatch(live.liveId, true);
        }
        lastAutoAction = 'already-live';
        return { ok: true, action: 'already-live', liveId: lastLiveId };
      }
      if (!live || live.error !== 'not-live') {
        lastAutoAction = 'check-error';
        lastAutoError = (live && live.error) || 'unknown';
        return { ok: true, action: 'check-error', error: lastAutoError };
      }

      lastAutoAttemptAt = nowFn();
      const inheritedTitle = await resolveCurrentTitle();
      if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
      const pub = await publishNow({ title: inheritedTitle });
      lastAutoAttemptAt = nowFn();
      if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
      if (pub && pub.ok === true) {
        autoRestartCount += 1;
        lastAutoRestartAt = new Date(lastAutoAttemptAt).toISOString();
        lastAutoAction = 'restarted';
        lastAutoError = '';
        if (pub.liveId && ctx && ctx.peers && typeof ctx.peers.run === 'function') {
          try { await ctx.peers.run('site-whowatch', 'setActiveLiveId', [{ liveId: pub.liveId }]); } catch (_) {}
        }
        await reconnectOneCommeWhowatch(pub.liveId, false);
        return { ok: true, action: 'restarted', liveId: pub.liveId, liveUrl: pub.liveUrl, title: inheritedTitle || config.title };
      }
      consecutiveFails += 1;
      lastAutoAction = 'restart-failed';
      lastAutoError = (pub && pub.error) || 'publish-failed';
      return { ok: false, action: 'restart-failed', error: lastAutoError, consecutiveFails };
    } finally {
      autoTickBusy = false;
    }
  }

  function isStreamStoppedPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (payload.outputActive === false) return true;
    return String(payload.outputState || '') === 'OBS_WEBSOCKET_OUTPUT_STOPPED';
  }

  function isStreamStartedPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (payload.outputActive === true) return true;
    return String(payload.outputState || '') === 'OBS_WEBSOCKET_OUTPUT_STARTED';
  }

  async function handleObsStreamStarted() {
    if (modeOf() !== 'live') {
      lastAutoAction = 'obs-start-skip-mode';
      return { ok: true, skipped: 'mode' };
    }
    manualStopped = false;
    consecutiveFails = 0;
    if (!config.autoStartOnObs) {
      lastAutoAction = 'obs-start-disabled';
      return { ok: true, skipped: 'disabled' };
    }
    if (autoStartBusy || autoTickBusy) {
      lastAutoAction = 'obs-start-busy';
      return { ok: true, skipped: 'busy' };
    }
    const epoch = runEpoch;
    autoStartBusy = true;
    try {
      if (userPath) {
        const live = await fetchActiveLiveId({ userPath, fetch: fetchFn });
        if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
        if (live && live.ok === true && live.liveId) {
          lastLiveId = live.liveId;
          lastLiveUrl = live.liveUrl || ('https://whowatch.tv/viewer/' + live.liveId);
          if (live.title) await saveLastLiveTitle(live.title);
          try { await kv.set(ACTIVE_LIVE_ID_KEY, lastLiveId); } catch (_) {}
          if (ctx && ctx.peers && typeof ctx.peers.run === 'function') {
            try { await ctx.peers.run('site-whowatch', 'setActiveLiveId', [{ liveId: lastLiveId }]); } catch (_) {}
          }
          await reconnectOneCommeWhowatch(lastLiveId, true);
          lastAutoAction = 'obs-start-already-live';
          return { ok: true, action: 'already-live', liveId: lastLiveId, liveUrl: lastLiveUrl };
        }
        if (live && live.error !== 'not-live') {
          lastAutoAction = 'obs-start-check-error';
          lastAutoError = String(live.error || 'unknown');
          return { ok: false, action: 'check-error', error: lastAutoError };
        }
      }

      const inheritedTitle = await resolveCurrentTitle();
      if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
      const pub = await publishNow({ title: inheritedTitle });
      if (epoch !== runEpoch) { lastAutoAction = 'stopped'; return { ok: true, action: 'stopped' }; }
      if (pub && pub.ok === true) {
        lastAutoAction = 'obs-start-published';
        lastAutoError = '';
        if (pub.liveId && ctx && ctx.peers && typeof ctx.peers.run === 'function') {
          try { await ctx.peers.run('site-whowatch', 'setActiveLiveId', [{ liveId: pub.liveId }]); } catch (_) {}
        }
        await reconnectOneCommeWhowatch(pub.liveId, false);
        return { ok: true, action: 'published', liveId: pub.liveId, liveUrl: pub.liveUrl, title: inheritedTitle || config.title };
      }
      lastAutoAction = 'obs-start-failed';
      lastAutoError = (pub && pub.error) || 'publish-failed';
      return { ok: false, action: 'publish-failed', error: lastAutoError };
    } finally {
      autoStartBusy = false;
    }
  }

  async function handleObsStreamStopped() {
    if (modeOf() !== 'live') {
      lastAutoAction = 'obs-stop-skip-mode';
      return { ok: true, skipped: 'mode' };
    }
    manualStopped = true;
    let liveId = validLiveId(lastLiveId);
    if (!liveId && userPath) {
      try {
        const synced = await fetchActiveLiveId({ userPath, fetch: fetchFn });
        if (synced && synced.ok === true && synced.liveId) {
          liveId = validLiveId(synced.liveId);
        }
      } catch (_) {}
    }
    if (!liveId) {
      lastAutoAction = 'obs-stop-not-live';
      return { ok: true, skipped: 'not-live' };
    }
    const res = await endNow({ liveId, mark: 'obs-stop' });
    if (res && res.ok === true) {
      lastAutoAction = 'obs-stop-ended';
      lastAutoError = '';
      if (ctx && ctx.peers && typeof ctx.peers.run === 'function') {
        try { await ctx.peers.run('site-whowatch', 'setActiveLiveId', [{ liveId: '' }]); } catch (_) {}
      }
      return { ok: true, ended: true, liveId };
    }
    lastAutoAction = 'obs-stop-failed';
    lastAutoError = (res && res.error) ? String(res.error) : 'end-failed';
    return { ok: false, error: lastAutoError, liveId };
  }

  function clearTickTimer() {
    runEpoch += 1;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    const list = unsubs.slice();
    unsubs = [];
    for (const unsub of list) {
      try { if (typeof unsub === 'function') unsub(); } catch (_) {}
    }
  }

  async function switchModeAndRestart(params) {
    const mode = modeOf();
    if (mode === 'legacy') return { ok: false, error: 'legacy-mode', mode };
    if (mode === 'shadow') return { ok: true, dryRun: true, mode };
    if (!config.autoSwitchGameMode) return { ok: true, skipped: 'auto-switch-disabled' };

    const opts = params && typeof params === 'object' ? params : {};
    let target = null;
    if (opts.liveType === 'GAME' || opts.liveType === 'MOVIE') {
      target = {
        liveType: opts.liveType,
        gameTitleId: Number(opts.gameTitleId) || 0,
        gameTitleName: typeof opts.gameTitleName === 'string' ? opts.gameTitleName.trim() : '',
        gameIsMiscellaneous: opts.gameIsMiscellaneous === true,
        matchedBy: 'explicit'
      };
    } else {
      const category = typeof opts.category === 'string' ? opts.category.trim() : '';
      if (!category) return { ok: true, skipped: 'empty-category' };
      const gamesRes = await getGameTitles({});
      const items = (gamesRes && gamesRes.ok === true && Array.isArray(gamesRes.items)) ? gamesRes.items : [];
      target = classifyWhowatchCategory(category, items);
    }

    if (target.liveType === 'GAME' && !(target.gameTitleId > 0)) {
      return { ok: false, error: 'game-title-required', matchedBy: target.matchedBy, gameTitleName: target.gameTitleName };
    }

    const sameType = config.liveType === target.liveType;
    const sameGame = target.liveType !== 'GAME' || (
      config.gameTitleId === target.gameTitleId
      && (!target.gameIsMiscellaneous || config.gameTitleName === target.gameTitleName)
    );
    if (sameType && sameGame && lastLiveId) {
      return { ok: true, skipped: target.liveType === 'GAME' ? 'already-same-game' : 'already-movie', liveType: target.liveType, liveId: lastLiveId };
    }

    config = normalizeSlotConfig(Object.assign({}, config, {
      liveType: target.liveType,
      gameTitleId: target.liveType === 'GAME' ? target.gameTitleId : 0,
      gameTitleName: target.liveType === 'GAME' ? target.gameTitleName : '',
      gameIsMiscellaneous: target.liveType === 'GAME' && target.gameIsMiscellaneous === true
    }));
    try { await kv.set(CONFIG_KEY, config); } catch (_) {}

    const prevLiveId = validLiveId(lastLiveId);
    if (prevLiveId) {
      const auth = await readAuthMeta();
      await apiEndPublish({
        liveId: prevLiveId,
        mark: 'mode-switch',
        cookie: auth.cookie,
        capture: auth.capture,
        fetch: fetchFn
      });
      lastLiveId = '';
      lastLiveUrl = '';
      try { await kv.set(ACTIVE_LIVE_ID_KEY, ''); } catch (_) {}
    }

    const titleToUse = (typeof opts.title === 'string' && opts.title.trim())
      ? opts.title.trim()
      : await resolveCurrentTitle();
    const pub = await publishNow({
      title: titleToUse,
      liveType: config.liveType,
      gameTitleId: config.gameTitleId,
      gameTitleName: config.gameTitleName,
      gameIsMiscellaneous: config.gameIsMiscellaneous
    });
    if (pub && pub.ok === true) {
      if (pub.liveId && ctx && ctx.peers && typeof ctx.peers.run === 'function') {
        try { await ctx.peers.run('site-whowatch', 'setActiveLiveId', [{ liveId: pub.liveId }]); } catch (_) {}
      }
      await reconnectOneCommeWhowatch(pub.liveId, false);
      return {
        ok: true,
        switched: true,
        recreated: Boolean(prevLiveId),
        liveType: config.liveType,
        gameTitleId: config.gameTitleId,
        gameTitleName: config.gameTitleName,
        matchedBy: target.matchedBy,
        liveId: pub.liveId,
        liveUrl: pub.liveUrl
      };
    }
    return { ok: false, error: (pub && pub.error) || 'publish-failed', liveType: config.liveType, matchedBy: target.matchedBy };
  }

  async function health() {
    const auth = await readAuthMeta();
    const ok = auth.hasCookie && auth.hasDeviceId;
    return { ok, detail: ok ? 'auth-ready' : 'not-configured' };
  }

  async function load(pluginCtx) {
    ctx = pluginCtx || null;
    await loadConfig();
  }

  function start() {
    clearTickTimer();
    lastAutoAction = 'started';
    try {
      if (ctx && ctx.obs && typeof ctx.obs.on === 'function') {
        unsubs.push(ctx.obs.on('StreamStateChanged', (payload) => {
          if (isStreamStoppedPayload(payload)) {
            handleObsStreamStopped().catch(() => {});
          } else if (isStreamStartedPayload(payload)) {
            handleObsStreamStarted().catch(() => {});
          }
        }));
      }
    } catch (_) {}
    tickTimer = setInterval(() => {
      tickAutoRestart().catch(() => {});
    }, tickMs);
    if (tickTimer && typeof tickTimer.unref === 'function') tickTimer.unref();
  }

  function stop() {
    clearTickTimer();
  }

  function destroy() {
    clearTickTimer();
    ctx = null;
  }

  return {
    load,
    start,
    stop,
    destroy,
    health,
    getSlotStatus,
    saveSlotConfig,
    setActiveLiveId,
    syncLiveId,
    getGameTitles,
    publishNow,
    endNow,
    switchModeAndRestart,
    tickAutoRestart,
    handleObsStreamStarted,
    handleObsStreamStopped,
    actions: {
      getSlotStatus,
      saveSlotConfig,
      setActiveLiveId,
      syncLiveId,
      getGameTitles,
      publishNow,
      endNow,
      switchModeAndRestart
    }
  };
}

const singleton = createSlotWhowatch();
singleton.createSlotWhowatch = createSlotWhowatch;
module.exports = singleton;
