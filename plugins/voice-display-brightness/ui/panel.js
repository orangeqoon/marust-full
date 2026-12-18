'use strict';

(function () {
  var PLUGIN_PREFIX = 'plugin.voice-display-brightness.';

  var els = {
    modeBadge: document.getElementById('mode-badge'),
    enabledBtn: document.getElementById('enabled-btn'),
    probeBtn: document.getElementById('probe-btn'),
    refreshBtn: document.getElementById('refresh-btn'),
    voiceStatus: document.getElementById('voice-status'),
    lastApplied: document.getElementById('last-applied'),
    permStatus: document.getElementById('perm-status'),
    modeBanner: document.getElementById('mode-banner'),
    errorBanner: document.getElementById('error-banner'),
    manualSlider: document.getElementById('manual-slider'),
    manualSliderLabel: document.getElementById('manual-slider-label'),
    manualApplyBtn: document.getElementById('manual-apply-btn'),
    manualResult: document.getElementById('manual-result'),
    settingScope: document.getElementById('setting-scope'),
    settingMin: document.getElementById('setting-min'),
    settingDedupe: document.getElementById('setting-dedupe'),
    settingMaxAge: document.getElementById('setting-max-age'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
    previewInput: document.getElementById('preview-input'),
    previewBtn: document.getElementById('preview-btn'),
    previewResult: document.getElementById('preview-result'),
    monitorsTbody: document.getElementById('monitors-tbody'),
    logsTbody: document.getElementById('logs-tbody'),
    presetButtons: Array.prototype.slice.call(document.querySelectorAll('.preset-btn'))
  };

  var state = {
    mode: 'legacy',
    enabled: true,
    canWrite: false,
    busy: false
  };

  function callPlugin(action, params) {
    return window.marust.call(PLUGIN_PREFIX + action, params || {});
  }

  function clearChildren(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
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
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleTimeString('ja-JP', { hour12: false });
  }

  function showError(msg) {
    if (!msg) {
      els.errorBanner.hidden = true;
      els.errorBanner.textContent = '';
      return;
    }
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = String(msg);
  }

  function updateWritePermissions() {
    var writeOk = state.canWrite === true;
    els.enabledBtn.disabled = !writeOk;
    els.manualApplyBtn.disabled = !writeOk || state.busy;
    els.saveSettingsBtn.disabled = !writeOk;
    els.presetButtons.forEach(function (btn) {
      btn.disabled = !writeOk || state.busy;
    });
    els.permStatus.textContent = writeOk ? '権限: 読み書き可' : '権限: 読み取り専用';
  }

  function renderState(st) {
    if (!st || st.ok === false) {
      showError((st && st.error) || '状態の取得に失敗しました');
      return;
    }

    state.mode = st.mode || 'legacy';
    state.enabled = Boolean(st.enabled);

    els.modeBadge.textContent = 'モード: ' + state.mode;
    els.modeBadge.className = 'badge ' + (
      state.mode === 'live' ? 'badge-live' : state.mode === 'shadow' ? 'badge-shadow' : 'badge-legacy'
    );

    if (state.mode === 'legacy') {
      els.modeBanner.hidden = false;
      els.modeBanner.textContent = '現在モードが legacy のため音声イベントは停止中です。「機能」画面から「音声ディスプレイ明るさ操作」を live（有効）に切り替えると声で操作できます。手動テストボタンはそのまま試せます。';
    } else if (state.mode === 'shadow') {
      els.modeBanner.hidden = false;
      els.modeBanner.textContent = '現在 shadow（ドライラン）モードです。合言葉の照合とログ記録のみ行い、実際の明るさは変更しません。';
    } else {
      els.modeBanner.hidden = true;
      els.modeBanner.textContent = '';
    }

    els.enabledBtn.textContent = state.enabled ? '音声受付: ON' : '音声受付: OFF';
    els.enabledBtn.className = state.enabled ? 'toggle-on' : 'toggle-off';
    els.enabledBtn.setAttribute('aria-pressed', state.enabled ? 'true' : 'false');

    els.voiceStatus.textContent = st.lastVoiceAt
      ? '音声入力 (voice-inlet): 最終受信 ' + formatTime(st.lastVoiceAt)
      : '音声入力 (voice-inlet): 待機中';

    els.lastApplied.textContent = typeof st.lastAppliedPercent === 'number'
      ? '直近の適用: ' + st.lastAppliedPercent + '%'
      : '直近の適用: -';

    if (st.loadError) {
      showError('設定読込エラー: ' + st.loadError);
    } else {
      showError('');
    }

    if (st.targetScope === 'primary' || st.targetScope === 'all') {
      els.settingScope.value = st.targetScope;
    }
    if (typeof st.minBrightness === 'number') {
      els.settingMin.value = String(st.minBrightness);
    }
    if (typeof st.dedupeSec === 'number') {
      els.settingDedupe.value = String(st.dedupeSec);
    }
    if (typeof st.maxUtteranceAgeSec === 'number') {
      els.settingMaxAge.value = String(st.maxUtteranceAgeSec);
    }

    renderMonitors(Array.isArray(st.monitors) ? st.monitors : []);
  }

  function renderMonitors(monitors) {
    clearChildren(els.monitorsTbody);
    if (!Array.isArray(monitors) || monitors.length === 0) {
      var emptyRow = document.createElement('tr');
      var emptyCell = el('td', 'empty-cell', '「モニター再確認」を押すと状態を取得します');
      emptyCell.colSpan = 7;
      emptyRow.appendChild(emptyCell);
      els.monitorsTbody.appendChild(emptyRow);
      return;
    }

    monitors.forEach(function (m) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', '', (m.deviceName || m.id || '-') + (m.description ? ' (' + m.description + ')' : '')));
      tr.appendChild(el('td', '', String(m.method || '-').toUpperCase()));
      tr.appendChild(el('td', '', m.primary ? '主' : '-'));
      tr.appendChild(el('td', m.supported ? 'status-ok' : 'status-muted', m.supported ? '対応' : '非対応'));
      tr.appendChild(el('td', '', m.supported ? (m.minRaw + ' .. ' + m.maxRaw) : '-'));
      tr.appendChild(el('td', '', m.supported ? (m.currentPercent + '% (raw:' + m.currentRaw + ')') : '-'));
      var note = m.updated
        ? '更新済み'
        : m.skippedReason === 'not-primary'
          ? 'メインのみ設定のため対象外'
          : m.skippedReason === 'unsupported'
            ? 'DDC/CI 非対応またはOSD側OFF'
            : (m.skippedReason || '待機');
      tr.appendChild(el('td', m.updated ? 'status-ok' : 'status-muted', note));
      els.monitorsTbody.appendChild(tr);
    });
  }

  function renderLogs(logs) {
    clearChildren(els.logsTbody);
    if (!Array.isArray(logs) || logs.length === 0) {
      var emptyRow = document.createElement('tr');
      var emptyCell = el('td', 'empty-cell', 'ログはまだありません');
      emptyCell.colSpan = 6;
      emptyRow.appendChild(emptyCell);
      els.logsTbody.appendChild(emptyRow);
      return;
    }

    logs.forEach(function (row) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', '', formatTime(row.at)));
      tr.appendChild(el('td', '', row.text || '-'));
      tr.appendChild(el('td', '', typeof row.requestedPercent === 'number' ? row.requestedPercent + '%' : '-'));
      tr.appendChild(el('td', '', typeof row.appliedPercent === 'number' ? row.appliedPercent + '%' : '-'));
      var cls = row.outcome === 'executed'
        ? 'status-ok'
        : row.outcome === 'failed' || row.outcome === 'out-of-range'
          ? 'status-err'
          : row.outcome === 'dry-run'
            ? 'status-warn'
            : 'status-muted';
      tr.appendChild(el('td', cls, row.status || row.outcome || '-'));
      tr.appendChild(el('td', '', row.message || ''));
      els.logsTbody.appendChild(tr);
    });
  }

  function refreshAll() {
    return Promise.all([
      callPlugin('getState', {}),
      callPlugin('getLogs', { limit: 30 })
    ]).then(function (results) {
      renderState(results[0]);
      if (results[1] && results[1].ok) {
        renderLogs(results[1].logs);
      }
      if (window.marust && typeof window.marust.size === 'function') {
        window.marust.size(document.documentElement.scrollHeight);
      }
    });
  }

  function applyBrightness(percent) {
    if (!state.canWrite || state.busy) return;
    state.busy = true;
    updateWritePermissions();
    els.manualResult.textContent = '明るさを ' + percent + '% に変更中…';
    callPlugin('setBrightness', { percent: percent, bypassMinGuard: false }).then(function (res) {
      state.busy = false;
      updateWritePermissions();
      if (res && res.ok) {
        els.manualResult.textContent = res.message || ('変更完了: ' + res.percent + '%');
        if (window.marust && typeof window.marust.toast === 'function') {
          window.marust.toast(els.manualResult.textContent);
        }
      } else {
        els.manualResult.textContent = '失敗: ' + ((res && (res.message || res.error)) || '変更できませんでした');
      }
      refreshAll();
    });
  }

  els.manualSlider.addEventListener('input', function () {
    els.manualSliderLabel.textContent = els.manualSlider.value + '%';
  });

  els.manualApplyBtn.addEventListener('click', function () {
    applyBrightness(Number(els.manualSlider.value));
  });

  els.presetButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var p = Number(btn.getAttribute('data-percent'));
      if (Number.isInteger(p)) {
        els.manualSlider.value = String(p);
        els.manualSliderLabel.textContent = p + '%';
        applyBrightness(p);
      }
    });
  });

  els.enabledBtn.addEventListener('click', function () {
    if (!state.canWrite) return;
    callPlugin('toggleEnabled', { enabled: !state.enabled }).then(function () {
      refreshAll();
    });
  });

  els.probeBtn.addEventListener('click', function () {
    els.probeBtn.disabled = true;
    callPlugin('probeMonitors', {}).then(function (res) {
      els.probeBtn.disabled = false;
      if (res && res.ok) {
        renderMonitors(res.monitors || []);
      } else {
        showError((res && res.error) || 'モニター確認に失敗しました');
      }
    });
  });

  els.refreshBtn.addEventListener('click', function () {
    refreshAll();
  });

  els.saveSettingsBtn.addEventListener('click', function () {
    if (!state.canWrite) return;
    var payload = {
      targetScope: els.settingScope.value === 'primary' ? 'primary' : 'all',
      minBrightness: Number(els.settingMin.value),
      dedupeSec: Number(els.settingDedupe.value),
      maxUtteranceAgeSec: Number(els.settingMaxAge.value)
    };
    callPlugin('saveSettings', payload).then(function (res) {
      if (res && res.ok) {
        if (window.marust && typeof window.marust.toast === 'function') {
          window.marust.toast('設定を保存しました');
        }
        refreshAll();
      } else {
        showError((res && res.error) || '設定の保存に失敗しました');
      }
    });
  });

  els.previewBtn.addEventListener('click', function () {
    var text = els.previewInput.value || '';
    callPlugin('parsePreview', { text: text }).then(function (res) {
      if (!res || !res.ok) {
        els.previewResult.textContent = '照合エラー: ' + ((res && res.error) || 'unknown');
        return;
      }
      if (res.matched) {
        var guardText = res.clamped ? '（下限ガードにより ' + res.effectivePercent + '% に調整）' : '';
        els.previewResult.textContent = '一致: 合言葉「' + res.phrase + '」 → ' + res.requestedPercent + '%' + guardText + ' / モード: ' + res.mode;
      } else {
        els.previewResult.textContent = '不一致 (' + res.reason + ') / 正規化: "' + (res.normalizedText || '') + '"';
      }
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
        if (name === 'modes.changed') {
          refreshAll();
          return;
        }
        if (name === 'plugin.dataChanged' && payload && payload.topic === 'voiceDisplayBrightness.updated') {
          refreshAll();
        }
      });
    }
  }

  refreshAll().then(function () {
    return callPlugin('probeMonitors', {}).then(function (res) {
      if (res && res.ok) {
        renderMonitors(res.monitors || []);
      }
    });
  });
})();
