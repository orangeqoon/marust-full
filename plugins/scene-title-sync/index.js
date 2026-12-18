'use strict';

/**
 * OBS の番組シーンを約 2 秒ごとに読み、対応表の題名・カテゴリを hub.fanoutReserved で送る。
 * 題名だけ／カテゴリだけの行を許す。欠けた欄は favorites.get の現在／直近で補い、空文字で消さない。
 * 核は変えない。パネルから対応表の編集（getEditor / saveMapping）。
 */

const { loadMapping, entryFor, saveMapping, normalizeEntry } = require('./lib/mapping');
const { fetchProgramScene, fetchSceneList } = require('./lib/obs-scene-client');
const { suggestTitles } = require('./lib/suggest');

const POLL_MS = 2000;
const SECRET_NAME = 'obs.websocket';

let ctxRef = null;
let last = { sent: false, reason: 'none', sceneName: '', title: '', category: '', at: '', file: '' };
let lastScene = '';
let timer = null;
let inFlight = false;
let fetchFn = fetchProgramScene;
let sceneListFn = fetchSceneList;

function note(sent, reason, extra) {
  last = Object.assign({
    sent: sent,
    reason: reason,
    sceneName: '',
    title: '',
    category: '',
    at: new Date().toISOString(),
    file: ''
  }, extra || {});
  return last;
}

function parseEndpoint(got) {
  if (!got || got.ok !== true || typeof got.value !== 'string' || !got.value) return null;
  let parsed;
  try { parsed = JSON.parse(got.value); } catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    host: typeof parsed.host === 'string' ? parsed.host : 'localhost',
    port: parsed.port,
    password: typeof parsed.password === 'string' ? parsed.password : ''
  };
}

async function readEndpoint(ctx) {
  if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') return { ok: false, error: 'no-secrets' };
  let got;
  try { got = await ctx.secrets.get(SECRET_NAME); } catch (_) { return { ok: false, error: 'secret-failed' }; }
  const endpoint = parseEndpoint(got);
  if (!endpoint) return { ok: false, error: 'no-secret' };
  return { ok: true, endpoint: endpoint };
}

/**
 * hub.fanoutReserved は title/category とも任意（欠けると空文字扱い）。
 * 空タイトルを渡すとサイト側が needs-title や題名クリアになり得るため、
 * 対応表に無い欄は favorites.get の state（題名ドラフト／直近）で補う。
 */
async function readCurrentTitleCategory(ctx) {
  if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') {
    return { title: '', category: '' };
  }
  let res;
  try {
    res = await ctx.api.call('favorites.get', {});
  } catch (_) {
    return { title: '', category: '' };
  }
  const st = res && res.state && typeof res.state === 'object' ? res.state : null;
  if (!st) return { title: '', category: '' };
  const draftTitle = typeof st.title === 'string' ? st.title.trim() : '';
  const draftCategory = typeof st.category === 'string' ? st.category.trim() : '';
  const lastTitle = typeof st.lastTitle === 'string' ? st.lastTitle.trim() : '';
  const lastCategory = typeof st.lastCategory === 'string' ? st.lastCategory.trim() : '';
  return {
    title: draftTitle || lastTitle || '',
    category: draftCategory || lastCategory || ''
  };
}

async function buildFanoutParams(ctx, row) {
  const params = {};
  if (row.hasTitle) params.title = row.title;
  if (row.hasCategory) params.category = row.category;
  if (!row.hasTitle || !row.hasCategory) {
    const cur = await readCurrentTitleCategory(ctx);
    if (!row.hasTitle && cur.title) params.title = cur.title;
    if (!row.hasCategory && cur.category) params.category = cur.category;
  }
  return params;
}

async function onSceneChanged(payload) {
  const ctx = ctxRef;
  if (!ctx) return note(false, 'off');
  if (typeof ctx.mode === 'function' && ctx.mode() === 'legacy') return note(false, 'off');
  const sceneName = payload && typeof payload.sceneName === 'string' ? payload.sceneName : '';
  if (!sceneName) return note(false, 'empty-scene');
  if (sceneName === lastScene) return note(false, 'dedupe', { sceneName: sceneName });
  let dataDir = '';
  try { dataDir = ctx.dataDir; } catch (_) { dataDir = ''; }
  const loaded = loadMapping(dataDir);
  const row = entryFor(loaded.map, sceneName);
  if (!row) {
    lastScene = sceneName;
    return note(false, 'unmapped', { sceneName: sceneName, file: loaded.file || '' });
  }
  lastScene = sceneName;
  if (!ctx.api || typeof ctx.api.call !== 'function') {
    return note(false, 'no-api', {
      sceneName: sceneName,
      title: row.title,
      category: row.category,
      file: loaded.file || ''
    });
  }
  const params = await buildFanoutParams(ctx, row);
  let done;
  try {
    done = await ctx.api.call('hub.fanoutReserved', params);
  } catch (_) {
    return note(false, 'failed', {
      sceneName: sceneName,
      title: params.title || '',
      category: params.category || '',
      file: loaded.file || ''
    });
  }
  const shownTitle = params.title || '';
  const shownCategory = params.category || '';
  if (done && done.ok === true) {
    return note(true, 'sent', {
      sceneName: sceneName,
      title: shownTitle,
      category: shownCategory,
      file: loaded.file || ''
    });
  }
  return note(false, done && typeof done.error === 'string' ? done.error : 'failed', {
    sceneName: sceneName,
    title: shownTitle,
    category: shownCategory,
    file: loaded.file || ''
  });
}

