'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
const source=fs.readFileSync(path.join(__dirname,'../ui/clock.js'),'utf8');
function element(){return {value:'',textContent:'',style:{},setAttribute(){},classList:{add(){},remove(){}}}}
const title=element(),category=element();title.value='restored title';category.value='restored category';
const calls=[];const ctx={localLabelsDirty:false,window:{marustPanelFieldDirty:el=>el===title||el===category},titleInput:title,categoryInput:category,focused:()=>false,paintPresets(){},fillDuration(){},errorText:()=>'',clockText:()=>'',running:false,currentDurationSec:10,progressBar:null,fanoutHintEl:null,labels:()=>({title:title.value,category:category.value}),call:(...a)=>calls.push(a),Math,Number,Array};
for(const name of ['errorEl','display','statusEl','legacy','countdownButton','countupButton','hoursInput','minutesInput','secondsInput','durationButton','pauseDuration'])ctx[name]=element();
vm.createContext(ctx);
for(const [start,end]of [['function apply(result)','function clockText'],['function applyTitlePluginState(st)','function pushDraftToTitlePlugin']])vm.runInContext(source.slice(source.indexOf(start),source.indexOf(end)),ctx);
ctx.apply({ok:true,title:'old server title',category:'old server category',running:false,mode:'countdown'});
ctx.applyTitlePluginState({title:'old shared title',category:'old shared category'});
assert.strictEqual(title.value,'restored title');assert.strictEqual(category.value,'restored category');assert.strictEqual(calls.length,0,'late shared response must not write over restored timer labels');
console.log('timer delayed popup labels: timer/shared replies preserve drafts without API writes PASS');
