'use strict';
(function(root){
function createLayoutWindowState(options){
  var opts=options||{},records=new Map(),serial=0,restoring=false;
  function changed(){if(!restoring&&!(opts.isRestoring&&opts.isRestoring())&&opts.changed)opts.changed();}
  function attach(target,id){if(!target||!id||records.has(id))return;var row={id:id,target:target,order:++serial,pin:false,ghost:false};row.focus=function(){if(restoring||(opts.isRestoring&&opts.isRestoring()))return;row.order=++serial;changed();};target.addEventListener('focus',row.focus);records.set(id,row);}
  function detach(id){var row=records.get(id);if(!row)return;try{row.target.removeEventListener('focus',row.focus);}catch(_){}records.delete(id);changed();}
  function controls(target,state){if(!state||!state.ok)return;records.forEach(function(row){if(row.target===target){var differs=row.pin!==!!state.pin||row.ghost!==!!state.ghost;row.pin=!!state.pin;row.ghost=!!state.ghost;if(differs)changed();}});}
  function snapshot(){return Array.from(records.values()).filter(function(row){return !row.target.closed;}).map(function(row){return {id:row.id,order:row.order,pin:row.pin,ghost:row.ghost};}).sort(function(a,b){return a.order-b.order;});}
  function restore(rows){if(!Array.isArray(rows)||rows.length>128)return Promise.resolve();restoring=true;var saved=new Map();rows.forEach(function(row){if(row&&typeof row.id==='string'&&Number.isFinite(row.order)&&row.order>=0)saved.set(row.id,row);});
    var jobs=[];records.forEach(function(row,id){var wanted=saved.get(id);if(!wanted||row.target.closed)return;row.order=wanted.order;serial=Math.max(serial,row.order);var bridge=row.target.marustPopout;if(!bridge||id==='@main')return;
      jobs.push(Promise.resolve(opts.ready?opts.ready(row.target):null).then(function(){if(row.target.closed)return;return bridge.toggle('state');}).then(function(state){if(!state||!state.ok)return;return ['pin','ghost'].reduce(function(p,action){return p.then(function(){if(row.target.closed)return;if(state[action]!==!!wanted[action])return bridge.toggle(action);});},Promise.resolve());}).then(function(){if(row.target.closed)return;return bridge.toggle('state');}).then(function(state){controls(row.target,state);}).catch(function(){}));
    });
    return Promise.all(jobs).then(function(){var list=Array.from(records.values()).filter(function(row){return !row.target.closed;}).sort(function(a,b){return a.order-b.order;});var foreground=list.some(function(row){try{return row.target.document.hasFocus();}catch(_){return false;}});if(foreground)list.forEach(function(row){try{row.target.focus();}catch(_){}});}).finally(function(){restoring=false;});
  }
  function dispose(){restoring=true;Array.from(records.keys()).forEach(detach);}
  return {attach:attach,detach:detach,controls:controls,snapshot:snapshot,restore:restore,dispose:dispose};
}
root.createLayoutWindowState=createLayoutWindowState;
if(typeof module!=='undefined'&&module.exports)module.exports={createLayoutWindowState:createLayoutWindowState};
}(typeof window!=='undefined'?window:globalThis));
