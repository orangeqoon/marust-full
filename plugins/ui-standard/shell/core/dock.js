'use strict';
/** ドック（dockview）の組み立てと配置。 */
function NoCloseTab() {
  this._element = document.createElement('div');
  this._element.className = 'dv-default-tab';
  this._content = document.createElement('div');
  this._content.className = 'dv-default-tab-content';
  this._element.appendChild(this._content);
}
Object.defineProperty(NoCloseTab.prototype, 'element', {
  get: function () { return this._element; }
});
NoCloseTab.prototype.init = function (params) {
  var self = this;
  this._content.textContent = params.title || '';
  if (params.api && params.api.onDidTitleChange) {
    params.api.onDidTitleChange(function (ev) { self._content.textContent = ev.title || ''; });
  }
};
function panelIdFromEvent(ev) {
  if (!ev) return '';
  if (typeof ev.id === 'string') return ev.id;
  if (ev.panel && typeof ev.panel.id === 'string') return ev.panel.id;
  return '';
}
function addOne(id, position) {
  if (!dockApi || dockApi.getPanel(id)) return;
  var opt = { id: id, component: id, title: titleOf(id) };
  if (id === 'emergency' || id === 'home') opt.tabComponent = 'noclose';
  if (position) opt.position = position;
  try {
    dockApi.addPanel(opt);
  } catch (_) {
    delete opt.position;
    dockApi.addPanel(opt);
  }
}
function buildDefault() {
  // 最初はホーム。初級はホームだけ（配置は固定）。中級・上級は、右にもう少し足す。
  // そのほかのパネルは、上のメニュー（表示・ツール）から足す。
  addOne('home');
  if (uiLevel === 'advanced') addOne('destinations', { referencePanel: 'home', direction: 'right' });
  var first = dockApi && dockApi.getPanel('home');
  if (first && first.api && first.api.setActive) first.api.setActive();
  defaultPluginsDone = false;
  openDefaultPluginPanels();
}
// 題名・コメントなどの画面はプラグインのパネル（V7）。パネルが manifest の dock で名乗った段階の分だけ（順番は dockOrder）、
// 一覧が取れて、プラグインが入っているときに、既定の配置に足す（本体はプラグインの名前を知らない。計画 X・P1）。
function defaultPluginPanels() {
  return pluginPanelRows().filter(function (row) { return Array.isArray(row.dock) && row.dock.indexOf(uiLevel) !== -1; })
    .sort(function (a, b) { return (a.dockOrder - b.dockOrder) || (a.id < b.id ? -1 : 1); })
    .map(function (row) { return row.id; });
}
var defaultPluginsDone = false;
function openDefaultPluginPanels() {
  if (defaultPluginsDone || !useDefaultLayout || !dockApi || !pluginHost) return;
  var ids = defaultPluginPanels().filter(knownPanel);
  if (!ids.length) return; // 一覧がまだ無い・プラグインが切れている。次に一覧を取ったときにもう一度見る
  defaultPluginsDone = true;
  var advanced = uiLevel === 'advanced' && !!dockApi.getPanel('destinations');
  ids.forEach(function (id, i) {
    var position = advanced
      ? { referencePanel: 'destinations', direction: 'within' }
      : (i === 0 ? { referencePanel: 'home', direction: 'right' } : { referencePanel: ids[0], direction: 'within' });
    pluginHost.openAt(id, position);
  });
}
function syncToggles() {
  // 旧: 画面上部のチェックボックス一覧。今は上部メニューが開くたびに作り直すので、何もしない。
}
function dropStageHiddenPanels() {
  // signal/timer は上級専用。保存済み配置から復元されても、中級では開いたままにしない。
  if (uiLevel !== 'standard' || !dockApi) return;
  pluginPanelRows().forEach(function (row) {
    if (!row || !row.menu || ['signal', 'timer'].indexOf(row.menu.key) === -1) return;
    if (dockApi.getPanel(row.id)) closePanel(row.id);
  });
}
function refreshPluginCatalog() {
  return call('hub.getState').then(function (state) {
    catalogTries = 0;
    noteDevMode(state);
    var plugins = state && state.plugins;
    mergePanelAliases(plugins);
    if (typeof noteSiteOrder === 'function') noteSiteOrder(plugins);
    moveAliasedPanels();
    if (pluginHost && typeof pluginHost.sync === 'function') pluginHost.sync(plugins);
    dropStageHiddenPanels();
    if (typeof syncHomeSlots === 'function') syncHomeSlots();
    openDefaultPluginPanels();
    syncToggles();
  }).catch(function () {
    catalogTries += 1;
    if (catalogTries < 20) setTimeout(refreshPluginCatalog, 300);
  });
}
// やめたパネル（エンジン・配信開始・丸ストの非常停止）が古い配置に残っていたら、空のタブにならないよう外す。
// 非常停止は OBS 側のボタンがあるので、丸ストの画面には出さない（OBS のドック ?view=dock では今までどおり）。
function dropRetiredPanels() {
  ['engine-status', 'broadcast', 'emergency'].forEach(function (id) {
    var panel = dockApi && dockApi.getPanel(id);
    if (panel) dockApi.removePanel(panel);
  });
  dropDevPanels();
  moveAliasedPanels();
}
// サイトのプラグインを 1 つにまとめた（R16）ので、なくなった役目のパネルの id は、サイトのパネルの id に読み替える（1 版のあいだ）。
// 保存した配置に古い id が残っていたら、外して、サイトのパネルが無ければ開く。
var PANEL_ALIASES = {
  // 「バックアップと引っ越し」は、引っ越し（本体）とバックアップ（backup プラグイン）に分けた（V7 C5）
  'settings-export': 'migration',
  'plugin:rumble-slot:status': 'plugin:site-rumble:status',
  'plugin:sink-twitch:status': 'plugin:site-twitch:status',
  'plugin:sink-youtube:status': 'plugin:site-youtube:status',
  'plugin:slot-youtube:status': 'plugin:site-youtube:status',
  'plugin:sink-niconico:status': 'plugin:site-niconico:status',
  'plugin:slot-niconico:status': 'plugin:site-niconico:status'
  // プラグインのパネルへ移した昔のパネルの id は、そのパネルが manifest の aliases で名乗る（mergePanelAliases が足す）。
};
// 読み込んだプラグインの一覧から、読み替え表を作り足す（追加サイトを plugins/sites/ に移すたびに手で足さなくてよい）。
// パネルを持つ役目（site）の siblings（sink・slot）の古いパネル id → その役目のパネル id。
function derivePanelAliases(rows) {
  var out = {};
  (Array.isArray(rows) ? rows : []).forEach(function (row) {
    if (!row || typeof row.id !== 'string' || !Array.isArray(row.panels)) return;
    row.panels.forEach(function (p) {
      if (p && typeof p.name === 'string' && Array.isArray(p.aliases)) p.aliases.forEach(function (old) { if (typeof old === 'string' && old) out[old] = 'plugin:' + row.id + ':' + p.name; });
    });
  });
  (Array.isArray(rows) ? rows : []).forEach(function (row) {
    if (!row || typeof row.id !== 'string' || !Array.isArray(row.panels) || !row.panels.length || !Array.isArray(row.siblings)) return;
    row.siblings.forEach(function (sib) {
      if (typeof sib !== 'string' || sib === row.id) return;
      row.panels.forEach(function (p) {
        if (p && typeof p.name === 'string' && p.name) out['plugin:' + sib + ':' + p.name] = 'plugin:' + row.id + ':' + p.name;
      });
    });
  });
  return out;
}
function mergePanelAliases(rows) {
  var derived = derivePanelAliases(rows);
  Object.keys(derived).forEach(function (k) { PANEL_ALIASES[k] = derived[k]; });
}
function moveAliasedPanels() {
  Object.keys(PANEL_ALIASES).forEach(function (oldId) {
    var panel = dockApi && dockApi.getPanel(oldId);
    if (!panel) return;
    dockApi.removePanel(panel);
    var next = PANEL_ALIASES[oldId];
    if (!dockApi.getPanel(next)) {
      try { openPanel(next); } catch (_) { /* パネルの一覧がまだ無いときは、メニューから開ける */ }
    }
  });
}
function popoutRestoreDelayMs(data) {
  var list = data && data.dockview && Array.isArray(data.dockview.popoutGroups) ? data.dockview.popoutGroups : null;
  if (!list || list.length === 0) return 0;
  return Math.min(2500, list.length * 150 + 600);
}
function applyLayout(data) {
  if (!dockApi) return 0;
  if (uiLevel === 'basic') data = null; // 初級は配置を固定（保存した配置は使わない。消さない）
  suppressRestore = true;
  useDefaultLayout = !(data && data.dockview);
  var restoreDelay = 0;
  try {
    dockApi.clear();
    if (data && data.dockview) {
      restoreDelay = popoutRestoreDelayMs(data);
      dockApi.fromJSON(data.dockview);
      dropRetiredPanels();
    } else buildDefault();
  } catch (_) {
    restoreDelay = 0;
    try { dockApi.clear(); } catch (err) { /* rebuild */ }
    useDefaultLayout = true;
    buildDefault();
  }
  if (restoreDelay === 0) suppressRestore = false;
  try {
    if (!dockApi.getPanel('home')) addOne('home');
    var fixHomeLayout = function () {
      var dockEl = document.getElementById('dock');
      if (dockApi && dockEl && typeof dockApi.layout === 'function' && dockEl.clientWidth > 0 && dockEl.clientHeight > 0) {
        dockApi.layout(dockEl.clientWidth, dockEl.clientHeight);
      }
      var homeSec = typeof panelRoot === 'function' ? panelRoot('home') : null;
      if (homeSec) {
        var holder = homeSec.parentElement;
        if (holder && holder.classList && holder.classList.contains('dock-panel-root')) {
          holder.style.display = 'none';
          void holder.offsetHeight;
          holder.style.display = '';
        }
        try { homeSec.dispatchEvent(new CustomEvent('marust:panel-refresh')); } catch (_) {}
      }
    };
    fixHomeLayout();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fixHomeLayout);
    setTimeout(function () {
      fixHomeLayout();
      try {
        var hp = dockApi && dockApi.getPanel('home');
        var grp = hp && hp.group;
        var peers = grp && Array.isArray(grp.panels) ? grp.panels : [];
        if (hp && grp && grp.activePanel === hp && peers.length > 1) {
          var other = peers.find(function (p) { return p && p.id !== 'home'; });
          if (other && other.api && typeof other.api.setActive === 'function') {
            other.api.setActive();
            requestAnimationFrame(function () {
              if (hp.api && typeof hp.api.setActive === 'function') hp.api.setActive();
              fixHomeLayout();
            });
          }
        }
      } catch (_) {}
    }, 150);
  } catch (_) { /* layout best effort */ }
  try { dockApi.updateOptions({ disableDnd: uiLevel === 'basic' }); } catch (_) { /* 古い dockview では何もしない */ }
  syncToggles();
  refreshPluginCatalog();
  return restoreDelay;
}
// 並べ方の見本（V9）を当てる。見本はパネルの id と置き場所だけのデータ。入っていないパネルは飛ばす。
// 見本が置けるパネルは本体が決めた一覧だけ（host/core/data-plugins.js）。金庫の警告と非常停止は枠に固定で、並べ方では動かない。
function applyLayoutPreset(preset) {
  if (!dockApi || uiLevel === 'basic' || !preset || !Array.isArray(preset.placements)) return;
  var items = preset.placements.filter(function (p) { return p && typeof p.panel === 'string' && knownPanel(p.panel); });
  if (!items.length) return;
  suppressRestore = true;
  var placed = {};
  var first = '';
  var chain = Promise.resolve();
  try { dockApi.clear(); } catch (_) { /* 空にできなければ、そのまま足す */ }
  useDefaultLayout = false;
  items.forEach(function (p) {
    // 前のパネルが置かれてから次を置く（プラグインのパネルは置くのが非同期）
    chain = chain.then(function () {
      var position;
      if (first) {
        position = placed[p.beside]
          ? { referencePanel: p.beside, direction: p.direction || 'right' }
          : { referencePanel: first, direction: 'right' };
      }
      placed[p.panel] = true;
      if (!first) first = p.panel;
      if (p.panel.indexOf('plugin:') === 0 && pluginHost) return pluginHost.openAt(p.panel, position);
      addOne(p.panel, position);
      return null;
    });
  });
  chain.catch(function () {
    try { dockApi.clear(); } catch (err) { /* 作り直す */ }
    useDefaultLayout = true;
    buildDefault();
  }).then(function () {
    suppressRestore = false;
    syncToggles();
  });
}
function mountDock() {
  var el = document.getElementById('dock');
  if (!window.dockview || typeof window.dockview.createDockview !== 'function' || !el) {
    document.body.classList.add('narrow');
    return;
  }
  document.body.classList.add('docked');
  dockApi = window.dockview.createDockview(el, {
    className: 'dockview-theme-github-dark-spaced',
    // ポップアウト窓との間でもタブをドラッグできる方式。
    // Dockviewが同じポップアウト窓のドロップ位置を左右・上下の分割として処理する。
    dndStrategy: 'html5',
    createRightHeaderActionComponent: function (group) {
      var el = document.createElement('div');
      el.className = 'dock-actions-right';
      var refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'dock-icon-btn';
      refreshBtn.title = STR.uiDockRefresh1;
      refreshBtn.setAttribute('aria-label', STR.uiDockRefresh2);
      refreshBtn.textContent = '↻';
      refreshBtn.addEventListener('click', function () {
        var panel = group && group.activePanel;
        var panelId = panel && typeof panel.id === 'string' ? panel.id : '';
        var parsed = pluginHost && typeof pluginHost.parsePanelId === 'function'
          ? pluginHost.parsePanelId(panelId) : null;
        var pluginId = parsed && typeof parsed.pluginId === 'string' ? parsed.pluginId : '';
        refreshBtn.disabled = true;
        refreshBtn.textContent = '…';
        var api = hubApi();
        var reload = pluginId && api && typeof api.call === 'function'
          ? Promise.resolve(api.call('plugin.reload', { id: pluginId }))
          : Promise.resolve({ ok: true });
        reload.then(function () {
          if (pluginId && pluginHost && typeof pluginHost.reloadPlugin === 'function') pluginHost.reloadPlugin(pluginId);
        }).catch(function () {
          if (pluginId && pluginHost && typeof pluginHost.reloadPlugin === 'function') pluginHost.reloadPlugin(pluginId);
        }).finally(function () {
          refreshBtn.disabled = false;
          refreshBtn.textContent = '↻';
        });
      });
      el.appendChild(refreshBtn);
      function addPopoutToggle(symbol, label, action) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dock-icon-btn dock-popout-only';
        btn.setAttribute('aria-pressed', 'false');
        function paint(enabled) {
          var text = label + (enabled ? '：オン' : '：オフ');
          btn.textContent = symbol + (enabled ? ' ON' : ' OFF');
          btn.title = text;
          btn.setAttribute('aria-label', text);
          btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        }
        function getBridge() {
          var owner = btn.ownerDocument && btn.ownerDocument.defaultView;
          return owner && owner.marustPopout;
        }
        function sync() {
          var bridge = getBridge();
          if (!bridge || typeof bridge.toggle !== 'function') return;
          Promise.resolve(bridge.toggle('state')).then(function (state) {
            if (state && state.ok) paint(state[action] === true);
          }).catch(function () {});
        }
        function rememberState(owner, bridge) {
          if (!popoutControlState || !owner || !bridge || typeof bridge.toggle !== 'function') return;
          Promise.resolve(bridge.toggle('state')).then(function (state) {
            if (state && state.ok) popoutControlState.remember(owner, state);
          }).catch(function () {});
        }
        paint(false);
        btn.addEventListener('mouseenter', sync);
        btn.addEventListener('focus', sync);
        btn.addEventListener('click', function () {
          var owner = btn.ownerDocument && btn.ownerDocument.defaultView;
          var bridge = getBridge();
          if (!bridge || typeof bridge.toggle !== 'function') {
            btn.title = label + '：使用できません。丸ストの再起動が必要な場合があります。';
            if (typeof window.alert === 'function') window.alert(btn.title);
            return;
          }
          btn.disabled = true;
          Promise.resolve(bridge.toggle(action)).then(function (result) {
            if (result && result.ok) {
              paint(result.enabled === true);
              rememberState(owner, bridge);
            } else if (typeof window.alert === 'function') window.alert(label + 'を切り替えられませんでした。');
          }).catch(function () { if (typeof window.alert === 'function') window.alert(label + 'を切り替えられませんでした。'); }).finally(function () { btn.disabled = false; });
        });
        if (typeof queueMicrotask === 'function') {
          queueMicrotask(function () {
            var owner = btn.ownerDocument && btn.ownerDocument.defaultView;
            var ready = popoutControlState && owner ? popoutControlState.ready(owner) : null;
            Promise.resolve(ready).then(sync);
          });
        }
        el.appendChild(btn);
      }
      addPopoutToggle('📌', '常に手前に表示', 'pin');
      addPopoutToggle('◐', '半透明', 'ghost');
      var popBtn = document.createElement('button');
      popBtn.type = 'button';
      popBtn.className = 'dock-icon-btn';
      popBtn.title = STR.uiDock3;
      popBtn.setAttribute('aria-label', STR.uiDock4);
      popBtn.textContent = '↗';
      popBtn.addEventListener('click', function () {
        try {
          var loc = group.api.location;
          if (loc && loc.type === 'popout') group.api.moveTo({ position: 'right' });
          else dockApi.addPopoutGroup(group.activePanel || group, { popoutUrl: '/ui/popout.html' });
        } catch (_) { /* 分けられない構成では何もしない */ }
      });
      el.appendChild(popBtn);
      return { element: el, init: function () {}, dispose: function () {} };
    },
    createComponent: function (options) {
      var section = knownPanel(options.name) ? panelRoot(options.name) : null;
      var holder = document.createElement('div');
      holder.className = 'dock-panel-root';
      if (section) holder.appendChild(section);
      return {
        element: holder,
        init: function () {},
        dispose: function () {
          var bin = document.getElementById('panel-bin');
          if (bin && section) bin.appendChild(section);
        }
      };
    },
    createTabComponent: function (options) {
      if (options.name === 'noclose') return new NoCloseTab();
      return undefined;
    }
  });
  pluginHost = createPluginHost({ api: hubApi(), dockview: dockApi, decorate: decoratePluginPanel, toast: PLUGIN_HOST_UI.toast, confirm: PLUGIN_HOST_UI.confirm, confirmFanout: PLUGIN_HOST_UI.confirmFanout, parentAction: PLUGIN_HOST_UI.parentAction });
  // 本体と分離窓でテーマの色・文字の設定を共有する。
  var marustPopoutWindows = [];
  var popoutControlState = typeof createPopoutControlState === 'function' ? createPopoutControlState(window.localStorage) : null;
  var popupTabActivation = typeof createPopoutTabActivation === 'function' ? createPopoutTabActivation({ dockview: dockApi }) : null;
  var popupTabBindings = new Map();
  function popoutControlKey(event) {
    try {
      var group = (event && event.group) || (event && event.id && typeof dockApi.getGroup === 'function' ? dockApi.getGroup(event.id) : null);
      var panels = group && Array.isArray(group.panels) ? group.panels : null;
      if (panels && panels.length > 0) {
        var ids = panels.map(function (p) { return p && p.id; }).filter(Boolean).sort();
        if (ids.length > 0) return ids.join('|');
      }
    } catch (_) { /* fall back to group id */ }
    return event && event.id ? String(event.id) : '';
  }
  function syncPopoutTheme(target) {
    try {
      target.document.documentElement.style.cssText = document.documentElement.style.cssText;
      target.document.body.classList.add('marust-popout');
    } catch (_) { /* 閉じた窓 */ }
  }
  window.marustAttachPopout = function (target) {
    if (!target) return;
    if (marustPopoutWindows.indexOf(target) === -1) marustPopoutWindows.push(target);
    if (popupTabActivation && !popupTabBindings.has(target)) popupTabBindings.set(target, popupTabActivation.attach(target));
    syncPopoutTheme(target);
    if (pluginHost && typeof pluginHost.attachWindow === 'function') pluginHost.attachWindow(target);
  };
  document.addEventListener('marust:theme-applied', function () { marustPopoutWindows.forEach(syncPopoutTheme); });
  // Dockviewのポップアウトはiframeを別Windowへ移す。移動後も同じ
  // plugin-hostのAPI・権限・イベント経路を使えるよう、受信窓だけ追加する。
  if (dockApi && pluginHost && typeof pluginHost.attachWindow === 'function' && dockApi.onDidAddPopoutGroup) {
    var popoutMessageWindows = {};
    var popoutResize = createPopoutResize({ dockview: dockApi });
    window.addEventListener('pagehide', function (event) { if (!event.persisted) popoutResize.dispose(); });
    dockApi.onDidAddPopoutGroup(function (event) {
      if (event && event.window) {
        if (event.id) popoutMessageWindows[event.id] = event.window;
        var controlKey = popoutControlKey(event);
        if (popoutControlState && controlKey) {
          popoutControlState.attach(event.window, controlKey);
          Promise.resolve(popoutControlState.ready(event.window)).then(function () {
            try {
              var doc = event.window.document;
              if (!doc || event.window.closed) return;
              var buttons = doc.querySelectorAll('.dock-popout-only');
              for (var i = 0; i < buttons.length; i += 1) buttons[i].dispatchEvent(new Event('focus'));
            } catch (_) { /* closed window */ }
          });
        }
        window.marustAttachPopout(event.window);
        popoutResize.attach(event.window);
      }
    });
    if (dockApi.onDidRemovePopoutGroup && typeof pluginHost.detachWindow === 'function') {
      dockApi.onDidRemovePopoutGroup(function (event) {
        if (!event) return;
        // ウィンドウが閉じた後は event.window が null のことがある。
        var oldWindow = event.window || (event.id && popoutMessageWindows[event.id]);
        if (oldWindow) {
          if (popupTabBindings.has(oldWindow)) { popupTabBindings.get(oldWindow)(); popupTabBindings.delete(oldWindow); }
          popoutResize.detach(oldWindow);
          pluginHost.detachWindow(oldWindow);
          var index = marustPopoutWindows.indexOf(oldWindow);
          if (index !== -1) marustPopoutWindows.splice(index, 1);
        }
        if (event.id) delete popoutMessageWindows[event.id];
      });
    }
  }
  window.addEventListener('pagehide', function (event) {
    if (event && event.persisted) return;
    popupTabBindings.forEach(function (dispose) { dispose(); });
    popupTabBindings.clear();
  });
  watchTabDragOut();
  if (hubApi() && typeof hubApi().subscribe === 'function') {
    hubApi().subscribe(function (msg) { if (msg && msg.name === 'modes.changed') refreshPluginCatalog(); });
  }
  dockApi.onDidRemovePanel(function () {
    if (suppressRestore) return;
    syncToggles();
  });
  mountMenubar();
  loadUiLevel().then(function () {
    // 起動時の配置: 名前つき（last）に実ドックがあればそれを使う。
    // 空の同梱「標準」（builtin / dockview 無し）なら、レベルごとの最後の並び（getLevel）を試し、無ければ buildDefault。
    // レベル切替直後は従来どおり getLevel を優先。メニュー「標準の配置に戻す」は resetLayout のまま（ここは通らない）。
    var switched = false;
    try {
      switched = window.sessionStorage.getItem(LEVEL_SWITCH_KEY) === '1';
      window.sessionStorage.removeItem(LEVEL_SWITCH_KEY);
    } catch (_) { switched = false; }
    function hasDock(res) {
      return !!(res && res.ok === true && res.data && res.data.dockview);
    }
    function tryLevel() {
      if (uiLevel === 'basic') return Promise.resolve(null);
      return call('layout.getLevel', { level: uiLevel }).catch(function () { return null; });
    }
    var first = switched && uiLevel !== 'basic' ? tryLevel() : Promise.resolve(null);
    return first.then(function (got) {
      if (hasDock(got)) return got;
      return refreshLayouts('').then(function (last) {
        return call('layout.get', { name: last || STR.uiMenubar29 });
      }).then(function (named) {
        // 実ファイルの配置（builtin ではない）だけ採用。同梱「標準」や dockview 無しはレベル配置へ。
        if (hasDock(named) && named.builtin !== true) return named;
        return tryLevel().then(function (lvl) {
          if (hasDock(lvl)) return lvl;
          return null;
        });
      });
    });
  }).then(function (res) {
    return applyLayout(res && res.ok && res.data && res.data.dockview ? res.data : null);
  }).catch(function () { return applyLayout(null); }).then(function (restoreDelay) {
    if (restoreDelay > 0) {
      setTimeout(function () {
        suppressRestore = false;
        if (typeof watchLevelLayoutPersist === 'function') watchLevelLayoutPersist();
      }, restoreDelay);
    } else if (typeof watchLevelLayoutPersist === 'function') {
      watchLevelLayoutPersist();
    }
    maybeOpenSetup(); // 配置の読み込みに失敗しても、初回の案内は出す
  });
}
function mountSoloPlugin(solo, id) {
  if (PANEL_ALIASES[id]) id = PANEL_ALIASES[id]; // 古い別ウィンドウのリンク（?panel=plugin:sink-twitch:status）もサイトのパネルへ
  var soloDock = {
    createComponent: null,
    updateOptions: function (next) {
      if (next && typeof next.createComponent === 'function') soloDock.createComponent = next.createComponent;
    },
    getPanel: function () { return null; },
    addPanel: function (opt) {
      var view = typeof soloDock.createComponent === 'function'
        ? soloDock.createComponent({ id: opt.id, name: opt.component, title: opt.title, params: opt.params })
        : null;
      if (view && view.element) solo.appendChild(view.element);
      if (view && typeof view.init === 'function') view.init({ params: opt.params, title: opt.title });
      return { id: opt.id, view: view };
    },
    onDidRemovePanel: function () {}
  };
  createPluginHost({ api: hubApi(), dockview: soloDock, toast: PLUGIN_HOST_UI.toast, confirm: PLUGIN_HOST_UI.confirm, confirmFanout: PLUGIN_HOST_UI.confirmFanout, parentAction: PLUGIN_HOST_UI.parentAction }).open(id);
}

