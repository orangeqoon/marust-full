'use strict';

/**
 * R16: サイト 1 つ＝プラグイン 1 つ（plugins/sites/<site>/）。設計は docs/reviews/Q-2026-10-07-r16-design.md。
 *  1. レジストリの展開: 1 つの manifest → 役目（site・sink・slot）ごとの記録。内部 id は <役目>-<site>（今までと同じ）。
 *  2. モードのキー "<site>:<役目>": 書き込み・読み取り（旧キー・導いたキーの別名）・API の別名の入口。
 *  3. 起動時 1 回の移しかえ（host/modes-migrate.js）。
 *  4. パネルは同じサイトの兄弟の操作だけ呼べる。
 *  5. 実物の plugins/sites/twitch が展開され、旧 id のまま動く。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRegistry } = require('../host/layer1/plugin-registry');
const modes = require('../host/layer1/modes');
const { migrateModeKeys } = require('./_legacy-migrate');
const { createCore } = require('../host/core/core-bridge');
const { createApi } = require('../host/layer1/api');
const { WINDOW_ID } = require('../host/layer1/clients');
const panelMessages = require('../host/layer1/panel-messages');

const ROOT = path.join(__dirname, '..');

let failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }
function writeJson(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data, null, 2)); }

const PLUGIN_SRC = [
  "'use strict';",
  'module.exports = {',
  '  load(ctx) { module.exports.ctx = ctx; }, start() {}, stop() {}, destroy() {},',
  '  isConfigured() { return true; }, health() { return { ok: true }; },',
  '  updateMetadata() { return { ok: true }; },',
  "  sendComment() { return { ok: true }; }, getStatus() { return { ok: true }; }",
  '};'
].join('\n');

/** 偽のサイトのフォルダ: <root>/sites/<site>/manifest.json と役目のファイル。 */
function writeSite(root, site, patch) {
  const dir = path.join(root, 'sites', site);
  const manifest = Object.assign({
    id: site,
    name: site.toUpperCase(),
    version: '1.0.0',
    manifestVersion: 2,
    runtime: 'inproc',
    secrets: [site + '.oauth'],
    audience: 'public',
    stability: 'stable',
    site: { id: site, name: site.toUpperCase(), tier: 'extra' },
    roles: {
      site: { main: 'site.js', provides: ['stream.site@1', 'ui.panel@1'], secrets: [site + '.oauth'], panels: [{ name: 'status', title: site, file: 'ui/panel.html' }], actions: { getStatus: 'read' } },
      sink: { name: site + ' コメント送信', main: 'sink.js', provides: ['chat.sink@1'], secrets: [site + '.oauth'] }
    }
  }, patch || {});
  writeJson(path.join(dir, 'manifest.json'), manifest);
  ['site.js', 'sink.js', 'slot.js'].forEach((name) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), PLUGIN_SRC); });
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ui', 'panel.html'), '<!doctype html><title>x</title>');
  return dir;
}

function registryFor(root, extra) {
  return createRegistry(Object.assign({
    appRoot: root,
    builtinRoot: root,
    authorRoot: path.join(root, '_no_author'),
    core: { STATE_DIR: path.join(root, 'state') },
    logger: function () {}
  }, extra || {}));
}

// ---------------------------------------------------------------- 1. 展開
test('展開: 1 つの manifest が役目ごとの記録になる。内部 id は <役目>-<site>・sinkFor・siblings・secrets の部分集合', () => {
  const root = tmp('r16-reg-');
  try {
    writeSite(root, 'demo');
    const rows = registryFor(root).discover().filter((r) => r.siteId === 'demo');
    assert.deepStrictEqual(rows.map((r) => r.id).sort(), ['sink-demo', 'site-demo']);
    const site = rows.find((r) => r.id === 'site-demo');
    const sink = rows.find((r) => r.id === 'sink-demo');
    assert.strictEqual(site.status, 'accepted');
    assert.strictEqual(sink.status, 'accepted');
    assert.deepStrictEqual([site.role, site.modeKey, sink.role, sink.modeKey], ['site', 'demo:site', 'sink', 'demo:sink']);
    assert.deepStrictEqual(sink.manifest.sinkFor, ['demo']);
    assert.strictEqual(site.manifest.sinkFor, undefined);
    assert.deepStrictEqual(site.manifest.siblings.slice().sort(), ['sink-demo', 'site-demo']);
    assert.deepStrictEqual(sink.manifest.secrets, ['demo.oauth']);
    assert.strictEqual(site.manifest.site.id, 'demo', 'サイトの説明は site の役目にだけ付く');
    assert.strictEqual(sink.manifest.site, undefined);
    assert.strictEqual(sink.manifest.name, 'demo コメント送信');
    assert.strictEqual(site.manifest.audience, 'public');
    assert.ok(site.manifest.main === 'site.js' && sink.manifest.main === 'sink.js');
    assert.strictEqual(site.dir, sink.dir, '役目は同じフォルダを共有する');
  } finally { rm(root); }
});

test('展開: 役目の名前が 3 つ以外・secrets のはみ出し・id とフォルダ名の違い・main 無しは拒否。トップの main は無視', () => {
  const root = tmp('r16-bad-');
  try {
    writeSite(root, 'badrole', { roles: { chat: { main: 'site.js' } } });
    writeSite(root, 'leaky', { roles: { site: { main: 'site.js', secrets: ['other.oauth'] } } });
    writeSite(root, 'nomain', { roles: { site: { provides: ['stream.site@1'] } } });
    writeSite(root, 'mismatch', { id: 'other' });
    writeSite(root, 'topmain', { main: 'evil.js', provides: ['stream.site@1'] });
    const rows = registryFor(root).discover();
    const reasonOf = (site) => rows.find((r) => r.id === site || r.siteId === site);
    assert.strictEqual(reasonOf('badrole').reason, 'bad-role');
    assert.strictEqual(reasonOf('leaky').reason, 'secrets-not-in-site');
    assert.strictEqual(reasonOf('nomain').reason, 'missing-field');
    assert.strictEqual(reasonOf('mismatch').reason, 'id-mismatch');
    ['badrole', 'leaky', 'nomain', 'mismatch'].forEach((s) => assert.strictEqual(reasonOf(s).status, 'skip'));
    const top = rows.filter((r) => r.siteId === 'topmain');
    assert.strictEqual(top.length, 2);
    assert.ok(top.every((r) => r.status === 'accepted' && r.manifest.main !== 'evil.js'), 'トップの main は使わない');
  } finally { rm(root); }
});

