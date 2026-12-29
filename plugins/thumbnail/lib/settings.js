'use strict';

const fs = require('fs');
const path = require('path');

const VERSION = 3;
const FILE = 'thumbnail-settings.json';
const MAX_FILE_BYTES = 256 * 1024;
const SITES = Object.freeze(['youtube', 'niconico', 'fc2', 'twitcasting', 'vk', 'whowatch']);

function clean(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > (max || 120) || /[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function siteList(value) {
  const values = Array.isArray(value) ? value : [value];
  return Array.from(new Set(values.filter((site) => SITES.includes(site))));
}

function defaultTarget() {
  return { video: 'live', videoId: '' };
}

function defaults() {
  return {
    version: VERSION,
    sites: ['youtube'],
    immediate: false,
    clipboardEnabled: false,
    contextMenuEnabled: false,
    targets: {
      youtube: defaultTarget(),
      niconico: defaultTarget(),
      fc2: defaultTarget(),
      twitcasting: defaultTarget(),
      vk: defaultTarget(),
      whowatch: defaultTarget()
    }
  };
}

function targetIdLooksValid(site, value) {
  const id = clean(value, 120);
  if (!id) return false;
  if (site === 'niconico') return /^lv[0-9]{1,16}$/.test(id);
  if (site === 'fc2') return /^[0-9]{1,16}$/.test(id);
  if (site === 'twitcasting') return /^[0-9]{1,20}$/.test(id);
  if (site === 'vk') return /^[0-9]{1,16}$/.test(id);
  if (site === 'whowatch') return /^[0-9]{1,20}$/.test(id);
  // YouTube IDs are normally 11 characters. Keep fixtures and existing
  // callers useful while rejecting niconico program IDs from this slot.
  return !/^lv[0-9]{1,16}$/.test(id) && /^[A-Za-z0-9_-]{6,120}$/.test(id);
}

function normalizeTarget(site, value, fallback, migrateLegacy) {
  const base = fallback || defaultTarget();
  if (typeof value === 'string') {
    if (value === 'live' || !value) return defaultTarget();
    return { video: 'explicit', videoId: targetIdLooksValid(site, value) ? clean(value, 120) : clean(value, 120) };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.assign({}, base);
  const mode = value.video === 'live' ? 'live' : (value.video === 'explicit' ? 'explicit' : '');
  const id = clean(value.videoId != null ? value.videoId : value.id, 120);
  if (mode === 'live') return defaultTarget();
  if (mode === 'explicit') return { video: 'explicit', videoId: id };
  if (id) return { video: 'explicit', videoId: id };
  return migrateLegacy ? defaultTarget() : Object.assign({}, base);
}

function targetSource(targets, site) {
  if (Array.isArray(targets)) {
    const row = targets.find((item) => item && item.site === site);
    return row || null;
  }
  return targets && typeof targets === 'object' ? targets[site] : null;
}

function normalizeSettings(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const oldVersion = source.version !== VERSION;
  const sites = siteList(source.sites);
  const selectedSites = sites.length ? sites : ['youtube'];
  const oldVideo = source.video === 'explicit' ? 'explicit' : 'live';
  const oldId = clean(source.videoId, 120);
  const targets = {};
  SITES.forEach((site) => {
    let raw = targetSource(source.targets, site);
    if (!raw && oldVersion) raw = { video: oldVideo, videoId: oldId };
    targets[site] = normalizeTarget(site, raw, defaultTarget(), oldVersion);
    // A v1 explicit ID is copied only into the site whose ID format accepts it.
    if (oldVersion && !targetSource(source.targets, site) && oldVideo === 'explicit' && !targetIdLooksValid(site, oldId)) {
      targets[site] = defaultTarget();
    }
  });
  return {
    version: VERSION,
    sites: selectedSites,
    immediate: source.immediate === true,
    clipboardEnabled: source.clipboardEnabled === true,
    contextMenuEnabled: source.contextMenuEnabled === true,
    targets
  };
}

function fileFor(ctxOrDir) {
  const dir = typeof ctxOrDir === 'string' ? ctxOrDir : (ctxOrDir && ctxOrDir.dataDir);
  return typeof dir === 'string' && dir ? path.join(dir, FILE) : '';
}

function readSettingsFile(file) {
  if (!file) return { ok: true, found: false, value: null, error: '' };
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return { ok: false, found: true, value: null, error: 'settings-read-failed' };
    let value;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    } catch (_) {
      return { ok: false, found: true, value: null, error: 'settings-read-failed' };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, found: true, value: null, error: 'settings-read-failed' };
    }
    return { ok: true, found: true, value, error: '' };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, found: false, value: null, error: '' };
    return { ok: false, found: true, value: null, error: 'settings-read-failed' };
  }
}

function saveSettings(ctxOrDir, input) {
  const file = fileFor(ctxOrDir);
  const settings = normalizeSettings(input);
  if (!file) return { ok: true, settings };
  const existing = readSettingsFile(file);
  if (!existing.ok) return { ok: false, error: existing.error, settings };
  let tmp = '';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(settings) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, settings };
  } catch (_) {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    return { ok: false, error: 'settings-save-failed', settings };
  }
}

function loadSettingsState(ctxOrDir) {
  const file = fileFor(ctxOrDir);
  const read = readSettingsFile(file);
  if (!read.ok) return { settings: defaults(), error: read.error, saveError: '' };
  const raw = read.value;
  const settings = normalizeSettings(raw || {});
  const migrated = !!raw && raw.version !== VERSION;
  if (!migrated) return { settings, error: '', saveError: '' };
  const saved = saveSettings(ctxOrDir, settings);
  return { settings, error: '', saveError: saved.ok ? '' : saved.error };
}

function loadSettings(ctxOrDir) {
  return loadSettingsState(ctxOrDir).settings;
}

function createSettingsStore(options) {
  const opts = options || {};
  const ctxOrDir = opts.ctx || opts.dir || '';
  let loaded = loadSettingsState(ctxOrDir);
  let current = loaded.settings;
  let readError = loaded.error;
  let saveError = loaded.saveError;
  return {
    get() { return JSON.parse(JSON.stringify(current)); },
    load() {
      loaded = loadSettingsState(ctxOrDir);
      current = loaded.settings;
      readError = loaded.error;
      saveError = loaded.saveError;
      return this.get();
    },
    save(next) {
      if (readError) return { ok: false, error: readError, settings: this.get() };
      const result = saveSettings(ctxOrDir, next);
      if (result.ok) {
        current = result.settings;
        saveError = '';
      } else {
        saveError = result.error || 'settings-save-failed';
      }
      return result;
    },
    error() { return readError || saveError; },
    readError() { return readError; }
  };
}

module.exports = {
  VERSION,
  FILE,
  SITES,
  defaults,
  normalizeSettings,
  targetIdLooksValid,
  loadSettings,
  saveSettings,
  createSettingsStore
};
