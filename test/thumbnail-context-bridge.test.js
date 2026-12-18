'use strict';
const assert=require('assert'),{EventEmitter}=require('events'),fs=require('fs'),os=require('os'),path=require('path');
const {createContextMenuBridge}=require('../plugins/thumbnail/lib/context-menu');
const {createThumbnail:createThumbnailBackend}=require('../plugins/thumbnail');
const {normalizeSettings,saveSettings,loadSettings}=require('../plugins/thumbnail/lib/settings');
function mockSpawn(actions){return (_exe,args,options)=>{assert.strictEqual(options.windowsHide,true);const action=args[args.indexOf('-Action')+1];actions.push(action);const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>{};process.nextTick(()=>{child.stdout.emit('data',JSON.stringify({ok:action!=='check',targets:[{exists:false}],command:'private-command',error:action==='check'?'not registered':''}));child.emit('close',action==='check'?1:0)});return child;};}
async function settle(){for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));}
(async()=>{
 const actions=[],bridge=createContextMenuBridge({spawn:mockSpawn(actions)});
 assert.strictEqual((await bridge.check()).state,'missing');assert.strictEqual((await bridge.repair()).state,'installed');assert.ok(!JSON.stringify(bridge.status()).includes('private-command'));assert.deepStrictEqual(actions,['check','repair']);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'marust-context-prefs-'));
 try{
  const migrated=normalizeSettings({version:2,sites:['niconico'],targets:{niconico:{video:'explicit',videoId:'lv123'}}});assert.strictEqual(migrated.contextMenuEnabled,false);assert.strictEqual(migrated.targets.niconico.videoId,'lv123');
  saveSettings(dir,{...migrated,contextMenuEnabled:true});assert.strictEqual(loadSettings(dir).contextMenuEnabled,true);
  const calls=[],plugin=createThumbnailBackend({contextMenuSpawn:mockSpawn(calls)});plugin.load({dataDir:dir,mode:'shadow',storage:{get(){return null},set(){}},secrets:{get:async()=>null}});plugin.start();await settle();assert.deepStrictEqual(calls,['check','repair'],'enabled startup checks and repairs once');await plugin.status();await plugin.status();assert.strictEqual(calls.length,2,'status polling does not spawn registry checks');
  assert.strictEqual((await plugin.contextMenuSetEnabled({enabled:false})).enabled,false);assert.strictEqual(calls.at(-1),'uninstall');plugin.destroy();
  const nextCalls=[],next=createThumbnailBackend({contextMenuSpawn:mockSpawn(nextCalls)});next.load({dataDir:dir,mode:'shadow'});next.start();await settle();assert.deepStrictEqual(nextCalls,[],'disabled preference survives reload and does not reinstall');next.destroy();
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 console.log('thumbnail context bridge: sanitized status, migration, restart repair, disable persistence PASS');
})().catch(e=>{console.error(e);process.exitCode=1});
