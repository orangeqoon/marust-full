'use strict';

// Dockview の独立ポップアップだけ、NeonTimer 風の見た目を使う。
// タイマー状態・保存・操作は常に親の丸スト側を共有し、UIだけを切り替える。
(function markNeonCompactPopout() {
  let detached = false;
  try {
    const topWindow = window.top;
    detached = !!(topWindow && topWindow !== window && topWindow.opener);
  } catch (_) { detached = false; }
  if (detached) document.body.classList.add('neon-compact');
}());

const display = document.getElementById('display');
const statusEl = document.getElementById('status');
const legacy = document.getElementById('legacy');
const errorEl = document.getElementById('error');
const hoursInput = document.getElementById('hours');
const minutesInput = document.getElementById('minutes');
const secondsInput = document.getElementById('seconds');
const titleInput = document.getElementById('title');
const categoryInput = document.getElementById('category');
const countdownButton = document.getElementById('mode-countdown');
const countupButton = document.getElementById('mode-countup');
const durationButton = document.getElementById('apply-duration');
const presetBox = document.getElementById('presets');
const progressBar = document.getElementById('progress-bar');
const pauseDuration = document.getElementById('pause-duration');
const calendarReconnect = document.getElementById('calendar-reconnect');
const calendarStatus = document.getElementById('calendar-status');
const historyToggle = document.getElementById('history-toggle');
const recentHistory = document.getElementById('recent-history');
const recentHistoryStatus = document.getElementById('recent-history-status');
const recentHistoryRows = document.getElementById('recent-history-rows');

// フォント・表示設定
const fontBtn = document.getElementById('font-btn');
const fontDialog = document.getElementById('font-dialog');
const fontSelect = document.getElementById('font-select');
const fontCustomInput = document.getElementById('font-custom-input');
const timerSizeInput = document.getElementById('timer-size-input');
const titleSizeInput = document.getElementById('title-size-input');
const zoomInput = document.getElementById('zoom-input');
const spacingInput = document.getElementById('spacing-input');
const fontCancel = document.getElementById('font-cancel');
const fontApply = document.getElementById('font-apply');
const ghostHudBtn = document.getElementById('ghost-hud-btn');
const ghostClickThroughInput = document.getElementById('ghost-click-through');
const ghostScaleInput = document.getElementById('ghost-scale-input');
const ghostOpacityInput = document.getElementById('ghost-opacity-input');
const ghostResetPosBtn = document.getElementById('ghost-reset-pos');

const PRESET_STEPS = [300, 900, 1800, 3600, 3600, 3600];
const MAX_SEC = 24 * 3600;
let presetValues = [];
let running = false;
let ghostEnabled = false;
let currentDurationSec = 300;

let seq = 0;
let pendingLabelSave = null;
let localLabelsDirty = false;
let panelActive = true;
let tickCount = 0;

function call(method, params) {
  seq += 1;
  parent.postMessage({
    type: 'marust:call',
    id: String(seq),
    method: method,
    params: params || {}
  }, location.origin);
  return String(seq);
}

function errorText(code) {
  if (code === 'session-active') return '別のセッションが動いています';
  if (code === 'bad-duration') return '時間は 1 秒から 24 時間までです';
  if (code === 'bad-title') return '題名は 200 文字までです';
  if (code === 'bad-category') return 'カテゴリは 100 文字までです';
  if (code === 'running') return '動作中は時間を変更できません';
  if (code === 'bad-preset') return 'その時間にはできません';
  if (code === 'bad-mode') return 'モードを選べません';
  return '操作できません';
}

function recentHistoryText(value) {
  return value == null || value === '' ? '—' : String(value);
}

