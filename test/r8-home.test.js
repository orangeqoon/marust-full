'use strict';
require('./_ui-inline');
const { hubSource } = require('./_ui-source');

/**
 * R6・R8: 初回の案内・ホーム画面・表示の細かさ。
 * ホスト側（設定の保存と検査・ホームの控え・uplink.last）と、画面の並べ方・言葉・読み込みの順を確かめる。偽物だけ。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

global.fetch = async function blockedFetch() { throw new Error('real fetch blocked'); };

const ROOT = path.join(__dirname, '..');
const { createUiSettings } = require('../host/layer1/ui-settings');
const { createHomeState } = require('../host/layer1/home-state');
const { createApi } = require('../host/layer1/api');
const { createCore } = require('../host/core/core-bridge');
const { createEventBus } = require('../host/core/event-bus');
const { createUplinkWorld } = require('./_uplink-world');
const { WINDOW_ID } = require('../host/layer1/clients');
const STR = require('../plugins/ui-standard/shell/strings');
const home = require('../plugins/ui-standard/shell/panels/home');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
const browser = { clientId: 'b1', kind: 'browser', permissions: ['read', 'write'] };

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

(async () => {
  await test('ui-settings: uiLevel・setupDone・setupStep・setupSkipped・setupSites を保存。範囲外・形の違いは拒否。ほかのキー（devMode）を壊さない', () => {
    const dir = tmp('r8-ui-');
    try {
      fs.mkdirSync(path.join(dir, 'data', 'marust'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'data', 'marust', 'ui-settings.json'), JSON.stringify({ devMode: true, uplinkMbps: 30 }));
      const ui = createUiSettings({ stateDir: dir });
      assert.strictEqual(ui.getView().uiLevel, '', '未設定なら空（既定は画面側で決める）');
      assert.strictEqual(ui.getView().setupDone, false);
      assert.strictEqual(ui.set({ uiLevel: 'expert' }).error, 'bad-value');
      assert.strictEqual(ui.set({ uiLevel: 3 }).error, 'bad-value');
      assert.strictEqual(ui.set({ setupStep: 21 }).error, 'bad-value');
      assert.strictEqual(ui.set({ setupStep: 1.5 }).error, 'bad-value');
      assert.strictEqual(ui.set({ setupSkipped: 'a b' }).error, 'bad-value');
      assert.strictEqual(ui.set({ setupSites: 'Twitch' }).error, 'bad-value', '大文字は拒否');
      assert.strictEqual(ui.set({ setupSites: 'x'.repeat(401) }).error, 'bad-value');
      assert.strictEqual(ui.set({ unknownKey: true }).error, 'bad-key');
      assert.strictEqual(ui.set({ uiLevel: 'standard', setupStep: 3, setupSkipped: 'obs,plugin', setupSites: 'twitch,youtube', setupDone: true }).ok, true);
      const view = ui.getView();
      assert.deepStrictEqual([view.uiLevel, view.setupStep, view.setupSkipped, view.setupSites, view.setupDone], ['standard', 3, ['obs', 'plugin'], ['twitch', 'youtube'], true]);
      assert.strictEqual(ui.set({ setupSkipped: '' }).ok, true, '空にできる');
      assert.deepStrictEqual(ui.getView().setupSkipped, []);
      const doc = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'marust', 'ui-settings.json'), 'utf8'));
      assert.strictEqual(doc.devMode, true);
      assert.strictEqual(doc.uplinkMbps, 30);
      assert.deepStrictEqual(Object.keys(ui.get()), ['showExperimental'], 'get() の形は変えない');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('ui-settings: 読めないファイルのときは readable:false（初回の案内を毎回出さないため）', () => {
    const dir = tmp('r8-ui2-');
    try {
      fs.mkdirSync(path.join(dir, 'data', 'marust'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'data', 'marust', 'ui-settings.json'), '{ broken');
      const ui = createUiSettings({ stateDir: dir });
      assert.strictEqual(ui.getView().readable, false);
      assert.strictEqual(ui.set({ setupDone: true }).error, 'unreadable');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('ui.getSettings / ui.setSettings: 既定の細かさは 開発者モード＝上級・そうでなければ初級。保存すれば保存が勝つ。設定はウィンドウだけ', async () => {
    const real = createCore();
    for (const dev of [false, true]) {
      const dir = tmp('r8-api-');
      const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), atomicWriteJsonSync: real.atomicWriteJsonSync };
      const ui = createUiSettings({ stateDir: dir, atomicWriteJsonSync: core.atomicWriteJsonSync });
      const api = createApi({ core, uiSettings: ui, devMode: { get: () => ({ devMode: dev, source: 'default' }) }, getState() { return { plugins: [] }; } });
      try {
        const first = await api.call('ui.getSettings', {}, browser);
        assert.strictEqual(first.uiLevel, dev ? 'advanced' : 'basic');
        assert.strictEqual(first.uiLevelSet, false);
        assert.strictEqual(first.setupDone, false);
        assert.strictEqual(first.readable, true);
        assert.strictEqual((await api.call('ui.setSettings', { uiLevel: 'standard' }, browser)).error, 'forbidden');
        assert.strictEqual((await api.call('ui.setSettings', { uiLevel: 'expert' }, win)).error, 'bad-value');
        assert.strictEqual((await api.call('ui.setSettings', { setupStep: 99 }, win)).error, 'bad-value');
        const saved = await api.call('ui.setSettings', { uiLevel: 'standard', setupStep: 2, setupSites: 'twitch' }, win);
        assert.deepStrictEqual([saved.ok, saved.uiLevel, saved.uiLevelSet, saved.setupStep, saved.setupSites], [true, 'standard', true, 2, ['twitch']]);
        assert.strictEqual((await api.call('ui.getSettings', {}, browser)).uiLevel, 'standard');
        const done = await api.call('ui.setSettings', { setupDone: true, setupStep: 0 }, win);
        assert.strictEqual(done.setupDone, true);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });

  await test('home-state: slot.acquired は reason と時刻だけ控える（枠 ID・チャット ID は持たない）。site.trouble は消すまで残る', async () => {
    const bus = createEventBus();
    const st = createHomeState({ bus, now: () => new Date('2026-10-07T09:00:00.000Z') });
    assert.deepStrictEqual(st.getState(), { slots: {}, alert: null });
    bus.publish('slot.acquired', { site: 'youtube', broadcastId: 'SECRETID', liveChatId: 'CHATID', reason: 'created', at: '2026-10-07T08:55:00.000Z' }, {});
    bus.publish('slot.acquired', { site: 'Niconico', liveId: 'lv123', reason: 'weird' }, {});
    bus.publish('slot.acquired', { site: '../x', reason: 'created' }, {});
    bus.publish('site.trouble', { site: 'youtube', job: 'slot', kind: 'failed', code: 'obs-stop-failed', note: 'free text' }, {});
    await new Promise((r) => setTimeout(r, 30));
    const got = st.getState();
    assert.deepStrictEqual(got.slots.youtube, { reason: 'created', at: '2026-10-07T08:55:00.000Z' });
    assert.deepStrictEqual(got.slots.niconico, { reason: 'reused', at: '2026-10-07T09:00:00.000Z' }, '知らない reason は reused、時刻が無ければ今');
    assert.strictEqual(Object.keys(got.slots).length, 2, '不正なサイト名は捨てる');
    assert.deepStrictEqual(got.alert, { site: 'youtube', job: 'slot', kind: 'failed', code: 'obs-stop-failed', at: '2026-10-07T09:00:00.000Z' });
    assert.ok(!JSON.stringify(got).includes('SECRETID') && !JSON.stringify(got).includes('CHATID') && !JSON.stringify(got).includes('lv123'));
    assert.deepStrictEqual(st.getState().alert, got.alert, '読んでも消えない');
    st.dismissAlert();
    assert.strictEqual(st.getState().alert, null);
    bus.publish('site.trouble', { site: 'twitcasting', job: 'title', kind: 'login-expired', code: 'login-expired' }, {});
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(st.getState().alert.site, 'twitcasting');
    bus.publish('auth.updated', { site: 'twitch' }, {});
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(st.getState().alert.site, 'twitcasting', '別サイトの更新では消えない');
    bus.publish('auth.updated', { site: 'twitcasting' }, {});
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(st.getState().alert, null, '対象サイトの auth.updated で login-expired が自動消去される');
    bus.publish('site.trouble', { site: 'youtube', job: 'slot', kind: 'login-expired', code: 'login-expired' }, {});
    await new Promise((r) => setTimeout(r, 30));
    bus.publish('auth.reauthCompleted', { site: 'youtube', state: 'succeeded' }, {});
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(st.getState().alert, null, 'auth.reauthCompleted 成功で自動消去される');
    st.stop();
  });

  await test('home.getState / home.dismissAlert / uplink.last: 読むだけは誰でも、消すのはウィンドウだけ。定期更新で uplink.estimate（OBS を読む）は呼ばない', async () => {
    const bus = createEventBus();
    const homeState = createHomeState({ bus });
    const w = await createUplinkWorld({ rates: [{ id: 'a', name: 'a', enabled: true, kbps: 5000, source: 'config' }], extraApi: { homeState } });
    const api = w.api;
    try {
      assert.deepStrictEqual(await api.call('uplink.last', {}, browser), { ok: true, last: null }, 'まだ計算していない');
      for (let i = 0; i < 5; i += 1) { await api.call('uplink.last', {}, browser); await api.call('home.getState', {}, browser); }
      assert.strictEqual(w.calls, 0, 'ホームの読み取りで OBS を読まない');
      await api.call('uplink.setSettings', { uplinkMbps: 10 }, win);
      const est = await api.call('uplink.estimate', {}, win);
      assert.strictEqual(est.verdict, 'ok');
      assert.strictEqual(w.calls, 1);
      const last = (await api.call('uplink.last', {}, browser)).last;
      assert.strictEqual(last.verdict, 'ok');
      assert.strictEqual(last.plannedKbps, 5000);
      assert.deepStrictEqual(Object.keys(last).sort(), ['at', 'plannedKbps', 'ratioPercent', 'unknownCount', 'uplinkMbps', 'verdict'], '対象の名前などは持たない');
      assert.strictEqual(w.calls, 1, 'uplink.last は estimate を呼ばない');
      assert.ok(!('noteUplink' in homeState) && !('uplinkLast' in homeState), '最後の判定はプラグインのメモリ。本体のホームの控えには無い');
      bus.publish('site.trouble', { site: 'niconico', job: 'title', kind: 'login-expired', code: 'login-expired' }, {});
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual((await api.call('home.getState', {}, browser)).alert.site, 'niconico');
      assert.strictEqual((await api.call('home.dismissAlert', {}, browser)).error, 'forbidden');
      assert.strictEqual((await api.call('home.getState', {}, browser)).alert.site, 'niconico', 'ブラウザでは消せない');
      assert.deepStrictEqual(await api.call('home.dismissAlert', {}, win), { ok: true });
      assert.strictEqual((await api.call('home.getState', {}, browser)).alert, null);
    } finally { w.done(); homeState.stop(); }
  });

  await test('uplink.last: OBS に失敗した計算は控えない（前の結果が残る）。プラグインを切ると uplink.* は unknown-method', async () => {
    const w = await createUplinkWorld({ rates: [{ id: 'a', name: 'a', enabled: true, kbps: 5000, source: 'config' }] });
    try {
      await w.api.call('uplink.estimate', {}, win);
      w.rates = new Error('x');
      assert.strictEqual((await w.api.call('uplink.estimate', {}, win)).error, 'not-connected');
      assert.strictEqual((await w.api.call('uplink.last', {}, browser)).last.verdict, 'no-uplink');
      w.modes['uplink-estimate'] = 'legacy';
      for (const m of ['uplink.last', 'uplink.estimate']) assert.deepStrictEqual(await w.api.call(m, {}, browser), { ok: false, error: 'unknown-method' }, m);
      assert.deepStrictEqual(await w.api.call('uplink.setSettings', { uplinkMbps: 5 }, win), { ok: false, error: 'unknown-method' });
    } finally { w.done(); }
  });

  await test('丸ストはコメントを受け取らない: chat-twitch は開発者用。一般の API・一般の画面（ホーム・案内）に「受け取る」が出ない', async () => {
    const manifest = JSON.parse(read('plugins-author/chat-twitch/manifest.json'));
    assert.strictEqual(manifest.audience, 'author');
    assert.strictEqual(manifest.defaultMode, 'legacy');
    const real = createCore();
    const dir = tmp('r8-recv-');
    const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), atomicWriteJsonSync: real.atomicWriteJsonSync };
    const rows = [{ id: 'chat-twitch', name: 'x', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: ['chat.source@1'], audience: manifest.audience, stability: manifest.stability, chatSource: 'twitch' }];
    const api = createApi({ core, confirmLive: true, devMode: { get: () => ({ devMode: false, source: 'default' }) }, uiSettings: createUiSettings({ stateDir: dir, atomicWriteJsonSync: core.atomicWriteJsonSync }), getState() { return { plugins: rows }; } });
    try {
      assert.strictEqual((await api.call('sites.setReceive', { site: 'twitch', receive: true }, win)).error, 'receive-disabled', '丸ストは当面コメントを受け取らない');
      const listed = await api.call('modes.list', {}, win);
      assert.strictEqual(listed.plugins.find((p) => p.id === 'chat-twitch').visible, false, '開発者モードがオフなら一般の画面に出ない');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    for (const rel of ['plugins/ui-standard/shell/panels/home.js', 'plugins/ui-standard/shell/setup.js']) {
      const src = read(rel);
      assert.ok(!/setReceive|sites\.setReceive|chat\.inlets|コメントを受け取る|receiveOn/.test(src), rel + ' に「受け取る」の操作が無い');
    }
    ['commentHint'].forEach((k) => assert.ok(/わんコメ/.test(STR[k]) && /送信/.test(STR[k]), 'コメントの案内はわんコメ＋送信だけ'));
  });

  await test('homeSiteRows: 一般に見える site-* だけ・基本サイトが先・配信先の状態をまとめる', () => {
    const rows = [
      { id: 'site-fc2', site: { name: 'FC2', tier: 'extra' }, audience: 'public', visible: true, stability: 'experimental', send: false },
      { id: 'site-youtube', site: { name: 'YouTube', tier: 'core' }, audience: 'public', visible: true, stability: 'stable', send: true },
      { id: 'site-twitch', site: { name: 'Twitch', tier: 'core' }, audience: 'public', visible: true, stability: 'stable', send: false },
      { id: 'site-twitcasting', site: { name: 'ツイキャス', tier: 'extra' }, audience: 'author', visible: true },
      { id: 'site-kick', site: { name: 'Kick', tier: 'extra' }, audience: 'public', visible: false },
      { id: 'sink-twitch', audience: 'public', visible: true },
      { id: 'site-nosite', audience: 'public', visible: true }
    ];
    const targets = [
      { id: 't1', site: 'youtube', state: 'live', enabled: true },
      { id: 't2', site: 'youtube', state: 'stopped', enabled: true },
      { id: 't3', site: 'twitch', state: 'reconnecting', enabled: false }
    ];
    const out = home.homeSiteRows(rows, targets);
    assert.deepStrictEqual(out.map((r) => r.site), ['youtube', 'twitch', 'fc2']);
    const yt = out[0];
    assert.deepStrictEqual([yt.name, yt.send, yt.destState, yt.destEnabled, yt.targets.length], ['YouTube', true, 'live', true, 2]);
    assert.deepStrictEqual([out[1].destState, out[1].destEnabled], ['connecting', false]);
    assert.deepStrictEqual([out[2].destState, out[2].experimental, out[2].destEnabled], ['none', true, false]);
    assert.deepStrictEqual(home.homeSiteRows(null, null), []);
  });

  await test('全部止める: home-stop-all があり broadcast.stopAll を呼ぶ。homeStopTargets は無い', () => {
    const src = read('plugins/ui-standard/shell/panels/home.js');
    assert.ok(src.includes("id: 'home-stop-all'"));
    assert.ok(src.includes("call('broadcast.stopAll', {})"));
    assert.ok(!src.includes('homeStopTargets'));
    assert.ok(!src.includes("id: 'home-stop'"));
    assert.ok(!src.includes("el('home-stop')"));
    assert.ok(src.includes('STR.homeStopAll'));
  });

  await test('題名の一斉送信: skip（送らなかった）は失敗と数えない。ウィンドウ以外では「配信先を使う」を押せない。案内: Esc・保存失敗の知らせ', () => {
    const src = read('plugins/ui-standard/shell/panels/home.js');
    assert.ok(src.includes("r.result === 'skip'") && src.includes('STR.homeApplySkipped'));
    assert.ok(src.includes('!can.write || !state.isWindow || !row.targets.length'));
    assert.ok(STR.homeSendConfirm('YouTube').includes('YouTube') && !STR.homeSendConfirm('YouTube').includes('site-'));
    const setup = read('plugins/ui-standard/shell/setup.js');
    assert.ok(setup.includes("ev.key === 'Escape'") && setup.includes('STR.setupSaveFailed'));
  });

  await test('言葉: ホーム・案内・表示の細かさの文に shadow / live / legacy / mode を出さない。基本の 3 スイッチの言葉がそろう', () => {
    const texts = [];
    Object.keys(STR).forEach((key) => {
      if (!/^(home|setup|level|switch|watch|comment)/.test(key)) return;
      const v = STR[key];
      if (typeof v === 'string') texts.push(v);
      else if (Array.isArray(v)) v.forEach((o) => texts.push(o.title, o.lead));
      else if (v && typeof v === 'object') Object.keys(v).forEach((k) => texts.push(v[k]));
    });
    texts.push(STR.homeSlotReady('created', '09:00'), STR.homeAlert('youtube', 'x'), STR.homeLineMargin('ok', '3 時間前'), STR.homeLoginFor('none'), STR.setupVerifyDest('Twitch', true));
    texts.forEach((t) => assert.ok(!/shadow|\blive\b|legacy|\bmode\b|モード/i.test(String(t)), '一般の言葉に出さない: ' + t));
    assert.ok(STR.switchTitleHint.includes('題名を送る') && STR.switchTitleHint.includes('実際に書き込みます'));
    assert.ok(STR.watchHint.includes('回線の見張り') && STR.watchHint.includes('読むだけ'));
    assert.ok(STR.switchObsHint.includes('OBS の操作'));
    assert.strictEqual(STR.sendOn, '題名を送る');
    assert.strictEqual(STR.homeSlotReady('switched', '').startsWith('配信枠: 用意できました'), true);
    assert.strictEqual(STR.setupSteps.length, 7, '案内は 7 手順');
    assert.deepStrictEqual(STR.setupSteps.map((s) => s.id), ['obs', 'plugin', 'using', 'wanted', 'keys', 'uplink', 'verify']);
    assert.ok(STR.homeLineMargin('unknown', '').includes('まだ分かりません。配信を始めると測れます'));
  });

  await test('画面の組み立て: home.js・setup.js は hub.js より前。ホームは PANELS の先頭・既定の配置の先頭。初級は配置固定。初回の案内は setupDone が無いときだけ・ウィンドウだけ', () => {
    const html = require('./_ui-source').shellDocument();
    const iStr = html.indexOf('/plugins/ui-standard/shell/strings.js'); const iHome = html.indexOf('/plugins/ui-standard/shell/panels/home.js'); const iSetup = html.indexOf('/plugins/ui-standard/shell/setup.js'); const iHub = html.indexOf('/plugins/ui-standard/shell/hub.js');
    assert.ok(iStr < iHome && iHome < iHub && iSetup < iHub && iSetup > 0);
    assert.ok(html.includes('data-menu="level"'));
    const hub = hubSource();
    assert.ok(/var PANELS = \[\n  \['home', 'ホーム'\]/.test(hub));
    assert.ok(hub.includes("addOne('home')"));
    assert.ok(hub.includes("if (uiLevel === 'basic') data = null"), '初級は保存した配置を使わない');
    assert.ok(hub.includes("disableDnd: uiLevel === 'basic'"));
    assert.ok(html.indexOf('/plugins/ui-standard/shell/panels/uplink.js') < iHome && iHome < html.indexOf('/plugins/ui-standard/shell/panels/about.js'), 'ホームの初期化は回線の次（読み込み順 = 初期化の順）');
    assert.ok(hub.includes('initRegisteredPanels();'));
    assert.ok(hub.includes('maybeOpenSetup()'));
    const setup = read('plugins/ui-standard/shell/setup.js');
    assert.ok(setup.includes("st.clientId !== 'local-window'"), 'ブラウザでは自動で開かない');
    assert.ok(setup.includes('s.setupDone !== true'));
    assert.ok(setup.includes('s.readable !== false'));
    assert.ok(!/broadcast\.start|engine\.start|slot\.|obs\.setControl\(\{ enabled: false|hub\.fanout/.test(setup.replace(/\/\*[\s\S]*?\*\//g, '')), '案内は配信も枠取りも題名送信もしない');
    assert.ok(/obs\.setControl/.test(setup), '配信先を作るための「OBS の操作」オンだけ、確認つきで');
    const bar = read('plugins/ui-standard/shell/menubar.js');
    assert.ok(bar.includes('openSetup(0)'));
    assert.ok(/levelAtLeast\('standard'\)/.test(bar));
    const css = read('plugins/ui-standard/shell/hub.css');
    assert.ok(css.includes('body[data-ui-level="basic"] .menu[data-menu="view"]'));
  });

  await test('ホーム: 定期更新は表示中だけ・速い 5 秒（金庫に触れない API）／ログインは 15 秒。uplink.estimate は呼ばない。site.trouble は消すまで残る', () => {
    const src = read('plugins/ui-standard/shell/panels/home.js');
    assert.ok(/HOME_FAST_MS = 15000/.test(src) && /HOME_SLOW_MS = 15000/.test(src), 'PLAN §4: 15 秒以上');
    assert.ok(/if \(visible\(\) && !panelDocument\(root\)\.hidden\) refreshFast\(\)/.test(src));
    assert.ok(/if \(visible\(\) && !panelDocument\(root\)\.hidden\) refreshSlow\(\)/.test(src));
    assert.ok(!src.includes('uplink.estimate'), 'ホームは estimate を呼ばない（uplink.last を読む）');
    assert.ok(src.includes("call('uplink.last'"));
    assert.ok(!/obs\.getConnection|secrets\./.test(src), '速い更新で金庫に触れない');
    assert.ok(src.includes('home.dismissAlert') && src.includes("STR.homeAlertDismiss"));
    assert.ok(src.includes('STR.homeSlotReady'), 'slot.acquired は「配信枠: 用意できました」にだけ使う');
    assert.ok(!/broadcastId|liveChatId|bliveIdb/.test(src), '枠 ID・チャット ID は画面に出さない');
  });

  if (failed) { console.error('\n[r8-home] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] r8 home tests passed');
})();
