'use strict';

/**
 * Timer-owned local run history.
 *
 * The current file is deliberately small and bounded.  An active run is kept
 * in a separate checkpoint so a normal timer tick never rewrites the history
 * file.  Completed rows which pass the row/age limit are moved to an archive
 * file instead of being silently discarded.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_ROWS = 5000;
const MAX_RETENTION_DAYS = 90;
const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SEC = 24 * 60 * 60;
const MAX_TEXT = 200;
const MAX_CATEGORY = 100;
const MAX_REASON = 120;
const MAX_SESSION = 200;
const MAX_EVENT = 1024;
// A full 5000-row file can contain bounded Unicode/user text and sync
// metadata. Keep the stat guard comfortably above that self-written size
// while still bounding every read.
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE_ROWS = 5000;
const HISTORY_FILE = 'history.json';
const ACTIVE_FILE = 'active.json';
const SETTINGS_FILE = 'history-settings.json';
const ARCHIVE_INDEX_FILE = 'history-archives.json';
const ARCHIVE_DIR = 'archives';
const VALID_STATES = new Set(['running', 'completed', 'interrupted']);
const VALID_SYNC_STATES = new Set(['local', 'disabled', 'shadow', 'pending', 'sent', 'needs-login', 'error']);

function clip(value, max) {
  return Array.from(value == null ? '' : String(value)).slice(0, max).join('');
}

function iso(value, fallback) {
  const fallbackValue = fallback == null ? '' : fallback;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : fallbackValue;
  }
  if (typeof value !== 'string' && typeof value !== 'number') return fallbackValue;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallbackValue;
}

function number(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const out = Math.trunc(n);
  if (out < min || out > max) return fallback;
  return out;
}

function defaultTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch (_) {
    return 'UTC';
  }
}

function validTimeZone(value) {
  const tz = value == null || value === '' ? defaultTimeZone() : String(value);
  if (tz.length > 100) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return tz;
  } catch (_) {
    return null;
  }
}

function validDateFilter(value) {
  if (value == null || value === '') return '';
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [year, month, day] = text.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return text;
}

function newRunId(nowFn) {
  let stamp = Date.now();
  try {
    const value = nowFn();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isFinite(date.getTime())) stamp = date.getTime();
  } catch (_) { /* fallback to the process clock */ }
  let suffix = '';
  try {
    suffix = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : crypto.randomBytes(12).toString('hex');
  } catch (_) {
    suffix = Math.random().toString(36).slice(2);
  }
  return 'r-' + stamp.toString(36) + '-' + suffix;
}

function safeArchiveId(value) {
  return typeof value === 'string' && /^a-[A-Za-z0-9_-]{1,100}$/.test(value) ? value : '';
}

function normalizeSync(raw, fallbackAt) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let state = typeof src.state === 'string' ? src.state : 'local';
  if (!VALID_SYNC_STATES.has(state)) state = 'error';
  return {
    state,
    error: src.error == null || src.error === '' ? null : clip(src.error, MAX_REASON),
    eventId: clip(src.eventId, MAX_EVENT),
    updatedAt: iso(src.updatedAt, fallbackAt || '')
  };
}

function normalizeRow(raw, fallbackAt) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runId = clip(raw.runId, 120);
  if (!runId) return null;
  const startedAt = iso(raw.startedAt, '');
  if (!startedAt) return null;
  const state = VALID_STATES.has(raw.state) ? raw.state : 'interrupted';
  const endedAt = raw.endedAt ? iso(raw.endedAt, '') : '';
  const at = fallbackAt || startedAt;
  return {
    runId,
    sessionId: clip(raw.sessionId, MAX_SESSION),
    title: clip(raw.title, MAX_TEXT),
    category: clip(raw.category, MAX_CATEGORY),
    startedAt,
    endedAt,
    elapsedSec: number(raw.elapsedSec, 0, 0, MAX_SEC),
    state,
    reason: clip(raw.reason, MAX_REASON),
    sync: normalizeSync(raw.sync, at)
  };
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function fileRead(file, maxBytes) {
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > (maxBytes || MAX_ARCHIVE_BYTES)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    // Never remove or overwrite the previous file after a failed rename. A
    // failed atomic replacement must be recoverable on the next write.
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* best effort */ }
    throw error;
  }
}

function localParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const out = {};
  for (const part of parts) {
    if (part.type === 'year' || part.type === 'month' || part.type === 'day') out[part.type] = Number(part.value);
  }
  return out;
}

function localDate(date, timeZone) {
  const p = localParts(date, timeZone);
  if (!p.year || !p.month || !p.day) return '';
  return String(p.year).padStart(4, '0') + '-' + String(p.month).padStart(2, '0') + '-' + String(p.day).padStart(2, '0');
}

function localDateToUtc(dateText, timeZone) {
  const [year, month, day] = dateText.split('-').map(Number);
  const wanted = Date.UTC(year, month - 1, day);
  let guess = wanted;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  // Solve local-midnight = UTC instant + zone offset. Recomputing the offset
  // handles DST boundaries without assuming a fixed Tokyo/NY offset.
  for (let i = 0; i < 4; i += 1) {
    const parts = {};
    for (const part of formatter.formatToParts(new Date(guess))) {
      if (['year', 'month', 'day', 'hour', 'minute', 'second'].includes(part.type)) parts[part.type] = Number(part.value);
    }
    const representedLocal = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    guess = wanted - (representedLocal - guess);
  }
  return guess;
}

function nextLocalDate(dateText) {
  const [year, month, day] = dateText.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return next.toISOString().slice(0, 10);
}

function formulaSafe(value) {
  const text = value == null ? '' : String(value);
  return /^[\t ]*[=+\-@]/.test(text) ? "'" + text : text;
}

