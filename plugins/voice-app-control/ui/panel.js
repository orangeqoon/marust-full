'use strict';

(function () {
  var ALLOWED_KINDS = {
    app_start: ['exe', 'bat', 'shortcut', 'url', 'store_app'],
    app_stop: ['exe', 'process'],
    media_play: ['media_app'],
    media_pause: ['media_app'],
    media_next: ['media_app'],
    media_prev: ['media_app']
  };

  var ACTION_LABELS = {
    app_start: 'アプリ起動',
    app_stop: 'アプリ終了',
    media_play: 'メディア再生',
    media_pause: 'メディア一時停止',
    media_next: '次の曲',
    media_prev: '前の曲'
  };

  var KIND_LABELS = {
    exe: '実行ファイル (.exe)',
    bat: 'バッチ (.bat / .cmd)',
    shortcut: 'ショートカット (.lnk)',
    url: 'Web URL (http/https)',
    store_app: 'Store アプリ (AUMID)',
    process: 'プロセス名',
    media_app: 'メディアアプリ (SMTC)'
  };

  var PRESETS = {
    ivcam_start: {
      name: 'iVCam 起動',
      phrases: ['キッチンカメラ付けて', 'キッチンカメラ起動'],
      actionType: 'app_start',
      kind: 'exe',
      path: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
      args: [],
      workingDir: '',
      processName: 'iVCam',
      appId: '',
      skipIfRunning: true,
      stopWaitMs: 3000
    },
    ivcam_stop: {
      name: 'iVCam 終了',
      phrases: ['キッチンカメラ消して', 'キッチンカメラ終了'],
      actionType: 'app_stop',
      kind: 'exe',
      path: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
      args: [],
      workingDir: '',
      processName: 'iVCam',
      appId: '',
      skipIfRunning: true,
      stopWaitMs: 3000
    },
    mediamonkey_play: {
      name: 'MediaMonkey 再生',
      phrases: ['MediaMonkey再生', 'メディアモンキー再生'],
      actionType: 'media_play',
      kind: 'media_app',
      path: '',
      args: [],
      workingDir: '',
      processName: 'MediaMonkey',
      appId: 'MediaMonkey.exe',
      skipIfRunning: true,
      stopWaitMs: 3000
    },
    mediamonkey_pause: {
      name: 'MediaMonkey 一時停止',
      phrases: ['MediaMonkey停止', 'メディアモンキー停止', 'MediaMonkey一時停止'],
      actionType: 'media_pause',
      kind: 'media_app',
      path: '',
      args: [],
      workingDir: '',
      processName: 'MediaMonkey',
      appId: 'MediaMonkey.exe',
      skipIfRunning: true,
      stopWaitMs: 3000
    },
    musicbee_play: {
      name: 'MusicBee 再生',
      phrases: ['MusicBee再生', 'ミュージックビー再生', 'ミュージックB再生'],
      actionType: 'media_play',
      kind: 'media_app',
      path: '',
      args: [],
      workingDir: '',
      processName: 'MusicBee',
      appId: 'MusicBee.exe',
      skipIfRunning: true,
      stopWaitMs: 3000
    },
    musicbee_pause: {
      name: 'MusicBee 一時停止',
      phrases: ['MusicBee停止', 'ミュージックビー停止', 'ミュージックB停止', 'MusicBee一時停止'],
      actionType: 'media_pause',
      kind: 'media_app',
      path: '',
      args: [],
      workingDir: '',
      processName: 'MusicBee',
      appId: 'MusicBee.exe',
      skipIfRunning: true,
      stopWaitMs: 3000
    },
    open_url: {
      name: 'URL を開く',
      phrases: ['ページを開いて'],
      actionType: 'app_start',
      kind: 'url',
      path: 'https://example.com',
      args: [],
      workingDir: '',
      processName: '',
      appId: '',
      skipIfRunning: false,
      stopWaitMs: 3000
    },
    run_bat: {
      name: '.bat 実行',
      phrases: ['スクリプト実行'],
      actionType: 'app_start',
      kind: 'bat',
      path: 'C:\\Tools\\sample.bat',
      args: [],
      workingDir: '',
      processName: '',
      appId: '',
      skipIfRunning: false,
      stopWaitMs: 3000
    }
  };

  var state = {
    pluginState: null,
    commands: [],
    statusById: {},
    logs: [],
    editingId: null,
    panelActive: true,
    pendingRefresh: false,
    smtcBannerMessage: '',
    refreshInFlight: null,
    refreshQueuedMode: null
  };

  var els = {
    modeBadge: document.getElementById('mode-badge'),
    globalEnabledBtn: document.getElementById('global-enabled-btn'),
    detectBtn: document.getElementById('detect-btn'),
    refreshBtn: document.getElementById('refresh-btn'),
    inletStatus: document.getElementById('inlet-status'),
    permStatus: document.getElementById('perm-status'),
    loadErrorBanner: document.getElementById('load-error-banner'),
    smtcHintBanner: document.getElementById('smtc-hint-banner'),
    addCmdBtn: document.getElementById('add-cmd-btn'),
    searchInput: document.getElementById('search-input'),
    settingDedupeSec: document.getElementById('setting-dedupe-sec'),
    settingMaxAgeSec: document.getElementById('setting-max-age-sec'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
    phraseTestInput: document.getElementById('phrase-test-input'),
    phraseTestBtn: document.getElementById('phrase-test-btn'),
    phraseTestResult: document.getElementById('phrase-test-result'),
    editorPanel: document.getElementById('editor-panel'),
    editorTitle: document.getElementById('editor-title'),
    presetSelect: document.getElementById('preset-select'),
    editName: document.getElementById('edit-name'),
    editEnabled: document.getElementById('edit-enabled'),
    editPhrases: document.getElementById('edit-phrases'),
    editActionType: document.getElementById('edit-action-type'),
    editTargetKind: document.getElementById('edit-target-kind'),
    rowTargetPath: document.getElementById('row-target-path'),
    editTargetPath: document.getElementById('edit-target-path'),
    rowTargetArgs: document.getElementById('row-target-args'),
    editTargetArgs: document.getElementById('edit-target-args'),
    rowTargetWorkdir: document.getElementById('row-target-workdir'),
    editTargetWorkdir: document.getElementById('edit-target-workdir'),
    rowTargetProcess: document.getElementById('row-target-process'),
    editTargetProcess: document.getElementById('edit-target-process'),
    rowTargetAppid: document.getElementById('row-target-appid'),
    editTargetAppid: document.getElementById('edit-target-appid'),
    rowSkipRunning: document.getElementById('row-skip-running'),
    editSkipRunning: document.getElementById('edit-skip-running'),
    rowStopWait: document.getElementById('row-stop-wait'),
    editStopWait: document.getElementById('edit-stop-wait'),
    editorError: document.getElementById('editor-error'),
    saveCmdBtn: document.getElementById('save-cmd-btn'),
    cancelCmdBtn: document.getElementById('cancel-cmd-btn'),
    commandsCount: document.getElementById('commands-count'),
    commandsTbody: document.getElementById('commands-tbody'),
    commandsEmpty: document.getElementById('commands-empty'),
    csvFilePath: document.getElementById('csv-file-path'),
    csvImportBtn: document.getElementById('csv-import-btn'),
    csvText: document.getElementById('csv-text'),
    csvResult: document.getElementById('csv-result'),
    refreshLogsBtn: document.getElementById('refresh-logs-btn'),
    logsTbody: document.getElementById('logs-tbody'),
    logsEmpty: document.getElementById('logs-empty')
  };

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function callAction(action, params) {
    return window.marust.call('plugin.voice-app-control.' + action, params || {});
  }

  function canWrite() {
    return !!(window.marust && typeof window.marust.can === 'function' && window.marust.can().write === true);
  }

  function isVisible() {
    return !document.hidden && document.visibilityState !== 'hidden' && state.panelActive !== false;
  }

  function showToast(text) {
    if (window.marust && typeof window.marust.toast === 'function') {
      window.marust.toast(String(text || ''));
    }
  }

  function formatTime(isoStr) {
    if (!isoStr) return '-';
    var d = new Date(isoStr);
    if (isNaN(d.getTime())) return String(isoStr);
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var ss = String(d.getSeconds()).padStart(2, '0');
    return hh + ':' + mm + ':' + ss;
  }

  function parsePhrases(raw) {
    return String(raw || '')
      .split(/[\r\n,、]+/)
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
  }

  function parseArgs(raw) {
    var input = String(raw || '').trim();
    if (!input) return [];
    var out = [];
    var cur = '';
    var quote = '';
    for (var i = 0; i < input.length; i += 1) {
      var ch = input.charAt(i);
      if (quote) {
        if (ch === quote) {
          quote = '';
        } else {
          cur += ch;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (cur) {
          out.push(cur);
          cur = '';
        }
        continue;
      }
      cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  }

  function formatArgs(args) {
    if (!Array.isArray(args) || args.length === 0) return '';
    return args.map(function (item) {
      var s = String(item);
      return /\s/.test(s) ? '"' + s + '"' : s;
    }).join(' ');
  }

  function applyWritePermissions() {
    var writable = canWrite();
    var controls = [
      els.globalEnabledBtn,
      els.addCmdBtn,
      els.saveSettingsBtn,
      els.saveCmdBtn,
      els.csvImportBtn
    ];
    controls.forEach(function (node) {
      if (node) node.disabled = !writable;
    });

    if (els.commandsTbody) {
      var rowControls = els.commandsTbody.querySelectorAll('.cmd-enabled-toggle, .btn-test, .btn-edit, .btn-delete');
      Array.prototype.forEach.call(rowControls, function (node) {
        node.disabled = !writable;
      });
    }

    if (els.permStatus) {
      els.permStatus.textContent = writable ? '' : '読み取り専用（変更権限がありません）';
    }
  }

  function renderHeader() {
    var st = state.pluginState || {};
    var mode = st.mode || 'legacy';
    var enabled = st.enabled === true;

    if (els.modeBadge) {
      els.modeBadge.textContent = 'モード: ' + mode;
      els.modeBadge.className = 'badge ' + (
        mode === 'live' ? 'badge-live' : mode === 'shadow' ? 'badge-shadow' : 'badge-legacy'
      );
    }

    if (els.globalEnabledBtn) {
      els.globalEnabledBtn.textContent = enabled ? '全体: ON' : '全体: OFF';
      els.globalEnabledBtn.className = enabled ? 'toggle-on' : 'toggle-off';
      els.globalEnabledBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    }

    if (els.inletStatus) {
      var parts = ['voice-inlet: ' + (st.lastVoiceAt ? '最終受信 ' + formatTime(st.lastVoiceAt) : '受信待ち')];
      if (st.lastVoiceSource) parts.push('元: ' + st.lastVoiceSource);
      if (st.lastExecutionAt) parts.push('最終実行: ' + formatTime(st.lastExecutionAt));
      els.inletStatus.textContent = parts.join(' / ');
    }

    if (
      els.settingDedupeSec &&
      st.dedupeSec !== undefined &&
      document.activeElement !== els.settingDedupeSec
    ) {
      els.settingDedupeSec.value = String(st.dedupeSec);
    }
    if (
      els.settingMaxAgeSec &&
      st.maxUtteranceAgeSec !== undefined &&
      document.activeElement !== els.settingMaxAgeSec
    ) {
      els.settingMaxAgeSec.value = String(st.maxUtteranceAgeSec);
    }

    var loadError = st.loadError || '';
    if (els.loadErrorBanner) {
      els.loadErrorBanner.hidden = !loadError;
      els.loadErrorBanner.textContent = loadError ? '設定読み込み警告: ' + loadError : '';
    }

    renderSmtcBanner();
  }

  function renderSmtcBanner() {
    if (!els.smtcHintBanner) return;
    var missingSmtc = state.commands.some(function (cmd) {
      if (!cmd || !cmd.target || cmd.target.kind !== 'media_app') return false;
      var status = state.statusById[cmd.id];
      return status && status.running === true && status.smtcFound === false;
    });

    if (state.smtcBannerMessage) {
      els.smtcHintBanner.hidden = false;
      els.smtcHintBanner.textContent = state.smtcBannerMessage;
    } else if (missingSmtc) {
      els.smtcHintBanner.hidden = false;
      els.smtcHintBanner.textContent =
        'SMTC ヒント: 起動中のメディアプレイヤーで SMTC セッションが見つかりません。MusicBee 利用時は mb_MediaControl 等の SMTC 対応プラグインを有効化してください。';
    } else {
      els.smtcHintBanner.hidden = true;
      els.smtcHintBanner.textContent = '';
    }
  }

  function describeTarget(cmd) {
    var t = (cmd && cmd.target) || {};
    var kind = t.kind || '';
    var parts = [];
    if (kind) parts.push(kind);
    if (kind === 'url' || kind === 'exe' || kind === 'bat' || kind === 'shortcut') {
      if (t.path) parts.push(t.path);
      else if (t.processName) parts.push(t.processName);
    } else if (kind === 'store_app' || kind === 'media_app') {
      if (t.appId) parts.push(t.appId);
      else if (t.processName) parts.push(t.processName);
    } else if (kind === 'process') {
      if (t.processName) parts.push(t.processName);
    }
    if (
      cmd &&
      cmd.actionType === 'app_start' &&
      ['exe', 'bat', 'shortcut'].indexOf(kind) !== -1 &&
      Array.isArray(t.args) &&
      t.args.length > 0
    ) {
      parts.push('[' + t.args.join(' ') + ']');
    }
    return parts.join(': ');
  }

  function buildStatusBadge(cmd) {
    var status = state.statusById[cmd.id];
    var t = (cmd && cmd.target) || {};

    if (!status) {
      return el('span', 'badge badge-muted', t.kind === 'url' ? 'URL' : '未確認');
    }
    if (t.kind === 'media_app') {
      if (status.smtcFound) {
        var tone = status.smtcStatus === 'Playing' ? 'badge-ok' : 'badge-warn';
        return el('span', 'badge ' + tone, 'SMTC: ' + (status.smtcStatus || '接続中'));
      }
      if (status.running === true) {
        return el('span', 'badge badge-warn', '稼働中 / SMTC未検出');
      }
      if (status.running === false) {
        return el('span', 'badge badge-muted', '未起動');
      }
      return el('span', 'badge badge-muted', '未確認');
    }
    if (status.running === true) {
      return el('span', 'badge badge-ok', '稼働中');
    }
    if (status.running === false) {
      return el('span', 'badge badge-muted', '停止中');
    }
    return el('span', 'badge badge-muted', t.kind === 'url' ? 'URL' : '対象外');
  }

  function filteredCommands() {
    var query = els.searchInput ? String(els.searchInput.value || '').trim().toLowerCase() : '';
    if (!query) return state.commands;
    return state.commands.filter(function (cmd) {
      var hay = [
        cmd.name || '',
        cmd.actionType || '',
        describeTarget(cmd),
        Array.isArray(cmd.phrases) ? cmd.phrases.join(' ') : ''
      ].join(' ').toLowerCase();
      return hay.indexOf(query) !== -1;
    });
  }

  function renderCommands() {
    if (!els.commandsTbody) return;
    var all = state.commands;
    var rows = filteredCommands();

    if (els.commandsCount) {
      els.commandsCount.textContent = '登録コマンド一覧 (' + all.length + ' 件)';
    }

    clear(els.commandsTbody);

    if (els.commandsEmpty) {
      els.commandsEmpty.hidden = rows.length > 0;
      if (rows.length === 0 && all.length > 0) {
        els.commandsEmpty.textContent = '検索条件に一致するコマンドはありません。';
      } else if (rows.length === 0) {
        els.commandsEmpty.textContent = '登録されているコマンドはありません。「＋コマンドを追加」または「CSV 取込」から登録できます。';
      }
    }

    var writable = canWrite();

    rows.forEach(function (cmd) {
      var tr = el('tr');
      tr.setAttribute('data-command-id', cmd.id);

      // 1. Enabled checkbox
      var tdEnabled = el('td');
      var cb = el('input', 'cmd-enabled-toggle');
      cb.type = 'checkbox';
      cb.checked = cmd.enabled !== false;
      cb.disabled = !writable;
      cb.setAttribute('aria-label', (cmd.name || cmd.id) + ' の有効/無効');
      cb.addEventListener('change', function () {
        handleToggleCommand(cmd.id, cb.checked);
      });
      tdEnabled.appendChild(cb);
      tr.appendChild(tdEnabled);

      // 2. Name + phrase badges
      var tdName = el('td');
      tdName.appendChild(el('div', 'cmd-name', cmd.name || cmd.id));
      var phraseWrap = el('div', 'phrase-list');
      (Array.isArray(cmd.phrases) ? cmd.phrases : []).forEach(function (phrase) {
        phraseWrap.appendChild(el('span', 'phrase-badge', phrase));
      });
      tdName.appendChild(phraseWrap);
      tr.appendChild(tdName);

      // 3. Action type
      var tdAction = el('td', '', ACTION_LABELS[cmd.actionType] || cmd.actionType);
      tr.appendChild(tdAction);

      // 4. Target + live badge
      var tdTarget = el('td');
      tdTarget.appendChild(el('div', 'target-line', describeTarget(cmd)));
      tdTarget.appendChild(buildStatusBadge(cmd));
      tr.appendChild(tdTarget);

      // 5. Actions
      var tdOps = el('td');
      var opsWrap = el('div', 'row-actions');

      var btnTest = el('button', 'compact btn-test', '試');
      btnTest.type = 'button';
      btnTest.title = 'テスト実行';
      btnTest.disabled = !writable;
      btnTest.addEventListener('click', function () {
        handleTestCommand(cmd);
      });

      var btnEdit = el('button', 'compact btn-edit', '編');
      btnEdit.type = 'button';
      btnEdit.title = '編集';
      btnEdit.disabled = !writable;
      btnEdit.addEventListener('click', function () {
        openEditorForEdit(cmd);
      });

      var btnDel = el('button', 'compact danger btn-delete', '削');
      btnDel.type = 'button';
      btnDel.title = '削除';
      btnDel.disabled = !writable;
      btnDel.addEventListener('click', function () {
        handleDeleteCommand(cmd);
      });

      opsWrap.appendChild(btnTest);
      opsWrap.appendChild(btnEdit);
      opsWrap.appendChild(btnDel);
      tdOps.appendChild(opsWrap);
      tr.appendChild(tdOps);

      els.commandsTbody.appendChild(tr);
    });
  }

  function renderLogs() {
    if (!els.logsTbody) return;
    clear(els.logsTbody);

    var rows = state.logs || [];
    if (els.logsEmpty) {
      els.logsEmpty.hidden = rows.length > 0;
    }

    rows.forEach(function (entry) {
      var tr = el('tr');
      tr.appendChild(el('td', '', formatTime(entry.at)));
      var textLabel = (entry.text || entry.phrase || '-') + (entry.source ? ' (' + entry.source + ')' : '');
      tr.appendChild(el('td', '', textLabel));
      tr.appendChild(el('td', '', entry.mode || '-'));
      tr.appendChild(el('td', '', entry.status || entry.outcome || '-'));
      tr.appendChild(el('td', '', entry.message || ''));
      els.logsTbody.appendChild(tr);
    });
  }

  function syncTargetKindOptions(preferredKind) {
    if (!els.editActionType || !els.editTargetKind) return;
    var actionType = els.editActionType.value || 'app_start';
    var allowed = ALLOWED_KINDS[actionType] || ['exe'];
    var current = preferredKind || els.editTargetKind.value;

    clear(els.editTargetKind);
    allowed.forEach(function (kind) {
      var opt = document.createElement('option');
      opt.value = kind;
      opt.textContent = KIND_LABELS[kind] || kind;
      els.editTargetKind.appendChild(opt);
    });

    els.editTargetKind.value = allowed.indexOf(current) !== -1 ? current : allowed[0];
  }

  function updateEditorFieldVisibility() {
    var actionType = els.editActionType ? els.editActionType.value : 'app_start';
    var kind = els.editTargetKind ? els.editTargetKind.value : 'exe';

    var isStart = actionType === 'app_start';
    var isStop = actionType === 'app_stop';
    var isFileStart = isStart && (kind === 'exe' || kind === 'bat' || kind === 'shortcut');

    if (els.rowTargetPath) {
      els.rowTargetPath.hidden = !(kind === 'exe' || kind === 'bat' || kind === 'shortcut' || kind === 'url');
    }
    if (els.rowTargetArgs) {
      els.rowTargetArgs.hidden = !isFileStart;
    }
    if (els.rowTargetWorkdir) {
      els.rowTargetWorkdir.hidden = !isFileStart;
    }
    if (els.rowTargetProcess) {
      els.rowTargetProcess.hidden = !(kind === 'exe' || kind === 'bat' || kind === 'shortcut' || kind === 'store_app' || kind === 'process' || kind === 'media_app');
    }
    if (els.rowTargetAppid) {
      els.rowTargetAppid.hidden = !(kind === 'store_app' || kind === 'media_app');
    }
    if (els.rowSkipRunning) {
      els.rowSkipRunning.hidden = !isStart;
    }
    if (els.rowStopWait) {
      els.rowStopWait.hidden = !isStop;
    }
  }

  function setEditorError(msg) {
    if (!els.editorError) return;
    els.editorError.hidden = !msg;
    els.editorError.textContent = msg || '';
  }

  function applyPreset(presetKey) {
    var preset = PRESETS[presetKey];
    if (!preset) return;
    if (els.editName) els.editName.value = preset.name;
    if (els.editPhrases) els.editPhrases.value = preset.phrases.join('\n');
    if (els.editActionType) els.editActionType.value = preset.actionType;
    syncTargetKindOptions(preset.kind);
    if (els.editTargetPath) els.editTargetPath.value = preset.path || '';
    if (els.editTargetArgs) els.editTargetArgs.value = formatArgs(preset.args);
    if (els.editTargetWorkdir) els.editTargetWorkdir.value = preset.workingDir || '';
    if (els.editTargetProcess) els.editTargetProcess.value = preset.processName || '';
    if (els.editTargetAppid) els.editTargetAppid.value = preset.appId || '';
    if (els.editSkipRunning) els.editSkipRunning.checked = preset.skipIfRunning !== false;
    if (els.editStopWait) els.editStopWait.value = String(preset.stopWaitMs || 3000);
    updateEditorFieldVisibility();
    setEditorError('');
  }

  function openEditorForCreate() {
    state.editingId = null;
    if (els.editorTitle) els.editorTitle.textContent = 'コマンドを追加';
    if (els.presetSelect) els.presetSelect.value = '';
    if (els.editName) els.editName.value = '';
    if (els.editEnabled) els.editEnabled.checked = true;
    if (els.editPhrases) els.editPhrases.value = '';
    if (els.editActionType) els.editActionType.value = 'app_start';
    syncTargetKindOptions('exe');
    if (els.editTargetPath) els.editTargetPath.value = '';
    if (els.editTargetArgs) els.editTargetArgs.value = '';
    if (els.editTargetWorkdir) els.editTargetWorkdir.value = '';
    if (els.editTargetProcess) els.editTargetProcess.value = '';
    if (els.editTargetAppid) els.editTargetAppid.value = '';
    if (els.editSkipRunning) els.editSkipRunning.checked = true;
    if (els.editStopWait) els.editStopWait.value = '3000';
    updateEditorFieldVisibility();
    setEditorError('');
    if (els.editorPanel) {
      els.editorPanel.hidden = false;
      els.editorPanel.setAttribute('data-editing', 'create');
    }
    applyWritePermissions();
  }

  function openEditorForEdit(cmd) {
    state.editingId = cmd.id;
    var t = cmd.target || {};
    var o = cmd.options || {};
    if (els.editorTitle) els.editorTitle.textContent = 'コマンドを編集: ' + (cmd.name || cmd.id);
    if (els.presetSelect) els.presetSelect.value = '';
    if (els.editName) els.editName.value = cmd.name || '';
    if (els.editEnabled) els.editEnabled.checked = cmd.enabled !== false;
    if (els.editPhrases) els.editPhrases.value = (Array.isArray(cmd.phrases) ? cmd.phrases : []).join('\n');
    if (els.editActionType) els.editActionType.value = cmd.actionType || 'app_start';
    syncTargetKindOptions(t.kind || 'exe');
    if (els.editTargetPath) els.editTargetPath.value = t.path || '';
    if (els.editTargetArgs) els.editTargetArgs.value = formatArgs(t.args);
    if (els.editTargetWorkdir) els.editTargetWorkdir.value = t.workingDir || '';
    if (els.editTargetProcess) els.editTargetProcess.value = t.processName || '';
    if (els.editTargetAppid) els.editTargetAppid.value = t.appId || '';
    if (els.editSkipRunning) els.editSkipRunning.checked = o.skipIfRunning !== false;
    if (els.editStopWait) els.editStopWait.value = String(o.stopWaitMs != null ? o.stopWaitMs : 3000);
    updateEditorFieldVisibility();
    setEditorError('');
    if (els.editorPanel) {
      els.editorPanel.hidden = false;
      els.editorPanel.setAttribute('data-editing', 'edit');
    }
    applyWritePermissions();
  }

  function closeEditor() {
    state.editingId = null;
    setEditorError('');
    if (els.editorPanel) {
      els.editorPanel.hidden = true;
      els.editorPanel.setAttribute('data-editing', 'false');
    }
  }

  function buildCommandPayload() {
    var actionType = els.editActionType ? els.editActionType.value : 'app_start';
    var kind = els.editTargetKind ? els.editTargetKind.value : 'exe';
    var phrases = parsePhrases(els.editPhrases ? els.editPhrases.value : '');
    var rawName = els.editName ? els.editName.value.trim() : '';
    var stopWaitRaw = Number(els.editStopWait ? els.editStopWait.value : 3000);
    var stopWaitMs = Number.isFinite(stopWaitRaw) ? stopWaitRaw : 3000;

    var hasPath = ['exe', 'bat', 'shortcut', 'url'].indexOf(kind) !== -1;
    var isFileStart = actionType === 'app_start' && ['exe', 'bat', 'shortcut'].indexOf(kind) !== -1;
    var hasProcess = kind !== 'url';
    var hasAppId = kind === 'store_app' || kind === 'media_app';

    var cmd = {
      name: rawName || phrases[0] || '',
      enabled: els.editEnabled ? Boolean(els.editEnabled.checked) : true,
      phrases: phrases,
      actionType: actionType,
      target: {
        kind: kind,
        path: hasPath && els.editTargetPath ? els.editTargetPath.value.trim() : '',
        args: isFileStart && els.editTargetArgs ? parseArgs(els.editTargetArgs.value) : [],
        workingDir: isFileStart && els.editTargetWorkdir ? els.editTargetWorkdir.value.trim() : '',
        processName: hasProcess && els.editTargetProcess ? els.editTargetProcess.value.trim() : '',
        appId: hasAppId && els.editTargetAppid ? els.editTargetAppid.value.trim() : ''
      },
      options: {
        skipIfRunning: els.editSkipRunning ? Boolean(els.editSkipRunning.checked) : true,
        stopWaitMs: stopWaitMs
      }
    };
    if (state.editingId) {
      cmd.id = state.editingId;
    }
    return cmd;
  }

  function refreshDetectRunning() {
    return callAction('detectRunning', {}).then(function (res) {
      if (res && res.ok && res.byCommandId) {
        state.statusById = res.byCommandId;
        renderCommands();
        renderSmtcBanner();
        applyWritePermissions();
      }
      return res;
    });
  }

  function refreshLogs() {
    return callAction('getLogs', { limit: 20 }).then(function (res) {
      if (res && res.ok && Array.isArray(res.logs)) {
        state.logs = res.logs;
        renderLogs();
      }
      return res;
    });
  }

  function runRefresh(mode) {
    var normalizedMode = mode === 'logs' ? 'logs' : 'all';
    if (state.refreshInFlight) {
      if (state.refreshQueuedMode !== 'all') {
        state.refreshQueuedMode = normalizedMode;
      }
      return state.refreshInFlight;
    }

    var run;
    if (normalizedMode === 'logs') {
      run = Promise.all([
        callAction('getState', {}),
        callAction('getLogs', { limit: 20 })
      ]).then(function (results) {
        var stRes = results[0];
        var logsRes = results[1];
        if (stRes && stRes.ok) {
          state.pluginState = stRes;
        }
        if (logsRes && logsRes.ok && Array.isArray(logsRes.logs)) {
          state.logs = logsRes.logs;
        }
        renderHeader();
        renderLogs();
        applyWritePermissions();
      });
    } else {
      run = Promise.all([
        callAction('getState', {}),
        callAction('listCommands', {}),
        callAction('detectRunning', {}),
        callAction('getLogs', { limit: 20 })
      ]).then(function (results) {
        var stRes = results[0];
        var listRes = results[1];
        var detectRes = results[2];
        var logsRes = results[3];

        if (stRes && stRes.ok) {
          state.pluginState = stRes;
        }
        if (listRes && listRes.ok && Array.isArray(listRes.commands)) {
          state.commands = listRes.commands;
          if (!state.pluginState) {
            state.pluginState = listRes;
          }
        }
        if (detectRes && detectRes.ok && detectRes.byCommandId) {
          state.statusById = detectRes.byCommandId;
        }
        if (logsRes && logsRes.ok && Array.isArray(logsRes.logs)) {
          state.logs = logsRes.logs;
        }

        renderHeader();
        renderCommands();
        renderLogs();
        applyWritePermissions();
      });
    }

    function finish() {
      var queuedMode = state.refreshQueuedMode;
      state.refreshInFlight = null;
      state.refreshQueuedMode = null;
      if (queuedMode) {
        return runRefresh(queuedMode);
      }
      return undefined;
    }

    state.refreshInFlight = run.then(finish, function () {
      return finish();
    });
    return state.refreshInFlight;
  }

  function refreshStateAndLogs() {
    return runRefresh('logs');
  }

  function refreshAll() {
    return runRefresh('all');
  }

  function handleSaveCommand() {
    if (!canWrite()) return;
    var command = buildCommandPayload();
    if (!command.phrases.length) {
      setEditorError('合言葉を 1 つ以上入力してください');
      return;
    }
    setEditorError('');
    callAction('upsertCommand', { command: command }).then(function (res) {
      if (!res || !res.ok) {
        setEditorError((res && res.error) || '保存に失敗しました');
        return;
      }
      closeEditor();
      showToast('コマンドを保存しました: ' + (res.command && res.command.name ? res.command.name : ''));
      return refreshAll();
    });
  }

  function handleGlobalToggle() {
    if (!canWrite()) return;
    var current = state.pluginState ? state.pluginState.enabled === true : false;
    callAction('toggleEnabled', { enabled: !current }).then(function (res) {
      if (!res || !res.ok) {
        showToast('全体 ON/OFF の切替に失敗しました');
        return;
      }
      showToast(res.enabled ? '音声アプリ操作を ON にしました' : '音声アプリ操作を OFF にしました');
      return refreshAll();
    });
  }

  function handleToggleCommand(id, enabled) {
    if (!canWrite()) return;
    callAction('toggleEnabled', { id: id, enabled: Boolean(enabled) }).then(function (res) {
      if (!res || !res.ok) {
        showToast('コマンド有効状態の更新に失敗しました');
      }
      return refreshAll();
    });
  }

  function handleDeleteCommand(cmd) {
    if (!canWrite()) return;
    var label = cmd.name || cmd.id;
    window.marust.confirm('コマンド「' + label + '」を削除しますか？', {
      yes: '削除する',
      no: 'キャンセル'
    }).then(function (confirmed) {
      if (!confirmed) return;
      return callAction('deleteCommand', { id: cmd.id }).then(function (res) {
        if (!res || !res.ok) {
          showToast('削除に失敗しました: ' + ((res && res.error) || ''));
          return;
        }
        if (state.editingId === cmd.id) {
          closeEditor();
        }
        showToast('削除しました: ' + label);
        return refreshAll();
      });
    });
  }

  function handleTestCommand(cmd) {
    if (!canWrite()) return;
    callAction('testCommand', { id: cmd.id }).then(function (res) {
      var detail = res && res.result ? res.result : res;
      if (detail && detail.hintCode === 'SMTC_PLUGIN_REQUIRED') {
        state.smtcBannerMessage = detail.hint || 'SMTC セッションが見つかりません。mb_MediaControl 等を確認してください。';
      } else if (res && res.ok) {
        state.smtcBannerMessage = '';
      }
      renderSmtcBanner();
      if (res && res.ok) {
        showToast('テスト実行成功: ' + (cmd.name || cmd.id) + ' (' + (res.status || 'ok') + ')');
      } else {
        showToast('テスト実行結果: ' + ((res && (res.error || res.status)) || '失敗'));
      }
      return refreshAll();
    });
  }

  function parseNonNegativeSetting(inputEl, fallbackStr, label) {
    var raw = inputEl ? String(inputEl.value == null ? '' : inputEl.value).trim() : String(fallbackStr);
    if (!raw) {
      return { ok: false, error: label + ' を入力してください（0 以上の数値）' };
    }
    var num = Number(raw);
    if (!Number.isFinite(num) || num < 0) {
      return { ok: false, error: label + ' は 0 以上の数値で入力してください' };
    }
    return { ok: true, value: num };
  }

  function handleSaveSettings() {
    if (!canWrite()) return;
    var dedupeRes = parseNonNegativeSetting(els.settingDedupeSec, '3', '重複抑止(秒)');
    if (!dedupeRes.ok) {
      showToast(dedupeRes.error);
      return;
    }
    var maxAgeRes = parseNonNegativeSetting(els.settingMaxAgeSec, '30', '発話有効(秒)');
    if (!maxAgeRes.ok) {
      showToast(maxAgeRes.error);
      return;
    }
    var enabled = state.pluginState ? state.pluginState.enabled === true : false;
    callAction('saveCommands', {
      enabled: enabled,
      dedupeSec: dedupeRes.value,
      maxUtteranceAgeSec: maxAgeRes.value,
      commands: state.commands
    }).then(function (res) {
      if (!res || !res.ok) {
        showToast('設定保存に失敗しました: ' + ((res && res.error) || ''));
        return;
      }
      showToast('全体設定を保存しました');
      return refreshAll();
    });
  }

  function handleMatchPreview() {
    var text = els.phraseTestInput ? els.phraseTestInput.value : '';
    if (!String(text || '').trim()) {
      if (els.phraseTestResult) {
        els.phraseTestResult.className = 'preview-result unmatched';
        els.phraseTestResult.textContent = 'テストする発話テキストを入力してください。';
      }
      return;
    }
    callAction('matchPreview', { text: text }).then(function (res) {
      if (!els.phraseTestResult) return;
      if (!res || !res.ok) {
        els.phraseTestResult.className = 'preview-result unmatched';
        els.phraseTestResult.textContent = '照合エラー: ' + ((res && res.error) || 'unknown');
        return;
      }
      if (!res.matched || !res.match) {
        els.phraseTestResult.className = 'preview-result unmatched';
        els.phraseTestResult.textContent = '一致なし（モード: ' + (res.mode || 'legacy') + ' / 正規化: "' + (res.normalizedText || '') + '"）';
        return;
      }
      var m = res.match;
      var byLabel = m.matchedBy === 'direct' ? '直接一致' : '正規化一致';
      var note = res.globalEnabled ? '' : '（※全体設定が OFF のため実運用では実行されません）';
      els.phraseTestResult.className = 'preview-result matched';
      els.phraseTestResult.textContent =
        '一致: 「' + (m.commandName || m.commandId) + '」 [' + (ACTION_LABELS[m.actionType] || m.actionType) + '] / 合言葉「' + m.phrase + '」(' + byLabel + ') / モード: ' + (res.mode || 'legacy') + note;
    });
  }

  function handleImportCsv() {
    if (!canWrite()) return;
    var text = els.csvText ? els.csvText.value : '';
    var filePath = els.csvFilePath ? els.csvFilePath.value.trim() : '';
    var params = String(text || '').trim() ? { text: text } : { filePath: filePath };

    if (!params.text && !params.filePath) {
      if (els.csvResult) els.csvResult.textContent = 'CSV ファイルパスまたは CSV テキストを入力してください。';
      return;
    }

    callAction('importCsv', params).then(function (res) {
      if (!res || !res.ok) {
        var errMsg = (res && res.error) || '取込に失敗しました';
        if (els.csvResult) els.csvResult.textContent = 'CSV 取込失敗: ' + errMsg;
        showToast('CSV 取込失敗: ' + errMsg);
        return;
      }
      var summary =
        'CSV 取込完了: 新規コマンド ' + (res.addedCommands || 0) +
        ' 件 / 追加合言葉 ' + (res.addedPhrases || 0) +
        ' 件 / 重複スキップ ' + (res.skippedDuplicates || 0) + ' 件';
      var warnings = Array.isArray(res.warnings) ? res.warnings : [];
      var resultText = summary;
      if (warnings.length > 0) {
        var previewLimit = 5;
        var preview = warnings.slice(0, previewLimit).map(function (w) {
          return String(w);
        });
        if (warnings.length > previewLimit) {
          preview.push('他 ' + (warnings.length - previewLimit) + ' 件');
        }
        summary += '（警告 ' + warnings.length + ' 件）';
        resultText = summary + ' - ' + preview.join(' / ');
      }
      if (els.csvResult) els.csvResult.textContent = resultText;
      showToast(summary);
      return refreshAll();
    });
  }

  if (els.globalEnabledBtn) els.globalEnabledBtn.addEventListener('click', handleGlobalToggle);
  if (els.detectBtn) els.detectBtn.addEventListener('click', refreshDetectRunning);
  if (els.refreshBtn) els.refreshBtn.addEventListener('click', refreshAll);
  if (els.addCmdBtn) els.addCmdBtn.addEventListener('click', openEditorForCreate);
  if (els.saveSettingsBtn) els.saveSettingsBtn.addEventListener('click', handleSaveSettings);
  if (els.phraseTestBtn) els.phraseTestBtn.addEventListener('click', handleMatchPreview);
  if (els.searchInput) els.searchInput.addEventListener('input', renderCommands);
  if (els.presetSelect) {
    els.presetSelect.addEventListener('change', function () {
      if (els.presetSelect.value) applyPreset(els.presetSelect.value);
    });
  }
  if (els.editActionType) {
    els.editActionType.addEventListener('change', function () {
      syncTargetKindOptions();
      updateEditorFieldVisibility();
    });
  }
  if (els.editTargetKind) {
    els.editTargetKind.addEventListener('change', updateEditorFieldVisibility);
  }
  if (els.saveCmdBtn) els.saveCmdBtn.addEventListener('click', handleSaveCommand);
  if (els.cancelCmdBtn) els.cancelCmdBtn.addEventListener('click', closeEditor);
  if (els.csvImportBtn) els.csvImportBtn.addEventListener('click', handleImportCsv);
  if (els.refreshLogsBtn) els.refreshLogsBtn.addEventListener('click', refreshLogs);

  if (window.marust && typeof window.marust.onPerm === 'function') {
    window.marust.onPerm(function () {
      applyWritePermissions();
    });
  }

  if (window.marust && typeof window.marust.onEvent === 'function') {
    window.marust.onEvent(function (name, payload) {
      if (name === 'plugin.dataChanged' && payload && payload.topic === 'voiceAppControl.updated') {
        var kind = typeof payload.kind === 'string' ? payload.kind : '';
        var isLogOnly = kind === 'log' || kind === 'logs';
        if (isVisible()) {
          state.pendingRefresh = false;
          if (isLogOnly) {
            refreshStateAndLogs();
          } else {
            refreshAll();
          }
        } else {
          state.pendingRefresh = true;
        }
      }
    });
  }

  document.addEventListener('visibilitychange', function () {
    if (isVisible() && state.pendingRefresh) {
      state.pendingRefresh = false;
      refreshAll();
    }
  });

  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var msg = event && event.data;
    if (!msg || msg.type !== 'marust:panel-activity') return;
    var wasInactive = state.panelActive === false;
    state.panelActive = msg.active !== false;
    if (!state.panelActive) return;
    if (isVisible()) {
      if (state.pendingRefresh || wasInactive) {
        state.pendingRefresh = false;
        refreshAll();
      }
    } else if (wasInactive) {
      state.pendingRefresh = true;
    }
  });

  syncTargetKindOptions('exe');
  updateEditorFieldVisibility();
  applyWritePermissions();
  refreshAll();
})();
