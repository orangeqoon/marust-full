'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('fs'),path=require('path'),assert=require('assert'),vm=require('vm');
const {createPopoutControlState}=require('../shell/core/popout-control-state');
const root=path.resolve(__dirname,'../../..'),report=path.join(root,'work/popout-native-controls.json'),allowed=new Set();
const main=fs.readFileSync(path.join(root,'electron-main.js'),'utf8');
const handler=main.match(/ipcMain\.handle\('marust:popout-toggle', ([\s\S]*?)\n\}\);/);
if(!handler)throw Error('Missing native popup control handler');
ipcMain.handle('marust:popout-toggle',vm.runInNewContext('('+handler[1]+'\n})',{BrowserWindow,popoutWindows:allowed}));
app.on('window-all-closed',()=>{});
async function windowFor(){const w=new BrowserWindow({show:false,webPreferences:{partition:'popout-native-'+Date.now(),preload:path.join(root,'ui/popout-preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});allowed.add(w);w.on('closed',()=>allowed.delete(w));await w.loadURL('data:text/html,<meta charset="utf-8"><title>isolated popup control test</title>');return w;}
function targetFor(w){return {closed:false,marustPopout:{toggle:action=>w.webContents.executeJavaScript('window.marustPopout.toggle('+JSON.stringify(action)+')')}}}
app.whenReady().then(async()=>{try{
const values=new Map(),state=createPopoutControlState({getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)});
const first=await windowFor(),target=targetFor(first);state.attach(target,'group');await target.marustPopout.toggle('pin');await target.marustPopout.toggle('ghost');state.remember(target,await target.marustPopout.toggle('state'));assert.strictEqual(first.isAlwaysOnTop(),true);assert.ok(Math.abs(first.getOpacity()-.65)<.01);first.close();
const restored=await windowFor(),next=targetFor(restored);state.attach(next,'group');await state.ready(next);assert.strictEqual(restored.isAlwaysOnTop(),true);assert.ok(Math.abs(restored.getOpacity()-.65)<.01);const response=await next.marustPopout.toggle('state');assert.strictEqual(response.pin,true);assert.strictEqual(response.ghost,true);fs.writeFileSync(report,JSON.stringify({ok:true,pin:true,ghost:true}));restored.close();app.exit(0);
}catch(e){fs.writeFileSync(report,JSON.stringify({ok:false,error:e.stack}));app.exit(1)}});
setTimeout(()=>{fs.writeFileSync(report,JSON.stringify({ok:false,error:'timeout'}));app.exit(1)},15000).unref();
