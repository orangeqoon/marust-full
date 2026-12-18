'use strict';
require('./_ui-inline');

/**
 * V0 境目の試験（v3 §2・§2.1・§6）。
 * 「OBS マルチRTMP だけで配信するのに要らないもの」が本体（host/・api・ui/panels）に何個残っているかを数える。
 * 一覧と上限は test/fixtures/core-boundary.json（v3 §2 の表の写し。判断で増減しない）。
 * 増えたら失敗。減ったら「ceiling を下げて」と言って失敗する（V1〜V6 で 0 に近づける）。
 * 数えるのは 3 種類: ① 本体に残っているファイル ② api の名前空間（api.describe から数える） ③ 作者専用の読み込み（文字列の目印）。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createApi, CORE_NAMESPACES } = require('../host/layer1/api');
const { WINDOW_ID } = require('../host/layer1/clients');

const ROOT = path.join(__dirname, '..');
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'core-boundary.json'), 'utf8'));

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

async function count() {
  const files = DATA.files.filter((row) => exists(row.path));
  const described = await createApi({}).call('api.describe', {}, { clientId: WINDOW_ID, kind: 'window', permissions: ['read'] });
  const spaces = {};
  described.methods.forEach((row) => { spaces[String(row.method).split('.')[0]] = true; });
  const namespaces = DATA.namespaces.filter((row) => spaces[row.name]);
  const methodSet = {};
  described.methods.forEach((row) => { methodSet[row.method] = true; });
  const methods = DATA.methods.filter((row) => methodSet[row.method]);
  const markers = DATA.markers.filter((row) => exists(row.path) && fs.readFileSync(path.join(ROOT, row.path), 'utf8').indexOf(row.text) !== -1);
  return { files, namespaces, methods, markers };
}

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.message ? err.message : err); }
}

function ratchet(label, list, ceiling, describe) {
  test('本体に残っている「プラグインへ移すもの」（' + label + '）が ' + ceiling + ' 件のまま', () => {
    const lines = list.map((row) => '  [' + row.stage + '] ' + row.feature + ' — ' + describe(row)).join('\n');
    assert.ok(list.length <= ceiling, label + ' が増えました（' + list.length + ' > ' + ceiling + '）。本体に置いてはいけません:\n' + lines);
    assert.ok(list.length >= ceiling, label + ' が減りました（' + list.length + ' < ' + ceiling + '）。fixtures/core-boundary.json の ceiling を ' + list.length + ' に下げてください。');
  });
}

(async () => {
  const found = await count();

  test('一覧そのものが正しい（段階の名前・重複なし・上限は一覧の数以下）', () => {
    const stages = new Set(['V2', 'V3', 'V4', 'V6', 'V7']);
    DATA.files.concat(DATA.namespaces, DATA.methods, DATA.markers).forEach((row) => assert.ok(stages.has(row.stage), JSON.stringify(row)));
    assert.strictEqual(new Set(DATA.files.map((row) => row.path)).size, DATA.files.length);
    assert.strictEqual(new Set(DATA.namespaces.map((row) => row.name)).size, DATA.namespaces.length);
    assert.strictEqual(new Set(DATA.methods.map((row) => row.method)).size, DATA.methods.length);
    assert.ok(DATA.ceiling.files <= DATA.files.length && DATA.ceiling.namespaces <= DATA.namespaces.length && DATA.ceiling.methods <= DATA.methods.length && DATA.ceiling.markers <= DATA.markers.length);
  });

  ratchet('ファイル', found.files, DATA.ceiling.files, (row) => row.path);
  ratchet('api の名前空間', found.namespaces, DATA.ceiling.namespaces, (row) => row.name + '.*');
  ratchet('api のメソッド（名前空間の一部だけ）', found.methods, DATA.ceiling.methods, (row) => row.method);
  ratchet('作者専用の読み込み', found.markers, DATA.ceiling.markers, (row) => row.path + ' の ' + row.text);

  test('本体に残すと決めたもの（v3 §3）は数えていない・実在する', () => {
    const counted = DATA.files.map((row) => row.path).concat(DATA.namespaces.map((row) => row.name), DATA.methods.map((row) => row.method));
    DATA.keep.files.forEach((keep) => { assert.ok(counted.indexOf(keep) === -1, keep); assert.ok(exists(keep), keep + ' が無い'); });
    DATA.keep.namespaces.forEach((keep) => assert.ok(counted.indexOf(keep) === -1, keep));
  });

  // ---- L7: 全ファイルに層（L7c）。core か layer1 ----
  const LAYERS = DATA.layers;
  function listJs(dir, deep) {
    const out = [];
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach((entry) => {
      const rel = dir + '/' + entry.name;
      if (entry.isDirectory()) { if (deep) listJs(rel, deep).forEach((f) => out.push(f)); } else if (entry.name.endsWith('.js')) out.push(rel);
    });
    return out;
  }
  const ROOT_FILES = ['electron-main.js', 'main.js'];
  const scoped = listJs('host', true).concat(listJs('ui/core', true), listJs('ui', false), ROOT_FILES);

  test('L7: 本体の全ファイル（host・ui・ルート）に層が付いている・古い行が無い', () => {
    const missing = scoped.filter((f) => !LAYERS.files[f]);
    assert.deepStrictEqual(missing, [], '層が無いファイル。fixtures/core-boundary.json の layers.files に足してください: ' + missing.join(', '));
    const stale = Object.keys(LAYERS.files).filter((f) => scoped.indexOf(f) === -1);
    assert.deepStrictEqual(stale, [], '実在しない行。layers.files から消してください: ' + stale.join(', '));
  });

  test('L7: 層は core か layer1。host/core/ は core、それ以外は layer1', () => {
    assert.deepStrictEqual(LAYERS.names, { core: '核', layer1: '一層目' });
    Object.keys(LAYERS.files).forEach((f) => {
      const row = LAYERS.files[f];
      const expected = f.startsWith('host/core/') ? 'core' : 'layer1';
      assert.strictEqual(row.layer, expected, f + ' の layer');
    });
  });


  // 人を通さずに confirmed: true を付ける道（host/ と プラグインの index.js・lib/）。K3 で 0（K1 評価 Should 1）。
  // タイマーの自動送信は核の予約（host/core/fanout-gate.js）の判定の結果として confirmed を付ける（リテラルの true は書かない）。
  function scanConfirmed(dir, acc) {
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach((entry) => {
      const rel = dir + '/' + entry.name;
      if (entry.isDirectory()) { if (entry.name !== 'ui' && entry.name !== 'shell' && entry.name !== 'node_modules' && entry.name !== 'test') scanConfirmed(rel, acc); return; }
      if (entry.name.endsWith('.js') && /confirmed:[ ]*true/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) acc.push(rel);
    });
    return acc;
  }
  const confirmedFiles = scanConfirmed('host', []).concat(scanConfirmed('plugins', []));
  test('K1: host/ とプラグイン本体で confirmed: true を付けるファイルが ' + DATA.ceiling.confirmedTrue + ' 件のまま', () => {
    assert.ok(confirmedFiles.length <= DATA.ceiling.confirmedTrue, '増えました: ' + confirmedFiles.join(', '));
    assert.ok(confirmedFiles.length >= DATA.ceiling.confirmedTrue, '減りました（' + confirmedFiles.join(', ') + '）。ceiling.confirmedTrue を下げてください。');
  });

  // ctx.core（本体の中身への裏口）を使う内蔵・作者用のプラグイン（K3。K2 評価の答え 5）。dev-shadow（STATE_DIR）と dev-legacy-import だけ（どちらも開発者用）。
  function scanCtxCore(dir, acc) {
    if (!fs.existsSync(path.join(ROOT, dir))) return acc;
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach((entry) => {
      const rel = dir + '/' + entry.name;
      if (entry.isDirectory()) { if (entry.name !== 'ui' && entry.name !== 'shell' && entry.name !== 'node_modules' && entry.name !== 'test') scanCtxCore(rel, acc); return; }
      if (entry.name.endsWith('.js') && /\bctx\.core\b|\bctx && ctx\.core\b/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) acc.push(rel);
    });
    return acc;
  }
  const ctxCoreFiles = scanCtxCore('plugins', []).concat(scanCtxCore('plugins-author', []));
  test('K3: ctx.core を使う内蔵・作者用のプラグインのファイルが ' + DATA.ceiling.ctxCore + ' 件のまま', () => {
    assert.ok(ctxCoreFiles.length <= DATA.ceiling.ctxCore, '増えました: ' + ctxCoreFiles.join(', ') + '。ctx に必要な口を足してください（裏口 ctx.core は増やさない）');
    assert.ok(ctxCoreFiles.length >= DATA.ceiling.ctxCore, '減りました（' + ctxCoreFiles.join(', ') + '）。ceiling.ctxCore を下げてください。');
  });

  console.log('');
  console.log('[v0] 本体に残っている移す予定のもの: ファイル ' + found.files.length + ' / api 名前空間 ' + found.namespaces.length + ' / メソッド ' + found.methods.length + ' / 作者専用 ' + found.markers.length);
  if (failed) { console.error('[v0] ' + failed + ' failed'); process.exit(1); }
  console.log('[marust] v0 core boundary tests passed');
})();
