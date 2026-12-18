'use strict';

const C = require('./_community');
require('./_ui-inline');

/**
 * P1: 「機能」の一覧（PLAN-plugin-core）。manifest の feature の読み込み・一覧の組み立て・features.list / features.set。
 * 偽のもの（一時フォルダ・偽の状態）だけ。本物のサイト・OBS・Google には触らない。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

global.fetch = async function blockedFetch() { throw new Error('real fetch blocked'); };

const { buildFeatureList, findFeature } = require('../host/layer1/features');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createApi } = require('../host/layer1/api');
const { createCore } = require('../host/core/core-bridge');
const { WINDOW_ID } = require('../host/layer1/clients');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

const GOOD = { label: 'ためし', hint: '一言', level: 'standard', activation: 'live', group: 'x', order: 5, needs: ['obs', 'login:twitch'], openPanel: 'plugin:p:main' };

async function load(featureField) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-reg-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-state-'));
  try {
    const dir = path.join(root, 'p');
    fs.mkdirSync(dir, { recursive: true });
    const manifest = { id: 'p', name: 'P', version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', provides: [], defaultMode: 'legacy' };
    if (featureField !== undefined) manifest.feature = featureField;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'index.js'), "'use strict';\nmodule.exports = { load() {}, start() {}, stop() {}, destroy() {} };\n");
    const logs = [];
    const registry = createRegistry({ core: { STATE_DIR: state }, appRoot: root, builtinRoot: root, externalRoot: path.join(state, 'plugins'), logger: (l, m) => logs.push(l + ':' + m) });
    const rows = await registry.loadAll();
    return { row: rows.find((r) => r.id === 'p'), logs };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
}

(async () => {
  await test('manifest feature: 正しい欄は残り、壊れた欄は捨てられてもプラグインは起動する', async () => {
    const ok = await load(GOOD);
    assert.strictEqual(ok.row.status, 'running');
    assert.deepStrictEqual(ok.row.manifest.feature, Object.assign({ tip: '', tipAliases: [] }, GOOD));
    const bad = await load({ label: 'x'.repeat(41) });
    assert.strictEqual(bad.row.status, 'running');
    assert.ok(!('feature' in bad.row.manifest));
    const odd = await load({ label: 'a', activation: 'rm -rf', level: 'zzz', needs: ['login:Bad Name', 'obs', 'obs', 5], openPanel: '../x', order: -3 });
    assert.strictEqual(odd.row.status, 'running');
    assert.deepStrictEqual(odd.row.manifest.feature, { label: 'a', hint: '', level: 'standard', activation: 'live', group: '', order: 9999, needs: ['obs'], openPanel: '', tip: '', tipAliases: [] });
    const none = await load(undefined);
    assert.ok(!('feature' in none.row.manifest));
    assert.strictEqual((await load('text')).row.status, 'running');
  });

  await test('buildFeatureList: 並び・状態・足りないもの・見せない行・feature の無い行', () => {
    const rows = [
      { id: 'timer', visible: true, mode: 'legacy', feature: { label: 'タイマー', activation: 'live', order: 60, needs: [], openPanel: 'plugin:timer:clock' } },
      { id: 'slot-niconico', visible: true, mode: 'legacy', feature: { label: 'ニコ生', activation: 'guide', order: 10, needs: ['login:niconico'], openPanel: 'plugin:site-niconico:status' } },
      { id: 'signal-monitor', visible: false, mode: 'shadow', feature: { label: '見張り', activation: 'shadow', level: 'advanced', order: 80, needs: ['obs'] } },
      { id: 'site-twitch', visible: true, mode: 'live' },
      { id: 'overlay-basic', visible: true, mode: 'shadow', feature: { label: 'オーバーレイ', activation: 'live', order: 70, needs: [] } }
    ];
    const list = buildFeatureList({ rows, flags: ['slot-niconico'], loginSites: [{ id: 'niconico', state: 'none' }], obsConnected: false });
    assert.deepStrictEqual(list.map((f) => f.id), ['slot-niconico', 'timer', 'overlay-basic']);
    const nico = findFeature(list, 'slot-niconico');
    assert.strictEqual(nico.on, true, '印で on');
    assert.deepStrictEqual(nico.needs, [{ kind: 'login', target: 'niconico', ok: false }]);
    assert.strictEqual(findFeature(list, 'timer').on, false);
    assert.strictEqual(findFeature(list, 'overlay-basic').on, true, 'shadow も入っている扱い');
    assert.strictEqual(findFeature(list, 'signal-monitor'), null, '見せない行は出ない');
    const unknown = buildFeatureList({ rows: [{ id: 'z', visible: true, mode: 'legacy', feature: { label: 'z', activation: 'live', needs: ['obs'] } }], flags: [], loginSites: null, obsConnected: null });
    assert.strictEqual(findFeature(unknown, 'z').needs[0].ok, null, '分からないときは null');
    assert.deepStrictEqual(buildFeatureList(null), [], '核だけにある機能は無い（P2 で空になった）');
  });

  await test('API: features.list は読むだけ・値を含まない。features.set は activation に従い、配信中は切れない', async () => {
    const real = createCore();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-api-'));
    const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), COOKIES_DIR: path.join(dir, 'cookies'), DATA_DIR: path.join(dir, 'data'), atomicWriteJsonSync: real.atomicWriteJsonSync };
    const flags = [];
    let liveCount = 0;
    // tips はプラグイン（K3）。核は tips.get を callInternal で読み、印は feature.toggled（持ち主は核）で渡す。ここでは偽の tips が受け取る
    const toggled = [];
    const bus = {
      publish(name, payload, info) {
        if (name !== 'feature.toggled') return 0;
        toggled.push([payload, info && info.source]);
        const i = flags.indexOf(payload.id);
        if (payload.on && i === -1) flags.push(payload.id);
        if (!payload.on && i !== -1) flags.splice(i, 1);
        return 1;
      }
    };
    const rows = [
      { id: 'timer', name: 'タイマー', kind: 'ui', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: [], audience: 'public', stability: 'stable', feature: { label: 'タイマー', hint: '', level: 'standard', activation: 'live', group: 'timer', order: 60, needs: [], openPanel: 'plugin:timer:clock' } },
      { id: 'slot-niconico', name: 'ニコ生', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: [], audience: 'public', stability: 'stable', feature: { label: 'ニコ生の自動枠取り', hint: '', level: 'standard', activation: 'guide', group: 'autocast', order: 10, needs: ['login:niconico'], openPanel: 'plugin:site-niconico:status' } },
      { id: 'dev-only', name: 'dev', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: [], audience: 'dev', stability: 'stable', feature: { label: '開発用', activation: 'shadow', level: 'standard', order: 90, needs: [] } }
    ];
    const api = createApi({
      core, confirmLive: true, bus,
      devMode: { get: () => ({ devMode: false, source: 'default' }) },
      getState() { return { product: 'marust', plugins: rows, destinations: { liveCount }, engineStatus: { connected: true } }; }
    });
    // ログインの状態はプラグイン site-login が出す（K3）。核は callInternal で読む
    api.registerPluginMethod('site-login', 'sites.loginStatus', { access: 'read', windowOnly: true, params: {} }, async () => ({ ok: true, sites: [{ id: 'niconico', type: 'cookie', state: 'none' }] }), { audience: 'public', builtin: true, roles: ['site.login@1'] });
    assert.deepStrictEqual(api.registerPluginMethod('tips', 'tips.get', { access: 'read', params: {} }, () => ({ ok: true, features: flags.slice() }), { audience: 'public', builtin: true, roles: ['tips.source@1'] }), { ok: true, method: 'tips.get' });
    const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
    const browser = { clientId: 'b1', kind: 'browser', permissions: ['read'] };
    try {
      const listed = await api.call('features.list', {}, browser);
      assert.strictEqual(listed.ok, true);
      assert.deepStrictEqual(listed.features.map((f) => f.id), ['slot-niconico', 'timer'], '開発用の行は出ない');
      assert.deepStrictEqual(findFeature(listed.features, 'slot-niconico').needs, [{ kind: 'login', target: 'niconico', ok: false }]);
      assert.ok(!/token|secret|cookie/i.test(JSON.stringify(listed)), '秘密に見える語を含まない');
      assert.strictEqual((await api.call('features.set', { id: 'timer', enabled: true }, browser)).error, 'forbidden');
      assert.strictEqual((await api.call('features.set', { id: 'nope', enabled: true }, win)).error, 'unknown-feature');
      assert.strictEqual((await api.call('features.set', { id: 'site-twitch', enabled: true }, win)).error, 'unknown-feature');
      // live の機能: モードを変える（確認の入力は求めない）。開く画面を返す
      assert.deepStrictEqual(await api.call('features.set', { id: 'timer', enabled: true }, win), { ok: true, id: 'timer', on: true, mode: 'live', openPanel: 'plugin:timer:clock' });
      const modes = JSON.parse(fs.readFileSync(path.join(core.SERVICES_DIR, 'marust-modes.json'), 'utf8'));
      assert.strictEqual(modes.plugins.timer, 'live');
      // 配信中は切れない（入れるのは通る）
      liveCount = 2;
      assert.strictEqual((await api.call('features.set', { id: 'timer', enabled: false }, win)).error, 'streaming');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(core.SERVICES_DIR, 'marust-modes.json'), 'utf8')).plugins.timer, 'live');
      liveCount = 0;
      assert.strictEqual((await api.call('features.set', { id: 'timer', enabled: false }, win)).mode, 'legacy');
      // guide の機能: モードは変えず、印だけ。モードのファイルに slot-niconico は出ない
      assert.deepStrictEqual(await api.call('features.set', { id: 'slot-niconico', enabled: true }, win), { ok: true, id: 'slot-niconico', on: true, openPanel: 'plugin:site-niconico:status' });
      assert.deepStrictEqual(flags, ['slot-niconico']);
      assert.deepStrictEqual(toggled, [[{ id: 'slot-niconico', on: true }, '#core']], '印は核が feature.toggled（source #core）で渡す');
      assert.ok(!('slot-niconico' in JSON.parse(fs.readFileSync(path.join(core.SERVICES_DIR, 'marust-modes.json'), 'utf8')).plugins));
      assert.strictEqual(findFeature((await api.call('features.list', {}, browser)).features, 'slot-niconico').on, true);
      // bulk-send は機能の一覧に無い（comment-send に統合）
      assert.strictEqual((await api.call('features.set', { id: 'bulk-send', enabled: true }, win)).error, 'unknown-feature');
      // CLI（native, requiresApproval !== true）からも features.set / modes.set を動かせる。承認待ち端末は forbidden
      const nativeCli = { clientId: 'cli-1', kind: 'native', permissions: ['read', 'write'] };
      const nativeMcp = { clientId: 'mcp-1', kind: 'native', requiresApproval: true, permissions: ['read', 'write'] };
      assert.strictEqual((await api.call('features.set', { id: 'timer', enabled: true }, nativeMcp)).error, 'forbidden');
      assert.deepStrictEqual(await api.call('features.set', { id: 'timer', enabled: true }, nativeCli), { ok: true, id: 'timer', on: true, mode: 'live', openPanel: 'plugin:timer:clock' });
      assert.strictEqual((await api.call('features.set', { id: 'timer', enabled: false }, nativeCli)).mode, 'legacy');
      assert.strictEqual((await api.call('modes.set', { id: 'timer', mode: 'live', confirmName: 'timer' }, nativeCli)).error, 'dev-only');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('同梱の manifest: feature は 5 つ・activation が決まっている・文字は日本語', () => {
    const root = path.join(__dirname, '..', 'plugins');
    const read = (rel) => JSON.parse(fs.readFileSync(C.resolveRel('plugins/' + rel), 'utf8'));
    const found = {
      'slot-niconico': read('sites/niconico/manifest.json').roles.slot.feature,
      'slot-youtube': read('sites/youtube/manifest.json').roles.slot.feature,
      timer: read('timer/manifest.json').feature,
      'overlay-basic': read('overlay-basic/manifest.json').feature,
      'signal-monitor': read('signal-monitor/manifest.json').feature
    };
    Object.keys(found).forEach((id) => { assert.ok(found[id] && found[id].label, id); assert.ok(/[぀-ヿ一-鿿]/.test(found[id].label), id); });
    assert.strictEqual(found['signal-monitor'].level, 'advanced');
    assert.strictEqual(found['slot-niconico'].activation, 'guide', '本物のサイトへ書く機能は guide（本人が決める）');
    assert.strictEqual(found['slot-youtube'].activation, 'guide');
    assert.ok(['timer', 'overlay-basic'].every((id) => found[id].activation === 'live'));
  });

  await test('画面: 機能パネルとメニューの入口。文字は strings.js から・プラグインという語は中級に出さない', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const STR = require('../plugins/ui-standard/shell/strings');
    const panel = read('plugins/ui-standard/shell/panels/features.js');
    ['features.list', 'features.set', 'STR.featuresStreaming', 'STR.featuresNeedLogin'].forEach((s) => assert.ok(panel.includes(s), s));
    assert.ok(!/プラグイン/.test(panel) && !/プラグイン/.test(STR.featuresMenu + STR.featuresPanelTitle + STR.featuresHint + STR.featuresHomeButton));
    const menu = read('plugins/ui-standard/shell/menubar.js');
    const first = menu.indexOf("['features', STR.featuresMenu]");
    assert.ok(first !== -1 && first < menu.indexOf("['plugin-manager'"), '機能を足すはツールのメニューの先頭');
    assert.ok(menu.includes("['plugin-manager', STR.pluginManagerMenuLabel, { min: 'advanced' }]"));
    assert.ok(require('./_ui-source').shellDocument().includes('data-panel="features"') && require('./_ui-source').shellDocument().includes('/plugins/ui-standard/shell/panels/features.js'));
    assert.ok(STR.featuresNeedLogin('Twitch').includes('Twitch'));
  });

  if (failed) { console.error('\n[p1] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] p1 features tests passed');
})();
