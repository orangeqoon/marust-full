'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
const source=fs.readFileSync(path.join(__dirname,'../support/panel-state.js'),'utf8');
const docEvents={},winEvents={},posted=[],notices=[];
const text={tagName:'INPUT',id:'title',name:'title',type:'text',value:'initial',checked:false};
const secret={tagName:'INPUT',id:'access-token',name:'',type:'text',value:'SENSITIVE'};
const password={tagName:'INPUT',id:'password',type:'password',value:'SENSITIVE'};
const file={tagName:'INPUT',id:'file',type:'file',files:[{}]};
const select={tagName:'SELECT',id:'sites',name:'sites',type:'select-multiple',multiple:true,value:'a',options:[{value:"a",selected:true},{value:"b",selected:false}]};
const siteBox={tagName:'INPUT',id:'site-two',name:'site',type:'checkbox',value:'two',checked:true,hasAttribute:name=>name==='data-chat-site'};
const elements=[text,secret,password,file,select,siteBox];
const document={readyState:'complete',scrollingElement:{scrollTop:12,scrollLeft:3},body:{appendChild:n=>notices.push(n)},
querySelectorAll:()=>elements,getElementById:()=>null,createElement:()=>({setAttribute(){}}),
addEventListener:(n,f)=>{(docEvents[n]||(docEvents[n]=[])).push(f)},dispatchEvent:e=>(docEvents[e.type]||[]).forEach(f=>f(e))};
const parent={postMessage:m=>posted.push(m)},window={addEventListener:(n,f)=>{(winEvents[n]||(winEvents[n]=[])).push(f)}};
let restores=0;window.marustPanelStateAdapter={capture:()=>({filePath:'uploaded-image'}),restore:()=>restores++};
const timers=new Map();let timerId=0,fakeNow=0;
function advance(ms){fakeNow+=ms;for(const [id,item] of [...timers])if(item.at<=fakeNow){timers.delete(id);item.fn()}}
function flushReplies(){advance(0)}
const ctx={document,window,parent,CustomEvent:class{constructor(type){this.type=type}},WeakSet,Array,Number,JSON,String,setTimeout:(fn,ms)=>{timers.set(++timerId,{fn,ms,at:fakeNow+ms});return timerId},clearTimeout:id=>timers.delete(id)};
vm.runInNewContext(source,ctx);
function message(data,sender=parent){winEvents.message.forEach(f=>f({source:sender,data}))}
function edit(element){document.dispatchEvent({type:'input',target:element})}
assert.strictEqual(posted.length,1,'startup only sends ready');
edit(text);assert.strictEqual(posted.length,1,'pre-handshake boot cannot overwrite saved state');
message({type:'marust:panel-state-restore',state:null});
text.value='draft';edit(text);edit(secret);edit(password);edit(select);edit(siteBox);
const saved=window.marustCapturePanelState();
assert.strictEqual(saved.fields.length,2);assert.ok(!JSON.stringify(saved).includes('SENSITIVE'));
assert.strictEqual(saved.needsFileReselect,true);
assert.ok(!saved.fields.some(r=>r.id==='site-two'),'site selection belongs to site-ID adapter, never positional replay');
text.value='reset';select.options[0].selected=false;select.options[1].selected=true;
message({type:'marust:panel-state-restore',state:saved},{});assert.strictEqual(text.value,'reset');
const count=posted.length;
message({type:'marust:panel-state-restore',state:saved});
assert.strictEqual(text.value,'draft');assert.strictEqual(select.options[0].selected,true);assert.strictEqual(select.options[1].selected,false);
assert.strictEqual(posted.length,count,'restore does not publish input/change or send anything');assert.strictEqual(restores,1);
text.value='boot overwrite';message({type:'marust:result'});flushReplies();assert.strictEqual(text.value,'draft','late boot reply cannot erase draft');assert.strictEqual(restores,1,'custom restore runs once');
text.value='new draft';edit(text);message({type:'marust:result'});flushReplies();assert.strictEqual(text.value,'new draft');
message({type:'marust:panel-state-restore',state:saved});
text.value='';document.dispatchEvent({type:'marust:panel-state-dirty'});
message({type:'marust:result'});flushReplies();assert.strictEqual(text.value,'','intentional programmatic clear must not resurrect draft');
message({type:'marust:panel-state-restore',state:saved});
advance(5000);text.value='response after five seconds';message({type:'marust:result'});flushReplies();assert.strictEqual(text.value,'draft','slow initial response cannot erase draft');
assert.strictEqual(window.marustPanelFieldDirty(text),true);
select.options.reverse();message({type:'marust:panel-state-restore',state:saved});assert.strictEqual(select.options.find(o=>o.value==='a').selected,true,'multiple select follows option values after reorder');
saved.custom=null;message({type:'marust:panel-state-restore',state:saved});assert.strictEqual(notices.length,1,'file reselect notice');
console.log('panel state: handshake, touched fields, secrets, parent validation, no replay, late boot, select/files PASS');
