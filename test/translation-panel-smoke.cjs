'use strict';

// Hidden Chromium smoke: real plugin-host + real translator panel, fake API only.
const {app, BrowserWindow, session} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pluginRoot = path.join(root, 'plugins-author', 'chat-kick-translator');
const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'manifest.json'), 'utf8'));
const pluginHostSource = fs.readFileSync(path.join(root, 'ui', 'plugin-host.js'), 'utf8');

let server = null;
let smokeWindow = null;
let finished = false;
let stage = 'startup';
const deadline = setTimeout(() => finish(new Error('translation-panel-smoke-timeout')), 30000);

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function until(check, message) {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error(message || 'condition not reached');
}
function send(res, status, body, contentType) {
  res.writeHead(status, {'Content-Type': contentType || 'text/plain; charset=utf-8'});
  res.end(body);
}

function htmlFixture() {
  const manifestJson = JSON.stringify(manifest).replace(/<\//g, '<\\/');
  return '<!doctype html><meta charset="utf-8"><title>translation panel smoke</title>' +
    '<style>html,body{margin:0;background:#111827;color:#f2f6fb;font:14px sans-serif}#tools-menu{padding:10px}#dock{height:900px}.plugin-host-frame{width:100%;height:850px;border:0}</style>' +
    '<nav id="tools-menu" aria-label="ツール"></nav><main id="dock"></main>' +
    '<script src="/plugin-host.js"></script><script>' +
    'window.__smoke={errors:[],apiCalls:[],menu:[],opened:[],connected:false};' +
    'window.addEventListener("error",function(e){window.__smoke.errors.push(String(e.message||e.error||"error"));});' +
    'window.addEventListener("unhandledrejection",function(e){window.__smoke.errors.push(String(e.reason||"rejection"));});' +
    'const pluginManifest=' + manifestJson + ';' +
    'const pluginRow={id:"chat-kick-translator",name:"チャット翻訳",source:"set",status:"running",mode:"shadow",manifest:pluginManifest,actions:pluginManifest.actions,panels:pluginManifest.panels,subscribes:pluginManifest.subscribes,feature:pluginManifest.feature};' +
    'const api={call:function(method){window.__smoke.apiCalls.push(method);' +
      'if(method==="hub.getState")return Promise.resolve({ok:true,permissions:["read","write"],plugins:[pluginRow]});' +
      'if(method==="api.describe")return Promise.resolve({ok:true,methods:[]});' +
      'if(method==="plugin.chat-kick-translator.getStatus")return Promise.resolve({ok:true,running:false,state:"stopped",config:{homeLang:"ja",foreignLang:"en",translateToHomeOnly:false,outputPrefix:"[TR]",showAuthor:true,minIntervalMs:1500,ignoredUsers:[],sites:{kick:{account:"",translate:true,display:true,post:false},youtube:{account:"",translate:true,display:true,post:false},twitch:{account:"",translate:true,display:true,post:false}}},sites:{kick:{seen:0,translated:0,posted:0,queued:0,failed:0},youtube:{seen:0,translated:0,posted:0,queued:0,failed:0},twitch:{seen:0,translated:0,posted:0,queued:0,failed:0}},messages:[],seen:0,translated:0,posted:0,failed:0});' +
      'if(method==="plugin.chat-kick-translator.getBridgeStatus")return Promise.resolve({ok:true,status:window.__smoke.connected?"connected":"unpaired",paired:window.__smoke.connected});' +
      'if(method==="clients.beginPairing")return Promise.resolve({ok:true,code:"123456"});' +
      'if(method==="onecomme.claim")return Promise.resolve({ok:true,attempt:"test-attempt"});' +
      'if(method==="onecomme.complete"){window.__smoke.connected=true;return Promise.resolve({ok:true,state:"connecting"});}' +
      'return Promise.resolve({ok:true});}};' +
    'const panels=new Map();let dockOptions={};' +
    'const dock={updateOptions:function(next){dockOptions=Object.assign(dockOptions,next||{});},getPanel:function(id){return panels.get(id)||null;},addPanel:function(options){' +
      'const panel={id:options.id,api:{renderer:"always",setRenderer:function(value){this.renderer=value;}},group:{panels:[]}};panel.group.panels=[panel];' +
      'const view=dockOptions.createComponent?dockOptions.createComponent({id:options.component,params:options.params}):null;panel.view=view;panel.element=view&&view.element;panels.set(options.id,panel);if(view&&view.element)document.getElementById("dock").appendChild(view.element);' +
      'if(view&&view.init)view.init(options);return panel;},removePanel:function(panel){if(panel)panels.delete(panel.id);}};' +
    'const host=createPluginHost({api:api,dockview:dock,window:window,document:document});window.__pluginHost=host;' +
    'host.ready.then(function(){const rows=host.listPanels().filter(function(row){return row.menu&&row.menu.in==="tools";});window.__smoke.menu=rows.map(function(row){return row.id;});' +
      'rows.forEach(function(row){const button=document.createElement("button");button.id="tools-translation";button.textContent=row.menu.title;button.setAttribute("data-panel-id",row.id);button.addEventListener("click",function(){window.__smoke.opened.push(row.id);host.open(row.pluginId,row.name);});document.getElementById("tools-menu").appendChild(button);});});' +
    '</script>';
}

function route(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') return send(res, 200, htmlFixture(), 'text/html; charset=utf-8');
  if (url.pathname === '/plugin-host.js') return send(res, 200, pluginHostSource, 'application/javascript; charset=utf-8');
  const prefix = '/plugins/chat-kick-translator/';
  if (url.pathname.startsWith(prefix)) {
    const relative = url.pathname.slice(prefix.length);
    if (!/^ui\/(panel|panel-state)\.(html|js)$|^ui\/panel\.css$/.test(relative)) return send(res, 404, 'not found');
    const file = path.join(pluginRoot, relative.replaceAll('/', path.sep));
    if (!file.startsWith(pluginRoot + path.sep) || !fs.existsSync(file)) return send(res, 404, 'not found');
    const type = file.endsWith('.js') ? 'application/javascript; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8';
    return send(res, 200, fs.readFileSync(file), type);
  }
  return send(res, 404, 'not found');
}

async function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  if (error) console.error('translation smoke stage: ' + stage);
  try { if (smokeWindow && !smokeWindow.isDestroyed()) smokeWindow.destroy(); } catch (_) {}
  try { if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(() => resolve())); } } catch (_) {}
  if (error) {
    console.error(error.stack || error);
    app.exit(1);
  } else {
    console.log('translation panel hidden Electron smoke passed');
    app.exit(0);
  }
}

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  try {
    server = http.createServer(route);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    session.defaultSession.webRequest.onBeforeRequest({urls: ['*://*/*']}, (details, callback) => {
      callback({cancel: !details.url.startsWith(origin + '/')});
    });
    smokeWindow = new BrowserWindow({
      show: false,
      width: 1100,
      height: 980,
      webPreferences: {nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false}
    });
    assert.equal(smokeWindow.isVisible(), false, 'smoke window must remain hidden');
    stage = 'load';await smokeWindow.loadURL(origin + '/');
    await until(() => smokeWindow.webContents.executeJavaScript('document.querySelector("#tools-translation") !== null'), 'tools menu entry');
    const menu = await smokeWindow.webContents.executeJavaScript('({label:document.querySelector("#tools-translation").textContent,id:document.querySelector("#tools-translation").getAttribute("data-panel-id"),menu:window.__smoke.menu.slice()})');
    assert.equal(menu.label, 'チャット翻訳');
    assert.deepEqual(menu.menu, ['plugin:chat-kick-translator:status']);
    await smokeWindow.webContents.executeJavaScript('document.querySelector("#tools-translation").click()');
    await until(() => smokeWindow.webContents.mainFrame.frames.some((frame) => frame.url.includes('/plugins/chat-kick-translator/ui/panel.html')), 'translator iframe');
    const panelFrame = smokeWindow.webContents.mainFrame.frames.find((frame) => frame.url.includes('/plugins/chat-kick-translator/ui/panel.html'));
    stage = 'automatic connection';await until(() => panelFrame.executeJavaScript('document.readyState !== "loading" && document.getElementById("bridge-status") && document.getElementById("bridge-status").textContent === "接続済み" && document.getElementById("status").textContent === "停止中"'), 'automatic translator connection without click');
    const panel = await panelFrame.executeJavaScript('({status:document.getElementById("status").textContent,bridge:document.getElementById("bridge-status").textContent,connect:document.getElementById("connect-onecomme").textContent,externalSettings:!!document.getElementById("bridge-settings"),bridgeCard:!!document.querySelector(".bridge-card"),posts:[document.getElementById("kick-post").checked,document.getElementById("youtube-post").checked,document.getElementById("twitch-post").checked]})');
    assert.equal(panel.status, '停止中');
    assert.equal(panel.bridge, '接続済み');
    assert.equal(panel.connect, 'わんコメに接続');
    assert.equal(panel.externalSettings, false);
    assert.equal(panel.bridgeCard, false);
    assert.deepEqual(panel.posts, [false, false, false]);
    const smoke = await smokeWindow.webContents.executeJavaScript('({errors:window.__smoke.errors.slice(),apiCalls:window.__smoke.apiCalls.slice()})');
    assert.deepEqual(smoke.errors, []);
    assert.ok(smoke.apiCalls.includes('plugin.chat-kick-translator.getStatus'));
    assert.ok(smoke.apiCalls.includes('plugin.chat-kick-translator.getBridgeStatus'));
    assert.ok(smoke.apiCalls.includes('clients.beginPairing'));
    assert.ok(smoke.apiCalls.includes('onecomme.complete'));
    assert.equal(await panelFrame.executeJavaScript('document.body.textContent.includes("123456")'), false);
    // Hidden windows may suspend animation frames; DOM assertions above are the
    // acceptance check, and capturePage requests the screenshot independently.
    stage = 'capture';
    fs.mkdirSync(path.join(root, 'work'), {recursive:true});
    fs.writeFileSync(path.join(root, 'work', 'translation-panel-preview.png'), (await smokeWindow.webContents.capturePage()).toPNG());
    await finish();
  } catch (error) {
    await finish(error);
  }
}).catch((error) => { finish(error); });
