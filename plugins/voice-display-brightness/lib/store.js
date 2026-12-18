'use strict';

const defaultFs = require('node:fs');
const path = require('node:path');

const SETTINGS_FILENAME = 'settings.json';
const VALID_SCOPES = new Set(['all', 'primary']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function clampInteger(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function defaultSettings() {
  return {
    version: 1,
    enabled: true,
    targetScope: 'all',
    minBrightness: 5,
    dedupeSec: 1.5,
    maxUtteranceAgeSec: 30,
  };
}

function normalizeSettings(raw, current = defaultSettings()) {
  const src = isPlainObject(raw) ? raw : {};
  const scopeRaw = typeof src.targetScope === 'string' ? src.targetScope.trim() : '';
  const targetScope = VALID_SCOPES.has(scopeRaw)
    ? scopeRaw
    : VALID_SCOPES.has(current.targetScope)
      ? current.targetScope
      : 'all';

  return {
    version: 1,
    enabled:
      typeof src.enabled === 'boolean'
        ? src.enabled
        : typeof current.enabled === 'boolean'
          ? current.enabled
          : true,
    targetScope,
    minBrightness: clampInteger(
      src.minBrightness !== undefined ? Number(src.minBrightness) : current.minBrightness,
      0,
      50,
      5,
    ),
    dedupeSec: clampNumber(
      src.dedupeSec !== undefined ? Number(src.dedupeSec) : current.dedupeSec,
      0,
      60,
      1.5,
    ),
    maxUtteranceAgeSec: clampInteger(
      src.maxUtteranceAgeSec !== undefined
        ? Number(src.maxUtteranceAgeSec)
        : current.maxUtteranceAgeSec,
      0,
      300,
      30,
    ),
  };
}

/**
 * Create a JSON settings store inside ctx.dataDir.
 * @param {{ dataDir: string, fs?: typeof defaultFs }} opts
 */
function createStore(opts) {
  const fs = (opts && opts.fs) || defaultFs;
  const dataDir = opts && opts.dataDir ? String(opts.dataDir) : '';
  if (!dataDir) {
    throw new Error('voice-display-brightness store requires dataDir');
  }
  const filePath = path.join(dataDir, SETTINGS_FILENAME);

  let data = defaultSettings();
  let loadError = '';

  function writeAtomic(obj) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  function load() {
    loadError = '';
    try {
      if (!fs.existsSync(filePath)) {
        data = defaultSettings();
        return { ok: true, data: { ...data }, created: false };
      }
      const rawText = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(rawText);
      data = normalizeSettings(parsed, defaultSettings());
      return { ok: true, data: { ...data }, created: false };
    } catch (err) {
      data = defaultSettings();
      loadError = err && err.message ? err.message : String(err);
      return { ok: false, error: loadError, data: { ...data } };
    }
  }

  function save(patch) {
    if (!isPlainObject(patch)) {
      return { ok: false, error: 'settings must be an object' };
    }
    const next = normalizeSettings(patch, data);
    try {
      writeAtomic(next);
      data = next;
      loadError = '';
      return { ok: true, data: { ...data } };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  function getData() {
    return { ...data };
  }

  function getLoadError() {
    return loadError;
  }

  return {
    load,
    save,
    getData,
    getLoadError,
  };
}

module.exports = {
  createStore,
  defaultSettings,
  normalizeSettings,
};