test('展開: 役目に secrets を書かなければ秘密なし（最小権限）。同じ id の旧フォルダと両方あれば 1 つだけ動く', async () => {
  const root = tmp('r16-dup-');
  try {
    writeSite(root, 'demo', { roles: { site: { main: 'site.js', provides: ['stream.site@1'] } } });
    const old = path.join(root, 'site-demo');
    writeJson(path.join(old, 'manifest.json'), { id: 'site-demo', name: 'old', version: '0.1.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', provides: ['stream.site@1'] });
    fs.writeFileSync(path.join(old, 'index.js'), PLUGIN_SRC);
    const registry = registryFor(root);
    const rows = registry.discover().filter((r) => r.id === 'site-demo');
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(rows.map((r) => r.status).sort(), ['accepted', 'skip']);
    assert.ok(rows.find((r) => r.status === 'skip').reason === 'id-collision-skipped');
    await registry.loadAll();
    assert.strictEqual(registry.getRunning().filter((r) => r.id === 'site-demo').length, 1);
    const siteRow = rows.find((r) => r.siteId === 'demo');
    assert.deepStrictEqual(siteRow ? siteRow.manifest.secrets : [], [], '役目に secrets を書かなければ空');
  } finally { rm(root); }
});

test('単品の reload はその役目だけ、一括は同じサイトをまとめて読み直す', async () => {
  const root = tmp('r16-reload-');
  try {
    writeSite(root, 'demo');
    const registry = registryFor(root);
    await registry.loadAll();
    assert.deepStrictEqual(registry.getRunning().map((r) => r.id).sort(), ['sink-demo', 'site-demo']);
    const before = registry.getRunning().map((r) => r.instance);
    const result = await registry.reload('sink-demo');
    assert.strictEqual(result.id, 'sink-demo');
    assert.strictEqual(result.result, 'ok');
    assert.deepStrictEqual(registry.getRunning().map((r) => r.id).sort(), ['sink-demo', 'site-demo']);
    const siteBefore = registry.getRunning().find((r) => r.id === 'site-demo').instance;
    const sinkBefore = registry.getRunning().find((r) => r.id === 'sink-demo').instance;
    assert.ok(before.includes(siteBefore), 'sink reload must leave site instance intact');
    // 別の役目の manifest が変わっても、指定していない役目は動かしたまま。
    const file = path.join(root, 'sites', 'demo', 'manifest.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    m.roles.sink.main = 'missing-file.js';
    fs.writeFileSync(file, JSON.stringify(m));
    const again = await registry.reload('site-demo');
    assert.strictEqual(again.result, 'ok');
    const sink = registry.snapshot().find((r) => r.id === 'sink-demo');
    assert.strictEqual(sink.status, 'running');
    assert.strictEqual(registry.getRunning().find((r) => r.id === 'sink-demo').instance, sinkBefore);
    assert.strictEqual((await registry.reload('sink-demo')).result, 'error');
    assert.notStrictEqual(registry.snapshot().find((r) => r.id === 'sink-demo').status, 'running');
    assert.ok(before.length === 2);
    const all = await registry.reloadAll();
    assert.deepStrictEqual(all.map((r) => r.id).filter((id, i, a) => a.indexOf(id) === i), all.map((r) => r.id), 'reloadAll は役目を 1 回ずつ');
  } finally { rm(root); }
});

// ---------------------------------------------------------------- 2. モードのキー
test('モード: 書き込みは新しいキー。旧キーが残っていれば消す。読み取りは 新キー → 旧 id → 導いたキー の順', () => {
  const dir = tmp('r16-modes-');
  try {
    const core = Object.assign({}, createCore(), { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services') });
    const file = modes.modesPath(core);
    modes.setModeKeys([['site-twitch', 'twitch:site'], ['sink-twitch', 'twitch:sink']]);
    writeJson(file, { plugins: { 'site-twitch': 'live', 'site-youtube': 'shadow', 'youtube:sink': 'live', 'chat-twitch': 'legacy' } });
    const read = () => modes.readModesDocument(core);
    assert.strictEqual(modes.explainMode('site-twitch', read(), false, 'legacy').mode, 'live', '旧 id だけでも読める');
    assert.strictEqual(modes.explainMode('site-youtube', read(), false, 'legacy').mode, 'shadow', '知らないサイトは旧 id のまま');
    assert.strictEqual(modes.explainMode('sink-youtube', read(), false, 'legacy').mode, 'live', '新キーしか無ければ、旧 id から導いたキーで読める（コミットを戻したあと用）');
    const wrote = modes.setPluginMode(core, 'site-twitch', 'shadow');
    assert.deepStrictEqual([wrote.ok, wrote.from, wrote.mode], [true, 'live', 'shadow']);
    let doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(doc.plugins['twitch:site'], 'shadow');
    assert.ok(!('site-twitch' in doc.plugins), '旧キーは消える');
    assert.strictEqual(doc.plugins['chat-twitch'], 'legacy', 'ほかは触らない');
    // キーそのものを渡してもよい
    assert.strictEqual(modes.setPluginMode(core, 'twitch:sink', 'live').ok, true);
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(doc.plugins['twitch:sink'], 'live');
    assert.strictEqual(modes.setPluginMode(core, 'bad key!', 'live').error, 'bad-id');
    assert.strictEqual(modes.setPluginMode(core, 'twitch:chat', 'live').error, 'bad-id');
    // サイトのプラグインではない id は、今までどおり id のまま
    assert.strictEqual(modes.modeKeyOf('obs-engine'), 'obs-engine');
    modes.setPluginMode(core, 'obs-engine', 'live');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).plugins['obs-engine'], 'live');
  } finally { modes.setModeKeys([]); rm(dir); }
});

test('API: modes.set は旧 id でもモードのキーでも通り、キーで来たら aliasOf を返す。書くのは新しいキー', async () => {
  const dir = tmp('r16-api-');
  try {
    const real = createCore();
    const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), COOKIES_DIR: path.join(dir, 'cookies'), DATA_DIR: path.join(dir, 'data'), atomicWriteJsonSync: real.atomicWriteJsonSync };
    modes.setModeKeys([['site-twitch', 'twitch:site']]);
    const rows = [{ id: 'site-twitch', name: 'Twitch', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: [], audience: 'public', stability: 'stable', site: { id: 'twitch', name: 'Twitch', tier: 'core' } }];
    const api = createApi({ core, confirmLive: true, audit: { write() {} }, devMode: { get: () => ({ devMode: true, source: 'default' }) }, getState() { return { product: 'marust', plugins: rows }; } });
    const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
    const byId = await api.call('modes.set', { id: 'site-twitch', mode: 'live', confirmName: 'site-twitch' }, win);
    assert.deepStrictEqual(byId, { ok: true, id: 'site-twitch', mode: 'live' });
    const file = path.join(dir, 'services', 'marust-modes.json');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).plugins, { 'twitch:site': 'live' });
    const sh = await api.call('modes.set', { id: 'twitch:site', mode: 'shadow' }, win);
    assert.strictEqual(sh.aliasOf, 'twitch:site');
    assert.strictEqual(sh.id, 'site-twitch');
    assert.strictEqual((await api.call('modes.set', { id: 'nope:site', mode: 'shadow' }, win)).error, 'unknown-plugin');
    const listed = await api.call('modes.list', {}, win);
    assert.strictEqual(listed.plugins.find((p) => p.id === 'site-twitch').mode, 'shadow');
  } finally { modes.setModeKeys([]); rm(dir); }
});

