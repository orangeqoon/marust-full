'use strict';
require('./_ui-inline');

/**
 * P2: 題名の一括変更・コメント送信の内蔵機能プラグイン（PLAN-plugin-core §7.1）。
 * 内蔵 manifest・起動時の 1 回きりの移行（.p2.bak・印・新しい人は触らない）・送る係が機能オフでも動くこと・画面の出し分け。
 * 偽のもの（一時フォルダ・偽の送る係）だけ。本物のサイト・OBS・Google には触らない。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

global.fetch = async function blockedFetch() { throw new Error('real fetch blocked'); };

const { migrateFeaturePlugins, markerPath } = require('./_legacy-migrate');
const { CORE_FEATURES, buildFeatureList, findFeature } = require('../host/layer1/features');
const { createApi } = require('../host/layer1/api');
const { createCore } = require('../host/core/core-bridge');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { WINDOW_ID } = require('../host/layer1/clients');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

const real = createCore();
function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-state-'));
  const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), COOKIES_DIR: path.join(dir, 'cookies'), DATA_DIR: path.join(dir, 'data'), atomicWriteJsonSync: real.atomicWriteJsonSync };
  fs.mkdirSync(core.SERVICES_DIR, { recursive: true });
  const modesFile = path.join(core.SERVICES_DIR, 'marust-modes.json');
  const events = [];
  const audits = [];
  const logs = [];
  const opts = (view) => ({
    core,
    bus: { publish: (name, payload) => events.push([name, payload]) },
    audit: { write: (row) => audits.push(row) },
    logger: (l, m) => logs.push(l + ':' + m),
    uiSettings: { getView: () => Object.assign({ readable: true, setupDone: false, features: [] }, view || {}) }
  });
  return { dir, core, modesFile, events, audits, logs, opts, read: () => JSON.parse(fs.readFileSync(modesFile, 'utf8')), done() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

(async () => {
  await test('同梱の manifest: 機能プラグイン 2 つ・既定は legacy・live で入れる・画面は核の id', () => {
    const root = path.join(__dirname, '..', 'plugins');
    const t = JSON.parse(fs.readFileSync(path.join(root, 'bulk-title', 'manifest.json'), 'utf8'));
    const c = JSON.parse(fs.readFileSync(path.join(root, 'comment-send', 'manifest.json'), 'utf8'));
    [[t, 'plugin:bulk-title:main'], [c, 'plugin:comment-send:main']].forEach(([m, panel]) => {
      assert.strictEqual(m.defaultMode, 'legacy', '新しい人は legacy のまま');
      assert.strictEqual(m.runtime, 'inproc');
      assert.strictEqual(m.feature.activation, 'live');
      assert.strictEqual(m.feature.openPanel, panel);
      assert.ok(m.panels.length === 1 && m.panels[0].name === 'main' && !m.secrets, 'パネルは自分の 1 枚だけ（V7）・秘密を持たない');
      assert.ok(!m.needs || ['obs.read', 'obs.streamControl', 'keys'].every((name) => m.needs.indexOf(name) === -1), 'OBS とキーの口は持たない');
      assert.ok(/[぀-ヿ一-鿿]/.test(m.feature.label));
    });
    const mod = require('../plugins/bulk-title/index.js');
    ['load', 'start', 'stop', 'destroy', 'health'].forEach((k) => assert.strictEqual(typeof mod[k], 'function', k));
  });

  await test('registry が 2 つを読み込み、feature つきで一覧に出る（bulk-send は出ない・核だけの機能は空）', async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-reg-'));
    try {
      const registry = createRegistry({ core: { STATE_DIR: state }, appRoot: path.join(__dirname, '..'), externalRoot: path.join(state, 'plugins'), logger: () => {} });
      const rows = await registry.loadAll();
      const ids = ['bulk-title', 'comment-send'];
      ids.forEach((id) => { const r = rows.find((x) => x.id === id); assert.ok(r, id); assert.strictEqual(r.status, 'running', id); });
      const list = buildFeatureList({ rows: rows.map((r) => ({ id: r.id, visible: true, mode: 'legacy', feature: r.manifest.feature })), flags: [] });
      assert.ok(findFeature(list, 'bulk-title') && findFeature(list, 'comment-send'));
      assert.strictEqual(findFeature(list, 'bulk-send'), null);
      assert.strictEqual(findFeature(list, 'comment-send').source, 'plugin');
      assert.strictEqual(CORE_FEATURES.length, 0);
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('移行: すでに使っている人（live がある）→ 2 つが live・.p2.bak は元のまま・印・イベントと監査 1 回', () => {
    const f = fresh();
    try {
      const original = JSON.stringify({ plugins: { 'site-twitch': 'live', timer: 'legacy' } });
      fs.writeFileSync(f.modesFile, original);
      const r = migrateFeaturePlugins(f.opts());
      assert.deepStrictEqual([r.ok, r.migrated], [true, 2]);
      assert.deepStrictEqual(f.read().plugins, { 'site-twitch': 'live', timer: 'legacy', 'bulk-title': 'live', 'comment-send': 'live' });
      assert.strictEqual(fs.readFileSync(f.modesFile + '.p2.bak', 'utf8'), original, '書く前の形が残る');
      assert.ok(fs.existsSync(markerPath(f.core)));
      assert.strictEqual(f.events.length, 1);
      assert.strictEqual(f.audits.length, 1);
      assert.ok(!JSON.stringify(f.audits).includes('twitch'), '監査にキー名は出ない');
      // 2 回目は何もしない
      const again = migrateFeaturePlugins(f.opts());
      assert.strictEqual(again.skipped, 'done');
      assert.strictEqual(f.events.length, 1);
      assert.ok(!fs.existsSync(f.modesFile + '.p2.2.bak'));
    } finally { f.done(); }
  });

  await test('移行: setupDone／tips の印だけでも使っている人。モードのファイルが無くても 2 つを作る（.bak は元が無いので作らない）', () => {
    const a = fresh();
    try {
      fs.writeFileSync(a.modesFile, JSON.stringify({ plugins: {} }));
      assert.strictEqual(migrateFeaturePlugins(a.opts({ setupDone: true })).migrated, 2);
      assert.ok(fs.existsSync(a.modesFile + '.p2.bak'));
    } finally { a.done(); }
    const b = fresh();
    try {
      assert.strictEqual(migrateFeaturePlugins(b.opts({ features: ['bulk-send'] })).migrated, 2);
      assert.deepStrictEqual(b.read().plugins, { 'bulk-title': 'live', 'comment-send': 'live' });
      assert.ok(!fs.existsSync(b.modesFile + '.p2.bak'));
    } finally { b.done(); }
  });

  await test('移行: 新しく入れた人は触らない（ファイルを書かない・.bak なし）。印は置くので、あとから使い始めても勝手に live にならない', () => {
    const f = fresh();
    try {
      fs.writeFileSync(f.modesFile, JSON.stringify({ plugins: { 'site-twitch': 'shadow' } }));
      const before = fs.readFileSync(f.modesFile, 'utf8');
      const r = migrateFeaturePlugins(f.opts());
      assert.deepStrictEqual([r.ok, r.migrated, r.skipped], [true, 0, 'new-user']);
      assert.strictEqual(fs.readFileSync(f.modesFile, 'utf8'), before);
      assert.ok(!fs.existsSync(f.modesFile + '.p2.bak'));
      assert.strictEqual(f.events.length, 0);
      assert.ok(fs.existsSync(markerPath(f.core)));
      // あとから live にしても、移行はもう走らない
      fs.writeFileSync(f.modesFile, JSON.stringify({ plugins: { 'site-twitch': 'live' } }));
      assert.strictEqual(migrateFeaturePlugins(f.opts({ setupDone: true })).skipped, 'done');
      assert.ok(!('bulk-title' in f.read().plugins));
    } finally { f.done(); }
  });

  await test('移行: 本人の選択は守る（キーがあれば触らない）。default が live のときは書かない・shadow のときは書く', () => {
    const f = fresh();
    try {
      fs.writeFileSync(f.modesFile, JSON.stringify({ plugins: { 'site-twitch': 'live', 'bulk-title': 'legacy' } }));
      assert.strictEqual(migrateFeaturePlugins(f.opts()).migrated, 1);
      assert.deepStrictEqual([f.read().plugins['bulk-title'], f.read().plugins['comment-send']], ['legacy', 'live']);
    } finally { f.done(); }
    const g = fresh();
    try {
      fs.writeFileSync(g.modesFile, JSON.stringify({ default: 'live', plugins: {} }));
      const before = fs.readFileSync(g.modesFile, 'utf8');
      assert.strictEqual(migrateFeaturePlugins(g.opts({ setupDone: true })).migrated, 0);
      assert.strictEqual(fs.readFileSync(g.modesFile, 'utf8'), before);
    } finally { g.done(); }
    // 既定が shadow の人も live を明示して書く（あとで既定を legacy に戻しても画面が消えない）
    const h = fresh();
    try {
      fs.writeFileSync(h.modesFile, JSON.stringify({ default: 'shadow', plugins: {} }));
      assert.strictEqual(migrateFeaturePlugins(h.opts({ setupDone: true })).migrated, 2);
      assert.deepStrictEqual([h.read().plugins['bulk-title'], h.read().plugins['comment-send'], h.read().default], ['live', 'live', 'shadow']);
    } finally { h.done(); }
  });

  await test('移行: 読めない・書けない形・バックアップが作れないときは何も書かず、印も置かない（次の起動でやり直す）', () => {
    const f = fresh();
    try {
      fs.writeFileSync(f.modesFile, '{ broken');
      let r = migrateFeaturePlugins(f.opts({ setupDone: true }));
      assert.deepStrictEqual([r.ok, r.migrated], [false, 0]);
      assert.strictEqual(fs.readFileSync(f.modesFile, 'utf8'), '{ broken');
      assert.ok(!fs.existsSync(markerPath(f.core)));
      fs.writeFileSync(f.modesFile, JSON.stringify({ plugins: [1] }));
      assert.strictEqual(migrateFeaturePlugins(f.opts({ setupDone: true })).ok, false);
      // 画面の設定が読めないときも書かない
      fs.writeFileSync(f.modesFile, JSON.stringify({ plugins: { a: 'live' } }));
      assert.strictEqual(migrateFeaturePlugins(f.opts({ readable: false })).ok, false);
      assert.deepStrictEqual(f.read().plugins, { a: 'live' });
      // バックアップが作れない
      const io = Object.assign({}, fs, { copyFileSync() { const e = new Error('x'); e.code = 'EACCES'; throw e; } });
      const o = f.opts(); o.fs = io;
      r = migrateFeaturePlugins(o);
      assert.strictEqual(r.error, 'backup-failed');
      assert.deepStrictEqual(f.read().plugins, { a: 'live' });
      assert.ok(!fs.existsSync(markerPath(f.core)));
    } finally { f.done(); }
  });

  await test('移行: 既に .p2.bak があれば上書きせず .p2.2.bak に残す', () => {
    const f = fresh();
    try {
      fs.writeFileSync(f.modesFile + '.p2.bak', 'old');
      fs.writeFileSync(f.modesFile, JSON.stringify({ plugins: { a: 'live' } }));
      assert.strictEqual(migrateFeaturePlugins(f.opts()).migrated, 2);
      assert.strictEqual(fs.readFileSync(f.modesFile + '.p2.bak', 'utf8'), 'old');
      assert.ok(fs.existsSync(f.modesFile + '.p2.2.bak'));
    } finally { f.done(); }
  });

  await test('送る係は機能がオフ（legacy）でも止まらない: hub.fanout は偽の送る係へ届く（chat.send はプラグインが出す: w26）。features.set で入／切', async () => {
    const f = fresh();
    try {
      const sent = [];
      const rows = ['bulk-title', 'comment-send'].map((id) => ({ id, name: id, kind: 'ui', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: [], audience: 'public', stability: 'stable', feature: { label: 'x', hint: '', level: 'standard', activation: 'live', group: 'g', order: 30, needs: [], openPanel: id === 'bulk-title' ? 'metadata' : 'chat' } }));
      const api = createApi({
        core: f.core, confirmLive: true,
        devMode: { get: () => ({ devMode: false, source: 'default' }) },
        fanout: async (p) => { sent.push(['fanout', p.title]); return { ok: true, results: [] }; },
        tips: { get: () => ({ features: [] }), setFeature: () => ({ ok: true }) },
        getState() { return { product: 'marust', plugins: rows, destinations: { liveCount: 0 }, engineStatus: { connected: true } }; }
      });
      const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
      assert.strictEqual((await api.call('hub.fanout', { title: 'テスト' }, win)).ok, true);
      assert.deepStrictEqual(sent, [['fanout', 'テスト']]);
      // 機能の入／切は確認の入力なしでモードだけ変える
      assert.deepStrictEqual(await api.call('features.set', { id: 'comment-send', enabled: true }, win), { ok: true, id: 'comment-send', on: true, mode: 'live', openPanel: 'chat' });
      assert.strictEqual(f.read().plugins['comment-send'], 'live');
      assert.strictEqual((await api.call('features.set', { id: 'comment-send', enabled: false }, win)).mode, 'legacy');
      assert.strictEqual((await api.call('features.set', { id: 'bulk-send', enabled: true }, win)).error, 'unknown-feature');
    } finally { f.done(); }
  });

  await test('画面: 題名・コメントの画面はプラグインのパネル。切のあいだは出さない（plugin-host）。本体に旧い仕組みは無い', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const panels = read('plugins/ui-standard/shell/core/panels.js');
    ['panelFeatureOff', 'FEATURE_PANEL_PLUGIN', 'dropFeaturePanels', 'noteFeatureModes'].forEach((word) => {
      assert.ok(!panels.includes(word) && !read('plugins/ui-standard/shell/core/dock.js').includes(word) && !read('plugins/ui-standard/shell/menubar.js').includes(word), word + ' は V7 で消した');
    });
    assert.ok(read('ui/plugin-host.js').includes("row.feature.activation === 'live'"), '切のあいだは plugin-host が画面を一覧に出さない');
    const dock = read('plugins/ui-standard/shell/core/dock.js');
    assert.ok(dock.includes('defaultPluginPanels') && dock.includes('openDefaultPluginPanels') && !dock.includes("'plugin:bulk-title:main'"), 'プラグインが入っているときだけ既定の配置に足す（パネルの dock の名乗りで。本体は名前を知らない）');
    const panelOf = (id, name) => JSON.parse(read('plugins/' + id + '/manifest.json')).panels.find((p) => p.name === name);
    assert.deepStrictEqual(panelOf('bulk-title', 'main').aliases, ['metadata']);
    assert.deepStrictEqual(panelOf('comment-send', 'main').aliases, ['chat']);
    assert.deepStrictEqual(panelOf('bulk-title', 'main').dock, ['advanced']);
    assert.deepStrictEqual(panelOf('comment-send', 'main').dock, ['standard', 'advanced']);
    const feat = read('plugins/ui-standard/shell/panels/features.js');
    assert.ok(/refreshPluginCatalog\(\)\.then[\s\S]{0,120}openPanel\(r\.openPanel\)/.test(feat), 'オンにしたら読み直してから開く');
    assert.deepStrictEqual(JSON.parse(read('plugins/comment-send/manifest.json')).feature.tipAliases, ['bulk-send'], '昔の紹介 id bulk-send は comment-send の機能が名乗る');
    assert.ok(read('plugins/ui-standard/shell/panels/home.js').includes('homeTipFeature') && read('plugins/ui-standard/shell/panels/home.js').includes("call('features.set', { id: feature.id, enabled: true })"), '紹介の「設定する」は紹介された機能（名乗りで引く）をオンにする');
  });

  if (failed) { console.error('\n[p2] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] p2 feature plugins tests passed');
})();
