'use strict';
require('./_ui-inline');

/**
 * V2 C2b: ctx.peers（PLAN-V2 V2-10〜V2-12）。本物の registry ＋ orchestrator の peerList / peerRun。
 * 一時フォルダの偽のサイトだけ（本物のサイトにはつながない）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRegistry } = require('../host/layer1/plugin-registry');
const { createOrchestrator, createPeersBridge } = require('../host/layer1/orchestrator');
const { authorModeSource } = require('./helpers/author-modes');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

function setup(modes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-peers-'));
  const state = path.join(root, 'state');
  const builtin = path.join(root, 'builtin');
  fs.mkdirSync(path.join(state, 'services'), { recursive: true });
  fs.mkdirSync(path.join(state, 'plugins'), { recursive: true });
  fs.mkdirSync(builtin, { recursive: true });
  const core = { STATE_DIR: state };
  const setModes = (map) => fs.writeFileSync(path.join(state, 'services', 'marust-modes.json'), JSON.stringify({ plugins: map }));
  setModes(modes || {});
  let orchestrator = null;
  const logs = [];
  const registry = createRegistry({
    core,
    appRoot: root,
    builtinRoot: builtin,
    authorRoot: path.join(root, 'no-author'),
    externalRoot: path.join(state, 'plugins'),
    logger(level, message) { logs.push(level + ' ' + message); },
    peers: createPeersBridge(() => orchestrator),
    modeFor: (id) => (orchestrator ? orchestrator.modeFor(id) : 'legacy')
  });
  orchestrator = createOrchestrator({ registry, core, logger() {}, modeSource: authorModeSource(core) });
  const put = (where, id, source, manifest) => {
    const dir = path.join(where, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(Object.assign({ id, name: id, version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', provides: ['ui.panel@1'] }, manifest || {})));
    fs.writeFileSync(path.join(dir, 'index.js'), source);
  };
  return { root, builtin, external: path.join(state, 'plugins'), orchestrator, registry, setModes, logs, put, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}

// 呼ばれた引数を globalThis.__peers.calls に残す偽のサイト
const SITE = 'globalThis.__peers = globalThis.__peers || { calls: [], hang: false };\n'
  + 'module.exports = {\n'
  + '  load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; },\n'
  + '  isConfigured() { return true; },\n'
  + '  async updateMetadata(a, meta) { globalThis.__peers.calls.push(["updateMetadata", a, meta]); if (globalThis.__peers.hang) await new Promise(() => {}); return { ok: true, secret: "x" }; },\n'
  + '  async suggestCategories(q) { return { ok: true, items: [{ id: "1", name: q }] }; },\n'
  + '  async updateTitle(t, meta) { globalThis.__peers.calls.push(["updateTitle", t, meta]); return { ok: true }; },\n'
  + '  async sendComment(a, b) { globalThis.__peers.calls.push(["sendComment", a, b]); return { ok: true }; }\n'
  + '};\n';

const CALLER = 'module.exports = { load(ctx) { globalThis.__peerCtx = globalThis.__peerCtx || {}; globalThis.__peerCtx[ctx.id] = ctx; }, start() {}, stop() {}, destroy() {} };\n';

const V2SITE = { provides: ['stream.site@1'] };
const V1SITE = { manifestVersion: undefined, kind: 'site', capabilities: ['title'], provides: undefined, fanout: { requires: 'title', method: 'updateTitle' } };
const SINK = { provides: ['chat.sink@1'] };
const PEERS = (methods) => ({ peers: { methods } });

(async () => {
  await test('list: 宣言が無ければ空・run は peer-denied。宣言があれば自分以外の全部が id・mode・役目だけで返る', async () => {
    const t = setup({ 'site-aaa': 'live', old1: 'shadow', 'sink-bbb': 'live' });
    try {
      globalThis.__peerCtx = {};
      t.put(t.builtin, 'plain', CALLER, {});
      t.put(t.builtin, 'caller', CALLER, PEERS(['updateMetadata', 'isConfigured', 'sendComment']));
      t.put(t.builtin, 'site-aaa', SITE, V2SITE);
      t.put(t.builtin, 'old1', SITE, V1SITE);
      t.put(t.builtin, 'sink-bbb', SITE, SINK);
      await t.registry.loadAll();
      const plain = globalThis.__peerCtx.plain.peers;
      assert.deepStrictEqual(plain.list(), []);
      assert.strictEqual((await plain.run('site-aaa', 'updateMetadata', [{}, {}])).message, 'peer-denied');
      const list = globalThis.__peerCtx.caller.peers.list();
      assert.ok(!list.some((r) => r.id === 'caller'));
      const a = list.find((r) => r.id === 'site-aaa');
      assert.deepStrictEqual(a, { id: 'site-aaa', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'], fanout: null });
      assert.deepStrictEqual(list.find((r) => r.id === 'old1').fanout, { method: 'updateTitle', requires: 'title' });
      assert.strictEqual(list.find((r) => r.id === 'plain').mode, 'legacy');
      list.forEach((r) => assert.deepStrictEqual(Object.keys(r).sort(), ['fanout', 'id', 'manifestVersion', 'mode', 'provides']));
    } finally { t.done(); }
  });

  await test('run が断る: 宣言に無い・自分・running でない・役目違い・queue の値違い', async () => {
    const t = setup({ 'site-aaa': 'live', old1: 'live', 'sink-bbb': 'live' });
    try {
      globalThis.__peerCtx = {}; globalThis.__peers = { calls: [], hang: false };
      t.put(t.builtin, 'caller', CALLER, PEERS(['updateMetadata', 'updateTitle', 'sendComment', 'suggestCategories']));
      t.put(t.builtin, 'site-aaa', SITE, V2SITE);
      t.put(t.builtin, 'old1', SITE, V1SITE);
      t.put(t.builtin, 'sink-bbb', SITE, SINK);
      await t.registry.loadAll();
      const p = globalThis.__peerCtx.caller.peers;
      const deny = async (...a) => assert.strictEqual((await p.run(...a)).message, 'peer-denied', JSON.stringify(a.slice(0, 3)));
      await deny('site-aaa', 'isConfigured', []);                       // 宣言に無い
      await deny('caller', 'updateMetadata', [{}, {}]);                  // 自分
      await deny('nobody', 'updateMetadata', [{}, {}]);                  // running でない
      await deny('old1', 'updateMetadata', [{}, {}]);                    // v1 のサイトに updateMetadata
      await deny('site-aaa', 'updateTitle', ['x', {}]);                  // v2 のサイトに updateTitle
      await deny('sink-bbb', 'updateMetadata', [{}, {}]);                // sink に updateMetadata
      await deny('site-aaa', 'sendComment', [{}, {}]);                   // site に sendComment
      await deny('old1', 'suggestCategories', ['q']);                    // v1 に suggestCategories
      await deny('site-aaa', 'updateMetadata', [{}, {}], { queue: 'obs' }); // 列の値違い
      await deny('site-aaa', 'updateMetadata', [{}, {}], { queue: 'x:obs' });
      assert.strictEqual(globalThis.__peers.calls.length, 0);
      const ok = await p.run('old1', 'updateTitle', ['t', { source: 's', dryRun: false, mode: 'live' }]);
      assert.strictEqual(ok.result, 'ok');
      assert.strictEqual((await p.run('site-aaa', 'suggestCategories', ['abc'])).value.items[0].name, 'abc');
    } finally { t.done(); }
  });

  await test('L8d: 外から入れたプラグインにも peers の宣言と呼び出しが渡る（出どころ制限解除）', async () => {
    const t = setup({ 'site-aaa': 'live', ext1: 'shadow' });
    try {
      globalThis.__peerCtx = {};
      t.put(t.builtin, 'site-aaa', SITE, V2SITE);
      t.put(t.external, 'ext1', CALLER, PEERS(['updateMetadata']));
      await t.registry.loadAll();
      const row = t.registry.snapshot().find((r) => r.id === 'ext1');
      assert.deepStrictEqual(row.manifest.peers, { methods: ['updateMetadata'] });
      const p = globalThis.__peerCtx.ext1.peers;
      assert.ok(p.list().length > 0);
      const res = await p.run('site-aaa', 'updateMetadata', [{}, {}]);
      assert.strictEqual(res.result, 'ok');
    } finally { t.done(); }
  });

  await test('peers の宣言の違反（未知のメソッド・重複・空）は警告してその欄ごと捨てる', async () => {
    const t = setup({});
    try {
      globalThis.__peerCtx = {};
      t.put(t.builtin, 'p1', CALLER, PEERS(['rm']));
      t.put(t.builtin, 'p2', CALLER, PEERS(['sendComment', 'sendComment']));
      t.put(t.builtin, 'p3', CALLER, PEERS([]));
      await t.registry.loadAll();
      for (const id of ['p1', 'p2', 'p3']) assert.strictEqual(t.registry.snapshot().find((r) => r.id === id).manifest.peers, undefined, id);
      assert.ok(t.logs.some((l) => l.indexOf('ignore peers on p1') !== -1));
    } finally { t.done(); }
  });

  await test('書くメソッド: legacy は skip（呼ばない）・shadow は dryRun と mode を本体が上書き・live はそのまま', async () => {
    const t = setup({ 'site-aaa': 'legacy', old1: 'shadow', 'sink-bbb': 'live' });
    try {
      globalThis.__peerCtx = {}; globalThis.__peers = { calls: [], hang: false };
      t.put(t.builtin, 'caller', CALLER, PEERS(['updateMetadata', 'updateTitle', 'sendComment', 'isConfigured']));
      t.put(t.builtin, 'site-aaa', SITE, V2SITE);
      t.put(t.builtin, 'old1', SITE, V1SITE);
      t.put(t.builtin, 'sink-bbb', SITE, SINK);
      await t.registry.loadAll();
      const p = globalThis.__peerCtx.caller.peers;
      const legacy = await p.run('site-aaa', 'updateMetadata', [{ title: 'a' }, { dryRun: false }]);
      assert.deepStrictEqual([legacy.result, legacy.message], ['skip', 'legacy-mode']);
      assert.strictEqual(globalThis.__peers.calls.length, 0);
      // 読む isConfigured はモードを見ない
      assert.strictEqual((await p.run('site-aaa', 'isConfigured', [])).value, true);
      await p.run('old1', 'updateTitle', ['t', { source: 'x', dryRun: false, mode: 'live' }]);
      assert.deepStrictEqual(globalThis.__peers.calls[0][2], { source: 'x', dryRun: true, mode: 'shadow' });
      await p.run('sink-bbb', 'sendComment', [{ text: 'hi', site: 'bbb', account: '' }, { clientId: 'c', dryRun: false }]);
      assert.deepStrictEqual(globalThis.__peers.calls[1][2], { clientId: 'c', dryRun: false });
      // 最後の引数が物でなければ断る
      const bad = await p.run('old1', 'updateTitle', ['t', 'not-an-object']);
      assert.deepStrictEqual([bad.result, bad.message], ['error', 'bad-args']);
    } finally { t.done(); }
  });

  await test('sendComment の shadow は dryRun だけ上書き。呼んだ側の物は直らない・value は秘密を含めて複製のみ', async () => {
    const t = setup({ 'sink-bbb': 'shadow' });
    try {
      globalThis.__peerCtx = {}; globalThis.__peers = { calls: [], hang: false };
      t.put(t.builtin, 'caller', CALLER, PEERS(['sendComment']));
      t.put(t.builtin, 'sink-bbb', SITE, SINK);
      await t.registry.loadAll();
      const p = globalThis.__peerCtx.caller.peers;
      const mine = { clientId: 'c', dryRun: false };
      const out = await p.run('sink-bbb', 'sendComment', [{ text: 'hi', site: 'bbb', account: '' }, mine]);
      assert.deepStrictEqual(globalThis.__peers.calls[0][2], { clientId: 'c', dryRun: true });
      assert.strictEqual(mine.dryRun, false);
      assert.deepStrictEqual(out, { id: 'sink-bbb', result: 'ok', elapsedMs: out.elapsedMs, message: '', value: { ok: true } });
    } finally { t.done(); }
  });

  await test('queue: fanout … 時間切れのあと stuck の間は plugin-stuck。前の待ちは superseded。ほかは並行', async () => {
    process.env.MARUST_PLUGIN_TIMEOUT_MS = '1000';
    const t = setup({ 'site-aaa': 'live' });
    try {
      globalThis.__peerCtx = {}; globalThis.__peers = { calls: [], hang: true };
      t.put(t.builtin, 'caller', CALLER, PEERS(['updateMetadata']));
      t.put(t.builtin, 'site-aaa', SITE, V2SITE);
      await t.registry.loadAll();
      const p = globalThis.__peerCtx.caller.peers;
      const first = p.run('site-aaa', 'updateMetadata', [{ title: '1' }, {}], { queue: 'fanout' });
      await new Promise((r) => setTimeout(r, 50));
      const second = p.run('site-aaa', 'updateMetadata', [{ title: '2' }, {}], { queue: 'fanout' });
      await new Promise((r) => setTimeout(r, 20));
      const third = p.run('site-aaa', 'updateMetadata', [{ title: '3' }, {}], { queue: 'fanout' });
      const rows = await Promise.all([first, second, third]);
      assert.strictEqual(rows[0].result, 'timeout');
      assert.deepStrictEqual([rows[1].result, rows[1].message], ['skip', 'superseded']);
      assert.strictEqual(globalThis.__peers.calls.length, 1, '1 回目の呼び出しがまだ終わっていない間、2・3 回目は走らない');
    } finally { t.done(); delete process.env.MARUST_PLUGIN_TIMEOUT_MS; }
  });

  await test('value: 複製できない答えは bad-result。値を使わない update* には value を付けない', async () => {
    const t = setup({ 'site-aaa': 'live', old1: 'live' });
    try {
      globalThis.__peerCtx = {};
      const circ = 'module.exports = { load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; }, updateMetadata() { return { ok: true }; }, isConfigured() { const o = {}; o.self = o; return o; }, updateTitle() { const o = { ok: true }; o.self = o; return o; } };\n';
      t.put(t.builtin, 'caller', CALLER, PEERS(['isConfigured', 'updateTitle']));
      t.put(t.builtin, 'site-aaa', circ, V2SITE);
      t.put(t.builtin, 'old1', circ, V1SITE);
      await t.registry.loadAll();
      const p = globalThis.__peerCtx.caller.peers;
      const bad = await p.run('site-aaa', 'isConfigured', []);
      assert.deepStrictEqual([bad.result, bad.message], ['error', 'bad-result']);
      const ok = await p.run('old1', 'updateTitle', ['t', { source: 's' }]);
      assert.strictEqual(ok.result, 'ok');
      assert.strictEqual(ok.value, undefined);
    } finally { t.done(); }
  });

  await test('fanoutProvider: title.fanout@1 を持つ内蔵で、legacy でないものだけ。forceLegacy で無くなる', async () => {
    const t = setup({ fan1: 'live' });
    try {
      t.put(t.builtin, 'fan1', 'module.exports = { load() {}, start() {}, stop() {}, destroy() {}, async fanout() { return []; } };\n', { provides: ['title.fanout@1'] });
      t.put(t.external, 'fan2', 'module.exports = { load() {}, start() {}, stop() {}, destroy() {}, async fanout() { return []; } };\n', { provides: ['ui.panel@1'] });
      await t.registry.loadAll();
      assert.strictEqual(t.orchestrator.fanoutProvider().id, 'fan1');
      t.setModes({ fan1: 'legacy' });
      assert.strictEqual(t.orchestrator.fanoutProvider(), null);
      t.setModes({ fan1: 'shadow' });
      assert.strictEqual(t.orchestrator.fanoutProvider().id, 'fan1');
      t.orchestrator.forceLegacy('test');
      assert.strictEqual(t.orchestrator.fanoutProvider(), null);
    } finally { t.done(); }
  });

  if (failed) {
    console.error(failed + ' test(s) failed');
    process.exit(1);
  }
  console.log('v2-peers: all passed');
})();
