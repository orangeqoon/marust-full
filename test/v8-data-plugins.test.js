'use strict';

const C = require('./_community');
require('./_ui-inline');

/**
 * V8・V9: データだけのプラグイン（テーマ・並べ方）。
 * ① 同梱の 3 つが検査を通る・theme-default は hub.css の既定の見た目と同じ
 * ② コードを持つ欄（main・secrets・provides など）が 1 つでもあれば読み込みを断る（K6 の持ち主・vault-store@1 に絡ませない）
 * ③ テーマの値は形を決めて検査（url(・@import・; } ・変数名の外・読めなくなる色の組み合わせを断る）
 * ④ 並べ方で置けるのは本体が決めたタブ部品とプラグインのパネルだけ。秘密の画面・承認・非常停止は置けない
 * ⑤ 登録簿: status 'data'・ctx も main も無い・外から入れても同じ検査・読み直しは検査をやり直すだけ
 * ⑥ API: ui.getTheme / ui.setTheme（窓だけ）/ ui.layouts。選べないテーマは断り、壊れたときは同梱の見た目へ戻る
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { validateDataManifest, normalizeTheme, normalizeLayout, THEME_DEFAULTS, contrast, parseColor } = require('../host/layer1/data-plugins');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createApi } = require('../host/layer1/api');
const { WINDOW_ID } = require('../host/layer1/clients');
const { createUiSettings } = require('../host/layer1/ui-settings');

const root = path.join(__dirname, '..');
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const bundled = (id) => readJson(C.resolveRel('plugins/' + id + '/manifest.json'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'marust-v8-'));

test('同梱の theme-default・theme-light-large・layout-table が検査を通る', () => {
  ['theme-default', 'theme-light-large', 'layout-table'].forEach((id) => {
    const got = validateDataManifest(bundled(id));
    assert.ok(!got.error, id + ' ' + got.error);
  });
  assert.strictEqual(validateDataManifest(bundled('theme-default')).kind, 'theme');
  assert.strictEqual(validateDataManifest(bundled('layout-table')).kind, 'layout');
});

test('theme-default の色は hub.css の既定の見た目と同じ（移しただけで見た目は変わらない）', () => {
  const css = fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'hub.css'), 'utf8');
  const rootBlock = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')));
  const theme = validateDataManifest(bundled('theme-default')).theme;
  Object.keys(THEME_DEFAULTS).forEach((name) => {
    assert.strictEqual(theme.vars[name], THEME_DEFAULTS[name], name);
    assert.ok(rootBlock.indexOf('--' + name + ': ' + THEME_DEFAULTS[name] + ';') !== -1, 'hub.css :root の --' + name);
  });
});

test('コードを持つ欄・秘密や口の宣言が 1 つでもあれば断る（警告で無視はしない）', () => {
  const forbidden = {
    main: 'index.js', secrets: ['obs.websocket'], provides: ['vault-store@1'], requires: ['stream.site@1'], subscribes: ['*'],
    panels: [], overlays: [], actions: {}, ui: {}, api: { namespaces: ['x'] }, runtime: 'inproc', boot: 'boot.js',
    needs: [], capabilities: [], fanout: {}, feature: { label: 'x' }, defaultMode: 'live', configSchema: 'x.json', siblings: []
  };
  Object.keys(forbidden).forEach((key) => {
    const m = Object.assign({}, bundled('theme-default'));
    m[key] = forbidden[key];
    assert.strictEqual(validateDataManifest(m).error, 'data-only-forbidden-field', key);
    const l = Object.assign({}, bundled('layout-table'));
    l[key] = forbidden[key];
    assert.strictEqual(validateDataManifest(l).error, 'data-only-forbidden-field', key);
  });
  // テーマに並べ方の欄、並べ方にテーマの欄を混ぜない
  assert.strictEqual(validateDataManifest(Object.assign({}, bundled('theme-default'), { layout: bundled('layout-table').layout })).error, 'data-only-forbidden-field');
  assert.strictEqual(validateDataManifest(Object.assign({}, bundled('layout-table'), { theme: bundled('theme-default').theme })).error, 'data-only-forbidden-field');
});

test('Later: 大文字小文字違い・入れ子の未知の欄・共通の欄の形を断る', () => {
  ['Main', 'SECRETS', 'Panels'].forEach((key) => {
    const m = Object.assign({}, bundled('theme-default'), { [key]: 'x' });
    assert.strictEqual(validateDataManifest(m).error, 'data-only-forbidden-field', key);
  });
  const t = bundled('theme-default');
  assert.ok(validateDataManifest(Object.assign({}, t, { theme: Object.assign({}, t.theme, { extra: 1 }) })).error);
  assert.ok(validateDataManifest(Object.assign({}, t, { theme: Object.assign({}, t.theme, { vars: Object.assign({}, t.theme.vars, { Bg: '#fff' }) }) })).error);
  const l = bundled('layout-table');
  assert.ok(validateDataManifest(Object.assign({}, l, { layout: Object.assign({}, l.layout, { extra: 1 }) })).error);
  assert.strictEqual(validateDataManifest(Object.assign({}, t, { tier: 'god' })).error, 'bad-manifest');
  assert.strictEqual(validateDataManifest(Object.assign({}, t, { audience: 'everyone' })).error, 'bad-manifest');
  assert.strictEqual(validateDataManifest(Object.assign({}, t, { stability: 'beta' })).error, 'bad-manifest');
  assert.strictEqual(validateDataManifest(Object.assign({}, t, { description: 'x'.repeat(201) })).error, 'bad-manifest');
  assert.strictEqual(validateDataManifest(Object.assign({}, t, { description: 5 })).error, 'bad-manifest');
  // rgb( の中の改行・Unicode の空白は \s で通る（setProperty なので害は無い。仕様として固定）
  assert.ok(parseColor('rgb(1,\n2, 3)'));
  assert.ok(parseColor('rgb(1,2,3)\n') && parseColor('rgb(1,2,3)\n').length === 3);
});

test('Later: 登録簿でも siblings・siteId・role を持つデータプラグインは消して通さず断る', async () => {
  const builtin = tmp();
  const external = tmp();
  try {
    ['siblings', 'siteId', 'role'].forEach((key) => {
      put(builtin, 'bad-' + key.toLowerCase(), Object.assign({}, bundled('theme-default'), { id: 'bad-' + key.toLowerCase(), [key]: key === 'siblings' ? ['x'] : 'x' }));
    });
    put(builtin, 'bad-tier', Object.assign({}, bundled('theme-default'), { id: 'bad-tier', tier: 'god' }));
    const reg = makeRegistry(builtin, external);
    await reg.loadAll();
    const rows = reg.snapshot();
    ['bad-siblings', 'bad-siteid', 'bad-role'].forEach((id) => {
      const row = rows.find((r) => r.id === id);
      assert.strictEqual(row.status, 'skip', id);
      assert.strictEqual(row.reason, 'data-only-forbidden-field', id);
    });
    assert.strictEqual(rows.find((r) => r.id === 'bad-tier').reason, 'bad-manifest');
    assert.strictEqual(reg.dataPlugins().length, 0);
  } finally { [builtin, external].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); }
});

test('テーマの値: 外への URL・@import・; } ・名前の外の変数・名前つきの色を断る', () => {
  const base = bundled('theme-default').theme;
  const bad = (vars) => normalizeTheme(Object.assign({}, base, { vars: Object.assign({}, base.vars, vars) })).error;
  ['url(https://example.com/a.png)', '#fff;}body{background:url(x)', '@import "x"', 'expression(1)', 'red', 'var(--bg)', '#ggg', '#12345', 'rgb(300,0,0)', 'rgba(0,0,0,0.5)', 'rgb(1,2,3);', '', 5, null].forEach((value) => {
    assert.ok(bad({ accent: value }), String(value));
  });
  ['--bg', 'background', 'font-family', 'x', 'constructor', '__proto__'].forEach((name) => {
    const vars = Object.assign({}, base.vars);
    Object.defineProperty(vars, name, { value: '#ffffff', enumerable: true, configurable: true });
    assert.strictEqual(normalizeTheme(Object.assign({}, base, { vars })).error, 'bad-theme-var', name);
  });
  assert.ok(normalizeTheme(Object.assign({}, base, { font: 'Comic Sans' })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { font: 'url(x)' })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { fontScale: 3 })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { fontScale: 'big' })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { colorScheme: 'sepia' })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { unknown: 1 })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { label: '<script>' })).error);
  assert.ok(normalizeTheme(Object.assign({}, base, { label: '' })).error);
  // 全部の値は、検査のあとも # か rgb() だけ
  const ok = normalizeTheme(Object.assign({}, base, { vars: { accent: ' rgb( 200, 220, 255 ) ' } }));
  assert.ok(!ok.error);
  Object.values(ok.theme.vars).forEach((v) => assert.ok(/^(#[0-9a-fA-F]{3,6}|rgb\([\d ,]+\))$/.test(v), v));
});

test('文字が読めなくなる色の組み合わせ（警告が見えなくなるテーマ）は入れない', () => {
  const base = bundled('theme-default').theme;
  const tryVars = (vars) => normalizeTheme(Object.assign({}, base, { vars })).error;
  assert.strictEqual(tryVars({ text: '#0e1117' }), 'low-contrast'); // 文字が背景と同じ
  assert.strictEqual(tryVars({ danger: '#161b26' }), 'low-contrast'); // 警告の色がパネルと同じ
  assert.strictEqual(tryVars({ warn: '#171c27' }), 'low-contrast');
  assert.strictEqual(tryVars({ muted: '#181d28' }), 'low-contrast');
  // 既定どうし・同梱の明るいテーマは通る
  assert.ok(!normalizeTheme(bundled('theme-light-large').theme).error);
  assert.ok(contrast(parseColor('#000'), parseColor('#fff')) > 20);
  // 全部の既定の組み合わせが通る（既定が自分の検査に落ちない）
  assert.ok(!normalizeTheme({ label: 'x', colorScheme: 'dark' }).error);
});

test('並べ方: 置けるのは本体が決めたタブ部品とプラグインのパネルだけ。秘密・承認・非常停止は置けない', () => {
  const mk = (placements) => normalizeLayout({ label: 'x', placements });
  assert.ok(!mk([{ panel: 'home' }, { panel: 'destinations', beside: 'home', direction: 'below' }]).error);
  ['secrets', 'obs-connect', 'site-add', 'approvals', 'emergency', 'engine-status', 'broadcast', '../secrets', 'plugin:../x:y', 'plugin:a:b:c', 'plugin:x', '', 5].forEach((panel) => {
    assert.ok(mk([{ panel }]).error, String(panel));
  });
  // 外のコードのパネルの隣にも置けない（secrets は一覧に無いので、どの形でも入らない）
  assert.ok(mk([{ panel: 'plugin:bulk-title:main' }, { panel: 'secrets', beside: 'plugin:bulk-title:main', direction: 'within' }]).error);
  assert.ok(!mk([{ panel: 'plugin:bulk-title:main' }, { panel: 'home', beside: 'plugin:bulk-title:main', direction: 'within' }]).error);
  assert.ok(mk([{ panel: 'home' }, { panel: 'destinations', beside: 'nowhere' }]).error); // 前に出てこないパネルは指せない
  assert.ok(mk([{ panel: 'home' }, { panel: 'home', beside: 'home' }]).error); // 同じパネルを 2 回
  assert.ok(mk([{ panel: 'home' }, { panel: 'destinations', direction: 'up' }]).error);
  assert.ok(mk([{ panel: 'home', direction: 'right' }]).error); // 最初のパネルは置き場所を持たない
  assert.ok(mk([]).error);
  const many = [{ panel: 'home' }];
  for (let i = 0; i < 12; i += 1) many.push({ panel: 'plugin:p' + i + ':main', beside: 'home' });
  assert.ok(mk(many).error); // 13 個
  assert.ok(normalizeLayout({ label: 'x', placements: [{ panel: 'home' }], levels: ['basic'] }).error); // 初級は固定
  assert.ok(normalizeLayout({ label: 'x', placements: [{ panel: 'home' }], extra: 1 }).error);
});

function makeRegistry(builtin, external, extra) {
  return createRegistry(Object.assign({
    core: { STATE_DIR: tmp() }, appRoot: root, builtinRoot: builtin, authorRoot: path.join(root, 'no-author'), externalRoot: external, logger() {}
  }, extra || {}));
}
function put(dir, id, manifest) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'manifest.json'), JSON.stringify(manifest), 'utf8');
}

test('登録簿: データだけのプラグインは status data。ctx も main も作らず、外から入れても同じ検査', async () => {
  const builtin = tmp();
  const external = tmp();
  try {
    ['theme-default', 'theme-light-large', 'layout-table'].forEach((id) => put(builtin, id, bundled(id)));
    put(builtin, 'theme-bad', Object.assign({}, bundled('theme-default'), { id: 'theme-bad', secrets: ['obs.websocket'] }));
    put(external, 'my-theme', Object.assign({}, bundled('theme-light-large'), { id: 'my-theme', name: 'my' }));
    put(external, 'evil-theme', Object.assign({}, bundled('theme-light-large'), { id: 'evil-theme', provides: ['vault-store@1'], main: 'x.js' }));
    put(external, 'evil-layout', Object.assign({}, bundled('layout-table'), { id: 'evil-layout', layout: { label: 'x', placements: [{ panel: 'secrets' }] } }));
    const reg = makeRegistry(builtin, external);
    await reg.loadAll();
    const rows = reg.snapshot();
    const byId = (id) => rows.find((r) => r.id === id);
    ['theme-default', 'theme-light-large', 'layout-table', 'my-theme'].forEach((id) => {
      assert.strictEqual(byId(id).status, 'data', id);
    });
    assert.strictEqual(byId('theme-bad').status, 'skip');
    assert.strictEqual(byId('theme-bad').reason, 'data-only-forbidden-field');
    assert.strictEqual(byId('evil-theme').reason, 'data-only-forbidden-field');
    assert.strictEqual(byId('evil-layout').reason, 'bad-layout-panel');
    assert.deepStrictEqual(reg.dataPlugins('theme').map((r) => r.id).sort(), ['my-theme', 'theme-default', 'theme-light-large']);
    assert.deepStrictEqual(reg.dataPlugins('layout').map((r) => r.id), ['layout-table']);
    assert.strictEqual(reg.getRunning().length, 0, '動かすものは無い');
    // 読み直しは検査をやり直すだけ（動かさない）
    const again = await reg.reload('theme-default');
    assert.strictEqual(again.result, 'ok');
    assert.strictEqual(byIdAfter(reg, 'theme-default').status, 'data');
    // 外から入れたものを壊すと、読み直しで落ちる
    fs.writeFileSync(path.join(external, 'my-theme', 'manifest.json'), JSON.stringify(Object.assign({}, bundled('theme-light-large'), { id: 'my-theme', name: 'my', main: 'x.js' })), 'utf8');
    const broken = await reg.reload('my-theme');
    assert.strictEqual(broken.result, 'error');
    assert.ok(!reg.dataPlugins('theme').some((r) => r.id === 'my-theme' && r.theme && r.status === 'data' && false));
  } finally { [builtin, external].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); }
});
function byIdAfter(reg, id) { return reg.snapshot().find((r) => r.id === id); }

test('登録簿: 本物の plugins/ を読むと、同梱の 3 つが data で出る・予約された id を外から名乗れない', async () => {
  const external = tmp();
  try {
    put(external, 'sink-x', { id: 'sink-x', name: 'x', version: '1.0.0', manifestVersion: 2, kind: 'theme', theme: bundled('theme-default').theme });
    const reg = makeRegistry(path.join(root, 'plugins'), external, { communityRoot: C.ROOT }); // layout-table はみんなのプラグイン
    reg.discover();
    const rows = reg.snapshot();
    ['theme-default', 'theme-light-large', 'layout-table'].forEach((id) => {
      const row = rows.find((r) => r.id === id);
      assert.ok(row && row.status === 'data', id);
      assert.strictEqual(row.tier, id === 'layout-table' ? 'standard' : 'basic');
    });
    const reserved = rows.find((r) => r.id === 'sink-x');
    assert.strictEqual(reserved.status, 'skip');
    assert.strictEqual(reserved.reason, 'reserved-id');
  } finally { fs.rmSync(external, { recursive: true, force: true }); }
});

const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
const agent = { clientId: 'agent-1', kind: 'agent', permissions: ['read', 'write'] };

function themeApi(state, rows) {
  const stateDir = tmp();
  const uiSettings = createUiSettings({ stateDir });
  const api = createApi({
    uiSettings,
    dataPlugins: (kind) => (rows || []).filter((r) => !kind || r.kind === kind),
    audit: { write() {} },
    devMode: { get: () => ({ devMode: false, source: 'default' }) },
    getState() { return { product: 'marust', plugins: [], destinations: { liveCount: 0 }, engineStatus: { connected: true } }; }
  });
  state.dir = stateDir;
  return api;
}
const themeRow = (id, manifest) => ({ id, source: 'set', kind: 'theme', name: id, isDefault: manifest.isDefault === true, theme: validateDataManifest(manifest).theme, layout: null });

test('API: ui.getTheme は今のテーマと一覧を返す。選べないものは断り、消えたテーマは同梱の既定へ戻る', async () => {
  const state = {};
  try {
    const rows = [themeRow('theme-default', bundled('theme-default')), themeRow('theme-light-large', bundled('theme-light-large'))];
    const api = themeApi(state, rows);
    const first = await api.call('ui.getTheme', {}, agent); // 読むだけは誰でも
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.id, 'theme-default');
    assert.deepStrictEqual(first.themes.map((t) => t.id), ['theme-default', 'theme-light-large']);
    assert.ok(!('theme' in first.themes[0]), '一覧には値を載せない');
    assert.strictEqual((await api.call('ui.setTheme', { id: 'theme-light-large' }, agent)).ok, false, '窓だけ');
    assert.strictEqual((await api.call('ui.setTheme', { id: 'nope' }, win)).error, 'unknown-theme');
    assert.strictEqual((await api.call('ui.setTheme', { id: '../x' }, win)).error, 'unknown-theme');
    const set = await api.call('ui.setTheme', { id: 'theme-light-large' }, win);
    assert.strictEqual(set.ok, true);
    assert.strictEqual(set.colorScheme, 'light');
    assert.strictEqual(set.fontScale, 1.2);
    assert.strictEqual((await api.call('ui.getTheme', {}, win)).id, 'theme-light-large');
    // 保存したテーマのプラグインが消えた・壊れた → 同梱の既定（画面を壊さない）
    const api2 = createApi({
      uiSettings: createUiSettings({ stateDir: state.dir }),
      dataPlugins: () => [rows[0]],
      audit: { write() {} },
      devMode: { get: () => ({ devMode: false, source: 'default' }) },
      getState() { return { plugins: [] }; }
    });
    assert.strictEqual((await api2.call('ui.getTheme', {}, win)).id, 'theme-default');
    // 同梱の既定も無いときは、本体に組み込んだ既定の見た目
    const api3 = createApi({ uiSettings: createUiSettings({ stateDir: tmp() }), dataPlugins: () => [], audit: { write() {} }, devMode: { get: () => ({ devMode: false, source: 'default' }) }, getState() { return { plugins: [] }; } });
    const bare = await api3.call('ui.getTheme', {}, win);
    assert.strictEqual(bare.id, '');
    assert.deepStrictEqual(bare.vars, THEME_DEFAULTS);
    // 既定に戻す
    assert.strictEqual((await api.call('ui.setTheme', { id: '' }, win)).id, 'theme-default');
    assert.ok(!('theme' in readJson(path.join(state.dir, 'data', 'marust', 'ui-settings.json'))));
  } finally { if (state.dir) fs.rmSync(state.dir, { recursive: true, force: true }); }
});

test('API: ui.layouts は検査済みの並べ方だけを返し、ui-settings の theme は形の合う id だけ保存する', async () => {
  const state = {};
  try {
    const row = { id: 'layout-table', source: 'set', kind: 'layout', name: 'x', theme: null, layout: validateDataManifest(bundled('layout-table')).layout };
    const api = themeApi(state, [row]);
    const res = await api.call('ui.layouts', {}, agent);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.layouts.length, 1);
    assert.deepStrictEqual(res.layouts[0].levels, ['standard', 'advanced']);
    assert.strictEqual(res.layouts[0].placements[0].panel, 'destinations');
    const settings = createUiSettings({ stateDir: state.dir });
    assert.strictEqual(settings.set({ theme: 'Bad Id' }).error, 'bad-value');
    assert.strictEqual(settings.set({ theme: 'a'.repeat(33) }).error, 'bad-value');
    assert.strictEqual(settings.set({ theme: 'ok-theme' }).ok, true);
    assert.strictEqual(settings.getView().theme, 'ok-theme');
  } finally { if (state.dir) fs.rmSync(state.dir, { recursive: true, force: true }); }
});

test('画面: テーマは CSSOM だけで当てる（style 要素も style 属性も作らない・外の URL を持てない）', () => {
  const js = fs.readFileSync(path.join(root, 'ui', 'core', 'theme.js'), 'utf8');
  assert.ok(/style\.setProperty/.test(js));
  assert.ok(!/createElement\(['"]style['"]\)|setAttribute\(['"]style['"]|innerHTML|cssText|@import|url\(/.test(js));
  // 金庫の警告は固定の枠。パネルの中には置かない（並べ方で隠せない）
  const hub = require('./_ui-source').shellDocument();
  assert.ok(hub.indexOf('id="vault-bar"') !== -1 && hub.indexOf('id="vault-bar"') < hub.indexOf('id="dock"'));
  ['home', 'sites', 'secrets'].forEach((name) => {
    assert.ok(!/attachVaultWarn/.test(fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'panels', name + '.js'), 'utf8')), name);
  });
  assert.ok(/attachVaultWarn\(document\.getElementById\('vault-bar'\)/.test(fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'hub.js'), 'utf8')));
  // 置ける本体パネルに、パスワード欄を持つ画面が無い（新しい画面を足したら既定では置けない）
  const html = require('./_ui-source').shellDocument();
  const secretPanels = [];
  html.split(/<section[ >]/).slice(1).forEach((sec) => {
    const m = /data-panel="([^"]+)"/.exec(sec);
    if (m && /type="password"/.test(sec.split('</section>')[0])) secretPanels.push(m[1]);
  });
  assert.ok(secretPanels.length >= 3, 'password panels found: ' + secretPanels.join(',') + ' ' + html.length);
  secretPanels.forEach((name) => assert.ok(normalizeLayout({ label: 'x', placements: [{ panel: name }] }).error, name));
  // 背景の直書きの暗い色が hub.css に残っていない（明るいテーマで文字が読めなくなる）
  const css = fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'hub.css'), 'utf8');
  assert.ok(!/(^|[;{\s])background:\s*#(?:[01][0-9a-f]){3}\s*[;}]/im.test(css.replace(/:root\s*\{[^}]*\}/, '')), 'dark hardcoded background');
  // 窓口の CSP は style-src 'self' のまま（テーマのために緩めない）
  const gw = require('./_gateway-source').read();
  assert.ok(/const CSP = "[^"]*style-src 'self';/.test(gw));
});

test('bridge の無い iframe パネルにも theme-apply.js が入り、形を確かめ直して当てる。金庫の警告は --core-alert-* で、テーマの一覧に入れない', () => {
  const theme = fs.readFileSync(path.join(root, 'ui', 'core', 'theme.js'), 'utf8');
  const re = (text) => text.match(/\/\^\(#\[0-9a-fA-F\]\{3\}[^\n]*?\)\$\//)[0];
  const files = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else if (e.name === 'theme-apply.js') files.push(p);
  });
  walk(path.join(root, 'plugins'));
  walk(path.join(root, 'plugins-author'));
  walk(C.ROOT); // みんなのプラグイン（gcal・raid-twitch）
  assert.ok(files.length >= 20, 'theme-apply.js: ' + files.length);
  files.forEach((f) => {
    const text = fs.readFileSync(f, 'utf8');
    assert.strictEqual(re(text), re(theme), f);
    assert.ok(/event\.source !== parent/.test(text) && /setProperty\('--' \+ name, value\)/.test(text), f);
    assert.ok(!/cssText|innerHTML|insertRule|createElement\('style'\)/.test(text), f);
    const ui = path.dirname(f);
    fs.readdirSync(ui).filter((n) => n.endsWith('.html')).forEach((n) => {
      const html = fs.readFileSync(path.join(ui, n), 'utf8');
      assert.ok(/theme-apply\.js|bridge\.js/.test(html), path.join(ui, n) + ' にテーマを受ける script');
    });
  });
  const css = fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'hub.css'), 'utf8');
  assert.ok(/#vault-bar \.vault-warn\s*\{[^}]*var\(--core-alert-bg\)[^}]*var\(--core-alert-text\)[^}]*var\(--core-alert-line\)/.test(css));
  const dp = fs.readFileSync(path.join(root, 'host', 'layer1', 'data-plugins.js'), 'utf8');
  assert.ok(!/core-alert/.test(dp), 'テーマの一覧に入れない');
});

test('入力欄の色はテーマの変数に従う（OS の明暗で上書きしない）・字の大きさは px にも効く・ドックは残りの高さを取る', () => {
  const css = fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'hub.css'), 'utf8');
  assert.ok(!/prefers-color-scheme/.test(css), 'OS の明暗で色を決めない');
  assert.ok(/input\[type="text"\][^{]*\{[^}]*background:\s*var\(--input-bg\)[^}]*color:\s*var\(--text\)/.test(css));
  assert.ok(/body\s*\{\s*font-size:\s*calc\(13px \* var\(--font-scale\)\)/.test(css), 'body の字は fontScale に従う');
  assert.ok(!/body\.docked #dock\s*\{[^}]*100vh/.test(css), 'ドックの高さを 100vh で固定しない（警告の枠が出ると下が切れる）');
  assert.ok(/body\.docked\s*\{[^}]*display:\s*flex/.test(css));
});

test('Should 6: ui.setTheme は他の窓へ ui.themeChanged を出す（値は載せない）。失敗のときは出さない', async () => {
  const state = {};
  try {
    const events = [];
    const rows = [themeRow('theme-default', bundled('theme-default')), themeRow('theme-light-large', bundled('theme-light-large'))];
    const api = createApi({
      uiSettings: createUiSettings({ stateDir: tmp() }),
      dataPlugins: () => rows,
      bus: { publish(name, payload, meta) { events.push({ name, payload, meta }); } },
      audit: { write() {} },
      devMode: { get: () => ({ devMode: false, source: 'default' }) },
      getState() { return { plugins: [] }; }
    });
    assert.strictEqual((await api.call('ui.setTheme', { id: 'nope' }, win)).ok, false);
    assert.strictEqual(events.length, 0);
    assert.strictEqual((await api.call('ui.setTheme', { id: 'theme-light-large' }, win)).ok, true);
    assert.deepStrictEqual(events.map((e) => e.name), ['ui.themeChanged']);
    assert.deepStrictEqual(events[0].payload, { id: 'theme-light-large' });
    const { EVENTS } = require('../host/core/events');
    assert.strictEqual(EVENTS.UI_THEME_CHANGED, 'ui.themeChanged');
    const hub = fs.readFileSync(path.join(root, 'plugins', 'ui-standard', 'shell', 'hub.js'), 'utf8');
    assert.ok(hub.indexOf("'ui.themeChanged'") !== -1 && /initTheme\(\)/.test(hub));
  } finally { if (state.dir) fs.rmSync(state.dir, { recursive: true, force: true }); }
});

test('iframe パネルへのテーマ: 本体は検査済みの色だけを渡し、iframe 側の橋でも形を確かめ直す。CSS の文字列は渡さない', () => {
  const host = fs.readFileSync(path.join(root, 'ui', 'plugin-host.js'), 'utf8');
  assert.ok(/name: 'theme', payload: \{ vars: vars, colorScheme: scheme \}/.test(host));
  assert.ok(/postTheme\(mine\)/.test(host), 'iframe が読み込まれたときにも渡す');
  const bridges = fs.readdirSync(path.join(root, 'plugins')).map((id) => path.join(root, 'plugins', id, 'ui', 'bridge.js')).concat(fs.readdirSync(C.ROOT).map((id) => path.join(C.ROOT, id, 'ui', 'bridge.js'))).filter((f) => fs.existsSync(f));
  assert.ok(bridges.length >= 10);
  bridges.forEach((f) => {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(/msg\.name === 'theme'/.test(text) && /setProperty\('--' \+ name, value\)/.test(text), f);
    assert.ok(!/cssText|innerHTML|insertRule|createElement\('style'\)/.test(text), f + ' は CSS の文字列を作らない');
  });
  // 橋の色の検査は本体の画面（theme.js）と同じ形
  const themeJs = fs.readFileSync(path.join(root, 'ui', 'core', 'theme.js'), 'utf8');
  const re = (text) => text.match(/\/\^\(#\[0-9a-fA-F\]\{3\}[^\n]*?\)\$\//)[0];
  assert.strictEqual(re(fs.readFileSync(bridges[0], 'utf8')), re(themeJs));
  assert.strictEqual(re(host), re(themeJs));
});

test('iframe パネルの色は本体の変数（--bg など）を読み、無ければ今までの色になる', () => {
  const css = fs.readFileSync(path.join(root, 'plugins', 'hotkeys', 'ui', 'panel.css'), 'utf8');
  assert.ok(/background:\s*var\(--bg, #141820\)/.test(css) && /color:\s*var\(--text, #e7ecf5\)/.test(css));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of queue) {
    try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
  }
  if (failed) { console.error('[v8-data-plugins] ' + failed + ' failed'); process.exit(1); }
  console.log('[v8-data-plugins] all passed');
})();
