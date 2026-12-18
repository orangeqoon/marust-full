'use strict';
require('./_ui-inline');

/**
 * V6: 起動前フック（manifest の boot）。プラグインの読み込みより前に 1 回・段階／開発者モードに関係なく動く。
 * 外から入れたものは動かさない・フォルダの外を指す boot は動かさない・失敗しても起動は止まらない。
 * 起動時の移しかえ（plugins-author/dev-legacy-migrate）が、実際の登録簿の起動前フックとして動くことも確かめる。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRegistry } = require('../host/layer1/plugin-registry');
const { createBootContext } = require('../host/layer1/boot-context');
const modes = require('../host/layer1/modes');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

const NOOP = 'module.exports = { load() {}, start() {}, stop() {}, destroy() {} };\n';

function setup(opts) {
  const o = opts || {};
  global.__v6 = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-boot-'));
  const builtin = path.join(root, 'builtin');
  const author = path.join(root, 'author');
  const external = path.join(root, 'state', 'plugins');
  [builtin, author, external].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const put = (where, id, extra, files) => {
    const dir = path.join(where, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(Object.assign({ id, name: id, version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration' }, extra || {})));
    fs.writeFileSync(path.join(dir, 'index.js'), (files && files.index) || NOOP);
    Object.keys(files || {}).forEach((f) => { if (f !== 'index') fs.writeFileSync(path.join(dir, f), files[f]); });
  };
  const core = { STATE_DIR: path.join(root, 'state'), atomicWriteJsonSync(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); } };
  const registry = createRegistry({
    core, appRoot: root, builtinRoot: builtin, authorRoot: author, externalRoot: external, logger() {},
    tierFor: () => 'basic', devModeFor: () => false, modeFor: () => 'live',
    bootContext: o.noBoot ? undefined : createBootContext({ core, logger() {} })
  });
  return { root, builtin, author, external, core, registry, put, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}

const BOOT = (tag) => `module.exports = { run(ctx) { (global.__v6 = global.__v6 || []).push('boot:${tag}:' + ctx.id); } };\n`;

(async () => {
  await test('boot は loadAll の読み込みより前に 1 回。段階（初級）にも開発者モード（オフ）にも関係なく動く', async () => {
    const t = setup();
    try {
      t.put(t.builtin, 'p-boot', { tier: 'advanced', audience: 'dev', boot: 'boot.js' }, { index: `(global.__v6 = global.__v6 || []).push('load:p-boot'); module.exports = { load() {}, start() {}, stop() {}, destroy() {} };\n`, 'boot.js': BOOT('b') });
      t.registry.discover();
      await t.registry.loadAll();
      assert.deepStrictEqual(global.__v6, ['boot:b:p-boot'], '初級・開発者モードオフで、プラグイン自体は読み込まれないが boot は動く');
      assert.strictEqual(t.registry.tierBlocked('p-boot'), true);
      assert.deepStrictEqual(t.registry.bootResults(), [{ id: 'p-boot', result: 'ok' }]);
      await t.registry.loadAll(); // 2 回目は何もしない
      assert.deepStrictEqual(global.__v6, ['boot:b:p-boot']);
    } finally { t.done(); }
  });

  await test('作者用の置き場でも動く。外から入れたものの boot は動かさない', async () => {
    const t = setup();
    try {
      t.put(t.author, 'p-author', { boot: 'boot.js' }, { 'boot.js': BOOT('a') });
      t.put(t.external, 'p-ext', { boot: 'boot.js', tier: 'basic' }, { 'boot.js': BOOT('x') });
      t.registry.discover();
      await t.registry.loadAll();
      assert.deepStrictEqual(global.__v6, ['boot:a:p-author']);
    } finally { t.done(); }
  });

  await test('フォルダの外を指す boot・.js でないものは動かさない（bad-boot）。投げても起動は止まらず、ほかの boot は動く', async () => {
    const t = setup();
    try {
      t.put(t.builtin, 'p-out', { boot: '../p-ok/boot.js' });
      t.put(t.builtin, 'p-json', { boot: 'manifest.json' });
      t.put(t.builtin, 'p-throw', { boot: 'boot.js' }, { 'boot.js': 'module.exports = { run() { throw new Error("x"); } };\n' });
      t.put(t.builtin, 'p-ok', { boot: 'boot.js' }, { 'boot.js': BOOT('ok') });
      t.registry.discover();
      await t.registry.loadAll();
      const byId = Object.fromEntries(t.registry.bootResults().map((r) => [r.id, r.result]));
      assert.strictEqual(byId['p-out'], 'bad-boot');
      assert.strictEqual(byId['p-json'], 'bad-boot');
      assert.strictEqual(byId['p-throw'], 'failed');
      assert.strictEqual(byId['p-ok'], 'ok');
      assert.deepStrictEqual(global.__v6, ['boot:ok:p-ok']);
      assert.strictEqual(t.registry.isLoaded(), true);
    } finally { t.done(); }
  });

  await test('bootContext が無ければ（CLI・試験の骨格）boot は動かさない', async () => {
    const t = setup({ noBoot: true });
    try {
      t.put(t.builtin, 'p-boot', { boot: 'boot.js' }, { 'boot.js': BOOT('b') });
      t.registry.discover();
      await t.registry.loadAll();
      assert.deepStrictEqual(global.__v6, []);
    } finally { t.done(); }
  });

  await test('本物の dev-legacy-migrate: 起動前フックとして旧い modes のキーを移す。プラグイン自体は開発者モードオフで読まれない', async () => {
    const t = setup();
    try {
      const real = path.join(__dirname, '..', 'plugins-author', 'dev-legacy-migrate');
      const dest = path.join(t.author, 'dev-legacy-migrate');
      fs.mkdirSync(dest, { recursive: true });
      ['manifest.json', 'index.js', 'boot.js'].forEach((f) => fs.copyFileSync(path.join(real, f), path.join(dest, f)));
      // 既に使っている人（live が 1 つある）の古いモード: P2 の 2 つが live になる
      const file = modes.modesPath(t.core);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ default: 'legacy', plugins: { 'obs-engine': 'live' } }));
      t.registry.discover();
      await t.registry.loadAll();
      const after = JSON.parse(fs.readFileSync(file, 'utf8')).plugins;
      assert.strictEqual(after['bulk-title'], 'live');
      assert.strictEqual(after['comment-send'], 'live');
      assert.ok(fs.existsSync(file + '.p2.bak'));
      assert.ok(fs.existsSync(path.join(t.core.STATE_DIR, 'data', 'marust', 'p2-migrated.json')));
      assert.deepStrictEqual(t.registry.bootResults(), [{ id: 'dev-legacy-migrate', result: 'ok' }]);
      assert.strictEqual(t.registry.getRunning().length, 0, '開発者モードオフなので dev-legacy-migrate 自体は読み込まれない');
    } finally { t.done(); }
  });

  await test('保存場所の差し込み: locator が無い（配り物）と本体は丸スト自身の保存場所を使う。locator があれば scripts_core の形（via）を返す', async () => {
    const { createCore } = require('../host/core/core-bridge');
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-loc-'));
    try {
      const none = createCore({ locator: null, local: { env: { MARUST_STATE: state } } });
      assert.strictEqual(none.via, 'local');
      assert.strictEqual(path.resolve(none.STATE_DIR), path.resolve(state));
      assert.strictEqual(createCore().via, 'scripts_core', '作者のソースの置き場（plugins-author/dev-storage-locator がある）');
      const src = fs.readFileSync(path.join(__dirname, '..', 'host', 'core', 'core-bridge.js'), 'utf8');
      assert.ok(!/paths\.js|atomic_io|parentChain/.test(src), '探し方そのものは本体に無い');
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('旧い Cookie の経路の印（legacyRoutes）は、差し込みも付けない。経路は本体に無い', async () => {
    const { createCore } = require('../host/core/core-bridge');
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-lr-'));
    try {
      const release = createCore({ locator: null, local: { env: { MARUST_STATE: state } } });
      assert.strictEqual(release.legacyRoutes, undefined);
      assert.strictEqual(createCore().legacyRoutes, undefined, '差し込みも旧い印を付けない');
      const holders = [];
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
        if (e.name === 'node_modules' || e.name.startsWith('dist') || e.name === 'dev-state' || e.name === 'test' || e.name === 'docs') return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.js') && fs.readFileSync(full, 'utf8').indexOf('legacyRoutes') !== -1) holders.push(path.relative(path.join(__dirname, '..'), full).split(path.sep).join('/'));
      });
      walk(path.join(__dirname, '..'));
      assert.deepStrictEqual(holders.sort(), [], '旧い印はどこにも無い');
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('差し込みが無い・見失ったときは、作者の置き場の有無で止めず、丸スト自身の保存場所（local）で起動する', async () => {
    const { createCore } = require('../host/core/core-bridge');
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-nl-'));
    try {
      assert.strictEqual(createCore({ locator: null, local: { env: { MARUST_STATE: state } } }).via, 'local');
      assert.strictEqual(createCore({ locator: null, local: { env: {}, isPackaged: true, appData: state } }).via, 'local', '配る build は local');
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  if (failed) { console.error('[v6-boot] ' + failed + ' failed'); process.exit(1); }
  console.log('[v6-boot] all passed');
})();