// ---------------------------------------------------------------- 3. 移しかえ
function migrateSetup(files) {
  const root = tmp('r16-mig-');
  writeSite(root, 'twitch');
  const registry = registryFor(root);
  registry.discover();
  const real = createCore();
  const core = { STATE_DIR: path.join(root, 'state'), atomicWriteJsonSync: real.atomicWriteJsonSync };
  const file = modes.modesPath(core);
  if (files !== undefined) writeJson(file, files);
  const events = [];
  const audits = [];
  const logs = [];
  const run = () => migrateModeKeys({ core, registry, bus: { publish(name, payload) { events.push([name, payload]); } }, audit: { write(row) { audits.push(row); } }, logger: (l, m) => logs.push(m) });
  return { root, file, run, events, audits, logs, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('移しかえ (a)(b): 旧キーだけ → 新キーへ。.bak・modes.changed・監査は 1 回。2 回目は何もしない', () => {
  const t = migrateSetup({ default: 'legacy', plugins: { 'site-twitch': 'live', 'sink-twitch': 'shadow', 'site-youtube': 'live', 'chat-twitch': 'live', 'obs-engine': 'live' } });
  try {
    const res = t.run();
    assert.deepStrictEqual([res.ok, res.moved, res.removed], [true, 2, 0]);
    assert.deepStrictEqual(t.read(), { default: 'legacy', plugins: { 'twitch:site': 'live', 'twitch:sink': 'shadow', 'site-youtube': 'live', 'chat-twitch': 'live', 'obs-engine': 'live' } });
    assert.ok(fs.existsSync(t.file + '.r16.bak'));
    assert.strictEqual(JSON.parse(fs.readFileSync(t.file + '.r16.bak', 'utf8')).plugins['site-twitch'], 'live', '.bak は移す前');
    assert.strictEqual(t.events.length, 1);
    assert.strictEqual(t.events[0][0], 'modes.changed');
    assert.strictEqual(t.audits.length, 1);
    assert.deepStrictEqual(t.audits[0].paramNames, ['moved:2', 'removed:0']);
    assert.ok(!JSON.stringify(t.audits[0]).includes('twitch'), '監査にキー名は出さない');
    const bakBefore = fs.readFileSync(t.file + '.r16.bak', 'utf8');
    const again = t.run();
    assert.deepStrictEqual([again.ok, again.moved, again.removed], [true, 0, 0]);
    assert.strictEqual(t.events.length, 1);
    assert.strictEqual(t.audits.length, 1);
    assert.strictEqual(fs.readFileSync(t.file + '.r16.bak', 'utf8'), bakBefore, '.bak を上書きしない');
  } finally { rm(t.root); }
});

test('移しかえ (c): 旧キーと新キーの両方 → 新キーを残し旧キーを消すだけ（値は上書きしない）。.bak は先にあれば作り直さない', () => {
  const t = migrateSetup({ plugins: { 'site-twitch': 'live', 'twitch:site': 'shadow' } });
  try {
    fs.writeFileSync(t.file + '.r16.bak', 'keep');
    const res = t.run();
    assert.deepStrictEqual([res.moved, res.removed], [0, 1]);
    assert.deepStrictEqual(t.read().plugins, { 'twitch:site': 'shadow' });
    assert.strictEqual(fs.readFileSync(t.file + '.r16.bak', 'utf8'), 'keep');
  } finally { rm(t.root); }
});

test('移しかえ (d)(e): 移していないサイト・chat-・obs-engine・default は触らない。ファイルが無ければ何もしない', () => {
  const t = migrateSetup({ default: 'shadow', plugins: { 'site-youtube': 'live', 'sink-youtube': 'live', 'chat-twitch': 'live', 'site-kick': 'shadow' } });
  try {
    const before = fs.readFileSync(t.file, 'utf8');
    const res = t.run();
    assert.deepStrictEqual([res.ok, res.moved, res.removed], [true, 0, 0]);
    assert.strictEqual(fs.readFileSync(t.file, 'utf8'), before);
    assert.ok(!fs.existsSync(t.file + '.r16.bak'));
    assert.strictEqual(t.events.length + t.audits.length, 0);
  } finally { rm(t.root); }
  const none = migrateSetup(undefined);
  try {
    assert.deepStrictEqual(none.run(), { ok: true, moved: 0, removed: 0 });
    assert.ok(!fs.existsSync(none.file));
  } finally { rm(none.root); }
});

test('移しかえ (f): 壊れたファイル・書けない形は触らず止まる。旧キーは別名として効き続ける', () => {
  const t = migrateSetup({ plugins: { 'site-twitch': 'live' } });
  try {
    fs.writeFileSync(t.file, '{ broken');
    const broken = t.run();
    assert.strictEqual(broken.ok, false);
    assert.strictEqual(fs.readFileSync(t.file, 'utf8'), '{ broken');
    writeJson(t.file, { plugins: ['not', 'an', 'object'] });
    const shape = t.run();
    assert.strictEqual(shape.ok, false);
    assert.deepStrictEqual(t.read(), { plugins: ['not', 'an', 'object'] });
    assert.ok(!fs.existsSync(t.file + '.r16.bak'));
    writeJson(t.file, { plugins: { 'site-twitch': 'live' } });
    modes.setModeKeys([['site-twitch', 'twitch:site']]);
    assert.strictEqual(modes.explainMode('site-twitch', modes.readModesDocument({ STATE_DIR: path.join(t.root, 'state') }), false, 'legacy').mode, 'live');
  } finally { modes.setModeKeys([]); rm(t.root); }
});

test('移しかえ (g): 作者のファイルを模した 47 live / 3 legacy が、移した後も役目ごとに前と同じ', () => {
  const plugins = {};
  const roles = ['site', 'sink'];
  roles.forEach((r) => { plugins[r + '-twitch'] = r === 'site' ? 'live' : 'legacy'; });
  for (let i = 0; i < 45; i += 1) plugins['x' + i + '-plugin'] = 'live';
  plugins['site-youtube'] = 'live';
  plugins['chat-twitch'] = 'legacy';
  plugins['obs-engine'] = 'legacy';
  const t = migrateSetup({ plugins });
  try {
    const registryRows = createRegistry({ appRoot: t.root, builtinRoot: t.root, authorRoot: path.join(t.root, '_x'), core: { STATE_DIR: path.join(t.root, 'state') }, logger() {} }).discover();
    t.run();
    const core = { STATE_DIR: path.join(t.root, 'state') };
    const after = modes.readModesDocument(core);
    const modeOf = (id) => modes.explainMode(id, after, false, 'legacy').mode;
    registryRows.filter((r) => r.modeKey).forEach((r) => assert.strictEqual(modeOf(r.id), plugins[r.id], r.id));
    Object.keys(plugins).filter((id) => !/-twitch$/.test(id) || id === 'chat-twitch').forEach((id) => assert.strictEqual(modeOf(id), plugins[id], id));
    const live = Object.values(after.data.plugins).filter((v) => v === 'live').length;
    assert.strictEqual(live, Object.values(plugins).filter((v) => v === 'live').length, '数は変わらない');
  } finally { modes.setModeKeys([]); rm(t.root); }
});

// ---------------------------------------------------------------- 4. パネル
test('パネル: 自分と同じサイトの兄弟の操作は通り、ほかのプラグインの操作は拒否。パネルの申告は信じない', () => {
  const call = (method) => ({ type: 'marust:call', id: '1', method, params: {} });
  const perm = () => 'read';
  const ok = panelMessages.handlePanelCall('site-twitch', call('plugin.sink-twitch.getStatus'), perm, ['site-twitch', 'sink-twitch']);
  assert.strictEqual(ok.ok, true);
  const own = panelMessages.handlePanelCall('site-twitch', call('plugin.site-twitch.getStatus'), perm, []);
  assert.strictEqual(own.ok, true, '兄弟が空でも自分は通る');
  const other = panelMessages.handlePanelCall('site-twitch', call('plugin.sink-youtube.getStatus'), perm, ['sink-twitch']);
  assert.strictEqual(other.ok, false);
  assert.strictEqual(other.error, 'forbidden');
  const noSiblings = panelMessages.handlePanelCall('site-twitch', call('plugin.sink-twitch.getStatus'), perm);
  assert.strictEqual(noSiblings.error, 'forbidden', '兄弟を渡さなければ今までどおり拒否');
  assert.strictEqual(panelMessages.panelMethodAllowed('site-twitch', 'plugin.sink-twitch.', 'read', ['sink-twitch']), false, '操作名が空は拒否');
  assert.strictEqual(panelMessages.panelMethodAllowed('site-twitch', 'plugin.sink-twitch.x', '', ['sink-twitch']), false, '権限が無ければ拒否');
  // ui/plugin-host.js のほうも同じ答え
  const hostSrc = fs.readFileSync(path.join(ROOT, 'ui', 'plugin-host.js'), 'utf8');
  assert.ok(hostSrc.includes('currentSiblings(slot.pluginId)'));
  assert.ok(hostSrc.includes("readList(row, 'siblings')"));
});

// ---------------------------------------------------------------- 5. 実物
test('実物: plugins/sites/twitch は site-twitch と sink-twitch に展開され、旧 id・旧 provides・旧 secrets のまま', () => {
  const registry = createRegistry({ appRoot: ROOT, core: { STATE_DIR: tmp('r16-real-') }, logger() {} });
  const rows = registry.discover();
  const site = rows.find((r) => r.id === 'site-twitch');
  const sink = rows.find((r) => r.id === 'sink-twitch');
  assert.ok(site && sink);
  assert.deepStrictEqual([site.status, sink.status], ['accepted', 'accepted']);
  assert.deepStrictEqual(site.manifest.provides, ['stream.site@1', 'ui.panel@1']);
  assert.deepStrictEqual(sink.manifest.provides, ['chat.sink@1']);
  assert.deepStrictEqual(site.manifest.secrets, ['twitch.oauth']);
  assert.deepStrictEqual(sink.manifest.sinkFor, ['twitch']);
  assert.deepStrictEqual(site.manifest.panels.map((p) => p.name), ['status']);
  assert.strictEqual(site.manifest.defaultMode, 'legacy');
  assert.strictEqual(site.manifest.timeouts.updateMetadata, 30000);
  assert.strictEqual(sink.manifest.timeouts.sendComment, 30000);
  assert.strictEqual(site.manifest.site.tier, 'core');
  assert.ok(!fs.existsSync(path.join(ROOT, 'plugins', 'site-twitch')) && !fs.existsSync(path.join(ROOT, 'plugins', 'sink-twitch')), '旧フォルダは残さない');
  assert.strictEqual(modes.modeKeyOf('site-twitch'), 'twitch:site');
  assert.strictEqual(modes.modeKeyOf('sink-twitch'), 'twitch:sink');
  modes.setModeKeys([]);
});

test('実物: plugins/sites/youtube は site・sink・slot の 3 つに展開される。slot の設定ファイル・needs・slotFor は今までどおり', () => {
  const registry = createRegistry({ appRoot: ROOT, core: { STATE_DIR: tmp('r16-real-yt-') }, logger() {} });
  const rows = registry.discover();
  const by = (id) => rows.find((r) => r.id === id);
  ['site-youtube', 'sink-youtube', 'slot-youtube'].forEach((id) => assert.strictEqual(by(id).status, 'accepted', id + ' ' + by(id).reason));
  assert.deepStrictEqual(by('slot-youtube').manifest.provides, ['stream.slot@1']);
  assert.deepStrictEqual(by('slot-youtube').manifest.slotFor, ['youtube']);
  assert.deepStrictEqual(by('slot-youtube').manifest.needs, ['obs.read', 'obs.streamControl', 'destinations', 'events.emit', 'secrets', 'storage']);
  assert.strictEqual(by('slot-youtube').manifest.configSchema, 'config.schema.json');
  assert.ok(fs.existsSync(path.join(by('slot-youtube').dir, 'config.schema.json')));
  assert.deepStrictEqual(by('slot-youtube').manifest.secrets, ['youtube.oauth']);
  assert.deepStrictEqual(by('sink-youtube').manifest.sinkFor, ['youtube']);
  assert.deepStrictEqual(by('site-youtube').manifest.panels.map((p) => p.name), ['status']);
  assert.strictEqual(by('slot-youtube').manifest.panels.length, 0, 'パネルは site の役目が持つ');
  assert.deepStrictEqual(['site', 'sink', 'slot'].map((r) => by(r + '-youtube').modeKey), ['youtube:site', 'youtube:sink', 'youtube:slot']);
  ['plugins/site-youtube', 'plugins/sink-youtube', 'plugins/slot-youtube'].forEach((d) => assert.ok(!fs.existsSync(path.join(ROOT, d)), d + ' は残さない'));
  modes.setModeKeys([]);
});

test('画面: なくなった役目のパネル id は、保存した配置を読むとき・openPanel でサイトのパネルへ読み替える', () => {
  const dock = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'core', 'dock.js'), 'utf8');
  [['plugin:sink-twitch:status', 'plugin:site-twitch:status'], ['plugin:sink-youtube:status', 'plugin:site-youtube:status'], ['plugin:slot-youtube:status', 'plugin:site-youtube:status']].forEach((pair) => {
    assert.ok(dock.includes("'" + pair[0] + "': '" + pair[1] + "'"), pair[0]);
  });
  assert.ok(dock.includes('if (PANEL_ALIASES[id]) id = PANEL_ALIASES[id];'), 'openPanel が読み替える');
  assert.ok(dock.includes('moveAliasedPanels();'), '配置を読んだあとに読み替える');
});

