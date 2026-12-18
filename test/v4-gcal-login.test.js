'use strict';

const C = require('./_community');
require('./_ui-inline');

/**
 * V4 C3: calendar.loginStatus を gcal が出す（V4-3）。本体の行と同じ名前・権限・windowOnly・説明・答えの形。
 * 状態は none / keys-only / logged-in / expired・トークンの値は答えに無い・窓以外は forbidden・gcal が legacy でも読み込まれていれば呼べる。
 * 偽の金庫だけ（本物の Google にはつながない）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApi } = require('../host/layer1/api');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createCore } = require('../host/core/core-bridge');
const { WINDOW_ID } = require('../host/layer1/clients');
const { oauthState: hostOauthState } = require('../plugins/site-login/lib/login');
const { oauthState, DEFAULT_REDIRECT } = require('../../marust-plugins/plugins/gcal/lib/oauth-state');
const { SITES } = require('../plugins/site-login/lib/oauth-reauth');

const REAL = path.join(C.dir('gcal'));
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
const browser = { clientId: 'b1', kind: 'browser', permissions: ['read', 'write'] };
const SECRET_VALUES = ['SECRET-CLIENT-XYZ', 'TOKEN-ACCESS-XYZ', 'TOKEN-REFRESH-XYZ'];

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

async function world(vault, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v4-gcal-'));
  const state = path.join(root, 'state');
  const builtin = path.join(root, 'builtin');
  fs.mkdirSync(path.join(state, 'services'), { recursive: true });
  fs.mkdirSync(path.join(builtin, 'gcal'), { recursive: true });
  fs.copyFileSync(path.join(REAL, 'manifest.json'), path.join(builtin, 'gcal', 'manifest.json'));
  fs.copyFileSync(path.join(REAL, 'config.schema.json'), path.join(builtin, 'gcal', 'config.schema.json'));
  const entry = JSON.parse(fs.readFileSync(path.join(REAL, 'manifest.json'), 'utf8')).main;
  fs.writeFileSync(path.join(builtin, 'gcal', entry), 'module.exports = require(' + JSON.stringify(path.join(REAL, entry)) + ');\n');
  const real = createCore();
  const core = { STATE_DIR: state, SERVICES_DIR: path.join(state, 'services'), COOKIES_DIR: path.join(state, 'cookies'), DATA_DIR: path.join(state, 'data'), ROOT_DIR: root, atomicWriteJsonSync: real.atomicWriteJsonSync };
  const asked = [];
  const secrets = {
    async getFor(pluginId, name) {
      asked.push(name);
      if (!Object.prototype.hasOwnProperty.call(vault, name)) return { ok: false, error: 'not-found' };
      if (vault[name] === null) return { ok: false, error: 'decrypt-failed' };
      return { ok: true, value: vault[name] };
    }
  };
  const m = mode || 'legacy';
  const registry = createRegistry({ core, appRoot: root, builtinRoot: builtin, authorRoot: path.join(root, 'no-author'), externalRoot: path.join(state, 'plugins'), logger() {}, modeFor: () => m, secrets });
  const api = createApi({
    core,
    pluginRegistry: registry,
    orchestrator: { modeSetting: () => m, modeFor: () => m },
    devMode: { get: () => ({ devMode: false, source: 'default' }) },
    audit: { write() {} },
    getState: () => ({ product: 'marust', plugins: [], destinations: { liveCount: 0 }, engineStatus: { connected: true } })
  });
  registry.attachApi(api);
  await registry.loadAll();
  return { api, registry, asked, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}

(async () => {
  await test('manifest: api.namespaces に calendar・secrets は google.oauth のまま・feature は持たない（modeGated にならない）', () => {
    const m = JSON.parse(fs.readFileSync(path.join(REAL, 'manifest.json'), 'utf8'));
    assert.deepStrictEqual(m.api, { namespaces: ['calendar'] });
    assert.deepStrictEqual(m.secrets, ['google.oauth']);
    assert.strictEqual(m.feature, undefined);
  });

  await test('describe の行は移す前と同じ（権限・windowOnly・引数なし・説明）。持ち主は gcal', async () => {
    const w = await world({});
    try {
      const rows = {};
      (await w.api.call('api.describe', {}, win)).methods.forEach((m) => { rows[m.method] = m; });
      const row = rows['calendar.loginStatus'];
      assert.ok(row, 'gcal が読まれていれば出る');
      assert.deepStrictEqual([row.permission, row.windowOnly, row.noApproval, row.owner, row.params], ['read', true, false, 'gcal', {}]);
      assert.strictEqual(row.description, 'Google カレンダー連携のログイン状態（none / keys-only / logged-in / expired）を返す。値は返さない');
    } finally { w.done(); }
  });

  await test('状態: 無い・鍵だけ・期限切れ・ログイン済み・壊れた値。答えの形は { ok, state, defaultRedirect }・値は出ない', async () => {
    const cases = [
      [{}, 'none'],
      [{ 'google.oauth': JSON.stringify({ client_id: 'a', client_secret: SECRET_VALUES[0] }) }, 'keys-only'],
      [{ 'google.oauth': JSON.stringify({ client_id: 'a', client_secret: SECRET_VALUES[0], access_token: SECRET_VALUES[1], expiry_date: Date.now() - 60000 }) }, 'expired'],
      [{ 'google.oauth': JSON.stringify({ client_id: 'a', client_secret: SECRET_VALUES[0], access_token: SECRET_VALUES[1], refresh_token: SECRET_VALUES[2] }) }, 'logged-in'],
      [{ 'google.oauth': 'not json' }, 'none'],
      [{ 'google.oauth': null }, 'none'] // 復号できない項目（本体の googleStatus と同じく none。原因はログにコードだけ残る）
    ];
    for (const [vault, state] of cases) {
      const w = await world(vault);
      try {
        const res = await w.api.call('calendar.loginStatus', {}, win);
        assert.deepStrictEqual(res, { ok: true, state, defaultRedirect: 'http://localhost:3000/oauth2callback' }, state);
        const text = JSON.stringify(res);
        SECRET_VALUES.forEach((v) => assert.ok(text.indexOf(v) === -1, '値が答えに出ている: ' + v));
        assert.deepStrictEqual(w.asked.filter((n) => n !== 'google.oauth'), [], '宣言した名前しか読まない');
      } finally { w.done(); }
    }
  });

  await test('読めないときのログ: decrypt-failed はコードだけ 1 行・not-found は出ない・金庫の値は入らない', async () => {
    for (const [vault, expectLog] of [[{ 'google.oauth': null }, true], [{}, false]]) {
      const w = await world(vault);
      try {
        await w.api.call('calendar.loginStatus', {}, win);
        const text = JSON.stringify(w.registry.logsOf('gcal', 50));
        assert.strictEqual(text.indexOf('login-status-read-failed decrypt-failed') !== -1, expectLog, text);
        assert.strictEqual(text.indexOf('login-status-read-failed not-found'), -1);
        SECRET_VALUES.forEach((v) => assert.ok(text.indexOf(v) === -1));
      } finally { w.done(); }
    }
  });

  await test('窓以外は forbidden（ブラウザ）・金庫も読まない', async () => {
    const w = await world({ 'google.oauth': JSON.stringify({ client_id: 'a', client_secret: 'b' }) });
    try {
      const before = w.asked.length;
      assert.strictEqual((await w.api.call('calendar.loginStatus', {}, browser)).error, 'forbidden');
      assert.strictEqual(w.asked.length, before);
    } finally { w.done(); }
  });

  await test('gcal が legacy でも（読み込まれていれば）呼べる。live・shadow でも同じ', async () => {
    for (const mode of ['legacy', 'shadow', 'live']) {
      const w = await world({}, mode);
      try { assert.strictEqual((await w.api.call('calendar.loginStatus', {}, win)).ok, true, mode); } finally { w.done(); }
    }
  });

  await test('gcal が無い（読み込まれていない）と unknown-method', async () => {
    const api = createApi({ audit: { write() {} }, getState: () => ({}) });
    assert.deepStrictEqual(await api.call('calendar.loginStatus', {}, win), { ok: false, error: 'unknown-method' });
  });

  await test('状態の規則は本体の oauthState と同じ（写しの食い違い防止）・既定の戻り先は oauth-reauth の google と同じ', () => {
    const now = 1700000000000;
    const docs = [null, {}, { client_id: 'a' }, { client_id: 'a', client_secret: 'b' }, { refresh_token: 'r' }, { access_token: 't' },
      { access_token: 't', expiry_date: now + 1000 }, { access_token: 't', expiry_date: now - 1000 }, { access_token: 't', expiry_date: '2020-01-01T00:00:00Z' },
      { access_token: 't', expires_in: 60, obtained_at: now - 120000 }, { access_token: 't', expires_at: (now - 5000) / 1000 }, { client_id: 'a', access_token: 't' }, [], 'x'];
    docs.forEach((d) => assert.strictEqual(oauthState(d, now), hostOauthState(d, now), JSON.stringify(d)));
    assert.strictEqual(DEFAULT_REDIRECT, SITES.google.defaultRedirect);
  });

  if (failed) { console.error(failed + ' failed'); process.exit(1); }
  console.log('v4-gcal-login: all ok');
})();
