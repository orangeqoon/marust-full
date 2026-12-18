'use strict';
// Real Electron/Dockview + real panel HTML/JS. All APIs are fake; network is blocked.
const {app,BrowserWindow,protocol}=require('electron');
const fs=require('fs'),path=require('path'),assert=require('assert');
const {inventory}=require('../../../cli/panel-inventory');
const root=path.resolve(__dirname,'../../..');
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const rows=inventory(root).filter(r=>r.kind==='panel'), directories=new Map(rows.map(r=>[r.plugin,r.dir]));
directories.set('ui-standard',path.join(root,'plugins/ui-standard'));
const catalog=rows.reduce((out,r)=>{let row=out.find(x=>x.id===r.plugin);if(!row){row={id:r.plugin,mode:'shadow',source:'set',panels:[],actions:{},subscribes:['session.*','theme'],manifest:{}};out.push(row)}row.panels.push({name:r.name,file:r.file,title:r.plugin+':'+r.name});return out},[]);
protocol.registerSchemesAsPrivileged([{scheme:'marust-parity',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
const report=path.join(root,'work/popout-behavior-smoke.json');
const diagnostic=`<script>var parityRestored=false;document.addEventListener('marust:panel-state-restored',function(){parityRestored=true});window.addEventListener('message',function(e){if(e.source!==parent||!e.data||e.data.type!=='marust-parity-probe'||!parityRestored||document.readyState==='loading')return;var field=Array.from(document.querySelectorAll('input,textarea')).find(function(n){return !n.readOnly&&!/password|hidden|file|button|submit|reset|checkbox|radio/.test(n.type||'')&&!/secret|password|token|cookie|key|client.?id/i.test(n.id+' '+n.name)});if(e.data.edit&&field){var types={date:'2026-11-08',time:'12:00',month:'2026-11',week:'2026-W45','datetime-local':'2026-11-08T12:00',color:'#123456'};field.value=field.type==='number'?String(Math.max(Number(field.min)||0,Math.min(Number(field.max)||100,42))):(types[field.type]||e.data.edit);field.dispatchEvent(new Event('input',{bubbles:true}));}parent.postMessage({type:'marust-parity-result',id:e.data.id,value:field?field.value:null,field:field?field.id:null},'*');});window.addEventListener('error',function(e){parent.postMessage({type:'marust-parity-error',error:e.message},'*')});</script>`;
const html=`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/dock.css"><div id="dock" style="width:900px;height:600px"></div>
<script src="/dock.js"></script><script src="/host.js"></script><script src="/router.js"></script><script src="/windows.js"></script><script>
var catalog=${JSON.stringify(catalog)},calls=[],errors=[],serial=0,pending={},lastPopup=null;
window.marustPostToPanel=function(frame,msg){frame.postMessage(msg,'*')};
function receive(e){if(!e.data)return;if(e.data.type==='marust-parity-result'&&pending[e.data.id]){pending[e.data.id](e.data);delete pending[e.data.id]}if(e.data.type==='marust-parity-error')errors.push(e.data.error)}
window.addEventListener('message',receive);
var dockApi=window['dockview-core'].createDockview(document.getElementById('dock'),{createComponent:function(){var el=document.createElement('div');el.innerHTML='<input value="initial">';return {element:el,init:function(){}}}});
dockApi.addPanel({id:'anchor',component:'dom'});
dockApi.addPanel({id:'home',component:'dom',position:{referencePanel:'anchor',direction:'right'}});
var router=createPanelUiRouter(window);router.attach(window);
var host=createPluginHost({window:window,document:document,dockview:dockApi,api:{permissionFor:function(){return 'read'},subscribe:function(){return function(){}},call:function(method,params){calls.push({method:method});if(method==='hub.getState')return Promise.resolve({ok:true,permissions:['read'],plugins:catalog});return Promise.resolve({ok:false,error:'test-not-configured'})}}});
var windows=createPanelWindowManager({pluginHost:host,applyTheme:function(w){router.attach(w);w.addEventListener('message',receive)}});
window.marustAttachPopout=function(w){windows.attach(w)};
dockApi.onDidAddPopoutGroup(function(e){lastPopup=e.window;windows.attach(e.window)});
dockApi.onDidRemovePopoutGroup(function(e){if(e.window){router.detach(e.window);windows.detach(e.window)}});
function frameFor(id){return dockApi.getPanel(id).view.content.element.querySelector('iframe')}
function probe(id,edit){var key=++serial;return new Promise(function(resolve,reject){var repeat;var timeout=setTimeout(function(){clearInterval(repeat);delete pending[key];reject(Error('probe timeout '+id))},5000);pending[key]=function(value){clearTimeout(timeout);clearInterval(repeat);resolve(value)};function send(){var frame=frameFor(id),owner=frame.ownerDocument.defaultView;if(frame.contentWindow)owner.marustPostToPanel(frame.contentWindow,{type:'marust-parity-probe',id:key,edit:edit})}send();repeat=setInterval(send,100)})}
window.hostReady=host.open('parity-no-such-plugin','none');
</script>`;
app.whenReady().then(async()=>{
const win=new BrowserWindow({show:false,webPreferences:{partition:'parity-'+Date.now(),contextIsolation:true,nodeIntegration:false,sandbox:true}});
const mainErrors=[]; win.webContents.on('console-message',(_event,level,message)=>{if(level>=2)mainErrors.push(message)});
const session=win.webContents.session;
session.setPermissionRequestHandler((_web,_permission,callback)=>callback(false));
session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('marust-parity:')&&!details.url.startsWith('data:')&&!details.url.startsWith('blob:')&&!details.url.startsWith('about:')}));
session.protocol.handle('marust-parity',r=>{
try{const p=decodeURIComponent(new URL(r.url).pathname);const fixed={'/dock.js':'node_modules/dockview-core/dist/dockview-core.js','/dock.css':'node_modules/dockview/dist/styles/dockview.css','/host.js':'ui/plugin-host.js','/router.js':'plugins/ui-standard/shell/core/panel-ui.js','/windows.js':'plugins/ui-standard/shell/core/panel-window.js','/ui/popout-bridge.js':'ui/popout-bridge.js','/ui/fallback.css':'ui/fallback.css','/ui/plugin-host.css':'ui/plugin-host.css','/vendor/dockview/dist/styles/dockview.css':'node_modules/dockview/dist/styles/dockview.css'};
let body,type='text/html';
if(p==='/')body=html;
else if(p==='/popup')body=read('ui/popout.html');
else{let file;if(fixed[p])file=path.join(root,fixed[p]);else{const match=/^\/plugins\/([^/]+)\/(.*)$/.exec(p);if(match&&directories.has(match[1])){const dir=directories.get(match[1]);file=path.resolve(dir,match[2]);if(!file.startsWith(dir+path.sep))throw Error('invalid path')}}if(!file||!fs.existsSync(file))return new Response('',{status:404});body=fs.readFileSync(file);const ext=path.extname(file);type=ext==='.js'?'text/javascript':ext==='.css'?'text/css':ext==='.svg'?'image/svg+xml':'text/html';if(ext==='.html')body=body.toString('utf8').replace(/<head[^>]*>/i,m=>m+diagnostic+(process.env.MARUST_POPOUT_TEST_ERROR==='1'?'<script>throw new Error("injected-panel-init-error")</script>':''));}
return new Response(body,{headers:{'Content-Type':type+'; charset=utf-8'}});
}catch(e){return new Response('',{status:404})}});
win.webContents.setWindowOpenHandler(()=>({action:'allow',overrideBrowserWindowOptions:{show:false}}));
const js=s=>win.webContents.executeJavaScript(s,true),pause=ms=>new Promise(r=>setTimeout(r,ms));
const results=[];
try{
await win.loadURL('marust-parity://app/');await js('window.hostReady');
await js("dockApi.getPanel('home').view.content.element.querySelector('input').value='standard draft'");
assert.strictEqual(await js("dockApi.addPopoutGroup(dockApi.getPanel('home'),{popoutUrl:'marust-parity://app/popup'})"),true);
assert.strictEqual(await js("dockApi.getPanel('home').view.content.element.querySelector('input').value"),'standard draft');
await js("dockApi.getPanel('home').group.api.moveTo({position:'right'});true");
assert.strictEqual(await js("dockApi.getPanel('home').view.content.element.querySelector('input').value"),'standard draft');
for(const row of rows){const id='plugin:'+row.plugin+':'+row.name;await js('host.open('+JSON.stringify(id)+').then(function(){return true})');await pause(100);const edit='popup-draft-'+results.length;
const before=await js('probe('+JSON.stringify(id)+','+JSON.stringify(edit)+')');assert.deepStrictEqual(await js('errors.slice()'),[],'panel initialization exception must fail the smoke');await pause(30);
const opened=await js('dockApi.addPopoutGroup(dockApi.getPanel('+JSON.stringify(id)+'),{popoutUrl:"marust-parity://app/popup"})');assert.strictEqual(opened,true,id+' opens');await pause(100);
const popup=await js('probe('+JSON.stringify(id)+')');assert.strictEqual(popup.value,before.value,id+' popup input survives');
await js('dockApi.getPanel('+JSON.stringify(id)+').group.api.moveTo({position:"right"});true');await pause(100);
const returned=await js('probe('+JSON.stringify(id)+')');assert.strictEqual(returned.value,before.value,id+' returned input survives '+JSON.stringify({before,popup,returned}));
assert.strictEqual(await js('dockApi.addPopoutGroup(dockApi.getPanel('+JSON.stringify(id)+'),{popoutUrl:"marust-parity://app/popup"})'),true);await pause(100);
await js('lastPopup.close();true');await pause(150);
const closed=await js('probe('+JSON.stringify(id)+')');assert.strictEqual(closed.value,before.value,id+' native close returns input to main');
results.push({plugin:row.plugin,file:row.file,field:before.field,ok:true});await js('dockApi.removePanel(dockApi.getPanel('+JSON.stringify(id)+'))');}
const details=await js('({calls:calls.length,errors:errors,serviceActions:calls.filter(c=>/^(plugin[.]timer[.](start|stop|reset)|sessions[.](start|end)|broadcast[.])/.test(c.method))})');assert.deepStrictEqual(details.serviceActions,[],'moving display must not start or stop services');assert.strictEqual(results.length,rows.length);assert.deepStrictEqual(details.errors,[],'panel initialization errors');assert.deepStrictEqual(mainErrors.filter(e=>!e.includes('Electron Security Warning')),[],'main initialization errors');
fs.writeFileSync(report,JSON.stringify({ok:true,panels:results,details},null,2));app.exit(0);
}catch(e){fs.writeFileSync(report,JSON.stringify({ok:false,error:e.stack,mainErrors:mainErrors,panels:results,details:await js('({errors:errors,calls:calls.slice(-8)})').catch(()=>null)},null,2));app.exit(1)}
});
setTimeout(()=>{fs.writeFileSync(report,JSON.stringify({ok:false,error:'timeout'}));app.exit(1)},90000).unref();
