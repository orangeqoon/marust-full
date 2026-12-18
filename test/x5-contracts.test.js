'use strict';
require('./_ui-inline');

/**
 * 計画 X S9: P5「抜いても壊れない」・P6「差し替えられる（役割ごとの約束の試験）」・P3「約束に無い ctx の使い方 0」。
 *   1. 内蔵プラグインを 1 つずつ抜いて登録簿を起動し、ほかが読み込みに失敗しない（本体はどのプラグインにも頼らない）
 *   2. 役割（provides）ごとの約束の試験（test/contracts/）を、その役割を名乗る内蔵・作者用の全部が満たす・役割の数 ＝ 約束の数
 *   3. プラグインのコードが使う ctx.<口> が、types/plugin-api.d.ts に書いてある口だけ
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const X = require('./_core-x');
const contracts = require('./contracts');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createEventBus } = require('../host/core/event-bus');
const manifestPart = require('../host/layer1/registry/manifest');

const ROOT = X.ROOT;
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

function copyPlugins(dest) {
  fs.cpSync(path.join(ROOT, 'plugins'), dest, {
    recursive: true,
    filter: (src) => path.basename(src) !== 'test' && path.basename(src) !== 'node_modules'
  });
}

function registryFor(builtinRoot, state) {
  const bus = createEventBus({ logger() {} });
  return createRegistry({
    core: { STATE_DIR: state }, appRoot: ROOT, builtinRoot, authorRoot: path.join(state, 'no-author'), externalRoot: path.join(state, 'plugins'),
    bus, logger() {}, modeFor: () => 'legacy', tierFor: () => 'advanced', devModeFor: () => true,
    app: { version: '0.0.0', releasesRepo: 'a/b' }, keys: () => ({}), openExternal: async () => {}
  });
}

async function stopAll(registry) {
  for (const rec of registry.getRunning()) {
    try { if (rec.instance && typeof rec.instance.stop === 'function') await rec.instance.stop(rec.ctx); } catch (_) { /* 後始末 */ }
    try { if (rec.instance && typeof rec.instance.destroy === 'function') await rec.instance.destroy(rec.ctx); } catch (_) { /* 後始末 */ }
  }
}

(async () => {
  await test('P5: 内蔵を 1 つずつ抜いて起動しても、ほかが読み込みに失敗しない（本体はどのプラグインにも頼らない）', async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'x5-state-'));
    const base = path.join(state, 'plugins-copy');
    const side = path.join(state, 'side');
    fs.mkdirSync(side, { recursive: true });
    copyPlugins(base);
    try {
      const ids = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
      // 基準: 全部あるとき
      const bad = (rows) => rows.filter((r) => ['load-failed', 'invalid-exports', 'start-failed', 'error'].indexOf(r.status) !== -1 || r.reason === 'require-failed' || r.reason === 'load-failed').map((r) => r.id + ':' + r.status + ':' + r.reason);
      const full = registryFor(base, fs.mkdtempSync(path.join(state, 's-')));
      await full.loadAll();
      const baseline = bad(full.snapshot());
      await stopAll(full);
      assert.deepStrictEqual(baseline, [], '全部あるときに失敗がある: ' + baseline.join(', '));
      const problems = [];
      for (const id of ids) {
        fs.renameSync(path.join(base, id), path.join(side, id));
        try {
          const registry = registryFor(base, fs.mkdtempSync(path.join(state, 's-')));
          await registry.loadAll();
          const rows = bad(registry.snapshot());
          if (rows.length) problems.push(id + ' を抜くと: ' + rows.join(', '));
          await stopAll(registry);
        } finally { fs.renameSync(path.join(side, id), path.join(base, id)); }
      }
      assert.deepStrictEqual(problems, [], '抜くと壊れるもの: ' + problems.join(' / '));
    } finally { fs.rmSync(state, { recursive: true, force: true }); }
  });

  await test('P6: 役割の数 ＝ 約束の試験の数（役割を足したら test/contracts/ に足す）', () => {
    assert.deepStrictEqual(Array.from(manifestPart.KNOWN_PROVIDES).sort(), contracts.roles().sort());
    contracts.roles().forEach((r) => {
      const c = contracts.CONTRACTS[r];
      assert.ok(c.about && typeof c.check === 'function', r);
      if (c.core) assert.ok(fs.existsSync(path.join(ROOT, c.core)), r + ' の本体の実装 ' + c.core);
    });
  });

  await test('P6: その役割を名乗る内蔵・作者用のプラグインは全部、約束を満たす', () => {
    const dirs = X.pluginDirs();
    let checked = 0;
    const problems = [];
    Object.keys(dirs).forEach((k) => {
      const d = dirs[k];
      const m = d.manifest;
      if (!m || ['theme', 'layout', 'set', 'shell'].indexOf(m.kind) !== -1) return; // データだけのプラグインは役割の約束の外
      const root = path.join(ROOT, d.dir);
      const parts = m.roles
        ? Object.keys(m.roles).map((rn) => ({ label: d.id + ':' + rn, manifest: Object.assign({}, m, m.roles[rn]), main: m.roles[rn].main || 'index.js', provides: m.roles[rn].provides || [] }))
        : [{ label: d.id, manifest: m, main: m.main || 'index.js', provides: m.provides || [] }];
      parts.forEach((part) => {
        let mod = null;
        try { mod = require(path.join(root, part.main)); } catch (e) { problems.push(part.label + ' を読めない: ' + e.message); return; }
        part.provides.forEach((role) => {
          const miss = contracts.check(role, { module: mod, manifest: part.manifest, dir: root });
          checked += 1;
          if (miss.length) problems.push(part.label + ' (' + role + '): ' + miss.join(', '));
        });
      });
    });
    assert.deepStrictEqual(problems, [], problems.join('\n'));
    assert.ok(checked > 50, '確かめた数: ' + checked);
  });

  await test('P3: プラグインのコードが使う ctx.<口> は、types/plugin-api.d.ts の PluginContext に書いてあるものだけ', () => {
    const dts = fs.readFileSync(path.join(ROOT, 'types', 'plugin-api.d.ts'), 'utf8');
    const block = dts.slice(dts.indexOf('export interface PluginContext'), dts.indexOf('export interface Plugin '));
    const known = new Set();
    const re = /^\s{2}(?:readonly )?([a-zA-Z]+)\??[:(]/gm;
    let m;
    while ((m = re.exec(block))) known.add(m[1]);
    assert.ok(known.size > 15, '型から読めた口の数 ' + known.size);
    const used = {};
    X.walkJs('plugins', []).concat(X.walkJs('plugins-author', [])).filter((f) => !/\/(test|ui|shell|overlay|node_modules)\//.test(f) && !/\/boot\.js$/.test(f)).forEach((f) => {
      const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const r2 = /\bctx\.([a-zA-Z]+)/g;
      let mm;
      while ((mm = r2.exec(text))) { (used[mm[1]] = used[mm[1]] || new Set()).add(f); }
    });
    const unknown = Object.keys(used).filter((n) => !known.has(n));
    assert.deepStrictEqual(unknown, [], '型に無い ctx の口: ' + unknown.map((n) => n + '（' + Array.from(used[n]).slice(0, 2).join(', ') + '）').join(' / '));
  });

  if (failed) { console.error('[x5] ' + failed + ' failed'); process.exit(1); }
  console.log('[marust] x5 contracts / one-out / ctx tests passed');
  process.exit(0);
})();