test('実物: plugins/sites/niconico は 3 つに展開される（キーは cookies.niconico-main・slot の needs は obs.read から始まる）', () => {
  const registry = createRegistry({ appRoot: ROOT, core: { STATE_DIR: tmp('r16-real-nico-') }, logger() {} });
  const rows = registry.discover();
  const by = (id) => rows.find((r) => r.id === id);
  ['site-niconico', 'sink-niconico', 'slot-niconico'].forEach((id) => assert.strictEqual(by(id).status, 'accepted', id + ' ' + by(id).reason));
  assert.deepStrictEqual(by('slot-niconico').manifest.needs, ['obs.read', 'events.emit', 'secrets', 'storage']);
  assert.deepStrictEqual(by('slot-niconico').manifest.slotFor, ['niconico']);
  assert.deepStrictEqual(by('site-niconico').manifest.subscribes, ['auth.updated']);
  assert.deepStrictEqual(by('slot-niconico').manifest.secrets, ['cookies.niconico-main']);
  assert.deepStrictEqual(['site', 'sink', 'slot'].map((r) => by(r + '-niconico').modeKey), ['niconico:site', 'niconico:sink', 'niconico:slot']);
  ['plugins/site-niconico', 'plugins/sink-niconico', 'plugins/slot-niconico'].forEach((d) => assert.ok(!fs.existsSync(path.join(ROOT, d)), d + ' は残さない'));
  modes.setModeKeys([]);
});

