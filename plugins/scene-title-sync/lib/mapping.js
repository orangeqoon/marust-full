'use strict';

/**
 * OBS 番組シーン名 → { title?, category? } の対応表を読む／書く。
 * 題名だけ・カテゴリだけの行を許す（空の欄はキーごと省略）。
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
    } catch (_) { /* 次の候補 */ }
  }
  return { ok: false, file: '', map: {} };
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

/** 行を正規化。題名もカテゴリも無ければ null。hasTitle / hasCategory で欄の有無を示す。 */
function normalizeEntry(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const title = cleanText(row.title, MAX_TITLE);
  const category = cleanText(row.category, MAX_CATEGORY);
  if (!title && !category) return null;
  return { title: title, category: category, hasTitle: !!title, hasCategory: !!category };
}

function entryFor(map, sceneName) {
  if (!map || typeof map !== 'object') return null;
  const key = String(sceneName || '');
  if (!Object.prototype.hasOwnProperty.call(map, key)) return null;
  return normalizeEntry(map[key]);
}

/** 保存用。空の欄はキーごと付けない。 */
function entryToJson(entry) {
  const n = normalizeEntry(entry);
  if (!n) return null;
  const out = {};
  if (n.hasTitle) out.title = n.title;
  if (n.hasCategory) out.category = n.category;
  return out;
}

function atomicWriteJson(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  const text = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, file + '.bak'); } catch (_) { /* bak 失敗は無視 */ }
    }
  } catch (_) { /* ignore */ }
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

/**
 * 対応表をマージして保存。entries は { sceneName: { title?, category? } | null }。
 * null / 両方空 → そのシーン行を削除。他のキーは残す。
 * APPDATA 側へも同じ内容を同期（書き先が APPDATA 自身でなければ）。
 */
function saveMapping(dataDir, entries, options) {
  const opts = options || {};
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return { ok: false, error: 'bad-entries' };
  }
  const target = resolveWriteTarget(dataDir, opts.file);
  const loaded = loadMapping(dataDir);
  const map = Object.assign({}, loaded.map && typeof loaded.map === 'object' ? loaded.map : {});
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i += 1) {
    const scene = cleanText(keys[i], MAX_SCENE);
    if (!scene) continue;
    const raw = entries[keys[i]];
    if (raw == null) {
      delete map[scene];
      continue;
    }
    const json = entryToJson(raw);
    if (!json) {
      delete map[scene];
      continue;
    }
    map[scene] = json;
  }
  try {
    atomicWriteJson(target, map);
  } catch (_) {
    return { ok: false, error: 'write-failed', file: target };
  }
  // 本置き場（scripts/state）へ書いたときだけ APPDATA へ同期。試験用の一時ファイルでは同期しない。
  if (path.resolve(target) === path.resolve(SCRIPTS_STATE)) {
    const mirror = appDataPath();
    if (path.resolve(mirror) !== path.resolve(target)) {
      try { atomicWriteJson(mirror, map); } catch (_) { /* 同期失敗は本書きを成功扱い */ }
    }
  }
  return { ok: true, file: target, map: map };
}

module.exports = {
  loadMapping,
  entryFor,
  normalizeEntry,
  entryToJson,
  saveMapping,
  candidates,
  SCRIPTS_STATE,
  MAX_SCENE,
  MAX_TITLE,
  MAX_CATEGORY
};
