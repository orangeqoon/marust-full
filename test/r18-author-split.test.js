'use strict';

const C = require('./_community');
// R18: 作者専用プラグインの分離（plugins-author/）。配る exe に入らないこと、作者の PC では今までどおり読み込まれること。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createRegistry } = require('../host/layer1/plugin-registry');

const ROOT = path.join(__dirname, '..');
const AUTHOR_IDS = [
  'chat-fc2', 'chat-kukulu', 'chat-picarto', 'chat-rumble', 'chat-soop', 'chat-twitch',
  'ext-nico', 'ext-monitor', 'ext-viewers', 'kukulu-sleep', 'sample', 'sample-v2',
  'twitch', 'youtube', 'kick', 'rumble', 'soop', 'twitcasting', 'niconico', 'fc2', 'picarto', 'kukulu', 'author-modes'
];

let pending = Promise.resolve();
function test(name, fn) {
  pending = pending.then(async () => {
    try { await fn(); console.log('ok ' + name); } catch (err) { console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); process.exit(1); }
  });
}

function manifestOf(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
}

function tmpState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-r18-'));
  return Object.assign({}, createCore(), { STATE_DIR: dir, DATA_DIR: path.join(dir, 'data') });
}

function packagerIgnores(script) {
  const out = [];
  const pattern = /--ignore=(\S+)/g;
  let m;
  while ((m = pattern.exec(script))) out.push(new RegExp(m[1].replace(/^"|"$/g, '')));
  return out;
}

// 作者の昔からの引き継ぎ（V6。開発者モードのときだけ読む。配り物には入らない）。audience は dev。
const DEV_LEGACY_IDS = ['dev-legacy-migrate', 'dev-legacy-import', 'dev-storage-locator'];

test('plugins-author has exactly the author plugins (audience author) and the dev legacy plugins (audience dev)', () => {
  const dirs = fs.readdirSync(path.join(ROOT, 'plugins-author'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => e.name).sort(); // _neon-vendor は manifest の無い部品置き場（W58）
  assert.deepStrictEqual(dirs, AUTHOR_IDS.concat(DEV_LEGACY_IDS).sort());
  dirs.forEach((id) => {
    const m = manifestOf(path.join(ROOT, 'plugins-author', id));
    assert.strictEqual(m.id, id);
    assert.strictEqual(m.audience, DEV_LEGACY_IDS.indexOf(id) === -1 ? 'author' : 'dev', id);
  });
});

test('nothing left in plugins/ is marked author, and none of the author ids is there', () => {
  const dirs = fs.readdirSync(path.join(ROOT, 'plugins'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  dirs.forEach((id) => {
    assert.ok(AUTHOR_IDS.indexOf(id) === -1, id);
    if (id === 'sites') { // plugins/sites/<site>/（R16）
      fs.readdirSync(path.join(ROOT, 'plugins', 'sites')).forEach((site) => {
        assert.notStrictEqual(manifestOf(path.join(ROOT, 'plugins', 'sites', site)).audience, 'author', site);
      });
      return;
    }
    assert.notStrictEqual(manifestOf(path.join(ROOT, 'plugins', id)).audience, 'author', id);
  });
});

test('public build ignores plugins-author and dist-author; the file list that ships has no author plugin', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const ignores = packagerIgnores(pkg.scripts.build);
  const shipped = (rel) => !ignores.some((re) => re.test('/' + rel));
  const files = [];
  (function walk(dir, rel) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      if (e.name === 'node_modules') return;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else files.push(r);
    });
  }(path.join(ROOT, 'plugins-author'), 'plugins-author'));
  assert.ok(files.length > 0);
  files.forEach((f) => assert.strictEqual(shipped(f), false, f));
  assert.strictEqual(shipped('plugins/bulk-title/index.js'), false, 'exe は核だけ。セットは横の plugins/ へ（C2-3）');
  assert.strictEqual(shipped('host/core/api.js'), true);
  assert.strictEqual(shipped('dist-author/marust-win32-x64/marust.exe'), false);
});

