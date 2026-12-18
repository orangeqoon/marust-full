'use strict';

const C = require('./_community');
require('./_ui-inline');
const { hubSource } = require('./_ui-source');
// W67: 画面の整理（エンジン表示なし・配信先の表から紐付け列を外す・サイト別の状態を 1 つの表に・分離ウィンドウ・使い方）
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(C.resolveRel(rel), 'utf8');

function test(name, fn) {
  try { fn(); console.log('ok ' + name); } catch (err) { console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); process.exit(1); }
}

test('engine panel is not in the default layout, the view menu, or the panel list', () => {
  const layout = JSON.parse(read('plugins/ui-standard/shell/default-layout.json'));
  assert.ok(layout.panels.indexOf('engine-status') === -1);
  assert.ok(read('plugins/ui-standard/shell/menubar.js').indexOf("'engine-status'") === -1);
  assert.ok(hubSource().indexOf("['engine-status', 'エンジン']") === -1);
});

test('destinations table has no link column', () => {
  const hub = hubSource();
  assert.ok(hub.indexOf('ひも付く配信先とサイト') === -1);
  assert.ok(hub.indexOf('dest-link') === -1);
});

test('site-wise plugin panels are folded into one status table', () => {
  const menubar = read('plugins/ui-standard/shell/menubar.js');
  assert.ok(menubar.indexOf('panelMenuRows') !== -1 && JSON.parse(read('plugins/comment-send/manifest.json')).panels[0].menu.key === 'comment', 'コメントの行は comment-send のパネルの menu の名乗りで出る');
  assert.ok(menubar.indexOf('plugin:(site|sink|chat)-') !== -1);
  const hub = hubSource();
  assert.ok(hub.indexOf("['sites', 'サイト別の状態']") !== -1);
  assert.ok(hub.indexOf('function initSites()') !== -1);
});

test('tabs and categories carry a short description', () => {
  const menubar = read('plugins/ui-standard/shell/menubar.js');
  assert.ok(menubar.indexOf('var PANEL_DESC') !== -1);
  assert.ok(menubar.indexOf('function tagTabs()') !== -1);
  assert.ok(/desc: '/.test(menubar));
});

test('popout opens only /ui/popout.html on the local gateway', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'ui', 'popout.html')));
  const main = read('electron-main.js');
  assert.ok(main.indexOf("parsed.pathname !== '/ui/popout.html'") !== -1);
  assert.ok(main.indexOf("parsed.port === '18770'") !== -1);
  assert.ok(hubSource().indexOf("popoutUrl: '/ui/popout.html'") !== -1);
  assert.ok(read('plugins/ui-standard/shell/core/dock.js').indexOf("dndStrategy: 'html5'") !== -1, 'ポップアウト間の分割ドラッグ');
});

test('timer: time first, then title, category, presets, mode last; guide is native and closes for good', () => {
  const html = read('plugins/timer/ui/clock.html');
  const order = ['id="display"', 'id="title"', 'id="category"', 'id="presets"', 'id="apply-duration"', 'id="start"', 'id="mode-countdown"'].map((k) => html.indexOf(k));
  assert.ok(order.every((v, i) => v !== -1 && (i === 0 || v > order[i - 1])), 'order ' + order.join());
  assert.ok(html.indexOf('時間') === -1 || html.indexOf('<label>時 ') === -1);
  const js = read('plugins/timer/ui/clock.js');
  assert.ok(js.indexOf("'plugin.timer.setPreset'") !== -1);
  assert.ok(js.indexOf("call('plugin.timer.start', labels())") !== -1);
  const menubar = read('plugins/ui-standard/shell/menubar.js');
  assert.ok(menubar.indexOf('function buildGuideSection(') !== -1);
  assert.ok(menubar.indexOf("setItem(GUIDE_KEY, '1')") !== -1);
  assert.ok(menubar.indexOf('function buildGcalSection(') !== -1);
});

