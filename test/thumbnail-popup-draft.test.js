'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
const source=fs.readFileSync(path.join(__dirname,'../plugins/thumbnail/ui/panel.js'),'utf8');
const ids={};for(const id of ['immediate','clipboard-enabled','video-youtube','video-id-youtube','video-niconico','video-id-niconico'])ids[id]={id,value:'',checked:false};
ids['video-youtube'].value='explicit';ids['video-id-youtube'].value='unsaved-video';
const dirty=new Set(['video-youtube','video-id-youtube']);const calls=[];
const ctx={window:{marustPanelFieldDirty:el=>dirty.has(el.id)},document:{querySelectorAll:()=>[]},get:id=>ids[id],SITES:['youtube','niconico'],text:s=>String(s||''),targetFromSaved:(s,site)=>s.targets[site]||{},setTargetVisibility(){},settingsLoaded:false,savedSettingsKey:'',settingsSaveSequence:0,settingsTouched:false,saveQueue:Promise.resolve(),Promise,JSON,
preferencesPayload:()=>({sites:['youtube'],targets:{youtube:{video:ids['video-youtube'].value,videoId:ids['video-id-youtube'].value}}}),updateButtons(){},show(){},errorText:()=>'',call:(method,params)=>{calls.push({method,params});return Promise.resolve({ok:true})}};
vm.createContext(ctx);const a=source.indexOf('  function applySettings('),b=source.indexOf('  function markSettingsChanged',a);vm.runInContext(source.slice(a,b),ctx);
(async()=>{ctx.applySettings({sites:['youtube'],targets:{youtube:{video:'explicit',videoId:'saved-video'},niconico:{}}});assert.strictEqual(ids['video-id-youtube'].value,'unsaved-video','late saved settings cannot replace restored draft');assert.strictEqual(ctx.savedSettingsKey,'','restored fields are not falsely acknowledged as saved');await ctx.requireSavedSettings();assert.strictEqual(calls[0].method,'thumbnail.preferences');assert.strictEqual(calls[0].params.targets.youtube.videoId,'unsaved-video');console.log('thumbnail delayed settings: preserve and save intended target before send PASS')})().catch(e=>{console.error(e);process.exitCode=1});
