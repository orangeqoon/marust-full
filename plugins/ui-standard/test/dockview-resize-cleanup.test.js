'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
for(const bundle of ['dockview','dockview-core']){
const source=fs.readFileSync(path.join(__dirname,'../../../node_modules',bundle,'dist',bundle+'.js'),'utf8');
const start=source.indexOf('function onDidWindowResizeEnd(element, cb) {'),end=source.indexOf('\n\tfunction ',start+10);
let callback,scheduled,cleared=false,calls=0;
const ctx={CompositeDisposable:class{constructor(...items){this.items=items}dispose(){this.items.forEach(i=>i.dispose())}},addDisposableListener(_target,_event,fn){callback=fn;return {dispose(){callback=null}}},Disposable:{from:fn=>({dispose:fn})},setTimeout:fn=>{scheduled=fn;return 1},clearTimeout(){cleared=true},DEBOUCE_DELAY:100};
vm.createContext(ctx);vm.runInContext(source.slice(start,end),ctx);
const disposable=ctx.onDidWindowResizeEnd({},()=>calls++);callback();disposable.dispose();scheduled();assert.strictEqual(calls,0,'late resize must not touch disposed popout');assert.ok(cleared);assert.strictEqual(callback,null);
}
console.log('Dockview popup resize debounce cancelled at disposal PASS');
