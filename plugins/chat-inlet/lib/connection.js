'use strict';
const {request,publicStatus}=require('./bridge');
function createPlugin(send=request) {
  let stopped=true, generation=0, pending=false, claim=null, serial=0;
  async function status() {
    try {return publicStatus(await send('GET'));} catch (_) {return {ok:false,state:'unavailable'};}
  }
  async function complete(params) {
    if(stopped) return {ok:false,error:'stopped'};
    if(!params || typeof params.code!=='string' || !/^\d{6}$/.test(params.code)) return {ok:false,error:'invalid-code'};
    if(pending) return {ok:false,error:'busy'};
    if(claim && (claim.until<=Date.now() || params.attempt!==claim.id)) return {ok:false,error:'busy'};
    const gen=generation;pending=true;
    try {
      // The bridge redeems the one-use code. Long-lived credentials never pass
      // through this plugin, the panel, diagnostics or logs.
      const result=await send('POST',{code:params.code});
      if(stopped || gen!==generation) return {ok:false,error:'cancelled'};
      if(!result || result.success!==true) return {ok:false,error:'connect-failed'};
      return {ok:true,state:'connecting'};
    } catch (_) {return {ok:false,error:'unavailable'};}
    finally {if(gen===generation){pending=false;claim=null;}}
  }
  async function claimConnect() {
    if(stopped) return {ok:false,error:'stopped'};
    const gen=generation;
    const current=await status();
    if(stopped || gen!==generation) return {ok:false,error:'cancelled'};
    if(current.ok!==true) return {ok:false,error:'unavailable'};
    if(current.paired===true) return {ok:true,skip:true,state:current.state};
    if(pending || (claim && claim.until>Date.now())) return {ok:false,error:'busy'};
    claim={id:String(generation)+'-'+String(++serial),until:Date.now()+15000};
    return {ok:true,attempt:claim.id};
  }
  return {
    load(ctx) {
      const registered=ctx.api.register('onecomme.complete',complete,{access:'write',windowOnly:true,
        description:'このPCのわんコメへ接続設定を渡す',params:{code:{type:'string',required:true,max:6},attempt:{type:'string',max:40}}});
      if(!registered || !registered.ok) throw Error('registration-failed');
      const claimed=ctx.api.register('onecomme.claim',claimConnect,{access:'write',windowOnly:true,description:'わんコメの接続設定を同時に作らないための予約',params:{}});
      if(!claimed || !claimed.ok) throw Error('registration-failed');
    },
    start(){stopped=false;generation++;pending=false;claim=null;},
    stop(){stopped=true;generation++;pending=false;claim=null;},
    destroy(){stopped=true;generation++;pending=false;claim=null;},
    health(){return {ok:true};}, actions:{getStatus:status}
  };
}
module.exports=createPlugin();
module.exports.createPlugin=createPlugin;
