'use strict';

/**
 * ふわっち（Whowatch / stream.site@1）。
 * Phase 1 最小サイトプラグイン:
 * - 初期配信設定（720p20 / CBR 1800kbps / keyint 2s / bf 0 / AAC 192kbps）を既定値兼上限として保持・強制する。
 * - API / Cookie 自動ログイン・題名更新は未実装（Web 画面側の「配信する」操作と分離）。
 */

const {
  ENCODER_LIMITS,
  DEFAULT_ENCODER_PROFILE,
  getDefaultEncoderProfile,
  clampEncoderProfile,
  toObsMultiRtmpParams
} = require('./lib/encoder-policy');
const {
  validLiveId,
  extractLiveId,
  extractUserPath,
  fetchActiveLiveId,
  updateLive,
  uploadSnapshot: apiUploadSnapshot,
  sendComment: apiSendComment
} = require('./lib/whowatch-api');
const { createKvStore } = require('./lib/kv-store');

const LOGIN_URL = 'https://whowatch.tv/';
const STORAGE_KEY = 'encoderPolicy';
const ACTIVE_LIVE_ID_KEY = 'activeLiveId';
const USER_PATH_KEY = 'userPath';
const LAST_TITLE_KEY = 'lastTitle';
const COOKIE_SECRET = 'cookies.whowatch-main';
const CAPTURE_SECRET = 'capture.whowatch-main.whowatch-http';

