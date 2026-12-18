'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createPlugin}=require('../lib/connection');
const {createApi}=require('../../../host/layer1/api');
const {relayMethods,handleRelayCall}=require('../../../host/layer1/panel-messages');
const manifest=require('../manifest.json');
const win={clientId:'local-window',kind:'window',permissions:['read','write']};
function setup(send){
  const api=createApi({audit:{write(){}},getState:()=>({plugins:[]})});
  const plugin=createPlugin(send);
  plugin.load({api:{register:(method,handler,options)=>api.registerPluginMethod(manifest.id,method,options,handler,{audience:'public'})}});
  plugin.start();return {api,plugin};
}
test('existing relay plus plugin API supports code-free UI, without new kernel API',async()=>{
  const calls=[];const {api,plugin}=setup(async(method,body)=>{calls.push({method,body});return {success:true,token:'must-not-return'};});
  const allowed=relayMethods('set',manifest);
  assert.ok(allowed.includes('clients.beginPairing'));assert.ok(allowed.includes('onecomme.complete'));
  assert.deepEqual(relayMethods('user',manifest),[]);
  const decision=handleRelayCall({type:'marust:relay',id:'a',method:'onecomme.complete',params:{code:'123456'}},allowed);
  assert.equal(decision.ok,true);
  const result=await api.call(decision.call.method,decision.call.params,win);
  assert.deepEqual(result,{ok:true,state:'connecting'});assert.deepEqual(calls,[{method:'POST',body:{code:'123456'}}]);
  assert.ok(!JSON.stringify(result).includes('must-not-return'));
  const described=await api.call('api.describe',{},win);
  assert.equal(described.methods.find(x=>x.method==='onecomme.complete').owner,'chat-inlet');
  assert.equal(described.methods.some(x=>x.method==='clients.connectOnecomme'),false);
  plugin.stop();
});
test('non-window clients cannot use connection completion; bad code does not send',async()=>{
  let count=0;const {api,plugin}=setup(async()=>{count++;return {success:true};});
  for(const client of [{clientId:'cli',kind:'native',permissions:['read','write']},{clientId:'browser',kind:'browser',permissions:['read','write']},{...win,permissions:['read']}]){
    const result=await api.call('onecomme.complete',{code:'123456'},client);assert.equal(result.ok,false);
  }
  await api.call('onecomme.complete',{code:'invalid'},win);assert.equal(count,0);plugin.stop();
});
test('stop cancels old response; reloading does not issue connection requests',async()=>{
  let resolve;let sends=0;
  const {api,plugin}=setup(()=>{sends++;return new Promise(done=>{resolve=done;});});
  assert.equal(sends,0);
  const pending=api.call('onecomme.complete',{code:'123456'},win);
  await new Promise(done=>setImmediate(done));plugin.stop();resolve({success:true});
  assert.deepEqual(await pending,{ok:false,error:'cancelled'});
  plugin.start();assert.equal(sends,1);plugin.stop();
});
test('bridge status is allowlisted; failures do not echo credentials or comments',async()=>{
  const {plugin}=setup(async()=>({connection:{state:'connected',paired:true,receivedCount:3,token:'secret',comment:'private'}}));
  assert.deepEqual(await plugin.actions.getStatus(),{ok:true,state:'connected',paired:true,receivedCount:3});plugin.stop();
  const bad=setup(async()=>{throw Error('secret');});assert.deepEqual(await bad.api.call('onecomme.complete',{code:'123456'},win),{ok:false,error:'unavailable'});bad.plugin.stop();
});
test('only one panel can claim setup; existing pairing skips and non-window is rejected',async()=>{
  let paired=false;
  const {api,plugin}=setup(async()=>({connection:{state:paired?'connected':'unpaired',paired},success:true}));
  const claims=await Promise.all([api.call('onecomme.claim',{},win),api.call('onecomme.claim',{},win)]);
  assert.equal(claims.filter(x=>x.ok).length,1);assert.equal(claims.filter(x=>x.error==='busy').length,1);
  const attempt=claims.find(x=>x.ok).attempt;
  assert.equal((await api.call('onecomme.complete',{code:'123456',attempt:'different'},win)).error,'busy');
  assert.equal((await api.call('onecomme.complete',{code:'123456',attempt},win)).ok,true);
  paired=true;assert.deepEqual(await api.call('onecomme.claim',{},win),{ok:true,skip:true,state:'connected'});
  assert.equal((await api.call('onecomme.claim',{}, {clientId:'cli',kind:'native',permissions:['read','write']})).ok,false);
  plugin.stop();
});
