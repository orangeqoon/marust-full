'use strict';

// The calendar settings API owns only these three fields. Other config fields
// are retained byte-for-byte at the object level when a patch is saved.

const fs = require('fs');
const path = require('path');

const FILE = 'config.json';
const MAX_BYTES = 1024 * 1024;
const DEFAULTS = Object.freeze({ calendarId: 'primary', mergeGapMinutes: 10, minEventSeconds: 60 });
const RANGES = Object.freeze({ mergeGapMinutes: [0, 1440], minEventSeconds: [0, 86400] });
const KEYS = new Set(Object.keys(DEFAULTS));

function readConfig(dir) {
  if (typeof dir !== 'string' || !dir) return {};
  try {
    const file = path.join(dir, FILE);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return {};
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) {
    return {};
  }
}

function validCalendarId(value) {
  return typeof value === 'string' && value.trim() !== '' && value.trim().length <= 200 &&
    !/[\\/?#]|\.\./.test(value.trim());
}

function validNumber(key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (key === 'minEventSeconds' && !Number.isInteger(value)) return false;
  const range = RANGES[key];
  return !!range && value >= range[0] && value <= range[1];
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    calendarId: validCalendarId(src.calendarId) ? src.calendarId.trim() : DEFAULTS.calendarId,
    mergeGapMinutes: validNumber('mergeGapMinutes', src.mergeGapMinutes) ? src.mergeGapMinutes : DEFAULTS.mergeGapMinutes,
    minEventSeconds: validNumber('minEventSeconds', src.minEventSeconds) ? src.minEventSeconds : DEFAULTS.minEventSeconds
  };
}

function validatePatch(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { ok: false, error: 'bad-value' };
  const patch = {};
  const names = Object.keys(params);
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i];
    if (!KEYS.has(key)) return { ok: false, error: 'bad-value' };
    const value = params[key];
    if (key === 'calendarId') {
      if (!validCalendarId(value)) return { ok: false, error: 'bad-value' };
      patch[key] = value.trim();
    } else {
      if (!validNumber(key, value)) return { ok: false, error: 'bad-value' };
      patch[key] = value;
    }
  }
  return { ok: true, patch: patch };
}

function writeConfig(dir, patch) {
  if (typeof dir !== 'string' || !dir) return { ok: false, error: 'not-ready' };
  const file = path.join(dir, FILE);
  let current = {};
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return { ok: false, error: 'config-unreadable' };
    current = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!current || typeof current !== 'object' || Array.isArray(current)) return { ok: false, error: 'config-unreadable' };
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, error: 'config-unreadable' };
  }
  const next = Object.assign(Object.create(null), current, patch);
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, config: next };
  } catch (_) {
    try { fs.rmSync(tmp, { force: true }); } catch (__) { /* ignore cleanup failure */ }
    return { ok: false, error: 'write-failed' };
  }
}

function publicSettings(raw) {
  return normalize(raw);
}

module.exports = {
  FILE,
  DEFAULTS,
  RANGES,
  validCalendarId,
  validNumber,
  readConfig,
  normalize,
  validatePatch,
  writeConfig,
  publicSettings
};
