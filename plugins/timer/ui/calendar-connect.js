'use strict';
(function(root){
function createCalendarConnection(options){
 var opts=options||{},timer=opts.setTimeout||setTimeout,clear=opts.clearTimeout||clearTimeout,operation=null,disposed=false,serial=0;
 function code(value){return typeof value==='string'&&/^[a-z0-9-]{1,40}$/.test(value)?value:'failed';}
 function emit(state){if(!disposed&&opts.onState){try{opts.onState(state);}catch(_){}}}
 function finish(op,result){if(operation!==op)return;clear(op.poll);clear(op.deadline);operation=null;emit({state:result.ok?'succeeded':'failed',error:result.error,jobId:op.jobId});op.resolve(result);}
 function schedule(op){if(operation!==op)return;clear(op.poll);op.poll=timer(function(){check(op);},15000);}
 function accept(op,result){if(operation!==op||disposed)return;if(!result||result.ok!==true){finish(op,{ok:false,error:code(result&&result.error)});return;}if(result.site!=='google'||typeof result.jobId!=='string'||result.jobId.length>80){finish(op,{ok:false,error:'bad-response'});return;}op.jobId=result.jobId;if(result.state==='succeeded'){finish(op,{ok:true,site:'google'});return;}if(result.state==='failed'){finish(op,{ok:false,error:code(result.error)});return;}if(result.state!=='pending'){finish(op,{ok:false,error:'bad-response'});return;}emit({state:'pending',jobId:op.jobId});schedule(op);}
 function check(op){if(operation!==op||disposed)return;if(op.checking){op.dirty=true;return;}op.checking=true;Promise.resolve().then(function(){return opts.call('auth.reauthStatus',{jobId:op.jobId});}).then(function(result){accept(op,result);},function(){finish(op,{ok:false,error:'network'});}).finally(function(){op.checking=false;if(operation===op&&op.dirty){op.dirty=false;check(op);}});}
 function create(){var resolve;var op={id:++serial,jobId:'',poll:null,deadline:null,checking:false,dirty:false,promise:new Promise(function(r){resolve=r;})};op.resolve=resolve;operation=op;op.deadline=timer(function(){finish(op,{ok:false,error:'timeout'});},195000);return op;}
 function start(){if(disposed)return Promise.resolve({ok:false,error:'closed'});if(operation)return operation.promise;var op=create();emit({state:'pending'});Promise.resolve().then(function(){return opts.call('auth.reauthStart',{site:'google'});}).then(function(result){accept(op,result);if(operation===op&&op.jobId)check(op);},function(){finish(op,{ok:false,error:'network'});});return op.promise;}
 function resume(){if(disposed)return Promise.resolve({ok:false,error:'closed'});if(operation)return operation.promise;var generation=serial;return Promise.resolve().then(function(){return opts.call('auth.reauthStatus',{site:'google'});}).then(function(result){if(disposed||operation||generation!==serial)return {ok:false,error:'superseded'};if(!result||!result.ok||result.state!=='pending')return {ok:true,idle:true};var op=create();accept(op,result);return op.promise;},function(){return {ok:false,error:'network'};});}
 function notify(message){if(!operation||!message||message.name!=='auth.reauthCompleted')return;var payload=message.payload||{};if(payload.site==='google'&&payload.jobId===operation.jobId)check(operation);}
 var unsubscribe=opts.subscribe?opts.subscribe(notify):null;
 function dispose(){if(disposed)return;var op=operation;if(op){clear(op.poll);clear(op.deadline);operation=null;op.resolve({ok:false,error:'closed'});}disposed=true;serial++;if(typeof unsubscribe==='function')unsubscribe();}
 return {start:start,resume:resume,notify:notify,dispose:dispose};
}
root.createCalendarConnection=createCalendarConnection;
if(typeof module!=='undefined'&&module.exports)module.exports={createCalendarConnection:createCalendarConnection};
}(typeof window!=='undefined'?window:globalThis));
