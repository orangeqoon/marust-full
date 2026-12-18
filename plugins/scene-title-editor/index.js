'use strict';

/**
 * シーン対応表エディタ。対応表の読込・全文保存のみ。OBS は触らない。秘密も使わない。
 */

const { loadMapping, saveMapping } = require('./lib/mapping');

let ctxRef = null;

async function readFavorites(ctx) {
  const empty = { titles: [], categories: [] };
  if (!ctx || !ctx.api || typeof ctx.api.call !== 'function') return empty;
  try {
    const res = await ctx.api.call('favorites.get', {});
    if (!res || res.ok === false) return empty;
    const titles = Array.isArray(res.titles)
      ? res.titles
      : (res.favorites && Array.isArray(res.favorites.titles) ? res.favorites.titles : []);
    const categories = Array.isArray(res.categories)
      ? res.categories
      : (res.favorites && Array.isArray(res.favorites.categories) ? res.favorites.categories : []);
    return { titles: titles, categories: categories };
  } catch (_) {
    return empty;
  }
}

async function actionGetEditor() {
  const ctx = ctxRef;
  if (!ctx) return { ok: false, error: 'off' };
  let dataDir = '';
  try { dataDir = ctx.dataDir; } catch (_) { dataDir = ''; }
  const loaded = loadMapping(dataDir);
  const favorites = await readFavorites(ctx);
  return {
    ok: true,
    file: loaded.file || '',
    map: loaded.map || {},
    favorites: favorites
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
  const entries = params && (params.rows || params.entries);
  if (entries == null) return { ok: false, error: 'bad-entries' };
  const result = saveMapping(dataDir, entries, { file: params && params.file });
  if (!result.ok) return result;
  return { ok: true, file: result.file, map: result.map };
}

module.exports = {
  load(ctx) { ctxRef = ctx; },
  onEvent() {},
  start() {},
  stop() {},
  destroy() { ctxRef = null; },
  health() { return { ok: true }; },
  actions: {
    getEditor: actionGetEditor,
    saveMapping: actionSaveMapping
  }
};
