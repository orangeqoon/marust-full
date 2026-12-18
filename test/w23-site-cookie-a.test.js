'use strict';
const { requirePlugin } = require('./_plugins');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const qs = require('querystring');
const vm = require('vm');

global.fetch = async function blockedFetch() {
  throw new Error('real fetch blocked');
};

const { createRegistry } = require('../host/layer1/plugin-registry');
const twitcastingMod = requirePlugin('site-twitcasting');
const niconicoMod = require('./_plugins').requirePlugin('site-niconico');
const fc2Mod = requirePlugin('site-fc2');

const ROOT = path.join(__dirname, '..');
const NOW = new Date('2026-10-04T03:04:05.000Z');
const COOKIE = 'cookie-value-w23';
const ACCESS = 'access-token-w23';
const CLIENT_SECRET = 'client-secret-w23';
const CSRF = 'csrf-value-w23';
const CSRF_COOKIE = 'csrf-from-cookie-w23';
const SESSION = 'session-value-w23';
const LOGIN = '0123456789abcdef0123456789abcdef';
const TITLE = '今夜の題名';

let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function header(init, name) {
  const headers = init && init.headers ? init.headers : {};
  const wanted = name.toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i].toLowerCase() === wanted) return headers[keys[i]];
  }
  return undefined;
}

function jsonRes(status, body, extra) {
  const text = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const info = extra || {};
  return {
    status: status,
    url: info.url || '',
    async text() { return text; }
  };
}

function redirectRes(location) {
  return {
    status: 302,
    url: '',
    headers: { location: location },
    async text() { return 'go ' + location; }
  };
}

function recorder(handler) {
  const calls = [];
  async function fetch(url, init) {
    const entry = { url: String(url), init: init || {} };
    calls.push(entry);
    const parsed = new URL(entry.url);
    if (parsed.username || parsed.password) throw new Error('userinfo');
    return handler(parsed, entry);
  }
  return { fetch: fetch, calls: calls };
}

function ctxFor(mode, secrets, logs) {
  const bag = secrets || {};
  const seen = [];
  return {
    seen: seen,
    id: 'site',
    mode() { return mode; },
    logger(level, message) { logs.push(String(level) + ' ' + String(message)); },
    secrets: {
      get(name) {
        seen.push(name);
        if (!Object.prototype.hasOwnProperty.call(bag, name) || bag[name] == null) {
          return Promise.resolve({ ok: false, error: 'unavailable' });
        }
        return Promise.resolve({ ok: true, value: bag[name] });
      }
    }
  };
}

function assertNoLeak(label, blob, secrets) {
  for (let i = 0; i < secrets.length; i += 1) {
    assert.strictEqual(blob.indexOf(secrets[i]), -1, label + ' leaked ' + i);
  }
}

function publicBlob(logs, result, status) {
  return logs.join('\n') + '\n' + JSON.stringify(result) + '\n' + JSON.stringify(status);
}

async function load(site, ctx) {
  site.load(ctx);
  return site;
}

function twitcastingSecrets(extra) {
  const secrets = {
    'cookies.twitcasting-main': JSON.stringify({ tc_ss: COOKIE, tc_token: CSRF_COOKIE }),
    'twitcasting.config': JSON.stringify({ access_token: ACCESS, client_secret: CLIENT_SECRET }),
    'capture.twitcasting-main.page': JSON.stringify({
      csrf_token: CSRF,
      user_id: 'from-page',
      page_url: 'https://twitcasting.tv/from-page'
    })
  };
  return Object.assign(secrets, extra || {});
}

function niconicoSecrets(session) {
  return { 'cookies.niconico-main': JSON.stringify({ user_session: session || SESSION }) };
}

function fc2Current() {
  return {
    status: 1,
    data: {
      info: '説明文&残す',
      adultFlg: 1,
      tweetFlg: 0,
      recordFlg: 0,
      embedFlg: 0,
      image: 'pic.jpg',
      feeSetting: 4,
      secretNote: COOKIE
    }
  };
}

function fc2Page() {
  return '<html><script>loginToken: \'' + LOGIN + '\';</script></html>';
}

function fc2Secrets(extra) {
  const secrets = {
    'cookies.fc2-main': JSON.stringify({ PHPSESSID: COOKIE }),
    'fc2.config': JSON.stringify({ channel_id: '555' }),
    'capture.fc2-main.page': JSON.stringify({ page_url: 'https://live.fc2.com/777/' }),
    'capture.fc2-main.fc2-http': JSON.stringify({ body: 'streamid=666&title=old' })
  };
  return Object.assign(secrets, extra || {});
}

