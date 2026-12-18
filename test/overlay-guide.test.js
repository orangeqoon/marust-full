'use strict';

const C = require('./_community');
require('./_ui-inline');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const STR = require('../plugins/ui-standard/shell/strings');

const ROOT = path.join(__dirname, '..');
assert.strictEqual(STR.overlayGuidePath, '/plugins/ui-standard/shell/guide/overlay.html');
const page = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'guide', 'overlay.html'), 'utf8');
// 説明ページ: URL の形・ブラウザソース・貼り付け・大きさ・うまく出ないとき
['http://127.0.0.1:18770/overlay/', 'ブラウザ', 'URL', '幅', '高さ', 'うまく出ないとき'].forEach((word) => {
  assert.ok(page.includes(word), word);
});
assert.ok(!/<script/i.test(page), '説明ページは script を持たない');
// 実際のオーバーレイ名が説明の表にある（manifest と食い違わない）
for (const [plugin, names] of [['timer', ['clock']], ['overlay-basic', ['title', 'live-sites']]]) {
  const manifest = JSON.parse(fs.readFileSync(path.join(C.dir(plugin), 'manifest.json'), 'utf8'));
  names.forEach((name) => {
    assert.ok(manifest.overlays.some((o) => o.name === name), plugin + '/' + name);
    assert.ok(page.includes(name), name + ' が説明にある');
  });
}
// オーバーレイの画面は iframe（sandbox にポップアップの許可が無い）なので、説明へのリンクは本体のヘルプのメニューに置く（別ウィンドウ＝使っているブラウザで開く）
const menubar = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'menubar.js'), 'utf8');
assert.ok(menubar.includes('STR.overlayGuideLink') && menubar.includes('STR.overlayGuidePath') && menubar.includes("'_blank'") && menubar.includes("'noopener'"));
const panelHtml = fs.readFileSync(path.join(C.dir('overlay-basic'), 'ui', 'panel.html'), 'utf8');
assert.ok(panelHtml.includes('ヘルプのメニュー'));
console.log('[marust] overlay guide tests passed');