function createSiteWhowatch(options = {}) {
  const fetchFn = typeof options.fetch === 'function' ? options.fetch : undefined;
  let ctx = null;
  const kv = createKvStore(() => ctx, 'site-state.json');
  let currentProfile = getDefaultEncoderProfile();
  let lastClamped = [];
  let memActiveLiveId = '';
  let memUserPath = '';
  let memLastTitle = '';

  async function loadStoredPolicy() {
    try {
      const saved = await kv.get(STORAGE_KEY);
      if (saved && typeof saved === 'object') {
        const res = clampEncoderProfile(saved);
        currentProfile = res.profile;
        lastClamped = res.clampedFields;
        return;
      }
    } catch (_) {
      // fall through to default
    }
    currentProfile = getDefaultEncoderProfile();
    lastClamped = [];
  }

  async function savePolicy(profile) {
    await kv.set(STORAGE_KEY, profile);
  }

  function buildPolicyPayload(obsSync) {
    const out = {
      ok: true,
      profile: Object.assign({}, currentProfile),
      defaults: getDefaultEncoderProfile(),
      limits: ENCODER_LIMITS,
      obsParams: toObsMultiRtmpParams(currentProfile),
      clampedFields: lastClamped.slice(),
      note: '規定値を上限として固定しています。OBSの「複数サイト同時配信」個別エンコーダへ反映できます。'
    };
    if (obsSync) out.obsSync = obsSync;
    return out;
  }

  async function findWhowatchTarget() {
    if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') return null;
    try {
      const res = await ctx.api.call('engine.listTargets', {});
      const list = Array.isArray(res) ? res : (res && Array.isArray(res.targets) ? res.targets : []);
      const linked = list.find((t) => t && !t.main && t.site === 'whowatch');
      if (linked) return linked;
      return list.find((t) => t && !t.main && typeof t.name === 'string' && t.name.includes('ふわっち')) || null;
    } catch (_) {
      return null;
    }
  }

  async function pushPolicyToObs(profile) {
    if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') {
      return { ok: false, skipped: 'api-unavailable' };
    }
    const target = await findWhowatchTarget();
    if (!target || !target.id) {
      return { ok: false, skipped: 'target-not-found' };
    }
    if (target.state === 'live' || target.state === 'connecting' || target.state === 'reconnecting') {
      return { ok: false, targetId: String(target.id), error: 'streaming' };
    }
    const obsParams = toObsMultiRtmpParams(profile);
    try {
      const res = await ctx.api.call('engine.setEncoderConfig', {
        id: String(target.id),
        video: {
          encoder: obsParams.video.encoder,
          resolution: obsParams.video.resolution,
          fps_denumerator: 1,
          param: obsParams.video.param
        },
        audio: {
          encoder: obsParams.audio.encoder,
          mixer_id: 0,
          param: obsParams.audio.param
        }
      });
      if (res && res.ok === true) {
        return { ok: true, targetId: String(target.id) };
      }
      return {
        ok: false,
        targetId: String(target.id),
        error: (res && res.error) ? String(res.error) : 'obs-sync-failed'
      };
    } catch (_) {
      return { ok: false, targetId: String(target.id), error: 'unsupported' };
    }
  }

  async function getEncoderPolicy() {
    return buildPolicyPayload();
  }

  async function getCapturedRequest() {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') {
      return { ok: false, error: 'secrets-unavailable' };
    }
    try {
      const raw = await ctx.secrets.get('capture.whowatch-main.whowatch-http');
      if (!raw) return { ok: true, hasCapture: false, captured: null };
      const text = typeof raw === 'string' ? raw : (raw && typeof raw.value === 'string' ? raw.value : '');
      if (!text) return { ok: true, hasCapture: false, captured: null };
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
      return { ok: true, hasCapture: true, captured: parsed };
    } catch (_) {
      return { ok: false, error: 'read-failed' };
    }
  }

  async function setEncoderPolicy(params) {
    const base = Object.assign({}, currentProfile, params && typeof params === 'object' ? params : {});
    const { profile, clampedFields } = clampEncoderProfile(base);
    currentProfile = profile;
    lastClamped = clampedFields;
    await savePolicy(profile);
    const obsSync = await pushPolicyToObs(profile);
    return buildPolicyPayload(obsSync);
  }

  async function resetEncoderPolicy() {
    currentProfile = getDefaultEncoderProfile();
    lastClamped = [];
    await savePolicy(currentProfile);
    const obsSync = await pushPolicyToObs(currentProfile);
    return buildPolicyPayload(obsSync);
  }

  async function openLogin() {
    if (!ctx || !ctx.external || typeof ctx.external.open !== 'function') {
      return { ok: false, error: 'external-unavailable' };
    }
    try {
      await ctx.external.open(LOGIN_URL);
      return { ok: true };
    } catch (_) {
      return { ok: false, error: 'open-failed' };
    }
  }

  async function getStatus() {
    const activeLiveId = await resolveLiveId({});
    let userPath = memUserPath;
    if (!userPath) {
      try {
        userPath = extractUserPath(await kv.get(USER_PATH_KEY));
        if (userPath) memUserPath = userPath;
      } catch (_) {}
    }
    return {
      ok: true,
      site: 'whowatch',
      configured: true,
      siteLive: Boolean(activeLiveId),
      activeLiveId,
      liveUrl: activeLiveId ? ('https://whowatch.tv/viewer/' + activeLiveId) : '',
      userPath,
      lastTitle: memLastTitle,
      apiSupport: 'internal-api',
      mode: ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'live',
      profile: Object.assign({}, currentProfile),
      limits: ENCODER_LIMITS,
      defaults: getDefaultEncoderProfile(),
      obsParams: toObsMultiRtmpParams(currentProfile),
      clampedFields: lastClamped.slice(),
      webNotice: '映像送信とは別に、ふわっちWeb画面側の「配信する」操作も必要です。'
    };
  }

  async function isConfigured() {
    return true;
  }

  async function health() {
    return { ok: true, detail: 'policy-ready' };
  }

  function modeOf() {
    try {
      const m = ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'live';
      if (m === 'live' || m === 'shadow' || m === 'legacy') return m;
    } catch (_) {}
    return 'live';
  }

  async function resolveLiveId(meta) {
    const direct = meta && extractLiveId(meta.liveId);
    if (direct) return direct;
    if (memActiveLiveId) return memActiveLiveId;
    try {
      const stored = await kv.get(ACTIVE_LIVE_ID_KEY);
      const fromStore = validLiveId(stored);
      if (fromStore) {
        memActiveLiveId = fromStore;
        return fromStore;
      }
    } catch (_) {}
    let userPath = memUserPath;
    if (!userPath) {
      try {
        userPath = extractUserPath(await kv.get(USER_PATH_KEY));
        if (userPath) memUserPath = userPath;
      } catch (_) {}
    }
    if (userPath) {
      try {
        const res = await fetchActiveLiveId({ userPath, fetch: fetchFn });
        if (res && res.ok === true && res.liveId) {
          memActiveLiveId = res.liveId;
          try { await kv.set(ACTIVE_LIVE_ID_KEY, res.liveId); } catch (_) {}
          return res.liveId;
        }
      } catch (_) {}
    }
    return '';
  }

  async function setActiveLiveId(params) {
    const raw = params && params.liveId != null ? params.liveId : '';
    if (String(raw).trim() === '') {
      memActiveLiveId = '';
      try { await kv.set(ACTIVE_LIVE_ID_KEY, ''); } catch (_) {}
      return { ok: true, liveId: '', liveUrl: '' };
    }
    const id = extractLiveId(raw);
    if (!id) return { ok: false, error: 'invalid-live-id' };
    memActiveLiveId = id;
    try { await kv.set(ACTIVE_LIVE_ID_KEY, id); } catch (_) {}
    return { ok: true, liveId: id, liveUrl: 'https://whowatch.tv/viewer/' + id };
  }

  async function syncLiveId(params) {
    let savedPath = memUserPath;
    if (!savedPath) {
      try { savedPath = extractUserPath(await kv.get(USER_PATH_KEY)); } catch (_) {}
    }
    const inputPath = params && params.userPath != null ? extractUserPath(params.userPath) : savedPath;
    if (!inputPath) return { ok: false, error: 'invalid-user-path' };
    const res = await fetchActiveLiveId({ userPath: inputPath, fetch: fetchFn });
    if (!res || res.ok !== true) return res || { ok: false, error: 'sync-failed' };
    memUserPath = res.userPath;
    memActiveLiveId = res.liveId;
    try { await kv.set(USER_PATH_KEY, res.userPath); } catch (_) {}
    try { await kv.set(ACTIVE_LIVE_ID_KEY, res.liveId); } catch (_) {}
    return res;
  }

  async function readAuthSecrets() {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') {
      return { cookie: null, capture: null };
    }
    let cookie = null;
    let capture = null;
    try { cookie = await ctx.secrets.get(COOKIE_SECRET); } catch (_) {}
    try { capture = await ctx.secrets.get(CAPTURE_SECRET); } catch (_) {}
    return { cookie, capture };
  }

  async function updateMetadata(fields, meta) {
    const mode = modeOf();
    if (mode === 'legacy') return { ok: false, error: 'legacy-mode' };
    const title = fields && typeof fields.title === 'string' ? fields.title.trim() : '';
    const category = fields && typeof fields.category === 'string' ? fields.category.trim() : '';
    const telop = fields && typeof fields.telop === 'string' ? fields.telop : undefined;
    const gameTitleId = fields && fields.gameTitleId != null ? Number(fields.gameTitleId) : 0;
    const hasGame = Number.isInteger(gameTitleId) && gameTitleId > 0;
    if (!title && !category && telop === undefined && !hasGame) return { ok: false, error: 'needs-title-or-telop' };
    if (mode === 'shadow' || (meta && meta.dryRun === true)) {
      return { ok: true, dryRun: true, title, category, gameTitleId: hasGame ? gameTitleId : 0 };
    }
    let res = { ok: true };
    if (title || telop !== undefined || hasGame) {
      const liveId = await resolveLiveId(meta);
      if (!liveId) return { ok: false, error: 'not-live' };
      const auth = await readAuthSecrets();
      res = await updateLive({
        liveId,
        title,
        telop,
        gameTitleId: hasGame ? gameTitleId : undefined,
        gameTitleName: fields && typeof fields.gameTitleName === 'string' ? fields.gameTitleName : undefined,
        gameIsMiscellaneous: fields && fields.gameIsMiscellaneous === true,
        maxTitleLen: meta && Number.isInteger(meta.maxTitleLen) ? meta.maxTitleLen : undefined,
        cookie: auth.cookie,
        capture: auth.capture,
        fetch: fetchFn
      });
      if (res && res.ok === true && title) {
        memLastTitle = title;
        try { await kv.set(LAST_TITLE_KEY, title); } catch (_) {}
      }
      if (!res || res.ok !== true) return res;
    }
    if (category && ctx && ctx.peers && typeof ctx.peers.run === 'function') {
      try {
        const swRan = await ctx.peers.run('slot-whowatch', 'switchModeAndRestart', [{
          category,
          title: title || memLastTitle
        }]);
        const swVal = swRan && swRan.result === 'ok' ? swRan.value : null;
        if (swVal && typeof swVal === 'object') {
          if (swVal.liveId) {
            memActiveLiveId = String(swVal.liveId);
            try { await kv.set(ACTIVE_LIVE_ID_KEY, memActiveLiveId); } catch (_) {}
          }
          return Object.assign({}, res, { modeSwitch: swVal });
        }
      } catch (_) {}
    }
    return res;
  }

  async function updateGameTitle(params) {
    const opts = params && typeof params === 'object' ? params : {};
    const gameTitleId = Number(opts.gameTitleId);
    if (!Number.isInteger(gameTitleId) || gameTitleId <= 0) {
      return { ok: false, error: 'game-title-required' };
    }
    return updateMetadata(
      {
        gameTitleId,
        gameTitleName: typeof opts.gameTitleName === 'string' ? opts.gameTitleName : '',
        gameIsMiscellaneous: opts.gameIsMiscellaneous === true
      },
      { liveId: opts.liveId, dryRun: opts.dryRun }
    );
  }

  async function updateTitle(title, meta) {
    if (title && typeof title === 'object' && !Array.isArray(title)) {
      return updateMetadata(
        { title: title.title, telop: title.telop },
        { liveId: title.liveId, dryRun: title.dryRun, maxTitleLen: title.maxTitleLen }
      );
    }
    return updateMetadata({ title }, meta);
  }

  async function uploadSnapshot(params) {
    const mode = modeOf();
    if (mode === 'legacy') return { ok: false, error: 'legacy-mode' };
    if (mode === 'shadow') return { ok: true, dryRun: true };
    const opts = params && typeof params === 'object' ? params : {};
    const liveId = await resolveLiveId(opts);
    if (!liveId) return { ok: false, error: 'not-live' };
    const buf = Buffer.isBuffer(opts.imageBuffer)
      ? opts.imageBuffer
      : (typeof opts.imageBase64 === 'string' ? Buffer.from(opts.imageBase64, 'base64') : null);
    if (!buf || !buf.length) return { ok: false, error: 'invalid-image' };
    const auth = await readAuthSecrets();
    return apiUploadSnapshot({
      liveId,
      imageBuffer: buf,
      cookie: auth.cookie,
      capture: auth.capture,
      fetch: fetchFn
    });
  }

  async function sendComment(params) {
    const mode = modeOf();
    if (mode === 'legacy') return { ok: false, error: 'legacy-mode' };
    const opts = params && typeof params === 'object' ? params : {};
    const message = typeof opts.message === 'string' ? opts.message.trim() : '';
    if (!message) return { ok: false, error: 'empty-message' };
    if (mode === 'shadow') return { ok: true, dryRun: true };
    const liveId = await resolveLiveId(opts);
    if (!liveId) return { ok: false, error: 'not-live' };
    const auth = await readAuthSecrets();
    return apiSendComment({
      liveId,
      message,
      cookie: auth.cookie,
      capture: auth.capture,
      fetch: fetchFn
    });
  }

  async function load(pluginCtx) {
    ctx = pluginCtx || null;
    await loadStoredPolicy();
    try { memActiveLiveId = validLiveId(await kv.get(ACTIVE_LIVE_ID_KEY)); } catch (_) { memActiveLiveId = ''; }
    try { memUserPath = extractUserPath(await kv.get(USER_PATH_KEY)); } catch (_) { memUserPath = ''; }
    try {
      const savedTitle = await kv.get(LAST_TITLE_KEY);
      memLastTitle = typeof savedTitle === 'string' ? savedTitle.trim() : '';
    } catch (_) { memLastTitle = ''; }
  }

  function start() {}

  function stop() {}

  function destroy() {
    ctx = null;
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
    updateGameTitle,
    uploadSnapshot,
    sendComment,
    getStatus,
    getEncoderPolicy,
    getCapturedRequest,
    setEncoderPolicy,
    resetEncoderPolicy,
    setActiveLiveId,
    syncLiveId,
    openLogin,
    actions: {
      getStatus,
      getEncoderPolicy,
      getCapturedRequest,
      setEncoderPolicy,
      resetEncoderPolicy,
      setActiveLiveId,
      syncLiveId,
      updateTitle,
      updateGameTitle,
      uploadSnapshot,
      sendComment,
      openLogin
    }
  };
}

const singleton = createSiteWhowatch();
singleton.createSiteWhowatch = createSiteWhowatch;
singleton.ENCODER_LIMITS = ENCODER_LIMITS;
singleton.DEFAULT_ENCODER_PROFILE = DEFAULT_ENCODER_PROFILE;
singleton.clampEncoderProfile = clampEncoderProfile;
singleton.toObsMultiRtmpParams = toObsMultiRtmpParams;
module.exports = singleton;