function isPopoutGroup(group) {
  var loc = group && group.api && group.api.location;
  return !!(loc && loc.type === 'popout');
}

function panelLiveWindow(panel) {
  var el = panel && panel.view && panel.view.content && panel.view.content.element;
  var win = el && el.ownerDocument && el.ownerDocument.defaultView;
  return win && !win.closed ? win : null;
}

function mainWindowPosition() {
  if (!dockApi) return null;
  if (dockApi.activeGroup && !isPopoutGroup(dockApi.activeGroup)) return null;
  var groups = Array.isArray(dockApi.groups) ? dockApi.groups : [];
  for (var i = 0; i < groups.length; i += 1) {
    var g = groups[i];
    if (!g || isPopoutGroup(g)) continue;
    var ref = g.activePanel || (Array.isArray(g.panels) && g.panels[0]);
    if (ref && ref.id) return { referencePanel: ref.id, direction: 'within' };
  }
  var home = dockApi.getPanel('home');
  if (home && !isPopoutGroup(home.group)) return { referencePanel: 'home', direction: 'within' };
  return null;
}

// パネルを開く・閉じる（メニュー・ホーム・案内が使う）。
function openPanel(id) {
  if (PANEL_ALIASES[id]) id = PANEL_ALIASES[id]; // なくなった役目のパネル id（home.js の「枠の設定を開く」など）はサイトのパネルへ
  if (!dockApi) return;
  var existing = dockApi.getPanel(id);
  if (existing) {
    if (isPopoutGroup(existing.group)) {
      var win = panelLiveWindow(existing);
      if (win && win !== window) {
        if (existing.api && existing.api.setActive) existing.api.setActive();
        try { win.focus(); } catch (_) { /* フォーカスできない環境は無視 */ }
        return;
      }
      // 閉じた／実体の無い popout に残っていた場合はメイン窓へ開き直す
      try { dockApi.removePanel(existing); } catch (_) { /* remove best effort */ }
    } else {
      if (existing.api && existing.api.setActive) existing.api.setActive();
      return;
    }
  }
  var pos = mainWindowPosition();
  if (id.indexOf('plugin:') === 0 && pluginHost) {
    if (pos && typeof pluginHost.openAt === 'function') pluginHost.openAt(id, pos);
    else pluginHost.open(id);
    return;
  }
  addOne(id, pos);
  var made = dockApi.getPanel(id);
  if (made && made.api && made.api.setActive) made.api.setActive();
}

function closePanel(id) {
  if (!dockApi || id === 'emergency') return;
  if (id.indexOf('plugin:') === 0 && pluginHost) {
    pluginHost.close(id);
    return;
  }
  var panel = dockApi.getPanel(id);
  if (panel) dockApi.removePanel(panel);
}

function togglePanel(id) {
  if (dockApi && dockApi.getPanel(id)) closePanel(id);
  else openPanel(id);
}
