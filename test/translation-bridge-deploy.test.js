'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const script = path.resolve(__dirname, '../../../tools/sync_onecomme_plugins.ps1');
test('targeted bridge deployment includes ws, preserves config, and dry-run writes nothing', {skip: process.platform !== 'win32'}, () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-deploy-test-'));
 const appData = path.join(dir, 'appdata');
 const dest = path.join(appData, 'onecomme/plugins/marust');
 const run = args => spawnSync('powershell', ['-NoProfile','-ExecutionPolicy','Bypass','-File', script, '-Plugin','marust', ...args], {env:{...process.env,APPDATA:appData},encoding:'utf8',windowsHide:true,timeout:20000});
 try {
  assert.equal(run(['-WhatIf']).status, 0);
  assert.equal(fs.existsSync(appData), false, 'dry run must not create directories');
  fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(path.join(dest,'config.json'),'preserved-secret-sentinel');
  const other = path.join(appData, 'onecomme/plugins/unrelated.bak');
  fs.mkdirSync(other); fs.writeFileSync(path.join(other,'keep'),'untouched');
  const first = run([]); assert.equal(first.status,0,first.stderr);
  assert.equal(fs.readFileSync(path.join(dest,'config.json'),'utf8'),'preserved-secret-sentinel');
  assert.ok(fs.existsSync(path.join(dest,'plugin.js')));
  assert.ok(fs.existsSync(path.join(dest,'node_modules/ws/package.json')));
  assert.equal(require.resolve('ws',{paths:[dest]}),path.join(dest,'node_modules/ws/index.js'));
  assert.equal(fs.existsSync(path.join(dest,'test')),false);
  assert.ok(fs.existsSync(path.join(other,'keep')),'targeted deployment must not move unrelated backups');
  const second=run([]); assert.equal(second.status,0,second.stderr);
  assert.equal(fs.existsSync(path.join(dest,'node_modules/ws/ws')),false);
 } finally {
  assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));
  fs.rmSync(dir,{recursive:true,force:true});
 }
});

test('missing optional bridge dependency does not block all-plugin dry-run', {skip: process.platform !== 'win32'}, () => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'marust-sync-missing-'));
 try {
  const fixture=path.join(dir,'repo'); const tool=path.join(fixture,'tools/sync_onecomme_plugins.ps1');
  fs.mkdirSync(path.dirname(tool),{recursive:true});fs.copyFileSync(script,tool);
  fs.mkdirSync(path.join(fixture,'onecomme_plugins/onecomme-plugin-marust'),{recursive:true});
  const run=args=>spawnSync('powershell',['-NoProfile','-ExecutionPolicy','Bypass','-File',tool,'-WhatIf',...args],{env:{...process.env,APPDATA:path.join(dir,'appdata')},encoding:'utf8',windowsHide:true,timeout:20000});
  assert.equal(run([]).status,0,'default sync must skip only the optional unavailable bridge');
  assert.notEqual(run(['-Plugin','marust']).status,0,'explicit bridge sync must explain unavailable dependency');
  assert.equal(fs.existsSync(path.join(dir,'appdata')),false);
 } finally {assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(dir,{recursive:true,force:true});}
});
