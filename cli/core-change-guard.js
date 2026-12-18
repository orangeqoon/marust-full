#!/usr/bin/env node
'use strict';
// Feature work must not change the kernel. Baselines contain hashes, never source.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const PROTECTED = ['host', 'ui', 'main.js', 'electron-main.js', 'types/plugin-api.d.ts'];
const DEFAULT_BASELINE = process.env.MARUST_CORE_BASELINE ? path.resolve(process.env.MARUST_CORE_BASELINE) : path.join(ROOT, 'work', 'core-change-baseline.json');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function snapshot(root) {
  const files = {};
  function walk(relative) {
    const absolute = path.join(root, relative);
    let stat;
    try { stat = fs.lstatSync(absolute); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error('protected-symlink');
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute).sort()) walk(relative + '/' + name);
    } else if (stat.isFile()) files[relative] = sha(fs.readFileSync(absolute));
    else throw new Error('unsupported-protected-entry');
  }
  PROTECTED.forEach(walk);
  // Check staged changes independently: staging a different version must not pass
  // merely because the working tree was subsequently put back.
  const staged = execFileSync('git', ['ls-files', '--stage', '-z', '--', ...PROTECTED], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024
  });
  return {files, indexHash: sha(staged)};
}

function validate(baseline) {
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!baseline || baseline.schemaVersion !== 1 || JSON.stringify(baseline.protected) !== JSON.stringify(PROTECTED) ||
      !baseline.files || Array.isArray(baseline.files) || typeof baseline.files !== 'object' || !hash(baseline.indexHash)) throw new Error('invalid-baseline');
  const names = Object.keys(baseline.files);
  if (!names.length) throw new Error('empty-baseline');
  for (const name of names) {
    if (name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..') ||
        !PROTECTED.some(prefix => name === prefix || ((prefix === 'host' || prefix === 'ui') && name.startsWith(prefix + '/'))) || !hash(baseline.files[name])) throw new Error('invalid-baseline');
  }
}

function capture(root, file) {
  const current = snapshot(root);
  if (!Object.keys(current.files).length) throw new Error('empty-protected-tree');
  const baseline = {schemaVersion: 1, protected: PROTECTED, createdAt: new Date().toISOString(), ...current};
  fs.mkdirSync(path.dirname(file), {recursive: true});
  // Never silently rebaseline a changed kernel. Each task must retain its original.
  fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + '\n', {flag: 'wx'});
  return {ok: true, captured: true, fileCount: Object.keys(current.files).length};
}

function check(root, file) {
  const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
  validate(baseline);
  const current = snapshot(root);
  const added = [], removed = [], modified = [];
  for (const name of Object.keys(current.files).sort()) {
    if (!Object.hasOwn(baseline.files, name)) added.push(name);
    else if (current.files[name] !== baseline.files[name]) modified.push(name);
  }
  for (const name of Object.keys(baseline.files).sort()) if (!Object.hasOwn(current.files, name)) removed.push(name);
  const indexChanged = current.indexHash !== baseline.indexHash;
  return {ok: !added.length && !removed.length && !modified.length && !indexChanged, added, removed, modified, indexChanged};
}

function main(args) {
  let command = args.shift(), baseline = DEFAULT_BASELINE, json = false;
  if (!['capture', 'check'].includes(command)) throw new Error('usage: core-change-guard capture|check [--baseline file] [--json]');
  while (args.length) {
    const arg = args.shift();
    if (arg === '--json') json = true;
    else if (arg === '--baseline' && args.length && !args[0].startsWith('--')) baseline = path.resolve(args.shift());
    else throw new Error('invalid-argument');
  }
  const result = command === 'capture' ? capture(ROOT, baseline) : check(ROOT, baseline);
  if (json) console.log(JSON.stringify(result));
  else if (result.captured) console.log('[core-change-guard] Baseline captured (' + result.fileCount + ' files). Existing changes are not approved by capture.');
  else {
    console.log('[core-change-guard] ' + (result.ok ? 'PASS: kernel unchanged since task baseline' : 'FAIL: kernel changed since task baseline'));
    for (const key of ['added', 'removed', 'modified']) for (const name of result[key]) console.error(key + ': ' + name);
    if (result.indexChanged) console.error('protected index changed');
  }
  return result.ok ? 0 : 1;
}
if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) {
    const reason = ['ENOENT', 'EEXIST'].includes(error.code) ? error.code : /^([a-z-]+|usage: .+)$/.test(error.message) ? error.message : 'guard-unavailable';
    console.error('[core-change-guard] FAIL: ' + reason + '. Missing baseline/Git or failed inspection never passes.');
    process.exitCode = 1;
  }
}
module.exports = {capture, check, PROTECTED};
