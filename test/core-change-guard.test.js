'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {capture, check} = require('../cli/core-change-guard');

function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-core-guard-'));
  // Do not let an inherited Git environment touch the user's real index.
  const env = {...process.env};
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const original = {};
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) {original[key]=process.env[key];delete process.env[key];}
  const git = args => execFileSync('git', args, {cwd: root, env, stdio:'pipe'});
  const put = (name, text) => {const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
  const baseline = path.join(root,'work/baseline.json');
  try {
    git(['init','-q']);
    put('host/core/base.js','initial\n');put('host/layer1/api.js','original\n');
    put('ui/panel space.js','original\n');put('main.js','original\n');put('electron-main.js','original\n');
    put('types/plugin-api.d.ts','original\n');put('.gitignore','ui/ignored.bin\n');
    git(['add','.']);
    // A dirty initial tree is allowed, but subsequent changes to that file are not.
    put('host/core/base.js','existing user changes\n');
    capture(root,baseline);
    run({root,baseline,put,git});
  } finally {
    for (const [key,value] of Object.entries(original)) process.env[key]=value;
    fs.rmSync(root,{recursive:true,force:true});
  }
}

test('unchanged dirty kernel and plugin-only edits pass without changing index',()=>fixture(({root,baseline,put,git})=>{
  const before=git(['ls-files','--stage','-z']);
  put('plugins/feature/index.js','feature');
  assert.equal(check(root,baseline).ok,true);
  assert.deepEqual(git(['ls-files','--stage','-z']),before);
}));
test('same-line-count edit to existing dirty file fails',()=>fixture(({root,baseline,put})=>{
  put('host/core/base.js','different content\n');
  const result=check(root,baseline);assert.equal(result.ok,false);assert.deepEqual(result.modified,['host/core/base.js']);
}));
test('layer1 addition and ignored binary UI addition both fail',()=>fixture(({root,baseline,put})=>{
  put('host/layer1/onecomme-connect.js','feature');put('ui/ignored.bin',Buffer.from([0,255]));
  assert.deepEqual(check(root,baseline).added,['host/layer1/onecomme-connect.js','ui/ignored.bin']);
}));
test('deletion, rename and contract edits fail',()=>fixture(({root,baseline,put})=>{
  fs.renameSync(path.join(root,'ui/panel space.js'),path.join(root,'ui/renamed.js'));
  fs.unlinkSync(path.join(root,'main.js'));put('types/plugin-api.d.ts','changed');
  const result=check(root,baseline);assert.equal(result.ok,false);
  assert.deepEqual(result.removed,['main.js','ui/panel space.js']);assert.deepEqual(result.modified,['types/plugin-api.d.ts']);
}));
test('staged-only kernel edit fails even when working content is restored',()=>fixture(({root,baseline,put,git})=>{
  put('host/layer1/api.js','new API');git(['add','host/layer1/api.js']);put('host/layer1/api.js','original\n');
  const result=check(root,baseline);assert.equal(result.ok,false);assert.equal(result.indexChanged,true);assert.deepEqual(result.modified,[]);
}));
test('missing baseline, corrupt baseline and recapture fail closed',()=>fixture(({root,baseline})=>{
  assert.throws(()=>check(root,path.join(root,'missing.json')));
  assert.throws(()=>capture(root,baseline),{code:'EEXIST'});
  fs.writeFileSync(baseline,'{}');assert.throws(()=>check(root,baseline),/invalid-baseline/);
}));
test('unavailable Git fails instead of silently passing',()=>fixture(({root,baseline})=>{
  fs.renameSync(path.join(root,'.git'),path.join(root,'.git-disabled'));
  assert.throws(()=>check(root,baseline));
}));
