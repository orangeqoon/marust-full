'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createFavorites } = require('../plugins/bulk-title/lib/favorites');
const neonFiles = require('../plugins-author/dev-legacy-import/lib/neon-files'); // NeonTimer の user_data.json を読む（開発者プラグイン dev-legacy-import）

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-fav-'));
  const state = path.join(dir, 'state');
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(root, 'streaming', 'NeonTimerApp'), { recursive: true });
  const real = createCore();
  const core = { STATE_DIR: state, ROOT_DIR: root, DATA_DIR: path.join(state, 'data'), atomicWriteJsonSync: real.atomicWriteJsonSync };
  return { dir: dir, root: root, core: core, fav: createFavorites({ core: core }) };
}

function main() {
  const t = setup();
  try {
    // 空
    assert.deepStrictEqual(t.fav.get().titles, []);

    // 追加: 新しいものが先頭・二重は入れない
    assert.strictEqual(t.fav.add('title', 'one').added, true);
    assert.strictEqual(t.fav.add('title', 'two').added, true);
    assert.strictEqual(t.fav.add('title', 'one').added, false);
    assert.deepStrictEqual(t.fav.get().titles, ['two', 'one']);
    assert.strictEqual(t.fav.add('category', 'Art').added, true);
    assert.deepStrictEqual(t.fav.get().categories, ['Art']);

    // 入力の検査
    assert.strictEqual(t.fav.add('title', '').error, 'bad-value');
    assert.strictEqual(t.fav.add('title', '   ').error, 'bad-value');
    assert.strictEqual(t.fav.add('title', 'x'.repeat(201)).error, 'bad-value');
    assert.strictEqual(t.fav.add('category', 'x'.repeat(101)).error, 'bad-value');
    assert.strictEqual(t.fav.add('title', 'a\u0000b').error, 'bad-value');
    assert.strictEqual(t.fav.add('title', 5).error, 'bad-value');
    assert.strictEqual(t.fav.add('other', 'x').error, 'bad-kind');

    // 解除
    assert.strictEqual(t.fav.remove('title', 'one').removed, true);
    assert.strictEqual(t.fav.remove('title', 'one').removed, false);
    assert.deepStrictEqual(t.fav.get().titles, ['two']);

    // 50 件で古いものを捨てる
    for (let i = 0; i < 60; i += 1) t.fav.add('title', 'n' + i);
    const titles = t.fav.get().titles;
    assert.strictEqual(titles.length, 50);
    assert.strictEqual(titles[0], 'n59');
    assert.strictEqual(titles.indexOf('two'), -1);

    // 取り込み（V6: 読むのは dev-legacy-import の neon-files・足すのは bulk-title の merge）: user_data.json が無い
    const t2 = setup();
    assert.strictEqual(neonFiles.readFavorites(t2.core), null);
    // あり: 重複は入れない・読むだけ
    const neon = path.join(t2.root, 'streaming', 'NeonTimerApp', 'user_data.json');
    const original = JSON.stringify({
      favoriteTitles: ['A', 'B', 'A', '', 5],
      favoriteCategories: ['Art', 'Just Chatting'],
      presets: [3600, 7230, 9000, 10800, 21600, 36000],
      windowState: { x: 1 }
    });
    fs.writeFileSync(neon, original);
    t2.fav.add('title', 'B');
    const read = neonFiles.readFavorites(t2.core);
    const got = t2.fav.merge(read.titles, read.categories);
    assert.strictEqual(got.ok, true);
    assert.strictEqual(got.titlesAdded, 1);
    assert.strictEqual(got.titlesSkipped, 1);
    assert.strictEqual(got.categoriesAdded, 2);
    assert.deepStrictEqual(got.titles, ['B', 'A']);
    assert.deepStrictEqual(read.presets, [3600, 7230, 9000, 10800, 21600, 36000]);
    assert.strictEqual(fs.readFileSync(neon, 'utf8'), original);
    // 2 回目は増えない
    const again2 = neonFiles.readFavorites(t2.core);
    const again = t2.fav.merge(again2.titles, again2.categories);
    assert.strictEqual(again.titlesAdded, 0);
    assert.strictEqual(again.categoriesAdded, 0);
    // 壊れたプリセットは無視
    fs.writeFileSync(neon, JSON.stringify({ favoriteTitles: [], presets: [1, 2, 3] }));
    assert.strictEqual(neonFiles.readFavorites(t2.core).presets, null);
    // merge の入力: 変な値は捨てる・上限 50 件
    assert.deepStrictEqual(t2.fav.merge([5, '', 'ok'], 'nope').titlesAdded, 1);
    const many = [];
    for (let i = 0; i < 80; i += 1) many.push('m' + i);
    const full = t2.fav.merge(many, []);
    assert.strictEqual(full.titles.length, 50);

    // 壊れた保存ファイルは空として扱う
    const file = path.join(t.core.STATE_DIR, 'data', 'marust', 'favorites.json');
    fs.writeFileSync(file, '{broken');
    assert.deepStrictEqual(t.fav.get().titles, []);
    fs.rmSync(t2.dir, { recursive: true, force: true });
    console.log('[marust] favorites tests passed');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
}

main();
