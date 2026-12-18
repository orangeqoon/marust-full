'use strict';

/**
 * 計画 X・S11（3 単位をフォルダで見せる）。docs/public/CORE.md の図とフォルダが一致することを見張る。
 *   - host/ の直下に .js を置かない（host/core/ か host/layer1/ のどちらか）
 *   - core-boundary.json の layers.files で unit が 2 のものは host/core/engine/ または host/layer1/、3 のものは host/core/ または host/layer1/（または起動の electron-main.js・main.js）
 *   - 単位の付いていない host/ のファイルが無い
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const boundary = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'core-boundary.json'), 'utf8'));
const FILES = boundary.layers.files;

function walk(dir, out) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out); else if (e.name.endsWith('.js')) out.push(path.relative(ROOT, full).split(path.sep).join('/'));
  });
  return out;
}
const hostFiles = walk(path.join(ROOT, 'host'), []);
const unitOf = (rel) => {
  if (FILES[rel]) return FILES[rel].unit;
  const dirKey = Object.keys(FILES).find((k) => k.endsWith('/') && rel.startsWith(k));
  if (dirKey) return FILES[dirKey].unit;
  const top = rel.split('/').slice(0, 3).join('/');
  return FILES[top] ? FILES[top].unit : (FILES[top + '/'] ? FILES[top + '/'].unit : '');
};

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name + '\n' + (err && err.stack || err)); }
}

test('host/ の直下に .js が無い（core か layer1 のどちらか）', () => {
  const loose = hostFiles.filter((f) => f.split('/').length === 2);
  assert.deepStrictEqual(loose, []);
  assert.ok(hostFiles.every((f) => /^host\/(core|layer1)\//.test(f)));
});

test('単位 2 のファイルは host/core/engine/ または host/layer1/、単位 3 のファイルは host/core/ または host/layer1/ にある', () => {
  const wrong = [];
  hostFiles.forEach((rel) => {
    const unit = unitOf(rel);
    if (unit === '2' && !rel.startsWith('host/core/engine/') && !rel.startsWith('host/layer1/')) wrong.push(rel + ' (単位 2 なのに core/engine でも layer1 でも無い)');
    if (unit === '3' && !rel.startsWith('host/core/') && !rel.startsWith('host/layer1/')) wrong.push(rel + ' (単位 3 なのに core でも layer1 でも無い)');
    if (unit !== '2' && unit !== '3') wrong.push(rel + ' (単位が付いていない)');
  });
  assert.deepStrictEqual(wrong, []);
});

test('layers の host/ のファイルが実在する（移したのに表が古い、を防ぐ）', () => {
  const gone = Object.keys(FILES).filter((k) => k.startsWith('host/') && !fs.existsSync(path.join(ROOT, k)));
  assert.deepStrictEqual(gone, []);
});

test('CORE.md が 3 単位とフォルダ名を書いている', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'public', 'CORE.md'), 'utf8');
  ['host/core/', 'obs-multi-rtmp'].forEach((s) => assert.ok(doc.includes(s), s));
});

if (failed) { console.error('[x5] ' + failed + ' failed'); process.exit(1); }
console.log('[x5] passed');
