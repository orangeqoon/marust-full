'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createSiteVk,
  buildTitleData,
  extractPlainTitle,
  parseAuthTokenFromCookie
} = require('../plugins/sites/vk/site.js');

function fakeResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    text: async () => text
  };
}

function makeCtx(secretsMap, opts) {
  const o = opts || {};
  const opened = [];
  const logs = [];
  return {
    opened,
    logs,
    ctx: {
      mode: o.mode || 'live',
      secrets: {
        get: async (name) => (secretsMap && name in secretsMap ? secretsMap[name] : '')
      },
      external: {
        open: async (url) => { opened.push(url); }
      },
      log: {
        info: (m) => logs.push({ level: 'info', m }),
        warn: (m) => logs.push({ level: 'warn', m })
      }
    }
  };
}

test('parseAuthTokenFromCookie は Cookie 配列と文字列から accessToken を抽出する', () => {
  const payload = JSON.stringify({ accessToken: 'tok-123', refreshToken: 'ref-456', expiresAt: 1900000000 });
  const fromArray = parseAuthTokenFromCookie(JSON.stringify([
    { name: 'other', value: 'x' },
    { name: 'auth', value: encodeURIComponent(payload) }
  ]));
  assert.equal(fromArray.accessToken, 'tok-123');
  assert.equal(fromArray.refreshToken, 'ref-456');

  const fromHeader = parseAuthTokenFromCookie('foo=bar; auth=' + encodeURIComponent(payload) + '; baz=1');
  assert.equal(fromHeader.accessToken, 'tok-123');
  const fromVaultObj = parseAuthTokenFromCookie(JSON.stringify({ cookies: { auth: encodeURIComponent(payload) } }));
  assert.equal(fromVaultObj.accessToken, 'tok-123');
  assert.equal(parseAuthTokenFromCookie('foo=bar'), null);
});

test('buildTitleData と extractPlainTitle が相互変換できる', () => {
  const raw = buildTitleData('雑談テスト');
  const parsed = JSON.parse(raw);
  assert.equal(parsed[0].type, 'text');
  assert.equal(parsed[0].modificator, '');
  assert.equal(extractPlainTitle(raw), '雑談テスト');
});

test('legacy / shadow / dryRun では通信しない', async () => {
  let called = 0;
  const site = createSiteVk({
    fetch: async () => { called += 1; return fakeResponse(200, {}); }
  });
  const env = makeCtx({ 'cookies.vk-main': 'auth=' + encodeURIComponent('{"accessToken":"tok"}') }, { mode: 'legacy' });
  site.load(env.ctx);
  assert.deepEqual(await site.updateMetadata({ title: 'abc' }), { ok: true });
  assert.deepEqual(await site.updateMetadata({ title: 'abc' }, { mode: 'shadow' }), { ok: true, dryRun: true });
  assert.deepEqual(await site.updateMetadata({ title: 'abc' }, { mode: 'live', dryRun: true }), { ok: true, dryRun: true });
  assert.equal(called, 0);
});

test('未設定時は not-configured を返し openLogin を試みる', async () => {
  const site = createSiteVk({ fetch: async () => fakeResponse(200, {}) });
  const env = makeCtx({}, { mode: 'live' });
  site.load(env.ctx);
  const res = await site.updateMetadata({ title: 'New Title' });
  assert.deepEqual(res, { ok: false, error: 'not-configured' });
  assert.deepEqual(env.opened, ['https://live.vkvideo.ru/']);
});

test('正常系: current_user -> manage/stream GET -> PUT -> 反映確認まで動作する', async () => {
  const calls = [];
  let savedTitleData = buildTitleData('Old Title');
  let savedCategoryId = 'cat-1';
  const site = createSiteVk({
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
      if (url === 'https://api.live.vkvideo.ru/v1/user/current') {
        return fakeResponse(200, { data: { blogUrl: 'mychan' } });
      }
      if (url === 'https://api.live.vkvideo.ru/v1/category/search?query=Art&limit=20') {
        return fakeResponse(200, { data: { categories: [{ id: 'cat-art', title: 'Art' }] } });
      }
      if (url === 'https://api.live.vkvideo.ru/v1/channel/mychan/manage/stream' && init.method === 'GET') {
        return fakeResponse(200, {
          data: {
            stream: {
              title_data: savedTitleData,
              category: { id: savedCategoryId, title: 'Art' },
              da_nick: 'nick1',
              subscription_level_id: 0,
              planned_at: ''
            }
          }
        });
      }
      if (url === 'https://api.live.vkvideo.ru/v1/channel/mychan/manage/stream' && init.method === 'PUT') {
        const params = new URLSearchParams(init.body);
        savedTitleData = params.get('title_data');
        savedCategoryId = params.get('category_id');
        assert.equal(params.get('da_nick'), 'nick1');
        assert.equal(params.get('subscription_level_id'), '');
        return fakeResponse(200, {});
      }
      return fakeResponse(404, {});
    }
  });

  const cookie = JSON.stringify([{ name: 'auth', value: JSON.stringify({ accessToken: 'secret-tok' }) }]);
  const env = makeCtx({ 'cookies.vk-main': cookie });
  site.load(env.ctx);

  const res = await site.updateMetadata({ title: 'お絵描き配信', category: 'Art' });
  assert.deepEqual(res, { ok: true, verified: true });
  assert.equal(calls[0].auth, 'Bearer secret-tok');
  assert.equal(savedCategoryId, 'cat-art');
  assert.equal(extractPlainTitle(savedTitleData), 'お絵描き配信');

  const st = await site.getStatus();
  assert.deepEqual(st, { title: 'お絵描き配信', category: 'Art' });

  const authSt = await site.actions.checkAuth();
  assert.deepEqual(authSt, {
    ok: true,
    configured: true,
    auth: 'ok',
    channelUrl: 'mychan',
    streamTitle: 'お絵描き配信',
    categoryTitle: 'Art'
  });
});

test('401 時は unauthorized を返し秘密値を返さない', async () => {
  const site = createSiteVk({
    fetch: async () => fakeResponse(401, { error: 'unauthorized' })
  });
  const env = makeCtx({ 'vk.config': JSON.stringify({ access_token: 'bad-tok', channel_url: 'mychan' }) });
  site.load(env.ctx);

  const res = await site.updateMetadata({ title: 'Test' });
  assert.deepEqual(res, { ok: false, error: 'unauthorized' });
  const panel = await site.actions.getStatus();
  assert.equal(panel.configured, true);
  assert.equal(panel.lastError, 'unauthorized');
  assert.equal(JSON.stringify(panel).includes('bad-tok'), false);
});
