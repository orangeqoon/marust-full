'use strict';

(function () {
  var PREFIX = 'plugin.raid-auto-comment.';
  var els = {
    modeBadge: document.getElementById('mode-badge'),
    enabledBtn: document.getElementById('enabled-btn'),
    reconnectBtn: document.getElementById('reconnect-btn'),
    refreshBtn: document.getElementById('refresh-btn'),
    eventsubStatus: document.getElementById('eventsub-status'),
    permStatus: document.getElementById('perm-status'),
    modeBanner: document.getElementById('mode-banner'),
    errorBanner: document.getElementById('error-banner'),
    settingTemplate: document.getElementById('setting-template'),
    settingUseAi: document.getElementById('setting-use-ai'),
    settingMinViewers: document.getElementById('setting-min-viewers'),
    settingCooldown: document.getElementById('setting-cooldown'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
    testLogin: document.getElementById('test-login'),
    testViewers: document.getElementById('test-viewers'),
    testBtn: document.getElementById('test-btn'),
    testResult: document.getElementById('test-result'),
    logsTbody: document.getElementById('logs-tbody')
  };

  var state = { mode: 'legacy', enabled: true, canWrite: true };
  var seq = 0;
  var pendingCalls = new Map();

  function callPlugin(action, params) {
    if (window.marust && typeof window.marust.call === 'function') {
      return window.marust.call(PREFIX + action, params || {});
    }
    return new Promise(function (resolve, reject) {
      seq += 1;
      var id = String(seq);
      var timer = setTimeout(function () {
        pendingCalls.delete(id);
        reject(new Error('timeout'));
      }, 15000);
      pendingCalls.set(id, { resolve: resolve, reject: reject, timer: timer });
      parent.postMessage({
        type: 'marust:call',
        id: id,
        method: PREFIX + action,
        params: params || {}
      }, location.origin);
    });
  }

  function clearChildren(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTime(iso) {
    if (!iso) return '-';
    var d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString('ja-JP', { hour12: false });
  }

  function showError(msg) {
    els.errorBanner.hidden = !msg;
    els.errorBanner.textContent = msg ? String(msg) : '';
  }

  function updateWritePermissions() {
    var ok = state.canWrite === true;
    els.enabledBtn.disabled = !ok;
    els.reconnectBtn.disabled = !ok;
    els.saveSettingsBtn.disabled = !ok;
    els.testBtn.disabled = !ok;
    els.permStatus.textContent = ok ? '権限: 読み書き可' : '権限: 読み取り専用';
  }

  function renderLogs(logs) {
    clearChildren(els.logsTbody);
    if (!Array.isArray(logs) || logs.length === 0) {
      var emptyRow = document.createElement('tr');
      var cell = el('td', 'empty-cell', '履歴はまだありません');
      cell.colSpan = 5;
      emptyRow.appendChild(cell);
      els.logsTbody.appendChild(emptyRow);
      return;
    }
    logs.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', '', formatTime(row.at)));
      tr.appendChild(el('td', '', row.raider || '-'));
      tr.appendChild(el('td', '', row.viewers != null ? String(row.viewers) : '-'));
      var cls = row.outcome === 'sent' ? 'status-ok' : row.outcome === 'dry-run' ? 'status-warn' : row.outcome === 'failed' ? 'status-err' : 'status-muted';
      tr.appendChild(el('td', cls, row.outcome || '-'));
      tr.appendChild(el('td', '', row.reply || row.reason || ''));
      els.logsTbody.appendChild(tr);
    });
  }

  function applyState(res) {
    if (!res || !res.ok) {
      showError((res && res.error) || '状態の取得に失敗しました');
      return;
    }
    showError('');
    state.mode = res.mode || 'legacy';
    var s = res.settings || {};
    state.enabled = s.enabled !== false;

    els.modeBadge.textContent = 'モード: ' + state.mode;
    els.modeBadge.className = 'badge badge-' + (state.mode === 'live' || state.mode === 'shadow' ? state.mode : 'legacy');
    els.modeBanner.hidden = state.mode === 'live';
    els.modeBanner.textContent = state.mode === 'live'
      ? ''
      : '現在モードは ' + state.mode + ' です。Twitch EventSub 接続と実コメント送信には live モードが必要です。';

    els.enabledBtn.textContent = state.enabled ? '自動返信: ON' : '自動返信: OFF';
    els.enabledBtn.className = state.enabled ? 'toggle-on' : 'toggle-off';
    els.enabledBtn.setAttribute('aria-pressed', state.enabled ? 'true' : 'false');

    var es = res.eventSub || {};
    els.eventsubStatus.textContent = 'EventSub: ' + (es.state || 'idle') + (es.lastError ? ' (' + es.lastError + ')' : '');

    if (typeof s.template === 'string') els.settingTemplate.value = s.template;
    if (els.settingUseAi) els.settingUseAi.value = s.useAi === false ? 'false' : 'true';
    if (s.minViewers != null) els.settingMinViewers.value = String(s.minViewers);
    if (s.cooldownSec != null) els.settingCooldown.value = String(s.cooldownSec);

    renderLogs(res.logs);
  }

  function refresh() {
    return callPlugin('getState').then(applyState).catch(function (err) {
      showError(err && err.message ? err.message : String(err));
    });
  }

  els.refreshBtn.addEventListener('click', refresh);

  els.enabledBtn.addEventListener('click', function () {
    callPlugin('toggleEnabled', { enabled: !state.enabled }).then(function () { return refresh(); });
  });

  els.reconnectBtn.addEventListener('click', function () {
    callPlugin('reconnect', {}).then(function () { return refresh(); });
  });

  els.saveSettingsBtn.addEventListener('click', function () {
    callPlugin('saveSettings', {
      template: els.settingTemplate.value,
      useAi: els.settingUseAi ? els.settingUseAi.value === 'true' : true,
      minViewers: Number(els.settingMinViewers.value),
      cooldownSec: Number(els.settingCooldown.value)
    }).then(function (res) {
      if (!res || !res.ok) showError((res && res.error) || '保存に失敗しました');
      return refresh();
    });
  });

  els.testBtn.addEventListener('click', function () {
    callPlugin('testRaidComment', {
      login: els.testLogin.value,
      viewers: Number(els.testViewers.value),
      dryRun: true
    }).then(function (res) {
      if (res && res.ok) {
        els.testResult.textContent = 'ドライラン送信OK: ' + (res.reply || '');
      } else {
        els.testResult.textContent = '失敗: ' + ((res && res.error) || 'unknown');
      }
      return refresh();
    });
  });

  function init() {
    window.addEventListener('message', function (event) {
      var msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'marust:event') {
        refresh();
        return;
      }
      if (msg.type !== 'marust:result') return;
      var entry = pendingCalls.get(String(msg.id));
      if (!entry) return;
      pendingCalls.delete(String(msg.id));
      clearTimeout(entry.timer);
      entry.resolve(msg.result);
    });

    if (window.marust && typeof window.marust.getInfo === 'function') {
      window.marust.getInfo().then(function (info) {
        state.canWrite = !!(info && info.canWrite);
        updateWritePermissions();
      }).catch(function () {});
    } else {
      updateWritePermissions();
    }
    if (window.marust && typeof window.marust.on === 'function') {
      window.marust.on('raidAutoComment.updated', function () { refresh(); });
    }
    refresh();
  }

  init();
})();
