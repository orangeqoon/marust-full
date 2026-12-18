'use strict';

// W58: 作者用サイト10件が NeonTimerApp を直接 require せず、plugins-author/_neon-vendor の写しを使うことを確かめる。
// 実行: node test/w58-neon-vendor.test.js（ネットには出ない。秘密のファイルは読まない）

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP_ROOT = path.join(__dirname, '..');
const AUTHOR_DIR = path.join(APP_ROOT, 'plugins-author');
const VENDOR_DIR = path.join(AUTHOR_DIR, '_neon-vendor');
const NEON_DIR = path.join(APP_ROOT, '..', 'NeonTimerApp');
const LEGACY_READERS = ['dev-legacy-import', 'dev-legacy-migrate'];
const VENDORED = [
  'fc2.js', 'kick.js', 'kukulu.js', 'niconico.js', 'picarto.js', 'rumble.js',
  'soop.js', 'twitcasting.js', 'twitch.js', 'youtube-live.js', 'google-calendar.js'
];

let failed = 0;

function test(name, fn) {
  try {
    const result = fn();
    if (result === 'skip') console.log('skip ' + name);
    else console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function listJs(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listJs(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function listAll(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listAll(full, out);
    else out.push(full);
  }
  return out;
}

test('plugins-author has no require of NeonTimerApp/ (except legacy readers)', () => {
  const pattern = /require\(\s*['"`][^'"`]*NeonTimerApp\//;
  const hits = [];
  for (const file of listJs(AUTHOR_DIR, [])) {
    const top = path.relative(AUTHOR_DIR, file).split(path.sep)[0];
    if (LEGACY_READERS.includes(top)) continue;
    if (pattern.test(fs.readFileSync(file, 'utf8'))) hits.push(path.relative(APP_ROOT, file));
  }
  assert.deepStrictEqual(hits, []);
});

test('wrappers require ../_neon-vendor/<module>', () => {
  const map = {
    fc2: 'fc2', kick: 'kick', kukulu: 'kukulu', niconico: 'niconico', picarto: 'picarto',
    rumble: 'rumble', soop: 'soop', twitcasting: 'twitcasting', twitch: 'twitch', youtube: 'youtube-live'
  };
  for (const id of Object.keys(map)) {
    const source = fs.readFileSync(path.join(AUTHOR_DIR, id, 'index.js'), 'utf8');
    assert.ok(source.includes("require('../_neon-vendor/" + map[id] + "')"), id);
    assert.ok(source.includes('dryRun === true'), id + ' dryRun');
  }
});

test('vendored files equal NeonTimerApp except the first comment line', () => {
  if (!fs.existsSync(NEON_DIR)) return 'skip';
  for (const name of VENDORED) {
    const vendored = fs.readFileSync(path.join(VENDOR_DIR, name));
    const original = fs.readFileSync(path.join(NEON_DIR, name));
    const nl = vendored.indexOf(0x0a);
    assert.ok(nl > 0, name + ' has a first line');
    const first = vendored.slice(0, nl).toString('utf8').replace(/\r$/, '');
    assert.ok(first.startsWith('// 写し元: NeonTimerApp/' + name), name + ' first line: ' + first);
    assert.ok(vendored.slice(nl + 1).equals(original), name + ' body equals original');
  }
});

test('_neon-vendor has no manifest.json', () => {
  const manifests = listAll(VENDOR_DIR, []).filter((file) => path.basename(file) === 'manifest.json');
  assert.deepStrictEqual(manifests, []);
});

test('_neon-vendor/core.js uses the locator and does not walk parents', () => {
  const source = fs.readFileSync(path.join(VENDOR_DIR, 'core.js'), 'utf8');
  assert.ok(source.startsWith('// 写し元: NeonTimerApp/core.js'), 'provenance line');
  assert.ok(source.includes("require('../dev-storage-locator/locator')"), 'locator');
  assert.ok(source.includes('resolveCoreDir().dir'), 'resolveCoreDir');
  assert.ok(!/path\.dirname\(|process\.env|existsSync|for \(/.test(source), 'no parent search');
});

if (failed) {
  console.error(failed + ' failed');
  process.exitCode = 1;
} else {
  console.log('w58-neon-vendor: all ok');
}