function paintRecentHistory(rows) {
  if (!recentHistoryRows) return;
  while (recentHistoryRows.firstChild) recentHistoryRows.removeChild(recentHistoryRows.firstChild);
  const list = Array.isArray(rows) ? rows.slice(0, 5) : [];
  if (!list.length) {
    if (recentHistoryStatus) recentHistoryStatus.textContent = '履歴はありません。';
    return;
  }
  if (recentHistoryStatus) recentHistoryStatus.textContent = list.length + '件';
  list.forEach((row) => {
    const item = document.createElement('div');
    item.className = 'recent-history-item';
    const title = document.createElement('strong');
    title.textContent = recentHistoryText(row && row.title);
    const meta = document.createElement('span');
    const category = recentHistoryText(row && row.category);
    const elapsed = recentHistoryText(row && row.elapsedSec) + '秒';
    meta.textContent = category + ' / ' + elapsed;
    item.appendChild(title);
    item.appendChild(meta);
    recentHistoryRows.appendChild(item);
  });
}

let calendarFeedback = '';
let calendarConnecting = false;
let calendarStatusRequest = null;
const calendarRequests = new Map();
function calendarRequest(method, params) {
  const id = 'timer-calendar-' + (++seq);
  return new Promise((resolve) => {
    const timeout = window.setTimeout(() => { calendarRequests.delete(id); resolve({ ok: false, error: 'timeout' }); }, 15000);
    calendarRequests.set(id, { resolve, timeout });
    parent.postMessage({ type: 'marust:relay', id, method, params: params || {} }, location.origin);
  });
}
function calendarError(code) { return typeof code === 'string' && /^[a-z0-9-]{1,40}$/.test(code) ? code : 'failed'; }
function readCalendarStatus() {
  if (!calendarStatus) return Promise.resolve();
  if (calendarStatusRequest) return calendarStatusRequest;
  calendarStatusRequest = calendarRequest('auth.calendarStatus', {}).then((result) => {
    if (calendarConnecting) return;
    const names = { none: '未接続（Googleアプリの設定が必要です）', 'keys-only': 'Googleログインが必要です', 'logged-in': '接続済み', expired: '認証期限切れです。つなぎ直してください' };
    calendarStatus.textContent = result && result.ok && names[result.state] ? names[result.state] : '接続状態を取得できません: ' + calendarError(result && result.error);
    if (calendarFeedback) calendarStatus.textContent += ' / ' + calendarFeedback;
  }).finally(() => { calendarStatusRequest = null; });
  return calendarStatusRequest;
}
const calendarConnection = createCalendarConnection({
  call: calendarRequest, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
  onState(state) {
    calendarConnecting = state.state === 'pending';
    if (calendarReconnect) calendarReconnect.disabled = calendarConnecting;
    if (calendarConnecting) { calendarFeedback = ''; if (calendarStatus) calendarStatus.textContent = 'ブラウザでGoogle認証を完了してください…'; }
    else { calendarFeedback = state.state === 'succeeded' ? 'つなぎ直しました' : 'つなぎ直しに失敗しました: ' + calendarError(state.error); readCalendarStatus(); }
  }
});
function reconnectCalendar() { return calendarConnection.start(); }
window.addEventListener('pagehide', () => {
  calendarConnection.dispose();
  calendarRequests.forEach((request) => { window.clearTimeout(request.timeout); request.resolve({ ok: false, error: 'closed' }); });
  calendarRequests.clear();
});
calendarConnection.resume();

function focused(el) {
  return document.activeElement === el;
}

function fillDuration(total) {
  const sec = Number(total);
  if (!Number.isFinite(sec)) return;
  if (focused(hoursInput) || focused(minutesInput) || focused(secondsInput)) return;
  if (window.marustPanelFieldDirty && [hoursInput, minutesInput, secondsInput].some(window.marustPanelFieldDirty)) return;
  const whole = Math.max(0, Math.floor(sec));
  hoursInput.value = String(Math.floor(whole / 3600));
  minutesInput.value = String(Math.floor((whole % 3600) / 60));
  secondsInput.value = String(whole % 60);
}

