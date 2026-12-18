'use strict';
const assert=require('assert');
const {createRecovery}=require('../plugins/sites/soop/recovery');
async function flush(){for(let i=0;i<30;i++)await Promise.resolve();}
function world(){let live=true,ready=false,response={ok:true};const timers=new Map(),sent=[];let seq=0,latest={title:'latest',category:'Art'};
 const r=createRecovery({isLive:()=>live,ready:async()=>({ready,need:ready?null:'config'}),latest:async()=>latest,send:async input=>{sent.push({...input});return typeof response==='function'?response(input):response;},setTimeout:(fn,ms)=>{timers.set(++seq,{fn,ms});return seq},clearTimeout:id=>timers.delete(id)});
 return {r,sent,timers,setReady:v=>ready=v,setLive:v=>live=v,setResponse:v=>response=v,setLatest:v=>latest=v,async tick(){const entry=timers.entries().next().value;assert.ok(entry);timers.delete(entry[0]);entry[1].fn();await flush();}};
}
(async()=>{
 const w=world();w.r.start();await w.tick();assert.strictEqual(w.r.status().state,'needs-sync');assert.strictEqual(w.sent.length,0);
 w.setReady(true);w.r.authUpdated();await w.tick();assert.deepStrictEqual(w.sent,[{title:'latest',category:'Art'}]);assert.strictEqual(w.r.status().state,'ready');
 w.r.authUpdated();await w.tick();assert.strictEqual(w.sent.length,1,'ordinary cookie refresh does not repeatedly post an unchanged healthy title');
 w.setLatest({title:'explicit latest'});w.r.authUpdated(true);await w.tick();assert.strictEqual(w.sent.at(-1).title,'explicit latest','explicit reconnect reads latest desired title');
 w.setResponse({ok:false,error:'network'});await w.r.run({title:'old'});assert.strictEqual(w.r.status().state,'retrying');assert.strictEqual([...w.timers.values()][0].ms,15000);
 w.setResponse({ok:true});await w.r.run({title:'new'});await w.tick();assert.strictEqual(w.sent.at(-1).title,'new');assert.strictEqual(w.sent.filter(x=>x.title==='old').length,1,'superseded title is never retried');
 w.setResponse({ok:false,error:'unauthorized'});await w.r.run({title:'auth-pending'});const count=w.sent.length;await w.tick();assert.strictEqual(w.sent.length,count,'expired login does not hammer title endpoint');w.setResponse({ok:true});w.r.authUpdated();await w.tick();assert.strictEqual(w.sent.at(-1).title,'auth-pending');
 w.setLive(false);await w.r.run({title:'disabled'});assert.notStrictEqual(w.sent.at(-1).title,'disabled');w.r.stop();assert.strictEqual(w.timers.size,0);
 const q=world();q.setReady(true);q.r.start();let release;q.setResponse(()=>new Promise(r=>release=r));const first=q.r.run({title:'in-flight'});await flush();await q.r.run({title:'newest'});release({ok:true});await first;q.setResponse({ok:true});await q.tick();assert.strictEqual(q.sent.at(-1).title,'newest');q.r.stop();
 console.log('SOOP recovery: missing initial capture, resync, backoff, newest title, expired login, disabled/stop cleanup PASS');
})().catch(e=>{console.error(e);process.exitCode=1});
