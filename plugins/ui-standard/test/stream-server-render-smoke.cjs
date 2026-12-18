'use strict';
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const out = path.join(root, 'work/stream-server-ui-20261112');
app.setPath('userData', path.join(out, 'render-user-data'));
app.disableHardwareAcceleration();
const deadline = setTimeout(() => app.exit(1), 20000);
app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({show: false, width: 780, height: 400, webPreferences: {sandbox: true, contextIsolation: true, offscreen: true, backgroundThrottling: false}});
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>body{background:#10141d;color:white;font:18px sans-serif;padding:18px}label,span,input{display:block}input{font:inherit;padding:10px;margin:8px 0;color:white;background:#232b3b;width:95%;border:1px solid #89baff;border-radius:6px}.timer-hint{color:#bdd0e0}</style><h3>URL・キー差し替え</h3><div id="editor"></div>'));
    const result = await win.webContents.executeJavaScript('(function(){try{' + fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/strings.js'), 'utf8') + '\n' + fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/panels/home.js'), 'utf8') + `
      function mk(tag,cls,text,attrs){var e=document.createElement(tag);e.className=cls||'';if(text!=null)e.textContent=text;Object.keys(attrs||{}).forEach(k=>e.setAttribute(k,attrs[k]));return e;}
      var editor=document.getElementById('editor');editor.appendChild(homeStreamUrlField({id:'42',name:'ツイキャス'},false));
      editor.appendChild(mk('p','timer-hint',STR.homeServerHint));
      var urlInput=document.querySelector('[data-server-input="42"]');urlInput.value='rtmps://example.test/live';
      var parsedResult=homeStreamKeyParams('42','fake-key',urlInput.value);
      if(urlInput.type!=='password'||urlInput.disabled||!parsedResult.ok)throw Error('editor-failed '+JSON.stringify({type:urlInput.type,disabled:urlInput.disabled,validation:parsedResult.error,valuePresent:!!urlInput.value}));
      return true;}catch(error){return String(error.stack);}})()
    `);
    if (result !== true) throw Error(result);
    await new Promise(resolve => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(out, 'server-editor.png'), (await win.webContents.capturePage()).toPNG());
    fs.writeFileSync(path.join(out, 'render-result.json'), JSON.stringify({ok: true, realSites: false}));
    clearTimeout(deadline); win.destroy(); app.exit(0);
  } catch (error) {console.error('FAIL stream URL render: ' + String(error.message).slice(0, 300)); clearTimeout(deadline); app.exit(1);}
});