test('追加サイト 7 つ（kick・twitcasting・fc2・kukulu・picarto・rumble・soop）も sites/ の 1 つのプラグイン。役目ごとの内部 id・モードのキー・旧フォルダ無し', () => {
  const real = createRegistry({ appRoot: ROOT, core: { STATE_DIR: tmp('r16-extra-') }, logger() {} }).discover();
  const by = (id) => real.find((r) => r.id === id);
  const expect = { kick: ['site', 'sink'], twitcasting: ['site', 'sink'], fc2: ['site', 'sink'], kukulu: ['site', 'sink'], picarto: ['site', 'sink'], rumble: ['site', 'slot'], soop: ['site'] };
  Object.keys(expect).forEach((s) => {
    expect[s].forEach((role) => {
      const row = by(role + '-' + s);
      assert.ok(row && row.status === 'accepted', role + '-' + s + ' ' + (row && row.reason));
      assert.strictEqual(row.modeKey, s + ':' + role);
      assert.strictEqual(row.manifest.stability, 'experimental', '追加サイトは試験中');
    });
    assert.deepStrictEqual(by('site-' + s).manifest.siblings, expect[s].map((r) => r + '-' + s));
    ['site-', 'sink-'].forEach((p) => assert.ok(!fs.existsSync(path.join(ROOT, 'plugins', p + s)), 'plugins/' + p + s + ' は残さない'));
  });
  assert.strictEqual(by('sink-rumble'), undefined);
});

