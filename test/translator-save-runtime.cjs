'use strict';

// Native sandbox regression for the author translator save flow.
// Run with `node test/translator-save-runtime.cjs`; the wrapper below waits
// for Electron, whose BrowserWindow uses the real plugin-host and panel.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {spawn} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const artifactRoot = path.join(root, 'work', 'translator-recovery-20261113');
const pluginRoot = process.env.MARUST_TRANSLATOR_PLUGIN_ROOT
  ? path.resolve(process.env.MARUST_TRANSLATOR_PLUGIN_ROOT)
  : path.join(root, 'plugins-author', 'chat-kick-translator');

function electronBinary() {
  if (process.env.ELECTRON_PATH) return process.env.ELECTRON_PATH;
  try {
    const value = require('electron');
    if (typeof value === 'string' && value.toLowerCase().endsWith('.exe')) return value;
  } catch (_) {}
  return path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
}

if (!process.versions.electron) {
  const taskTemp = path.join(artifactRoot, 'tmp');
  fs.mkdirSync(taskTemp, {recursive: true});
  const child = spawn(electronBinary(), ['--no-sandbox', '--disable-gpu', __filename], {
    cwd: root,
    env: Object.assign({}, process.env, {ELECTRON_RUN_AS_NODE: undefined, TEMP: taskTemp, TMP: taskTemp}),
    stdio: 'inherit',
    windowsHide: true
  });
  child.once('error', (error) => {
    console.error('[translator-save-runtime] Electron spawn failed:', error.stack || error);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => { process.exitCode = code === null ? 1 : code; if (signal) console.error('[translator-save-runtime] signal', signal); });
} else {
  runElectron().catch((error) => {
    console.error('[translator-save-runtime] fatal:', error.stack || error);
    try { require('electron').app.exit(1); } catch (_) { process.exitCode = 1; }
  });
}

async function runElectron() {
  const {app, BrowserWindow, session} = require('electron');
  const assert = require('node:assert/strict');
  const runRoot = path.join(artifactRoot, 'run-' + String(Date.now()));
  const userData = path.join(runRoot, 'user-data');
  const temp = path.join(runRoot, 'tmp');
  const logs = path.join(runRoot, 'logs');
  for (const dir of [userData, temp, logs, artifactRoot]) fs.mkdirSync(dir, {recursive: true});
  app.setPath('userData', userData);
  app.setPath('temp', temp);
  app.setPath('logs', logs);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});

  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'manifest.json'), 'utf8'));
  const pluginHostSource = fs.readFileSync(path.join(root, 'ui', 'plugin-host.js'), 'utf8');
  const initialConfig = {
    homeLang: 'ja', foreignLang: 'en', translateToHomeOnly: true,
    outputPrefix: '[RUNTIME]', showAuthor: false, minIntervalMs: 2222,
    ignoredUsers: ['Alice', 'Bob'],
    sites: {
      kick: {account: 'kick-target', translate: false, display: true, post: true},
      youtube: {account: 'youtube-target', translate: true, display: false, post: false},
      twitch: {account: 'twitch-target', translate: true, display: true, post: true}
    }
  };
  const emptyStats = {seen: 0, translated: 0, posted: 0, queued: 0, failed: 0};
  const initialStatus = {
    ok: true, running: false, state: 'stopped', mode: 'shadow', config: initialConfig,
    sites: {kick: emptyStats, youtube: emptyStats, twitch: emptyStats}, messages: [],
    seen: 0, translated: 0, posted: 0, failed: 0
  };
  const pluginRow = {
    id: 'chat-kick-translator', name: 'チャット翻訳', source: 'set', status: 'running', mode: 'shadow',
    manifest, actions: manifest.actions, panels: manifest.panels, subscribes: manifest.subscribes, feature: manifest.feature
  };
  let server = null;
  let mainWindow = null;
  let popupWindow = null;
  let finished = false;
  let stage = 'startup';
  const report = {
    ok: false, cases: [],
    untested: ['Separate native popup fixture is covered; actual Dockview drag-to-OS-popout lifecycle was not exercised.'],
    runRoot
  };
  const pageDiagnostics = [];
  const deadline = setTimeout(() => finish(new Error('translator-save-runtime-timeout')), 45000);

  const clone = (value) => JSON.parse(JSON.stringify(value));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(check, message, attempts = 200, delay = 50) {
    for (let i = 0; i < attempts; i += 1) { if (await check()) return; await wait(delay); }
    throw new Error(message || 'condition not reached');
  }
  function send(res, status, body, type) {
    res.writeHead(status, {'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'});
    res.end(body);
  }
  function contentType(file) {
    if (file.endsWith('.js')) return 'application/javascript; charset=utf-8';
    if (file.endsWith('.css')) return 'text/css; charset=utf-8';
    return 'text/html; charset=utf-8';
  }

  function fixtureScript() {
    const rowJson = JSON.stringify(pluginRow).replace(/<\//g, '<\\/');
    const stateJson = JSON.stringify(initialStatus).replace(/<\//g, '<\\/');
    return `
      window.__translatorRuntime = {
        config: ${JSON.stringify(initialConfig)}, statusConfig: null,
        saveMode: 'success', saveDelay: 120, statusMode: 'immediate', statusDelay: 0,
        calls: [], saveCalls: [], pendingStatuses: [], connected: true,
        clone: function (value) { return JSON.parse(JSON.stringify(value)); },
        configure: function (next) { Object.assign(this, next || {}); },
        status: function (config) { var base = ${stateJson}; base.config = this.clone(config || this.config); return base; },
        resolveStatus: function () { var resolve = this.pendingStatuses.shift(); if (resolve) resolve(this.status(this.statusConfig || this.config)); return this.pendingStatuses.length; }
      };
      var pluginManifest = ${rowJson};
      var pluginRow = pluginManifest;
      var runtime = window.__translatorRuntime;
      var api = {
        call: function (method, params) {
          runtime.calls.push({method: method, params: runtime.clone(params || {})});
          if (method === 'hub.getState') return Promise.resolve({ok: true, permissions: ['read', 'write'], plugins: [pluginRow]});
          if (method === 'api.describe') return Promise.resolve({ok: true, methods: [
            {method: 'plugin.chat-kick-translator.getStatus', permission: 'read'},
            {method: 'plugin.chat-kick-translator.getBridgeStatus', permission: 'read'},
            {method: 'plugin.chat-kick-translator.setConfig', permission: 'write'},
            {method: 'plugin.chat-kick-translator.startTranslation', permission: 'write'},
            {method: 'plugin.chat-kick-translator.stopTranslation', permission: 'write'}
          ]});
          if (method === 'plugin.chat-kick-translator.getBridgeStatus') return Promise.resolve({ok: true, status: runtime.connected ? 'connected' : 'unpaired', paired: runtime.connected});
          if (method === 'plugin.chat-kick-translator.getStatus') {
            if (runtime.statusMode === 'unavailable') return Promise.resolve({ok: false, error: 'fake-status-unavailable'});
            var statusConfig = runtime.statusConfig || runtime.config;
            var response = runtime.status(runtime.clone(statusConfig));
            if (runtime.statusMode === 'manual') return new Promise(function (resolve) { runtime.pendingStatuses.push(function () { resolve(response); }); });
            if (runtime.statusDelay > 0) return new Promise(function (resolve) { setTimeout(function () { resolve(response); }, runtime.statusDelay); });
            return Promise.resolve(response);
          }
          if (method === 'plugin.chat-kick-translator.setConfig') {
            var requested = runtime.clone(params || {});
            runtime.saveCalls.push({params: requested, at: Date.now()});
            if (runtime.saveMode === 'failure') return Promise.resolve({ok: false, error: 'fake-write-failed'});
            if (runtime.saveMode === 'unknown') { runtime.config = requested; return new Promise(function () {}); }
            if (runtime.saveMode === 'unknown-mismatch') return new Promise(function () {});
            if (runtime.saveMode === 'unknown-unavailable') return new Promise(function () {});
            return new Promise(function (resolve) { setTimeout(function () { runtime.config = requested; resolve({ok: true, config: runtime.clone(requested)}); }, Math.max(0, Number(runtime.saveDelay) || 0)); });
          }
          return Promise.resolve({ok: true});
        }
      };
      var panels = new Map(); var dockOptions = {};
      var dock = {
        updateOptions: function (next) { dockOptions = Object.assign(dockOptions, next || {}); },
        getPanel: function (id) { return panels.get(id) || null; },
        addPanel: function (options) {
          var panel = {id: options.id, api: {renderer: 'always', setRenderer: function (value) { this.renderer = value; }}, group: {panels: []}};
          panel.group.panels = [panel];
          var view = dockOptions.createComponent ? dockOptions.createComponent({id: options.component, params: options.params}) : null;
          panel.view = view; panel.element = view && view.element; panels.set(options.id, panel);
          if (view && view.element) document.getElementById('dock').appendChild(view.element);
          if (view && view.init) view.init(options);
          return panel;
        },
        removePanel: function (panel) { if (panel) panels.delete(panel.id); }
      };
      var host = createPluginHost({api: api, dockview: dock, window: window, document: document});
      window.__pluginHost = host;
      host.ready.then(function () {
        var rows = host.listPanels().filter(function (entry) { return entry.menu && entry.menu.in === 'tools'; });
        runtime.menu = rows.map(function (entry) { return entry.id; });
        rows.forEach(function (entry) {
          var button = document.createElement('button'); button.id = 'tools-translation'; button.type = 'button'; button.textContent = entry.menu.title;
          button.addEventListener('click', function () { host.open(entry.pluginId, entry.name); }); document.getElementById('tools-menu').appendChild(button);
        });
      });
    `;
  }

  function mainHtml() {
    return '<!doctype html><meta charset="utf-8"><title>translator save runtime</title>' +
      '<style>html,body{margin:0;background:#111827;color:#f2f6fb;font:14px sans-serif}#tools-menu{padding:10px}#dock{height:900px}.plugin-host-frame{width:100%;height:850px;border:0}</style>' +
      '<nav id="tools-menu" aria-label="ツール"></nav><main id="dock"></main>' +
      '<script src="/plugin-host.js"></script><script>' + fixtureScript() + '</script>';
  }

  function popupHtml() {
    const config = JSON.stringify(initialConfig).replace(/<\//g, '<\\/');
    return '<!doctype html><meta charset="utf-8"><title>translator save popup runtime</title>' +
      '<style>html,body,iframe{margin:0;width:100%;height:100%;border:0;background:#111827}</style>' +
      '<iframe id="popup-frame" sandbox="allow-scripts" src="/plugins/chat-kick-translator/ui/panel.html"></iframe><script>' +
      'window.__popupRuntime={config:' + config + ',calls:[],saveCalls:[]};function clone(v){return JSON.parse(JSON.stringify(v));}' +
      'function status(){return {ok:true,running:false,state:"stopped",mode:"shadow",config:clone(window.__popupRuntime.config),sites:{kick:{seen:0,translated:0,posted:0,queued:0,failed:0},youtube:{seen:0,translated:0,posted:0,queued:0,failed:0},twitch:{seen:0,translated:0,posted:0,queued:0,failed:0}},messages:[],seen:0,translated:0,posted:0,failed:0};}' +
      'window.addEventListener("message",function(event){var msg=event.data||{};if(msg.type==="marust:panel-state-ready"){event.source.postMessage({type:"marust:event",name:"perm",payload:{read:true,write:true}},"*");return;}if(msg.type!=="marust:call")return;window.__popupRuntime.calls.push({method:msg.method,params:clone(msg.params||{})});var result;if(msg.method==="plugin.chat-kick-translator.getStatus")result=status();else if(msg.method==="plugin.chat-kick-translator.getBridgeStatus")result={ok:true,status:"connected",paired:true};else if(msg.method==="plugin.chat-kick-translator.setConfig"){window.__popupRuntime.saveCalls.push(clone(msg.params||{}));window.__popupRuntime.config=clone(msg.params||{});result={ok:true,config:clone(window.__popupRuntime.config)};}else result={ok:true};event.source.postMessage({type:"marust:result",id:msg.id,result:result},"*");});' +
      '</script>';
  }

  function route(req, res) {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch (_) { return send(res, 400, 'bad url'); }
    if (url.pathname === '/') return send(res, 200, mainHtml(), 'text/html; charset=utf-8');
    if (url.pathname === '/popup') return send(res, 200, popupHtml(), 'text/html; charset=utf-8');
    if (url.pathname === '/plugin-host.js') return send(res, 200, pluginHostSource, 'application/javascript; charset=utf-8');
    const prefix = '/plugins/chat-kick-translator/';
    if (url.pathname.startsWith(prefix)) {
      const relative = url.pathname.slice(prefix.length);
      if (!/^ui\/(panel|panel-state)\.(html|js)$|^ui\/panel\.css$/.test(relative)) return send(res, 404, 'not found');
      const file = path.join(pluginRoot, relative.replaceAll('/', path.sep));
      if (!file.startsWith(pluginRoot + path.sep) || !fs.existsSync(file)) return send(res, 404, 'not found');
      return send(res, 200, fs.readFileSync(file), contentType(file));
    }
    return send(res, 404, 'not found');
  }

  async function finish(error) {
    if (finished) return;
    finished = true; clearTimeout(deadline); report.ok = !error; report.stage = stage;
    if (error) { report.error = {message: error.message || String(error), stack: error.stack || String(error)}; console.error('[translator-save-runtime] FAIL', stage); console.error(error.stack || error); }
    else console.log('[translator-save-runtime] all native save cases passed');
    try { fs.writeFileSync(path.join(runRoot, 'result.json'), JSON.stringify(report, null, 2)); fs.writeFileSync(path.join(artifactRoot, 'latest-result.json'), JSON.stringify(report, null, 2)); } catch (writeError) { console.error(writeError.stack || writeError); }
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy(); if (popupWindow && !popupWindow.isDestroyed()) popupWindow.destroy(); } catch (_) {}
    try { if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(() => resolve())); } } catch (_) {}
    app.exit(error ? 1 : 0);
  }

  const markCase = async (name, fn) => { stage = name; await fn(); report.cases.push(name); console.log('[translator-save-runtime] PASS', name); };
  const frame = () => mainWindow.webContents.mainFrame.frames.find((item) => item.url.includes('/plugins/chat-kick-translator/ui/panel.html')) || null;
  const popupFrame = () => popupWindow.webContents.mainFrame.frames.find((item) => item.url.includes('/plugins/chat-kick-translator/ui/panel.html')) || null;
  const executeMain = (source) => mainWindow.webContents.executeJavaScript(source);
  const executePanel = (panel, source) => panel.executeJavaScript(source);
  const setFields = (panel, script) => executePanel(panel, '(function(){' + script + '})();true');
  const clickSave = (panel) => executePanel(panel, 'document.getElementById("save").click();true');
  const saveCount = () => executeMain('window.__translatorRuntime.saveCalls.length');
  const saveCalls = () => executeMain('window.__translatorRuntime.saveCalls.slice()');
  const apiCalls = () => executeMain('window.__translatorRuntime.calls.slice()');
  const waitForSaveCount = (count) => until(async () => (await saveCount()) === count, 'setConfig request count ' + count, 120, 50);
  const snapshot = (panel) => executePanel(panel, '({home:document.getElementById("home").value,foreign:document.getElementById("foreign").value,prefix:document.getElementById("prefix").value,interval:document.getElementById("interval").value,ignored:document.getElementById("ignored-users").value,homeonly:document.getElementById("homeonly").checked,author:document.getElementById("author").checked,kickAccount:document.getElementById("kick-account").value,kickTranslate:document.getElementById("kick-translate").checked,kickDisplay:document.getElementById("kick-display").checked,kickPost:document.getElementById("kick-post").checked,youtubeAccount:document.getElementById("youtube-account").value,youtubeTranslate:document.getElementById("youtube-translate").checked,youtubeDisplay:document.getElementById("youtube-display").checked,youtubePost:document.getElementById("youtube-post").checked,twitchAccount:document.getElementById("twitch-account").value,twitchTranslate:document.getElementById("twitch-translate").checked,twitchDisplay:document.getElementById("twitch-display").checked,twitchPost:document.getElementById("twitch-post").checked,saved:document.getElementById("saved").textContent,disabled:document.getElementById("save").disabled,sandbox:window.frameElement&&window.frameElement.getAttribute("sandbox")})');

  await app.whenReady();
  try {
    server = http.createServer(route);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    session.defaultSession.webRequest.onBeforeRequest({urls: ['*://*/*']}, (details, callback) => callback({cancel: !details.url.startsWith(origin + '/')}));
    mainWindow = new BrowserWindow({show: false, width: 1120, height: 980, webPreferences: {nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false}});
    mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => pageDiagnostics.push({level, message, line, sourceId}));
    mainWindow.webContents.on('did-fail-load', (_event, code, description, validatedURL) => pageDiagnostics.push({loadError: code, description, validatedURL}));
    assert.equal(mainWindow.isVisible(), false, 'main runtime window must remain hidden');
    stage = 'load embedded plugin-host';
    await mainWindow.loadURL(origin + '/');
    await until(() => mainWindow.webContents.executeJavaScript('!!document.getElementById("tools-translation")'), 'translation tools entry');
    await executeMain('document.getElementById("tools-translation").click();true');
    await until(() => !!frame(), 'embedded translator iframe');
    const panel = frame();
    await until(() => executePanel(panel, 'document.readyState !== "loading" && !!document.getElementById("save")'), 'translator panel ready');

    await markCase('embedded sandbox and live DOM field mapping', async () => {
      const shell = await executeMain('({sandbox:(document.querySelector("iframe.plugin-host-frame")||{}).getAttribute("sandbox"),allowForms:(document.querySelector("iframe.plugin-host-frame")||{}).getAttribute("sandbox").includes("allow-forms")})');
      assert.equal(shell.sandbox, 'allow-scripts'); assert.equal(shell.allowForms, false);
      await until(async () => (await snapshot(panel)).home === 'ja', 'initial config applied');
      assert.deepEqual(await snapshot(panel), {
        home: 'ja', foreign: 'en', prefix: '[RUNTIME]', interval: '2222', ignored: 'Alice\nBob', homeonly: true, author: false,
        kickAccount: 'kick-target', kickTranslate: false, kickDisplay: true, kickPost: true,
        youtubeAccount: 'youtube-target', youtubeTranslate: true, youtubeDisplay: false, youtubePost: false,
        twitchAccount: 'twitch-target', twitchTranslate: true, twitchDisplay: true, twitchPost: true,
        saved: '', disabled: false, sandbox: null
      });
    });

    const normalConfig = {
      homeLang: 'fr', foreignLang: 'de', translateToHomeOnly: false, outputPrefix: '[SAVE]', showAuthor: true, minIntervalMs: 777,
      ignoredUsers: ['Foo', 'Bar'],
      sites: {
        kick: {account: 'save-kick', translate: true, display: false, post: false},
        youtube: {account: '', translate: false, display: true, post: true},
        twitch: {account: 'save-twitch', translate: true, display: true, post: false}
      }
    };
    await markCase('native click sends exactly one request and clears dirty state', async () => {
      await setFields(panel,
        'function value(id,v){var e=document.getElementById(id);e.value=v;e.dispatchEvent(new Event("input",{bubbles:true}));}' +
        'function check(id,v){var e=document.getElementById(id);e.checked=v;e.dispatchEvent(new Event("change",{bubbles:true}));}' +
        'value("home","fr");value("foreign","de");value("prefix","[SAVE]");value("interval","777");value("ignored-users","Foo\\nBar");' +
        'check("homeonly",false);check("author",true);value("kick-account","save-kick");check("kick-translate",true);check("kick-display",false);check("kick-post",false);' +
        'value("youtube-account","");check("youtube-translate",false);check("youtube-display",true);check("youtube-post",true);' +
        'value("twitch-account","save-twitch");check("twitch-translate",true);check("twitch-display",true);check("twitch-post",false);'
      );
      await clickSave(panel); await waitForSaveCount(1);
      assert.equal((await snapshot(panel)).disabled, true); assert.match((await snapshot(panel)).saved, /保存中/);
      await until(async () => (await snapshot(panel)).saved === '保存しました', 'normal save success');
      const calls = await saveCalls(); assert.equal(calls.length, 1); assert.deepEqual(calls[0].params, normalConfig);
      assert.equal((await snapshot(panel)).home, 'fr'); assert.equal((await snapshot(panel)).prefix, '[SAVE]');
    });

    await markCase('failed save preserves editing', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'failure'});true");
      await setFields(panel, 'var e=document.getElementById("home");e.value="failure-edit";e.dispatchEvent(new Event("input",{bubbles:true}));');
      await clickSave(panel); await waitForSaveCount(2);
      await until(async () => (await snapshot(panel)).disabled === false, 'failed save settled');
      assert.equal((await snapshot(panel)).home, 'failure-edit'); assert.match((await snapshot(panel)).saved, /保存できませんでした/);
    });

    await markCase('rapid clicks and in-flight edits are serialized', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'success',saveDelay:240});true");
      await setFields(panel, 'var e=document.getElementById("home");e.value="rapid-a";e.dispatchEvent(new Event("input",{bubbles:true}));');
      await executePanel(panel, 'document.getElementById("save").click();document.getElementById("save").click();true'); await waitForSaveCount(3);
      await setFields(panel, 'var e=document.getElementById("prefix");e.value="during-save";e.dispatchEvent(new Event("input",{bubbles:true}));');
      await wait(400); assert.equal(await saveCount(), 3); assert.equal((await snapshot(panel)).home, 'rapid-a'); assert.equal((await snapshot(panel)).prefix, 'during-save'); assert.match((await snapshot(panel)).saved, /保存しました.*未保存/);
    });

    await markCase('Enter policy distinguishes input, textarea, IME, and modifiers', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'success',saveDelay:40});true");
      await setFields(panel, 'var e=document.getElementById("prefix");e.value="enter-a";e.dispatchEvent(new Event("input",{bubbles:true}));');
      await executePanel(panel, 'document.getElementById("prefix").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));true'); await waitForSaveCount(4);
      await until(async () => (await snapshot(panel)).saved.match(/保存しました/), 'Enter save success');
      const before = await saveCount();
      await setFields(panel, 'var e=document.getElementById("ignored-users");e.value="textarea-enter";e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));'); await wait(120); assert.equal(await saveCount(), before);
      await executePanel(panel, 'document.getElementById("prefix").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true}));document.getElementById("prefix").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}));true'); await wait(120); assert.equal(await saveCount(), before);
    });

    await markCase('stale polled config does not overwrite a new edit', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'success',saveDelay:40});true"); await clickSave(panel); await waitForSaveCount(5); await until(async () => (await snapshot(panel)).saved === '保存しました', 'clear pre-stale draft');
      await executeMain("window.__translatorRuntime.configure({statusMode:'manual',statusConfig:{homeLang:'old',foreignLang:'en',translateToHomeOnly:false,outputPrefix:'[OLD]',showAuthor:true,minIntervalMs:1,ignoredUsers:[],sites:{kick:{account:'',translate:true,display:true,post:false},youtube:{account:'',translate:true,display:true,post:false},twitch:{account:'',translate:true,display:true,post:false}}}});true");
      await setFields(panel, 'var e=document.getElementById("home");e.value="stale-edit";e.dispatchEvent(new Event("input",{bubbles:true}));');
      const before = (await apiCalls()).filter((row) => row.method === 'plugin.chat-kick-translator.getStatus').length; await executePanel(panel, 'document.dispatchEvent(new Event("visibilitychange"));true'); await until(() => executeMain('window.__translatorRuntime.pendingStatuses.length > 0'), 'manual stale status request'); await executeMain('window.__translatorRuntime.resolveStatus();true'); await wait(120);
      assert.equal((await snapshot(panel)).home, 'stale-edit'); const after = (await apiCalls()).filter((row) => row.method === 'plugin.chat-kick-translator.getStatus').length; assert.ok(after > before);
      await executeMain("window.__translatorRuntime.configure({statusMode:'immediate',statusConfig:null});true"); await clickSave(panel); await waitForSaveCount(6); await until(async () => (await snapshot(panel)).saved === '保存しました', 'save stale edit');
    });

    await markCase('poll started before save cannot overwrite later success', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'success',saveDelay:260,statusMode:'manual',statusConfig:{homeLang:'poll-old',foreignLang:'en',translateToHomeOnly:false,outputPrefix:'[POLL-OLD]',showAuthor:true,minIntervalMs:1,ignoredUsers:[],sites:{kick:{account:'',translate:true,display:true,post:false},youtube:{account:'',translate:true,display:true,post:false},twitch:{account:'',translate:true,display:true,post:false}}}});true");
      await executePanel(panel, 'document.dispatchEvent(new Event("visibilitychange"));true');
      await until(() => executeMain('window.__translatorRuntime.pendingStatuses.length > 0'), 'poll started before save');
      await setFields(panel, 'var e=document.getElementById("home");e.value="poll-save-edit";e.dispatchEvent(new Event("input",{bubbles:true}));');
      await clickSave(panel); await waitForSaveCount(7); await until(async () => (await snapshot(panel)).saved === '保存しました', 'save success while poll pending');
      await executeMain("window.__translatorRuntime.configure({statusMode:'immediate',statusConfig:null});window.__translatorRuntime.resolveStatus();true"); await wait(300);
      const current = await snapshot(panel); assert.equal(current.home, 'poll-save-edit'); assert.equal(current.saved, '保存しました');
    });

    await markCase('unknown save commits and confirms only after status reread', async () => {
      const before = (await apiCalls()).filter((row) => row.method === 'plugin.chat-kick-translator.getStatus').length;
      await executeMain("window.__translatorRuntime.configure({saveMode:'unknown',statusMode:'immediate',statusConfig:null});true"); await setFields(panel, 'var e=document.getElementById("home");e.value="unknown-edit";e.dispatchEvent(new Event("input",{bubbles:true}));'); await clickSave(panel); await waitForSaveCount(8); await wait(8500);
      const current = await snapshot(panel); assert.equal(current.home, 'unknown-edit'); assert.equal(current.disabled, false); assert.equal(current.saved, '保存を確認しました');
      const after = (await apiCalls()).filter((row) => row.method === 'plugin.chat-kick-translator.getStatus').length; assert.ok(after > before, 'unknown save must reread status');
    });

    const mismatchConfig = {homeLang: 'server-value', foreignLang: 'en', translateToHomeOnly: false, outputPrefix: '[SERVER]', showAuthor: true, minIntervalMs: 2, ignoredUsers: [], sites: {kick: {account: '', translate: true, display: true, post: false}, youtube: {account: '', translate: true, display: true, post: false}, twitch: {account: '', translate: true, display: true, post: false}}};
    await markCase('unknown mismatch preserves submitted editing', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'unknown-mismatch',statusMode:'immediate',statusConfig:" + JSON.stringify(mismatchConfig) + "});true"); await setFields(panel, 'var e=document.getElementById("home");e.value="mismatch-edit";e.dispatchEvent(new Event("input",{bubbles:true}));'); await clickSave(panel); await waitForSaveCount(9); await wait(8500);
      const current = await snapshot(panel); assert.equal(current.home, 'mismatch-edit'); assert.equal(current.disabled, false); assert.equal(current.saved, '保存結果を確認できません');
    });

    await markCase('unknown status unavailable preserves submitted editing', async () => {
      await executeMain("window.__translatorRuntime.configure({saveMode:'unknown-unavailable',statusMode:'unavailable',statusConfig:null});true"); await setFields(panel, 'var e=document.getElementById("home");e.value="unresolved-edit";e.dispatchEvent(new Event("input",{bubbles:true}));'); await clickSave(panel); await waitForSaveCount(10); await wait(8500);
      const current = await snapshot(panel); assert.equal(current.home, 'unresolved-edit'); assert.equal(current.disabled, false); assert.equal(current.saved, '保存結果を確認できません');
      await executeMain("window.__translatorRuntime.configure({saveMode:'success',statusMode:'immediate',statusConfig:null});true");
    });

    await markCase('separate native popup fixture uses the same panel click path', async () => {
      popupWindow = new BrowserWindow({show: false, width: 900, height: 820, webPreferences: {nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false}}); assert.equal(popupWindow.isVisible(), false); await popupWindow.loadURL(origin + '/popup'); await until(() => !!popupFrame(), 'popup translator iframe'); const pop = popupFrame(); await until(() => executePanel(pop, 'document.readyState !== "loading" && !!document.getElementById("save")'), 'popup panel ready'); assert.equal(await popupWindow.webContents.executeJavaScript('document.getElementById("popup-frame").getAttribute("sandbox")'), 'allow-scripts'); await until(() => executePanel(pop, 'document.getElementById("home").value === "ja"'), 'popup config applied'); await executePanel(pop, 'var e=document.getElementById("home");e.value="popup-edit";e.dispatchEvent(new Event("input",{bubbles:true}));document.getElementById("save").click();true'); await until(() => popupWindow.webContents.executeJavaScript('window.__popupRuntime.saveCalls.length === 1'), 'popup setConfig request'); assert.deepEqual(await popupWindow.webContents.executeJavaScript('({calls:window.__popupRuntime.saveCalls.length,home:window.__popupRuntime.config.homeLang})'), {calls: 1, home: 'popup-edit'});
    });

    await finish();
  } catch (error) { report.pageDiagnostics = pageDiagnostics; await finish(error); }
}
