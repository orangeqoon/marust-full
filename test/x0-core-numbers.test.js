'use strict';
require('./_ui-inline');

/**
 * 計画 X の見張り（PLAN-X-run-all.md §1 の P1・P4・P7・P8）。数えるのは test/_core-x.js。
 * 上限は fixtures/core-boundary.json の "x"。増えたら失敗。ゼロ目標のもの（P1・P4・P8）は減ったら「上限を下げて」と言って失敗する。
 * 大きさ（P7）は上限以下ならよい（減ったら上限を下げる）。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const X = require('./_core-x');
const { createApi } = require('../host/layer1/api');
const { WINDOW_ID } = require('../host/layer1/clients');

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'core-boundary.json'), 'utf8'));
const CEIL = DATA.x;

let failed = 0;
function test(name, fn) {
  try { const r = fn(); if (r && typeof r.then === 'function') throw new Error('sync only'); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.message ? err.message : err); }
}

function ratchet(label, list, ceiling) {
  assert.ok(list.length <= ceiling, label + ' が増えました（' + list.length + ' > ' + ceiling + '）:\n  ' + list.join('\n  '));
  assert.ok(list.length >= ceiling, label + ' が減りました（' + list.length + ' < ' + ceiling + '）。fixtures/core-boundary.json の x の上限を ' + list.length + ' に下げてください。');
}

function stringsPluginKeys() {
  const prefixes = CEIL.stringsPluginPrefixes;
  const text = X.read('plugins/ui-standard/shell/strings.js');
  const keys = [];
  const re = /^ {2}([a-zA-Z0-9]+):/gm;
  let m;
  while ((m = re.exec(text))) { if (prefixes.some((p) => m[1].indexOf(p) === 0)) keys.push(m[1]); }
  return keys;
}

(async () => {
  const described = await createApi({}).call('api.describe', {}, { clientId: WINDOW_ID, kind: 'window', permissions: ['read'] });
  const spaces = new Set(described.methods.map((row) => String(row.method).split('.')[0]));
  const size = X.hostSize();
  const refs = X.pluginIdRefs();
  const keep = new Set(Object.keys(CEIL.keepIdRefs || {}));

  test('P1: 本体の中のプラグイン id（理由つきの例外 keepIdRefs を除く）が ' + CEIL.pluginIdRefs + ' 件のまま', () => {
    ratchet('本体の中のプラグイン id', refs.filter((r) => !keep.has(r)), CEIL.pluginIdRefs);
    Array.from(keep).forEach((k) => { assert.ok(refs.indexOf(k) !== -1, 'keepIdRefs に古い行: ' + k); assert.ok(String(CEIL.keepIdRefs[k]).length > 3, k + ' に理由が要る'); });
  });
  test('P1b: 本体の json/html/css の中のプラグイン id が ' + CEIL.pluginIdRefsAssets + ' 件のまま', () => {
    ratchet('本体の json/html/css の中のプラグイン id', X.pluginIdRefsAssets(), CEIL.pluginIdRefsAssets);
  });
  test('P1: 理由つきの例外 keepIdRefs が ' + CEIL.keepIdRefsMax + ' 件以下（増やさない・直したら下げる）', () => assert.ok(keep.size <= CEIL.keepIdRefsMax, 'keepIdRefs が増えました: ' + keep.size));
  test('P4: plugins/ui-standard/shell/strings.js に残るプラグインの言葉が ' + CEIL.stringsPluginKeys + ' 件のまま', () => ratchet('strings.js のプラグインの言葉', stringsPluginKeys(), CEIL.stringsPluginKeys));
  test('P4: test/ 直下にある特定プラグインの試験が ' + CEIL.rootPluginTests + ' 件のまま', () => ratchet('test/ 直下のプラグインの試験', X.rootPluginTests(), CEIL.rootPluginTests));
  test('P8: category（種類）の名乗りが無い内蔵が ' + CEIL.noCategory + ' 件のまま', () => ratchet('category が無い内蔵', X.noCategory(), CEIL.noCategory));
  test('P7: host/ のファイル数が ' + CEIL.hostFiles + ' 以下', () => { assert.ok(size.files <= CEIL.hostFiles, 'host/ のファイルが増えました: ' + size.files + ' > ' + CEIL.hostFiles); });
  test('P7: host/ の行数が ' + CEIL.hostLines + ' 以下', () => { assert.ok(size.lines <= CEIL.hostLines, 'host/ の行数が増えました: ' + size.lines + ' > ' + CEIL.hostLines); });
  const coreFiles = X.walkJs('host/core', []);
  let coreLines = 0;
  coreFiles.forEach((file) => { coreLines += X.read(file).split('\n').length; });
  test('P7: host/core/ のファイル数が 28 以下', () => { assert.ok(coreFiles.length <= 28, 'host/core/ のファイルが増えました: ' + coreFiles.length + ' > 28'); });
  test('P7: host/core/ の行数が 5650 以下', () => { assert.ok(coreLines <= 5650, 'host/core/ の行数が増えました: ' + coreLines + ' > 5650'); });
  test('P7: api の名前空間が ' + CEIL.apiNamespaces + ' 以下', () => { assert.ok(spaces.size <= CEIL.apiNamespaces, 'api の名前空間が増えました: ' + spaces.size + ' > ' + CEIL.apiNamespaces); });

  // ---- S2: 全ファイルに単位（2・3）か「出す（unit: out ＋ unitTo）」が付いている（PLAN-core-3units §2） ----
  const layers = DATA.layers;
  const scoped = Object.keys(layers.files);
  const outRows = scoped.filter((f) => layers.files[f].unit === 'out');
  test('S2: layers.files の全部に unit（2・3・out）が付き、out には unitTo、単位の名前が 1〜3 にある', () => {
    assert.deepStrictEqual(Object.keys(layers.units), ['1', '2', '3']);
    scoped.forEach((f) => {
      const row = layers.files[f];
      assert.ok(['2', '3', 'out'].indexOf(row.unit) !== -1, f + ' に unit が無い');
      if (row.unit === 'out') assert.ok(/^[a-z][a-z0-9-]*$/.test(row.unitTo || ''), f + ' の unitTo');
      else assert.ok(!row.unitTo, f + ' は残すので unitTo は要らない');
      if (row.star) assert.strictEqual(row.unit, 'out', f + ' の★は出す候補だけ');
    });
  });
  test('S2: 「出す候補」のまま本体にあるファイルが ' + CEIL.unitOut + ' 件のまま（出したら 1 つずつ下げる）', () => ratchet('出す候補', outRows, CEIL.unitOut));
  test('S2: 出す候補のファイルは実在する（出したら layers.files の行を消す）', () => outRows.forEach((f) => assert.ok(fs.existsSync(path.join(X.ROOT, f)), f)));

  console.log('');
  console.log('[x0] P1 id ' + refs.length + ' / P1b ' + X.pluginIdRefsAssets().length + ' / P4 言葉 ' + stringsPluginKeys().length + ' 試験 ' + X.rootPluginTests().length + ' / P8 category なし ' + X.noCategory().length + ' / P7 host ' + size.files + ' ファイル ' + size.lines + ' 行 api ' + spaces.size);
  if (failed) { console.error('[x0] ' + failed + ' failed'); process.exit(1); }
  console.log('[marust] x0 core numbers tests passed');
})();
