'use strict';

/**
 * N4: 公開用の書き出し（cli/export-public.js）と、秘密・作者のパスの検査。偽のフォルダだけ。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { exportPublic, scanDir, allowed, publicPackageJson, listTracked, EXPORT_SKIP_TESTS } = require('../cli/export-public');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

// 検査に引っかかる文字をこのファイル自体に書かないよう、ドライブ名は組み立てる
const DRIVE = ['C', ':'].join('');
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'n4-')); }
function put(root, rel, text) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

test('allowed: 作者用・履歴・内部の文書・秘密になりうる名前は出さない', () => {
  ['plugins-author/x/index.js', 'docs/history/a.md', 'docs/reviews/M1-request.md', 'docs/NEXT-CHAT.md', 'docs/PLAN-v2-roadmap.md', 'dev-state/a.json',
    'AGENTS.md', 'README.md', 'README.en.md', 'state/x-cookies.json', 'foo.pem', '.env', '.env.local', 'host/rumble_captured.json', 'a/marust-modes.json'].forEach((rel) => {
    assert.strictEqual(allowed(rel), false, rel);
  });
  ['host/core/api.js', 'plugins/timer/index.js', 'plugins/ui-standard/shell/strings.js', 'docs/GUIDE.md', 'docs/PLUGIN-API.md', 'docs/ARCHITECTURE.md', 'docs/RELEASE.md', 'package.json', 'test/a.test.js'].forEach((rel) => {
    assert.strictEqual(allowed(rel), true, rel);
  });
});

test('scanDir: 作者のパス・各種トークン・秘密鍵・webhook を見つける（値は返さない）', () => {
  const dir = tmp();
  try {
    put(dir, 'a.js', 'const p = "' + DRIVE + '\\\\scripts\\\\state";\n');
    put(dir, 'b.js', 'const p = "' + DRIVE + '/Users/Someone Else/x";\n');
    put(dir, 'c.json', JSON.stringify({ k: 'AIza' + 'A'.repeat(35) }));
    put(dir, 'd.md', 'token ghp_' + 'a'.repeat(36) + '\n');
    put(dir, 'e.txt', '-----BEGIN ' + 'PRIVATE KEY-----\n');
    put(dir, 'f.js', 'https://discord.com/api/webhooks/123456789/' + 'a'.repeat(30) + '\n');
    put(dir, 'g.js', 'x = "GOCSPX-' + 'a'.repeat(24) + '"\n');
    put(dir, 'sub/h-cookies.json', '{}');
    put(dir, 'clean.js', 'module.exports = 1; // きれい\n');
    const rules = scanDir(dir).map((f) => f.file + '|' + f.rule);
    ['a.js|作者の PC の絶対パス', 'b.js|利用者フォルダ', 'c.json|Google API', 'd.md|GitHub', 'e.txt|秘密鍵', 'f.js|Discord', 'g.js|Google OAuth', 'sub/h-cookies.json|秘密になりうる'].forEach((want) => {
      assert.ok(rules.some((r) => r.indexOf(want) === 0), want + ' が見つからない: ' + rules.join(', '));
    });
    assert.ok(!rules.some((r) => r.indexOf('clean.js') === 0));
    scanDir(dir).forEach((f) => assert.deepStrictEqual(Object.keys(f).sort(), ['file', 'line', 'rule']));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('exportPublic: 許可したものだけ書き出し、README・LICENSE は docs/public から、package.json は公開用に直す', () => {
  const src = tmp();
  const out = path.join(tmp(), 'out');
  try {
    put(src, 'host/a.js', 'module.exports = 1;\n');
    put(src, 'plugins-author/x/index.js', 'secret stuff\n');
    put(src, 'docs/history/h.md', 'history\n');
    put(src, 'docs/GUIDE.md', '# guide\n');
    put(src, 'docs/public/README.md', '# 公開 README\n');
    put(src, 'docs/public/LICENSE', 'MIT License\n');
    put(src, 'README.md', '# 内部 README ' + DRIVE + '\\scripts\n');
    put(src, 'package.json', JSON.stringify({ name: 'marust', private: true, license: 'ISC', scripts: { test: 'x', 'test:ext': 'y', 'test:onecomme': 'z' } }));
    const files = ['host/a.js', 'plugins-author/x/index.js', 'docs/history/h.md', 'docs/GUIDE.md', 'docs/public/README.md', 'docs/public/LICENSE', 'README.md', 'package.json'];
    const res = exportPublic({ srcRoot: src, outDir: out, files });
    assert.deepStrictEqual(res.findings, []);
    assert.ok(fs.existsSync(path.join(out, 'host/a.js')) && fs.existsSync(path.join(out, 'docs/GUIDE.md')));
    assert.ok(!fs.existsSync(path.join(out, 'plugins-author')) && !fs.existsSync(path.join(out, 'docs/history')) && !fs.existsSync(path.join(out, 'docs/public')));
    assert.strictEqual(fs.readFileSync(path.join(out, 'README.md'), 'utf8'), '# 公開 README\n');
    assert.strictEqual(fs.readFileSync(path.join(out, 'LICENSE'), 'utf8'), 'MIT License\n');
    const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.license, 'MIT');
    assert.strictEqual(pkg.scripts['test:ext'], undefined);
    assert.strictEqual(pkg.scripts['test:onecomme'], undefined);
    assert.strictEqual(pkg.scripts.test, 'x');
  } finally { fs.rmSync(src, { recursive: true, force: true }); fs.rmSync(path.dirname(out), { recursive: true, force: true }); }
});

test('exportPublic: 空でない出力先・git の中・出力先なしは断る', () => {
  const src = tmp();
  const full = tmp();
  try {
    put(full, 'x.txt', 'x');
    assert.throws(() => exportPublic({ srcRoot: src, outDir: full, files: [] }), /out-dir-not-empty/);
    assert.throws(() => exportPublic({ srcRoot: src, files: [] }), /out-dir-required/);
    const here = path.join(__dirname, '..', '.n4-test-out');
    assert.throws(() => exportPublic({ srcRoot: src, outDir: here, files: [] }), /out-dir-inside-git/);
    fs.rmSync(here, { recursive: true, force: true });
  } finally { fs.rmSync(src, { recursive: true, force: true }); fs.rmSync(full, { recursive: true, force: true }); }
});

test('publicPackageJson: private を外し、作者の PC 用の試験の入口を消す', () => {
  const out = JSON.parse(publicPackageJson(JSON.stringify({ private: true, scripts: { 'test:ext': 'a', 'test:onecomme': 'b', build: 'c' } })));
  assert.strictEqual(out.private, false);
  assert.deepStrictEqual(Object.keys(out.scripts), ['build']);
});

test('allowed: AGENTS.md・CLAUDE.md はどの階層でも出さない。token・認証情報の json も出さない。host/core/vault.js は出す', () => {
  ['sub/AGENTS.md', 'a/b/CLAUDE.md', 'x/token-store.json', 'x/credentials.json', 'x/client_secret_1.json', 'x/cookies.txt', 'x/a.sqlite', 'x/vault-data.json'].forEach((rel) => assert.strictEqual(allowed(rel), false, rel));
  ['host/core/vault.js', 'host/vault-keys.js'].forEach((rel) => assert.strictEqual(allowed(rel), true, rel));
});

test('scanDir: 拡張子に関係なく文字のファイルは見る（.mjs・拡張子なし）。バイナリは飛ばす', () => {
  const dir = tmp();
  try {
    put(dir, 'a.mjs', 'x = "ghp_' + 'b'.repeat(36) + '"\n');
    put(dir, 'NOEXT', 'AIza' + 'C'.repeat(35) + '\n');
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 65, 73, 122, 97]));
    const files = scanDir(dir).map((f) => f.file).sort();
    assert.deepStrictEqual(files, ['NOEXT', 'a.mjs']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('実際の追跡ファイルを書き出すと、検査は 0 件・.gitignore と README.en.md が付き、check-syntax と OAuth の共通部品がある', () => {
  const out = path.join(tmp(), 'out');
  try {
    const res = exportPublic({ outDir: out, files: listTracked(path.join(__dirname, '..')), allowDirty: true });
    assert.deepStrictEqual(res.findings, []);
    const ign = fs.readFileSync(path.join(out, '.gitignore'), 'utf8');
    ['dev-state/', 'node_modules/', 'plugins-author/', '*.pem'].forEach((w) => assert.ok(ign.includes(w), w));
    assert.ok(fs.existsSync(path.join(out, 'README.en.md')) && fs.existsSync(path.join(out, 'LICENSE')));
    assert.ok(!/AGENTS\.md/.test(fs.readFileSync(path.join(out, 'README.en.md'), 'utf8')));
    assert.ok(fs.existsSync(path.join(out, 'test', 'check-syntax.js')), 'npm run check の本体');
    assert.ok(fs.existsSync(path.join(out, 'plugins', 'sites', 'twitch', 'lib', 'oauth.js')), 'OAuth の共通部品（git の無視に落ちていた）');
    assert.ok(!fs.existsSync(path.join(out, 'plugins-author')) && !fs.existsSync(path.join(out, 'docs', 'history')) && !fs.existsSync(path.join(out, 'AGENTS.md')));
    assert.ok(!fs.existsSync(path.join(out, 'docs', 'public')));
    EXPORT_SKIP_TESTS.forEach((rel) => assert.ok(!fs.existsSync(path.join(out, rel)), rel));
  } finally { fs.rmSync(path.dirname(out), { recursive: true, force: true }); }
});

test('追跡中のファイルに未コミットの変更があるときは、書き出しを断る（作業ツリーをコピーするため）', () => {
  const repo = tmp();
  const out = path.join(tmp(), 'out');
  const git = (args) => require('child_process').spawnSync('git', ['-C', repo].concat(args), { encoding: 'utf8' });
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 't@example.invalid']);
    git(['config', 'user.name', 't']);
    git(['config', 'commit.gpgsign', 'false']);
    put(repo, 'a.js', '1\n');
    git(['add', 'a.js']);
    assert.strictEqual(git(['commit', '-q', '-m', 'x']).status, 0);
    fs.writeFileSync(path.join(repo, 'a.js'), '2 // 未コミット\n');
    assert.throws(() => exportPublic({ srcRoot: repo, outDir: out }), /working-tree-dirty/);
    git(['checkout', '--', 'a.js']);
    assert.doesNotThrow(() => exportPublic({ srcRoot: repo, outDir: out }));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(path.dirname(out), { recursive: true, force: true }); }
});

if (failed) { console.error('\n[n4] ' + failed + ' failed'); process.exit(1); }
console.log('\n[marust] n4 export-public tests passed');
