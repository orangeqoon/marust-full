'use strict';
function createPopoutControlState(storage) {
  var records = new WeakMap();
  function saved(id) {
    try { var value=JSON.parse(storage.getItem('marust.popout.controls.v1.'+id)||'null'); return value && typeof value.pin==='boolean' && typeof value.ghost==='boolean' ? value : null; } catch (_) { return null; }
  }
  function remember(target,state) {
    var record=records.get(target);
    if (!record || !state || !state.ok) return;
    try { storage.setItem('marust.popout.controls.v1.'+record.id,JSON.stringify({pin:state.pin===true,ghost:state.ghost===true})); } catch (_) {}
  }
  function attach(target,id) {
    if (!target || !id || records.has(target)) return;
    var record={id:id,ready:Promise.resolve()}; records.set(target,record);
    var wanted=saved(id),bridge=target.marustPopout;
    if (!wanted || !bridge) return;
    record.ready=Promise.resolve(bridge.toggle('state')).then(function(state){
      if (!state || !state.ok || target.closed) return;
      return ['pin','ghost'].reduce(function(chain,action){return chain.then(function(){if(state[action]!==wanted[action])return bridge.toggle(action);});},Promise.resolve());
    }).catch(function(){});
  }
  return {attach:attach,remember:remember,ready:function(target){var r=records.get(target);return r?r.ready:Promise.resolve();}};
}
if(typeof window!=='undefined')window.createPopoutControlState=createPopoutControlState;
if(typeof module!=='undefined'&&module.exports)module.exports={createPopoutControlState:createPopoutControlState};
