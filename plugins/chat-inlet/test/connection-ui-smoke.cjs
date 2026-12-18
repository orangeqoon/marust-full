'use strict';
// Real sandboxed iframe + plugin-host + native-window API. No live services.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../../..');
const {createApi}=require('../../../host/layer1/api');
const {createPlugin}=require('../lib/connection');
const manifest=require('../manifest.json');
const winContext={clientId:'local-window',kind:'window',permissions:['read','write']};
let connected=false,begun=0,completed=0,server,window,stage='startup',available=process.env.MARUST_TEST_LATE_ONECOMME!=='1';
const api=createApi({audit:{write(){}},clients:{beginPairing(params){assert.deepEqual(params.permissions,['read','chat-write']);begun++;return {ok:true,code:'123456'};}}});
const connection=createPlugin(async(method,body)=>{
  if(!available)throw Error('test-unavailable');
  if(method==='POST'){assert.equal(body.code,'123456');completed++;connected=true;return {success:true};}
  return {connection:{state:connected?'connected':'unpaired',paired:connected,receivedCount:0}};
});
connection.load({api:{register:(method,handler,options)=>api.registerPluginMethod('chat-inlet',method,options,handler,{audience:'public'})}});connection.start();
const html='<!doctype html><div id="dock" style="height:600px"></div><script src="/host.js"></script><script>'+
 'var catalog='+JSON.stringify({id:'chat-inlet',status:'running',mode:'live',source:'set',manifest,panels:manifest.panels,actions:manifest.actions})+';'+
 'var panels=new Map(),options={};var dock={updateOptions:o=>Object.assign(options,o),getPanel:id=>panels.get(id),addPanel:o=>{var view=options.createComponent({id:o.component,params:o.params});document.getElementById("dock").appendChild(view.element);view.init(o);var panel={id:o.id,api:{setRenderer(){}},group:{panels:[]}};panels.set(o.id,panel);return panel;}};'+
 'var api={call:(method,params)=>window.testApi(method,params)};var host=createPluginHost({window,document,dockview:dock,api});host.ready.then(()=>host.mountSlot("home.top",document.getElementById("dock")));</script>';
async function finish(error){try{if(window&&!window.isDestroyed())window.destroy();if(server)server.close();connection.stop();}finally{if(error)console.error(error.stack);else console.log('connection hidden UI smoke passed: automatic home slot, '+(process.env.MARUST_TEST_LATE_ONECOMME==='1'?'OneComme starts later':'OneComme already running')+', no click/code display');app.exit(error?1:0);}}
async function until(probe){for(let i=0;i<150;i++){if(await probe())return;await new Promise(r=>setTimeout(r,40));}throw Error('UI timeout');}
app.disableHardwareAcceleration();app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
 try{
  server=http.createServer((req,res)=>{
   const url=new URL(req.url,'http://localhost');let file;
   if(url.pathname==='/'){res.setHeader('Content-Type','text/html');res.end(html);return;}
   if(url.pathname==='/host.js')file=path.join(root,'ui/plugin-host.js');
   else if(/^\/plugins\/chat-inlet\/ui\/(auto\.html|panel\.html|panel\.js|panel\.css|panel-state\.js)$/.test(url.pathname))file=path.join(root,url.pathname.slice(1));
   if(!file){res.writeHead(404);res.end();return;}
   res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html');res.end(fs.readFileSync(file));
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
  window=new BrowserWindow({show:false,width:900,height:700,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});
  window.webContents.on('console-message',(_event,level,message)=>{if(level>=2 && !message.includes('Electron Security Warning'))console.error('renderer: '+message);});
  window.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith(origin+'/') && details.url!=='about:blank'}));
  stage='initializing renderer';await window.loadURL('about:blank');
  // Bind only a fixed fake API through the DevTools runtime; no application secrets.
  const row={id:'chat-inlet',status:'running',mode:'live',source:'set',manifest,panels:manifest.panels,actions:manifest.actions};
  window.webContents.debugger.attach('1.3');
  await window.webContents.debugger.sendCommand('Runtime.enable');
  await window.webContents.debugger.sendCommand('Page.enable');
  await window.webContents.debugger.sendCommand('Runtime.addBinding',{name:'testBinding'});
  window.webContents.debugger.on('message',async(_event,method,params)=>{
   if(method!=='Runtime.bindingCalled')return;const call=JSON.parse(params.payload);
   let result=call.method==='hub.getState'?{ok:true,clientId:'local-window',permissions:['read','write'],plugins:[row]}:
    call.method==='plugin.chat-inlet.getStatus'?await connection.actions.getStatus():await api.call(call.method,call.params||{},winContext);
   await window.webContents.debugger.sendCommand('Runtime.evaluate',{expression:'window.__reply('+call.id+','+JSON.stringify(result)+')'});
  });
  await window.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument',{source:'if(location.pathname.includes("/plugins/chat-inlet/")){window.__polls=[];window.setInterval=(fn,ms)=>{window.__polls.push({fn,ms});return window.__polls.length;};}var callbacks={},next=0;window.testApi=(method,params)=>new Promise(resolve=>{var id=++next;callbacks[id]=resolve;window.testBinding(JSON.stringify({id,method,params}));});window.__reply=(id,result)=>{if(callbacks[id]){callbacks[id](result);delete callbacks[id];}};'});
  stage='loading fixture';await window.loadURL(origin+'/');stage='waiting iframe';
  await until(()=>Promise.resolve(window.webContents.mainFrame.frames.some(f=>f.url.includes('/ui/auto.html'))));
  const frame=window.webContents.mainFrame.frames.find(f=>f.url.includes('/ui/auto.html'));
  stage='waiting button';
  await until(()=>frame.executeJavaScript('document.getElementById("connect") && !document.getElementById("connect").disabled'));
  if(!available){await until(()=>frame.executeJavaScript('document.getElementById("status").textContent.includes("起動を待っています")'));assert.equal(begun,0);available=true;await frame.executeJavaScript('window.__polls.find(x=>x.ms===15000).fn()');}
  stage='waiting automatic connection';
  await until(()=>frame.executeJavaScript('document.getElementById("status").textContent === "接続済み"'));
  assert.equal(begun,1);assert.equal(completed,1);assert.equal(await frame.executeJavaScript('document.body.textContent.includes("123456")'),false);assert.equal(window.isVisible(),false);
  await finish();
 }catch(error){await finish(error);}
});
setTimeout(()=>finish(Error('smoke timeout: '+stage+'; begins='+begun+'; completions='+completed)),20000).unref();
