'use strict';

// Per-session calendar sync state. Keep this file deliberately smaller than the
// queue: it never stores titles, request bodies, credentials, or Google errors.

const fs = require('fs');
const path = require('path');

const FILE = 'records.json';
const MAX_RECORDS = 5000;
const MAX_BYTES = 8 * 1024 * 1024;
const STATES = new Set(['local', 'disabled', 'shadow', 'pending', 'sent', 'needs-login', 'error']);
const SESSION_ID_RE = /^[A-Za-z0-9:_-]{1,256}$/;
const EVENT_ID_RE = /^[A-Za-z0-9:_-]{0,1024}$/;
const ERROR_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

function readJson(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* keep the existing file */ }
    throw err;
  }
}

function isoOr(value, fallback) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function cleanSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID_RE.test(value)) return '';
  return value;
}

function cleanEventId(value) {
  if (value == null) return '';
  if (typeof value !== 'string' || !EVENT_ID_RE.test(value)) return '';
  return value;
}

function cleanError(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !ERROR_RE.test(value)) return 'error';
  return value;
}

function normalizeRow(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const sessionId = cleanSessionId(value.sessionId);
  if (!sessionId || !STATES.has(value.state)) return null;
  const updatedAt = isoOr(value.updatedAt, '');
  if (!updatedAt) return null;
  return {
    sessionId: sessionId,
    state: value.state,
    eventId: cleanEventId(value.eventId),
    error: cleanError(value.error),
    updatedAt: updatedAt
  };
}

function sameStatus(a, b) {
  return !!a && !!b && a.sessionId === b.sessionId && a.state === b.state &&
    a.eventId === b.eventId && a.error === b.error;
}

function clone(row) {
  return row ? {
    sessionId: row.sessionId,
    state: row.state,
    eventId: row.eventId,
    error: row.error,
    updatedAt: row.updatedAt
  } : null;
}

function createRecordStore(options) {
  const opts = options || {};
  let dir = typeof opts.dir === 'string' ? opts.dir : '';
  let rows = [];

  function file() {
    return dir ? path.join(dir, FILE) : '';
  }

  function load(nextDir) {
    if (typeof nextDir === 'string') dir = nextDir;
    rows = [];
    const parsed = file() ? readJson(file()) : null;
    const source = parsed && Array.isArray(parsed.rows) ? parsed.rows : (Array.isArray(parsed) ? parsed : []);
    for (let i = 0; i < source.length; i += 1) {
      const row = normalizeRow(source[i]);
      if (row) rows.push(row);
    }
    if (rows.length > MAX_RECORDS) rows = rows.slice(-MAX_RECORDS);
    return rows.map(clone);
  }

  function save() {
    if (!file()) return false;
    try {
      writeJson(file(), { version: 1, rows: rows.map(clone) });
      return true;
    } catch (_) {
      return false;
    }
  }

  function find(sessionId) {
    const id = cleanSessionId(sessionId);
    if (!id) return null;
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].sessionId === id) return rows[i];
    }
    return null;
  }

  function upsert(input) {
    const value = input && typeof input === 'object' ? input : {};
    const sessionId = cleanSessionId(value.sessionId);
    if (!sessionId || !STATES.has(value.state)) return { ok: false, error: 'bad-value' };
    const current = find(sessionId);
    const row = {
      sessionId: sessionId,
      state: value.state,
      eventId: Object.prototype.hasOwnProperty.call(value, 'eventId')
        ? cleanEventId(value.eventId)
        : (current ? current.eventId : ''),
      error: Object.prototype.hasOwnProperty.call(value, 'error')
        ? cleanError(value.error)
        : (current ? current.error : null),
      updatedAt: isoOr(value.updatedAt, new Date().toISOString())
    };
    if (!row.updatedAt) row.updatedAt = new Date().toISOString();
    const changed = !sameStatus(current, row);
    const previous = rows.slice();
    if (current) {
      rows[rows.indexOf(current)] = row;
    } else {
      rows.push(row);
      if (rows.length > MAX_RECORDS) rows.splice(0, rows.length - MAX_RECORDS);
    }
    const saved = save();
    if (!saved) {
      rows = previous;
      return { ok: false, error: 'write-failed', saved: false };
    }
    return { ok: true, row: clone(row), changed: changed, saved: saved };
  }

  function get(sessionIds) {
    if (sessionIds === undefined) return rows.slice(0, MAX_RECORDS).map(clone);
    if (!Array.isArray(sessionIds)) return null;
    const wanted = new Set();
    for (let i = 0; i < sessionIds.length && i < MAX_RECORDS; i += 1) {
      const id = cleanSessionId(sessionIds[i]);
      if (id) wanted.add(id);
    }
    return rows.filter((row) => wanted.has(row.sessionId)).slice(0, MAX_RECORDS).map(clone);
  }

  return {
    load: load,
    save: save,
    find: function (sessionId) { return clone(find(sessionId)); },
    upsert: upsert,
    get: get,
    file: file,
    maxRecords: MAX_RECORDS
  };
}

module.exports = {
  FILE,
  MAX_RECORDS,
  STATES,
  cleanSessionId,
  cleanEventId,
  cleanError,
  normalizeRow,
  createRecordStore
};