function csvCell(value) {
  const text = formulaSafe(value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

const CSV_FIELDS = [
  ['runId', (row) => row.runId],
  ['sessionId', (row) => row.sessionId],
  ['title', (row) => row.title],
  ['category', (row) => row.category],
  ['startedAt', (row) => row.startedAt],
  ['endedAt', (row) => row.endedAt],
  ['elapsedSec', (row) => row.elapsedSec],
  ['state', (row) => row.state],
  ['reason', (row) => row.reason],
  ['syncState', (row) => row.sync && row.sync.state],
  ['syncError', (row) => row.sync && row.sync.error],
  ['eventId', (row) => row.sync && row.sync.eventId],
  ['syncUpdatedAt', (row) => row.sync && row.sync.updatedAt]
];

function rowsToCsv(rows) {
  const lines = [CSV_FIELDS.map((field) => csvCell(field[0])).join(',')];
  for (const row of rows) lines.push(CSV_FIELDS.map((field) => csvCell(field[1](row))).join(','));
  return lines.join('\r\n') + '\r\n';
}

function createHistory(options) {
  const opts = options || {};
  const dir = typeof opts.dir === 'string' ? opts.dir : '';
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  const clockMs = () => {
    try {
      const date = nowFn();
      const value = date instanceof Date ? date : new Date(date);
      if (Number.isFinite(value.getTime())) return value.getTime();
    } catch (_) { /* fallback below */ }
    return Date.now();
  };
  const nowIso = () => new Date(clockMs()).toISOString();
  const historyPath = () => path.join(dir, HISTORY_FILE);
  const activePath = () => path.join(dir, ACTIVE_FILE);
  const settingsPath = () => path.join(dir, SETTINGS_FILE);
  const archiveIndexPath = () => path.join(dir, ARCHIVE_INDEX_FILE);
  const archivePath = (archiveId) => path.join(dir, ARCHIVE_DIR, archiveId + '.json');

  let rows = [];
  let archives = [];
  let settings = { maxRows: DEFAULT_MAX_ROWS, retentionDays: DEFAULT_RETENTION_DAYS };
  let active = null;
  let loaded = false;
  let checkpointAt = 0;

  function persistRows() {
    if (!dir) return false;
    try {
      atomicWrite(historyPath(), { version: 1, rows: rows });
      return true;
    } catch (_) {
      return false;
    }
  }

  function persistSettings() {
    if (!dir) return false;
    try {
      atomicWrite(settingsPath(), { version: 1, maxRows: settings.maxRows, retentionDays: settings.retentionDays });
      return true;
    } catch (_) {
      return false;
    }
  }

  function persistArchives() {
    if (!dir) return false;
    try {
      atomicWrite(archiveIndexPath(), { version: 1, archives: archives });
      return true;
    } catch (_) {
      return false;
    }
  }

  function checkpointWrite() {
    if (!dir || !active) return false;
    try {
      atomicWrite(activePath(), {
        version: 1,
        runId: active.runId,
        sessionId: active.sessionId,
        title: active.title,
        category: active.category,
        startedAt: active.startedAt,
        elapsedSec: active.elapsedSec,
        lastAt: active.lastAt
      });
      checkpointAt = clockMs();
      return true;
    } catch (_) {
      return false;
    }
  }

  function checkpointRemove() {
    if (!dir) return;
    try { fs.rmSync(activePath(), { force: true }); } catch (_) { /* best effort */ }
  }

  function readRows() {
    const data = fileRead(historyPath(), MAX_ARCHIVE_BYTES);
    const source = data && Array.isArray(data.rows) ? data.rows : [];
    rows = source.map((row) => normalizeRow(row, nowIso())).filter(Boolean).slice(0, MAX_ROWS + 1);
  }

  function readSettings() {
    const data = fileRead(settingsPath(), 64 * 1024);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    settings.maxRows = number(data.maxRows, DEFAULT_MAX_ROWS, 1, MAX_ROWS);
    settings.retentionDays = number(data.retentionDays, DEFAULT_RETENTION_DAYS, 1, MAX_RETENTION_DAYS);
  }

  function readArchives() {
    const data = fileRead(archiveIndexPath(), MAX_ARCHIVE_BYTES);
    const source = data && Array.isArray(data.archives) ? data.archives : [];
    archives = source.filter((row) => row && safeArchiveId(row.archiveId)).map((row) => ({
      archiveId: row.archiveId,
      createdAt: iso(row.createdAt, nowIso()),
      count: number(row.count, 0, 0, MAX_ARCHIVE_ROWS),
      oldestAt: iso(row.oldestAt, ''),
      newestAt: iso(row.newestAt, '')
    }));
  }

  function makeArchiveId() {
    let suffix = '';
    try { suffix = crypto.randomBytes(8).toString('hex'); } catch (_) { suffix = Math.random().toString(36).slice(2); }
    return 'a-' + clockMs().toString(36) + '-' + suffix;
  }

  function archiveRows(move) {
    if (!move.length || !dir) return false;
    const created = [];
    const nextArchives = archives.slice();
    for (let at = 0; at < move.length; at += MAX_ARCHIVE_ROWS) {
      const chunk = move.slice(at, at + MAX_ARCHIVE_ROWS).map(clone);
      const archiveId = makeArchiveId();
      try {
        atomicWrite(archivePath(archiveId), { version: 1, rows: chunk });
        nextArchives.push({
          archiveId,
          createdAt: nowIso(),
          count: chunk.length,
          oldestAt: chunk.reduce((min, row) => !min || row.startedAt < min ? row.startedAt : min, ''),
          newestAt: chunk.reduce((max, row) => !max || row.startedAt > max ? row.startedAt : max, '')
        });
        created.push(archiveId);
      } catch (_) {
        for (const id of created) { try { fs.rmSync(archivePath(id), { force: true }); } catch (_) {} }
        return false;
      }
    }
    archives = nextArchives;
    if (!persistArchives()) {
      archives = archives.filter((row) => !created.includes(row.archiveId));
      for (const id of created) { try { fs.rmSync(archivePath(id), { force: true }); } catch (_) {} }
      return false;
    }
    return created.length > 0;
  }

  function enforceBounds() {
    if (!rows.length) return false;
    const beforeRows = rows.slice();
    const beforeArchives = archives.slice();
    const cutoff = clockMs() - settings.retentionDays * 24 * 60 * 60 * 1000;
    const move = [];
    const keep = [];
    for (const row of rows) {
      const old = row.state !== 'running' && Date.parse(row.endedAt || row.startedAt) < cutoff;
      if (old) move.push(row); else keep.push(row);
    }
    rows = keep;
    if (rows.length > settings.maxRows) {
      const candidates = rows
        .filter((row) => row.state !== 'running')
        .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      // Running rows remain visible and cannot be archived. Archive enough
      // finalized rows to keep the current file within the configured cap.
      const need = rows.length - settings.maxRows;
      const extra = candidates.slice(0, need);
      const selected = new Set(extra.map((row) => row.runId));
      for (const row of extra) move.push(row);
      rows = rows.filter((row) => !selected.has(row.runId));
    }
    if (!move.length) return false;
    const archived = archiveRows(move);
    if (!archived) {
      // Restore in chronological order when disk is unavailable.
      rows = rows.concat(move);
      rows.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      return false;
    }
    if (!persistRows()) {
      rows = beforeRows;
      const removed = archives.filter((item) => !beforeArchives.some((old) => old.archiveId === item.archiveId));
      archives = beforeArchives;
      for (const item of removed) { try { fs.rmSync(archivePath(item.archiveId), { force: true }); } catch (_) {} }
      persistArchives();
      return false;
    }
    return true;
  }

  function recoverCheckpoint() {
    const cp = fileRead(activePath(), 256 * 1024);
    if (!cp || typeof cp !== 'object' || !cp.runId) return false;
    const at = iso(cp.lastAt, iso(cp.startedAt, nowIso()));
    const elapsed = number(cp.elapsedSec, 0, 0, MAX_SEC);
    let row = rows.find((item) => item.runId === clip(cp.runId, 120));
    if (!row) {
      row = normalizeRow({
        runId: cp.runId,
        sessionId: cp.sessionId,
        title: cp.title,
        category: cp.category,
        startedAt: cp.startedAt,
        endedAt: at,
        elapsedSec: elapsed,
        state: 'interrupted',
        reason: 'reload',
        sync: { state: cp.sessionId ? 'pending' : 'disabled', updatedAt: at }
      }, at);
      if (row) rows.push(row);
    } else if (row.state === 'running') {
      row.state = 'interrupted';
      row.endedAt = at;
      row.elapsedSec = elapsed;
      row.reason = row.reason || 'reload';
    }
    const saved = persistRows();
    if (!saved) return false;
    active = null;
    checkpointRemove();
    enforceBounds();
    return !!row;
  }

  function load() {
    if (loaded) return { ok: true, recovered: false };
    loaded = true;
    readSettings();
    readArchives();
    readRows();
    const recovered = recoverCheckpoint();
    enforceBounds();
    return { ok: true, recovered: recovered };
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function start(input) {
    ensureLoaded();
    const data = input && typeof input === 'object' ? input : {};
    if (active) return { ok: true, row: clone(active), existing: true };
    const startedAt = iso(data.startedAt, nowIso());
    const sync = data.sync || { state: data.mode === 'legacy' ? 'disabled' : (data.mode === 'shadow' ? 'shadow' : 'pending'), updatedAt: startedAt };
    const row = normalizeRow({
      runId: data.runId || newRunId(nowFn),
      sessionId: data.sessionId,
      title: data.title,
      category: data.category,
      startedAt,
      endedAt: '',
      elapsedSec: 0,
      state: 'running',
      reason: '',
      sync
    }, startedAt);
    if (!row) return { ok: false, error: 'unavailable' };
    rows.push(row);
    active = row;
    checkpointAt = 0;
    if (!checkpointWrite() || !persistRows()) {
      rows.pop();
      active = null;
      checkpointRemove();
      return { ok: false, error: 'write-failed' };
    }
    enforceBounds();
    return { ok: true, row: clone(row) };
  }

  function updateElapsed(runId, elapsedSec, at) {
    ensureLoaded();
    const row = rows.find((item) => item.runId === runId);
    if (!row || row.state !== 'running') return { ok: false, error: 'not-running' };
    row.elapsedSec = number(elapsedSec, row.elapsedSec, 0, MAX_SEC);
    if (active && active.runId === runId) {
      active.elapsedSec = row.elapsedSec;
      active.lastAt = iso(at, nowIso());
    }
    return { ok: true, row: clone(row) };
  }

  function checkpoint(runId, elapsedSec, at) {
    const result = updateElapsed(runId, elapsedSec, at);
    if (!result.ok || !active || active.runId !== runId) return result;
    const now = clockMs();
    if (!checkpointAt || now - checkpointAt >= 60 * 1000) checkpointWrite();
    return result;
  }

  function finish(input) {
    ensureLoaded();
    const data = input && typeof input === 'object' ? input : {};
    const runId = clip(data.runId, 120);
    const row = rows.find((item) => item.runId === runId);
    if (!row) return { ok: false, error: 'not-found' };
    if (row.state !== 'running') return { ok: true, row: clone(row), existing: true };
    const previous = clone(row);
    const previousActive = active;
    const endedAt = iso(data.endedAt, nowIso());
    const elapsed = number(data.elapsedSec, row.elapsedSec, 0, MAX_SEC);
    row.endedAt = endedAt;
    row.elapsedSec = elapsed;
    row.state = data.state === 'interrupted' ? 'interrupted' : 'completed';
    row.reason = clip(data.reason, MAX_REASON);
    if (data.sync && typeof data.sync === 'object') row.sync = normalizeSync(data.sync, endedAt);
    if (!persistRows()) {
      Object.assign(row, previous);
      active = previousActive;
      return { ok: false, error: 'write-failed' };
    }
    if (active && active.runId === runId) active = null;
    checkpointRemove();
    enforceBounds();
    return { ok: true, row: clone(row) };
  }

  // プラグインの読み直しでは、タイマー本体が実行中の行を引き継ぐ。
  // load() の通常復旧はクラッシュ扱いで interrupted にするため、
  // timer が保存した実行状態を確認できたときだけ running に戻す。
  function resume(input) {
    ensureLoaded();
    const data = input && typeof input === 'object' ? input : {};
    const runId = clip(data.runId, 120);
    const row = rows.find((item) => item.runId === runId);
    if (!row || row.state === 'completed') return { ok: false, error: 'not-found' };
    row.state = 'running';
    row.endedAt = '';
    row.reason = '';
    row.elapsedSec = number(data.elapsedSec, row.elapsedSec, 0, MAX_SEC);
    row.sync = normalizeSync(row.sync, row.startedAt);
    active = row;
    active.lastAt = iso(data.at, nowIso());
    if (!persistRows() || !checkpointWrite()) return { ok: false, error: 'write-failed' };
    return { ok: true, row: clone(row) };
  }

  function get(runId) {
    ensureLoaded();
    const id = clip(runId, 120);
    const row = rows.find((item) => item.runId === id);
    return row ? clone(row) : null;
  }

  function updateSyncByRunId(runId, patch) {
    ensureLoaded();
    const row = rows.find((item) => item.runId === clip(runId, 120));
    if (!row) return { ok: false, error: 'not-found' };
    const next = Object.assign({}, row.sync, patch || {});
    next.updatedAt = iso(next.updatedAt, nowIso());
    row.sync = normalizeSync(next, nowIso());
    persistRows();
    return { ok: true, row: clone(row) };
  }

  function updateSyncBySession(sessionId, patch) {
    ensureLoaded();
    const id = clip(sessionId, MAX_SESSION);
    if (!id) return { ok: true, changed: 0 };
    let changed = 0;
    for (const row of rows) {
      if (row.sessionId !== id) continue;
      const next = Object.assign({}, row.sync, patch || {}, { updatedAt: (patch && patch.updatedAt) || nowIso() });
      row.sync = normalizeSync(next, nowIso());
      changed += 1;
    }
    if (changed) persistRows();
    return { ok: true, changed: changed };
  }

  function updateSyncBySessions(updates) {
    ensureLoaded();
    if (!Array.isArray(updates)) return { ok: false, error: 'bad-value' };
    const byId = new Map();
    for (const item of updates.slice(0, MAX_ROWS)) {
      if (!item || typeof item.sessionId !== 'string' || !item.sessionId) continue;
      byId.set(item.sessionId, item.patch || {});
    }
    let changed = 0;
    for (const row of rows) {
      const patch = byId.get(row.sessionId);
      if (!patch) continue;
      const next = Object.assign({}, row.sync, patch, { updatedAt: patch.updatedAt || nowIso() });
      const normalized = normalizeSync(next, nowIso());
      if (JSON.stringify(normalized) === JSON.stringify(row.sync)) continue;
      row.sync = normalized;
      changed += 1;
    }
    if (changed && !persistRows()) return { ok: false, error: 'write-failed', changed: 0 };
    return { ok: true, changed };
  }

  function sessionIds() {
    ensureLoaded();
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      if (!row.sessionId || seen.has(row.sessionId)) continue;
      seen.add(row.sessionId);
      out.push(row.sessionId);
      if (out.length >= MAX_ROWS) break;
    }
    return out;
  }

  function matchRows(params) {
    const data = params && typeof params === 'object' ? params : {};
    const timeZone = validTimeZone(data.timeZone);
    if (!timeZone) return { ok: false, error: 'bad-timezone' };
    const from = validDateFilter(data.from);
    const to = validDateFilter(data.to);
    if (from == null || to == null) return { ok: false, error: 'bad-date' };
    if (from && to && from > to) return { ok: false, error: 'bad-date-range' };
    const query = data.query == null ? '' : String(data.query).trim().toLocaleLowerCase();
    const statuses = Array.isArray(data.status) ? data.status.map(String) : (data.status ? [String(data.status)] : []);
    if (statuses.length === 1 && statuses[0] === 'all') statuses.length = 0;
    if (statuses.some((state) => !VALID_STATES.has(state) && !VALID_SYNC_STATES.has(state))) return { ok: false, error: 'bad-status' };
    const out = rows.filter((row) => {
      const date = localDate(new Date(row.startedAt), timeZone);
      if (from && date < from) return false;
      if (to && date > to) return false;
      if (statuses.length && statuses.indexOf(row.state) === -1 && statuses.indexOf(row.sync.state) === -1) return false;
      if (query) {
        const haystack = (row.title + '\n' + row.category + '\n' + row.reason).toLocaleLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }
      return true;
    });
    out.sort((a, b) => {
      const diff = Date.parse(b.startedAt) - Date.parse(a.startedAt);
      return diff || b.runId.localeCompare(a.runId);
    });
    return { ok: true, rows: out, timeZone: timeZone };
  }

  function list(params) {
    ensureLoaded();
    const found = matchRows(params);
    if (!found.ok) return found;
    const data = params && typeof params === 'object' ? params : {};
    const offset = number(data.offset, 0, 0, MAX_ROWS);
    const requestedLimit = Number(data.limit);
    const limit = Number.isInteger(requestedLimit) ? Math.min(MAX_LIMIT, Math.max(1, requestedLimit)) : DEFAULT_LIMIT;
    const page = found.rows.slice(offset, offset + limit).map(clone);
    return {
      ok: true,
      rows: page,
      total: found.rows.length,
      offset,
      limit,
      storage: { rows: rows.length, maxRows: settings.maxRows, retentionDays: settings.retentionDays, archives: archives.length }
    };
  }

  function summary(params) {
    ensureLoaded();
    const found = matchRows(params);
    if (!found.ok) return found;
    const totals = new Map();
    let totalSeconds = 0;
    for (const row of found.rows) {
      const seconds = number(row.elapsedSec, 0, 0, MAX_SEC);
      totalSeconds += seconds;
      const start = Date.parse(row.startedAt);
      const end = Date.parse(row.endedAt || '') || (Number.isFinite(start) ? start + seconds * 1000 : NaN);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        const date = localDate(new Date(Number.isFinite(start) ? start : clockMs()), found.timeZone);
        totals.set(date, (totals.get(date) || 0) + seconds);
        continue;
      }
      let day = localDate(new Date(start), found.timeZone);
      const lastDay = localDate(new Date(Math.max(start, end - 1)), found.timeZone);
      const rowDays = new Map();
      let guard = 0;
      while (day && guard < 3700) {
        const next = nextLocalDate(day);
        const left = Math.max(start, localDateToUtc(day, found.timeZone));
        const right = Math.min(end, localDateToUtc(next, found.timeZone));
        const secondsForDay = Math.max(0, Math.floor((right - left) / 1000));
        if (secondsForDay) rowDays.set(day, (rowDays.get(day) || 0) + secondsForDay);
        if (day === lastDay || right >= end) break;
        day = next;
        guard += 1;
      }
      // A timestamp can carry milliseconds while elapsedSec is whole seconds.
      // Assign the rounding remainder to this row's final local day so daily
      // totals always add up to the advertised total.
      const assigned = Array.from(rowDays.values()).reduce((sum, value) => sum + value, 0);
      const remainderKey = lastDay || localDate(new Date(start), found.timeZone);
      if (remainderKey && assigned !== seconds) rowDays.set(remainderKey, Math.max(0, (rowDays.get(remainderKey) || 0) + (seconds - assigned)));
      for (const [date, value] of rowDays.entries()) totals.set(date, (totals.get(date) || 0) + value);
    }
    const days = Array.from(totals.entries()).filter((item) => item[0]).sort((a, b) => a[0].localeCompare(b[0])).map((item) => ({ date: item[0], seconds: item[1] }));
    return { ok: true, days, totalSeconds };
  }

  function csv(params) {
    ensureLoaded();
    const found = matchRows(params);
    if (!found.ok) return found;
    return { ok: true, csv: rowsToCsv(found.rows), filename: 'timer-history.csv' };
  }

  function getSettings() {
    ensureLoaded();
    return { ok: true, maxRows: settings.maxRows, retentionDays: settings.retentionDays };
  }

  function setSettings(input) {
    ensureLoaded();
    const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    let maxRows = settings.maxRows;
    let retentionDays = settings.retentionDays;
    if (Object.prototype.hasOwnProperty.call(data, 'maxRows')) {
      if (!Number.isInteger(data.maxRows) || data.maxRows < 1 || data.maxRows > MAX_ROWS) return { ok: false, error: 'bad-settings' };
      maxRows = data.maxRows;
    }
    if (Object.prototype.hasOwnProperty.call(data, 'retentionDays')) {
      if (!Number.isInteger(data.retentionDays) || data.retentionDays < 1 || data.retentionDays > MAX_RETENTION_DAYS) return { ok: false, error: 'bad-settings' };
      retentionDays = data.retentionDays;
    }
    const previous = settings;
    settings = { maxRows, retentionDays };
    if (!persistSettings()) { settings = previous; return { ok: false, error: 'write-failed' }; }
    enforceBounds();
    return getSettings();
  }

  function remove(runId) {
    ensureLoaded();
    const id = clip(runId, 120);
    const index = rows.findIndex((row) => row.runId === id);
    if (index < 0) return { ok: false, error: 'not-found' };
    if (rows[index].state === 'running') return { ok: false, error: 'running' };
    const removed = rows.splice(index, 1)[0];
    if (!persistRows()) { rows.splice(index, 0, removed); return { ok: false, error: 'write-failed' }; }
    return { ok: true, runId: id };
  }

  function listArchives(params) {
    ensureLoaded();
    const data = params && typeof params === 'object' ? params : {};
    const offset = number(data.offset, 0, 0, MAX_ROWS);
    const requestedLimit = Number(data.limit);
    const limit = Number.isInteger(requestedLimit) ? Math.min(MAX_LIMIT, Math.max(1, requestedLimit)) : DEFAULT_LIMIT;
    return { ok: true, archives: archives.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(offset, offset + limit).map(clone), total: archives.length, offset, limit };
  }

  function archiveCsv(archiveId) {
    ensureLoaded();
    const id = safeArchiveId(archiveId);
    if (!id) return { ok: false, error: 'bad-archive' };
    if (!archives.some((item) => item.archiveId === id)) return { ok: false, error: 'not-found' };
    const data = fileRead(archivePath(id), MAX_ARCHIVE_BYTES);
    const source = data && Array.isArray(data.rows) ? data.rows : [];
    if (!source.length || source.length > MAX_ARCHIVE_ROWS) return { ok: false, error: 'unavailable' };
    const clean = source.map((row) => normalizeRow(row, nowIso())).filter(Boolean);
    return { ok: true, csv: rowsToCsv(clean), filename: 'timer-history-archive-' + id + '.csv' };
  }

  return {
    load,
    start,
    updateElapsed,
    checkpoint,
    finish,
    resume,
    get,
    updateSyncByRunId,
    updateSyncBySession,
    updateSyncBySessions,
    sessionIds,
    list,
    summary,
    csv,
    getSettings,
    setSettings,
    remove,
    listArchives,
    archiveCsv,
    // Exported for focused tests without exposing mutable internals.
    _rowsToCsv: rowsToCsv,
    _constants: Object.freeze({ MAX_ROWS, DEFAULT_RETENTION_DAYS, MAX_SEC })
  };
}

module.exports = {
  createHistory,
  rowsToCsv,
  validTimeZone,
  localDate
};
