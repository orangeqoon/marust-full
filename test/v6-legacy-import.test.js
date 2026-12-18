'use strict';
require('./_ui-inline');
const { hubSource } = require('./_ui-source');

/**
 * V6: 開発者プラグイン dev-legacy-import（NeonTimer の取り込み）。本物の plugins-author/dev-legacy-import ＋ plugins/bulk-title ＋ registry ＋ api。
 * NeonTimer のファイルは一時フォルダの偽物だけ。金庫は偽の裏口。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApi } = require('../host/layer1/api');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createSecretProvider } = require('../host/core/vault');
const { createFakeBackend } = require('../host/core/vault-backends/fake');
const { createCore } = require('../host/core/core-bridge');
const { WINDOW_ID } = require('../host/layer1/clients');

const ROOT = path.join(__dirname, '..');
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
const OBS_PW = 'obs-pass-6c1f-SHOULD-NOT-LEAK';

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

function world(opts) {
  const o = opts || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-import-'));
  const state = path.join(root, 'state');
  const neon = path.join(root, 'streaming', 'NeonTimerApp');
  const author = path.join(root, 'author');
  const builtin = path.join(root, 'builtin');
  [state, neon, author, builtin, path.join(state, 'plugins'), path.join(state, 'services')].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const real = createCore();
  const core = { ROOT_DIR: root, STATE_DIR: state, DATA_DIR: path.join(state, 'data'), SERVICES_DIR: path.join(state, 'services'), atomicWriteJsonSync: real.atomicWriteJsonSync };
  const link = (where, id, dir) => {
    const target = path.join(where, id);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(dir, 'manifest.json'), path.join(target, 'manifest.json'));
    fs.writeFileSync(path.join(target, 'index.js'), 'module.exports = require(' + JSON.stringify(path.join(dir, 'index.js')) + ');' + String.fromCharCode(10));
  };
  link(builtin, 'bulk-title', path.join(ROOT, 'plugins', 'bulk-title'));
  link(author, 'dev-legacy-import', path.join(ROOT, 'plugins-author', 'dev-legacy-import'));
  fs.writeFileSync(path.join(state, 'services', 'marust-modes.json'), JSON.stringify({ plugins: { 'bulk-title': o.bulkTitle || 'live' } }));
  const vault = createSecretProvider({ core, backend: createFakeBackend(), allowFake: true, now: () => new Date('2026-10-10T00:00:00Z'), logger() {} });
  const dev = { on: o.devMode !== false };
  const registry = createRegistry({
    core, appRoot: root, builtinRoot: builtin, authorRoot: author, externalRoot: path.join(state, 'plugins'), secrets: vault,
    logger() {}, tierFor: () => 'advanced', devModeFor: () => dev.on, modeFor: (id) => (id === 'bulk-title' ? (o.bulkTitle || 'live') : 'legacy')
  });
  const api = createApi({ core, secrets: vault, pluginRegistry: registry, devMode: { get: () => ({ devMode: dev.on, source: 'default' }) }, audit: { write() {} }, orchestrator: { modeSetting: (id) => (id === 'bulk-title' ? (o.bulkTitle || 'live') : 'live'), modeFor: (id) => (id === 'bulk-title' ? (o.bulkTitle || 'live') : 'live') } });
  registry.attachApi(api);
  return { root, state, neon, core, vault, registry, api, dev, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}

(async () => {
  await test('開発者モードがオフなら読み込まれず legacyImport.* は無い／オンにすると使え、ウィンドウだけ', async () => {
    const t = world({ devMode: false });
    try {
      await t.registry.loadAll();
      assert.strictEqual(t.registry.tierBlocked('dev-legacy-import'), true);
      assert.strictEqual((await t.api.call('legacyImport.scan', {}, win)).error, 'unknown-method');
      t.dev.on = true;
      const applied = await t.registry.applyTier();
      assert.deepStrictEqual(applied.started, ['dev-legacy-import']);
      assert.strictEqual((await t.api.call('legacyImport.scan', {}, win)).ok, true);
      assert.strictEqual((await t.api.call('legacyImport.scan', {}, { clientId: 'cli', kind: 'native', permissions: ['read', 'write'] })).error, 'forbidden');
    } finally { t.done(); }
  });

  await test('OBS の接続先: scan に出て（パスワードは出ない）、run で金庫の obs.websocket へ。元ファイルは変わらない', async () => {
    const t = world();
    try {
      await t.registry.loadAll();
      const file = path.join(t.neon, 'obs-config.json');
      const original = JSON.stringify({ host: '127.0.0.1', port: 4466, password: OBS_PW });
      fs.writeFileSync(file, original);
      const scanned = await t.api.call('legacyImport.scan', {}, win);
      const row = scanned.entries.find((e) => e.name === 'obs-config.json');
      assert.ok(row && row.secretName === 'obs.websocket' && row.inVault === false);
      assert.ok(JSON.stringify(scanned).indexOf(OBS_PW) === -1);
      const ran = await t.api.call('legacyImport.run', { names: ['obs-config.json'] }, win);
      assert.deepStrictEqual(ran.results, [{ name: 'obs-config.json', ok: true, secretName: 'obs.websocket' }]);
      assert.ok(JSON.stringify(ran).indexOf(OBS_PW) === -1);
      const got = await t.vault.coreReader('host', () => true).get('obs.websocket');
      assert.deepStrictEqual(JSON.parse(got.value), { host: '127.0.0.1', port: 4466, password: OBS_PW });
      assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
      assert.strictEqual((await t.api.call('legacyImport.scan', {}, win)).entries.find((e) => e.name === 'obs-config.json').inVault, true);
      const again = await t.api.call('legacyImport.run', { names: ['obs-config.json'] }, win);
      assert.deepStrictEqual(again.results, [{ name: 'obs-config.json', ok: false, secretName: 'obs.websocket', error: 'in-vault' }], '金庫にあるなら上書きしない');
      fs.writeFileSync(file, JSON.stringify({ host: 'h', port: 'x' }));
      assert.strictEqual((await t.api.call('legacyImport.run', { names: ['obs-config.json'] }, win)).results[0].ok, false, '形が違えば取り込まない');
    } finally { t.done(); }
  });

  await test('お気に入り: legacyImport.favorites と run(user_data.json) は読むだけ（presets つき）。足すのは画面が呼ぶ favorites.merge（二重は入れない）', async () => {
    const t = world();
    try {
      await t.registry.loadAll();
      assert.strictEqual((await t.api.call('legacyImport.favorites', {}, win)).error, 'not-found');
      const file = path.join(t.neon, 'user_data.json');
      fs.writeFileSync(file, JSON.stringify({ favoriteTitles: ['A', 'B'], favoriteCategories: ['Art'], presets: [3600, 7230, 9000, 10800, 21600, 36000] }));
      assert.ok((await t.api.call('legacyImport.scan', {}, win)).entries.some((e) => e.name === 'user_data.json'));
      const first = await t.api.call('legacyImport.favorites', {}, win);
      assert.strictEqual(first.ok, true, JSON.stringify(first));
      assert.deepStrictEqual([first.titles, first.categories], [['A', 'B'], ['Art']]);
      assert.deepStrictEqual(first.presets, [3600, 7230, 9000, 10800, 21600, 36000]);
      assert.deepStrictEqual((await t.api.call('favorites.get', {}, win)).titles, [], '読むだけ。足すのは画面が favorites.merge を呼んだとき');
      const merged = await t.api.call('favorites.merge', { titles: first.titles, categories: first.categories }, win);
      assert.deepStrictEqual([merged.titlesAdded, merged.categoriesAdded], [2, 1]);
      assert.deepStrictEqual((await t.api.call('favorites.get', {}, win)).titles, ['A', 'B']);
      const second = await t.api.call('legacyImport.run', { names: ['user_data.json'] }, win);
      assert.deepStrictEqual(second.results, [{ name: 'user_data.json', ok: true, secretName: 'favorites', favorites: { titles: ['A', 'B'], categories: ['Art'], presets: [3600, 7230, 9000, 10800, 21600, 36000] } }]);
      const again = await t.api.call('favorites.merge', second.results[0].favorites, win);
      assert.deepStrictEqual([again.titlesAdded, again.categoriesAdded], [0, 0], '二重は入れない');
    } finally { t.done(); }
  });

  await test('bulk-title を切っていると favorites.merge は無い（画面が断る）。dev-legacy-import は bulk-title が無くても動く（独立）', async () => {
    const t = world({ bulkTitle: 'legacy' });
    try {
      await t.registry.loadAll();
      fs.writeFileSync(path.join(t.neon, 'user_data.json'), JSON.stringify({ favoriteTitles: ['A'] }));
      assert.strictEqual((await t.api.call('legacyImport.favorites', {}, win)).ok, true);
      assert.strictEqual((await t.api.call('favorites.merge', { titles: ['A'], categories: [] }, win)).error, 'unknown-method');
      assert.ok((await t.api.call('legacyImport.scan', {}, win)).ok);
    } finally { t.done(); }
  });

  await test('画面: 取り込みのボタンは本体に無く、dev-legacy-import 自分のパネルが一括チェックと一緒に出す', async () => {
    const html = require('./_ui-source').shellDocument();
    const hub = hubSource();
    assert.ok(!html.includes('secret-import') && !hub.includes('legacyImport.') && !hub.includes('checkImport'), '本体の画面に取り込みは無い');
    assert.ok(!hub.includes('favorites.importNeon') && !hub.includes('secrets.importScan'));
    const dir = path.join(ROOT, 'plugins-author', 'dev-legacy-import');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.ok(manifest.panels && manifest.panels[0].file === 'ui/panel.html');
    ['legacyImport.scan', 'legacyImport.run', 'legacyImport.favorites', 'favorites.merge'].forEach((m) => assert.ok(manifest.ui.relay.includes(m), m));
    const panelHtml = fs.readFileSync(path.join(dir, 'ui', 'panel.html'), 'utf8');
    ['import-all', 'import-new', 'import-none', 'import-scan', 'import-run', 'import-favorites'].forEach((id) => assert.ok(panelHtml.includes('id="' + id + '"'), id));
    const js = fs.readFileSync(path.join(dir, 'ui', 'panel.js'), 'utf8');
    assert.ok(js.includes('function check') && js.includes('data-import-have'));
    assert.ok(js.includes("relay('legacyImport.favorites'") && js.includes("relay('favorites.merge'"), '題名・カテゴリの取り込み（読む→足す）');
    assert.ok(!js.includes('innerHTML'));
  });

  await test('本体にもう無い: host/import-neontimer.js・obs-connection の NeonTimer の場所・capture-receiver の scripts_core・favorites の NeonTimerApp', async () => {
    assert.ok(!fs.existsSync(path.join(ROOT, 'host', 'import-neontimer.js')));
    assert.ok(!/NeonTimerApp/.test(fs.readFileSync(path.join(ROOT, 'host', 'core', 'engine', 'obs-connection.js'), 'utf8')));
    assert.ok(!/scripts_core/.test(fs.readFileSync(path.join(ROOT, 'host', 'layer1', 'capture-receiver.js'), 'utf8')));
    assert.ok(!/NeonTimerApp/.test(fs.readFileSync(path.join(ROOT, 'plugins', 'bulk-title', 'lib', 'favorites.js'), 'utf8')));
  });

  if (failed) { console.error('[v6-legacy-import] ' + failed + ' failed'); process.exit(1); }
  console.log('[v6-legacy-import] all passed');
})();
