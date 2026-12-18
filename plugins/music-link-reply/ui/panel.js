'use strict';

(function () {
  var PREFIX = 'plugin.music-link-reply.';
  var els = {
    modeBadge: document.getElementById('mode-badge'),
    enabledBtn: document.getElementById('enabled-btn'),
    refreshBtn: document.getElementById('refresh-btn'),
    indexStatus: document.getElementById('index-status'),
    permStatus: document.getElementById('perm-status'),
    modeBanner: document.getElementById('mode-banner'),
    errorBanner: document.getElementById('error-banner'),
    npBox: document.getElementById('np-box'),
    previewInput: document.getElementById('preview-input'),
    previewBtn: document.getElementById('preview-btn'),
    previewResult: document.getElementById('preview-result'),
    settingCommands: document.getElementById('setting-commands'),
    settingTemplate: document.getElementById('setting-template'),
    settingScope: document.getElementById('setting-scope'),
    settingCooldown: document.getElementById('setting-cooldown'),
    settingPaused: document.getElementById('setting-paused'),
    settingNoLink: document.getElementById('setting-nolink'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
    logsTbody: document.getElementById('logs-tbody')
  };

  var state = { mode: 'legacy', enabled: true, canWrite: false };

  function callPlugin(action, params) {
    return window.marust.call(PREFIX + action, params || {});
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
    els.saveSettingsBtn.disabled = !ok;
    els.permStatus.textContent = ok ? '権限: 読み書き可' : '権限: 読み取り専用';
  }

  function renderNowPlaying(np) {
    clearChildren(els.npBox);
    if (!np || !np.active || !np.track) {
      els.npBox.textContent = '現在再生中の曲はありません（MusicBee / MediaMonkey 5 待機中）';
      return;
    }
    var t = np.track;
    var lookup = np.lookup || {};
    var entry = lookup.entry || {};
    els.npBox.appendChild(el('div', '', '[' + (t.player || '-') + ' / ' + (t.state || '-') + '] ' + (t.artist || '') + ' - ' + (t.title || '')));
    els.npBox.appendChild(el('div', 'status-muted', 'ファイル名: ' + (t.fileName || '(未出力)')));
    if (lookup.found && entry.url) {
      els.npBox.appendChild(el('div', 'status-ok', '一致 (' + lookup.reason + ' / ' + (entry.source || '') + '): ' + entry.url));
    } else {
      els.npBox.appendChild(el('div', 'status-warn', 'リンク未解決 (' + (lookup.reason || 'not-found') + ')'));
    }
  }

  function renderLogs(logs) {
    clearChildren(els.logsTbody);
    if (!Array.isArray(logs) || logs.length === 0) {
      var emptyRow = document.createElement('tr');
      var cell = el('td', 'empty-cell', '応答履歴はまだありません');
      cell.colSpan = 6;
      emptyRow.appendChild(cell);
      els.logsTbody.appendChild(emptyRow);
      return;
    }
    logs.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', '', formatTime(row.at)));
      tr.appendChild(el('td', '', row.site || '-'));
      tr.appendChild(el('td', '', row.author || '-'));
      tr.appendChild(el('td', '', row.command || '-'));
      var cls = row.outcome === 'sent' ? 'status-ok' : row.outcome === 'dry-run' ? 'status-warn' : row.outcome === 'failed' ? 'status-err' : 'status-muted';
      tr.appendChild(el('td', cls, row.outcome || '-'));
      tr.appendChild(el('td', '', row.reply || row.reason || ''));
      els.logsTbody.appendChild(tr);
    });
  }

  function renderState(st) {
    if (!st || st.ok === false) {
      showError((st && st.error) || '状態の取得に失敗しました');
      return;
    }
    showError('');
    state.mode = st.mode || 'legacy';
    var settings = st.settings || {};
    state.enabled = Boolean(settings.enabled);

    els.modeBadge.textContent = 'モード: ' + state.mode;
    els.modeBadge.className = 'badge ' + (state.mode === 'live' ? 'badge-live' : state.mode === 'shadow' ? 'badge-shadow' : 'badge-legacy');

    if (state.mode === 'legacy') {
      els.modeBanner.hidden = false;
      els.modeBanner.textContent = '現在モードが legacy のためコメント応答は停止中です。「機能」画面から live に切り替えると有効になります。';
    } else if (state.mode === 'shadow') {
      els.modeBanner.hidden = false;
      els.modeBanner.textContent = '現在 shadow（ドライラン）モードです。実際のコメント投稿はせずログのみ記録します。';
    } else {
      els.modeBanner.hidden = true;
    }

    els.enabledBtn.textContent = state.enabled ? '応答: ON' : '応答: OFF';
    els.enabledBtn.className = state.enabled ? 'toggle-on' : 'toggle-off';
    els.enabledBtn.setAttribute('aria-pressed', state.enabled ? 'true' : 'false');

    var idx = st.linksIndex || {};
    var stats = idx.stats || {};
    els.indexStatus.textContent = idx.available
      ? 'リンク台帳: 解決済み ' + (stats.status_resolved || 0) + ' / 全 ' + (stats.total_mp3 || 0) + ' 曲'
      : 'リンク台帳: 未生成';

    if (Array.isArray(settings.commands)) els.settingCommands.value = settings.commands.join(', ');
    if (typeof settings.replyTemplate === 'string') els.settingTemplate.value = settings.replyTemplate;
    if (els.settingScope) els.settingScope.value = settings.replyScope === 'origin' ? 'origin' : 'all';
    if (typeof settings.cooldownSec === 'number') els.settingCooldown.value = String(settings.cooldownSec);
    els.settingPaused.value = settings.allowPaused ? 'true' : 'false';
    els.settingNoLink.value = settings.noLinkMode === 'title-only' ? 'title-only' : 'silent';

    renderNowPlaying(st.nowPlaying);
    renderLogs(st.logs);
  }

  function refreshAll() {
    return callPlugin('getState', {}).then(renderState).catch(function (err) {
      showError(err && err.message ? err.message : String(err));
    });
  }

  els.refreshBtn.addEventListener('click', refreshAll);

  els.enabledBtn.addEventListener('click', function () {
    callPlugin('toggleEnabled', { enabled: !state.enabled }).then(function (res) {
      if (res && res.ok) refreshAll();
      else showError((res && res.error) || '切替に失敗しました');
    });
  });

  els.saveSettingsBtn.addEventListener('click', function () {
    var payload = {
      commands: els.settingCommands.value,
      replyTemplate: els.settingTemplate.value,
      replyScope: els.settingScope ? els.settingScope.value : 'all',
      cooldownSec: Number(els.settingCooldown.value),
      allowPaused: els.settingPaused.value === 'true',
      noLinkMode: els.settingNoLink.value
    };
    callPlugin('saveSettings', payload).then(function (res) {
      if (res && res.ok) {
        if (window.marust && typeof window.marust.toast === 'function') window.marust.toast('設定を保存しました');
        refreshAll();
      } else {
        showError((res && res.error) || '保存に失敗しました');
      }
    });
  });

  els.previewBtn.addEventListener('click', function () {
    callPlugin('previewCommand', { text: els.previewInput.value || '' }).then(function (res) {
      if (!res || !res.ok) {
        els.previewResult.textContent = 'エラー: ' + ((res && res.error) || 'unknown');
        return;
      }
      if (!res.matched) {
        els.previewResult.textContent = '不一致（登録コマンドの先頭一致のみ反応します）';
        return;
      }
      els.previewResult.textContent = res.reply
        ? '一致 [' + res.command + '] → 返信予定: ' + res.reply
        : '一致 [' + res.command + ']（現在再生中の曲またはリンクがありません）';
    });
  });

  if (window.marust) {
    state.canWrite = Boolean(window.marust.can && window.marust.can().write);
    updateWritePermissions();
    if (typeof window.marust.onPerm === 'function') {
      window.marust.onPerm(function (p) {
        state.canWrite = Boolean(p && p.write);
        updateWritePermissions();
      });
    }
    if (typeof window.marust.onEvent === 'function') {
      window.marust.onEvent(function (name, payload) {
        if (name === 'modes.changed' || (name === 'plugin.dataChanged' && payload && payload.topic === 'musicLinkReply.updated')) {
          refreshAll();
        }
      });
    }
  }

  refreshAll();
})();
