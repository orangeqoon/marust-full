'use strict';
const assert=require('assert');
const {createLayoutRecovery}=require('../shell/core/layout-recovery');
const map=new Map(),storage={getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
function layout(time,views=['clock']){return {version:2,layoutSavedAt:time,dockview:{grid:{root:{type:'branch',data:[]}},panels:{home:{},clock:{}},popoutGroups:views.length?[{data:{id:'g',views},position:{left:100,top:100,width:500,height:400}}]:[]}}}
const live=createLayoutRecovery(storage);live.remember('advanced',layout(10));live.confirm('advanced',layout(10));
assert.strictEqual(live.remember('advanced',layout(20,[])),false,'unacknowledged popup teardown must not replace good journal');
const fresh=createLayoutRecovery(storage);assert.strictEqual(fresh.choose('advanced',{ok:true,data:layout(10)}).data.dockview.popoutGroups.length,1);
live.confirm('advanced',layout(20,[]));assert.strictEqual(fresh.choose('advanced',{ok:true,data:layout(20,[])}).data.dockview.popoutGroups.length,0,'intentional acknowledged close persists');
live.remember('advanced',layout(30));assert.strictEqual(fresh.choose('advanced',{ok:true,data:layout(20,[])}).data.layoutSavedAt,30,'new legitimate pending placement survives quit before debounce');
const chosen=fresh.choose('advanced',{ok:true,data:layout(20,[])});fresh.reject(chosen.data);assert.strictEqual(fresh.choose('advanced',{ok:true,data:layout(20,[])}).data.layoutSavedAt,20,'bad newest snapshot falls back');
map.set('marust.layout.current.v1.advanced','invalid');assert.strictEqual(createLayoutRecovery(storage).choose('advanced',{ok:false}).data.layoutSavedAt,20,'confirmed fallback survives corrupt journal');
assert.strictEqual(fresh.choose('basic',{ok:true,data:layout(99)}),null);
console.log('cold layout: shutdown shrink / intentional close / new placement / corrupt / level PASS');