async function main() {
  await test('manifests are v2 site plugins and v1 wrappers stay put', async () => {
    const rows = [
      ['site-twitcasting', 'ツイキャス', ['cookies.twitcasting-main', 'twitcasting.config', 'capture.twitcasting-main.page']],
      ['site-niconico', 'ニコ生', ['cookies.niconico-main']],
      ['site-fc2', 'FC2', ['cookies.fc2-main', 'fc2.config', 'capture.fc2-main.page', 'capture.fc2-main.fc2-http']]
    ];
    for (let i = 0; i < rows.length; i += 1) {
      const manifest = require('./_plugins').roleManifest(rows[i][0]);
      assert.strictEqual(manifest.id, rows[i][0]);
      assert.strictEqual(manifest.name, rows[i][1]);
      assert.strictEqual(manifest.manifestVersion, 2);
      assert.strictEqual(manifest.runtime, 'inproc');
      assert.strictEqual(manifest.kind, manifest.siteId ? 'integration' : 'site'); // サイトの形（plugins/sites/。R16）は integration
      assert.deepStrictEqual(manifest.provides, ['stream.site@1', 'ui.panel@1']);
      assert.strictEqual(manifest.defaultMode, 'legacy');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(manifest, 'fanout'), false);
      assert.deepStrictEqual(manifest.secrets, rows[i][2]);
      assert.strictEqual(manifest.actions.getStatus, 'read');
      const source = fs.readFileSync(require('./_plugins').mainFileOf(rows[i][0]), 'utf8');
      assert.ok(source.includes("redirect = 'manual'"));
      assert.strictEqual(source.indexOf('13089618'), -1);
      assert.strictEqual(source.indexOf('NeonTimerApp'), -1);
      assert.strictEqual(source.indexOf('readFile'), -1);
      assert.strictEqual(source.indexOf('https.request'), -1);
    }
    for (const id of ['twitcasting', 'niconico', 'fc2']) {
      const source = fs.readFileSync(path.join(ROOT, 'plugins-author', id, 'index.js'), 'utf8');
      assert.ok(source.includes('NeonTimerApp/' + id));
      assert.strictEqual(source.indexOf('updateMetadata'), -1);
    }
  });

  await test('registry accepts the three plugins and legacy does not read secrets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w23-'));
    let hits = 0;
    try {
      const builtin = path.join(dir, 'plugins');
      fs.mkdirSync(builtin);
      for (const id of ['site-twitcasting', 'site-niconico', 'site-fc2']) {
        require('./_plugins').copyPlugin(id, builtin);
      }
      const registry = createRegistry({
        core: { STATE_DIR: path.join(dir, 'state') },
        appRoot: dir,
        builtinRoot: builtin,
        externalRoot: path.join(dir, 'external'),
        modeFor() { return 'legacy'; },
        logger() {},
        secrets: {
          get() {
            hits += 1;
            return Promise.resolve({ ok: true, value: COOKIE });
          }
        }
      });
      await registry.loadAll();
      // サイトの形のフォルダは sink・slot の役目もまとめて動かす。ここでは site- だけ数える。
      const running = registry.getRunning().filter((rec) => /^site-/.test(rec.id));
      assert.strictEqual(running.length, 3);
      for (let i = 0; i < running.length; i += 1) {
        assert.strictEqual(running[i].status, 'running');
        assert.strictEqual(await running[i].instance.isConfigured(), false);
        const status = await running[i].instance.getStatus();
        assert.strictEqual(status.configured, false);
        assert.strictEqual(JSON.stringify(status).indexOf(COOKIE), -1);
      }
      assert.strictEqual(hits, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('twitcasting sends subtitle, verify, and the main title like NeonTimer', async () => {
    const logs = [];
    const bag = recorder((parsed) => {
      const key = parsed.hostname + parsed.pathname;
      if (key === 'apiv2.twitcasting.tv/movies/subtitle') return jsonRes(200, {});
      if (key === 'apiv2.twitcasting.tv/verify_credentials') {
        return jsonRes(200, { user: { last_movie_id: 999, screen_id: 'caster', id: '42', note: COOKIE } });
      }
      if (key === 'twitcasting.tv/api/v1/movies/999') return jsonRes(200, 'saved ' + COOKIE);
      throw new Error('unexpected ' + key);
    });
    const ctx = ctxFor('live', twitcastingSecrets(), logs);
    const site = await load(twitcastingMod.createSiteTwitcasting({ fetch: bag.fetch, now: () => NOW }), ctx);
    assert.strictEqual(await site.isConfigured(), true);
    const result = await site.updateMetadata({ title: TITLE, category: 'Games' }, {});
    assert.deepStrictEqual(result, { ok: true });
    assert.strictEqual(bag.calls.length, 3);
    const subtitle = bag.calls[0];
    const verify = bag.calls[1];
    const main = bag.calls[2];
    assert.strictEqual(subtitle.url, 'https://apiv2.twitcasting.tv/movies/subtitle');
    assert.strictEqual(subtitle.init.method, 'POST');
    assert.strictEqual(subtitle.init.redirect, 'manual');
    assert.strictEqual(header(subtitle.init, 'Accept'), 'application/json');
    assert.strictEqual(header(subtitle.init, 'X-Api-Version'), '2.0');
    assert.strictEqual(header(subtitle.init, 'Authorization'), 'Bearer ' + ACCESS);
    assert.strictEqual(header(subtitle.init, 'Content-Type'), 'application/json');
    assert.strictEqual(header(subtitle.init, 'Cookie'), undefined);
    assert.deepStrictEqual(JSON.parse(subtitle.init.body), { subtitle: TITLE });
    assert.strictEqual(subtitle.init.body.indexOf('Games'), -1);
    assert.strictEqual(verify.url, 'https://apiv2.twitcasting.tv/verify_credentials');
    assert.strictEqual(verify.init.method, 'GET');
    assert.strictEqual(verify.init.redirect, 'manual');
    assert.strictEqual(header(verify.init, 'Authorization'), 'Bearer ' + ACCESS);
    assert.strictEqual(header(verify.init, 'Cookie'), undefined);
    assert.strictEqual(verify.init.body, undefined);
    assert.strictEqual(main.url, 'https://twitcasting.tv/api/v1/movies/999');
    assert.strictEqual(main.init.method, 'POST');
    assert.strictEqual(main.init.redirect, 'manual');
    assert.strictEqual(header(main.init, 'Content-Type'), 'application/x-www-form-urlencoded');
    assert.strictEqual(header(main.init, 'Cookie'), 'tc_ss=' + COOKIE + '; tc_token=' + CSRF_COOKIE);
    assert.strictEqual(header(main.init, 'X-Requested-With'), 'XMLHttpRequest');
    assert.strictEqual(header(main.init, 'Referer'), 'https://twitcasting.tv/caster');
    assert.strictEqual(header(main.init, 'Origin'), 'https://twitcasting.tv');
    assert.strictEqual(header(main.init, 'User-Agent'), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');
    assert.strictEqual(header(main.init, 'X-TC-Token'), CSRF);
    assert.strictEqual(header(main.init, 'Authorization'), undefined);
    assert.strictEqual(main.init.body, 'title=' + encodeURIComponent(TITLE));
    const status = await site.getStatus();
    assert.strictEqual(status.configured, true);
    assert.strictEqual(status.result, 'ok');
    assert.strictEqual(status.at, NOW.toISOString());
    assert.strictEqual(status.live, true);
    assert.strictEqual(status.title, TITLE);
    assert.strictEqual(status.category, '');
    const dumped = JSON.stringify(bag.calls);
    assert.strictEqual(dumped.indexOf(CLIENT_SECRET), -1);
    assert.strictEqual(dumped.indexOf('evil.example'), -1);
    assertNoLeak('twitcasting public', publicBlob(logs, result, status), [COOKIE, ACCESS, CLIENT_SECRET, CSRF, CSRF_COOKIE]);
    assert.ok(logs.some((line) => line.indexOf('updated') !== -1));
  });

  await test('twitcasting csrf falls back to the cookie and the wrapper', async () => {
    const logs = [];
    const bag = recorder((parsed) => {
      if (parsed.pathname === '/movies/subtitle') return jsonRes(200, {});
      if (parsed.pathname === '/verify_credentials') return jsonRes(200, { user: { last_movie_id: '15', id: 7 } });
      return jsonRes(200, 'ok');
    });
    const secrets = twitcastingSecrets({ 'capture.twitcasting-main.page': null });
    const ctx = ctxFor('live', secrets, logs);
    const site = await load(twitcastingMod.createSiteTwitcasting({ fetch: bag.fetch, now: () => NOW }), ctx);
    assert.deepStrictEqual(await site.updateTitle(TITLE, {}), { ok: true });
    assert.strictEqual(header(bag.calls[2].init, 'X-TC-Token'), CSRF_COOKIE);
    assert.strictEqual(header(bag.calls[2].init, 'Referer'), 'https://twitcasting.tv/7');

    const wrapped = recorder((parsed) => {
      if (parsed.pathname === '/movies/subtitle') return jsonRes(200, {});
      if (parsed.pathname === '/verify_credentials') return jsonRes(200, { user: { last_movie_id: '15' } });
      return jsonRes(200, 'ok');
    });
    const wrapSecrets = {
      'cookies.twitcasting-main': JSON.stringify({ cookies: { tc_ss: COOKIE }, csrf_token: 'wrap-csrf-w23', user_id: 'wrapuser' }),
      'twitcasting.config': JSON.stringify({ access_token: ACCESS }),
      'capture.twitcasting-main.page': null
    };
    const wrapCtx = ctxFor('live', wrapSecrets, []);
    const wrapSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: wrapped.fetch, now: () => NOW }), wrapCtx);
    assert.deepStrictEqual(await wrapSite.updateMetadata({ title: TITLE }, {}), { ok: true });
    assert.strictEqual(header(wrapped.calls[2].init, 'X-TC-Token'), 'wrap-csrf-w23');
    assert.strictEqual(header(wrapped.calls[2].init, 'Referer'), 'https://twitcasting.tv/wrapuser');
    assert.strictEqual(header(wrapped.calls[2].init, 'Cookie'), 'tc_ss=' + COOKIE);
  });

  await test('twitcasting stays inside without cookies, on dryRun, in shadow, and on redirect', async () => {
    const logs = [];
    const bag = recorder(() => {
      throw new Error('should not be called');
    });
    const missing = twitcastingSecrets({ 'cookies.twitcasting-main': null });
    const ctx = ctxFor('live', missing, logs);
    const site = await load(twitcastingMod.createSiteTwitcasting({ fetch: bag.fetch, now: () => NOW }), ctx);
    assert.strictEqual(await site.isConfigured(), false);
    assert.deepStrictEqual(await site.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-configured' });
    assert.deepStrictEqual(bag.calls, []);

    const dryLogs = [];
    const dry = recorder(() => { throw new Error('dry'); });
    const dryCtx = ctxFor('live', twitcastingSecrets(), dryLogs);
    const drySite = await load(twitcastingMod.createSiteTwitcasting({ fetch: dry.fetch, now: () => NOW }), dryCtx);
    assert.deepStrictEqual(await drySite.updateMetadata({ title: TITLE }, { dryRun: true }), { ok: true, dryRun: true });
    assert.deepStrictEqual(dry.calls, []);
    assertNoLeak('dry', dryLogs.join('\n'), [COOKIE, ACCESS, CSRF]);

    const shadow = recorder(() => { throw new Error('shadow'); });
    const shadowCtx = ctxFor('shadow', twitcastingSecrets(), []);
    const shadowSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: shadow.fetch, now: () => NOW }), shadowCtx);
    assert.deepStrictEqual(await shadowSite.updateTitle(TITLE, {}), { ok: true, dryRun: true });
    assert.deepStrictEqual(shadow.calls, []);

    const legacyGets = [];
    const legacyCtx = ctxFor('legacy', twitcastingSecrets(), []);
    const legacySite = await load(twitcastingMod.createSiteTwitcasting({
      fetch: async () => { throw new Error('legacy'); },
      now: () => NOW
    }), legacyCtx);
    const originalGet = legacyCtx.secrets.get;
    legacyCtx.secrets.get = (name) => {
      legacyGets.push(name);
      return originalGet(name);
    };
    assert.strictEqual(await legacySite.isConfigured(), false);
    assert.deepStrictEqual(await legacySite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'legacy' });
    assert.deepStrictEqual(legacyGets, []);

    const redirected = recorder((parsed) => {
      if (parsed.pathname === '/movies/subtitle') return redirectRes('https://evil.example/steal');
      throw new Error('followed ' + parsed.href);
    });
    const redCtx = ctxFor('live', twitcastingSecrets(), []);
    const redSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: redirected.fetch, now: () => NOW }), redCtx);
    assert.deepStrictEqual(await redSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'redirect' });
    assert.strictEqual(redirected.calls.length, 1);
    assert.strictEqual(redirected.calls[0].url.indexOf('evil.example'), -1);

    const crossed = recorder(() => jsonRes(200, { user: { last_movie_id: '1', screen_id: 'caster' } }, { url: 'https://evil.example/landed' }));
    const crossCtx = ctxFor('live', twitcastingSecrets(), []);
    const crossSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: crossed.fetch, now: () => NOW }), crossCtx);
    assert.deepStrictEqual(await crossSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'redirect' });
    assert.strictEqual(crossed.calls.length, 1);

    const odd = recorder((parsed) => {
      if (parsed.pathname === '/movies/subtitle') return jsonRes(200, {});
      if (parsed.pathname === '/verify_credentials') return jsonRes(200, { user: { last_movie_id: '../x', screen_id: 'a/b' } });
      throw new Error('web ' + parsed.href);
    });
    const oddCtx = ctxFor('live', twitcastingSecrets({ 'capture.twitcasting-main.page': null }), []);
    const oddSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: odd.fetch, now: () => NOW }), oddCtx);
    assert.deepStrictEqual(await oddSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-live' });
    assert.strictEqual(odd.calls.length, 2);

    // ライブ中の枠が無いとテロップの API は 404 → 枠なし（not-live）として扱う。それ以外の失敗は http のまま。
    const idleTc = recorder(() => jsonRes(404, {}));
    const idleTcSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: idleTc.fetch, now: () => NOW }), ctxFor('live', twitcastingSecrets(), []));
    assert.deepStrictEqual(await idleTcSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-live' });
    const brokenTc = recorder(() => jsonRes(500, {}));
    const brokenTcSite = await load(twitcastingMod.createSiteTwitcasting({ fetch: brokenTc.fetch, now: () => NOW }), ctxFor('live', twitcastingSecrets(), []));
    assert.deepStrictEqual(await brokenTcSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'http' });
  });

  await test('niconico patches the current program with the session header', async () => {
    const logs = [];
    const bag = recorder((parsed) => {
      if (parsed.pathname === '/unama/api/v2/programs/latest') {
        return jsonRes(200, { data: { id: 'lv321', note: COOKIE } });
      }
      if (parsed.pathname === '/unama/api/v2/programs/lv321') return jsonRes(200, { meta: { status: 200 } });
      throw new Error('unexpected ' + parsed.pathname);
    });
    const ctx = ctxFor('live', niconicoSecrets(), logs);
    const site = await load(niconicoMod.createSiteNiconico({ fetch: bag.fetch, now: () => NOW }), ctx);
    assert.strictEqual(await site.isConfigured(), true);
    const result = await site.updateMetadata({ title: TITLE, category: 'Games' }, {});
    assert.deepStrictEqual(result, { ok: true, verified: false });
    assert.strictEqual(bag.calls.length, 3);
    const latest = bag.calls[0];
    const patch = bag.calls[1];
    assert.strictEqual(latest.url, 'https://live2.nicovideo.jp/unama/api/v2/programs/latest');
    assert.strictEqual(latest.init.method, 'GET');
    assert.strictEqual(latest.init.redirect, 'manual');
    assert.strictEqual(header(latest.init, 'Accept'), 'application/json');
    assert.strictEqual(header(latest.init, 'X-niconico-session'), SESSION);
    assert.strictEqual(header(latest.init, 'User-Agent'), 'Mozilla/5.0');
    assert.strictEqual(header(latest.init, 'Content-Type'), undefined);
    assert.strictEqual(header(latest.init, 'Cookie'), undefined);
    assert.strictEqual(patch.url, 'https://live2.nicovideo.jp/unama/api/v2/programs/lv321');
    assert.strictEqual(patch.init.method, 'PATCH');
    assert.strictEqual(patch.init.redirect, 'manual');
    assert.strictEqual(header(patch.init, 'X-niconico-session'), SESSION);
    assert.strictEqual(header(patch.init, 'Content-Type'), 'application/json');
    assert.deepStrictEqual(JSON.parse(patch.init.body), { title: TITLE });
    assert.strictEqual(patch.init.body.indexOf('Games'), -1);
    const status = await site.getStatus();
    assert.strictEqual(status.live, true);
    assert.strictEqual(status.title, TITLE);
    assertNoLeak('niconico public', publicBlob(logs, result, status), [SESSION, COOKIE]);

    const wrapped = recorder((parsed) => {
      if (parsed.pathname.endsWith('/latest')) return jsonRes(200, { data: { id: 88 } });
      return jsonRes(200, {});
    });
    const wrapCtx = ctxFor('live', {
      'cookies.niconico-main': JSON.stringify({ cookies: { user_session: SESSION }, csrf_token: CSRF })
    }, []);
    const wrapSite = await load(niconicoMod.createSiteNiconico({ fetch: wrapped.fetch, now: () => NOW }), wrapCtx);
    assert.deepStrictEqual(await wrapSite.updateMetadata({ title: TITLE }, {}), { ok: true, verified: false });
    assert.strictEqual(wrapped.calls[1].url, 'https://live2.nicovideo.jp/unama/api/v2/programs/88');
    assert.strictEqual(header(wrapped.calls[1].init, 'X-niconico-session'), SESSION);
  });

  await test('niconico checks the saved title after update', async () => {
    for (const [current, expected] of [[TITLE, true], ['old-title', false]]) {
      const bag = recorder((parsed, init) => {
        if (parsed.pathname.endsWith('/latest')) return jsonRes(200, { data: { id: 'lv321' } });
        if (init.method === 'PATCH') return jsonRes(200, {});
        return jsonRes(200, { data: { title: current } });
      });
      const site = await load(niconicoMod.createSiteNiconico({ fetch: bag.fetch }), ctxFor('live', niconicoSecrets(), []));
      assert.deepStrictEqual(await site.updateMetadata({ title: TITLE }, {}), expected ? { ok: true, verified: true } : { ok: false, error: 'title-not-reflected' });
    }
  });

  await test('niconico does not go out without a session, on dryRun, or after a redirect', async () => {
    const bag = recorder(() => { throw new Error('out'); });
    const ctx = ctxFor('live', { 'cookies.niconico-main': JSON.stringify({ other: COOKIE }) }, []);
    const site = await load(niconicoMod.createSiteNiconico({ fetch: bag.fetch, now: () => NOW }), ctx);
    assert.strictEqual(await site.isConfigured(), false);
    assert.deepStrictEqual(await site.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-configured' });
    assert.deepStrictEqual(bag.calls, []);

    const dry = recorder(() => { throw new Error('dry'); });
    const dryCtx = ctxFor('live', niconicoSecrets(), []);
    const drySite = await load(niconicoMod.createSiteNiconico({ fetch: dry.fetch, now: () => NOW }), dryCtx);
    assert.deepStrictEqual(await drySite.updateTitle(TITLE, { dryRun: true }), { ok: true, dryRun: true });
    assert.deepStrictEqual(dry.calls, []);

    const idle = recorder((parsed) => {
      assert.strictEqual(parsed.pathname, '/unama/api/v2/programs/latest');
      return jsonRes(200, { data: { note: 'offline' } });
    });
    const idleCtx = ctxFor('live', niconicoSecrets(), []);
    const idleSite = await load(niconicoMod.createSiteNiconico({ fetch: idle.fetch, now: () => NOW }), idleCtx);
    assert.deepStrictEqual(await idleSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-live' });
    assert.strictEqual(idle.calls.length, 1);
    assert.strictEqual((await idleSite.getStatus()).live, false);

    const badId = recorder(() => jsonRes(200, { data: { id: '../evil' } }));
    const badCtx = ctxFor('live', niconicoSecrets(), []);
    const badSite = await load(niconicoMod.createSiteNiconico({ fetch: badId.fetch, now: () => NOW }), badCtx);
    assert.deepStrictEqual(await badSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-live' });
    assert.strictEqual(badId.calls.length, 1);

    const redirected = recorder(() => redirectRes('https://evil.example/nico'));
    const redCtx = ctxFor('live', niconicoSecrets(), []);
    const redSite = await load(niconicoMod.createSiteNiconico({ fetch: redirected.fetch, now: () => NOW }), redCtx);
    assert.deepStrictEqual(await redSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'redirect' });
    assert.strictEqual(redirected.calls.length, 1);
    assert.strictEqual(JSON.stringify(redirected.calls).indexOf('evil.example'), -1);
  });

  await test('fc2 keeps every setting except the title', async () => {
    const logs = [];
    const bag = recorder((parsed, entry) => {
      if (parsed.pathname === '/api/channelEdit.php' && entry.init.body && entry.init.body.indexOf('mode=get') === 0) {
        return jsonRes(200, fc2Current());
      }
      if (parsed.pathname === '/555/') return jsonRes(200, fc2Page());
      if (parsed.pathname === '/api/channelEdit.php') return jsonRes(200, { status: 2, echo: COOKIE });
      throw new Error('unexpected ' + parsed.pathname);
    });
    const ctx = ctxFor('live', fc2Secrets(), logs);
    const site = await load(fc2Mod.createSiteFc2({ fetch: bag.fetch, now: () => NOW }), ctx);
    assert.strictEqual(await site.isConfigured(), true);
    const result = await site.updateMetadata({ title: TITLE, category: 'Games' }, {});
    assert.deepStrictEqual(result, { ok: true });
    assert.strictEqual(bag.calls.length, 3);
    const get = bag.calls[0];
    const page = bag.calls[1];
    const set = bag.calls[2];
    assert.strictEqual(get.url, 'https://live.fc2.com/api/channelEdit.php');
    assert.strictEqual(get.init.method, 'POST');
    assert.strictEqual(get.init.redirect, 'manual');
    assert.strictEqual(header(get.init, 'Content-Type'), 'application/x-www-form-urlencoded; charset=UTF-8');
    assert.strictEqual(header(get.init, 'X-Requested-With'), 'XMLHttpRequest');
    assert.strictEqual(header(get.init, 'Cookie'), 'PHPSESSID=' + COOKIE);
    assert.strictEqual(header(get.init, 'Origin'), 'https://live.fc2.com');
    assert.strictEqual(header(get.init, 'Referer'), 'https://live.fc2.com/555/');
    assert.strictEqual(header(get.init, 'User-Agent'), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
    assert.deepStrictEqual(Object.assign({}, qs.parse(get.init.body)), { mode: 'get', streamid: '555', type: 'json' });
    assert.strictEqual(page.url, 'https://live.fc2.com/555/');
    assert.strictEqual(page.init.method, 'GET');
    assert.strictEqual(page.init.redirect, 'manual');
    assert.strictEqual(header(page.init, 'Cookie'), 'PHPSESSID=' + COOKIE);
    assert.strictEqual(header(page.init, 'User-Agent'), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
    assert.strictEqual(header(page.init, 'Content-Type'), undefined);
    assert.strictEqual(set.url, 'https://live.fc2.com/api/channelEdit.php');
    assert.strictEqual(set.init.redirect, 'manual');
    const sent = Object.assign({}, qs.parse(set.init.body));
    assert.deepStrictEqual(sent, {
      mode: 'set',
      type: 'json',
      streamid: '555',
      title: TITLE,
      info: '説明文&残す',
      adultflg: '1',
      tweetflg: '0',
      tfollowflg: '0',
      loginonly: '0',
      giftlimit: '0',
      image: 'pic.jpg',
      feeflg: '0',
      recordflg: '0',
      embedflg: '0',
      feesetting: '4',
      stereo3d: '0',
      mapping: '0',
      horizontalview: '0',
      token: LOGIN
    });
    assert.strictEqual(set.init.body.indexOf('Games'), -1);
    assert.strictEqual(set.init.body.indexOf('secretNote'), -1);
    assert.strictEqual(set.init.body.indexOf(COOKIE), -1);
    const status = await site.getStatus();
    assert.strictEqual(status.live, null);
    assert.strictEqual(status.title, TITLE);
    assert.strictEqual(status.result, 'ok');
    assertNoLeak('fc2 public', publicBlob(logs, result, status), [COOKIE, LOGIN, CLIENT_SECRET]);
  });

  await test('fc2 uses capture when config has no channel and does not send a partial set', async () => {
    const httpBag = recorder((parsed, entry) => {
      if (entry.init && entry.init.body && String(entry.init.body).indexOf('mode=get') === 0) return jsonRes(200, fc2Current());
      if (parsed.pathname === '/666/') return jsonRes(200, '<div>token: "' + LOGIN + '"</div>');
      return jsonRes(200, { status: 1 });
    });
    const httpSecrets = fc2Secrets({
      'fc2.config': null,
      'capture.fc2-main.page': JSON.stringify({ page_url: 'https://evil.example/live.fc2.com/1/' })
    });
    const httpCtx = ctxFor('live', httpSecrets, []);
    const httpSite = await load(fc2Mod.createSiteFc2({ fetch: httpBag.fetch, now: () => NOW }), httpCtx);
    assert.strictEqual(await httpSite.isConfigured(), true);
    assert.deepStrictEqual(await httpSite.updateMetadata({ title: TITLE }, {}), { ok: true });
    assert.strictEqual(qs.parse(httpBag.calls[0].init.body).streamid, '666');
    assert.strictEqual(httpBag.calls[1].url, 'https://live.fc2.com/666/');

    const pageBag = recorder((parsed, entry) => {
      if (entry.init && entry.init.body && String(entry.init.body).indexOf('mode=get') === 0) return jsonRes(200, { status: 1, data: { info: 'from-page' } });
      if (parsed.pathname === '/777/') return jsonRes(200, fc2Page());
      return jsonRes(200, { status: 2 });
    });
    const pageSecrets = fc2Secrets({
      'fc2.config': JSON.stringify({}),
      'capture.fc2-main.fc2-http': null
    });
    const pageCtx = ctxFor('live', pageSecrets, []);
    const pageSite = await load(fc2Mod.createSiteFc2({ fetch: pageBag.fetch, now: () => NOW }), pageCtx);
    assert.deepStrictEqual(await pageSite.updateTitle(TITLE, {}), { ok: true });
    assert.strictEqual(qs.parse(pageBag.calls[2].init.body).streamid, '777');
    assert.strictEqual(qs.parse(pageBag.calls[2].init.body).info, 'from-page');

    const blocked = recorder(() => { throw new Error('no channel'); });
    const noChannel = fc2Secrets({
      'fc2.config': null,
      'capture.fc2-main.page': JSON.stringify({ page_url: 'http://live.fc2.com/555/' }),
      'capture.fc2-main.fc2-http': JSON.stringify({ body: 'title=only' })
    });
    const noneCtx = ctxFor('live', noChannel, []);
    const noneSite = await load(fc2Mod.createSiteFc2({ fetch: blocked.fetch, now: () => NOW }), noneCtx);
    assert.strictEqual(await noneSite.isConfigured(), false);
    assert.deepStrictEqual(await noneSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'not-configured' });
    assert.deepStrictEqual(blocked.calls, []);

    const noCookie = recorder(() => { throw new Error('no cookie'); });
    const bare = fc2Secrets({ 'cookies.fc2-main': JSON.stringify({}) });
    const bareCtx = ctxFor('live', bare, []);
    const bareSite = await load(fc2Mod.createSiteFc2({ fetch: noCookie.fetch, now: () => NOW }), bareCtx);
    assert.strictEqual(await bareSite.isConfigured(), false);
    assert.deepStrictEqual(noCookie.calls, []);

    const dry = recorder(() => { throw new Error('dry'); });
    const dryCtx = ctxFor('live', fc2Secrets(), []);
    const drySite = await load(fc2Mod.createSiteFc2({ fetch: dry.fetch, now: () => NOW }), dryCtx);
    assert.deepStrictEqual(await drySite.updateMetadata({ title: TITLE }, { dryRun: true }), { ok: true, dryRun: true });
    assert.deepStrictEqual(dry.calls, []);

    const unavailable = recorder((parsed, entry) => {
      if (entry.init && entry.init.body && String(entry.init.body).indexOf('mode=get') === 0) {
        return jsonRes(200, { status: 0, data: { info: '消えると困る' } });
      }
      throw new Error('set was sent');
    });
    const badCtx = ctxFor('live', fc2Secrets(), []);
    const badSite = await load(fc2Mod.createSiteFc2({ fetch: unavailable.fetch, now: () => NOW }), badCtx);
    assert.deepStrictEqual(await badSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'settings-unavailable' });
    assert.strictEqual(unavailable.calls.length, 1);

    const noToken = recorder((parsed, entry) => {
      if (entry.init && entry.init.body && String(entry.init.body).indexOf('mode=get') === 0) return jsonRes(200, fc2Current());
      if (parsed.pathname === '/555/') return jsonRes(200, '<html>logged out</html>');
      throw new Error('set without token');
    });
    const tokenCtx = ctxFor('live', fc2Secrets(), []);
    const tokenSite = await load(fc2Mod.createSiteFc2({ fetch: noToken.fetch, now: () => NOW }), tokenCtx);
    assert.deepStrictEqual(await tokenSite.updateMetadata({ title: TITLE }, {}), { ok: false, error: 'token-missing' });
    assert.strictEqual(noToken.calls.length, 2);

    const redirected = recorder(() => redirectRes('https://evil.example/fc2'));
    const redCtx = ctxFor('live', fc2Secrets(), []);
    const redSite = await load(fc2Mod.createSiteFc2({ fetch: redirected.fetch, now: () => NOW }), redCtx);
    const redResult = await redSite.updateMetadata({ title: TITLE }, {});
    assert.deepStrictEqual(redResult, { ok: false, error: 'redirect' });
    assert.strictEqual(redirected.calls.length, 1);
    assert.strictEqual(JSON.stringify(redirected.calls).indexOf('evil.example'), -1);
    assert.strictEqual(JSON.stringify(redResult).indexOf(COOKIE), -1);
  });

  await test('panels show state only and never the cookie', async () => {
    const pages = [
      ['site-twitcasting', 'plugin.site-twitcasting.getStatus'],
      ['site-niconico', 'plugin.site-niconico.getStatus'],
      ['site-fc2', 'plugin.site-fc2.getStatus']
    ];
    for (let i = 0; i < pages.length; i += 1) {
      const file = require('./_plugins').panelFileOf(pages[i][0]);
      const source = fs.readFileSync(file, 'utf8');
      assert.strictEqual(source.indexOf('innerHTML'), -1);
      assert.strictEqual(source.indexOf('fetch('), -1);
      assert.ok(source.indexOf(pages[i][1]) !== -1);
      const shown = runPanel(file, {
        ok: true,
        configured: true,
        result: 'ok',
        at: NOW.toISOString(),
        title: COOKIE,
        cookie: COOKIE,
        live: true,
        category: ''
      });
      assert.strictEqual(shown.posts[0].method, pages[i][1]);
      assert.strictEqual(shown.text, '済み\n成功\n' + NOW.toISOString());
      assert.strictEqual(shown.text.indexOf(COOKIE), -1);
      const hidden = runPanel(file, {
        configured: COOKIE,
        result: COOKIE,
        at: COOKIE,
        title: TITLE
      });
      assert.strictEqual(hidden.text, '未設定\n-\n-');
      assert.strictEqual(hidden.text.indexOf(COOKIE), -1);
    }
  });
}

function runPanel(file, result) {
  const elements = {};
  function el() {
    return { textContent: '' };
  }
  elements.configured = el();
  elements.result = el();
  elements.at = el();
  const listeners = {};
  const button = {
    addEventListener(type, fn) { listeners[type] = fn; }
  };
  const posts = [];
  const context = {
    document: {
      getElementById(id) { return id === 'refresh' ? button : elements[id]; }
    },
    window: {
      addEventListener(type, fn) { listeners['message'] = fn; }
    },
    parent: {
      postMessage(message) { posts.push(message); }
    },
    location: { origin: 'http://127.0.0.1:18770' },
    setInterval() { return 0; }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  const call = posts[posts.length - 1];
  listeners.message({ data: { type: 'marust:result', id: call.id, result: result } });
  return {
    posts: posts,
    text: [elements.configured.textContent, elements.result.textContent, elements.at.textContent].join('\n')
  };
}

main().then(() => {
  if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
  }
  console.log('w23 ok');
}).catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
