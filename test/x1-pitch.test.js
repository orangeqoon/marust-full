'use strict';
require('./_ui-inline');

/**
 * 計画 X S1: 打ち出し（PLAN-pitch-levels.md 段 A）。段階の名前と説明・公開用 README・AI に読ませるページ・アプリの入口。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const STR = require('../plugins/ui-standard/shell/strings');
const sync = require('../cli/sync-ai-guide');
const { allowed } = require('../cli/export-public');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.message ? err.message : err); }
}

test('A1: 段階の名前は「名前（説明）」で 3 つ', () => {
  assert.strictEqual(STR.levelNames.basic, '初級（複数のサイトへ同時に配信）');
  assert.strictEqual(STR.levelNames.standard, '中級（まとめて管理）');
  assert.strictEqual(STR.levelNames.advanced, '上級（作る・改良）');
  assert.ok(/読み込みません/.test(STR.levelHints.basic));
  assert.ok(/ログイン/.test(STR.levelHints.standard) && /コメント/.test(STR.levelHints.standard));
  assert.ok(/外から機能を入れる/.test(STR.levelHints.advanced) && /作る/.test(STR.levelHints.advanced));
});

test('A1: 案内ページ（start.html）と GUIDE.md も同じ名前', () => {
  const start = read('plugins/ui-standard/shell/guide/start.html');
  ['複数のサイトへ同時に配信', 'まとめて管理', '作る・改良'].forEach((w) => assert.ok(start.includes(w), w));
  assert.ok(read('docs/GUIDE.md').includes('上級（作る・改良）'));
});

test('A2: README は 3 段階の表と「AI に読ませる」はじめ方・予定を持ち、「海外サイトの対応は作っていません」は無い', () => {
  const md = read('docs/public/README.md');
  assert.ok(/好きな AI に読ませて/.test(md) && /どうすればいいの/.test(md));
  assert.ok(/\*\*初級\*\*[^\n]*複数のサイトへ同時に配信/.test(md) && /\*\*中級\*\*[^\n]*まとめて管理/.test(md) && /\*\*上級\*\*[^\n]*作る・改良/.test(md));
  assert.ok(!/海外サイトの対応は、いまは作っていません/.test(md));
  assert.ok(/OPENREC/.test(md) && /わんコメ/.test(md) && /拡張機能でわんコメとつなげたり/.test(md));
  assert.ok(/AI に貼らないでください/.test(md));
  assert.ok(/docs\/CORE\.md/.test(md));
  const en = read('docs/public/README.en.md');
  assert.ok(/AI-GUIDE\.md/.test(en) && /Three levels/.test(en));
});

test('A3: AI-GUIDE は AI への役目から始まり、秘密を貼らせない・OBS の部品の入れ方・配信キーの場所を持つ', () => {
  const md = read('docs/public/AI-GUIDE.md');
  assert.ok(/1 手順ずつ/.test(md) && /相手の画面の状態を聞きながら/.test(md));
  assert.ok(/秘密を貼らせないでください/.test(md));
  ['obs-multi-rtmp.dll', 'ProgramData', 'WebSocket', 'studio.youtube.com'].forEach((w) => assert.ok(md.includes(w), w));
});

test('A3: plugins/ui-standard/shell/guide/ai-guide.html は AI-GUIDE.md と同じ中身（node cli/sync-ai-guide.js で作る）・インラインの script/style は無い', () => {
  const html = read('plugins/ui-standard/shell/guide/ai-guide.html').replace(/\r\n/g, '\n');
  assert.strictEqual(html, sync.render(read('docs/public/AI-GUIDE.md')));
  assert.ok(!/<script>/.test(html) && !/ style=/.test(html));
  assert.ok(fs.existsSync(path.join(ROOT, 'plugins/ui-standard/shell/guide/ai-guide.js')));
});

test('A3: アプリの入口（ヘルプ → AI に案内してもらう）があり、ページが実在する', () => {
  assert.strictEqual(STR.helpAiGuide, 'AI に案内してもらう');
  assert.ok(fs.existsSync(path.join(ROOT, STR.aiGuidePath.replace(/^\//, ''))));
  assert.ok(/STR\.helpAiGuide/.test(read('plugins/ui-standard/shell/menubar.js')) && /STR\.aiGuidePath/.test(read('plugins/ui-standard/shell/menubar.js')));
});

test('A3: 公開の書き出しは docs/public を直接は出さず、AI-GUIDE.md・CORE.md を決まった場所へ置く（許可リストは docs/public を通さない）', () => {
  assert.strictEqual(allowed('docs/public/AI-GUIDE.md'), false);
  assert.ok(/AI-GUIDE\.md/.test(read('cli/export-public.js')) && /docs\/CORE\.md/.test(read('cli/export-public.js')));
});

if (failed) { console.error('[x1] ' + failed + ' failed'); process.exit(1); }
console.log('[marust] x1 pitch tests passed');
