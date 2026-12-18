'use strict';
require('./_ui-inline');
const { hubSource } = require('./_ui-source');

/**
 * M4 のあと、ユーザーが実際に使って出した直し（2026-10-07）:
 * 配信ボタン・ホームの統合・外部リンクを使っているブラウザで開く・OBS プラグインの入れ方ページ・
 * 一覧にないサイトの追加・自動枠取りの確認・見張りと Discord 通知の凍結・OBS 操作の向き（チェック＝止める）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

global.fetch = async function blockedFetch() { throw new Error('real fetch blocked'); };

const ROOT = path.join(__dirname, '..');
const { createApi } = require('../host/layer1/api');
const { createCore } = require('../host/core/core-bridge');
const { createUiSettings } = require('../host/layer1/ui-settings');
const { WINDOW_ID } = require('../host/layer1/clients');
const STR = require('../plugins/ui-standard/shell/strings');
const buttons = require('../plugins/ui-standard/shell/panels/destinations');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
const browser = { clientId: 'b1', kind: 'browser', permissions: ['read', 'write'] };

(async () => {
  await test('配信ボタン: 配信先をサイトごとの 1 ボタンにまとめる（配信中＞接続中＞停止）。結びつきのない配信先は名前で 1 ボタン', () => {
    global.siteLabel = (s) => ({ twitch: 'Twitch', youtube: 'YouTube' }[s] || s);
    const targets = [
      { id: 'a', name: 'tw1', site: 'twitch', destinationId: 'tw-a', state: 'stopped', enabled: true },
      { id: 'b', name: 'yt1', site: 'youtube', destinationId: 'yt-b', state: 'live', enabled: true },
      { id: 'c', name: 'yt2', site: 'youtube', destinationId: 'yt-c', state: 'connecting', enabled: false },
      { id: 'd', name: 'マイサイト', site: '', destinationId: '', state: 'reconnecting', enabled: true }
    ];
    const groups = buttons.streamGroups(targets, { twitch: 'ツイッチ' });
    assert.deepStrictEqual(groups.map((g) => [g.label, g.state]), [['ツイッチ', 'stopped'], ['YouTube', 'live'], ['マイサイト', 'connecting']]);
    assert.deepStrictEqual(groups[1].destIds, ['yt-b', 'yt-c']);
    assert.deepStrictEqual(groups[2].orphanIds, ['d']);
    assert.strictEqual(groups[1].enabled, true);
    assert.deepStrictEqual(buttons.streamGroups(null, null), []);
  });

  await test('配信ボタン: パネルは「配信ボタン」。ボタンだけ（チェック・表・操作欄・詳細は無い）。止まっている＝薄い赤・配信中＝明るい緑', () => {
    const html = require('./_ui-source').shellDocument();
    const panel = html.slice(html.indexOf('data-panel="destinations"'), html.indexOf('data-panel="features"'));
    assert.ok(panel.includes('<h2>配信ボタン</h2>') && panel.includes('全配信開始'));
    assert.ok(!panel.includes('全配信停止'));
    assert.ok(!/チェック|target-table|dest-summary|broadcast-check|詳細/.test(panel));
    assert.ok(hubSource().includes("['destinations', '配信ボタン']"));
    const css = read('plugins/ui-standard/shell/hub.css');
    assert.ok(/\.site-btn\.is-off \{[^}]*#4a2a2e/.test(css) && /\.site-btn\.is-live \{[^}]*#22c55e/.test(css));
    const src = read('plugins/ui-standard/shell/panels/destinations.js');
    assert.ok(src.includes("'is-live'") && src.includes("'is-off'") && src.includes('onToggle'));
    assert.ok(!/localStorage|secrets\./.test(src));
  });

  await test('ホーム: サイトの行と配信先は 1 つの表。詳細（キー差し替え・削除・リンク解除）は行の中。描き直しても開いたまま。キーは送ったらすぐ空にする', () => {
    const src = read('plugins/ui-standard/shell/panels/home.js');
    assert.ok(src.includes("'data-home-detail'") && src.includes('openDetails'));
    assert.ok(src.includes('if (sig === lastSig) return'), '変わっていなければ描き直さない（詳細が勝手に閉じない）');
    assert.ok(src.includes("input.value = ''") && src.includes("'engine.setKey'") && src.includes("'engine.remove'") && src.includes("'engine.unlink'"));
    assert.ok(!src.includes("openPanel('emergency')") && !src.includes('STR.homeLastResort'), '非常停止の入口はホームに重ねない');
    assert.ok(src.includes('streamRenderButtons(el(\'home-site-buttons\')'), 'ホームにもサイトごとのボタン');
  });

  await test('回線の見張り: manifest は上級へ（v3 §0-6。audience は public）・ホームの 1 行・回線のパネルの欄・メニューの行は開発者モードか上級（V5）', () => {
    assert.strictEqual(JSON.parse(read('plugins/signal-monitor/manifest.json')).audience, 'public');
    assert.ok(read('plugins/ui-standard/shell/panels/home.js').includes('var showWatch = devMode || isAdvanced();'));
    // 回線のパネルの見張りの欄は、パネルが iframe になったので無い（入／切は「機能」と signal-monitor の画面から）
    assert.ok(!hubSource().includes('signal-box'));
    // メニューの行は、パネルの manifest の menu（min: advanced・orDev）が決める（本体は名前を知らない。計画 X・P1）
    const panel = JSON.parse(read('plugins/signal-monitor/manifest.json')).panels.find((p) => p.menu);
    assert.ok(panel && panel.menu.min === 'advanced' && panel.menu.orDev === true);
    assert.ok(read('plugins/ui-standard/shell/menubar.js').includes("return levelAtLeast('advanced') || (menu.orDev === true && devMode);"));
  });

  await test('Discord 通知は凍結: manifest は dev、環境変数 MARUST_NOTIFY_DISCORD=1 でなければ送らない（Webhook も読まない）', async () => {
    assert.strictEqual(JSON.parse(read('plugins/notify-discord/manifest.json')).audience, 'dev');
    assert.ok(read('docs/FROZEN.md').includes('Discord 通知'));
    const saved = process.env.MARUST_NOTIFY_DISCORD;
    delete process.env.MARUST_NOTIFY_DISCORD;
    try {
      let fetched = 0;
      const mod = require('../plugins/notify-discord/index.js');
      const make = mod.createNotifyDiscord || (mod._test && mod._test.createNotifyDiscord);
      if (make) {
        const plugin = make({ fetch: async () => { fetched += 1; return { ok: true, status: 204 }; } });
        let secretReads = 0;
        plugin.load({ mode: () => 'live', secrets: { get: async () => { secretReads += 1; return { value: 'https://discord.com/api/webhooks/1/x' }; } }, logger() {}, pluginDir: os.tmpdir(), dataDir: os.tmpdir() });
        const res = await plugin.actions.sendTest({}, null);
        assert.strictEqual(res.error, 'frozen');
        assert.strictEqual(fetched, 0);
        assert.strictEqual(secretReads, 0);
      } else {
        assert.ok(read('plugins/notify-discord/index.js').includes("process.env.MARUST_NOTIFY_DISCORD !== '1'"));
      }
    } finally {
      if (saved === undefined) delete process.env.MARUST_NOTIFY_DISCORD; else process.env.MARUST_NOTIFY_DISCORD = saved;
    }
  });

  await test('外部リンクは使っているブラウザで開く: http / https だけ。ユーザー情報つき・長すぎる URL・file: は開かない', () => {
    const src = read('electron-main.js');
    const m = /function openInSystemBrowser\(url\) \{[\s\S]*?\n\}/.exec(src);
    assert.ok(m, 'openInSystemBrowser がある');
    const opened = [];
    const run = vm.runInNewContext('(function(shell){ ' + m[0] + '; return openInSystemBrowser; })', { URL })({ openExternal: (u) => { opened.push(u); } });
    assert.strictEqual(run('https://www.twitch.tv/dashboard/settings'), true);
    assert.strictEqual(run('http://127.0.0.1:18770/plugins/ui-standard/shell/guide/obs-plugin.html'), true);
    assert.strictEqual(run('file:///C:/Windows/system32/calc.exe'), false);
    assert.strictEqual(run('javascript:alert(1)'), false);
    assert.strictEqual(run('https://user:pass@example.com/'), false);
    assert.strictEqual(run('https://example.com/' + 'a'.repeat(2100)), false);
    assert.strictEqual(run('not a url'), false);
    assert.deepStrictEqual(opened, ['https://www.twitch.tv/dashboard/settings', 'http://127.0.0.1:18770/plugins/ui-standard/shell/guide/obs-plugin.html']);
    assert.ok(src.includes("openInSystemBrowser(details && details.url)") && src.includes('openInSystemBrowser(url)'), 'window.open と画面の外へのリンクの両方');
  });

  await test('OBS プラグインの入れ方: 説明ページがあり、案内・OBS とつなぐ・確かめのリンクから開く。丸ストは自動で入れない', () => {
    const page = read('plugins/ui-standard/shell/guide/obs-plugin.html');
    assert.ok(page.includes('obs-multi-rtmp.dll') && page.includes('C:\\ProgramData\\obs-studio\\plugins') && page.includes('自動で入れることはありません'));
    assert.ok(page.includes('うまくいかないとき'));
    assert.strictEqual(STR.obsPluginGuidePath, '/plugins/ui-standard/shell/guide/obs-plugin.html');
    assert.ok(!/docs\/GUIDE\.md/.test(STR.obsPlugin({ state: 'missing' })), '「GUIDE.md を見て」ではなくリンクにする');
    assert.ok(hubSource().includes('guideLink(STR.obsPluginGuideLink, STR.obsPluginGuidePath)'));
    assert.ok(read('plugins/ui-standard/shell/setup.js').includes('guideLink(STR.obsPluginGuideLink, STR.obsPluginGuidePath)'));
    const gateway = require('./_gateway-source').read();
    assert.ok(gateway.includes("'.png'") && gateway.includes("image/png"), '説明ページに画像を足せる');
  });

  await test('サイトを足す: 一覧にないサイト（RTMP の URL とキー）も足せる。キーは OBS にだけ渡して入力欄を空にする。違いの説明がある', () => {
    const hub = hubSource();
    assert.ok(hub.includes("var CUSTOM = '__custom__'") && hub.includes('STR.addSiteCustom') && hub.includes('STR.addSiteCustomNeedName'));
    assert.ok(require('./_ui-source').shellDocument().includes('id="site-add-name"') && require('./_ui-source').shellDocument().includes('このサイトを足す'));
    assert.ok(/一覧にないサイトも/.test(STR.addSiteGuide) && /OBS に 1 つ作って/.test(STR.addSiteGuide));
    const run = hub.slice(hub.indexOf("root.querySelector('#site-add-run')"), hub.indexOf('// 自動枠取り（部品を持つサイト）を使うか'));
    assert.ok(run.indexOf("keyEl.value = ''") !== -1 && run.indexOf("keyEl.value = ''") < run.indexOf("call('engine.create'"), '送る前に入力欄を空にする');
    assert.ok(!/console\.|localStorage|logLine/.test(run), 'キーをログや保存に回さない');
    assert.ok(hub.includes("function askAutoSlot(site)") && hub.includes("site.autoSlot !== true"));
  });

  await test('自動枠取り: sites.setAutoSlot は YouTube・ニコ生だけ・ウィンドウだけ。slot-<サイト> を live／legacy にする', async () => {
    const real = createCore();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm4b-slot-'));
    const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), atomicWriteJsonSync: real.atomicWriteJsonSync };
    const rows = [
      { id: 'slot-youtube', name: 'x', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: ['stream.slot@1'], audience: 'public', stability: 'stable' },
      { id: 'slot-niconico', name: 'x', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: ['stream.slot@1'], audience: 'public', stability: 'stable' }
    ];
    const api = createApi({ core, confirmLive: true, devMode: { get: () => ({ devMode: false, source: 'default' }) }, uiSettings: createUiSettings({ stateDir: dir, atomicWriteJsonSync: core.atomicWriteJsonSync }), getState() { return { plugins: rows }; } });
    try {
      assert.strictEqual((await api.call('sites.setAutoSlot', { site: 'youtube', enabled: true }, browser)).error, 'forbidden');
      assert.strictEqual((await api.call('sites.setAutoSlot', { site: 'twitch', enabled: true }, win)).error, 'bad-id');
      assert.deepStrictEqual(await api.call('sites.setAutoSlot', { site: 'youtube', enabled: true }, win), { ok: true, id: 'slot-youtube', on: true });
      const modes = JSON.parse(fs.readFileSync(path.join(core.SERVICES_DIR, 'marust-modes.json'), 'utf8'));
      assert.strictEqual(modes.plugins['slot-youtube'], 'live');
      assert.strictEqual(modes.plugins['slot-niconico'], undefined, '他は触らない');
      assert.deepStrictEqual(await api.call('sites.setAutoSlot', { site: 'youtube', enabled: false }, win), { ok: true, id: 'slot-youtube', on: false });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('OBS の操作は逆向き: チェック＝止める（使わない）。ふだん（外した状態）で配信の開始・停止が使える。案内が使える状態にする', () => {
    assert.ok(STR.obsControlLabel.includes('止める'));
    assert.ok(/ふだんはチェックを外したまま/.test(STR.obsControlHint));
    const hub = hubSource();
    assert.ok(hub.includes("call('obs.setControl', { enabled: !stopIt })") && hub.includes('controlEl.checked = res.control !== true'));
    const home = read('plugins/ui-standard/shell/panels/home.js');
    assert.ok(home.includes("call('obs.setControl', { enabled: !stopIt })") && home.includes('cb.checked = !state.controlOn'));
    assert.ok(read('plugins/ui-standard/shell/setup.js').includes("call('obs.setControl', { enabled: true })") && STR.setupKeysAutoOn.includes('押すまで始まりません'));
  });

  await test('画面の整理: 配信の経過時間・非常停止の重ね置き・回線の見張り・Discord は一般の画面から外す。タイマーは独立した窓', () => {
    const hub = hubSource();
    // 配信の経過時間のパネルはプラグイン session のパネルへ移った（K3）。本体の PANELS には無い
    assert.ok(!hub.includes("['session', '配信の経過時間'"));
    assert.ok(JSON.parse(read('plugins/session/manifest.json')).panels.some((p) => p.title === '配信の経過時間'));
    const bar = read('plugins/ui-standard/shell/menubar.js');
    assert.ok(bar.includes("['other', 'タイマー'") && !bar.includes("ids: ['metadata', 'session']"));
    const homeSrc = read('plugins/ui-standard/shell/panels/home.js');
    assert.ok(homeSrc.includes("id: 'home-stop-all'"));
    assert.ok(!homeSrc.includes("openPanel('emergency')"));
  });

  if (failed) { console.error('\n[m4b-feedback] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] m4b feedback tests passed');
})();