test('W68: no sample panel, development/timer groups belong to Tools, broadcast buttons live in destinations', () => {
  const menubar = read('plugins/ui-standard/shell/menubar.js');
  // 見本のパネルは上のメニューに出さない（パネルの menu.in: none の名乗り。本体は名前を知らない）
  assert.ok(JSON.parse(read('plugins-author/sample-v2/manifest.json')).panels.every((p) => p.menu && p.menu.in === 'none') && menubar.indexOf('if (taken[row.id] || row.menu) return false') !== -1);
  assert.ok(menubar.indexOf("['watch', '開発中機能'") !== -1);
  assert.ok(menubar.indexOf("['other', 'その他の機能'") !== -1);
  assert.ok(menubar.indexOf("categoryRows('tools')") !== -1);
  assert.ok(menubar.indexOf("setAllLive(null)") !== -1);
  const hub = hubSource();
  assert.ok(hub.indexOf("function dropRetiredPanels()") !== -1);
  assert.ok(hub.indexOf('最大化 / 元に戻す') === -1);
  assert.ok(read('plugins/ui-standard/shell/panels/destinations.js').indexOf("panelRoot('destinations')") !== -1);
  assert.ok(read('plugins/dev-shadow/ui/modes.html').indexOf('id="force-live"') !== -1);
  assert.ok(menubar.indexOf('function watchTabDragOut()') !== -1);
});