function apply(result) {
  if (!result || result.ok === false) {
    errorEl.textContent = errorText(result && result.error);
    return;
  }
  errorEl.textContent = '';
  if (typeof result.display === 'string') display.textContent = result.display;
  statusEl.textContent = result.running ? '動作中' : (result.pausedSec > 0 ? '一時停止中（止めてから ' + clockText(result.pausedSec) + '）' : '停止');
  running = !!result.running;
  if (typeof result.ghostEnabled === 'boolean') {
    ghostEnabled = result.ghostEnabled;
    if (ghostHudBtn) {
      ghostHudBtn.setAttribute('aria-pressed', ghostEnabled ? 'true' : 'false');
      ghostHudBtn.textContent = ghostEnabled ? '👻 ゴースト: ON' : '👻 ゴースト';
    }
  }
  if (result.ghostOptions && typeof result.ghostOptions === 'object' && (!fontDialog || !fontDialog.open)) {
    if (ghostClickThroughInput && typeof result.ghostOptions.clickThrough === 'boolean') {
      ghostClickThroughInput.checked = result.ghostOptions.clickThrough;
    }
    if (ghostScaleInput && typeof result.ghostOptions.scale === 'number') {
      ghostScaleInput.value = String(Math.round(result.ghostOptions.scale * 100));
    }
    if (ghostOpacityInput && typeof result.ghostOptions.opacity === 'number') {
      ghostOpacityInput.value = String(Math.round(result.ghostOptions.opacity * 100));
    }
  }
  legacy.hidden = result.pluginMode !== 'legacy';
  countdownButton.setAttribute('aria-pressed', result.mode === 'countdown' ? 'true' : 'false');
  countupButton.setAttribute('aria-pressed', result.mode === 'countup' ? 'true' : 'false');
  const locked = !!result.running;
  hoursInput.disabled = locked;
  minutesInput.disabled = locked;
  secondsInput.disabled = locked;
  durationButton.disabled = locked;

  if (typeof result.durationSec === 'number') {
    currentDurationSec = result.durationSec;
    fillDuration(result.durationSec);
  }

  // ポーズ中（一時停止）の休憩時間計測表示
  if (!result.running && typeof result.pausedSec === 'number' && result.pausedSec > 0) {
    pauseDuration.textContent = 'Paused: ' + clockText(result.pausedSec);
    pauseDuration.classList.remove('hidden');
    display.classList.add('paused');
  } else {
    pauseDuration.classList.add('hidden');
    display.classList.remove('paused');
  }

  // プログレスバー & タイムアップ（超過）ネオン演出
  if (progressBar) {
    const total = currentDurationSec > 0 ? currentDurationSec : 1;
    if (result.mode === 'countdown') {
      const remaining = typeof result.remainingSec === 'number' ? result.remainingSec : 0;
      const pct = Math.max(0, Math.min(100, (remaining / total) * 100));
      progressBar.style.width = pct + '%';
      if (remaining <= 0 && result.running) {
        progressBar.classList.add('time-up-bar');
        display.classList.add('time-up');
      } else {
        progressBar.classList.remove('time-up-bar');
        display.classList.remove('time-up');
      }
    } else {
      // カウントアップモード（超過中または直接カウントアップ）
      progressBar.style.width = '100%';
      progressBar.classList.add('time-up-bar');
      display.classList.add('time-up');
    }
  }

  if (!focused(titleInput) && !localLabelsDirty && !(window.marustPanelFieldDirty && window.marustPanelFieldDirty(titleInput)) && typeof result.title === 'string') titleInput.value = result.title;
  if (!focused(categoryInput) && !localLabelsDirty && !(window.marustPanelFieldDirty && window.marustPanelFieldDirty(categoryInput)) && typeof result.category === 'string') categoryInput.value = result.category;
  if (Array.isArray(result.presets)) paintPresets(result.presets);
}

function clockText(total) {
  const sec = Math.max(0, Math.floor(total));
  const pad = (n) => (n < 10 ? '0' : '') + n;
  return pad(Math.floor(sec / 3600)) + ':' + pad(Math.floor((sec % 3600) / 60)) + ':' + pad(sec % 60);
}

