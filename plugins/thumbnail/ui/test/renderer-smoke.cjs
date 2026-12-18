const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const calls = []; const errors = [];
const report = path.resolve(__dirname, '..', '..', 'windows', 'out', 'renderer-smoke-result.json');
function record(value) { fs.mkdirSync(path.dirname(report), { recursive: true }); fs.writeFileSync(report, JSON.stringify(value)); }
ipcMain.on('thumbnail-smoke-call', (_event, method) => calls.push(method));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 1000, webPreferences: { preload: path.join(__dirname, 'renderer-preload.cjs'), contextIsolation: true, sandbox: false } });
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  try {
    await win.loadFile(path.join(__dirname, '..', 'panel.html'));
    for (let i = 0; i < 30 && !calls.includes('thumbnail.status'); i++) await new Promise(resolve => setTimeout(resolve, 100));
    await new Promise(resolve => setTimeout(resolve, 100));
    const hiddenRows = await win.webContents.executeJavaScript("({target:getComputedStyle(document.getElementById('video-id-youtube-row')).display,preview:getComputedStyle(document.getElementById('preview')).display})");
    assert.strictEqual(hiddenRows.target, 'none', 'live target must hide explicit ID input');
    assert.strictEqual(hiddenRows.preview, 'none', 'empty preview must be hidden');
    await win.webContents.executeJavaScript(`(() => {
      const data = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGo0AAAAASUVORK5CYII='), c => c.charCodeAt(0));
      const transfer = new DataTransfer(); transfer.items.add(new File([data], 'smoke.png', {type:'image/png'}));
      const input = document.getElementById('file'); input.files = transfer.files; input.dispatchEvent(new Event('change'));
    })()`);
    let state;
    for (let i = 0; i < 50; i++) {
      state = await win.webContents.executeJavaScript(`({visible:!document.getElementById('preview').hidden,disabled:document.getElementById('send').disabled,status:document.getElementById('status').textContent})`);
      if (state.visible && !state.disabled) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(state.visible && !state.disabled, JSON.stringify(state));
    assert(calls.includes('thumbnail.importChunk'), 'actual FileReader must import chunks');
    assert(!calls.includes('thumbnail.applyFile'), 'preview must not send');
    await win.webContents.executeJavaScript("document.getElementById('preview').click()");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert(calls.includes('thumbnail.applyFile'), 'preview click must send explicitly');
    assert.deepStrictEqual(errors, []);
    const output = path.resolve(__dirname, '..', '..', 'windows', 'out', 'panel-smoke.png');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, (await win.webContents.capturePage()).toPNG());
    console.log('Electron renderer smoke passed');
    record({ ok: true, calls });
    app.exit(0);
  } catch (error) { record({ ok: false, error: error.message }); console.error(error); app.exit(1); }
}).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('Renderer smoke timeout'); app.exit(1); }, 20000).unref();
