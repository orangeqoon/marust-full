'use strict';

/**
 * サイトのログイン（K3 で host/site-login.js・host/oauth-reauth.js から出した）。
 *  - 状態（none / keys-only / logged-in / expired / incomplete）・アプリの鍵の保存（client_id・client_secret・戻り先）・ブラウザでの結び直し。
 *  - 読み書きできる秘密は manifest で宣言した 4 つの OAuth（youtube・google・twitch・kick の .oauth）だけ。サイト用鍵は sites.setOAuthApp、カレンダー用は calendar.setOAuthApp（google.oauth 専用）。サイトの設定欄（<site>.config）と cookie・config の有無は核（host/core/site-config.js）。
 *  - ブラウザを開くのは核の口 ctx.external.open（https・manifest の external.hosts だけ）。戻りの待ち受けは自分の中（127.0.0.1 / localhost の一時的な待ち受け）。
 *  - API sites.loginStatus（read・ウィンドウだけ）・sites.setOAuthApp（サイト用）・calendar.setOAuthApp（Google カレンダー用）・auth.reauth（write・ウィンドウだけ）・auth.reauthStart / auth.reauthStatus。値は返さない。
 */

const { createSiteLogin, oauthState } = require('./lib/login');
const { createOauthReauth, SITES: OAUTH_APP_SITES } = require('./lib/oauth-reauth');
const { createOauthJobs } = require('./lib/oauth-jobs');

function token(value) {
  return typeof value === 'string' && /^[a-z0-9-]{1,40}$/.test(value) ? value : 'failed';
}

// 金庫の読み書きは宣言した 4 つの名前だけ。名前は書いたとおりに呼ぶ（試験が静的に見張る）
function readOauth(ctx, name) {
  if (name === 'youtube.oauth') return ctx.secrets.get('youtube.oauth');
  if (name === 'google.oauth') return ctx.secrets.get('google.oauth');
  if (name === 'twitch.oauth') return ctx.secrets.get('twitch.oauth');
  if (name === 'kick.oauth') return ctx.secrets.get('kick.oauth');
  return Promise.resolve({ ok: false, error: 'not-declared' });
}

function writeOauth(ctx, name, value) {
  if (name === 'youtube.oauth') return ctx.secrets.set('youtube.oauth', value);
  if (name === 'google.oauth') return ctx.secrets.set('google.oauth', value);
  if (name === 'twitch.oauth') return ctx.secrets.set('twitch.oauth', value);
  if (name === 'kick.oauth') return ctx.secrets.set('kick.oauth', value);
  return Promise.resolve({ ok: false, error: 'not-declared' });
}

const AUTO_REAUTH_SITES = new Set(['youtube']);
const AUTO_REAUTH_COOLDOWN_MS = 10 * 60 * 1000;

function createAutoReauthTrigger(deps) {
  const d = deps || {};
  const nowFn = typeof d.now === 'function' ? d.now : () => Date.now();
  const cooldownMs = Number.isFinite(d.cooldownMs) ? d.cooldownMs : AUTO_REAUTH_COOLDOWN_MS;
  const lastOpenedAt = new Map();

  function onCompleted(payload) {
    if (payload && payload.state === 'succeeded' && typeof payload.site === 'string') {
      lastOpenedAt.delete(payload.site);
    }
  }

  function onTrouble(payload, isLive, startJob, logger) {
    if (!isLive || !payload || typeof payload !== 'object') return false;
    if (payload.kind !== 'login-expired') return false;
    const site = typeof payload.site === 'string' ? payload.site : '';
    if (!AUTO_REAUTH_SITES.has(site)) return false;
    const t = nowFn();
    const prev = lastOpenedAt.get(site) || 0;
    if (prev > 0 && t - prev < cooldownMs) return false;
    const started = startJob(site);
    if (!started || started.ok !== true) return false;
    lastOpenedAt.set(site, t);
    if (typeof logger === 'function') {
      try { logger('info', 'auto-reauth: ' + site); } catch (_) {}
    }
    return true;
  }

  function reset() { lastOpenedAt.clear(); }

  return { onCompleted, onTrouble, reset };
}

let activeCtx = null;
let activeJobs = null;
let activeAutoTrigger = null;
let stopped = false;