function fillDatalist(id, values) {
  const list = document.getElementById(id);
  if (!list) return;
  while (list.firstChild) list.removeChild(list.firstChild);
  values.slice(0, 50).forEach((text) => {
    const option = document.createElement('option');
    option.value = text;
    list.appendChild(option);
  });
}

function labels() {
  return { title: titleInput.value, category: categoryInput.value };
}

function totalSeconds() {
  const hours = Number(hoursInput.value);
  const minutes = Number(minutesInput.value);
  const seconds = Number(secondsInput.value);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || !Number.isInteger(seconds)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

const fanoutHintEl = document.getElementById('fanout-hint');
const SITE_LABELS = {
  youtube: 'YouTube',
  twitch: 'Twitch',
  kick: 'Kick',
  twitcasting: 'ツイキャス',
  niconico: 'ニコ生',
  fc2: 'FC2',
  soop: 'SOOP',
  kukulu: 'Kukulu',
  picarto: 'Picarto',
  rumble: 'Rumble'
};
let draftTimer = null;

function applyTitlePluginState(st) {
  if (!st || typeof st !== 'object') return;
  const hasDraft = localLabelsDirty || !!(window.marustPanelFieldDirty && (window.marustPanelFieldDirty(titleInput) || window.marustPanelFieldDirty(categoryInput)));
  if (!focused(titleInput) && !localLabelsDirty && !(window.marustPanelFieldDirty && window.marustPanelFieldDirty(titleInput)) && typeof st.title === 'string' && (st.title || !titleInput.value)) {
    if (titleInput.value !== st.title) {
      titleInput.value = st.title;
      if (!hasDraft) call('plugin.timer.setTitle', { title: st.title });
    }
  }
  if (!focused(categoryInput) && !localLabelsDirty && !(window.marustPanelFieldDirty && window.marustPanelFieldDirty(categoryInput)) && typeof st.category === 'string' && (st.category || !categoryInput.value)) {
    if (categoryInput.value !== st.category) {
      categoryInput.value = st.category;
      if (!hasDraft) call('plugin.timer.setTitle', { category: st.category });
    }
  }
  if (!fanoutHintEl) return;
  const rows = Array.isArray(st.siteResults) ? st.siteResults.filter((r) => r && r.mode !== 'legacy') : [];
  if (st.phase === 'sending') {
    fanoutHintEl.textContent = '【タイトル変更プラグイン】現在、各配信サイトへ題名・カテゴリを送信中です…';
    return;
  }
  if (rows.length > 0) {
    const parts = rows.map((r) => {
      const name = SITE_LABELS[r.site] || r.site;
      if (r.result === 'ok') return name + ':✓反映済';
      if (r.message === 'not-configured' || r.message === 'not-configured-timeout') return name + ':⚠未設定';
      if (r.result === 'error') return name + ':×失敗';
      return name + ':待機中';
    });
    fanoutHintEl.textContent = '【タイトル変更プラグイン同期中】 ' + parts.join(' ／ ');
  } else {
    fanoutHintEl.textContent = '【タイトル変更プラグイン同期中】ホーム・題名パネルと題名・カテゴリを共有しています。開始すると全サイトへ反映します。';
  }
}

function pushDraftToTitlePlugin() {
  localLabelsDirty = true;
  const f = labels();
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    pendingLabelSave = { id: call('plugin.timer.setTitle', f), labels: f };
    call('favorites.get', { title: f.title, category: f.category, source: 'timer' });
  }, 250);
}

function displayPollingAllowed() {
  return panelActive && !document.hidden;
}

function refreshDisplay() {
  if (!displayPollingAllowed()) return;
  call('favorites.get', {});
  call('plugin.timer.getState', {});
  call('plugin.timer.historyList', { offset: 0, limit: 5 });
  readCalendarStatus();
}

