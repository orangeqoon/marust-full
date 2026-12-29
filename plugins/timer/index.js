'use strict';

/**
 * タイマー（manifest v2 / inproc）。
 * 経過は開始時刻との差。モードとセット時間だけを ctx.dataDir/settings.json に残す。
 * 旧 marust_timer_settings.json は初回だけ読み、消さない。
 * legacy ではセッションを動かさない。shadow / live だけ start / end する。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { createHistory } = require('./lib/history');

const MAX_SEC = 24 * 60 * 60;
const MAX_MS = MAX_SEC * 1000;
const DEFAULT_SEC = 5 * 60;
const DEFAULT_PRESETS = [5 * 60, 15 * 60, 30 * 60, 60 * 60, 2 * 3600, 3 * 3600];
const COUNTUP_PLANNED_SEC = 3600;
const TICK_MS = 1000;
const TITLE_MAX = 200;
const CATEGORY_MAX = 100;
const LEGACY_FILE = 'marust_timer_settings.json';
const SETTINGS_FILE = 'settings.json';
const GHOST_FILE = 'ghost.json';
const GHOST_UI_FILE = 'ghost_ui.json';
const RUNTIME_FILE = 'runtime.json';
const LEGACY_NOTICE = 'legacy: 記録・題名送信はしません';

function createTimer(options) {
  const opts = options || {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setTimer = typeof opts.setInterval === 'function' ? opts.setInterval : setInterval;
  const clearTimer = typeof opts.clearInterval === 'function' ? opts.clearInterval : clearInterval;

  let ctx = null;
  let mode = 'countdown';
  let durationSec = DEFAULT_SEC;
  let presets = DEFAULT_PRESETS.slice();
  let title = '';
  let category = '';
  let runTitle = '';
  let runCategory = '';
  let running = false;
  let originMs = 0;
  let frozenElapsedMs = 0;
  let ownsSession = false;
  let sessionId = '';
  let runId = '';
  let independentSeq = 0;
  // カウントダウン終了後の表示だけは終了時点を 0 秒にする。
  // rawElapsedMs() は履歴・カレンダー用の総経過時間として従来どおり保持する。
  let countupStartElapsedMs = 0;
  let history = null;
  let historySyncStarted = false;
  let handle = null;
  let stoppedAtMs = 0;
  let destroyed = false;
  let ghostEnabled = false;
  let ghostChild = null;
  let twitchCategory = '';
  let lastTwitchSyncAt = 0;

  function bind(next) {
    if (next) ctx = next;
  }

  function log(level, message) {
    if (ctx && typeof ctx.logger === 'function') ctx.logger(level, message);
  }

  function pluginMode() {
    if (!ctx || typeof ctx.mode !== 'function') return 'legacy';
    try {
      const value = ctx.mode();
      if (value === 'legacy' || value === 'shadow' || value === 'live') return value;
    } catch (_) {
      return 'legacy';
    }
    return 'legacy';
  }

  function recording() {
    const value = pluginMode();
    return value === 'shadow' || value === 'live';
  }

  function ensureHistory() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return null;
    if (!history) history = typeof opts.history === 'object' && opts.history ? opts.history : createHistory({
      dir: ctx.dataDir,
      now: () => new Date(now())
    });
    try { history.load(); } catch (_) { log('warn', 'history-not-loaded'); }
    return history;
  }

  function emitBusData(payload) {
    if (!ctx) return;
    try {
      if (ctx.bus && typeof ctx.bus.publish === 'function') {
        ctx.bus.publish('plugin.dataChanged', payload);
        return;
      }
    } catch (_) { /* notification failure must not stop the timer */ }
    // Test/legacy contexts may only expose the older emit hook.
    try { if (typeof ctx.emit === 'function') ctx.emit('plugin.dataChanged', payload); } catch (_) {}
  }

  function emitHistoryChanged() {
    emitBusData({ topic: 'timer.history' });
  }

  function emitTimerCalendar(eventName, payload) {
    emitBusData(Object.assign({ topic: 'timer.calendar', event: eventName }, payload || {}));
  }

  function newIndependentSessionId(startedAtMs) {
    independentSeq += 1;
    const t = Number.isFinite(Number(startedAtMs)) ? Math.trunc(Number(startedAtMs)) : now();
    return 'timer-' + t.toString(36) + '-' + independentSeq.toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  }

  function updateHistoryElapsed() {
    if (!runId || !history) return;
    const elapsed = Math.floor(Math.min(MAX_MS, Math.max(0, rawElapsedMs())) / 1000);
    try { history.updateElapsed(runId, elapsed, new Date(now()).toISOString()); } catch (_) {}
  }

  function checkpointHistory() {
    if (!runId || !history) return;
    const elapsed = Math.floor(Math.min(MAX_MS, Math.max(0, rawElapsedMs())) / 1000);
    try { history.checkpoint(runId, elapsed, new Date(now()).toISOString()); } catch (_) {}
  }

  function finishHistory(state, reason) {
    if (!runId || !history) return { ok: true };
    const id = runId;
    const elapsed = Math.floor(Math.min(MAX_MS, Math.max(0, rawElapsedMs())) / 1000);
    let result;
    try {
      result = history.finish({
        runId: id,
        state: state,
        reason: reason,
        endedAt: new Date(now()).toISOString(),
        elapsedSec: elapsed
      });
    } catch (_) {
      result = { ok: false, error: 'unavailable' };
    }
    runId = '';
    sessionId = '';
    emitHistoryChanged();
    return result || { ok: false, error: 'unavailable' };
  }

  function startHistory(startedAt, sessionResult, sessionTitle, sessionCategory) {
    const returnedId = sessionResult && sessionResult.sessionId ? String(sessionResult.sessionId) : '';
    if (returnedId) sessionId = returnedId;
    else if (!ownsSession && recording() && !sessionId) sessionId = newIndependentSessionId(startedAt);
    const store = ensureHistory();
    if (!store) return { ok: false, error: 'unavailable' };
    let result;
    try {
      result = store.start({
        sessionId: sessionId,
        title: sessionTitle,
        category: sessionCategory,
        startedAt: new Date(startedAt).toISOString(),
        mode: pluginMode()
      });
    } catch (_) {
      return { ok: false, error: 'unavailable' };
    }
    if (result && result.ok && result.row) runId = result.row.runId;
    if (result && result.ok && !result.existing) emitHistoryChanged();
    return result || { ok: false, error: 'unavailable' };
  }

  function rawElapsedMs() {
    if (!running) return frozenElapsedMs;
    const raw = now() - originMs;
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, raw);
  }

  function formatSec(total) {
    const sec = Math.max(0, Math.min(MAX_SEC, total | 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => (n < 10 ? '0' : '') + n;
    return pad(h) + ':' + pad(m) + ':' + pad(s);
  }

  function numbers(ms) {
    const capped = Math.min(MAX_MS, Math.max(0, ms));
    const shownElapsedMs = mode === 'countup' && countupStartElapsedMs > 0
      ? Math.max(0, capped - countupStartElapsedMs)
      : capped;
    const elapsedSec = Math.floor(shownElapsedMs / 1000);
    let remainingSec = 0;
    if (mode === 'countdown') {
      remainingSec = Math.ceil(Math.max(0, durationSec * 1000 - capped) / 1000);
    }
    const shown = mode === 'countdown' ? remainingSec : elapsedSec;
    return {
      display: formatSec(shown),
      remainingSec: remainingSec,
      elapsedSec: elapsedSec
    };
  }

  function overlayValues() {
    const view = numbers(Math.min(MAX_MS, rawElapsedMs()));
    return {
      display: view.display,
      remainingSec: view.remainingSec,
      elapsedSec: view.elapsedSec,
      mode: mode,
      state: running ? 'running' : 'stopped',
      title: running ? runTitle : title,
      category: twitchCategory || (running ? runCategory : category)
    };
  }

  function publish() {
    if (!ctx || !ctx.overlay || typeof ctx.overlay.publish !== 'function') return;
    const values = overlayValues();
    ctx.overlay.publish('clock', values);
  }

  // 止めてからの時間（NeonTimer の「Paused: 00:12」）。動いているとき・まだ一度も始めていないときは 0。
  function pausedSeconds() {
    if (running || !stoppedAtMs) return 0;
    const diff = now() - stoppedAtMs;
    if (!Number.isFinite(diff) || diff < 0) return 0;
    return Math.min(MAX_SEC, Math.floor(diff / 1000));
  }

  function publicState() {
    const view = numbers(Math.min(MAX_MS, rawElapsedMs()));
    const current = pluginMode();
    return {
      ok: true,
      mode: mode,
      pluginMode: current,
      state: running ? 'running' : 'stopped',
      running: running,
      display: view.display,
      remainingSec: view.remainingSec,
      elapsedSec: view.elapsedSec,
      durationSec: durationSec,
      presets: presets.slice(),
      pausedSec: pausedSeconds(),
      title: title,
      category: category,
      ghostEnabled: ghostEnabled,
      ghostRunning: Boolean(ghostChild),
      ghostOptions: loadGhostUiConfig(),
      notice: current === 'legacy' ? LEGACY_NOTICE : ''
    };
  }

  function disarm() {
    if (handle != null) {
      clearTimer(handle);
      handle = null;
    }
  }

  function arm() {
    disarm();
    handle = setTimer(onTick, TICK_MS);
    if (handle && typeof handle.unref === 'function') handle.unref();
  }

  function safeView() {
    if (!ctx || !ctx.sessions || typeof ctx.sessions.view !== 'function') return null;
    try {
      const view = ctx.sessions.view();
      if (!view || view.active !== true) {
        return { active: false, title: '', state: 'none', elapsedMs: 0 };
      }
      return view;
    } catch (_) {
      return null;
    }
  }

  function beginSession(plannedSec, sessionTitle, sessionCategory) {
    if (!recording()) {
      runTitle = sessionTitle;
      runCategory = sessionCategory;
      ownsSession = false;
      return { ok: true, sessionId: '' };
    }
    const view = safeView();
    if (!view) return { ok: false, error: 'unavailable' };
    if (view.active && !ownsSession) {
      // 配信開始等で別セッションが既に稼働している場合も、時計とローカル履歴は止めない。
      // ownsSession は false のままとし、タイマー停止時に他人のセッションを終了しない。
      runTitle = sessionTitle;
      runCategory = sessionCategory;
      sessionId = '';
      return { ok: true, sessionId: '' };
    }
    if (view.active && ownsSession) {
      runTitle = sessionTitle;
      runCategory = sessionCategory;
      return { ok: true, sessionId: sessionId };
    }
    if (!ctx.sessions || typeof ctx.sessions.start !== 'function') {
      return { ok: false, error: 'unavailable' };
    }
    let result;
    try {
      result = ctx.sessions.start({
        title: sessionTitle,
        category: sessionCategory,
        plannedSec: plannedSec,
        source: 'timer'
      });
    } catch (_) {
      return { ok: false, error: 'unavailable' };
    }
    if (!result || result.ok === false) {
      const code = result && (result.error || result.reason) ? (result.error || result.reason) : 'unavailable';
      if (String(code) === 'session-active') {
        ownsSession = false;
        runTitle = sessionTitle;
        runCategory = sessionCategory;
        sessionId = '';
        return { ok: true, sessionId: '' };
      }
      return { ok: false, error: String(code) };
    }
    ownsSession = true;
    runTitle = sessionTitle;
    runCategory = sessionCategory;
    const returnedSession = result && result.session && typeof result.session === 'object' ? result.session : null;
    const returnedId = returnedSession && returnedSession.id != null ? String(returnedSession.id) : '';
    sessionId = returnedId;
    return { ok: true, sessionId: returnedId };
  }

  function endOwned() {
    if (!ownsSession) {
      if (recording() && sessionId) {
        emitTimerCalendar('session.ended', {
          id: sessionId,
          source: 'timer',
          endedAt: new Date(now()).toISOString()
        });
      }
      return { ok: true };
    }
    if (!recording()) {
      ownsSession = false;
      return { ok: true };
    }
    if (!ctx.sessions || typeof ctx.sessions.end !== 'function') {
      ownsSession = false;
      return { ok: false, error: 'unavailable' };
    }
    let result;
    try {
      result = ctx.sessions.end();
    } catch (_) {
      ownsSession = false;
      return { ok: false, error: 'unavailable' };
    }
    if (result && result.ok === false) {
      const code = result.error || result.reason || 'unavailable';
      ownsSession = false;
      return { ok: false, error: String(code) };
    }
    ownsSession = false;
    return { ok: true };
  }

  function saveSettings() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return;
    const file = path.join(ctx.dataDir, SETTINGS_FILE);
    const data = { version: 1, mode: mode, durationSec: durationSec, presets: presets };
    try {
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, file);
    } catch (_) {
      log('warn', 'settings-not-saved');
    }
  }

  function loadGhostSettings() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return;
    const data = readJson(path.join(ctx.dataDir, GHOST_FILE));
    ghostEnabled = Boolean(data && data.enabled === true);
  }

  function saveGhostSettings() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return;
    const file = path.join(ctx.dataDir, GHOST_FILE);
    try {
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ enabled: ghostEnabled }));
      fs.renameSync(tmp, file);
    } catch (_) {
      log('warn', 'ghost-settings-not-saved');
    }
  }

  function ghostUiPath() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return '';
    return path.join(ctx.dataDir, GHOST_UI_FILE);
  }

  function loadGhostUiConfig() {
    const defaults = { clickThrough: true, scale: 1.0, opacity: 0.92, x: null, y: null };
    const file = ghostUiPath();
    if (!file) return defaults;
    const raw = readJson(file);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
    const out = Object.assign({}, defaults);
    if (typeof raw.clickThrough === 'boolean') out.clickThrough = raw.clickThrough;
    if (typeof raw.scale === 'number' && Number.isFinite(raw.scale)) {
      out.scale = Math.round(Math.max(0.5, Math.min(2.0, raw.scale)) * 100) / 100;
    }
    if (typeof raw.opacity === 'number' && Number.isFinite(raw.opacity)) {
      out.opacity = Math.round(Math.max(0.3, Math.min(1.0, raw.opacity)) * 100) / 100;
    }
    if (Number.isInteger(raw.x) && Number.isInteger(raw.y)) {
      out.x = raw.x;
      out.y = raw.y;
    }
    return out;
  }

  function saveGhostUiConfig(patch) {
    const file = ghostUiPath();
    if (!file) return loadGhostUiConfig();
    const cur = loadGhostUiConfig();
    if (typeof patch.clickThrough === 'boolean') cur.clickThrough = patch.clickThrough;
    if (typeof patch.scale === 'number' && Number.isFinite(patch.scale)) {
      cur.scale = Math.round(Math.max(0.5, Math.min(2.0, patch.scale)) * 100) / 100;
    }
    if (typeof patch.opacity === 'number' && Number.isFinite(patch.opacity)) {
      cur.opacity = Math.round(Math.max(0.3, Math.min(1.0, patch.opacity)) * 100) / 100;
    }
    if (patch.resetPosition === true) {
      cur.x = null;
      cur.y = null;
    }
    try {
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cur));
      fs.renameSync(tmp, file);
    } catch (_) {
      log('warn', 'ghost-ui-settings-not-saved');
    }
    return cur;
  }

  function runtimePath() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return '';
    return path.join(ctx.dataDir, RUNTIME_FILE);
  }

  function saveRuntime() {
    const file = runtimePath();
    if (!file || !running) return false;
    const data = {
      version: 1,
      running: true,
      mode: mode,
      durationSec: durationSec,
      originMs: Number(originMs),
      frozenElapsedMs: Number(frozenElapsedMs),
      countupStartElapsedMs: Number(countupStartElapsedMs),
      title: runTitle,
      category: runCategory,
      ownsSession: ownsSession === true,
      sessionId: sessionId,
      runId: runId,
      savedAt: new Date(now()).toISOString()
    };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch (_) {
      log('warn', 'runtime-not-saved');
      return false;
    }
  }

  function clearRuntime() {
    const file = runtimePath();
    if (!file) return;
    try { fs.rmSync(file, { force: true }); } catch (_) { /* best effort */ }
  }

  function restoreRuntime() {
    const data = readJson(runtimePath());
    if (!data || data.version !== 1 || data.running !== true) return false;
    const origin = Number(data.originMs);
    if (!Number.isFinite(origin) || origin <= 0) return false;
    mode = data.mode === 'countup' ? 'countup' : 'countdown';
    if (Number.isInteger(data.durationSec) && data.durationSec >= 1 && data.durationSec <= MAX_SEC) durationSec = data.durationSec;
    frozenElapsedMs = Math.min(MAX_MS, Math.max(0, Number(data.frozenElapsedMs) || 0));
    countupStartElapsedMs = Math.min(MAX_MS, Math.max(0, Number(data.countupStartElapsedMs) || 0));
    originMs = origin;
    runTitle = typeof data.title === 'string' ? data.title : '';
    runCategory = typeof data.category === 'string' ? data.category : '';
    title = runTitle;
    category = runCategory;
    ownsSession = data.ownsSession === true;
    sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
    runId = typeof data.runId === 'string' ? data.runId : '';
    running = true;
    if (history && runId && typeof history.resume === 'function') {
      const resumed = history.resume({ runId: runId, elapsedSec: Math.floor(Math.max(0, now() - originMs) / 1000), at: new Date(now()).toISOString() });
      if (!resumed || resumed.ok !== true) log('warn', 'runtime-history-not-resumed');
    }
    return true;
  }

  function readJson(file) {
    try {
      if (!fs.existsSync(file)) return null;
      const text = String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '');
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }

  function fallbackLabels() {
    if (title && category) return { title: title, category: category };
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return { title: title, category: category };
    try {
      const bulkStatePath = path.resolve(ctx.dataDir, '..', 'bulk-title', 'title-state.json');
      const st = readJson(bulkStatePath);
      if (st) {
        const fallbackT = (!title && typeof st.title === 'string') ? st.title.trim() : title;
        const fallbackC = (!category && typeof st.category === 'string') ? st.category.trim() : category;
        return { title: fallbackT, category: fallbackC };
      }
    } catch (_) {}
    return { title: title, category: category };
  }

  function legacyPath() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return '';
    return path.resolve(ctx.dataDir, '..', '..', '..', LEGACY_FILE);
  }

  function applySettings(next) {
    mode = next.mode;
    durationSec = next.durationSec;
    presets = Array.isArray(next.presets) ? next.presets.slice() : DEFAULT_PRESETS.slice();
    frozenElapsedMs = 0;
    countupStartElapsedMs = 0;
    running = false;
  }

  function parseOurSettings(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.mode !== 'countdown' && data.mode !== 'countup') return null;
    if (!Number.isInteger(data.durationSec)) return null;
    if (data.durationSec < 1 || data.durationSec > MAX_SEC) return null;
    let nextPresets = null;
    if (Array.isArray(data.presets) && data.presets.length === DEFAULT_PRESETS.length
      && data.presets.every((v) => Number.isInteger(v) && v >= 1 && v <= MAX_SEC)) {
      nextPresets = data.presets.slice();
    }
    return {
      mode: data.mode,
      durationSec: data.durationSec,
      presets: nextPresets
    };
  }

  function readLegacy() {
    const file = legacyPath();
    if (!file || path.basename(file) !== LEGACY_FILE) return null;
    const data = readJson(file);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.mode !== 'countdown' && data.mode !== 'countup') return null;
    let nextDuration = DEFAULT_SEC;
    const ms = Number(data.durationMs);
    if (Number.isFinite(ms)) {
      const sec = Math.round(ms / 1000);
      if (sec >= 1 && sec <= MAX_SEC) nextDuration = sec;
    }
    return { mode: data.mode, durationSec: nextDuration };
  }

  function loadSettings() {
    let file = '';
    try {
      file = path.join(ctx.dataDir, SETTINGS_FILE);
    } catch (_) {
      log('warn', 'settings-not-loaded');
      applySettings({ mode: 'countdown', durationSec: DEFAULT_SEC });
      return;
    }
    if (fs.existsSync(file)) {
      const clean = parseOurSettings(readJson(file));
      applySettings(clean || { mode: 'countdown', durationSec: DEFAULT_SEC });
      if (!clean) saveSettings();
      return;
    }
    const migrated = readLegacy();
    applySettings(migrated || { mode: 'countdown', durationSec: DEFAULT_SEC });
    saveSettings();
  }

  function switchToCountup(elapsedMs) {
    mode = 'countup';
    countupStartElapsedMs = Math.min(MAX_MS, durationSec * 1000);
    const elapsed = Math.max(0, elapsedMs);
    if (elapsed >= MAX_MS) {
      frozenElapsedMs = MAX_MS;
      running = false;
      disarm();
      endOwned();
      finishHistory('completed', 'limit');
      clearRuntime();
    } else {
      // Countdown -> countup is one timer run.  Keep the elapsed total and
      // the existing session so calendar fanout does not create a duplicate.
      frozenElapsedMs = elapsed;
      originMs = now() - elapsed;
      running = true;
      arm();
      saveRuntime();
    }
    saveSettings();
    publish();
  }

  function reconcile() {
    if (!running) return;
    const raw = rawElapsedMs();
    if (mode === 'countdown' && raw >= durationSec * 1000) {
      switchToCountup(raw);
      return;
    }
    if (raw >= MAX_MS) {
      frozenElapsedMs = MAX_MS;
      running = false;
      disarm();
      endOwned();
      finishHistory('completed', 'limit');
      clearRuntime();
      publish();
    }
  }

  function syncTwitchCategory(force) {
    if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') return;
    const t = now();
    if (!force && t - lastTwitchSyncAt < 15000) return;
    lastTwitchSyncAt = t;
    Promise.resolve(ctx.api.call('plugin.site-twitch.getStatus', {})).then((res) => {
      if (destroyed || !res || res.ok === false) return;
      const nextCat = typeof res.category === 'string' ? res.category.trim() : '';
      if (nextCat && nextCat !== twitchCategory) {
        twitchCategory = nextCat;
        publish();
      }
    }).catch(() => {});
  }

  function onTick() {
    if (!running) return;
    const modeBefore = mode;
    reconcile();
    if (running && mode === modeBefore) {
      checkpointHistory();
      syncTwitchCategory(false);
      publish();
    }
  }

  function assignLabels(params) {
    if (params == null) return '';
    if (typeof params !== 'object' || Array.isArray(params)) return 'bad-title';
    let nextTitle = title;
    let nextCategory = category;
    if (Object.prototype.hasOwnProperty.call(params, 'title')) {
      if (typeof params.title !== 'string' || params.title.length > TITLE_MAX) return 'bad-title';
      nextTitle = params.title;
    }
    if (Object.prototype.hasOwnProperty.call(params, 'category')) {
      if (typeof params.category !== 'string' || params.category.length > CATEGORY_MAX) return 'bad-category';
      nextCategory = params.category;
    }
    title = nextTitle;
    category = nextCategory;
    return '';
  }

  function halt(endSession) {
    if (running) stoppedAtMs = now();
    running = false;
    disarm();
    if (endSession) endOwned();
    frozenElapsedMs = Math.min(MAX_MS, frozenElapsedMs);
  }

  function onLoad(next) {
    bind(next);
    destroyed = false;
    ensureHistory();
    loadSettings();
    loadGhostSettings();
    restoreRuntime();
    publish();
    syncHistorySnapshot();
  }

  function resolveGhostPython() {
    const repoVenv = path.resolve(__dirname, '..', '..', '..', '..', '.venv', 'Scripts');
    const candidates = [
      path.join(repoVenv, 'pythonw.exe'),
      path.join(repoVenv, 'python.exe')
    ];
    for (const candidate of candidates) {
      try { if (fs.existsSync(candidate)) return candidate; } catch (_) {}
    }
    return 'pythonw';
  }

  function stopGhostProcess() {
    if (!ghostChild) return;
    const child = ghostChild;
    ghostChild = null;
    try { if (typeof child.kill === 'function') child.kill(); } catch (_) {}
  }

  function startGhostProcess() {
    if (ghostChild || destroyed) return;
    const script = path.join(__dirname, 'ghost', 'timer_ghost_hud.py');
    if (typeof opts.spawnGhost === 'function') {
      try {
        ghostChild = opts.spawnGhost(script) || { kill() {} };
      } catch (_) {
        ghostChild = null;
      }
      return;
    }
    try {
      if (!fs.existsSync(script)) return;
      const args = [script];
      const uiCfg = ghostUiPath();
      if (uiCfg) {
        args.push('--config', uiCfg);
      }
      const child = childProcess.spawn(resolveGhostPython(), args, {
        detached: false,
        windowsHide: true,
        stdio: 'ignore'
      });
      ghostChild = child;
      if (child && typeof child.on === 'function') {
        child.on('exit', () => { if (ghostChild === child) ghostChild = null; });
        child.on('error', () => { if (ghostChild === child) ghostChild = null; });
      }
    } catch (_) {
      ghostChild = null;
      log('warn', 'ghost-hud-spawn-failed');
    }
  }

  function syncGhostProcess() {
    if (ghostEnabled && !destroyed) startGhostProcess();
    else stopGhostProcess();
  }

  function onStart(next) {
    bind(next);
    reconcile();
    if (running) arm();
    if (ghostEnabled) startGhostProcess();
    syncTwitchCategory(true);
    publish();
  }

  function onStop(next) {
    // Registry teardown invokes destroy followed by stop. destroy has already
    // saved the handoff; stop must not erase it or end the surviving session.
    stopGhostProcess();
    if (destroyed) return;
    bind(next);
    reconcile();
    if (running) {
      frozenElapsedMs = Math.min(MAX_MS, rawElapsedMs());
      halt(true);
      finishHistory('interrupted', 'plugin-stop');
    } else {
      halt(true);
    }
    clearRuntime();
    publish();
  }

  function onDestroy(next) {
    stopGhostProcess();
    if (destroyed) return;
    bind(next);
    reconcile();
    if (running) {
      frozenElapsedMs = Math.min(MAX_MS, rawElapsedMs());
      // reload は配信中のタイマー／セッションを終了させない。状態を保存し、
      // 次のインスタンスの onLoad で経過を再計算して再開する。
      updateHistoryElapsed();
      // If the handoff cannot be persisted, let the host's following stop
      // close the session/history rather than leaving an ownerless session.
      if (!saveRuntime()) return;
      disarm();
    } else {
      halt(true);
      clearRuntime();
    }
    destroyed = true;
  }

  function onHealth() {
    return { ok: true, detail: 'timer' };
  }

  function actionGetState(params, next) {
    bind(next);
    reconcile();
    updateHistoryElapsed();
    return publicState();
  }

  function actionSetMode(params, next) {
    bind(next);
    const nextMode = params && params.mode;
    if (nextMode !== 'countdown' && nextMode !== 'countup') return { ok: false, error: 'bad-mode' };
    reconcile();
    if (nextMode === mode) return publicState();
    if (running) {
      frozenElapsedMs = Math.min(MAX_MS, rawElapsedMs());
      halt(true);
      finishHistory('interrupted', 'mode-change');
    } else {
      halt(true);
    }
    frozenElapsedMs = 0;
    countupStartElapsedMs = 0;
    mode = nextMode;
    clearRuntime();
    saveSettings();
    publish();
    return publicState();
  }

  function actionSetDuration(params, next) {
    bind(next);
    if (!params || typeof params !== 'object' || Array.isArray(params) || !Object.prototype.hasOwnProperty.call(params, 'seconds')) {
      return { ok: false, error: 'bad-duration' };
    }
    if (!Number.isInteger(params.seconds) || params.seconds < 1 || params.seconds > MAX_SEC) {
      return { ok: false, error: 'bad-duration' };
    }
    if (running) return { ok: false, error: 'running' };
    durationSec = params.seconds;
    frozenElapsedMs = 0;
    saveSettings();
    publish();
    return publicState();
  }

  function actionSetPreset(params, next) {
    bind(next);
    if (!params || typeof params !== 'object' || Array.isArray(params)) return { ok: false, error: 'bad-preset' };
    const i = params.index;
    const sec = params.seconds;
    if (!Number.isInteger(i) || i < 0 || i >= presets.length) return { ok: false, error: 'bad-preset' };
    if (!Number.isInteger(sec) || sec < 1 || sec > MAX_SEC) return { ok: false, error: 'bad-preset' };
    presets[i] = sec;
    saveSettings();
    return publicState();
  }

  function actionStart(params, next) {
    bind(next);
    const labelError = assignLabels(params);
    if (labelError) return { ok: false, error: labelError };
    reconcile();
    if (running) return publicState();
    const effective = fallbackLabels();
    const useTitle = effective.title || title;
    const useCategory = effective.category || category;
    const planned = mode === 'countdown' ? durationSec : COUNTUP_PLANNED_SEC;
    const begun = beginSession(planned, useTitle, useCategory);
    if (!begun.ok) return { ok: false, error: begun.error };
    // A stop followed by start is a new measured run.  Do not carry the
    // previous run's elapsed seconds into its history row or calendar session.
    frozenElapsedMs = 0;
    countupStartElapsedMs = 0;
    originMs = now();
    running = true;
    stoppedAtMs = 0;
    startHistory(originMs, begun, useTitle, useCategory);
    saveRuntime();
    if (!ownsSession && recording() && sessionId) {
      emitTimerCalendar('session.started', {
        id: sessionId,
        title: useTitle,
        category: useCategory,
        plannedSec: planned,
        source: 'timer',
        startedAt: new Date(originMs).toISOString()
      });
    }
    arm();
    publish();
    return publicState();
  }

  function actionResume(params, next) {
    bind(next);
    const labelError = assignLabels(params);
    if (labelError) return { ok: false, error: labelError };
    reconcile();
    if (running) return publicState();
    const carryMs = Math.min(MAX_MS, Math.max(0, frozenElapsedMs));
    if (carryMs <= 0) {
      return actionStart(params, next);
    }
    const effective = fallbackLabels();
    const useTitle = effective.title || title;
    const useCategory = effective.category || category;
    const planned = mode === 'countdown' ? durationSec : COUNTUP_PLANNED_SEC;
    const begun = beginSession(planned, useTitle, useCategory);
    if (!begun.ok) return { ok: false, error: begun.error };
    const resumeAtMs = now();
    originMs = resumeAtMs - carryMs;
    running = true;
    stoppedAtMs = 0;
    startHistory(originMs, begun, useTitle, useCategory);
    saveRuntime();
    if (!ownsSession && recording() && sessionId) {
      const resumeIso = new Date(resumeAtMs).toISOString();
      emitTimerCalendar('session.resumed', {
        id: sessionId,
        title: useTitle,
        category: useCategory,
        plannedSec: planned,
        source: 'timer',
        startedAt: new Date(originMs).toISOString(),
        segments: [{ startedAt: resumeIso }]
      });
    }
    arm();
    publish();
    return publicState();
  }

  // プリセットのボタン: 動いていれば止めて（記録は閉じて）、その秒数のカウントダウンをすぐ始める（NeonTimer と同じ）。
  function actionStartPreset(params, next) {
    bind(next);
    const sec = params && params.seconds;
    if (!Number.isInteger(sec) || sec < 1 || sec > MAX_SEC) return { ok: false, error: 'bad-duration' };
    const labelError = assignLabels(params);
    if (labelError) return { ok: false, error: labelError };
    reconcile();
    if (running) {
      frozenElapsedMs = Math.min(MAX_MS, rawElapsedMs());
      halt(true);
      finishHistory('interrupted', 'preset');
    }
    mode = 'countdown';
    durationSec = sec;
    frozenElapsedMs = 0;
    saveSettings();
    return actionStart({ title: title, category: category }, next);
  }

  function actionStop(params, next) {
    bind(next);
    reconcile();
    if (!running) return publicState();
    frozenElapsedMs = Math.min(MAX_MS, rawElapsedMs());
    running = false;
    stoppedAtMs = now();
    disarm();
    const ended = endOwned();
    finishHistory('completed', 'stopped');
    clearRuntime();
    publish();
    if (ended && ended.ok === false) return { ok: false, error: ended.error };
    return publicState();
  }

  function actionReset(params, next) {
    bind(next);
    if (running) frozenElapsedMs = Math.min(MAX_MS, rawElapsedMs());
    const wasRunning = running;
    halt(true);
    if (wasRunning) finishHistory('interrupted', 'reset');
    clearRuntime();
    frozenElapsedMs = 0;
    stoppedAtMs = 0;
    publish();
    return publicState();
  }

  function actionSetTitle(params, next) {
    bind(next);
    const prevRunTitle = runTitle;
    const labelError = assignLabels(params);
    if (labelError) return { ok: false, error: labelError };
    if (running) {
      if (params && Object.prototype.hasOwnProperty.call(params, 'title')) runTitle = title;
      if (params && Object.prototype.hasOwnProperty.call(params, 'category')) runCategory = category;
      saveRuntime();
      if (!ownsSession && recording() && sessionId && runTitle !== prevRunTitle) {
        emitTimerCalendar('session.retitled', {
          id: sessionId,
          title: runTitle,
          source: 'timer'
        });
      }
    }
    publish();
    return publicState();
  }

  function actionSetGhostHud(params, next) {
    bind(next);
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return { ok: false, error: 'bad-ghost' };
    }
    const hasEnabled = Object.prototype.hasOwnProperty.call(params, 'enabled');
    if (hasEnabled && typeof params.enabled !== 'boolean') {
      return { ok: false, error: 'bad-ghost' };
    }
    if (hasEnabled) {
      ghostEnabled = params.enabled;
      saveGhostSettings();
    }
    if (
      typeof params.clickThrough === 'boolean' ||
      typeof params.scale === 'number' ||
      typeof params.opacity === 'number' ||
      params.resetPosition === true
    ) {
      saveGhostUiConfig(params);
    }
    syncGhostProcess();
    return publicState();
  }

  function historyApiCall(method, params) {
    if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') return Promise.resolve({ ok: false, error: 'unavailable' });
    try {
      return Promise.resolve(ctx.api.call(method, params || {})).then((result) => {
        if (!result || typeof result !== 'object') return { ok: false, error: 'unavailable' };
        if (result.error === 'not-declared' || result.error === 'unknown-method' || result.error === 'plugin-stopped' || result.error === 'forbidden') {
          return { ok: false, error: 'unavailable' };
        }
        return result;
      }).catch(() => ({ ok: false, error: 'unavailable' }));
    } catch (_) {
      return Promise.resolve({ ok: false, error: 'unavailable' });
    }
  }

  function applyCalendarRecord(row) {
    if (!row || typeof row !== 'object' || typeof row.sessionId !== 'string' || !row.sessionId) return false;
    const state = typeof row.state === 'string' ? row.state : 'error';
    const patch = {
      state: state,
      error: typeof row.error === 'string' ? row.error : '',
      eventId: typeof row.eventId === 'string' ? row.eventId : '',
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date(now()).toISOString()
    };
    if (!history) return false;
    const result = history.updateSyncBySession(row.sessionId, patch);
    return !!(result && result.changed > 0);
  }

  function syncHistorySnapshot() {
    if (historySyncStarted || !history || !recording()) return;
    let ids;
    try { ids = history.sessionIds(); } catch (_) { ids = []; }
    if (!ids.length) return;
    historySyncStarted = true;
    historyApiCall('plugin.gcal.getRecords', { sessionIds: ids }).then((result) => {
      let changed = false;
      if (result && result.ok === true && Array.isArray(result.rows)) {
        const updates = result.rows.slice(0, 5000).filter((row) => row && typeof row.sessionId === 'string' && row.sessionId)
          .map((row) => ({ sessionId: row.sessionId, patch: {
            state: typeof row.state === 'string' ? row.state : 'error',
            error: typeof row.error === 'string' ? row.error : '',
            eventId: typeof row.eventId === 'string' ? row.eventId : '',
            updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date(now()).toISOString()
          }}));
        if (typeof history.updateSyncBySessions === 'function') {
          const updated = history.updateSyncBySessions(updates);
          changed = !!(updated && updated.changed > 0);
        } else {
          for (const row of result.rows.slice(0, 5000)) changed = applyCalendarRecord(row) || changed;
        }
      } else if (result && result.error === 'unavailable') {
        const updates = ids.map((id) => ({ sessionId: id, patch: { state: 'disabled', error: null, updatedAt: new Date(now()).toISOString() } }));
        const updated = typeof history.updateSyncBySessions === 'function'
          ? history.updateSyncBySessions(updates)
          : { changed: updates.reduce((sum, item) => sum + (history.updateSyncBySession(item.sessionId, item.patch).changed > 0 ? 1 : 0), 0) };
        changed = !!(updated && updated.changed > 0);
      }
      if (changed) emitHistoryChanged();
    }).catch(() => {});
  }

  function handleVoiceCommand(payload) {
    const intent = payload && payload.intent;
    const params = (payload && payload.params) || {};
    let result = null;
    if (intent === 'set_timer') {
      const sec = Math.round(Number(params.minutes) * 60);
      if (!Number.isInteger(sec) || sec < 1 || sec > MAX_SEC) return;
      result = params.autoStart !== false
        ? actionStartPreset({ seconds: sec })
        : actionSetDuration({ seconds: sec });
    } else if (intent === 'start_timer') {
      result = actionStart({});
    } else if (intent === 'resume_timer') {
      result = actionResume({});
    } else if (intent === 'stop_timer') {
      result = actionStop({});
    } else if (intent === 'reset_timer') {
      result = actionReset({});
    } else if (intent === 'set_title' && typeof params.title === 'string') {
      result = actionSetTitle({ title: params.title });
    } else if (intent === 'set_category' && typeof params.category === 'string') {
      result = actionSetTitle({ category: params.category });
    }
    if (result && result.ok === false) {
      log('warn', 'voice-command-failed:' + String(intent) + ':' + String(result.error || 'unknown'));
    }
  }

  function onEvent(name, payload, meta) {
    if (name === 'stream.metadata.changed' && payload && typeof payload === 'object') {
      const patch = {};
      if (typeof payload.title === 'string' && payload.title.trim()) patch.title = payload.title;
      if (typeof payload.category === 'string' && payload.category.trim()) patch.category = payload.category;
      const keys = Object.keys(patch);
      if (keys.length === 0) return;
      const sameTitle = !Object.prototype.hasOwnProperty.call(patch, 'title') || (title === patch.title && (!running || runTitle === patch.title));
      const sameCategory = !Object.prototype.hasOwnProperty.call(patch, 'category') || (category === patch.category && (!running || runCategory === patch.category));
      if (sameTitle && sameCategory) return;
      actionSetTitle(patch);
      return;
    }
    if (name !== 'plugin.dataChanged' || !meta || !payload) return;
    if (meta.source === 'voice-inlet' && payload.topic === 'voice.command') {
      handleVoiceCommand(payload);
      return;
    }
    if (meta.source !== 'gcal') return;
    if (payload.topic !== 'calendar.record' || typeof payload.sessionId !== 'string') return;
    if (!history) ensureHistory();
    if (!history) return;
    const changed = applyCalendarRecord(payload);
    if (changed) emitHistoryChanged();
  }

  function actionHistoryList(params, next) {
    bind(next);
    const store = ensureHistory();
    return store ? store.list(params || {}) : { ok: false, error: 'unavailable' };
  }

  function actionHistorySummary(params, next) {
    bind(next);
    const store = ensureHistory();
    return store ? store.summary(params || {}) : { ok: false, error: 'unavailable' };
  }

  function actionHistoryCsv(params, next) {
    bind(next);
    const store = ensureHistory();
    return store ? store.csv(params || {}) : { ok: false, error: 'unavailable' };
  }

  function actionHistorySettings(params, next) {
    bind(next);
    const store = ensureHistory();
    return store ? store.getSettings() : { ok: false, error: 'unavailable' };
  }

  function actionHistorySetSettings(params, next) {
    bind(next);
    const store = ensureHistory();
    if (!store) return { ok: false, error: 'unavailable' };
    const result = store.setSettings(params || {});
    if (result.ok) emitHistoryChanged();
    return result;
  }

  function actionHistoryDelete(params, next) {
    bind(next);
    const store = ensureHistory();
    if (!store) return { ok: false, error: 'unavailable' };
    if (!params || typeof params.runId !== 'string' || !params.runId) return { ok: false, error: 'bad-run' };
    const result = store.remove(params.runId);
    if (result.ok) emitHistoryChanged();
    return result;
  }

  function actionHistoryArchives(params, next) {
    bind(next);
    const store = ensureHistory();
    return store ? store.listArchives(params || {}) : { ok: false, error: 'unavailable' };
  }

  function actionHistoryArchiveCsv(params, next) {
    bind(next);
    const store = ensureHistory();
    if (!store) return { ok: false, error: 'unavailable' };
    return store.archiveCsv(params && params.archiveId);
  }

  function actionHistoryRetry(params, next) {
    bind(next);
    const store = ensureHistory();
    if (!store) return Promise.resolve({ ok: false, error: 'unavailable' });
    const run = params && typeof params.runId === 'string' ? store.get(params.runId) : null;
    if (!run) return Promise.resolve({ ok: false, error: 'not-found' });
    if (run.state === 'running') return Promise.resolve({ ok: false, error: 'running' });
    if (!run.sessionId) return Promise.resolve({ ok: false, error: 'unavailable' });
    store.updateSyncByRunId(run.runId, { state: 'pending', error: '', updatedAt: new Date(now()).toISOString() });
    emitHistoryChanged();
    return historyApiCall('plugin.gcal.retrySession', { sessionId: run.sessionId }).then((result) => {
      if (!result || result.ok !== true) {
        const code = result && result.error ? result.error : 'unavailable';
        store.updateSyncByRunId(run.runId, { state: code === 'unavailable' ? 'disabled' : 'error', error: code, updatedAt: new Date(now()).toISOString() });
        emitHistoryChanged();
        return { ok: false, error: code };
      }
      const sync = result.state ? result : { state: 'pending', error: '', updatedAt: new Date(now()).toISOString() };
      store.updateSyncByRunId(run.runId, sync);
      emitHistoryChanged();
      return result;
    });
  }

  function actionHistoryCalendarSettings(params, next) {
    bind(next);
    return historyApiCall('plugin.gcal.getSettings', {});
  }

  function actionHistorySetCalendarSettings(params, next) {
    bind(next);
    const input = params && typeof params === 'object' ? params : {};
    const callParams = {};
    for (const key of ['calendarId', 'mergeGapMinutes', 'minEventSeconds']) {
      if (Object.prototype.hasOwnProperty.call(input, key)) callParams[key] = input[key];
    }
    return historyApiCall('plugin.gcal.setSettings', callParams);
  }

  return {
    load: onLoad,
    start: onStart,
    stop: onStop,
    destroy: onDestroy,
    health: onHealth,
    onEvent: onEvent,
    actions: {
      getState: actionGetState,
      setMode: actionSetMode,
      setDuration: actionSetDuration,
      setPreset: actionSetPreset,
      start: actionStart,
      startPreset: actionStartPreset,
      stop: actionStop,
      reset: actionReset,
      setTitle: actionSetTitle,
      setGhostHud: actionSetGhostHud,
      historyList: actionHistoryList,
      historySummary: actionHistorySummary,
      historyCsv: actionHistoryCsv,
      historySettings: actionHistorySettings,
      historySetSettings: actionHistorySetSettings,
      historyDelete: actionHistoryDelete,
      historyArchives: actionHistoryArchives,
      historyArchiveCsv: actionHistoryArchiveCsv,
      historyRetry: actionHistoryRetry,
      historyCalendarSettings: actionHistoryCalendarSettings,
      historySetCalendarSettings: actionHistorySetCalendarSettings
    }
  };
}

const plugin = createTimer();
plugin.createTimer = createTimer;
module.exports = plugin;
