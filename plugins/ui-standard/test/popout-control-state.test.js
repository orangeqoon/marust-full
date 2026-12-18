'use strict';
const assert=require('assert');
const {createPopoutControlState}=require('../shell/core/popout-control-state');
(async()=>{
 const values=new Map(); const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
 const manager=createPopoutControlState(storage);
 function win(){let state={pin:false,ghost:false};return {marustPopout:{toggle:async action=>{if(action!=='state')state[action]=!state[action];return {ok:true,...state}}}}}
 const first=win(); manager.attach(first,'one');
 manager.remember(first,{ok:true,pin:true,ghost:true});
 const next=win();manager.attach(next,'one');await manager.ready(next);
 const actual=await next.marustPopout.toggle('state'); assert.strictEqual(actual.pin,true);assert.strictEqual(actual.ghost,true);
 manager.attach(next,'one');await manager.ready(next);assert.strictEqual((await next.marustPopout.toggle('state')).pin,true,'duplicate attach must not toggle');
 const clean=win();manager.attach(clean,'two');await manager.ready(clean);assert.strictEqual((await clean.marustPopout.toggle('state')).pin,false);
 const broken=createPopoutControlState({getItem(){throw Error('denied')},setItem(){throw Error('denied')}});broken.attach(win(),'x');
 console.log('popup control state persistence/restore/isolation/storage failure PASS');
})().catch(e=>{console.error(e);process.exitCode=1});
