'use strict';
(function(root){
function createLayoutRecovery(storage){
  var rejected=new Set(),intents=new Set();
  function key(level,suffix){return 'marust.layout.current.v1.'+level+(suffix||'');}
  function valid(data){return !!(data&&data.version===2&&data.dockview&&data.dockview.grid&&data.dockview.panels&&typeof data.dockview.panels==='object');}
  function read(level,suffix){try{var text=storage.getItem(key(level,suffix));if(!text||text.length>262144)return null;var data=JSON.parse(text);return valid(data)?data:null;}catch(_){return null;}}
  function hash(data){try{return JSON.stringify(data);}catch(_){return '';}}
  function stamp(data){return Number(data&&data.layoutSavedAt)||0;}
  function put(level,suffix,data){try{var text=JSON.stringify(data,function(k,v){return /^(key|token|password|secret|cookie)s?$/i.test(k)?undefined:v;});if(text.length>262144)return false;storage.setItem(key(level,suffix),text);return true;}catch(_){return false;}}
  function detached(data){var ids=[];function visit(value){if(!value||typeof value!=='object')return;if(Array.isArray(value.views))value.views.forEach(function(id){if(typeof id==='string')ids.push(id);});Object.keys(value).forEach(function(name){if(name!=='views'&&value[name]&&typeof value[name]==='object')visit(value[name]);});}(data&&data.dockview&&data.dockview.popoutGroups||[]).forEach(visit);return ids;}
  function shrinking(before,after){var previous=detached(before),next=detached(after);return previous.some(function(id){return next.indexOf(id)===-1;})||((before.dockview.popoutGroups||[]).length>(after.dockview.popoutGroups||[]).length);}
  function remember(level,data,explicit){if(level==='basic'||!valid(data))return false;var previous=read(level)||read(level,'.confirmed');if(!stamp(data))data.layoutSavedAt=Math.max(Date.now(),stamp(previous)+1);if(previous&&shrinking(previous,data)){var lost=detached(previous).filter(function(id){return detached(data).indexOf(id)===-1;});if(!explicit&&(!lost.length||!lost.every(function(id){return intents.has(id); })))return false;lost.forEach(function(id){intents.delete(id);});}if(previous&&hash(previous)!==hash(data))put(level,'.backup',previous);return put(level,'',data);}
  function confirm(level,data){if(level==='basic'||!valid(data))return false;var confirmed=read(level,'.confirmed');if(confirmed&&stamp(data)<stamp(confirmed))return false;if(confirmed&&hash(confirmed)!==hash(data))put(level,'.backup',confirmed);put(level,'.confirmed',data);var current=read(level);if(!current||stamp(data)>=stamp(current))put(level,'',data);return true;}
  function choose(level,server,skipJournal){if(level==='basic')return null;var rows=[];if(server&&server.ok&&valid(server.data))rows.push({ok:true,data:server.data,source:'level'});if(!skipJournal)['','.confirmed','.backup'].forEach(function(suffix){var data=read(level,suffix);if(data)rows.push({ok:true,data:data,source:'journal'});});rows=rows.filter(function(row){return !rejected.has(hash(row.data));});rows.sort(function(a,b){return stamp(b.data)-stamp(a.data)||(a.source==='level'?-1:1);});return rows[0]||null;}
  return {intent:function(ids){(ids||[]).forEach(function(id){intents.add(id);});},clearIntent:function(){intents.clear();},remember:remember,confirm:confirm,read:function(level){return read(level);},choose:choose,reject:function(data){rejected.add(hash(data));},forget:function(level){['','.confirmed','.backup'].forEach(function(suffix){try{storage.removeItem(key(level,suffix));}catch(_){}});},detached:detached};
}
root.createLayoutRecovery=createLayoutRecovery;
if(typeof module!=='undefined'&&module.exports)module.exports={createLayoutRecovery:createLayoutRecovery};
}(typeof window!=='undefined'?window:globalThis));
