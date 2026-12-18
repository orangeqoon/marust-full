'use strict';

/**
 * R10: この PC から切り離す。scripts_core が無くても止まらず、丸スト自身の保存場所（paths-local.js）で動く。
 * 作者の PC（scripts_core あり）は保存場所が今までと同じ。偽物・一時フォルダだけ。本物の state/ は読み書きしない。
 */

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { createCore, resolveCoreDir } = require('../host/core/core-bridge');
const { createLocalCore, resolveLocalState, atomicWriteJsonSync, resolveNewestPath } = require('../host/core/paths-local');
const { createUiSettings } = require('../host/layer1/ui-settings');
const { createDevMode } = require('../host/layer1/dev-mode');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}
function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rm(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

(async () => {
  await test('保存場所の決め方: MARUST_STATE → exe は APPDATA\\marust → ソースは dev-state', () => {
    const a = resolveLocalState({ env: { MARUST_STATE: path.join(os.tmpdir(), 'x-state'), APPDATA: 'ignored' }, isPackaged: true });
    assert.deepStrictEqual([a.source, a.stateDir], ['env', path.resolve(path.join(os.tmpdir(), 'x-state'))]);
    const b = resolveLocalState({ env: { APPDATA: path.join(os.tmpdir(), 'ad') }, isPackaged: true });
    assert.deepStrictEqual([b.source, b.stateDir], ['appdata', path.join(path.resolve(path.join(os.tmpdir(), 'ad')), 'marust')]);
    const c = resolveLocalState({ env: {}, isPackaged: false });
    assert.strictEqual(c.source, 'dev-state');
    assert.strictEqual(c.stateDir, path.join(ROOT, 'dev-state'));
    assert.strictEqual(resolveLocalState({ env: { MARUST_STATE: '   ' }, isPackaged: false }).source, 'dev-state', '空白だけの指定は無視');
  });

  await test('代わりの core は createCore と同じ形で、作るだけでは何も書かない', () => {
    const dir = path.join(os.tmpdir(), 'r10-never-created-' + process.pid);
    const core = createLocalCore({ env: { MARUST_STATE: dir } });
    assert.strictEqual(fs.existsSync(dir), false);
    const real = createCore();
    for (const key of Object.keys(real)) {
      if (key === 'via' || key === 'legacyRoutes') continue; // 作者の保存場所の印（差し込みだけが付ける）
      assert.ok(key in core, key + ' が無い');
    }
    assert.strictEqual(core.STATE_DIR, path.resolve(dir));
    assert.strictEqual(core.SERVICES_DIR, path.join(path.resolve(dir), 'services'));
    assert.strictEqual(core.ROOT_DIR, '', 'ROOT_DIR は空（NeonTimer など作者の場所を見に行かない）');
    assert.strictEqual(core.via, 'local');
  });

  await test('atomicWriteJsonSync: 親フォルダを作って書く・上書き・一時ファイルを残さない。resolveNewestPath は新しい場所が先', () => {
    const dir = tmp('r10-io-');
    try {
      const file = path.join(dir, 'a', 'b', 'x.json');
      atomicWriteJsonSync(file, { n: 1 });
      atomicWriteJsonSync(file, { n: 2 });
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { n: 2 });
      assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['x.json']);
      const legacy = path.join(dir, 'legacy.json');
      fs.writeFileSync(legacy, '{}');
      assert.strictEqual(resolveNewestPath(file, [legacy]), path.resolve(file));
      assert.strictEqual(resolveNewestPath(path.join(dir, 'none.json'), [legacy]), path.resolve(legacy));
      assert.strictEqual(resolveNewestPath(path.join(dir, 'none.json'), []), null);
    } finally { rm(dir); }
  });

  await test('createCore: scripts_core が見つからなければ代わりを使う。MARUST_SCRIPTS_ROOT の指定ミスだけは止まる', () => {
    const lonely = tmp('r10-lonely-');
    const state = tmp('r10-state-');
    try {
      assert.throws(() => resolveCoreDir({ startDir: lonely, envRoot: '' }), (e) => e.code === 'MARUST_SCRIPTS_CORE_NOT_FOUND');
      const core = createCore({ startDir: lonely, envRoot: '', local: { env: { MARUST_STATE: state } } });
      assert.strictEqual(core.via, 'local');
      assert.strictEqual(core.STATE_DIR, path.resolve(state));
      assert.throws(() => createCore({ startDir: lonely, envRoot: lonely }), (e) => e.code === 'MARUST_SCRIPTS_CORE_NOT_FOUND');
    } finally { rm(lonely); rm(state); }
  });

  await test('差し込み（locator）が scripts_core を見失っても、作者の版かどうかでは止めず丸スト自身の保存場所に切り替える', () => {
    const lonely = tmp('r10-author-');
    const state = tmp('r10-authorstate-');
    try {
      assert.strictEqual(createCore({ startDir: lonely, envRoot: '', local: { env: {}, isPackaged: true, appData: state } }).via, 'local');
      assert.strictEqual(createCore({ startDir: lonely, envRoot: '', local: { env: { MARUST_STATE: state } } }).via, 'local');
    } finally { rm(lonely); rm(state); }
  });

  await test('CLI・MCP（preferAppData）: ソースから動いても %APPDATA%\marust が既にあればそちらを見る。無ければ dev-state', () => {
    const appData = tmp('r10-appdata-');
    try {
      assert.strictEqual(resolveLocalState({ env: {}, isPackaged: false, appData: appData, preferAppData: true }).source, 'dev-state');
      fs.mkdirSync(path.join(appData, 'marust'));
      const got = resolveLocalState({ env: {}, isPackaged: false, appData: appData, preferAppData: true });
      assert.deepStrictEqual([got.source, got.stateDir], ['appdata', path.join(path.resolve(appData), 'marust')]);
      assert.strictEqual(resolveLocalState({ env: {}, isPackaged: false, appData: appData }).source, 'dev-state', '指定が無ければ今までどおり');
      assert.strictEqual(resolveLocalState({ env: { MARUST_STATE: appData }, isPackaged: false, appData: appData, preferAppData: true }).source, 'env');
    } finally { rm(appData); }
  });

  await test('作者の PC: scripts_core が見つかり、保存場所は今までと同じ（切り替わらない）', () => {
    const core = createCore();
    assert.strictEqual(core.via, 'scripts_core');
    const paths = require(path.join(resolveCoreDir().dir, 'paths.js'));
    assert.strictEqual(core.STATE_DIR, paths.STATE_DIR);
    assert.strictEqual(core.ROOT_DIR, paths.ROOT_DIR);
    assert.ok(core.ROOT_DIR.length > 0);
    assert.notStrictEqual(core.STATE_DIR, createLocalCore({ env: {}, isPackaged: false }).STATE_DIR);
  });

  await test('新しく入れた PC: ui-settings が空 → 案内が出る（setupDone なし）・表示の細かさは初級・開発者モードは exe ならオフ', async () => {
    const state = tmp('r10-fresh-');
    try {
      const core = createLocalCore({ env: { MARUST_STATE: state }, isPackaged: true });
      const ui = createUiSettings({ stateDir: core.STATE_DIR, atomicWriteJsonSync: core.atomicWriteJsonSync });
      const view = ui.getView();
      assert.strictEqual(view.readable, true, '無いファイルは「空」であって読めないのではない');
      assert.strictEqual(view.setupDone, false);
      assert.strictEqual(view.uiLevel, '');
      const dm = createDevMode({ isPackaged: true, env: {}, stateDir: core.STATE_DIR, atomicWriteJsonSync: core.atomicWriteJsonSync });
      assert.strictEqual(dm.get().devMode, false);
      const { createApi } = require('../host/layer1/api');
      const api = createApi({ core, uiSettings: ui, devMode: dm, getState() { return { plugins: [] }; } });
      const got = await api.call('ui.getSettings', {}, { clientId: 'b1', kind: 'browser', permissions: ['read'] });
      assert.deepStrictEqual([got.uiLevel, got.uiLevelSet, got.setupDone, got.readable], ['basic', false, false, true]);
      const win = { clientId: require('../host/layer1/clients').WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
      assert.strictEqual((await api.call('ui.setSettings', { setupDone: true }, win)).ok, true);
      assert.ok(fs.existsSync(path.join(state, 'data', 'marust', 'ui-settings.json')), '書くのは丸スト用の保存場所の中だけ');
    } finally { rm(state); }
  });

  await test('scripts_core の無い場所へコピーして起動できる（プラグイン一覧まで）', () => {
    const copy = tmp('r10-copy-');
    const state = tmp('r10-copystate-');
    try {
      for (const name of ['host', 'ui', 'plugins', 'package.json']) {
        fs.cpSync(path.join(ROOT, name), path.join(copy, name), { recursive: true });
      }
      const probe = path.join(copy, 'probe.js');
      fs.writeFileSync(probe, [
        "const { createCore } = require('./host/core/core-bridge');",
        "const core = createCore();",
        "const { createEventBus } = require('./host/core/event-bus');",
        "const { createSecretProvider } = require('./host/core/vault');",
        "const { createRegistry } = require('./host/layer1/plugin-registry');",
        "const bus = createEventBus();",
        "const secrets = createSecretProvider({ core, logger: () => {} });",
        "const registry = createRegistry({ core, appRoot: __dirname, bus, secrets, modeFor: () => 'legacy' });",
        "const found = registry.discover();",
        "console.log(JSON.stringify({ via: core.via, state: core.STATE_DIR, plugins: found.length, hasAuthor: found.some((p) => p.id === 'ext-nico') }));"
      ].join('\n'));
      const env = Object.assign({}, process.env, { MARUST_STATE: state, NODE_PATH: path.join(ROOT, 'node_modules') });
      delete env.MARUST_SCRIPTS_ROOT;
      const out = cp.spawnSync(process.execPath, [probe], { cwd: copy, env: env, encoding: 'utf8' });
      assert.strictEqual(out.status, 0, out.stderr);
      const got = JSON.parse(out.stdout.trim().split(/\r?\n/).pop());
      assert.strictEqual(got.via, 'local');
      assert.strictEqual(got.state, path.resolve(state));
      assert.ok(got.plugins >= 20, 'プラグインが読める: ' + got.plugins);
      assert.strictEqual(got.hasAuthor, false, '作者専用は入っていない');
    } finally { rm(copy); rm(state); }
  });

  if (failed > 0) { console.error(failed + ' test(s) failed'); process.exit(1); }
  console.log('r10-local-core ok');
})();