async function tick() {
  if (inFlight) return;
  const ctx = ctxRef;
  if (!ctx) return;
  if (typeof ctx.mode === 'function' && ctx.mode() === 'legacy') return;
  inFlight = true;
  try {
    const ep = await readEndpoint(ctx);
    if (!ep.ok) {
      note(false, ep.error || 'no-secret');
      return;
    }
    const got = await fetchFn(ep.endpoint, {});
    if (!got || got.ok !== true) {
      note(false, got && got.error ? got.error : 'obs-read-failed');
      return;
    }
    await onSceneChanged({ sceneName: got.sceneName });
  } finally {
    inFlight = false;
  }
}

function clearTimer() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function startPolling() {
  clearTimer();
  timer = setInterval(() => { tick().catch(() => {}); }, POLL_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  tick().catch(() => {});
}

async function actionGetEditor() {
  const ctx = ctxRef;
  if (!ctx) return { ok: false, error: 'off' };
  let dataDir = '';
  try { dataDir = ctx.dataDir; } catch (_) { dataDir = ''; }
  const loaded = loadMapping(dataDir);
  let scenes = [];
  let currentProgramSceneName = '';
  const ep = await readEndpoint(ctx);
  if (ep.ok) {
    try {
      const list = await sceneListFn(ep.endpoint, {});
      if (list && list.ok === true) {
        scenes = Array.isArray(list.scenes) ? list.scenes.slice() : [];
        currentProgramSceneName = list.currentProgramSceneName || '';
      }
    } catch (_) { /* OBS 無しでも編集は可 */ }
  }
  // マップにあるが OBS に無いシーン名も候補に出す
  const mapKeys = Object.keys(loaded.map || {});
  const seen = Object.create(null);
  const allScenes = [];
  scenes.forEach((n) => {
    if (!n || seen[n]) return;
    seen[n] = true;
    allScenes.push(n);
  });
  mapKeys.forEach((n) => {
    if (!n || seen[n]) return;
    seen[n] = true;
    allScenes.push(n);
  });
  return {
    ok: true,
    file: loaded.file || '',
    map: loaded.map || {},
    scenes: allScenes,
    currentProgramSceneName: currentProgramSceneName,
    last: Object.assign({}, last)
  };
}

async function actionSaveMapping(params) {
  const ctx = ctxRef;
  if (!ctx) return { ok: false, error: 'off' };
  if (typeof ctx.mode === 'function' && ctx.mode() === 'legacy') {
    return { ok: false, error: 'legacy' };
  }
  let dataDir = '';
  try { dataDir = ctx.dataDir; } catch (_) { dataDir = ''; }
  const entries = params && params.entries && typeof params.entries === 'object' ? params.entries : null;
  if (!entries) return { ok: false, error: 'bad-entries' };
  const result = saveMapping(dataDir, entries, { file: params && params.file });
  if (!result.ok) return result;
  // 保存後は同じシーンでも再送できるよう dedupe をリセット
  lastScene = '';
  return { ok: true, file: result.file, map: result.map };
}

async function actionSuggest(params) {
  const kind = params && params.kind === 'category' ? 'category' : 'title';
  const query = params && typeof params.query === 'string' ? params.query : '';
  const ctx = ctxRef;
  let pool = [];
  if (ctx && ctx.api && typeof ctx.api.call === 'function') {
    try {
      const res = await ctx.api.call('favorites.get', {});
      if (res && res.ok !== false) {
        if (kind === 'category') {
          pool = Array.isArray(res.categories) ? res.categories : (res.favorites && Array.isArray(res.favorites.categories) ? res.favorites.categories : []);
        } else {
          pool = Array.isArray(res.titles) ? res.titles : (res.favorites && Array.isArray(res.favorites.titles) ? res.favorites.titles : []);
        }
      }
    } catch (_) { pool = []; }
  }
  if (Array.isArray(params && params.pool)) pool = params.pool;
  return { ok: true, items: suggestTitles(query, pool, params && params.limit) };
}

module.exports = {
  load(ctx) {
    ctxRef = ctx;
    lastScene = '';
  },
  onEvent() {},
  start() { startPolling(); },
  stop() { clearTimer(); },
  destroy() {
    clearTimer();
    ctxRef = null;
    lastScene = '';
  },
  health() { return { ok: true, last: Object.assign({}, last) }; },
  actions: {
    getEditor: actionGetEditor,
    saveMapping: actionSaveMapping,
    suggest: actionSuggest
  },
  _last: function () { return Object.assign({}, last); },
  _onSceneChanged: onSceneChanged,
  _resetDedupe: function () { lastScene = ''; },
  _tick: tick,
  _setFetch: function (fn) { fetchFn = typeof fn === 'function' ? fn : fetchProgramScene; },
  _setSceneList: function (fn) { sceneListFn = typeof fn === 'function' ? fn : fetchSceneList; },
  _buildFanoutParams: buildFanoutParams,
  _readCurrentTitleCategory: readCurrentTitleCategory,
  POLL_MS: POLL_MS,
  SECRET_NAME: SECRET_NAME
};