test('作者用の配り物（build:author・dist-author）は無い。作者は全入り版に MARUST_SET_DIR を足して使う（cli/start-author.cmd）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.scripts['build:author'] && !pkg.scripts['build:author:pack']);
  assert.ok(!fs.existsSync(path.join(ROOT, 'cli', 'build-author.js')));
  const cmd = fs.readFileSync(path.join(ROOT, 'cli', 'start-author.cmd'), 'utf8');
  assert.ok(cmd.includes('MARUST_SET_DIR') && cmd.includes('plugins-author') && cmd.includes('MARUST_DEV_AUTOPAIR=1'));
  // 配る用でも、dockview の dist は入る
  assert.ok(!packagerIgnores(pkg.scripts.build).some((re) => re.test('/node_modules/dockview/dist/dockview.js')));
  const gitignore = fs.readFileSync(path.join(ROOT, '..', '..', '.gitignore'), 'utf8');
  assert.ok(gitignore.indexOf('streaming/marust/dist-author/') !== -1);
});

test('author machine: the registry loads plugins-author with source author', () => {
  const registry = createRegistry({ core: tmpState(), appRoot: ROOT, externalRoot: path.join(os.tmpdir(), 'marust-r18-absent-' + process.pid), logger() {} });
  const rows = registry.discover();
  AUTHOR_IDS.forEach((id) => {
    const row = rows.find((r) => r.id === id);
    assert.ok(row, id);
    assert.strictEqual(row.source, 'set', id);
    assert.ok(row.dir.indexOf('plugins-author') !== -1, id);
  });
  ['twitch', 'youtube', 'kick'].forEach((id) => assert.strictEqual(rows.find((r) => r.id === id).status, 'accepted', id));
  assert.ok(rows.find((r) => r.id === 'timer'));
  assert.strictEqual(rows.find((r) => r.id === 'timer').source, 'set');
});

test('public machine: without plugins-author the registry loads no author plugin and does not fail', () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-r18-app-'));
  fs.cpSync(path.join(C.dir('timer')), path.join(app, 'plugins', 'timer'), { recursive: true });
  const registry = createRegistry({ core: tmpState(), appRoot: app, externalRoot: path.join(os.tmpdir(), 'marust-r18-absent2-' + process.pid), logger() {} });
  const rows = registry.discover();
  assert.ok(rows.some((r) => r.id === 'timer'));
  assert.strictEqual(rows.filter((r) => r.dir.indexOf('plugins-author') !== -1).length, 0);
  assert.strictEqual(registry.paths.authorRoot, ''); // 作者用の置き場が無いときは空（C2-1。ある・無いは set-dirs.js が決める）
});

test('gcal default title is no longer the NeonTimer one', () => {
  const src = fs.readFileSync(path.join(C.dir('gcal'), 'index.js'), 'utf8');
  assert.strictEqual(src.indexOf('NeonTimer Task'), -1);
  const schema = fs.readFileSync(path.join(C.dir('gcal'), 'config.schema.json'), 'utf8');
  assert.strictEqual(schema.indexOf('NeonTimer Task'), -1);
});

test('NeonTimer import APIs are the dev plug-in dev-legacy-import (V6): dev-only audience, not in the host', () => {
  const api = require('./_api-source').read();
  assert.ok(!/secrets\.importRun|import-neontimer/.test(api.replace(/^ \*.*$/gm, '')));
  assert.ok(!fs.existsSync(path.join(ROOT, 'host', 'import-neontimer.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'plugins-author', 'dev-legacy-import', 'lib', 'catalog.js')));
  assert.strictEqual(manifestOf(path.join(ROOT, 'plugins-author', 'dev-legacy-import')).audience, 'dev');
});

pending.then(() => console.log('r18 author split ok'));
