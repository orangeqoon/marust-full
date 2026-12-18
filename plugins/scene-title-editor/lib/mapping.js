'use strict';

/**
 * OBS 番組シーン名 → { title?, category? } の対応表を読む／書く（scene-title-editor 専用）。
 * 題名だけ・カテゴリだけの行を許す。保存は全文置換。UTF-8（BOM なし）。
 * 置き場（先に見つかったもの）:
 *   1. 環境変数 MARUST_SCENE_TITLES
 *   2. %APPDATA%\marust\data\marust\scene-titles.json
 *   3. プラグイン dataDir/scene-titles.json
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const SCRIPTS_STATE = '';
const MAX_SCENE = 120;
const MAX_TITLE = 200;
const MAX_CATEGORY = 100;

function candidates(dataDir) {
  const out = [];
  const env = typeof process.env.MARUST_SCENE_TITLES === 'string' ? process.env.MARUST_SCENE_TITLES.trim() : '';
  if (env) out.push(env);
  out.push(SCRIPTS_STATE);
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  out.push(path.join(appData, 'marust', 'data', 'marust', 'scene-titles.json'));
  if (dataDir) out.push(path.join(dataDir, 'scene-titles.json'));
  return out;
}

function appDataPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'marust', 'data', 'marust', 'scene-titles.json');
}

function loadMapping(dataDir) {
  const tried = candidates(dataDir);
  for (let i = 0; i < tried.length; i += 1) {
    const file = tried[i];
    try {
      if (!file || !fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      return { ok: true, file: file, map: data };
    } catch (_) { /* next */ }
  }
  return { ok: false, file: '', map: {} };
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function normalizeEntry(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const title = cleanText(row.title, MAX_TITLE);
  const category = cleanText(row.category, MAX_CATEGORY);
  if (!title && !category) return null;
  return { title: title, category: category, hasTitle: !!title, hasCategory: !!category };
}

function entryToJson(entry) {
  const n = normalizeEntry(entry);
  if (!n) return null;
  const out = {};
  if (n.hasTitle) out.title = n.title;
  if (n.hasCategory) out.category = n.category;
  return out;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function backupExisting(file) {
  if (!file || !fs.existsSync(file)) return '';
  const bak = file + '.bak-' + stamp();
  try {
    fs.copyFileSync(file, bak);
    return bak;
  } catch (_) {
    return '';
  }
}

function atomicWriteJson(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  backupExisting(file);
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  const text = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmp, text, { encoding: 'utf8' });
  fs.renameSync(tmp, file);
}

function resolveWriteTarget(dataDir, preferredFile) {
  if (preferredFile && typeof preferredFile === 'string' && preferredFile.trim()) {
    return preferredFile.trim();
  }
  const loaded = loadMapping(dataDir);
  if (loaded.file) return loaded.file;
  return SCRIPTS_STATE;
}

function isLivePath(file) {
  const resolved = path.resolve(file);
  return resolved === path.resolve(SCRIPTS_STATE) || resolved === path.resolve(appDataPath());
}

/**
 * 対応表を全文置換して保存。
 * entries: { sceneName: { title?, category? } | null } または
 *          [ { scene, title?, category? }, ... ]
 * null / 両方空 → 行なし。ライブ置き場へ書いたときは APPDATA と scripts/state の両方へ同期。
 */
function saveMapping(dataDir, entries, options) {
  const opts = options || {};
  let list;
  if (Array.isArray(entries)) {
    list = entries;
  } else if (entries && typeof entries === 'object') {
    list = Object.keys(entries).map((scene) => {
      const raw = entries[scene];
      if (raw == null) return { scene: scene, title: '', category: '' };
      return {
        scene: scene,
        title: raw.title,
        category: raw.category
      };
    });
  } else {
    return { ok: false, error: 'bad-entries' };
  }

  const map = {};
  const seen = Object.create(null);
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] || {};
    const scene = cleanText(row.scene != null ? row.scene : row.sceneName, MAX_SCENE);
    if (!scene) return { ok: false, error: 'empty-scene', index: i };
    if (seen[scene]) return { ok: false, error: 'duplicate-scene', scene: scene };
    seen[scene] = true;
    const json = entryToJson(row);
    if (!json) continue;
    map[scene] = json;
  }

  const target = resolveWriteTarget(dataDir, opts.file);
  try {
    atomicWriteJson(target, map);
  } catch (_) {
    return { ok: false, error: 'write-failed', file: target };
  }

  if (isLivePath(target)) {
    const primary = SCRIPTS_STATE;
    const mirror = appDataPath();
    const targets = [primary, mirror];
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      if (path.resolve(t) === path.resolve(target)) continue;
      try { atomicWriteJson(t, map); } catch (_) { /* 同期失敗は本書きを成功扱い */ }
    }
  }

  return { ok: true, file: target, map: map };
}

module.exports = {
  loadMapping,
  normalizeEntry,
  entryToJson,
  saveMapping,
  candidates,
  SCRIPTS_STATE,
  MAX_SCENE,
  MAX_TITLE,
  MAX_CATEGORY
};