function pollDisplayState() {
  if (!displayPollingAllowed()) return;
  call('plugin.timer.getState', {});
  tickCount += 1;
  if (tickCount % 15 === 0) call('favorites.get', {});
  if (tickCount % 10 === 0) {
    call('plugin.timer.historyList', { offset: 0, limit: 5 });
    readCalendarStatus();
  }
}

let wasDisplayPollingAllowed = displayPollingAllowed();
function syncDisplayPolling() {
  const allowed = displayPollingAllowed();
  if (allowed && !wasDisplayPollingAllowed) refreshDisplay();
  wasDisplayPollingAllowed = allowed;
}

function syncExternalLabel(input, value) {
  if (!input || typeof value !== 'string' || !value.trim() || focused(input)) return false;
  if (input.value !== value) input.value = value;
  if (window.marustPanelReleaseFields) window.marustPanelReleaseFields([input]);
  return true;
}

window.addEventListener('message', (event) => {
  if (!event || event.source !== parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'marust:event') {
    calendarConnection.notify({ name: msg.name, payload: msg.payload });
    const evPayload = msg.payload && typeof msg.payload === 'object' ? msg.payload : null;
    if (msg.name === 'plugin.dataChanged' && evPayload && evPayload.topic === 'voice.command') {
      const p = evPayload.params && typeof evPayload.params === 'object' ? evPayload.params : {};
      if (evPayload.intent === 'set_title' && syncExternalLabel(titleInput, p.title)) {
        if (!(window.marustPanelFieldDirty && window.marustPanelFieldDirty(categoryInput))) localLabelsDirty = false;
      } else if (evPayload.intent === 'set_category' && syncExternalLabel(categoryInput, p.category)) {
        if (!(window.marustPanelFieldDirty && window.marustPanelFieldDirty(titleInput))) localLabelsDirty = false;
      }
    } else if (msg.name === 'stream.metadata.changed' && evPayload && evPayload.source !== 'timer' && evPayload.source !== 'draft') {
      const tChanged = syncExternalLabel(titleInput, evPayload.title);
      const cChanged = syncExternalLabel(categoryInput, evPayload.category);
      if ((tChanged || cChanged) && !(window.marustPanelFieldDirty && (window.marustPanelFieldDirty(titleInput) || window.marustPanelFieldDirty(categoryInput)))) {
        localLabelsDirty = false;
      }
    }
  }
  if (msg.type === 'marust:result' && calendarRequests.has(msg.id)) {
    const request = calendarRequests.get(msg.id);
    calendarRequests.delete(msg.id); window.clearTimeout(request.timeout);
    request.resolve(msg.result || { ok: false, error: 'bad-response' });
    return;
  }
  if (msg.type === 'marust:panel-activity') {
    const next = msg.active !== false;
    if (next === panelActive) return;
    panelActive = next;
    syncDisplayPolling();
    return;
  }
  if (msg.type === 'marust:result') {
    const result = msg.result;
    if (pendingLabelSave && msg.id === pendingLabelSave.id) {
      const saved = pendingLabelSave.labels;
      pendingLabelSave = null;
      if (result && result.ok !== false && titleInput.value === saved.title && categoryInput.value === saved.category) {
        localLabelsDirty = false;
        if (window.marustPanelReleaseFields) window.marustPanelReleaseFields([titleInput, categoryInput]);
      }
    }
    if (result && Array.isArray(result.rows)) {
      if (result.rows.some((row) => row && (Object.prototype.hasOwnProperty.call(row, 'startedAt') || Object.prototype.hasOwnProperty.call(row, 'elapsedSec')))) {
        paintRecentHistory(result.rows);
        return;
      }
    }
    if (result && typeof result.state === 'string' && calendarStatus && !Object.prototype.hasOwnProperty.call(result, 'running')) {
      const labels = { none: '未接続', 'keys-only': '再認証が必要', 'logged-in': '接続済み', expired: '再認証が必要' };
      calendarStatus.textContent = labels[result.state] || '状態不明';
      return;
    }
    if (result && Array.isArray(result.titles) && Array.isArray(result.categories)) {
      fillDatalist('fav-titles', result.titles);
      fillDatalist('fav-categories', result.categories);
      if (result.state) applyTitlePluginState(result.state);
      return;
    }
    apply(result);
  }
});