test('表示カテゴリ: basic はホームのみ、standard は本体入口だけを残し、追加プラグインはToolsへ集約する', () => {
  const source = read('plugins/ui-standard/shell/menubar.js');
  const body = source.slice(source.indexOf('function categoryRows(where)'), source.indexOf('function openCategory'));
  const toolBody = source.slice(source.indexOf('function toolCategoryRows()'), source.indexOf('// カテゴリごとに 1 つのウィンドウ'));
  const titleId = 'plugin:bulk-title:main';
  const commentId = 'plugin:comment-send:main';
  const uplinkId = 'plugin:uplink-estimate:main';
  const makeRows = (uiLevel, devMode, panels) => {
    const known = new Set(['home', 'destinations', ...panels.map((row) => row.id)]);
    const panelMenuRows = (where) => panels.filter((row) => row.menu && (row.menu.in === 'view' ? 'tools' : row.menu.in) === where &&
      (!row.menu.min || row.menu.min !== 'advanced' || uiLevel === 'advanced' || (row.menu.orDev && devMode)));
    const fn = new Function('uiLevel', 'devMode', 'STR', 'pluginPanelRows', 'panelMenuRows', 'knownPanel', 'levelAtLeast',
      body + '\nreturn categoryRows();');
    return fn(uiLevel, devMode, {
      uiMenubar30: 'ホーム', uiMenubar31: '', uiMenubar32: 'OBS', uiMenubar33: '',
      uiMenubar38: '開発中機能', uiMenubar39: '', uiMenubar40: 'その他の機能', uiMenubar41: ''
    }, () => panels, panelMenuRows, (id) => known.has(id), (level) => level === 'standard' ? uiLevel !== 'basic' : uiLevel === 'advanced');
  };
  const makeTools = (uiLevel, devMode, panels) => {
    const known = new Set(panels.map((row) => row.id));
    const panelMenuRows = (where) => panels.filter((row) => row.menu && (row.menu.in === 'view' ? 'tools' : row.menu.in) === where &&
      (!row.menu.min || row.menu.min !== 'advanced' || uiLevel === 'advanced' || (row.menu.orDev && devMode)));
    const fn = new Function('uiLevel', 'devMode', 'STR', 'pluginPanelRows', 'panelMenuRows', 'knownPanel', 'levelAtLeast',
      toolBody + '\nreturn toolCategoryRows();');
    return fn(uiLevel, devMode, {
      uiMenubar38: '開発中機能', uiMenubar39: '', uiMenubar40: 'その他の機能', uiMenubar41: ''
    }, () => panels, panelMenuRows, (id) => known.has(id), (level) => level === 'standard' ? uiLevel !== 'basic' : uiLevel === 'advanced');
  };
  const panels = [
    { id: titleId, title: '題名とカテゴリ', menu: { key: 'title', in: 'view', order: 10 } },
    { id: commentId, title: 'コメント', menu: { key: 'comment', in: 'view', order: 20 } },
    { id: uplinkId, title: '回線の余裕' },
    { id: 'plugin:timer:clock', title: 'タイマー', menu: { key: 'timer', title: 'タイマー', in: 'tools', order: 20, min: 'advanced' } },
    { id: 'plugin:signal-monitor:signal', title: '回線の見張り', menu: { key: 'signal', title: '回線の見張り', in: 'tools', order: 30, min: 'advanced', orDev: false } },
    { id: 'plugin:monitor:main', title: '配信監視' },
    { id: 'plugin:generic:main', title: '便利な機能' }
  ];
  const basic = makeRows('basic', false, panels);
  assert.deepStrictEqual(basic.map((row) => row.key), ['home']);
  const standard = makeRows('standard', false, panels);
  const home = standard.find((row) => row.key === 'home');
  assert.deepStrictEqual(home.ids, ['home']);
  assert.ok(!standard.some((row) => row.ids.includes(titleId) || row.ids.includes(commentId)));
  assert.ok(!standard.some((row) => row.key === 'watch' || row.key === 'other' || row.title === '回線の見張り' || row.title === 'タイマー'));
  assert.ok(!standard.some((row) => row.ids.includes(uplinkId) || row.ids.includes('plugin:timer:clock')));
  assert.strictEqual(standard.filter((row) => row.ids.includes(titleId) || row.ids.includes(commentId)).length, 0);
  const noPlugins = makeRows('standard', false, []);
  assert.deepStrictEqual(noPlugins.find((row) => row.key === 'home').ids, ['home']);
  const standardDev = makeRows('standard', true, panels);
  assert.ok(!standardDev.some((row) => row.key === 'watch' || row.key === 'other' || row.ids.includes('plugin:signal-monitor:signal')));
  const advanced = makeRows('advanced', false, panels);
  assert.ok(!advanced.some((row) => row.ids.includes(titleId) || row.ids.includes(commentId)), 'advancedの表示から追加プラグインを外す');
  assert.ok(!advanced.some((row) => row.ids.includes('plugin:signal-monitor:signal') || row.ids.includes('plugin:timer:clock')), 'signal/timerは表示メニューに出さない');
  const advancedDev = makeRows('advanced', true, panels);
  assert.ok(!advancedDev.some((row) => row.key === 'watch' || row.key === 'other'), '開発中・その他カテゴリは表示メニューに出さない');

  assert.deepStrictEqual(makeTools('basic', false, panels), [], 'basicのToolsはreload以外のパネルを出さない');
  const standardTools = makeTools('standard', false, panels);
  assert.ok(standardTools.some((row) => row.ids.includes(titleId)) && standardTools.some((row) => row.ids.includes(commentId)), 'standardのToolsに追加プラグインを出す');
  assert.ok(!standardTools.some((row) => row.key === 'signal' || row.key === 'timer' || row.key === 'watch' || row.key === 'other'));
  assert.ok(!makeTools('standard', true, panels).some((row) => row.key === 'signal' || row.key === 'timer' || row.key === 'watch' || row.key === 'other'));
  const advancedTools = makeTools('advanced', false, panels);
  assert.ok(advancedTools.some((row) => row.key === 'signal') && advancedTools.some((row) => row.key === 'timer'), 'advancedのToolsにsignal/timerを出す');
  assert.ok(advancedTools.some((row) => row.key === 'other') && !advancedTools.some((row) => row.key === 'watch'), 'advanced非devはその他だけ');
  const advancedDevTools = makeTools('advanced', true, panels);
  assert.ok(advancedDevTools.some((row) => row.key === 'watch') && advancedDevTools.some((row) => row.key === 'other'), 'advanced/devのToolsに開発中・その他を出す');
});

test('中級ホームは初級と同じ簡易フォームを使い、追加機能は別タブに残す', () => {
  const home = read('plugins/ui-standard/shell/panels/home.js');
  const css = read('plugins/ui-standard/shell/hub.css');
  assert.ok(home.includes('function isSimpleHome()'));
  assert.ok(home.includes('if (isSimpleHome()) { openSiteModal(g); return; }'));
  assert.ok(css.includes('body[data-ui-level="standard"] .home > .timer-setup'));
  assert.ok(css.includes('body[data-ui-level="standard"] .home > #home-sites'));
});

console.log('[marust] w67 tests passed');
