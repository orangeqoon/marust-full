'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const out = path.join(root, 'work/easy-add-delete-20261112');
if (!fs.existsSync(out)) fs.mkdirSync(out, { recursive: true });

app.setPath('userData', path.join(out, 'render-user-data'));
app.disableHardwareAcceleration();

let win;
const deadline = setTimeout(() => {
  console.error('TIMEOUT easy-add-delete render smoke');
  app.exit(1);
}, 25000);

app.whenReady().then(async () => {
  try {
    win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 800,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        offscreen: true,
        backgroundThrottling: false
      }
    });

    win.webContents.on('console-message', (event, level, message, line, sourceId) => {
      console.log('RENDERER LOG:', message);
    });

    const templateHtml = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/template.html'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/hub.css'), 'utf8');
    const stringsJs = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/strings.js'), 'utf8');
    const stateJs = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/core/state.js'), 'utf8');
    const utilJs = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/core/util.js'), 'utf8');
    const destinationsJs = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/panels/destinations.js'), 'utf8');
    const homeJs = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/panels/home.js'), 'utf8');
    const siteAddJs = fs.readFileSync(path.join(root, 'plugins/ui-standard/shell/panels/site-add.js'), 'utf8');

    // Extract site-add section from template.html
    const siteAddStart = templateHtml.indexOf('<section class="card" data-panel="site-add">');
    const siteAddEnd = templateHtml.indexOf('</section>', siteAddStart) + '</section>'.length;
    const siteAddSection = templateHtml.slice(siteAddStart, siteAddEnd);

    // Extract destinations section from template.html
    const destStart = templateHtml.indexOf('<section class="card" id="engine-panel" data-panel="destinations">');
    const destEnd = destStart !== -1 ? templateHtml.indexOf('</section>', destStart) + '</section>'.length : -1;
    const destSection = destStart !== -1 && destEnd !== -1 ? templateHtml.slice(destStart, destEnd) : '';

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <style>
    ${css}
    body { background: #10141d; color: #f0f4f8; font-family: sans-serif; padding: 20px; }
  </style>
</head>
<body>
  <div id="panel-source">
    ${siteAddSection}
    ${destSection}
  </div>
</body>
</html>`;

    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

    const runnerJs = `(async function() {
      try {
        ${stringsJs}

        // Setup mock environment
        var requests = [];
        var targets = [
          { id: '1', site: 'twitcasting', destinationId: 'twitcasting-1', name: 'ツイキャス', state: 'live', enabled: true, keyTail: '123' },
          { id: 'main', site: 'youtube', destinationId: 'obs-main', name: 'メイン出力', main: true, state: 'stopped', enabled: true }
        ];
        var pluginsState = [
          { id: 'site-youtube', site: { id: 'youtube', name: 'YouTube', tier: 'core' }, audience: 'public', visible: true, stability: 'stable' },
          { id: 'site-twitcasting', site: { id: 'twitcasting', name: 'ツイキャス', tier: 'extra', ingest: [] }, audience: 'public', visible: true, stability: 'stable' },
          { id: 'site-picarto', site: { id: 'picarto', name: 'Picarto', tier: 'extra', ingest: [{ url: 'rtmp://live.picarto.tv/live' }] }, audience: 'public', visible: true, stability: 'experimental' }
        ];

        window.STR = STR;
        window.can = { write: true };
        window.siteLabel = function(s) { return { youtube: 'YouTube', twitcasting: 'ツイキャス', picarto: 'Picarto' }[s] || s; };
        window.SITE_ORDER = ['youtube', 'twitcasting', 'picarto'];
        window.panels = {};
        window.registerPanel = function(id, init) { window.panels[id] = init; };
        window.panelRoot = function(id) { return document.querySelector('[data-panel="' + id + '"]'); };
        window.panelWindow = function() { return { confirm: function() { return true; }, alert: function() {} }; };
        window.confirm = function() { return true; };
        window.alert = function() {};
        window.panelDocument = function() { return document; };
        window.levelAtLeast = function() { return true; };
        window.isSimpleHome = function() { return false; };
        window.notePermissions = function() {};
        window.noteSiteOrder = function() {};
        window.activePanel = 'home';
        window.openPanel = function(id) {
          window.activePanel = id;
          var pHome = panelRoot('home');
          var pSiteAdd = panelRoot('site-add');
          var pDest = panelRoot('destinations');
          if (pHome) pHome.hidden = (id !== 'home');
          if (pSiteAdd) pSiteAdd.hidden = (id !== 'site-add');
          if (pDest) pDest.hidden = (id !== 'destinations');
        };
        window.mk = function(tag, cls, text, attrs) {
          var e = document.createElement(tag);
          if (cls) e.className = cls;
          if (text != null) e.textContent = text;
          Object.keys(attrs || {}).forEach(function(k) { e.setAttribute(k, attrs[k]); });
          return e;
        };

        var uiSettings = { showExperimental: false };
        var mockCall = async function(method, params) {
          requests.push({ method: method, params: params });
          if (method === 'hub.getState') {
            return {
              clientId: 'local-window',
              permissions: ['read', 'write'],
              plugins: pluginsState,
              engineStatus: { connected: true }
            };
          }
          if (method === 'modes.list') {
            return { ok: true, plugins: pluginsState };
          }
          if (method === 'engine.listTargets') {
            return JSON.parse(JSON.stringify(targets));
          }
          if (method === 'ui.getSettings') {
            return { ok: true, showExperimental: uiSettings.showExperimental };
          }
          if (method === 'ui.setSettings') {
            Object.assign(uiSettings, params);
            return { ok: true };
          }
          if (method === 'obs.getConnection') {
            return { ok: true, control: true };
          }
          if (method === 'engine.stop') {
            var hit = targets.find(t => String(t.id) === String(params.id));
            if (hit) hit.state = 'stopped';
            return { ok: true };
          }
          if (method === 'engine.remove') {
            targets = targets.filter(t => String(t.id) !== String(params.id));
            return { ok: true };
          }
          if (method === 'engine.unlink') {
            return { ok: true };
          }
          if (method === 'engine.create') {
            var newId = String(Date.now());
            targets.push({
              id: newId,
              name: params.name,
              server: params.server,
              state: 'stopped',
              enabled: false
            });
            return { ok: true };
          }
          if (method === 'engine.link') {
            var hit = targets.find(t => String(t.id) === String(params.targetId));
            if (hit) {
              hit.site = params.site;
              hit.destinationId = params.destinationId;
            }
            return { ok: true };
          }
          if (method === 'engine.setEnabled') {
            var hit = targets.find(t => String(t.id) === String(params.id));
            if (hit) hit.enabled = params.enabled;
            return { ok: true };
          }
          if (method === 'sites.setAutoSlot') {
            return { ok: true };
          }
          if (method === 'features.list') return { ok: true, features: [] };
          if (method === 'features.sets') return { ok: true, sets: [] };
          if (method === 'destination.setMain') return { ok: true };
          if (method === 'destination.list') return { ok: true, destinations: [] };
          if (method === 'broadcast.status') return { ok: true, mode: 'live', destinations: [] };
          if (method === '__pushTestTarget') { targets.push(params); return { ok: true }; }
          if (method === '__setTargets') { targets = params; return { ok: true }; }
          return { ok: true };
        };

        window.marustApi = {
          call: mockCall,
          subscribe: function() { return function() {}; }
        };

        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
          get: function() { return document.body; },
          configurable: true
        });

        ${stateJs}
        ${utilJs}
        ${destinationsJs}
        ${homeJs}
        ${siteAddJs}

        window.setSmokeUiLevel = function(lvl) {
          uiLevel = lvl;
          document.body.setAttribute('data-ui-level', lvl);
        };

        console.log('SMOKE: init panels');
        // Initialize panels
        window.panels['home']();
        window.panels['site-add']();
        if (window.panels['destinations']) window.panels['destinations']();

        var pHome = panelRoot('home');
        if (pHome) {
          Object.defineProperty(pHome, 'offsetParent', { get: function() { return document.body; }, configurable: true });
        }
        var ev = new CustomEvent('marust:panel-refresh');
        if (pHome) pHome.dispatchEvent(ev);

        // Wait a tick for initial loads to settle
        await new Promise(r => setTimeout(r, 400));
        console.log('SMOKE: step 1 start');

        // 先にホーム画面（YouTube に [＋ 追加]、ツイキャス詳細に [止めてから削除]）の状態を確認して撮影
        window.openPanel('home');
        var tcTrPreview = document.querySelector('[data-home-detail="twitcasting"]');
        if (!tcTrPreview) throw Error('step2-failed: twitcasting detail tr not found before navigation');
        tcTrPreview.open = true;
        tcTrPreview.scrollIntoView({ block: 'center' });
        window.__homeReadyForShot = true;
        return { phase: 'home-ready' };
      } catch (err) {
        return { ok: false, error: String(err && err.stack ? err.stack : err) };
      }
    })()`;

    const prepResult = await win.webContents.executeJavaScript(runnerJs);
    if (prepResult && prepResult.ok === false) {
      throw new Error(prepResult.error || 'home-ready failed');
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    const homeShot = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, 'easy-add-delete-home-smoke.png'), homeShot.toPNG());

    const runnerStep2Js = `(async function() {
      try {
        var requests = [];
        var origCall = window.marustApi.call;
        window.marustApi.call = async function(method, params) {
          requests.push({ method: method, params: params });
          return origCall(method, params);
        };
        var siteSel = document.getElementById('site-add-site');
        var pHome = panelRoot('home');
        if (!pHome) throw Error('home root missing');

        // 1. ホームで未登録サイト（youtube 0件）に [＋ 追加] ボタンが出ること、クリックすると site-add が開いてそのサイトが選ばれること
        var ytAddBtn = document.querySelector('[data-home-add-site="youtube"]');
        if (!ytAddBtn) {
          throw Error('step1-failed: YouTube inline add button not found');
        }
        ytAddBtn.click();
        await new Promise(r => setTimeout(r, 150));
        if (window.activePanel !== 'site-add') throw Error('step1-failed: activePanel is not site-add');
        if (siteSel.value !== 'youtube') throw Error('step1-failed: site-add-site value is not youtube: ' + siteSel.value);
        console.log('SMOKE: step 1 passed');

        // 2. ホームで配信中/再接続中のサイト（twitcasting）の詳細内に「止めてから削除」ボタンが出て、押すと stop -> remove -> unlink
        window.openPanel('home');
        console.log('SMOKE: step 2 start');
        var tcTr = document.querySelector('[data-home-detail="twitcasting"]');
        if (!tcTr) throw Error('step2-failed: twitcasting detail tr not found');
        tcTr.hidden = false;
        var removeBtn = tcTr.querySelector('[data-act="remove"]');
        if (!removeBtn) throw Error('step2-failed: remove button not found');
        if (removeBtn.textContent !== '止めてから削除' || !removeBtn.classList.contains('danger')) {
          throw Error('step2-failed: remove button text or class wrong: ' + removeBtn.textContent);
        }
        var reqStart2 = requests.length;
        removeBtn.click();
        for (var waitCount = 0; waitCount < 30; waitCount++) {
          if (requests.slice(reqStart2).some(r => r.method === 'engine.unlink' && r.params.destinationId === 'twitcasting-1')) break;
          await new Promise(r => setTimeout(r, 100));
        }
        var step2Reqs = requests.slice(reqStart2);
        var hasStop = step2Reqs.some(r => r.method === 'engine.stop' && r.params.id === '1');
        var hasRemove = step2Reqs.some(r => r.method === 'engine.remove' && r.params.id === '1');
        var hasUnlink = step2Reqs.some(r => r.method === 'engine.unlink' && r.params.destinationId === 'twitcasting-1');
        if (!hasStop || !hasRemove || !hasUnlink) {
          throw Error('step2-failed: stop/remove/unlink not called properly: ' + JSON.stringify(step2Reqs));
        }
        console.log('SMOKE: step 2 passed');

        // 3. site-add で twitcasting を選んだとき、空の送り先セレクト (#site-add-ingest-wrap) が隠れること
        window.openPanel('site-add');
        siteSel.value = 'twitcasting';
        siteSel.dispatchEvent(new Event('change'));
        await new Promise(r => setTimeout(r, 50));
        var ingestWrap = document.getElementById('site-add-ingest-wrap');
        if (!ingestWrap.hidden) throw Error('step3-failed: ingestWrap is not hidden for twitcasting');

        // Picarto (hasPreset) を選ぶと表示されることも確認
        var expEl = document.getElementById('site-add-experimental');
        expEl.checked = true;
        expEl.dispatchEvent(new Event('change'));
        await new Promise(r => setTimeout(r, 150));
        siteSel.value = 'picarto';
        siteSel.dispatchEvent(new Event('change'));
        await new Promise(r => setTimeout(r, 50));
        if (ingestWrap.hidden) throw Error('step3-failed: ingestWrap should be visible for picarto: siteSel=' + siteSel.value);

        // 4. site-add で reconnecting な既存登録がある場合に [今あるツイキャスを消す（やり直し用）] が stop -> remove -> unlink まで行うことを検証
        await origCall('__pushTestTarget', { id: '99', site: 'twitcasting', destinationId: 'twitcasting-99', name: 'ツイキャス', state: 'reconnecting', enabled: true });
        siteSel.value = 'twitcasting';
        siteSel.dispatchEvent(new Event('change'));
        await new Promise(r => setTimeout(r, 120));
        var existingBox = document.getElementById('site-add-existing');
        if (existingBox.hidden) throw Error('step4-failed: existingBox is hidden with existing target');
        var delExistingBtn = existingBox.querySelector('button');
        if (!delExistingBtn || !delExistingBtn.textContent.includes('消す（やり直し用）')) {
          throw Error('step4-failed: delete existing button not found');
        }
        var reqStart4 = requests.length;
        delExistingBtn.click();
        for (var w4 = 0; w4 < 30; w4++) {
          if (requests.slice(reqStart4).some(r => r.method === 'engine.unlink' && r.params.destinationId === 'twitcasting-99') && existingBox.hidden) break;
          await new Promise(r => setTimeout(r, 100));
        }
        var step4Reqs = requests.slice(reqStart4);
        if (!step4Reqs.some(r => r.method === 'engine.stop' && r.params.id === '99') ||
            !step4Reqs.some(r => r.method === 'engine.remove' && r.params.id === '99') ||
            !step4Reqs.some(r => r.method === 'engine.unlink' && r.params.destinationId === 'twitcasting-99')) {
          throw Error('step4-failed: reconnecting delete in site-add did not run stop->remove->unlink: ' + JSON.stringify(step4Reqs));
        }
        if (!existingBox.hidden) throw Error('step4-failed: existingBox not hidden after deletion');

        // 5. site-add で https:// や不正URLを貼るとエラー、正しい rtmp:// とキーで追加すると create -> link -> setEnabled(true)
        var serverEl = document.getElementById('site-add-server');
        var keyEl = document.getElementById('site-add-key');
        var runBtn = document.getElementById('site-add-run');
        var statusEl = document.getElementById('site-add-status');
        var afterBox = document.getElementById('site-add-after');

        serverEl.value = 'https://twitcasting.tv/streamer';
        keyEl.value = 'secret123';
        runBtn.click();
        await new Promise(r => setTimeout(r, 50));
        if (!statusEl.textContent.includes('rtmp://')) {
          throw Error('step5-failed: scheme error message not shown: ' + statusEl.textContent);
        }

        serverEl.value = 'invalid-url';
        keyEl.value = 'secret123';
        runBtn.click();
        await new Promise(r => setTimeout(r, 50));
        if (!statusEl.textContent.includes('rtmp://')) {
          throw Error('step5-failed: invalid server url message not shown: ' + statusEl.textContent);
        }

        serverEl.value = 'rtmp://live.example.com/app';
        keyEl.value = 'secret123';
        runBtn.click();
        await new Promise(r => setTimeout(r, 300));

        var created = requests.find(r => r.method === 'engine.create' && r.params.server === 'rtmp://live.example.com/app');
        var linked = requests.find(r => r.method === 'engine.link' && r.params.site === 'twitcasting');
        var enabled = requests.find(r => r.method === 'engine.setEnabled' && r.params.enabled === true);
        if (!created || !linked || !enabled) {
          throw Error('step5-failed: create/link/setEnabled not called properly: ' + JSON.stringify(requests.slice(-6)));
        }
        if (!statusEl.classList.contains('apply-ok')) throw Error('step5-failed: status missing apply-ok class');
        if (afterBox.hidden) throw Error('step5-failed: afterBox is hidden after success');
        var homeJumpBtn = afterBox.querySelector('button');
        if (!homeJumpBtn || !homeJumpBtn.textContent.includes('ホームを開く')) {
          throw Error('step5-failed: home jump button not found');
        }

        // 6. Home with 3 unlinked ツイキャス targets (1 enabled w/ keyTail: '••••3829', 2 stopped-disabled keyTail: null)
        console.log('SMOKE: step 6 start');
        window.openPanel('home');
        if (typeof window.setSmokeUiLevel === 'function') {
          window.setSmokeUiLevel('advanced');
        }
        var tcTargets = [
          { id: 'tc-1', site: '', destinationId: '', name: 'ツイキャス', state: 'stopped', enabled: true, keyTail: '••••3829' },
          { id: 'tc-2', site: '', destinationId: '', name: 'ツイキャス', state: 'stopped', enabled: false, keyTail: null },
          { id: 'tc-3', site: '', destinationId: '', name: 'ツイキャス', state: 'stopped', enabled: false, keyTail: null },
          { id: 'main', site: '', destinationId: 'obs-main', name: 'メイン出力', main: true, state: 'stopped', enabled: true }
        ];
        await origCall('__setTargets', tcTargets);
        pHome.dispatchEvent(new CustomEvent('marust:panel-refresh'));
        await new Promise(r => setTimeout(r, 400));

        var editClutter = document.querySelectorAll('#home-site-buttons .site-btn-edit');
        if (editClutter.length !== 0) throw Error('step6-failed: expected zero .site-btn-edit clutter under tiles, got: ' + editClutter.length);

        var homeModeBtn = document.getElementById('home-btn-mode');
        var homeAddBtn = document.getElementById('home-btn-add');
        if (!homeModeBtn || !homeModeBtn.textContent.includes('通常操作中')) {
          throw Error('step6-failed: missing #home-btn-mode button or wrong label: ' + (homeModeBtn && homeModeBtn.textContent));
        }
        if (!homeAddBtn || !homeAddBtn.textContent.includes('サイトを足す')) {
          throw Error('step6-failed: missing #home-btn-add button');
        }

        var sitesDrawer = document.querySelector('#home-sites details.home-sites-drawer');
        if (!sitesDrawer || sitesDrawer.open) {
          throw Error('step6-failed: expected #home-sites details.home-sites-drawer to start collapsed');
        }

        // Option A persistent 2-column master-detail right inspector is ALREADY visible on load
        var masterCol = document.querySelector('.home-master-detail .home-master');
        var inlineEditor = document.getElementById('home-inline-editor');
        if (!masterCol || !inlineEditor || inlineEditor.hidden) {
          throw Error('step6-failed: Option A persistent right inspector is missing or hidden on load');
        }
        var masterRect = masterCol.getBoundingClientRect();
        var inlineRect = inlineEditor.getBoundingClientRect();
        if (!(inlineRect.left > masterRect.left + 100 && inlineRect.width >= 280)) {
          throw Error('step6-failed: expected 2-column side-by-side Option A layout, got master=' + JSON.stringify(masterRect) + ' inline=' + JSON.stringify(inlineRect));
        }

        var siteBtns = document.querySelectorAll('#home-site-buttons .site-btn');
        var tcBtns = Array.from(siteBtns).filter(function (b) {
          return b && b.textContent.includes('ツイキャス');
        });
        if (tcBtns.length !== 3) throw Error('step6-failed: expected 3 tc tiles in #home-site-buttons, got: ' + tcBtns.length);
        if (!tcBtns.some(function (b) { return b.textContent.includes('••••3829'); })) {
          throw Error('step6-failed: expected duplicate tc tile to surface keyTail ••••3829');
        }

        // Clicking corner inspect button switches right inspector without toggling edit mode
        var cornerBtns = document.querySelectorAll('#home-site-buttons .site-btn-corner');
        if (cornerBtns.length < 4) throw Error('step6-failed: expected corner inspect buttons on tiles, got: ' + cornerBtns.length);
        var mainCorner = document.querySelector('[data-stream-inspect="main"]');
        if (!mainCorner) throw Error('step6-failed: missing corner inspect button for main');
        mainCorner.click();
        await new Promise(r => setTimeout(r, 120));
        if (!homeModeBtn.textContent.includes('通常操作中')) {
          throw Error('step6-failed: corner inspect click should keep normal operation label: ' + homeModeBtn.textContent);
        }
        if (!inlineEditor.textContent.includes('メイン出力')) {
          throw Error('step6-failed: right inspector did not switch to メイン出力 via corner inspect');
        }

        // Clicking one of the disabled tc tiles switches right inspector back to ツイキャス (NOT blocking #home-modal)
        var disabledTile = tcBtns.find(function (b) {
          return b.textContent.includes('未設定');
        }) || tcBtns[1];
        disabledTile.click();
        await new Promise(r => setTimeout(r, 150));

        var modal = document.getElementById('home-modal');
        if (modal && !modal.hidden) throw Error('step6-failed: advanced mode should not open blocking #home-modal');
        if (!inlineEditor || inlineEditor.hidden) throw Error('step6-failed: #home-inline-editor is not open after clicking disabled tc tile');

        var inlineKeyboxes = inlineEditor.querySelectorAll('.home-keybox');
        if (inlineKeyboxes.length !== 3) throw Error('step6-failed: expected 3 keyboxes in inline editor, got ' + inlineKeyboxes.length);
        if (window.getComputedStyle(inlineKeyboxes[0]).display === 'none') {
          throw Error('step6-failed: inline editor keybox should start open for immediate editing');
        }

        var editorText = inlineEditor.textContent;
        if (!editorText.includes('••••3829') || !editorText.includes('キー: 未設定')) {
          throw Error('step6-failed: inline editor missing key tails: ' + editorText);
        }

        var cleanEmptyBtn = inlineEditor.querySelector('[data-act="remove-empty-site"]');
        if (!cleanEmptyBtn || !cleanEmptyBtn.textContent.includes('重複（2 件）を消す')) {
          throw Error('step6-failed: cleanEmptyBtn missing or wrong text: ' + (cleanEmptyBtn && cleanEmptyBtn.textContent));
        }

        return { ok: true, phase: 'inline-cleanup-ready' };
      } catch (err) {
        return { ok: false, error: String(err && err.stack ? err.stack : err) };
      }
    })()`;

    const result = await win.webContents.executeJavaScript(runnerStep2Js);
    if (!result || !result.ok) {
      throw new Error(result ? result.error : 'unknown runner error');
    }

    await new Promise(resolve => setTimeout(resolve, 200));
    const modalShot = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, 'easy-add-delete-modal-cleanup-smoke.png'), modalShot.toPNG());

    const runnerStep3Js = `(async function() {
      try {
        var inlineEditor = document.getElementById('home-inline-editor');
        var cleanEmptyBtn = inlineEditor.querySelector('[data-act="remove-empty-site"]');
        if (!cleanEmptyBtn) throw Error('step6-cleanup-failed: cleanEmptyBtn not found');
        cleanEmptyBtn.click();
        await new Promise(r => setTimeout(r, 400));

        var remainingSiteBtns = document.querySelectorAll('#home-site-buttons .site-btn');
        var remainingTcBtns = Array.from(remainingSiteBtns).filter(function (b) {
          return b && b.textContent.includes('ツイキャス');
        });
        if (remainingTcBtns.length !== 1) {
          throw Error('step6-cleanup-failed: expected exactly 1 tc button remaining, got: ' + remainingTcBtns.length);
        }

        // Clicking +サイトを足す opens quick add picker inline inside #home-inline-editor
        var homeAddBtn = document.getElementById('home-btn-add');
        homeAddBtn.click();
        await new Promise(r => setTimeout(r, 150));
        var addCards = inlineEditor.querySelectorAll('.home-add-grid .home-add-card');
        if (!addCards.length || !inlineEditor.querySelector('[data-add-site="__custom__"]')) {
          throw Error('step6-failed: inline quick-add picker cards missing after #home-btn-add click');
        }

        // Toggle edit mode on -> off keeps Option A right inspector open cleanly and updates button text
        var homeModeBtn = document.getElementById('home-btn-mode');
        homeModeBtn.click();
        await new Promise(r => setTimeout(r, 100));
        if (!homeModeBtn.textContent.includes('編集中')) {
          throw Error('step6-failed: #home-btn-mode missing 編集中 label after click: ' + homeModeBtn.textContent);
        }
        homeModeBtn.click();
        await new Promise(r => setTimeout(r, 100));
        if (!homeModeBtn.textContent.includes('通常操作中')) {
          throw Error('step6-failed: #home-btn-mode missing 通常操作中 label after second click: ' + homeModeBtn.textContent);
        }
        if (inlineEditor.hidden) throw Error('step6-failed: Option A persistent #home-inline-editor should remain visible');

        // Test destinations panel + サイトを足す & marust:open-site-editor
        window.openPanel('destinations');
        var destRoot = panelRoot('destinations');
        if (destRoot) {
          destRoot.dispatchEvent(new CustomEvent('marust:panel-refresh'));
          await new Promise(r => setTimeout(r, 150));
          var destAdd = destRoot.querySelector('#stream-btn-add');
          if (!destAdd || !destAdd.textContent.includes('サイトを足す')) {
            throw Error('step6-failed: missing #stream-btn-add in destinations toolbar');
          }
          destAdd.click();
          await new Promise(r => setTimeout(r, 150));
          if (window.activePanel !== 'home') throw Error('step6-failed: destinations add did not switch activePanel to home');
          if (!inlineEditor || inlineEditor.hidden || !inlineEditor.querySelector('.home-add-grid')) {
            throw Error('step6-failed: #home-inline-editor add picker not opened from destinations');
          }
          document.getElementById('home-inline-close').click();
        }
        console.log('SMOKE: step 6 passed');
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err && err.stack ? err.stack : err) };
      }
    })()`;

    const result3 = await win.webContents.executeJavaScript(runnerStep3Js);
    if (!result3 || !result3.ok) {
      throw new Error(result3 ? result3.error : 'unknown runnerStep3 error');
    }

    await new Promise(resolve => setTimeout(resolve, 200));
    const screenshot = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, 'easy-add-delete-smoke.png'), screenshot.toPNG());
    fs.writeFileSync(path.join(out, 'render-result.json'), JSON.stringify({ ok: true, timestamp: new Date().toISOString() }, null, 2));

    console.log('PASS easy-add-delete render smoke test (Electron)');
    clearTimeout(deadline);
    win.destroy();
    app.exit(0);
  } catch (err) {
    console.error('FAIL easy-add-delete render smoke: ' + (err && err.stack ? err.stack : err));
    clearTimeout(deadline);
    if (win) win.destroy();
    app.exit(1);
  }
});
