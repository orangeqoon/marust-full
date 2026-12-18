'use strict';
require('../../../test/_ui-inline');

/**
 * V2 C4: bulk-title（題名の一斉変更・お気に入り）。本物の plugins/bulk-title ＋ registry ＋ orchestrator ＋ api。
 * サイトは一時フォルダの偽物だけ（本物のサイトにはつながない）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApi } = require('../../../host/layer1/api');
const { createRegistry } = require('../../../host/layer1/plugin-registry');
const { createOrchestrator, createPeersBridge } = require('../../../host/layer1/orchestrator');
const { authorModeSource } = require('../../../test/helpers/author-modes');
const { createFanoutReserved } = require('../../../host/layer1/fanout-gate');
const { createCore } = require('../../../host/core/core-bridge');
const { WINDOW_ID } = require('../../../host/layer1/clients');

const REAL = path.join(__dirname, '..', '..', '..', 'plugins', 'bulk-title');
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

const SITE = 'module.exports = {\n'
  + '  load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; },\n'
  + '  isConfigured() { return true; },\n'
  + '  async updateMetadata(a, meta) { globalThis.__bt.calls.push(["updateMetadata", a, meta]); return { ok: true }; },\n'
  + '  async updateTitle(t, meta) { globalThis.__bt.calls.push(["updateTitle", t, meta]); return { ok: true }; },\n'
  + '  async suggestCategories(q) { return { ok: true, items: [{ id: 1, name: q, secret: "x" }, { id: "", name: "drop" }] }; }\n'
  + '};\n';

function world(modes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-bt-'));
  const state = path.join(root, 'state');
  const builtin = path.join(root, 'builtin');
  fs.mkdirSync(path.join(state, 'services'), { recursive: true });
  fs.mkdirSync(path.join(state, 'plugins'), { recursive: true });
  fs.mkdirSync(builtin, { recursive: true });
  const real = createCore();
  const core = { STATE_DIR: state, ROOT_DIR: root, DATA_DIR: path.join(state, 'data'), atomicWriteJsonSync: real.atomicWriteJsonSync };
  const setModes = (map) => fs.writeFileSync(path.join(state, 'services', 'marust-modes.json'), JSON.stringify({ plugins: map }));
  setModes(modes);
  const events = [];
  const bus = { publish(name, payload, info) { events.push({ name, payload, info }); return events.length; }, subscribe() { return () => {}; } };
  let orchestrator = null;
  const registry = createRegistry({
    core, appRoot: root, builtinRoot: builtin, authorRoot: path.join(root, 'no-author'), externalRoot: path.join(state, 'plugins'),
    bus, logger() {}, peers: createPeersBridge(() => orchestrator), modeFor: (id) => (orchestrator ? orchestrator.modeFor(id) : 'legacy')
  });
  orchestrator = createOrchestrator({ registry, core, modeSource: authorModeSource(core), logger() {} });
  const put = (id, source, manifest) => {
    const dir = path.join(builtin, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(Object.assign({ id, name: id, version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', provides: ['ui.panel@1'] }, manifest)));
    fs.writeFileSync(path.join(dir, 'index.js'), source);
  };
  // 本物の bulk-title（manifest を写し、index.js は本物へ向ける）
  put('bulk-title', 'module.exports = require(' + JSON.stringify(path.join(REAL, 'index.js')) + ');\n', JSON.parse(fs.readFileSync(path.join(REAL, 'manifest.json'), 'utf8')));
  const api = createApi({ core, pluginRegistry: registry, orchestrator, bus, audit: { write() {} }, getState: () => ({ ok: true }) });
  registry.attachApi(api);
  return { root, state, core, events, setModes, put, registry, orchestrator, api, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}

const V2SITE = { provides: ['stream.site@1'] };
const V1SITE = { manifestVersion: undefined, kind: 'site', capabilities: ['title'], provides: undefined, fanout: { requires: 'title', method: 'updateTitle' } };

(async () => {
  await test('fanout: 行は今までと同じ形（mode つき・v2 が先・v1 は superseded-by-v2）。bulk-title 自身の行は無い。記録と通知', async () => {
    const t = world({ 'bulk-title': 'live', 'site-twitch': 'live', twitch: 'live', kick: 'shadow', other: 'legacy' });
    try {
      globalThis.__bt = { calls: [] };
      t.put('site-twitch', SITE, V2SITE);
      t.put('twitch', SITE, V1SITE);
      t.put('kick', SITE, V1SITE);
      t.put('other', SITE, V1SITE);
      await t.registry.loadAll();
      const rows = await t.orchestrator.fanout({ title: '題名', category: 'c', source: 'hub-ui', allowedLiveIds: ['site-twitch', 'twitch'] });
      const by = Object.fromEntries(rows.map((r) => [r.id, r]));
      assert.ok(!by['bulk-title']);
      assert.deepStrictEqual([by['site-twitch'].result, by['site-twitch'].mode], ['ok', 'live']);
      assert.deepStrictEqual([by.twitch.result, by.twitch.message, by.twitch.mode], ['skip', 'superseded-by-v2', 'live']);
      assert.deepStrictEqual([by.kick.result, by.kick.mode], ['ok', 'shadow']);
      assert.deepStrictEqual([by.other.result, by.other.message], ['skip', 'legacy-mode']);
      const kick = globalThis.__bt.calls.find((c) => c[0] === 'updateTitle');
      assert.deepStrictEqual(kick[2], { source: 'hub-ui', dryRun: true, mode: 'shadow' });
      const log = fs.readFileSync(path.join(t.state, 'logs', 'marust', fs.readdirSync(path.join(t.state, 'logs', 'marust')).find((f) => f.indexOf('shadow') !== -1)), 'utf8');
      assert.ok(log.indexOf('"kind":"fanout"') !== -1);
      assert.ok(t.events.some((e) => e.name === 'stream.metadata.changed' && e.payload.title === '題名'));
      // 確認していない live は送らない
      globalThis.__bt.calls.length = 0;
      const blocked = await t.orchestrator.fanout({ title: 'x', category: '', source: 'hub-ui', allowedLiveIds: [] });
      assert.strictEqual(blocked.find((r) => r.id === 'site-twitch').message, 'live-not-confirmed');
      assert.ok(!globalThis.__bt.calls.some((c) => c[0] === 'updateMetadata'));
    } finally { t.done(); }
  });

  await test('bulk-title を切る（legacy）と fanout は no-plugin、API は unknown-method。timer の連携は送れたことにしない', async () => {
    const t = world({ 'bulk-title': 'live', 'site-twitch': 'live' });
    try {
      globalThis.__bt = { calls: [] };
      t.put('site-twitch', SITE, V2SITE);
      await t.registry.loadAll();
      assert.strictEqual((await t.api.call('favorites.get', {}, win)).ok, true);
      assert.ok(t.orchestrator.fanoutProvider());
      t.setModes({ 'bulk-title': 'legacy', 'site-twitch': 'live' });
      assert.strictEqual(t.orchestrator.fanoutProvider(), null);
      const rows = await t.orchestrator.fanout({ title: 'x', category: '', source: 'hub-ui' });
      assert.deepStrictEqual(rows, [{ id: '*', result: 'skip', elapsedMs: 0, message: 'no-plugin' }]);
      assert.strictEqual(globalThis.__bt.calls.length, 0);
      for (const m of ['favorites.get', 'category.suggest']) {
        assert.strictEqual((await t.api.call(m, { site: 'twitch', query: 'ab' }, win)).error, 'unknown-method', m);
      }
      assert.ok(!(await t.api.call('api.describe', {}, win)).methods.some((r) => /^(favorites|category)\./.test(r.method)));
      // timer-fanout
      const sf = createFanoutReserved({
        summarize: () => ({ live: 1, shadow: 0, liveIds: ['site-twitch'] }),
        getReservation: () => ({ ack: true, liveIds: ['site-twitch'] }),
        setReservation() {},
        fanout: async () => ({ ok: false, error: 'no-plugin' })
      });
      assert.strictEqual((await sf.send({ title: 't' })).error, 'no-plugin');
      t.setModes({ 'bulk-title': 'live', 'site-twitch': 'live' });
      assert.strictEqual((await t.api.call('favorites.get', {}, win)).ok, true);
    } finally { t.done(); }
  });

  await test('API の互換: 権限・windowOnly・引数は移す前と同じ。お気に入りは今の置き場に保存される', async () => {
    const t = world({ 'bulk-title': 'live' });
    try {
      await t.registry.loadAll();
      const rows = Object.fromEntries((await t.api.call('api.describe', {}, win)).methods.map((r) => [r.method, r]));
      const expect = {
        'category.suggest': ['read', false], 'favorites.get': ['read', false],
        'favorites.add': ['write', true], 'favorites.remove': ['write', true], 'favorites.merge': ['write', true]
      };
      for (const [m, [perm, wo]] of Object.entries(expect)) {
        assert.ok(rows[m], m);
        assert.deepStrictEqual([rows[m].permission, rows[m].windowOnly, rows[m].owner], [perm, wo, 'bulk-title'], m);
      }
      assert.strictEqual(rows['category.suggest'].params.query.max, 100);
      assert.strictEqual(rows['favorites.add'].params.value.max, 200);
      assert.strictEqual((await t.api.call('favorites.add', { kind: 'title', value: '題名A' }, win)).added, true);
      assert.deepStrictEqual((await t.api.call('favorites.get', {}, win)).titles, ['題名A']);
      // K3: お気に入りはプラグイン自身の dataDir（旧い置き場 data/marust/favorites.json からは初回だけ写す）
      assert.ok(fs.existsSync(path.join(t.state, 'data', 'marust', 'plugins', 'bulk-title', 'favorites.json')));
      assert.ok(!fs.existsSync(path.join(t.state, 'data', 'marust', 'favorites.json')), '旧い置き場には書かない');
      assert.strictEqual((await t.api.call('favorites.add', { kind: 'bad', value: 'x' }, win)).error, 'bad-kind');
      assert.strictEqual((await t.api.call('favorites.add', { kind: 'title', value: 'y' }, { clientId: 'cli', kind: 'native', permissions: ['read', 'write'] })).error, 'forbidden');
      assert.strictEqual((await t.api.call('favorites.remove', { kind: 'title', value: '題名A' }, win)).removed, true);
    } finally { t.done(); }
  });

  await test('category.suggest: サイトの候補を 10 件・id と name だけで返す。サイトが無ければ unavailable', async () => {
    const t = world({ 'bulk-title': 'live', 'site-twitch': 'live' });
    try {
      globalThis.__bt = { calls: [] };
      t.put('site-twitch', SITE, V2SITE);
      await t.registry.loadAll();
      const ok = await t.api.call('category.suggest', { site: 'twitch', query: 'abc' }, win);
      assert.deepStrictEqual(ok, { ok: true, items: [{ id: '1', name: 'abc' }] });
      assert.strictEqual((await t.api.call('category.suggest', { site: 'kick', query: 'abc' }, win)).error, 'unavailable');
      assert.strictEqual((await t.api.call('category.suggest', { site: 'rumble', query: 'abc' }, win)).error, 'unknown-site');
    } finally { t.done(); }
  });

  await test('画面: ホームの「題名を送る」と題名パネルは no-plugin を言葉で出す（cli の go は broadcast.start なので変えない）', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');
    assert.ok(read('plugins/ui-standard/shell/strings.js').includes('noTitlePlugin:'));
    const handled = (text, span) => { const at = text.indexOf("res.error === 'no-plugin'"); return at !== -1 && text.slice(at, at + span).indexOf('STR.noTitlePlugin') !== -1; };
    assert.ok(handled(read('plugins/ui-standard/shell/panels/home.js'), 140));
    // 題名の画面は bulk-title のパネル（V7）。文字はそのファイルの中にある
    const panel = read('plugins/bulk-title/ui/panel.js');
    const at = panel.indexOf("res.error === 'no-plugin'");
    assert.ok(at !== -1 && panel.slice(at, at + 220).indexOf('題名のプラグインが入っていません') !== -1);
    assert.ok(!read('cli/marust.js').includes('no-plugin'));
    const util = read('plugins/ui-standard/shell/core/util.js');
    assert.ok(util.indexOf("res.error === 'unknown-method') { wrap.hidden = true") !== -1, 'bulk-title を切ると★を隠す');
  });

  if (failed) { console.error(failed + ' test(s) failed'); process.exit(1); }
  console.log('v2-bulk-title: all passed');
})();
