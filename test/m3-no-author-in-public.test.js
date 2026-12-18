'use strict';

// 計画 M・M3: 公開側（host/・plugins/・ui/・main.js・electron-main.js）に作者専用の言葉・判定を戻さない。
// コメントだけの行も数える。作者専用は plugins-author/ にだけ置く。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TARGETS = ['host', 'plugins', 'ui', 'main.js', 'electron-main.js', 'package.json', 'GLOSSARY.md'];
const TEXT = /\.(js|json|html|css|md|cmd|ps1)$/;
const FORBIDDEN = [/NeonTimer/i, /isAuthorBuild/, /distribution\s*={2,3}\s*['"]author['"]/];

function files(target) {
  const abs = path.join(ROOT, target);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return [abs];
  const out = [];
  fs.readdirSync(abs, { withFileTypes: true }).forEach((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('dist')) return;
    const full = path.join(abs, entry.name);
    if (entry.isDirectory()) out.push(...files(path.relative(ROOT, full)));
    else if (TEXT.test(entry.name)) out.push(full);
  });
  return out;
}

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

test('公開側に NeonTimer・isAuthorBuild・distribution === author が出てこない（コメント・試験も含めて 0）', () => {
  const hits = [];
  TARGETS.forEach((target) => files(target).forEach((file) => {
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (FORBIDDEN.some((re) => re.test(line))) hits.push(path.relative(ROOT, file).split(path.sep).join('/') + ':' + (i + 1));
    });
  }));
  assert.deepStrictEqual(hits, [], '作者専用の言葉が公開側に戻っています: ' + hits.join(', '));
});

test('自動ペアリングは環境変数なしでは開かない（承認を迂回する道を置き場の有無で開けない）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'host', 'layer1', 'dev-autopair.js'), 'utf8');
  assert.ok(src.includes("MARUST_DEV_AUTOPAIR !== '1'"));
});

if (failed) { console.error('[m3] ' + failed + ' failed'); process.exit(1); }
console.log('[m3] all passed');
