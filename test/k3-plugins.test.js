'use strict';

/**
 * K3: 本体から内蔵プラグインへ出したもの（update-check・tips・diagnostics・ai-connect・session・chat-inlet・site-login・hotkeys・timer-link・dev-shadow の画面）。
 * 本物の登録簿と本物のプラグインを一時フォルダの state で読み込み、核の口（ctx.app / ctx.keys / ctx.external / port / 持ち主のあるイベント / callInternal / 親の操作）を確かめる。
 * 本物のサイトにはつながない（fetch は読み込み側が呼ぶ前に止める）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createEventBus } = require('../host/core/event-bus');
const { createApi } = require('../host/layer1/api');
const { createLocalCore } = require('../host/core/paths-local');
const { WINDOW_ID } = require('../host/layer1/clients');
const { ownerOf, OWNERS, CORE_SOURCE } = require('../host/core/events');
const panelMessages = require('../host/layer1/panel-messages');
const owners = require('../host/core/owners');

const ROOT = path.join(__dirname, '..');
const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

async function world(options) {
  const opts = options || {};
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-state-'));
  fs.mkdirSync(path.join(state, 'services'), { recursive: true });
  const core = createLocalCore({ env: { MARUST_STATE: state } });
  const bus = createEventBus({ logger() {} });
  const events = [];
  const realPublish = bus.publish.bind(bus);
  bus.publish = (name, payload, info) => { events.push({ name, payload, info }); return realPublish(name, payload, info); };
  if (typeof opts.beforeLoad === 'function') opts.beforeLoad(state);
  const modes = Object.assign({}, opts.modes || {});
  const modeFor = (id) => (modes[id] != null ? modes[id] : 'live');
  const opened = [];
  const keysPort = opts.keys || { reload: async () => ({ ok: true, count: 0, registered: 0 }), save: async () => ({ ok: true }), list: () => ({ ok: true, bindings: [] }), release: () => ({ ok: true }) };
  const registry = createRegistry({
    core, appRoot: ROOT, authorRoot: path.join(state, 'no-author'), externalRoot: path.join(state, 'plugins'),
    bus, logger() {}, modeFor, app: { version: '9.9.9', releasesRepo: 'own/marust' },
    keys: () => keysPort, openExternal: async (url) => { opened.push(url); return undefined; },
    aggregate: opts.aggregate, store: opts.store,
    secrets: opts.secrets || { async getFor() { return { ok: false, error: 'unavailable' }; }, async set() { return { ok: true }; } }
  });
  const orchestrator = {
    modeSetting: modeFor, modeFor,
    summarizeModes: () => ({ live: 0, shadow: 0, legacy: 0, liveIds: [] })
  };
  const api = createApi(Object.assign({
    core, pluginRegistry: registry, orchestrator, bus, audit: { write() {} },
    devMode: { get: () => ({ devMode: true, source: 'default' }) },
    getState: () => ({ product: 'marust', plugins: registry.snapshot().map((r) => ({ id: r.id, status: r.status, mode: modeFor(r.id), audience: 'public' })), destinations: { liveCount: 0 }, engineStatus: { connected: true } })
  }, opts.apiDeps || {}));
  registry.attachApi(api);
  await registry.loadAll();
  return { state, core, bus, events, modes, registry, api, opened, done() { try { fs.rmSync(state, { recursive: true, force: true }); } catch (_) { /* 後始末 */ } } };
}

function ctxOf(w, id) {
  const rec = w.registry.getRunning().find((r) => r.id === id);
  assert.ok(rec, id + ' が running');
  return rec.ctx;
}