// タイマー数字のクリックで開始 / 一時停止トグル
display.addEventListener('click', () => {
  if (running) {
    call('plugin.timer.stop', {});
  } else {
    const f = labels();
    call('favorites.get', { title: f.title, category: f.category, source: 'timer' });
    call('plugin.timer.start', labels());
  }
});

countdownButton.addEventListener('click', () => {
  call('plugin.timer.setMode', { mode: 'countdown' });
});

countupButton.addEventListener('click', () => {
  call('plugin.timer.setMode', { mode: 'countup' });
});

document.getElementById('duration').addEventListener('submit', (event) => {
  event.preventDefault();
  const seconds = totalSeconds();
  call('plugin.timer.setDuration', { seconds: seconds });
});

document.getElementById('start').addEventListener('click', () => {
  const f = labels();
  call('favorites.get', { title: f.title, category: f.category, source: 'timer' });
  call('plugin.timer.start', labels());
});

document.getElementById('stop').addEventListener('click', () => {
  call('plugin.timer.stop', {});
});

document.getElementById('reset').addEventListener('click', () => {
  call('plugin.timer.reset', {});
});

titleInput.addEventListener('input', pushDraftToTitlePlugin);
titleInput.addEventListener('change', pushDraftToTitlePlugin);

categoryInput.addEventListener('input', pushDraftToTitlePlugin);
categoryInput.addEventListener('change', pushDraftToTitlePlugin);

if (calendarReconnect) calendarReconnect.addEventListener('click', reconnectCalendar);
if (historyToggle && recentHistory) {
  historyToggle.addEventListener('click', () => {
    const open = !recentHistory.hidden;
    recentHistory.hidden = open;
    historyToggle.setAttribute('aria-expanded', open ? 'false' : 'true');
  });
}

function presetLabel(sec) {
  if (sec === 0) return 'SET';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  let out = '';
  if (h) out += h + 'H';
  if (m) out += m + '分';
  if (s || !out) out += s + '秒';
  return out;
}

function paintPresets(values) {
  if (values.length === presetValues.length && values.every((v, i) => v === presetValues[i])) return;
  presetValues = values.slice();
  while (presetBox.firstChild) presetBox.removeChild(presetBox.firstChild);
  values.forEach((sec, i) => {
    const cell = document.createElement('div');
    cell.className = 'preset-cell p' + ((i % 6) + 1);

    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'preset';
    go.textContent = presetLabel(sec);
    go.title = presetLabel(sec) + ' で、いますぐ始めます';
    go.addEventListener('click', () => {
      const fields = labels();
      call('favorites.get', { title: fields.title, category: fields.category, source: 'timer' });
      call('plugin.timer.startPreset', { seconds: sec, title: fields.title, category: fields.category });
    });

    const arrows = document.createElement('div');
    arrows.className = 'arrows';

    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'arrow';
    up.textContent = '▲';
    up.title = presetLabel(PRESET_STEPS[i]) + ' 増やす';
    up.addEventListener('click', () => {
      call('plugin.timer.setPreset', { index: i, seconds: Math.min(MAX_SEC, sec + PRESET_STEPS[i]) });
    });

    const down = document.createElement('button');
    down.type = 'button';
    down.className = 'arrow';
    down.textContent = '▼';
    down.title = presetLabel(PRESET_STEPS[i]) + ' 減らす';
    down.addEventListener('click', () => {
      call('plugin.timer.setPreset', { index: i, seconds: Math.max(60, sec - PRESET_STEPS[i]) });
    });

    arrows.appendChild(up);
    arrows.appendChild(down);
    cell.appendChild(go);
    cell.appendChild(arrows);
    presetBox.appendChild(cell);
  });
}