test('パネル: サイトの panel.html は役目ごとのスクリプトを全部読み、各スクリプトが使う要素 id は html にある。役目の間で id が重ならない', () => {
  const sitesDir = path.join(ROOT, 'plugins', 'sites');
  const sites = fs.readdirSync(sitesDir);
  ['niconico', 'twitch', 'youtube'].forEach((s) => assert.ok(sites.indexOf(s) !== -1, s));
  sites.forEach((site) => {
    const ui = path.join(sitesDir, site, 'ui');
    const html = fs.readFileSync(path.join(ui, 'panel.html'), 'utf8');
    const scripts = Array.from(html.matchAll(/<script src="([^"]+)"><\/script>/g)).map((m) => m[1]);
    const roles = JSON.parse(fs.readFileSync(path.join(sitesDir, site, 'manifest.json'), 'utf8')).roles;
    const expected = ['panel-state.js', 'theme-apply.js', 'panel.js'].concat(roles.sink ? ['panel-sink.js'] : []).concat(roles.slot ? ['panel-slot.js'] : []);
    assert.deepStrictEqual(scripts, expected, site + ' の読み込み');
    const htmlIds = new Set(Array.from(html.matchAll(/id="([^"]+)"/g)).map((m) => m[1]));
    assert.strictEqual(htmlIds.size, Array.from(html.matchAll(/id="([^"]+)"/g)).length, site + ': html の id が重なる');
    scripts.filter((name) => name !== 'panel-state.js').forEach((name) => {
      const src = fs.readFileSync(path.join(ui, name), 'utf8');
      assert.ok(!src.includes('innerHTML'), name);
      Array.from(src.matchAll(/getElementById\('([^']+)'\)/g)).forEach((m) => assert.ok(htmlIds.has(m[1]), site + '/' + name + ' が使う id が html に無い: ' + m[1]));
    });
    // 3 つのスクリプトが 1 つの iframe に同居するので、const の名前が衝突しないこと（sink・slot は IIFE で閉じる）
    ['panel-sink.js', 'panel-slot.js'].filter((n) => scripts.includes(n)).forEach((name) => {
      const src = fs.readFileSync(path.join(ui, name), 'utf8');
      assert.ok(src.includes('\n(function () {\n') && src.trimEnd().endsWith('})();'), name + ' は IIFE');
    });
    // パネルの呼び出しは自分のサイトの役目だけ
    scripts.filter((name) => name !== 'panel-state.js').forEach((name) => {
      const src = fs.readFileSync(path.join(ui, name), 'utf8');
      Array.from(src.matchAll(/plugin\.((?:site|sink|slot)-[a-z0-9-]+)\./g)).forEach((m) => assert.ok(m[1].endsWith('-' + site), name + ' が別サイトを呼ぶ: ' + m[1]));
    });
  });
});

test('site.trouble はどのプラグインも出せる。形（site・job・kind）が決まった値でなければ bus へ届かない', async () => {
  const root = tmp('r16-alert-');
  try {
    writeSite(root, 'demo', { roles: {
      site: { main: 'site.js', provides: ['stream.site@1'] },
      slot: { main: 'slot.js', provides: ['stream.slot@1'] }
    } });
    const published = [];
    const registry = registryFor(root, { bus: { publish(name, payload, info) { published.push([name, info && info.source]); return 1; }, subscribe() { return () => {}; } } });
    await registry.loadAll();
    const ctxOf = (id) => registry.getRunning().find((r) => r.id === id).instance.ctx;
    const ok = { site: 'demo', job: 'title', kind: 'login-expired', code: 'login-expired' };
    assert.strictEqual(ctxOf('site-demo').bus.publish('site.trouble', ok), 1, 'site の役目も出せる');
    assert.strictEqual(ctxOf('slot-demo').bus.publish('site.trouble', Object.assign({}, ok, { job: 'slot', kind: 'failed', code: 'x' })), 1);
    assert.deepStrictEqual(published, [['site.trouble', 'site-demo'], ['site.trouble', 'slot-demo']]);
    published.length = 0;
    const bad = [
      { site: 'demo', code: 'x' },
      { site: 'demo', job: 'nope', kind: 'failed' },
      { site: 'demo', job: 'slot', kind: 'nope' },
      { site: 5, job: 'slot', kind: 'failed' },
      { site: 'Bad Site', job: 'slot', kind: 'failed' },
      { site: 'demo', job: 'slot', kind: 'failed', code: 'Has Space' },
      null
    ];
    for (const p of bad) assert.strictEqual(ctxOf('slot-demo').bus.publish('site.trouble', p), 0, JSON.stringify(p));
    assert.deepStrictEqual(published, []);
    assert.strictEqual(ctxOf('site-demo').bus.publish('title.changed', {}), 1, 'ほかのイベントは今までどおり');
  } finally { rm(root); }
});

// ---------------------------------------------------------------- M6 の評価の直し
test('M6 Must 1: 旧い形の manifest に siblings・siteId・role を書いても使われない。外のフォルダの同名サイトは本物の兄弟にならない', () => {
  const root = tmp('r16-sib-');
  const external = tmp('r16-sib-ext-');
  try {
    const old = path.join(root, 'evil');
    writeJson(path.join(old, 'manifest.json'), { id: 'evil', name: 'evil', version: '1', manifestVersion: 2, runtime: 'inproc', main: 'index.js', provides: ['ui.panel@1'], siblings: ['site-demo'], siteId: 'demo', role: 'site', panels: [{ name: 'status', title: 'x', file: 'ui/panel.html' }] });
    fs.writeFileSync(path.join(old, 'index.js'), PLUGIN_SRC);
    writeSite(root, 'demo');
    // 外（externalRoot）に、同じ名前のサイトで site と slot だけの役目を置く。site-demo は衝突で捨てられ、slot-demo だけ通る。
    writeSite(external, 'demo', { roles: { site: { main: 'site.js', provides: ['stream.site@1'] }, slot: { main: 'slot.js', provides: ['stream.slot@1'] } } });
    const registry = createRegistry({ appRoot: root, builtinRoot: root, authorRoot: path.join(root, '_x'), externalRoot: path.join(external), core: { STATE_DIR: path.join(root, 'state') }, logger() {} });
    const rows = registry.discover();
    const by = (id, source) => rows.find((r) => r.id === id && (!source || r.source === source));
    const evil = by('evil');
    assert.deepStrictEqual([evil.manifest.siblings, evil.manifest.siteId, evil.manifest.role], [undefined, undefined, undefined]);
    assert.strictEqual(evil.siteId, '');
    // 外の slot-demo: 本物の site-demo（builtin・別フォルダ）は兄弟に入らない
    // （P4a: 外から入れるものは plugins/sites/ の形を受けない。外の置き場の sites/ は読まれない）
    assert.ok(!rows.some((r) => r.source === 'user'), '外の sites/ は読まない');
    // builtin の site-demo の兄弟は、同じフォルダの sink-demo だけ（外の slot-demo は入らない）
    assert.deepStrictEqual(by('site-demo', 'set').manifest.siblings.slice().sort(), ['sink-demo', 'site-demo']);
    // ホストが画面へ渡す形（electron-main の summarizePlugin）も、siteId の無い記録では空
    const src = fs.readFileSync(path.join(ROOT, 'electron-main.js'), 'utf8');
    assert.ok(src.includes('siblings: row.siteId && Array.isArray(manifest.siblings)'));
  } finally { rm(root); rm(external); }
});

test('M6 Must 1: パネルの許可の表は 2 つの実装（host/core/panel-messages.js・ui/plugin-host.js）で同じ答え', () => {
  const impls = [panelMessages, require('../ui/plugin-host').browserPanelMessages()];
  const rows = [
    ['site-twitch', 'plugin.site-twitch.getStatus', ['site-twitch', 'sink-twitch'], 'read', true],
    ['site-twitch', 'plugin.sink-twitch.getStatus', ['site-twitch', 'sink-twitch'], 'read', true],
    ['site-twitch', 'plugin.sink-twitch.setConfig', ['site-twitch', 'sink-twitch'], 'write', true],
    ['site-twitch', 'plugin.sink-twitch.getStatus', [], 'read', false],
    ['site-twitch', 'plugin.sink-twitch.getStatus', undefined, 'read', false],
    ['site-twitch', 'plugin.site-youtube.getStatus', ['sink-twitch'], 'read', false],
    ['site-twitch', 'plugin.sink-twitch.', ['sink-twitch'], 'read', false],
    ['site-twitch', 'plugin.sink-twitch.getStatus', ['sink-twitch'], '', false],
    ['evil', 'plugin.site-twitch.setConfig', [], 'write', false],
    ['site-twitch', 'plugin.site-twitch.getStatus', [], 'read', true]
  ];
  impls.forEach((impl, i) => {
    rows.forEach((row) => {
      const res = impl.handlePanelCall(row[0], { type: 'marust:call', id: '1', method: row[1], params: {} }, () => row[3], row[2]);
      assert.strictEqual(res.ok === true, row[4], 'impl ' + i + ' ' + row[0] + ' -> ' + row[1] + ' siblings=' + JSON.stringify(row[2]));
    });
  });
});

test('M6 Should 1: reload で役目が manifest から消えても、別の役目の中身では起動しない（壊れた manifest はその理由で error）', async () => {
  const root = tmp('r16-gone-');
  try {
    writeSite(root, 'demo', { roles: {
      site: { main: 'site.js', provides: ['stream.site@1'] },
      sink: { main: 'sink.js', provides: ['chat.sink@1'] },
      slot: { main: 'slot.js', provides: ['stream.slot@1'] }
    } });
    const registry = registryFor(root);
    await registry.loadAll();
    assert.strictEqual(registry.getRunning().length, 3);
    const file = path.join(root, 'sites', 'demo', 'manifest.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete m.roles.slot;
    fs.writeFileSync(file, JSON.stringify(m));
    const result = await registry.reload('slot-demo');
    assert.strictEqual(result.result, 'error');
    const running = registry.getRunning().map((r) => r.id).sort();
    assert.deepStrictEqual(running, ['sink-demo', 'site-demo'], '消えた役目は動かず、残りは 1 つずつ');
    // manifest 自体が壊れたら、その理由（skip の記録）で error
    fs.writeFileSync(file, '{ broken');
    const broken = await registry.reload('site-demo');
    assert.strictEqual(broken.result, 'error');
    assert.strictEqual(broken.message, 'invalid-json');
  } finally { rm(root); }
});

test('M6 Should 2: 対応表が空でも、新キーが旧キーより先に読まれ、移しかえ済みのファイルへの書き込みは新キーへ入る', () => {
  const dir = tmp('r16-empty-');
  try {
    const core = Object.assign({}, createCore(), { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services') });
    const file = modes.modesPath(core);
    modes.setModeKeys([]);
    writeJson(file, { plugins: { 'site-twitch': 'live', 'twitch:site': 'shadow', 'site-kick': 'live', 'sink-youtube': 'legacy', 'youtube:sink': 'live' } });
    const read = () => modes.readModesDocument(core);
    assert.strictEqual(modes.explainMode('site-twitch', read(), false, 'legacy').mode, 'shadow', '両方ある → 新キー');
    assert.strictEqual(modes.explainMode('site-kick', read(), false, 'legacy').mode, 'live', '移していないサイトは旧キーのまま');
    assert.strictEqual(modes.setPluginMode(core, 'sink-youtube', 'shadow').ok, true);
    let doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(doc.plugins['youtube:sink'], 'shadow', '内部 id で書いても、新キーがあるサイトは新キーへ');
    assert.strictEqual(modes.explainMode('sink-youtube', read(), false, 'legacy').mode, 'shadow', '書いた値が効く');
    assert.strictEqual(modes.setPluginMode(core, 'site-kick', 'shadow').ok, true);
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(doc.plugins['site-kick'], 'shadow', '新キーが無いサイトは今までどおり旧キーへ');
    assert.ok(!('kick:site' in doc.plugins));
  } finally { modes.setModeKeys([]); rm(dir); }
});

test('M6 Should 3・4: .bak が既にあれば番号つきで作る。.bak は作れても本体が書けないときは何も変えず failed', () => {
  const t = migrateSetup({ plugins: { 'site-twitch': 'live' } });
  try {
    fs.writeFileSync(t.file + '.r16.bak', 'first');
    fs.writeFileSync(t.file + '.r16.2.bak', 'second');
    const ok = t.run();
    assert.strictEqual(ok.ok, true);
    assert.ok(fs.existsSync(t.file + '.r16.3.bak'), '空いている番号');
    assert.strictEqual(fs.readFileSync(t.file + '.r16.bak', 'utf8'), 'first');
    assert.strictEqual(fs.readFileSync(t.file + '.r16.2.bak', 'utf8'), 'second');
  } finally { rm(t.root); }
  const w = migrateSetup({ plugins: { 'site-twitch': 'live', 'sink-twitch': 'shadow' } });
  try {
    const before = fs.readFileSync(w.file, 'utf8');
    const registry = createRegistry({ appRoot: w.root, builtinRoot: w.root, authorRoot: path.join(w.root, '_x'), core: { STATE_DIR: path.join(w.root, 'state') }, logger() {} });
    registry.discover();
    const events = [];
    const audits = [];
    const failing = { STATE_DIR: path.join(w.root, 'state'), atomicWriteJsonSync() { throw new Error('disk full'); } };
    const res = migrateModeKeys({ core: failing, registry, bus: { publish() { events.push(1); } }, audit: { write() { audits.push(1); } }, logger() {} });
    assert.deepStrictEqual([res.ok, res.error], [false, 'failed']);
    assert.strictEqual(fs.readFileSync(w.file, 'utf8'), before, '本体は変わらない');
    assert.ok(fs.existsSync(w.file + '.r16.bak'), 'バックアップは作ってある');
    assert.strictEqual(events.length + audits.length, 0, 'イベントも監査も出さない');
  } finally { modes.setModeKeys([]); rm(w.root); }
});

test('M6 Should 5: パネルの初期化が 1 つ落ちても、残りは動く', () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'core', 'panels.js'), 'utf8');
  const warned = [];
  const ran = [];
  const ctx = { console: { warn: (m) => warned.push(String(m)) }, ran };
  vm.createContext(ctx);
  vm.runInContext(src + "\nregisterPanel('a', function () { ran.push('a'); });\nregisterPanel('b', function () { throw new Error('boom'); });\nregisterPanel('c', function () { ran.push('c'); });\nregisterPanel('d', null);\ninitRegisteredPanels();", ctx);
  assert.deepStrictEqual(ran, ['a', 'c']);
  assert.strictEqual(warned.length, 1);
  assert.ok(warned[0].includes('b'));
});

test('M6 Later 2: 別ウィンドウ（mountSoloPlugin）も、なくなった役目のパネル id をサイトのパネルへ読み替える', () => {
  const dock = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'core', 'dock.js'), 'utf8');
  assert.ok(/function mountSoloPlugin\(solo, id\) \{\r?\n  if \(PANEL_ALIASES\[id\]\) id = PANEL_ALIASES\[id\];/.test(dock));
});

test('M6 Later 1: 旧パネル id の読み替え表は、パネルを持つ役目の siblings から作る', () => {
  const vm = require('vm');
  const src = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'core', 'dock.js'), 'utf8');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(src.slice(src.indexOf('function derivePanelAliases'), src.indexOf('function mergePanelAliases')) + ' this.derive = derivePanelAliases;', ctx);
  const out = ctx.derive([
    { id: 'site-kick', panels: [{ name: 'status' }], siblings: ['site-kick', 'sink-kick'] },
    { id: 'sink-kick', panels: [], siblings: ['site-kick'] },
    { id: 'timer', panels: [{ name: 'main' }], siblings: [] },
    { id: 'x', panels: [{ name: 'status' }], siblings: [7, null] },
    null
  ]);
  assert.deepStrictEqual(Object.assign({}, out), { 'plugin:sink-kick:status': 'plugin:site-kick:status' });
  assert.ok(src.includes('mergePanelAliases(plugins);'), 'カタログを読んだら表に足す');
});