module.exports = {
  _createAutoReauthTrigger: createAutoReauthTrigger,
  load(ctx) {
    activeCtx = ctx;
    stopped = false;
    activeAutoTrigger = createAutoReauthTrigger();
    const login = createSiteLogin({
      secrets: {
        get: (name) => readOauth(ctx, name),
        set: (name, value) => writeOauth(ctx, name, value)
      },
      loginFacts: () => ctx.api.call('sites.loginFacts', {}),
      // サイトのプラグインの loginNeeds（種類の言葉だけ）。ctx.peers 経由。答えられなければ null
      needs: async (siteId) => {
        const ran = await ctx.peers.run('site-' + siteId, 'loginNeeds', []);
        return ran && ran.result === 'ok' ? ran.value : null;
      }
    });
    // oauth-reauth は金庫を { get({ name }), set(name, value) } の形で受ける。ここでは宣言した名前だけの ctx.secrets へつなぐ
    const reauth = createOauthReauth({
      secrets: {
        get: (request) => readOauth(ctx, request && request.name),
        set: (name, value) => writeOauth(ctx, name, value)
      },
      openExternal: (url) => ctx.external.open(url)
    });
    const bus = ctx.bus;
    let calendarStatusCache = null;
    let calendarStatusAt = 0;
    const oauthJobs = createOauthJobs({
      reauth: reauth,
      sites: OAUTH_APP_SITES,
      publish: (name, payload) => {
        calendarStatusCache = null;
        if (name === 'auth.reauthCompleted' && activeAutoTrigger) activeAutoTrigger.onCompleted(payload);
        return bus && typeof bus.publish === 'function' ? bus.publish(name, payload, {}) : 0;
      }
    });
    activeJobs = oauthJobs;
    ctx.api.register('auth.calendarStatus', async () => {
      if (calendarStatusCache && Date.now() - calendarStatusAt < 60000) return calendarStatusCache;
      const got = await readOauth(ctx, 'google.oauth');
      let doc = null;
      if (got && got.ok === true && typeof got.value === 'string') { try { doc = JSON.parse(got.value); } catch (_) {} }
      const result = got && got.ok === false && got.error !== 'not-found' ? { ok: false, error: 'unavailable' } : { ok: true, state: oauthState(doc, Date.now()) };
      calendarStatusCache = result; calendarStatusAt = Date.now(); return result;
    }, { access: 'read', windowOnly: true, description: 'Google カレンダー認証の状態だけを返す（秘密値なし）', params: {} });
    ctx.api.register('sites.loginStatus', () => login.status(), {
      access: 'read',
      windowOnly: true,
      description: 'サイトごとのログイン状態（none / keys-only / logged-in / expired / incomplete）と、足りない物（need / how）、拡張のペアリング有無を返す。値は返さない',
      params: {}
    });
    ctx.api.register('sites.setOAuthApp', (params) => login.setOAuthApp(params), {
      access: 'write',
      windowOnly: true,
      description: 'YouTube・Twitch・Kick 用の鍵を各サイトの金庫へ保存（google.oauth には書かない）。値は返さない',
      params: {
        site: { type: 'string', required: true, max: 16, enum: ['youtube', 'twitch', 'kick'], error: 'unknown-site' },
        clientId: { type: 'string', required: true, max: 2000, typeError: 'bad-client-id', lengthError: 'bad-client-id' },
        clientSecret: { type: 'string', required: true, max: 2000, typeError: 'bad-client-secret', lengthError: 'bad-client-secret' },
        redirectUri: { type: 'string', required: false, max: 200, typeError: 'bad-redirect', lengthError: 'bad-redirect' }
      }
    });
    ctx.api.register('calendar.setOAuthApp', (params) => login.setCalendarOAuthApp(params), {
      access: 'write',
      windowOnly: true,
      description: 'Google カレンダー専用の鍵を google.oauth へ保存（サイト用の金庫には書かない）。値は返さない',
      params: {
        clientId: { type: 'string', required: true, max: 2000, typeError: 'bad-client-id', lengthError: 'bad-client-id' },
        clientSecret: { type: 'string', required: true, max: 2000, typeError: 'bad-client-secret', lengthError: 'bad-client-secret' },
        redirectUri: { type: 'string', required: false, max: 200, typeError: 'bad-redirect', lengthError: 'bad-redirect' }
      }
    });
    ctx.api.register('auth.reauth', (params) => oauthJobs.run(params.site).then(
      (result) => result,
      (err) => {
        const code = token(err && err.code);
        try { ctx.logger.warn('auth.reauth ' + params.site + ' failed: ' + code); } catch (_) { /* 記録できなくても答えは返す */ }
        return { ok: false, error: code };
      }
    ), {
      access: 'write',
      windowOnly: true,
      description: 'YouTube・Twitch・Kickの認証をブラウザで結び直す。値は返さない',
      params: {
        site: { type: 'string', required: true, max: 16, enum: Object.keys(OAUTH_APP_SITES), error: 'unknown-site' }
      }
    });
    ctx.api.register('auth.reauthStart', (params) => oauthJobs.start(params.site), {
      access: 'write',
      windowOnly: true,
      description: 'YouTube・Google カレンダー・Twitch・Kickの認証を受け付け、すぐにジョブ番号を返す。値は返さない',
      params: {
        site: { type: 'string', required: true, max: 16, enum: Object.keys(OAUTH_APP_SITES), error: 'unknown-site' }
      }
    });
    ctx.api.register('auth.reauthStatus', (params) => oauthJobs.status(params), {
      access: 'read',
      windowOnly: true,
      description: '受け付けた認証ジョブの状態（pending / succeeded / failed）を返す。トークン・URL・鍵の値は返さない',
      params: {
        jobId: { type: 'string', required: false, max: 80, emptyError: 'bad-job-id', typeError: 'bad-job-id', lengthError: 'bad-job-id' },
        site: { type: 'string', required: false, max: 16, enum: Object.keys(OAUTH_APP_SITES), error: 'unknown-site' }
      }
    });
  },
  start() { stopped = false; },
  stop() { stopped = true; },
  destroy() {
    stopped = true;
    if (activeAutoTrigger) activeAutoTrigger.reset();
    activeAutoTrigger = null;
    activeJobs = null;
    activeCtx = null;
  },
  onEvent(name, payload) {
    if (stopped || !activeAutoTrigger || !activeJobs || !activeCtx) return;
    if (name !== 'site.trouble') return;
    let mode = 'legacy';
    try { mode = typeof activeCtx.mode === 'function' ? activeCtx.mode() : 'legacy'; } catch (_) { mode = 'legacy'; }
    activeAutoTrigger.onTrouble(payload, mode === 'live', (site) => activeJobs.start(site), activeCtx.logger);
  },
  health() { return { ok: true }; }
};