// フォント & 表示設定の保存・復元
function applyFontStyles(settings) {
  const root = document.documentElement;
  if (settings.font) {
    root.style.setProperty('--timer-font-family', `"${settings.font}", "Cascadia Mono", Consolas, monospace`);
  }
  if (settings.timerSize) {
    root.style.setProperty('--timer-font-size', settings.timerSize + 'px');
  }
  if (settings.titleSize && titleInput) {
    titleInput.style.fontSize = settings.titleSize + 'px';
  }
  if (settings.zoom) {
    root.style.setProperty('--app-zoom', settings.zoom);
  }
  if (settings.spacing) {
    root.style.setProperty('--timer-letter-spacing', settings.spacing + 'px');
  }
}

function loadSavedSettings() {
  try {
    const saved = localStorage.getItem('marust_timer_ui_settings');
    if (!saved) return;
    const data = JSON.parse(saved);
    applyFontStyles(data);
    if (fontSelect && data.font) {
      if (Array.from(fontSelect.options).some(o => o.value === data.font)) {
        fontSelect.value = data.font;
      } else {
        fontSelect.value = 'custom';
        if (fontCustomInput) {
          fontCustomInput.classList.remove('hidden');
          fontCustomInput.value = data.font;
        }
      }
    }
    if (timerSizeInput && data.timerSize) timerSizeInput.value = data.timerSize;
    if (titleSizeInput && data.titleSize) titleSizeInput.value = data.titleSize;
    if (zoomInput && data.zoom) zoomInput.value = data.zoom;
    if (spacingInput && data.spacing) spacingInput.value = data.spacing;
  } catch (_) {}
}

if (fontBtn && fontDialog) {
  fontBtn.addEventListener('click', () => {
    fontDialog.showModal();
  });
  if (fontSelect && fontCustomInput) {
    fontSelect.addEventListener('change', () => {
      if (fontSelect.value === 'custom') {
        fontCustomInput.classList.remove('hidden');
        fontCustomInput.focus();
      } else {
        fontCustomInput.classList.add('hidden');
      }
    });
  }
  if (fontCancel) {
    fontCancel.addEventListener('click', () => fontDialog.close());
  }
  if (fontApply) {
    fontApply.addEventListener('click', () => {
      const selectedFont = fontSelect.value === 'custom' ? (fontCustomInput.value.trim() || '') : fontSelect.value;
      const settings = {
        font: selectedFont,
        timerSize: timerSizeInput ? timerSizeInput.value : '64',
        titleSize: titleSizeInput ? titleSizeInput.value : '18',
        zoom: zoomInput ? zoomInput.value : '1.0',
        spacing: spacingInput ? spacingInput.value : '-1'
      };
      applyFontStyles(settings);
      try {
        localStorage.setItem('marust_timer_ui_settings', JSON.stringify(settings));
      } catch (_) {}
      const ghostPatch = {};
      if (ghostClickThroughInput) ghostPatch.clickThrough = ghostClickThroughInput.checked;
      if (ghostScaleInput) {
        const s = Number(ghostScaleInput.value);
        if (Number.isFinite(s) && s >= 50 && s <= 200) ghostPatch.scale = s / 100;
      }
      if (ghostOpacityInput) {
        const o = Number(ghostOpacityInput.value);
        if (Number.isFinite(o) && o >= 30 && o <= 100) ghostPatch.opacity = o / 100;
      }
      if (Object.keys(ghostPatch).length) {
        call('plugin.timer.setGhostHud', ghostPatch);
      }
      fontDialog.close();
    });
  }
}

if (ghostResetPosBtn) {
  ghostResetPosBtn.addEventListener('click', () => {
    call('plugin.timer.setGhostHud', { resetPosition: true });
  });
}

if (ghostHudBtn) {
  ghostHudBtn.addEventListener('click', () => {
    call('plugin.timer.setGhostHud', { enabled: !ghostEnabled });
  });
}

if (document.addEventListener) document.addEventListener('visibilitychange', syncDisplayPolling);
loadSavedSettings();
refreshDisplay();
setInterval(pollDisplayState, 1000);