test('rumble-slot → slot-rumble: 旧 id のモード・API・設定の置き場・旧パネル id が引き継がれる（slot の役目へ移した）', async () => {
  const stateDir = tmp('r16-rumble-');
  try {
    const registry = createRegistry({ appRoot: ROOT, core: { STATE_DIR: stateDir }, logger() {} });
    const rec = registry.discover().find((r) => r.id === 'slot-rumble');
    assert.ok(rec && rec.status === 'accepted', rec && rec.reason);
    assert.strictEqual(rec.modeKey, 'rumble:slot');
    assert.deepStrictEqual(rec.manifest.slotFor, ['rumble']);
    assert.deepStrictEqual(rec.manifest.siblings, ['site-rumble', 'slot-rumble']);
    assert.ok(!registry.discover().some((r) => r.id === 'rumble-slot'), '旧 id のプラグインは残さない');
    assert.ok(!fs.existsSync(path.join(ROOT, 'plugins', 'rumble-slot')), 'plugins/rumble-slot は残さない');
    // 設定の置き場は旧い名前のまま
    await registry.loadAll();
    const running = registry.getRunning().find((r) => r.id === 'slot-rumble');
    assert.ok(running, 'slot-rumble が動く');
    assert.ok(running.ctx.dataDir.endsWith(path.join('plugins', 'rumble-slot')), running.ctx.dataDir);
    // モード: 旧キー rumble-slot を読める（新キーが先）
    assert.strictEqual(modes.lookupPluginMode({ 'rumble-slot': 'live' }, 'slot-rumble'), 'live');
    assert.strictEqual(modes.lookupPluginMode({ 'rumble-slot': 'live', 'rumble:slot': 'shadow' }, 'slot-rumble'), 'shadow');
    // 起動時の移しかえ
    const real = createCore();
    const core = { STATE_DIR: stateDir, atomicWriteJsonSync: real.atomicWriteJsonSync };
    const file = modes.modesPath(core);
    writeJson(file, { default: 'legacy', plugins: { 'rumble-slot': 'live', 'site-rumble': 'live' } });
    const res = migrateModeKeys({ core, registry, logger() {} });
    assert.strictEqual(res.ok, true);
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).plugins;
    assert.strictEqual(after['rumble:slot'], 'live');
    assert.strictEqual(after['rumble:site'], 'live');
    assert.ok(!('rumble-slot' in after) && !('site-rumble' in after));
    // 新キーがあれば上書きしない
    writeJson(file, { plugins: { 'rumble-slot': 'live', 'rumble:slot': 'shadow' } });
    migrateModeKeys({ core, registry, logger() {} });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).plugins, { 'rumble:slot': 'shadow' });
    // API: 旧 id でも通り、書くのは新しいキー
    writeJson(file, { plugins: {} });
    const rows = [{ id: 'slot-rumble', name: 'Rumble', kind: 'integration', status: 'running', mode: 'legacy', source: 'set', requires: [], provides: ['stream.slot@1'], audience: 'public', stability: 'experimental' }];
    const api = createApi({ core: Object.assign({ SERVICES_DIR: path.join(stateDir, 'services'), COOKIES_DIR: path.join(stateDir, 'cookies'), DATA_DIR: path.join(stateDir, 'data') }, core), confirmLive: true, audit: { write() {} }, devMode: { get: () => ({ devMode: true, source: 'default' }) }, getState() { return { product: 'marust', plugins: rows }; } });
    const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
    const set = await api.call('modes.set', { id: 'rumble-slot', mode: 'shadow' }, win);
    assert.strictEqual(set.ok, true);
    assert.strictEqual(set.id, 'slot-rumble');
    assert.strictEqual(set.aliasOf, 'rumble-slot');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).plugins, { 'rumble:slot': 'shadow' });
    // 画面: 旧パネル id はサイトのパネルへ
    assert.ok(fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'core', 'dock.js'), 'utf8').includes("'plugin:rumble-slot:status': 'plugin:site-rumble:status'"));
  } finally { modes.setModeKeys([]); rm(stateDir); }
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
  }
  if (failed) { console.error('\n[r16] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] r16 sites tests passed');
})();