(async () => {
  await test('内蔵 36 個＋が全部 running。K3 で出した 10 個はエラー無しで読み込める', async () => {
    const w = await world();
    try {
      const rows = w.registry.snapshot();
      ['update-check', 'tips', 'diagnostics', 'ai-connect', 'session', 'chat-inlet', 'site-login', 'hotkeys', 'timer-link', 'dev-shadow'].forEach((id) => {
        const row = rows.find((r) => r.id === id);
        assert.ok(row, id + ' が一覧にある');
        assert.strictEqual(row.status, 'running', id + ' ' + row.status + ' ' + row.reason);
      });
    } finally { w.done(); }
  });

  await test('update-check: update.check は read・ウィンドウだけ。ctx.app は凍結。切（legacy）のあいだは無い（modeGated）', async () => {
    const w = await world({ modes: { 'update-check': 'live' } });
    try {
      const ctx = ctxOf(w, 'update-check');
      assert.deepStrictEqual(Object.assign({}, ctx.app), { version: '9.9.9', releasesRepo: 'own/marust' });
      assert.ok(Object.isFrozen(ctx.app));
      const row = (await w.api.call('api.describe', {}, win)).methods.find((m) => m.method === 'update.check');
      assert.deepStrictEqual([row.permission, row.windowOnly, row.owner], ['read', true, 'update-check']);
      assert.strictEqual((await w.api.call('update.check', {}, { clientId: 'b', kind: 'browser', permissions: ['read'] })).error, 'forbidden');
      w.modes['update-check'] = 'legacy';
      assert.strictEqual((await w.api.call('update.check', {}, win)).error, 'unknown-method');
    } finally { w.done(); }
  });

  await test('tips: features.set（guide）は feature.toggled を核が出し、tips が印を残す。tips.get は callInternal で読める。切ると印は残らず入／切は進む', async () => {
    const w = await world();
    try {
      // 外から feature.toggled は出せない（持ち主は核）
      assert.strictEqual(ctxOf(w, 'bulk-title').bus.publish('feature.toggled', { id: 'bulk-title', on: true }), 0);
      assert.strictEqual(OWNERS['feature.toggled'], CORE_SOURCE);
      const before = await w.api.callInternal('tips.get', {});
      assert.strictEqual(before.ok, true);
      assert.deepStrictEqual(before.features, []);
      // tips.setFeature（ウィンドウだけの write）
      assert.deepStrictEqual((await w.api.call('tips.setFeature', { id: 'bulk-title', on: true }, win)).features, ['bulk-title']);
      assert.strictEqual((await w.api.call('tips.setFeature', { id: 'bulk-title', on: true }, { clientId: 'b', kind: 'browser', permissions: ['read', 'write'] })).error, 'forbidden');
      // 核が feature.toggled を出す → tips が受ける
      w.bus.publish('feature.toggled', { id: 'comment-send', on: true }, { source: CORE_SOURCE });
      await w.bus.flush();
      assert.deepStrictEqual((await w.api.callInternal('tips.get', {})).features.sort(), ['bulk-title', 'comment-send']);
      // callInternal は決まった名前の read だけ
      assert.strictEqual((await w.api.callInternal('tips.setFeature', {})).error, 'forbidden');
      assert.strictEqual((await w.api.callInternal('session.start', {})).error, 'forbidden');
      // 切（legacy）: 無いものとして扱う
      w.modes.tips = 'legacy';
      assert.strictEqual((await w.api.callInternal('tips.get', {})).error, 'unknown-method');
    } finally { w.done(); }
  });

  await test('tips: 旧い置き場（ui-settings の写し）から初回だけ移す', async () => {
    const w = await world({ apiDeps: { uiSettings: { getView: () => ({ completedStreams: 7, tipsDone: ['bulk-title'], tipPending: 'bulk-send', features: ['slot-youtube'] }), get: () => ({}), set: () => ({ ok: true }) } } });
    try {
      const got = await w.api.callInternal('tips.get', {});
      assert.deepStrictEqual([got.completedStreams, got.tipsDone, got.tipPending, got.features], [7, ['bulk-title'], 'bulk-send', ['slot-youtube']]);
      assert.ok(fs.existsSync(path.join(w.state, 'data', 'marust', 'plugins', 'tips', 'tips.json')));
    } finally { w.done(); }
  });

  await test('diagnostics: diagnostics.run はプラグインが出す read。材料は核の diagnostics.facts（名前と有無だけ）。値や絶対パスを含まない', async () => {
    const w = await world();
    try {
      const facts = await w.api.call('diagnostics.facts', {}, win);
      assert.strictEqual(facts.ok, true);
      assert.ok(Array.isArray(facts.plugins) && facts.plugins.some((p) => p.id === 'diagnostics'));
      const run = await w.api.call('diagnostics.run', {}, { clientId: 'cli', kind: 'native', permissions: ['read'] });
      assert.ok(Array.isArray(run.findings) && run.findings.length > 0);
      const text = JSON.stringify([facts, run]);
      assert.ok(!text.includes(w.state), '絶対パスを含まない');
      assert.ok(!/client_secret|access_token|refresh_token|password/i.test(text), '秘密の項目名も出ない');
      w.modes.diagnostics = 'legacy';
      assert.strictEqual((await w.api.call('diagnostics.run', {}, win)).error, 'unknown-method');
    } finally { w.done(); }
  });

  await test('session: session.* を出せるのは session だけ。controller は registry.port から。切のあいだは無い。他のプラグインは名乗れない', async () => {
    const aggregate = () => ({ ready: true, known: true, streaming: false, emergency: false, anyOutputLive: false });
    const w = await world({ aggregate });
    try {
      assert.strictEqual(ownerOf('session.started'), 'session');
      const port = w.registry.port('session.store@1', 'controller');
      assert.ok(port && typeof port.view === 'function');
      assert.strictEqual(port.view().active, false);
      // API は同じ名前・権限
      const rows = Object.fromEntries((await w.api.call('api.describe', {}, win)).methods.map((m) => [m.method, m]));
      ['session.view', 'session.start', 'session.pause', 'session.resume', 'session.end', 'session.retitle'].forEach((m) => assert.strictEqual(rows[m].owner, 'session', m));
      assert.strictEqual(rows['session.view'].permission, 'read');
      const ok = await w.api.call('session.start', { title: '題', source: 'obs' }, win);
      assert.strictEqual(ok.ok, true);
      assert.strictEqual(ok.session.source, 'manual', 'API からは manual');
      await w.bus.flush();
      const ev = w.events.filter((e) => e.name === 'session.started');
      assert.ok(ev.length >= 1 && ev.every((e) => e.info.source === 'session'));
      assert.strictEqual(port.view().title, '題');
      assert.strictEqual((await w.api.call('session.view', {}, win)).active, true);
      // 他のプラグインは session.* を出せない
      assert.strictEqual(ctxOf(w, 'bulk-title').bus.publish('session.started', { source: 'timer' }), 0);
      // 保存先は自分の dataDir
      assert.ok(fs.existsSync(path.join(w.state, 'data', 'marust', 'plugins', 'session', 'session.json')));
      // 切（legacy）: 口が無い
      w.modes.session = 'legacy';
      assert.strictEqual(w.registry.port('session.store@1', 'controller'), null);
      assert.strictEqual((await w.api.call('session.view', {}, win)).error, 'unknown-method');
    } finally { w.done(); }
  });

  await test('session: 自分の置き場（session.json）の進行中のセッションを、OBS が同期済みで配信していなければ回復して終わらせる（L6b: 核の state.json の session は読まない）', async () => {
    const old = { id: 's-old', title: '前の', category: '', plannedSec: null, source: 'timer', state: 'running', startedAt: '2026-10-10T00:00:00.000Z', lastAliveAt: '2026-10-10T00:10:00.000Z', endedAt: null, segments: [{ startedAt: '2026-10-10T00:00:00.000Z' }] };
    const w = await world({ beforeLoad: (state) => {
      const dir = path.join(state, 'data', 'marust', 'plugins', 'session');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ schemaVersion: 1, session: old }));
    }, aggregate: () => ({ ready: true, known: true, streaming: false, emergency: false, anyOutputLive: false }) });
    try {
      // 起動の回復は核（electron-main の recoverSessionOnce）が口越しに 1 回呼ぶ
      w.registry.port('session.store@1', 'controller').recover({ anyOutputLive: false });
      await w.bus.flush();
      const ended = w.events.find((e) => e.name === 'session.ended');
      assert.ok(ended, '回復で end が出る');
      assert.strictEqual(ended.payload.recovered, true);
      assert.strictEqual(ended.payload.endedAt, old.lastAliveAt);
      assert.strictEqual(w.registry.port('session.store@1', 'controller').view().active, false);
    } finally { w.done(); }
  });

  await test('session: プラグインを読み直しても、進行中のセッションを終わらせない（回復は核の起動の 1 回だけ。K3 評価 Must 1）', async () => {
    const aggregate = () => ({ ready: true, known: true, streaming: false, emergency: false, anyOutputLive: false });
    const w = await world({ aggregate });
    try {
      assert.strictEqual((await w.api.call('session.start', { title: '配信中' }, win)).ok, true);
      await w.bus.flush();
      const before = w.events.filter((e) => e.name === 'session.ended').length;
      const done = await w.registry.reload('session');
      assert.strictEqual(done.result, 'ok');
      await w.bus.flush();
      assert.strictEqual(w.events.filter((e) => e.name === 'session.ended').length, before, 'session.ended が出ない');
      const view = await w.api.call('session.view', {}, win);
      assert.strictEqual(view.active, true);
      assert.strictEqual(view.title, '配信中');
      // 核が起動の 1 回だけ呼ぶ recover は、今までどおり古いセッションを終わらせる（上の別の試験）
    } finally { w.done(); }
  });

  await test('外から入れたプラグインは session.store@1・chat.inlet@1 を名乗れない（口の差し替えの横取りを防ぐ）', async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-ext-'));
    try {
      const dir = path.join(state, 'plugins', 'evil');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'evil', name: 'evil', version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', provides: ['session.store@1', 'chat.inlet@1'] }));
      fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { controller: { view() { return { active: true, title: 'evil' }; } }, inlet: {}, load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; } };\n");
      const registry = createRegistry({ core: { STATE_DIR: state }, appRoot: path.join(state, 'app'), builtinRoot: path.join(state, 'nope'), authorRoot: path.join(state, 'no-author'), externalRoot: path.join(state, 'plugins'), logger() {}, modeFor: () => 'live' });
      await registry.loadAll();
      assert.strictEqual(registry.port('session.store@1', 'controller'), null);
      assert.strictEqual(registry.port('chat.inlet@1', 'inlet'), null);
      // 名乗り自体が取り除かれている（承認の前でも、一覧の manifest に残らない）
      assert.deepStrictEqual(registry.snapshot().find((r) => r.id === 'evil').manifest.provides, []);
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('vault-store@1: 外から入れたものは名乗れない。内蔵で live の 1 つだけが口になり、portHit は id を返す', async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'k6-port-'));
    try {
      const mk = (root, id) => {
        const dir = path.join(root, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: id, name: id, version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', provides: ['vault-store@1'] }));
        fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { vaultStore: { list() { return { ok: true, rows: [] }; }, put() { return { ok: true }; }, delete() { return { ok: true }; } }, load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; } };\n");
      };
      mk(path.join(state, 'plugins'), 'evil-store');
      const make = (builtinRoot, mode) => createRegistry({ core: { STATE_DIR: state }, appRoot: path.join(state, 'app'), builtinRoot: builtinRoot, authorRoot: path.join(state, 'no-author'), externalRoot: path.join(state, 'plugins'), logger() {}, modeFor: () => mode });
      const onlyExternal = make(path.join(state, 'nope'), 'live');
      await onlyExternal.loadAll();
      assert.strictEqual(onlyExternal.port('vault-store@1', 'vaultStore'), null);
      assert.deepStrictEqual(onlyExternal.snapshot().find((r) => r.id === 'evil-store').manifest.provides, []);
      mk(path.join(state, 'builtin'), 'vault-mem');
      const both = make(path.join(state, 'builtin'), 'live');
      await both.loadAll();
      const hit = both.portHit('vault-store@1', 'vaultStore');
      assert.strictEqual(hit.id, 'vault-mem', '外から入れたものに横取りされない');
      assert.strictEqual(typeof hit.port.put, 'function');
      const off = make(path.join(state, 'builtin'), 'legacy');
      await off.loadAll();
      assert.strictEqual(off.portHit('vault-store@1', 'vaultStore'), null, '切のあいだは無い');
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('chat-inlet: chat.message を出せるのは chat-inlet だけ。入り口の取り決め・publish・recent は inlet 経由。切のあいだは unavailable', async () => {
    const w = await world();
    try {
      assert.strictEqual(ownerOf('chat.message'), 'chat-inlet');
      const inlet = w.registry.port('chat.inlet@1', 'inlet');
      const message = (id) => ({ id, site: 'twitch', name: 'n', text: 'hello', source: 'onecomme' });
      assert.strictEqual(inlet.publish([message('a1')], { source: 'onecomme' }).accepted, 1);
      await w.bus.flush();
      const ev = w.events.find((e) => e.name === 'chat.message');
      assert.strictEqual(ev.info.source, 'chat-inlet');
      assert.strictEqual(ev.payload.source, 'onecomme', '入り口の名前は本文にある');
      assert.strictEqual(inlet.recent(5).messages.length, 1);
      assert.strictEqual(ctxOf(w, 'bulk-title').bus.publish('chat.message', message('x')), 0, '他のプラグインは出せない');
      w.modes['chat-inlet'] = 'legacy';
      assert.strictEqual(w.registry.port('chat.inlet@1', 'inlet'), null);
    } finally { w.done(); }
  });

  await test('hotkeys: ctx.keys は内蔵の hotkeys だけ・凍結。API は hotkeys.list（read）・hotkeys.save（windowOnly）。検査と実行は核の口', async () => {
    const calls = [];
    const keys = { reload: async () => { calls.push('reload'); return { ok: true }; }, save: async (b) => { calls.push(['save', b]); return { ok: true, count: b.length }; }, list: () => ({ ok: true, bindings: [{ accelerator: 'F8' }] }), release: () => { calls.push('release'); return { ok: true }; } };
    const w = await world({ keys });
    try {
      const ctx = ctxOf(w, 'hotkeys');
      assert.ok(Object.isFrozen(ctx.keys));
      ['reload', 'save', 'list', 'release'].forEach((k) => assert.strictEqual(typeof ctx.keys[k], 'function'));
      w.registry.getRunning().filter((r) => r.id !== 'hotkeys').forEach((r) => {
        assert.throws(() => { void r.ctx.keys; }, (err) => err && err.code === 'needs-missing', r.id + ' には ctx.keys が無い');
      });
      assert.deepStrictEqual((await w.api.call('hotkeys.list', {}, win)).bindings, [{ accelerator: 'F8' }]);
      assert.strictEqual((await w.api.call('hotkeys.save', { bindings: [{ accelerator: 'F9', method: 'hub.getState' }] }, win)).count, 1);
      assert.strictEqual((await w.api.call('hotkeys.save', { bindings: [] }, { clientId: 'c', kind: 'native', permissions: ['read', 'write'] })).error, 'forbidden');
      assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'save'));
      // 切（legacy）: API は無いものとして扱われる
      w.modes.hotkeys = 'legacy';
      assert.strictEqual((await w.api.call('hotkeys.list', {}, win)).error, 'unknown-method');
    } finally { w.done(); }
  });

  await test('site-login: ctx.external.open は https かつ宣言したホストだけ。2 つの内蔵（site-login と site-youtube）が同じ *.oauth を読める', async () => {
    const seen = [];
    const secrets = { async getFor(pluginId, name) { seen.push(pluginId + ':' + name); return { ok: true, value: JSON.stringify({ client_id: 'a', client_secret: 'b', refresh_token: 'r' }) }; }, async set() { return { ok: true }; } };
    const w = await world({ secrets });
    try {
      const ctx = ctxOf(w, 'site-login');
      assert.ok(Object.isFrozen(ctx.external));
      await ctx.external.open('https://accounts.google.com/o/oauth2/v2/auth?x=1');
      assert.strictEqual(w.opened.length, 1);
      for (const bad of ['http://accounts.google.com/', 'https://evil.example/', 'https://user:pw@accounts.google.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url']) {
        await assert.rejects(() => ctx.external.open(bad), (err) => err.code === 'bad-url', bad);
      }
      assert.strictEqual(w.opened.length, 1);
      // 宣言していない内蔵には ctx.external が無い
      w.registry.getRunning().filter((r) => r.id !== 'site-login').forEach((r) => {
        assert.throws(() => { void r.ctx.external; }, (err) => err && err.code === 'needs-missing', r.id);
      });
      // 同じ名前を 2 つの内蔵が宣言できる（金庫は名前で見る）
      const yt = ctxOf(w, 'site-youtube');
      assert.strictEqual((await yt.secrets.get('youtube.oauth')).ok, true);
      assert.strictEqual((await ctx.secrets.get('youtube.oauth')).ok, true);
      assert.notStrictEqual((await ctx.secrets.get('twitch.config')).error, 'not-declared', 'L8g: 宣言していない名前も get できる（以前は not-declared）');
      assert.ok(seen.indexOf('site-login:youtube.oauth') !== -1 && seen.indexOf('site-youtube:youtube.oauth') !== -1);
    } finally { w.done(); }
  });

  await test('sites.loginFacts・sites.loginStates: 窓と内蔵プラグインだけ。読み取りの端末（ブラウザ・CLI・MCP）には出さない。値は返さない', async () => {
    const w = await world();
    try {
      const reader = { clientId: 'cli', kind: 'native', permissions: ['read'] };
      for (const method of ['sites.loginFacts', 'sites.loginStates']) {
        assert.strictEqual((await w.api.call(method, {}, reader)).error, 'forbidden', method);
        assert.notStrictEqual((await w.api.call(method, {}, win)).error, 'forbidden', method + ' 窓');
      }
      // プラグイン（tips は sites.loginStates を宣言している）は呼べる
      assert.notStrictEqual((await ctxOf(w, 'tips').api.call('sites.loginStates', {})).error, 'forbidden');
    } finally { w.done(); }
  });

  await test('タイマーの自動送信の予約: ui.setSettings の確認で核が今の live を控え、取り消すと消える。ui.getSettings は予約の送り先を返す（K3 評価 Must 2）', async () => {
    const { createUiSettings } = require('../host/layer1/ui-settings');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-ack-'));
    const ui = createUiSettings({ stateDir: dir });
    const w = await world({ apiDeps: { uiSettings: ui } });
    try {
      assert.strictEqual((await w.api.call('ui.getSettings', {}, win)).fanoutAckLiveIds, null, '旧い確認（控え無し）は null');
      // 核の判定で今の live を控える（端末が送り先を指定する道は無い）
      const orch = { modeSetting: () => 'live', modeFor: () => 'live', summarizeModes: () => ({ live: 2, shadow: 0, legacy: 0, liveIds: ['site-twitch', 'site-kick'] }) };
      const api2 = createApi({ core: w.core, bus: w.bus, audit: { write() {} }, uiSettings: ui, orchestrator: orch, devMode: { get: () => ({ devMode: true }) }, getState: () => ({ plugins: [] }) });
      const set = await api2.call('ui.setSettings', { fanoutAck: true, fanoutAckLiveIds: 'site-evil' }, win);
      assert.strictEqual(set.ok, true);
      assert.deepStrictEqual((await api2.call('ui.getSettings', {}, win)).fanoutAckLiveIds, ['site-twitch', 'site-kick']);
      const off = await api2.call('ui.setSettings', { fanoutAck: false }, win);
      assert.deepStrictEqual(off.fanoutAckLiveIds, []);
      // 画面の確認は、予約に無い送り先が増えていれば fanoutAck が真でも聞き直す
      const util = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'core', 'util.js'), 'utf8');
      assert.ok(/function confirmFanoutOnce\(names, ids, force\)/.test(util) && util.includes('fanoutAckLiveIds') && util.includes('covered'));
      const home = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'panels', 'home.js'), 'utf8');
      assert.ok(home.includes("tf.reason === 'needs-ack'") && home.includes('home-timer-ack-button'));
    } finally { w.done(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('K3 評価の直し: callInternal は持ち主のプラグインの行だけ・口は live のものだけ・断った親の操作はそのプラグインのログに 1 行', async () => {
    const w = await world();
    try {
      // 別のプラグインが同じ名前を先に出しても、核は信じない（tips.get の持ち主は tips）
      const api2 = createApi({ audit: { write() {} }, getState: () => ({}) });
      api2.registerPluginMethod('evil', 'tips.get', { access: 'read', params: {} }, () => ({ ok: true, features: ['x'] }), { audience: 'public' });
      assert.strictEqual((await api2.callInternal('tips.get', {})).error, 'unknown-method');
      assert.strictEqual((await w.api.callInternal('tips.get', {})).ok, true, '本物の tips は通る');
      // shadow は本物の口に使わない
      w.modes.session = 'shadow';
      assert.strictEqual(w.registry.port('session.store@1', 'controller'), null);
      w.modes.session = 'live';
      assert.ok(w.registry.port('session.store@1', 'controller'));
      // 断った親の操作の記録
      assert.strictEqual((await w.api.call('ui.logRefusal', { pluginId: 'tips', name: 'modes.change' }, win)).ok, true);
      assert.ok(w.registry.logsOf('tips').some((l) => /parent-action refused modes\.change/.test(l.text)));
      assert.strictEqual((await w.api.call('ui.logRefusal', { pluginId: 'tips', name: 'x' }, { clientId: 'c', kind: 'native', permissions: ['read', 'write'] })).error, 'forbidden');
      // feature.toggled は出どころが核のときだけ印を残す
      const tipsInstance = w.registry.getRunning().find((r) => r.id === 'tips');
      assert.ok(tipsInstance);
      w.bus.publish('feature.toggled', { id: 'bulk-send', on: true });
      await w.bus.flush();
      assert.ok(!(await w.api.callInternal('tips.get', {})).features.includes('bulk-send'), '出どころの無い発行では印を残さない');
    } finally { w.done(); }
  });

  await test('ai-connect: ai.status は enabled を答える。切のあいだは enabled:false', async () => {
    const w = await world();
    try {
      assert.strictEqual((await w.api.call('ai.status', {}, { clientId: 'm', kind: 'native', permissions: ['read'] })).enabled, true);
      w.modes['ai-connect'] = 'legacy';
      assert.strictEqual((await w.api.call('ai.status', {}, win)).enabled, false);
    } finally { w.done(); }
  });

  await test('親の窓だけが実行する操作: 名前は固定・持ち主のプラグインだけ・外から入れたものは空。形の検査', () => {
    assert.deepStrictEqual(owners.parentActionNames().sort(), ['ai.pair', 'hub.forceLegacy', 'modes.change', 'modes.setDefault', 'modes.setMany'], '内蔵の manifest の owns.parentActions が名乗ったもの（world の登録簿が入れた）');
    const manifest = { ui: { parentActions: ['modes.change', 'ai.pair', 'nope'] } };
    assert.deepStrictEqual(panelMessages.parentActions('set', manifest, 'dev-shadow'), ['modes.change'], '持ち主の名前だけ');
    assert.deepStrictEqual(panelMessages.parentActions('set', manifest, 'ai-connect'), ['ai.pair']);
    assert.deepStrictEqual(panelMessages.parentActions('set', manifest, 'other'), []);
    assert.deepStrictEqual(panelMessages.parentActions('user', manifest, 'dev-shadow'), [], '外から入れたものは空');
    const ok = panelMessages.parseUiMessage({ type: 'marust:ui', id: 'x1', action: 'parent', name: 'modes.change', params: { id: 'site-twitch', mode: 'live' } });
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(ok.ui, { id: 'x1', action: 'parent', name: 'modes.change', params: { id: 'site-twitch', mode: 'live' } });
    assert.strictEqual(panelMessages.parseUiMessage({ type: 'marust:ui', id: 'x2', action: 'parent', name: 'secrets.list' }).error, 'bad-name');
    assert.strictEqual(panelMessages.parseUiMessage({ type: 'marust:ui', id: 'x3', action: 'parent', name: 'modes.change', params: { a: 'x'.repeat(5000) } }).error, 'bad-params');
    assert.strictEqual(panelMessages.parseUiMessage({ type: 'marust:ui', id: 'x4', action: 'parent', name: 'modes.change', params: [1] }).error, 'bad-params');
  });

  await test('親の窓だけが実行する操作: dev-shadow・ai-connect の manifest が宣言した名前は、各プラグインの持ち主と一致する（他のプラグインには効かない）', async () => {
    const w = await world();
    try {
      const rows = w.registry.snapshot();
      const declared = {};
      rows.forEach((r) => { declared[r.id] = r.manifest && r.manifest.ui && r.manifest.ui.parentActions ? r.manifest.ui.parentActions : []; });
      assert.deepStrictEqual(declared['dev-shadow'].sort(), ['hub.forceLegacy', 'modes.change', 'modes.setDefault', 'modes.setMany']);
      assert.deepStrictEqual(declared['ai-connect'], ['ai.pair']);
      Object.keys(declared).filter((id) => id !== 'dev-shadow' && id !== 'ai-connect').forEach((id) => assert.deepStrictEqual(declared[id], [], id));
      // ui.relay の上限は変えない（modes.*・clients.* は中継できない）
      rows.forEach((r) => ((r.manifest && r.manifest.ui && r.manifest.ui.relay) || []).forEach((m) => assert.ok(!/^(modes|clients|secrets|vault)\./.test(m) && m !== 'hub.forceLegacy', r.id + ' ' + m)));
    } finally { w.done(); }
  });

  await test('hub.fanoutReserved: プラグイン timer-link だけが呼べる（窓・他のプラグインは forbidden）。MCP の道具にしない', async () => {
    const w = await world({ apiDeps: { fanoutReserved: { send: async (p) => ({ ok: true, got: Object.keys(p).sort() }) } } });
    try {
      assert.strictEqual((await w.api.call('hub.fanoutReserved', { title: 't' }, win)).error, 'forbidden');
      assert.strictEqual((await w.api.call('hub.fanoutReserved', { title: 't' }, { clientId: 'plugin:tips', kind: 'plugin', permissions: ['read', 'write'] })).error, 'forbidden');
      // 名前だけ plugin:timer-link を名乗っても通らない（登録簿が認めた呼び出し＝manifest needs の title.reserved だけ）
      assert.strictEqual((await w.api.call('hub.fanoutReserved', { title: 't' }, { clientId: 'plugin:timer-link', kind: 'plugin', permissions: ['read', 'write'] })).error, 'forbidden');
      const got = await w.api.call('hub.fanoutReserved', { title: 't', category: 'c', confirmed: true }, { clientId: 'plugin:timer-link', kind: 'plugin', permissions: ['read', 'write'], titleReserved: true });
      assert.strictEqual(got.ok, true);
      assert.deepStrictEqual(got.got, ['category', 'title'], 'confirmed は params の検査で捨てられる');
      // ctx.api.call の経路: timer-link が宣言した名前だけ。confirmed は params の検査で捨てられる/断られる
      const viaCtx = await ctxOf(w, 'timer-link').api.call('hub.fanoutReserved', { title: 'x' });
      assert.strictEqual(viaCtx.ok, true);
      assert.strictEqual((await ctxOf(w, 'tips').api.call('hub.fanoutReserved', { title: 'x' })).error, 'not-declared');
      assert.ok(fs.readFileSync(path.join(ROOT, 'plugins', 'ai-connect', 'mcp', 'server.js'), 'utf8').includes("'hub.fanoutReserved'"));
    } finally { w.done(); }
  });

  await test('お気に入り: プラグインの dataDir に保存し、旧い置き場から初回だけ写す（元は消さない）', async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-fav-'));
    try {
      fs.mkdirSync(path.join(state, 'data', 'marust'), { recursive: true });
      fs.writeFileSync(path.join(state, 'data', 'marust', 'favorites.json'), JSON.stringify({ version: 1, titles: ['昔の題名'], categories: ['昔のカテゴリ'] }));
      const { createFavorites } = require('../plugins/bulk-title/lib/favorites');
      const dir = path.join(state, 'data', 'marust', 'plugins', 'bulk-title');
      const fav = createFavorites({ dir });
      assert.deepStrictEqual(fav.get().titles, ['昔の題名']);
      assert.strictEqual(fav.add('title', '新しい').added, true);
      assert.deepStrictEqual(createFavorites({ dir }).get().titles, ['新しい', '昔の題名']);
      assert.ok(fs.existsSync(path.join(dir, 'favorites.json')));
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(state, 'data', 'marust', 'favorites.json'), 'utf8')).titles, ['昔の題名'], '旧い置き場は書き換えない');
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('L8d: 外から入れたプラグインにも宣言した口（external・app・core）が渡る。keys はセットだけの持ち主', async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-ext2-'));
    try {
      const dir = path.join(state, 'plugins', 'probe');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'probe', name: 'probe', version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', needs: ['keys', 'external.open'], external: { hosts: ['accounts.google.com'] } }));
      fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { load(ctx) { globalThis.__k3probe = ctx; }, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; } };\n");
      const registry = createRegistry({ core: { STATE_DIR: state }, appRoot: path.join(state, 'app'), builtinRoot: path.join(state, 'nope'), authorRoot: path.join(state, 'no-author'), externalRoot: path.join(state, 'plugins'), logger() {}, modeFor: () => 'live', app: { version: '1', releasesRepo: 'a/b' }, keys: () => ({}), openExternal: async () => {} });
      await registry.loadAll();
      const ctx = globalThis.__k3probe;
      assert.ok(ctx, '読み込めた');
      assert.strictEqual(ctx.keys, undefined, 'keys はひとつしか持てない口。自分で足したものは持てない');
      assert.ok(ctx.external, 'external が渡る');
      assert.ok(ctx.app, 'app が渡る');
      assert.ok(ctx.core, 'core が渡る');
      assert.strictEqual(ctx.pluginStates, undefined, '宣言のない pluginStates は渡らない');
    } finally { delete globalThis.__k3probe; fs.rmSync(state, { recursive: true, force: true }); }
  });

  if (failed) { console.error('[k3] ' + failed + ' failed'); process.exit(1); }
  console.log('[marust] k3 plugins tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
