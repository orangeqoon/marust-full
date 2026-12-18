'use strict';
require('./_ui-inline');

/**
 * V3 C2: 内蔵プラグイン timer-link（タイマーの連携の入／切の印。PLAN-V3 V3-2）。
 * manifest の欄・registry で読み込める・「機能」の一覧に出る（standard）・requires が満たされないと live にできない。
 * 本体の timer-fanout が切のとき送らないことは test/timer-fanout.test.js。偽のものだけ。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createApi } = require('../host/layer1/api');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { WINDOW_ID } = require('../host/layer1/clients');

const PLUGINS = path.join(__dirname, '..', 'plugins');
const C = require('./_community');
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

const EXPECTED = {
  id: 'timer-link',
  name: 'タイマーの連携',
  version: '1.1.0',
  manifestVersion: 2,
  runtime: 'inproc',
  main: 'index.js',
  kind: 'integration',
  feature: {
    label: 'タイマーの連携',
    hint: 'タイマーを始めたら、題名とカテゴリを全部のサイトへ送ります（「題名・カテゴリのくわしい設定」とタイマーが要ります）',
    level: 'standard',
    activation: 'live',
    group: 'timer',
    order: 61
  },
  requires: ['session.controller@1', 'title.fanout@1'],
  provides: [],
  defaultMode: 'legacy',
  audience: 'public',
  stability: 'stable',
  tier: 'standard',
  subscribes: ['session.started'],
  api: { calls: ['hub.fanoutReserved'] },
  coreApi: 2
};

function world(withProviders) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-tl-'));
  const state = path.join(root, 'state');
  const builtin = path.join(root, 'builtin');
  fs.mkdirSync(path.join(state, 'services'), { recursive: true });
  fs.mkdirSync(builtin, { recursive: true });
  const real = createCore();
  const core = { STATE_DIR: state, SERVICES_DIR: path.join(state, 'services'), COOKIES_DIR: path.join(state, 'cookies'), DATA_DIR: path.join(state, 'data'), ROOT_DIR: root, atomicWriteJsonSync: real.atomicWriteJsonSync };
  const stub = 'module.exports = { load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; } };\n';
  const put = (id, manifestFile, index) => {
    const dir = path.join(builtin, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), fs.readFileSync(manifestFile));
    fs.writeFileSync(path.join(dir, 'index.js'), index);
  };
  // timer-link は本物の manifest と本物の index.js。提供する側（timer・bulk-title）は本物の manifest と空の index.js
  put('timer-link', path.join(C.dir('timer-link'), 'manifest.json'), 'module.exports = require(' + JSON.stringify(path.join(C.dir('timer-link'), 'index.js')) + ');\n');
  if (withProviders) {
    put('timer', path.join(C.dir('timer'), 'manifest.json'), stub);
    put('bulk-title', path.join(PLUGINS, 'bulk-title', 'manifest.json'), stub);
  }
  const registry = createRegistry({ core, appRoot: root, builtinRoot: builtin, authorRoot: path.join(root, 'no-author'), externalRoot: path.join(state, 'plugins'), logger() {}, modeFor: () => 'legacy' });
  const api = createApi({
    core,
    confirmLive: false,
    devMode: { get: () => ({ devMode: true, source: 'default' }) },
    audit: { write() {} },
    getState: () => ({ product: 'marust', plugins: registry.snapshot().map((r) => Object.assign({}, r, { feature: r.manifest && r.manifest.feature ? r.manifest.feature : null })), destinations: { liveCount: 0 }, engineStatus: { connected: true } })
  });
  registry.attachApi(api);
  return { root, state, registry, api, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}

(async () => {
  await test('manifest: 決め（V3-2）のとおり。中身の無い印（main は空の 5 つ）', () => {
    const m = JSON.parse(fs.readFileSync(path.join(C.dir('timer-link'), 'manifest.json'), 'utf8'));
    ['category', 'for', 'tags', 'owns', 'needs'].forEach((k) => delete m[k]); // 名乗り（計画 X）は、この「決め」の対象に入れない（x0 と manifest-claims の試験が見る）
    assert.deepStrictEqual(m, EXPECTED);
    const inst = require(path.join(C.dir('timer-link'), 'index.js'));
    ['start', 'stop', 'destroy'].forEach((k) => assert.strictEqual(inst[k](), undefined, k));
    assert.deepStrictEqual(inst.health(), { ok: true });
    // K3: 送る係を持つ。頼むのは hub.fanoutReserved だけ（確認の門は核の予約）
    assert.deepStrictEqual(m.api, { calls: ['hub.fanoutReserved'] });
    assert.deepStrictEqual(m.subscribes, ['session.started']);
    assert.ok(!('secrets' in m) && !('needs' in m) && !('peers' in m), '秘密・OBS・サイトを持たない');
  });

  await test('registry で読み込める（running）・legacy のまま・「機能」の一覧に standard で出る', async () => {
    const w = world(true);
    try {
      await w.registry.loadAll();
      const rows = w.registry.snapshot();
      const row = rows.find((r) => r.id === 'timer-link');
      assert.ok(row, '一覧にある');
      assert.strictEqual(row.status, 'running');
      assert.deepStrictEqual(row.manifest.requires, ['session.controller@1', 'title.fanout@1']);
      const listed = await w.api.call('features.list', {}, win);
      assert.strictEqual(listed.ok, true);
      const f = listed.features.find((x) => x.id === 'timer-link');
      assert.ok(f, 'features.list に出る');
      assert.strictEqual(f.level, 'standard');
      assert.strictEqual(f.on, false, '既定は切');
    } finally { w.done(); }
  });

  await test('requires: timer と bulk-title が動いていないと live にできない（requires-unmet）・揃えば入る', async () => {
    const alone = world(false);
    try {
      await alone.registry.loadAll();
      const denied = await alone.api.call('modes.set', { id: 'timer-link', mode: 'live' }, win);
      assert.strictEqual(denied.error, 'requires-unmet');
      const fs1 = await alone.api.call('features.set', { id: 'timer-link', enabled: true }, win);
      assert.strictEqual(fs1.ok, false);
      assert.ok(!fs.existsSync(path.join(alone.state, 'services', 'marust-modes.json')), 'モードのファイルを書かない');
    } finally { alone.done(); }
    const full = world(true);
    try {
      await full.registry.loadAll();
      const ok = await full.api.call('modes.set', { id: 'timer-link', mode: 'live' }, win);
      assert.strictEqual(ok.ok, true, JSON.stringify(ok));
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(full.state, 'services', 'marust-modes.json'), 'utf8')).plugins['timer-link'], 'live');
    } finally { full.done(); }
  });

  await test('electron-main: featureOn は modeSetting を見る（forceLegacy では変わらない）・timer-link のモードを見る', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
    assert.ok(/function featureOn\(id\)[\s\S]{0,300}orchestrator\.modeSetting\(id\) !== 'legacy'/.test(src));
    assert.ok(/createFanoutReserved\(\{[\s\S]{0,500}summarize: \(\) => orchestrator\.summarizeModes\(\{ titleTargets: true \}\)/.test(src));
    assert.ok(fs.readFileSync(path.join(C.dir('timer-link'), 'index.js'), 'utf8').includes("ctx.mode() === 'legacy'"), '切のあいだはプラグインが頼まない');
  });

  if (failed) { console.error(failed + ' failed'); process.exit(1); }
  console.log('v3-timer-link: all ok');
})();
