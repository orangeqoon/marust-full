'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { requirePlugin } = require('./_plugins');
const api = requirePlugin('site-youtube');
const credential = JSON.stringify({ client_id:'FAKE-CLIENT', client_secret:'FAKE-SECRET', refresh_token:'FAKE-REFRESH', access_token:'FAKE-ACCESS', expiry_date:4102444800000 });
function response(status, body) { return { status, text:async()=>JSON.stringify(body) }; }
function boot(fetch, value = credential) {
  const plugin = api.createSiteYoutube({ fetch });
  plugin.load({ mode:()=> 'live', secrets:{ get:async()=>({ok:true,value}), set:async()=>({ok:true}) }, logger(){} });
  return plugin;
}
for (const status of [403,429,500,503]) test('list HTTP '+status+' is preserved and stops fallback', async()=>{
  let calls=0;
  const p=boot(async()=>{calls++;return response(status,{error:{message:'FAKE-SECRET'}});});
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'http-'+status});
  assert.equal(calls,1);
  const diag=await p.actions.getStatus();
  assert.equal(diag.lastStage,'list-active');
  assert.ok(!JSON.stringify(diag).includes('FAKE-SECRET'));
});
test('missing credentials never calls network', async()=>{
  const p=boot(async()=>{throw Error('must not fetch');},'{}');
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'not-configured'});
  assert.equal((await p.actions.getStatus()).lastStage,'credentials');
});
test('network failure is distinct from no broadcast',async()=>{
  const p=boot(async()=>{throw Error('FAKE-SECRET');});
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'network'});
});
test('empty successful lists alone report no broadcast',async()=>{
  let calls=0; const p=boot(async()=>{calls++;return response(200,{items:[]});});
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'no-broadcast'});
  assert.equal(calls,3);
});
test('invalid success body is not no broadcast',async()=>{
  const p=boot(async()=>response(200,{}));
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'invalid-response'});
});
test('refresh server failure is not invalid credentials',async()=>{
  const p=boot(async()=>response(503,{}),JSON.stringify({...JSON.parse(credential),expiry_date:1}));
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'http-503'});
  assert.equal((await p.actions.getStatus()).lastStage,'refresh-token');
});
test('update rejection records the update stage',async()=>{
  const p=boot(async(url,init)=>init.method==='PUT'?response(403,{}):response(200,{items:[{id:'fake',snippet:{title:'before'}}]}));
  assert.deepEqual(await p.updateMetadata({title:'test'},{}),{ok:false,error:'http-403'});
  assert.equal((await p.actions.getStatus()).lastStage,'update-title');
});
test('status errors are observable without overwriting last update',async()=>{
  const p=boot(async()=>response(403,{}));
  assert.deepEqual(await p.getStatus(),{});
  const diag=await p.actions.getStatus();
  assert.equal(diag.lastStatusError,'http-403'); assert.equal(diag.statusStage,'list-active'); assert.equal(diag.lastOk,null);
});

for (const [name, value, expected] of [
  ['ready', credential, 'ready'],
  ['incomplete', '{}', 'incomplete'],
  ['invalid', 'invalid-json', 'invalid-format']
]) test('credential diagnostic: '+name,async()=>{
  const p=boot(async()=>{throw Error('must not fetch');},value);
  assert.equal((await p.actions.getStatus()).credentialsState,expected);
});
for (const [error, expected] of [['not-found','missing'],['denied','vault-unavailable']]) test('credential access: '+error,async()=>{
  const p=api.createSiteYoutube({fetch:async()=>{throw Error('must not fetch');}});
  p.load({mode:()=> 'live',secrets:{get:async()=>({ok:false,error})}});
  assert.equal((await p.actions.getStatus()).credentialsState,expected);
});
