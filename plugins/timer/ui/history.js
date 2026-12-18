'use strict';

/* タイマー履歴の画面。履歴の保存・検索・同期判断は timer プラグインに任せ、
 * この画面は自分の plugin.timer.* 操作と結果だけを扱う。 */
(function (root) {
  var doc = root && root.document;
  if (!doc || typeof doc.getElementById !== 'function') return;

  var MAX_PAGE = 100;
  var PAGE_SIZE = 50;
  var FALLBACK_MS = 15000;
  var STATUS_LABELS = {
    local: 'ローカル',
    disabled: '連携なし',
    shadow: '試験中',
    pending: '送信待ち',
    sent: '送信済み',
    'needs-login': '要ログイン',
    error: '失敗'
  };
  var RECORD_LABELS = {
    running: '計測中',
    completed: '完了',
    interrupted: '中断'
  };

  var el = {
    notice: doc.getElementById('notice'),
    filters: doc.getElementById('filters'),
    from: doc.getElementById('filter-from'),
    to: doc.getElementById('filter-to'),
    query: doc.getElementById('filter-query'),
    status: doc.getElementById('filter-status'),
    filterSubmit: doc.getElementById('filter-submit'),
    timezone: doc.getElementById('timezone'),
    summaryTotal: doc.getElementById('summary-total'),
    summaryDays: doc.getElementById('summary-days'),
    csv: doc.getElementById('csv'),
    listStatus: doc.getElementById('list-status'),
    rows: doc.getElementById('history-rows'),
    empty: doc.getElementById('empty'),
    prev: doc.getElementById('prev'),
    next: doc.getElementById('next'),
    pageLabel: doc.getElementById('page-label'),
    archivesRefresh: doc.getElementById('archives-refresh'),
    archivesStatus: doc.getElementById('archives-status'),
    archivesList: doc.getElementById('archives-list'),
    archivesEmpty: doc.getElementById('archives-empty'),
    archivesPrev: doc.getElementById('archives-prev'),
    archivesNext: doc.getElementById('archives-next'),
    archivesPageLabel: doc.getElementById('archives-page-label'),
    historySettings: doc.getElementById('history-settings'),
    maxRows: doc.getElementById('max-rows'),
    retentionDays: doc.getElementById('retention-days'),
    historySettingsSave: doc.getElementById('history-settings-save'),
    calendarSection: doc.getElementById('calendar-settings-section'),
    calendarStatus: doc.getElementById('calendar-status'),
    calendarSettings: doc.getElementById('calendar-settings'),
    calendarId: doc.getElementById('calendar-id'),
    mergeGap: doc.getElementById('merge-gap'),
    minEventSeconds: doc.getElementById('min-event-seconds'),
    calendarSettingsSave: doc.getElementById('calendar-settings-save')
  };

  var state = {
    sequence: 0,
    pending: {},
    rows: [],
    total: 0,
    offset: 0,
    pageSize: PAGE_SIZE,
    summaryDays: [],
    totalSeconds: 0,
    storage: null,
    archives: [],
    archiveOffset: 0,
    archiveTotal: 0,
    busyRuns: {},
    busySettings: false,
    busyCalendar: false,
    visible: !doc.hidden && doc.visibilityState !== 'hidden',
    panelActive: true,
    inViewport: true,
    closed: false,
    timer: null,
    observer: null,
    observerTargets: [],
    targetVisibility: [],
    rpcTimers: {},
    refreshToken: 0,
    hasPermissionEvent: false,
    canRead: true,
    canWrite: false,
    timeZone: resolveTimeZone(root.__timerHistoryTimeZone || '')
  };

  function resolveTimeZone(value) {
    var candidate = typeof value === 'string' ? value.trim() : '';
    if (candidate) {
      try {
        new Intl.DateTimeFormat('ja-JP', { timeZone: candidate }).format();
        return candidate;
      } catch (_) {}
    }
    try {
      var local = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (local) return local;
    } catch (_) {}
    return 'UTC';
  }

  function post(message) {
    if (state.closed) return false;
    var parent = root.parent;
    if (!parent || typeof parent.postMessage !== 'function') return false;
    try {
      var origin = root.location && root.location.origin ? root.location.origin : '*';
      parent.postMessage(message, origin);
      return true;
    } catch (_) {
      return false;
    }
  }

  function request(method, params) {
    if (state.closed) return Promise.resolve({ ok: false, error: 'unavailable' });
    state.sequence += 1;
    var id = 'history-' + state.sequence;
    var wait = root.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
    var stop = root.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
    return new Promise(function (resolve) {
      var finished = false;
      var timer = wait ? wait(function () {
        if (finished) return;
        finished = true;
        delete state.pending[id];
        delete state.rpcTimers[id];
        resolve({ ok: false, error: 'timeout' });
      }, 30000) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (timer != null) state.rpcTimers[id] = timer;
      state.pending[id] = function (result) {
        if (finished) return;
        finished = true;
        if (timer != null && stop) stop(timer);
        delete state.rpcTimers[id];
        delete state.pending[id];
        resolve(result && typeof result === 'object' ? result : { ok: false, error: 'unavailable' });
      };
      if (!post({ type: 'marust:call', id: id, method: method, params: params || {} })) {
        state.pending[id]({ ok: false, error: 'unavailable' });
      }
    });
  }

  function text(value) {
    return value == null ? '' : String(value);
  }

  function safeNumber(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function resultOk(result) {
    return !!(result && result.ok !== false);
  }

  function errorLabel(result) {
    var code = result && typeof result.error === 'string' ? result.error : '';
    if (/timeout/i.test(code)) return '応答がありません。あとで再試行してください。';
    if (/login|auth|credential|unauthorized|401/i.test(code)) return 'カレンダーへのログインが必要です。';
    if (/read-only|forbidden|permission/i.test(code)) return '書き込み権限がありません。';
    if (/unavailable|not-found|disabled|missing/i.test(code)) return 'この機能は現在利用できません。';
    if (/bad-|invalid/i.test(code)) return '入力を確認してください。';
    return '履歴を読み込めません。記録は保持されています。';
  }

  function setNotice(message, bad) {
    if (!el.notice) return;
    el.notice.textContent = message || '';
    el.notice.className = bad ? 'notice is-error' : 'notice';
  }

  function setSubstatus(node, message, bad) {
    if (!node) return;
    node.textContent = message || '';
    node.className = bad ? 'substatus is-error' : 'substatus';
  }

  function requestParams() {
    var params = searchParams();
    params.offset = state.offset;
    params.limit = Math.min(MAX_PAGE, state.pageSize);
    return params;
  }

  function searchParams() {
    var params = { timeZone: state.timeZone };
    var from = el.from && /^\d{4}-\d{2}-\d{2}$/.test(el.from.value) ? el.from.value : '';
    var to = el.to && /^\d{4}-\d{2}-\d{2}$/.test(el.to.value) ? el.to.value : '';
    var query = el.query ? text(el.query.value).trim().slice(0, 200) : '';
    var status = el.status ? text(el.status.value) : '';
    if (from) params.from = from;
    if (to) params.to = to;
    if (query) params.query = query;
    if (status) params.status = status;
    return params;
  }

  function formatSeconds(value) {
    var seconds = Math.max(0, Math.floor(safeNumber(value, 0)));
    var hours = Math.floor(seconds / 3600);
    var minutes = Math.floor((seconds % 3600) / 60);
    var rest = seconds % 60;
    function pad(n) { return n < 10 ? '0' + n : String(n); }
    return pad(hours) + ':' + pad(minutes) + ':' + pad(rest);
  }

  function dateParts(date, options) {
    try {
      var format = new Intl.DateTimeFormat('ja-JP', Object.assign({ timeZone: state.timeZone }, options));
      if (typeof format.formatToParts === 'function') {
        var parts = {};
        format.formatToParts(date).forEach(function (part) { parts[part.type] = part.value; });
        return parts;
      }
      return { value: format.format(date) };
    } catch (_) {
      return null;
    }
  }

  function formatDateTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    var p = dateParts(date, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, hourCycle: 'h23'
    });
    if (!p) return '—';
    if (p.year) return p.year + '/' + p.month + '/' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
    return text(p.value);
  }

  function dateKey(value) {
    if (!value) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value);
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    var p = dateParts(date, { year: 'numeric', month: '2-digit', day: '2-digit' });
    if (!p || !p.year) return '';
    return p.year + '-' + p.month + '-' + p.day;
  }

  function stateLabel(value) {
    return RECORD_LABELS[value] || '不明';
  }

  function syncValue(row) {
    var sync = row && row.sync;
    if (typeof sync === 'string') return sync;
    return sync && typeof sync.state === 'string' ? sync.state : '';
  }

  function syncLabel(value) {
    return STATUS_LABELS[value] || (value ? '不明' : '—');
  }

  function normalizeRow(row) {
    if (!row || typeof row !== 'object') return null;
    return row;
  }

  function rowMatches(row) {
    var from = el.from && el.from.value;
    var to = el.to && el.to.value;
    var day = dateKey(row.startedAt);
    if (from && day && day < from) return false;
    if (to && day && day > to) return false;
    var query = el.query ? text(el.query.value).trim().toLocaleLowerCase() : '';
    if (query) {
      var hay = (text(row.title) + ' ' + text(row.category)).toLocaleLowerCase();
      if (hay.indexOf(query) === -1) return false;
    }
    var wanted = el.status ? text(el.status.value) : '';
    if (wanted && row.state !== wanted && syncValue(row) !== wanted) return false;
    return true;
  }

  function makeCell(value, className) {
    var cell = doc.createElement('td');
    if (className) cell.className = className;
    cell.textContent = text(value);
    return cell;
  }

  function makeButton(label, handler, disabled) {
    var button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.disabled = !!disabled;
    if (typeof handler === 'function') button.addEventListener('click', handler);
    return button;
  }

  function confirmAction(message) {
    /* iframe の確認窓は本体に任せる。 */
    if (state.closed) return Promise.resolve(false);
    state.sequence += 1;
    var id = 'history-confirm-' + state.sequence;
    var wait = root.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
    var stop = root.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
    return new Promise(function (resolve) {
      var finished = false;
      var timer = wait ? wait(function () {
        if (finished) return;
        finished = true;
        delete state.pending[id];
        delete state.rpcTimers[id];
        resolve(false);
      }, 600000) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (timer != null) state.rpcTimers[id] = timer;
      state.pending[id] = function (result) {
        if (finished) return;
        finished = true;
        if (timer != null && stop) stop(timer);
        delete state.rpcTimers[id];
        delete state.pending[id];
        resolve(!!(result && result.ok === true && result.confirmed === true));
      };
      if (post({
        type: 'marust:ui',
        id: id,
        action: 'confirm',
        text: message,
        yes: '実行',
        no: 'キャンセル'
      })) return;
      if (timer != null && stop) stop(timer);
      delete state.rpcTimers[id];
      delete state.pending[id];
      resolve(false);
    });
  }

  function canWrite() {
    return state.canWrite === true;
  }

  function isVisible() {
    return !state.closed && state.panelActive && state.visible && state.inViewport && !doc.hidden && doc.visibilityState !== 'hidden';
  }

  function refreshForVisibility(wasVisible) {
    var nowVisible = isVisible();
    if (!nowVisible) {
      stopFallback();
      return;
    }
    scheduleFallback();
    if (!wasVisible && state.canRead) {
      refresh();
      refreshArchives();
    }
  }

  function setViewportVisible(target, visible) {
    var index = state.observerTargets.indexOf(target);
    if (index < 0) return;
    var wasVisible = isVisible();
    state.targetVisibility[index] = visible === true;
    state.inViewport = state.targetVisibility.some(function (value) { return value === true; });
    if (wasVisible !== isVisible()) refreshForVisibility(wasVisible);
  }

  function installVisibilityObserver() {
    var Observer = root.IntersectionObserver;
    if (typeof Observer !== 'function') return;
    var targets = [];
    if (doc.documentElement) targets.push(doc.documentElement);
    else if (doc.body) targets.push(doc.body);
    if (!targets.length) return;
    state.observerTargets = targets;
    state.targetVisibility = targets.map(function () { return true; });
    try {
      state.observer = new Observer(function (entries) {
        var list = entries && typeof entries.length === 'number' ? entries : [];
        for (var i = 0; i < list.length; i += 1) {
          var entry = list[i];
          if (!entry || !entry.target) continue;
          var visible = entry.isIntersecting !== false;
          if (typeof entry.intersectionRatio === 'number') visible = visible && entry.intersectionRatio > 0;
          setViewportVisible(entry.target, visible);
        }
      }, { threshold: [0, 0.01] });
      targets.forEach(function (target) { state.observer.observe(target); });
    } catch (_) {
      state.observer = null;
      state.observerTargets = [];
      state.targetVisibility = [];
    }
  }

  function renderRows() {
    if (!el.rows) return;
    while (el.rows.firstChild) el.rows.removeChild(el.rows.firstChild);
    var rows = state.rows.filter(rowMatches);
    rows.forEach(function (row) {
      var tr = doc.createElement('tr');
      var sync = syncValue(row);
      var record = row.state || '';
      tr.appendChild(makeCell(formatDateTime(row.startedAt), 'time'));
      tr.appendChild(makeCell(row.title || '（題名なし）', 'title'));
      tr.appendChild(makeCell(row.category || '—', 'category'));
      tr.appendChild(makeCell(formatDateTime(row.endedAt), 'time'));
      tr.appendChild(makeCell(formatSeconds(row.elapsedSec), 'duration'));
      var recordCell = makeCell(stateLabel(record), 'state-' + record);
      recordCell.setAttribute('aria-label', '記録状態: ' + stateLabel(record));
      tr.appendChild(recordCell);
      var syncCell = makeCell(syncLabel(sync), 'sync-' + sync);
      syncCell.setAttribute('aria-label', '連携状態: ' + syncLabel(sync));
      tr.appendChild(syncCell);
      var actionCell = doc.createElement('td');
      var actionBox = doc.createElement('div');
      actionBox.className = 'row-actions';
      var runId = text(row.runId);
      var failed = sync === 'error' || sync === 'needs-login';
      if (failed && runId) {
        var retry = makeButton('再送', function () { retryRun(row); }, !canWrite() || !!state.busyRuns[runId]);
        retry.title = '同じ記録を再送します';
        actionBox.appendChild(retry);
      }
      if (runId && record !== 'running') {
        var remove = makeButton('削除', function () { deleteRun(row); }, !canWrite() || !!state.busyRuns[runId]);
        remove.title = 'ローカルの履歴だけを削除します';
        actionBox.appendChild(remove);
      }
      tr.appendChild(actionCell);
      actionCell.appendChild(actionBox);
      el.rows.appendChild(tr);
    });
    if (el.empty) {
      el.empty.hidden = rows.length > 0;
      el.empty.textContent = state.rows.length && rows.length === 0 ? '条件に一致する履歴はありません。' : '履歴はありません。';
    }
    var page = Math.floor(state.offset / state.pageSize) + 1;
    var totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
    if (el.pageLabel) el.pageLabel.textContent = page + ' / ' + totalPages;
    if (el.prev) el.prev.disabled = state.offset <= 0;
    if (el.next) el.next.disabled = state.offset + state.pageSize >= state.total;
  }

  function renderSummary() {
    if (el.summaryTotal) el.summaryTotal.textContent = '合計 ' + formatSeconds(state.totalSeconds);
    if (!el.summaryDays) return;
    while (el.summaryDays.firstChild) el.summaryDays.removeChild(el.summaryDays.firstChild);
    state.summaryDays.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      var li = doc.createElement('li');
      li.textContent = text(item.date || '—') + '　' + formatSeconds(item.seconds);
      el.summaryDays.appendChild(li);
    });
  }

  function renderSettings(result) {
    if (!result || typeof result !== 'object') return;
    var settings = result.settings && typeof result.settings === 'object' ? result.settings : result;
    if (Number.isFinite(Number(settings.maxRows)) && el.maxRows) el.maxRows.value = String(Math.max(1, Math.min(5000, Number(settings.maxRows))));
    if (Number.isFinite(Number(settings.retentionDays)) && el.retentionDays) el.retentionDays.value = String(Math.max(1, Math.min(90, Number(settings.retentionDays))));
    if (result.storage && typeof result.storage === 'object') state.storage = result.storage;
  }

  function renderCalendarSettings(result) {
    var available = result && result.ok !== false && result.available !== false && result.disabled !== true;
    if (!available) {
      if (el.calendarSection) el.calendarSection.hidden = true;
      setSubstatus(el.calendarStatus, result && result.error ? errorLabel(result) : 'カレンダー連携はありません。', false);
      return;
    }
    if (el.calendarSection) el.calendarSection.hidden = false;
    var settings = result.settings && typeof result.settings === 'object' ? result.settings : result;
    if (el.calendarId && typeof settings.calendarId === 'string') el.calendarId.value = settings.calendarId;
    if (el.mergeGap && Number.isFinite(Number(settings.mergeGapMinutes))) el.mergeGap.value = String(Number(settings.mergeGapMinutes));
    if (el.minEventSeconds && Number.isFinite(Number(settings.minEventSeconds))) el.minEventSeconds.value = String(Number(settings.minEventSeconds));
    setSubstatus(el.calendarStatus, 'カレンダー連携を設定できます。', false);
  }

  function archiveLabel(row) {
    var id = text(row.archiveId || row.id || '');
    var count = Number.isFinite(Number(row.count)) ? '（' + Number(row.count) + '件）' : '';
    var date = row.createdAt || row.date || '';
    return (date ? formatDateTime(date) : id || '保管記録') + count;
  }

  function renderArchives() {
    if (!el.archivesList) return;
    while (el.archivesList.firstChild) el.archivesList.removeChild(el.archivesList.firstChild);
    state.archives.forEach(function (archive) {
      if (!archive || typeof archive !== 'object') return;
      var li = doc.createElement('li');
      var label = doc.createElement('span');
      label.className = 'archive-label';
      label.textContent = archiveLabel(archive);
      li.appendChild(label);
      var id = text(archive.archiveId || archive.id);
      if (id) li.appendChild(makeButton('CSVを保存', function () { downloadArchive(id); }, false));
      el.archivesList.appendChild(li);
    });
    if (el.archivesEmpty) el.archivesEmpty.hidden = state.archives.length > 0;
    var page = Math.floor(state.archiveOffset / PAGE_SIZE) + 1;
    var totalPages = Math.max(1, Math.ceil(state.archiveTotal / PAGE_SIZE));
    if (el.archivesPageLabel) el.archivesPageLabel.textContent = page + ' / ' + totalPages;
    if (el.archivesPrev) el.archivesPrev.disabled = state.archiveOffset <= 0;
    if (el.archivesNext) el.archivesNext.disabled = state.archiveOffset + PAGE_SIZE >= state.archiveTotal;
  }

  function handleList(result) {
    if (!resultOk(result) || !Array.isArray(result.rows)) {
      setSubstatus(el.listStatus, errorLabel(result), true);
      if (state.rows.length === 0 && el.empty) {
        el.empty.hidden = false;
        el.empty.textContent = '履歴を読み込めません。';
      }
      return false;
    }
    state.rows = result.rows.map(normalizeRow).filter(Boolean);
    state.total = Math.max(0, Math.floor(safeNumber(result.total, state.rows.length)));
    state.offset = Math.max(0, Math.floor(safeNumber(result.offset, state.offset)));
    state.pageSize = Math.max(1, Math.min(MAX_PAGE, Math.floor(safeNumber(result.limit, PAGE_SIZE))));
    if (result.storage && typeof result.storage === 'object') state.storage = result.storage;
    setSubstatus(el.listStatus, state.total + '件', false);
    renderRows();
    return true;
  }

  function handleSummary(result) {
    if (!resultOk(result)) {
      setSubstatus(el.listStatus, errorLabel(result), true);
      return false;
    }
    state.summaryDays = Array.isArray(result.days) ? result.days : [];
    state.totalSeconds = Math.max(0, Math.floor(safeNumber(result.totalSeconds, 0)));
    renderSummary();
    return true;
  }

  function refresh() {
    if (!isVisible() || !state.canRead) return Promise.resolve();
    var token = ++state.refreshToken;
    var params = requestParams();
    var listRequest = request('plugin.timer.historyList', params);
    var summaryRequest = request('plugin.timer.historySummary', searchParams());
    return Promise.all([listRequest, summaryRequest]).then(function (results) {
      if (token !== state.refreshToken) return;
      var listGood = handleList(results[0]);
      var summaryGood = handleSummary(results[1]);
      if (!listGood && !summaryGood) setNotice('履歴を読み込めません。記録は保持されています。', true);
      else if (listGood || summaryGood) setNotice('', false);
    }, function () {
      if (token !== state.refreshToken) return;
      setNotice('履歴を読み込めません。記録は保持されています。', true);
    });
  }

  function refreshArchives() {
    if (!isVisible() || !state.canRead) return Promise.resolve();
    return request('plugin.timer.historyArchives', { offset: state.archiveOffset, limit: PAGE_SIZE }).then(function (result) {
      var archiveRows = result && Array.isArray(result.rows) ? result.rows : (result && Array.isArray(result.archives) ? result.archives : null);
      if (!resultOk(result) || !archiveRows) {
        setSubstatus(el.archivesStatus, errorLabel(result), true);
        return;
      }
      state.archives = archiveRows;
      state.archiveOffset = Math.max(0, Math.floor(safeNumber(result.offset, state.archiveOffset)));
      state.archiveTotal = Math.max(0, Math.floor(safeNumber(result.total, state.archives.length)));
      setSubstatus(el.archivesStatus, state.archiveTotal + '件', false);
      renderArchives();
    }, function () {
      setSubstatus(el.archivesStatus, '保管記録を読み込めません。', true);
    });
  }

  function downloadCsv(result) {
    if (!resultOk(result) || typeof result.csv !== 'string') {
      setNotice(errorLabel(result), true);
      return false;
    }
    if (typeof root.Blob !== 'function' || !root.URL || typeof root.URL.createObjectURL !== 'function') {
      setNotice('この画面ではCSVを保存できません。', true);
      return false;
    }
    var filename = text(result.filename || 'timer-history.csv').split(/[\\/]/).pop() || 'timer-history.csv';
    var blob;
    try { blob = new root.Blob([result.csv], { type: 'text/csv;charset=utf-8' }); } catch (_) {
      setNotice('この画面ではCSVを保存できません。', true);
      return false;
    }
    var url;
    try { url = root.URL.createObjectURL(blob); } catch (_) { return false; }
    var anchor = doc.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(anchor);
    try { if (typeof anchor.click === 'function') anchor.click(); } finally {
      if (anchor.parentNode && typeof anchor.parentNode.removeChild === 'function') anchor.parentNode.removeChild(anchor);
      var revoke = root.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
      if (revoke) revoke(function () { try { root.URL.revokeObjectURL(url); } catch (_) {} }, 0);
    }
    return true;
  }

  function downloadHistory() {
    if (!isVisible() || !state.canRead) return;
    request('plugin.timer.historyCsv', searchParams()).then(downloadCsv);
  }

  function downloadArchive(archiveId) {
    if (!isVisible() || !state.canRead || !archiveId) return;
    request('plugin.timer.historyArchiveCsv', { archiveId: archiveId }).then(downloadCsv);
  }

  function busyRun(runId, busy) {
    if (!runId) return;
    if (busy) state.busyRuns[runId] = true;
    else delete state.busyRuns[runId];
    renderRows();
  }

  function retryRun(row) {
    var runId = text(row && row.runId);
    if (!runId || !canWrite() || state.busyRuns[runId]) return;
    busyRun(runId, true);
    confirmAction('この記録を同じ予定へ再送しますか？').then(function (confirmed) {
      if (!confirmed || !canWrite() || !state.busyRuns[runId]) {
        busyRun(runId, false);
        return;
      }
      request('plugin.timer.historyRetry', { runId: runId }).then(function (result) {
        busyRun(runId, false);
        if (!resultOk(result)) setNotice(errorLabel(result), true);
        else { setNotice('再送を受け付けました。', false); refresh(); }
      });
    });
  }

  function deleteRun(row) {
    var runId = text(row && row.runId);
    if (!runId || !canWrite() || state.busyRuns[runId] || row.state === 'running') return;
    busyRun(runId, true);
    confirmAction('この履歴をローカルから削除しますか？カレンダーの予定は削除しません。').then(function (confirmed) {
      if (!confirmed || !canWrite() || !state.busyRuns[runId]) {
        busyRun(runId, false);
        return;
      }
      request('plugin.timer.historyDelete', { runId: runId }).then(function (result) {
        busyRun(runId, false);
        if (!resultOk(result)) setNotice(errorLabel(result), true);
        else { setNotice('履歴を削除しました。', false); refresh(); }
      });
    });
  }

  function saveHistorySettings(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (!canWrite() || state.busySettings) return;
    var maxRows = Number(el.maxRows && el.maxRows.value);
    var retentionDays = Number(el.retentionDays && el.retentionDays.value);
    if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 5000 || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) {
      setSubstatus(el.listStatus, '保存件数は1〜5000、保存日数は1〜90で指定してください。', true);
      return;
    }
    state.busySettings = true;
    updateWriteControls();
    request('plugin.timer.historySetSettings', { maxRows: maxRows, retentionDays: retentionDays }).then(function (result) {
      state.busySettings = false;
      updateWriteControls();
      if (!resultOk(result)) setNotice(errorLabel(result), true);
      else { renderSettings(result); setNotice('保存設定を更新しました。', false); refresh(); }
    });
  }

  function saveCalendarSettings(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (!canWrite() || state.busyCalendar || !el.calendarSection || el.calendarSection.hidden) return;
    var calendarId = text(el.calendarId && el.calendarId.value).trim().slice(0, 200);
    var mergeGapMinutes = Number(el.mergeGap && el.mergeGap.value);
    var minEventSeconds = Number(el.minEventSeconds && el.minEventSeconds.value);
    if (!Number.isInteger(mergeGapMinutes) || mergeGapMinutes < 0 || mergeGapMinutes > 1440 || !Number.isInteger(minEventSeconds) || minEventSeconds < 0 || minEventSeconds > 86400) {
      setSubstatus(el.calendarStatus, 'カレンダー設定の値を確認してください。', true);
      return;
    }
    state.busyCalendar = true;
    updateWriteControls();
    request('plugin.timer.historySetCalendarSettings', { calendarId: calendarId, mergeGapMinutes: mergeGapMinutes, minEventSeconds: minEventSeconds }).then(function (result) {
      state.busyCalendar = false;
      updateWriteControls();
      if (!resultOk(result)) setSubstatus(el.calendarStatus, errorLabel(result), true);
      else { renderCalendarSettings(result); setNotice('カレンダー設定を更新しました。', false); }
    });
  }

  function updateWriteControls() {
    var controls = doc.querySelectorAll ? doc.querySelectorAll('[data-write]') : [];
    var known = [el.historySettingsSave, el.calendarSettingsSave];
    for (var i = 0; i < known.length; i += 1) {
      if (known[i] && Array.prototype.indexOf.call(controls, known[i]) === -1) controls = Array.prototype.slice.call(controls).concat([known[i]]);
    }
    for (var j = 0; j < controls.length; j += 1) controls[j].disabled = !canWrite() || state.busySettings || state.busyCalendar;
    if (el.csv) el.csv.disabled = !state.canRead;
    if (el.archivesRefresh) el.archivesRefresh.disabled = !state.canRead;
    renderRows();
  }

  function applyPermission(payload) {
    state.hasPermissionEvent = true;
    state.canRead = payload && payload.read !== false;
    state.canWrite = !!(payload && payload.write === true);
    updateWriteControls();
    if (!state.canRead) setNotice('この画面は読み取り専用です。', false);
    else if (isVisible()) refresh();
  }

  function onMessage(event) {
    if (!event || state.closed || !root.parent || event.source !== root.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'marust:panel-activity') {
      var nextActive = msg.active !== false;
      if (nextActive === state.panelActive) return;
      var wasVisible = isVisible();
      state.panelActive = nextActive;
      if (wasVisible !== isVisible()) refreshForVisibility(wasVisible);
      return;
    }
    if (msg.type === 'marust:result') {
      var done = state.pending[String(msg.id)];
      if (done) done(msg.result);
      return;
    }
    if (msg.type !== 'marust:event') return;
    if (msg.name === 'perm') {
      applyPermission(msg.payload || {});
      return;
    }
    var payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
    var topic = payload.topic || msg.name;
    if (isVisible() && (topic === 'timer.history' || msg.name === 'timer.history')) refresh();
  }

  function onVisibility() {
    var wasVisible = !state.closed && state.panelActive && state.visible && state.inViewport;
    state.visible = !doc.hidden && doc.visibilityState !== 'hidden';
    refreshForVisibility(wasVisible);
  }

  function stopFallback() {
    var clear = root.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
    if (state.timer != null && clear) clear(state.timer);
    state.timer = null;
  }

  function scheduleFallback() {
    stopFallback();
    if (!isVisible()) return;
    var wait = root.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
    if (!wait) return;
    state.timer = wait(function tick() {
      state.timer = null;
      if (!isVisible()) return;
      refresh();
      scheduleFallback();
    }, FALLBACK_MS);
    if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
  }

  function cleanup() {
    if (state.closed) return;
    state.closed = true;
    state.visible = false;
    state.inViewport = false;
    stopFallback();
    if (state.observer && typeof state.observer.disconnect === 'function') {
      try { state.observer.disconnect(); } catch (_) {}
    }
    state.observer = null;
    state.observerTargets = [];
    state.targetVisibility = [];
    var clear = root.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
    if (clear) {
      Object.keys(state.rpcTimers).forEach(function (id) {
        try { clear(state.rpcTimers[id]); } catch (_) {}
        delete state.rpcTimers[id];
      });
    }
    state.rpcTimers = {};
    state.pending = {};
  }

  function bind() {
    if (root.addEventListener) root.addEventListener('message', onMessage);
    if (doc.addEventListener) doc.addEventListener('visibilitychange', onVisibility);
    installVisibilityObserver();
    if (root.addEventListener) {
      root.addEventListener('pagehide', cleanup);
      root.addEventListener('unload', cleanup);
    }
    if (el.filters) el.filters.addEventListener('submit', function (event) {
      event.preventDefault();
      state.offset = 0;
      refresh();
    });
    if (el.csv) el.csv.addEventListener('click', downloadHistory);
    if (el.prev) el.prev.addEventListener('click', function () {
      state.offset = Math.max(0, state.offset - state.pageSize);
      refresh();
    });
    if (el.next) el.next.addEventListener('click', function () {
      if (state.offset + state.pageSize >= state.total) return;
      state.offset += state.pageSize;
      refresh();
    });
    if (el.archivesRefresh) el.archivesRefresh.addEventListener('click', refreshArchives);
    if (el.archivesPrev) el.archivesPrev.addEventListener('click', function () {
      state.archiveOffset = Math.max(0, state.archiveOffset - PAGE_SIZE);
      refreshArchives();
    });
    if (el.archivesNext) el.archivesNext.addEventListener('click', function () {
      if (state.archiveOffset + PAGE_SIZE >= state.archiveTotal) return;
      state.archiveOffset += PAGE_SIZE;
      refreshArchives();
    });
    if (el.historySettings) el.historySettings.addEventListener('submit', saveHistorySettings);
    if (el.calendarSettings) el.calendarSettings.addEventListener('submit', saveCalendarSettings);
  }

  function load() {
    if (el.timezone) el.timezone.textContent = state.timeZone;
    updateWriteControls();
    request('plugin.timer.historySettings', {}).then(function (result) {
      if (resultOk(result)) renderSettings(result);
      else setSubstatus(el.listStatus, errorLabel(result), true);
    });
    request('plugin.timer.historyCalendarSettings', {}).then(renderCalendarSettings);
    refreshArchives();
    refresh();
    scheduleFallback();
  }

  var api = {
    formatSeconds: formatSeconds,
    dateKey: dateKey,
    formatDateTime: formatDateTime,
    resolveTimeZone: resolveTimeZone,
    requestParams: requestParams,
    searchParams: searchParams,
    renderRows: renderRows,
    refresh: refresh,
    refreshArchives: refreshArchives,
    downloadCsv: downloadCsv,
    cleanup: cleanup,
    state: state,
    onMessage: onMessage,
    applyPermission: applyPermission,
    stopFallback: stopFallback
  };
  root.timerHistory = api;
  root.__timerHistory = api;
  bind();
  load();
}(typeof window !== 'undefined' ? window : this));
