'use strict';
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const out = path.join(root, 'work/twitcasting-ui-20261112');
app.setPath('userData', path.join(out, 'render-user-data'));
app.disableHardwareAcceleration();
let win;
const deadline = setTimeout(() => app.exit(1), 20000);
app.whenReady().then(async () => {
  try {
    win = new BrowserWindow({show: false, width: 840, height: 360, webPreferences: {sandbox: true, contextIsolation: true, offscreen: true, backgroundThrottling: false}});
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>body{background:#10141d;color:white;font:18px sans-serif;padding:18px}button{font:inherit;padding:10px;margin:8px;color:white;background:#235979;border:1px solid #8cf;border-radius:6px}.timer-hint{color:#ffc969}</style><div id="box"></div><p id="status"></p>'));
    const strings = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/strings.js'), 'utf8');
    const source = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/panels/destinations.js'), 'utf8');
    await win.webContents.executeJavaScript(strings + '\n' + source + `
      var requests=[];
      function mk(tag, cls, text, attrs){var e=document.createElement(tag);e.className=cls||'';if(text!=null)e.textContent=text;Object.keys(attrs||{}).forEach(k=>e.setAttribute(k,attrs[k]));return e;}
      async function call(method, params){requests.push({method,params});if(method==='engine.listTargets')return [{id:'42',destinationId:'tc',linked:true,enabled:true,state:'stopped'}];if(method==='broadcast.status')return {ok:true,mode:'live'};if(method==='broadcast.preflight')return {globalOk:true,items:[{level:'error',code:'destination-disabled',destinationId:'tc'}]};if(method==='engine.start')return {ok:true};throw Error('unexpected method');}
      var ctl=streamBindFailed({box:document.getElementById('box'),say:t=>document.getElementById('status').textContent=t,nameOf:()=> 'ツイキャス',canWrite:()=>true});
      ctl.show([{items:[{ok:false,destinationId:'tc',error:'destination-disabled'}]}]);
      if(document.querySelector('[data-failed-act="retry"]'))throw Error('futile retry remains');
      document.querySelector('[data-failed-act="resume-output"]').click();
    `);
    // Wait on actual completion, not hidden-window animation frames.
    for (let n = 0; n < 50; n++) {
      if (await win.webContents.executeJavaScript('document.getElementById("status").textContent.includes("開始を依頼")')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const result = await win.webContents.executeJavaScript('({text:document.getElementById("status").textContent,starts:requests.filter(r=>r.method==="engine.start")})');
    if (!result.text.includes('開始を依頼') || result.starts.length !== 1 || result.starts[0].params.id !== '42') throw Error('render-flow-failed');
    await new Promise(resolve => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(out, 'recovery-ui.png'), (await win.webContents.capturePage()).toPNG());
    fs.writeFileSync(path.join(out, 'render-result.json'), JSON.stringify({ok: true, realSites: false, starts: 1}));
    console.log('PASS hidden Electron recovery UI (fake API only)');
    clearTimeout(deadline); win.destroy(); app.exit(0);
  } catch (_) {console.error('FAIL hidden recovery UI'); clearTimeout(deadline); app.exit(1);}
});
