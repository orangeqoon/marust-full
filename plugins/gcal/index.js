'use strict';

/**
 * Google カレンダーへ session.* を記録する。
 * legacy は何もしない。shadow は dataDir の jsonl だけ。live だけが fetch する。
 * fetch の宛先は Calendar API v3（insert / get / patch）と OAuth トークン更新だけ。
 * 秘密が unavailable の間は queue.json に積むだけで、エラーにはしない。
 */

const fs = require('fs');
const path = require('path');
const { oauthState, DEFAULT_REDIRECT } = require('./lib/oauth-state');
const { createRecordStore, cleanSessionId } = require('./lib/records');
const { publicSettings, validatePatch, writeConfig } = require('./lib/settings');

const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const DEFAULT_TITLE = '丸スト';
const DEFAULT_DESCRIPTION = 'Recorded by NeonTimer Compact';

const DEFAULTS = {
  mergeGapMinutes: 10,
  minEventSeconds: 60,
  provisionalCountupSeconds: 3600,
  calendarId: 'primary',
  recordSources: ['timer'],
  defaultTitle: DEFAULT_TITLE,
  description: DEFAULT_DESCRIPTION
};

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function asCode(err) {
  const code = err && err.code;
  if (typeof code === 'string' && /^[a-z0-9-]{1,40}$/.test(code)) return code;
  return 'network';
}

function clipChars(value, max) {
  return Array.from(value == null ? '' : String(value)).slice(0, max).join('');
}

function isoOr(value, fallback) {
  if (typeof value !== 'string' && typeof value !== 'number') return fallback;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return fallback;
  return new Date(ms).toISOString();
}

function expiryMs(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n > 0 && n < 1e12) return n * 1000;
  return n;
}

function cleanCalendarId(value) {
  if (typeof value !== 'string') return DEFAULTS.calendarId;
  const id = value.trim();
  if (!id || id.length > 200) return DEFAULTS.calendarId;
  if (/[\\/?#]|\.\./.test(id)) return DEFAULTS.calendarId;
  return id;
}

function cleanSources(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') continue;
    const text = value[i].trim();
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(text)) continue;
    if (out.indexOf(text) === -1) out.push(text);
  }
  return out;
}

function cleanNumber(value, fallback, min, max, integer) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = integer ? Math.trunc(n) : n;
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const sources = cleanSources(src.recordSources);
  const title = typeof src.defaultTitle === 'string' ? src.defaultTitle.trim() : '';
  const description = typeof src.description === 'string' ? src.description : null;
  return {
    mergeGapMinutes: cleanNumber(src.mergeGapMinutes, DEFAULTS.mergeGapMinutes, 0, 1440, false),
    minEventSeconds: cleanNumber(src.minEventSeconds, DEFAULTS.minEventSeconds, 0, 86400, true),
    provisionalCountupSeconds: cleanNumber(src.provisionalCountupSeconds, DEFAULTS.provisionalCountupSeconds, 1, 86400, true),
    calendarId: cleanCalendarId(src.calendarId),
    recordSources: sources == null ? DEFAULTS.recordSources.slice() : sources,
    defaultTitle: title || DEFAULTS.defaultTitle,
    description: description == null ? DEFAULTS.description : description.slice(0, 8192)
  };
}

function resolveTitle(title, config, fallbackTitle) {
  const text = title == null ? '' : String(title).trim();
  if (text) return text;
  if (fallbackTitle && typeof fallbackTitle === 'string' && fallbackTitle.trim()) return fallbackTitle.trim();
  return config.defaultTitle || DEFAULT_TITLE;
}

function provisionalSeconds(payload, config) {
  const n = payload ? Number(payload.plannedSec) : NaN;
  if (Number.isFinite(n) && n > 0) return n;
  return config.provisionalCountupSeconds;
}

function canMerge(last, title, startIso, gapMinutes, calendarId) {
  if (!(Number.isFinite(gapMinutes) && gapMinutes > 0)) return false;
  if (!last || !last.eventId || last.title !== title) return false;
  if (!calendarId || last.calendarId !== calendarId) return false;
  const endMs = Date.parse(last.end);
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(endMs) || !Number.isFinite(startMs)) return false;
  return (startMs - endMs) <= gapMinutes * 60 * 1000;
}

function effectiveEnd(startIso, requestedIso, minSeconds) {
  const start = Date.parse(startIso);
  const requested = Date.parse(requestedIso);
  if (!Number.isFinite(requested) && !Number.isFinite(start)) return '';
  if (!Number.isFinite(requested)) return new Date(start + Math.max(0, minSeconds) * 1000).toISOString();
  if (!Number.isFinite(start)) return new Date(requested).toISOString();
  const minEnd = start + Math.max(0, minSeconds) * 1000;
  return new Date(Math.max(minEnd, requested)).toISOString();
}

function backoffMs(attempts) {
  const step = Math.min(Math.max(attempts, 1) - 1, 8);
  const ms = RETRY_BASE_MS * (2 ** step);
  return ms > RETRY_MAX_MS ? RETRY_MAX_MS : ms;
}

function isMarked(event) {
  const priv = event && event.extendedProperties && event.extendedProperties.private;
  return !!(priv && String(priv.marust) === '1');
}

const EVENT_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuv';

function base32hexEncode(buffer) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    acc = (acc << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += EVENT_ID_ALPHABET[(acc >> bits) & 31];
    }
  }
  if (bits > 0) out += EVENT_ID_ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

function calendarEventId(sessionId) {
  const text = typeof sessionId === 'string' ? sessionId : '';
  let id = 'mru' + base32hexEncode(Buffer.from(text, 'utf8'));
  if (id.length < 5) id = (id + '00000').slice(0, 5);
  if (id.length > 1024) id = id.slice(0, 1024);
  return id;
}

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    if (text.length > 1024 * 1024) return null;
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value));
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* keep the existing file */ }
    throw err;
  }
}

function assertAllowed(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    throw fail('bad-url');
  }
  if (parsed.username || parsed.password || parsed.protocol !== 'https:') throw fail('bad-url');
  const calendar = parsed.origin === 'https://www.googleapis.com' && parsed.pathname.indexOf('/calendar/v3/') === 0;
  const token = parsed.origin === 'https://oauth2.googleapis.com' && parsed.pathname === '/token';
  if (!calendar && !token) throw fail('bad-url');
}

function createGcal(deps) {
  const options = deps || {};
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : function defaultFetch(url, init) { return global.fetch(url, init); };
  const nowFn = typeof options.now === 'function' ? options.now : function defaultNow() { return new Date(); };
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;

  let ctx = null;
  let config = normalizeConfig(null);
  let active = null;
  let last = null;
  let queue = [];
  let lastOp = null;
  let lastOpAt = null;
  let lastError = null;
  let creds = null;
  let timer = null;
  let timerAt = 0;
  let draining = null;
  let chain = Promise.resolve();
  let seq = 0;
  let sentCount = 0;
  let records = null;

  function nowDate() {
    try {
      const value = nowFn();
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isFinite(date.getTime())) return date;
    } catch (err) { /* 時計が壊れていても記録自体は止めない */ }
    return new Date();
  }

  function nowMs() {
    return nowDate().getTime();
  }

  function nowIso() {
    return nowDate().toISOString();
  }

  function log(level, message) {
    if (!ctx || typeof ctx.logger !== 'function') return;
    try { ctx.logger(level, message); } catch (err) { /* ログ失敗で記録を止めない */ }
  }

  function currentMode(passed) {
    const box = passed || ctx;
    if (!box || typeof box.mode !== 'function') return 'legacy';
    try {
      const value = box.mode();
      if (value === 'legacy' || value === 'shadow' || value === 'live') return value;
    } catch (err) { /* 不明なモードは legacy */ }
    return 'legacy';
  }

  function reloadConfig() {
    if (!ctx || !ctx.dataDir) {
      config = normalizeConfig(null);
      return;
    }
    config = normalizeConfig(readJson(path.join(ctx.dataDir, 'config.json')));
  }

  function statePath() {
    return path.join(ctx.dataDir, 'state.json');
  }

  function queuePath() {
    return path.join(ctx.dataDir, 'queue.json');
  }

  function recordsStore() {
    if (!records) records = createRecordStore({ dir: ctx && ctx.dataDir ? ctx.dataDir : '' });
    return records;
  }

  function publishRecord(row) {
    try {
      // Port access itself can throw; notifications must not abort recording.
      if (!ctx || !row || !ctx.bus || typeof ctx.bus.publish !== 'function') return;
      const source = typeof ctx.id === 'string' && ctx.id ? ctx.id : 'gcal';
      ctx.bus.publish('plugin.dataChanged', {
        topic: 'calendar.record',
        sessionId: row.sessionId,
        state: row.state,
        eventId: row.eventId || '',
        error: row.error || null,
        updatedAt: row.updatedAt
      }, { source: source, occurredAt: row.updatedAt });
    } catch (_) { /* notification failure must not undo durable state */ }
  }

  function updateRecord(sessionId, state, eventId, error, publish) {
    const id = cleanSessionId(sessionId);
    if (!id || !records) return null;
    const out = records.upsert({
      sessionId: id,
      state: state,
      eventId: eventId,
      error: error,
      updatedAt: nowIso()
    });
    if (!out.ok) {
      lastError = 'disk';
      log('warn', 'record-write-failed');
      return null;
    }
    if (out.ok && out.changed && publish !== false) publishRecord(out.row);
    return out.ok ? out.row : null;
  }

  function queueRecordState(item, state, error, publish) {
    if (!item || !item.sessionId) return null;
    return updateRecord(item.sessionId, state, item.eventId || '', error, publish);
  }

  function persist() {
    if (!ctx || !ctx.dataDir) return;
    try {
      writeJson(statePath(), {
        version: 1,
        active: active ? {
          eventId: active.eventId || '',
          sessionId: active.sessionId || '',
          baseSessionId: active.baseSessionId || '',
          splitSeq: Number.isFinite(Number(active.splitSeq)) ? Number(active.splitSeq) : 0,
          title: active.title || '',
          start: active.start || '',
          end: active.end || '',
          calendarId: cleanCalendarId(active.calendarId || config.calendarId),
          pending: active.pending === true,
          finalized: active.finalized === true,
          finalEndAt: active.finalEndAt || ''
        } : null,
        last: last ? {
          eventId: last.eventId || '',
          sessionId: last.sessionId || '',
          title: last.title || '',
          start: last.start || '',
          end: last.end || '',
          calendarId: cleanCalendarId(last.calendarId || config.calendarId)
        } : null,
        lastOp: lastOp,
        lastOpAt: lastOpAt,
        lastError: lastError
      });
    } catch (err) {
      lastError = 'disk';
    }
  }

  function saveQueue() {
    if (!ctx || !ctx.dataDir) return;
    try {
      writeJson(queuePath(), { version: 1, items: queue });
    } catch (err) {
      lastError = 'disk';
    }
  }

  function readState() {
    const data = readJson(statePath());
    active = null;
    last = null;
    lastOp = null;
    lastOpAt = null;
    lastError = null;
    if (!data || typeof data !== 'object') return;
    if (data.active && typeof data.active === 'object') {
      active = data.active;
      active.calendarId = cleanCalendarId(active.calendarId || config.calendarId);
    }
    if (data.last && typeof data.last === 'object' && data.last.eventId) last = data.last;
    if (last) last.calendarId = cleanCalendarId(last.calendarId || config.calendarId);
    if (data.lastOp === 'create' || data.lastOp === 'extend' || data.lastOp === 'finalize') lastOp = data.lastOp;
    if (typeof data.lastOpAt === 'string') lastOpAt = data.lastOpAt;
    if (typeof data.lastError === 'string' && /^[a-z0-9-]{1,40}$/.test(data.lastError)) lastError = data.lastError;
  }

  function readQueue() {
    const data = readJson(queuePath());
    const items = data && Array.isArray(data.items) ? data.items : [];
    queue = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || (item.op !== 'create' && item.op !== 'extend' && item.op !== 'finalize' && item.op !== 'retitle')) continue;
      queue.push({
        id: typeof item.id === 'string' ? item.id : ('q' + (++seq)),
        op: item.op,
        eventId: typeof item.eventId === 'string' ? item.eventId : '',
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
        title: typeof item.title === 'string' ? item.title : '',
        start: typeof item.start === 'string' ? item.start : '',
        end: typeof item.end === 'string' ? item.end : '',
        activityStart: typeof item.activityStart === 'string' ? item.activityStart : '',
        activityEnd: typeof item.activityEnd === 'string' ? item.activityEnd : '',
        description: typeof item.description === 'string' ? item.description : '',
        calendarId: cleanCalendarId(item.calendarId),
        attempts: Number.isFinite(Number(item.attempts)) ? Number(item.attempts) : 0,
        nextAt: Number.isFinite(Number(item.nextAt)) ? Number(item.nextAt) : 0
      });
    }
  }

  function needsRefresh(box) {
    if (!box || box.expiry_date == null) return false;
    const expiry = Number(box.expiry_date);
    if (!Number.isFinite(expiry)) return false;
    return expiry <= nowMs() + REFRESH_SKEW_MS;
  }

  async function loadCreds() {
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') throw fail('unavailable');
    let got;
    try {
      got = await ctx.secrets.get('google.oauth');
    } catch (err) {
      throw fail('unavailable');
    }
    if (!got || got.ok !== true || typeof got.value !== 'string') {
      if (got && got.error === 'unavailable') throw fail('unavailable');
      throw fail(got && got.ok === false ? asCode({ code: got.error }) : 'bad-secret');
    }
    let parsed;
    try {
      parsed = JSON.parse(got.value);
    } catch (err) {
      throw fail('bad-secret');
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.access_token !== 'string' || parsed.access_token === '') {
      throw fail('bad-secret');
    }
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '',
      expiry_date: expiryMs(parsed.expiry_date),
      client_id: typeof parsed.client_id === 'string' ? parsed.client_id : '',
      client_secret: typeof parsed.client_secret === 'string' ? parsed.client_secret : ''
    };
  }

  async function refresh(box) {
    if (!box.refresh_token || !box.client_id || !box.client_secret) throw fail('refresh-unavailable');
    const body = new URLSearchParams();
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', box.refresh_token);
    body.set('client_id', box.client_id);
    body.set('client_secret', box.client_secret);
    const res = await rawFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: body.toString()
    });
    if (!res || res.ok !== true) throw fail('refresh-failed');
    let json;
    try {
      json = await res.json();
    } catch (err) {
      throw fail('refresh-failed');
    }
    if (!json || typeof json.access_token !== 'string' || json.access_token === '') throw fail('refresh-failed');
    return json;
  }

  async function accessToken(force) {
    const loaded = await loadCreds();
    if (!creds || creds.refresh_token !== loaded.refresh_token) creds = {
      access_token: loaded.access_token,
      refresh_token: loaded.refresh_token,
      expiry_date: loaded.expiry_date,
      client_id: loaded.client_id,
      client_secret: loaded.client_secret
    };
    if (!needsRefresh(loaded) && loaded.access_token) {
      creds.access_token = loaded.access_token;
      creds.expiry_date = loaded.expiry_date;
    }
    if (force || needsRefresh(creds)) {
      const json = await refresh(creds);
      creds.access_token = json.access_token;
      const seconds = Number(json.expires_in);
      creds.expiry_date = nowMs() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000;
    }
    if (typeof creds.access_token !== 'string' || creds.access_token === '') throw fail('bad-secret');
    return creds.access_token;
  }

  async function rawFetch(url, init) {
    assertAllowed(url);
    try {
      const res = await fetchImpl(url, init);
      if (!res || typeof res.status !== 'number') throw fail('network');
      return res;
    } catch (err) {
      if (err && typeof err.code === 'string' && /^[a-z0-9-]{1,40}$/.test(err.code)) throw err;
      throw fail('network');
    }
  }

  async function calendar(url, method, body) {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    const init = { method: method, headers: headers, redirect: 'manual' };
    if (body) init.body = JSON.stringify(body);
    let token = await accessToken(false);
    headers.Authorization = 'Bearer ' + token;
    let res = await rawFetch(url, init);
    if (res.status === 401) {
      token = await accessToken(true);
      headers.Authorization = 'Bearer ' + token;
      res = await rawFetch(url, init);
    }
    if (res.status >= 300 && res.status < 400) throw fail('redirect');
    if (res.ok !== true) throw fail('http-' + res.status);
    let data = {};
    if (typeof res.json === 'function') {
      try {
        const parsed = await res.json();
        if (parsed && typeof parsed === 'object') data = parsed;
      } catch (err) {
        if (method === 'POST') throw fail('bad-response');
      }
    }
    if (method === 'POST' && (typeof data.id !== 'string' || data.id === '')) throw fail('bad-response');
    return data;
  }

  function eventsUrl(calendarId) {
    return 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(calendarId) + '/events';
  }

  function eventUrl(calendarId, eventId) {
    return eventsUrl(calendarId) + '/' + encodeURIComponent(eventId);
  }

  function insertBody(item) {
    return {
      summary: clipChars(item.title, 1024),
      description: item.description == null ? '' : String(item.description).slice(0, 8192),
      start: { dateTime: item.start },
      end: { dateTime: item.end },
      extendedProperties: {
        private: {
          marust: '1',
          sessionId: String(item.sessionId || '')
        }
      }
    };
  }

  function findEventId(sessionId) {
    if (active && active.sessionId === sessionId && active.eventId) return active.eventId;
    if (last && last.sessionId === sessionId && last.eventId) return last.eventId;
    return '';
  }

  function remember(sent) {
    if (sent.eventId) {
      for (let i = 0; i < queue.length; i += 1) {
        const item = queue[i];
        if (item.sessionId === sent.sessionId && !item.eventId && item.op !== 'create') item.eventId = sent.eventId;
      }
    }
    if (sent.op === 'create' || sent.op === 'extend' || sent.op === 'retitle') {
      if (active && active.sessionId === sent.sessionId) {
        active.eventId = sent.eventId || active.eventId || '';
        active.pending = false;
        active.calendarId = cleanCalendarId(sent.calendarId || active.calendarId || config.calendarId);
        if (sent.title) active.title = sent.title;
        if (sent.op === 'create') {
          active.start = sent.start;
          active.end = sent.end;
        } else if (sent.end) {
          active.end = sent.end;
        }
      }
    } else if (sent.op === 'finalize') {
      last = {
        eventId: sent.eventId,
        sessionId: sent.sessionId,
        title: sent.title,
        start: sent.start,
        end: sent.end,
        calendarId: cleanCalendarId(sent.calendarId || config.calendarId)
      };
      if (active && active.sessionId === sent.sessionId) active = null;
    }
    if (sent.op === 'create' || sent.op === 'extend' || sent.op === 'retitle' || sent.op === 'finalize') {
      lastOp = sent.op;
      lastOpAt = nowIso();
    }
  }

  function writeShadow(plan) {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) throw new Error('shadow');
    const ok = ctx.log.appendJsonl('shadow', {
      op: plan.op,
      title: clipChars(plan.title, 20),
      start: plan.start,
      end: plan.end
    }, { now: nowDate() });
    if (!ok) throw new Error('shadow');
  }

  function applyShadow(plan) {
    const eventId = plan.op === 'create' ? ('shadow:' + (plan.sessionId || 'session')) : (plan.eventId || '');
    const end = plan.op === 'finalize' ? effectiveEnd(plan.start, plan.end, config.minEventSeconds) : plan.end;
    writeShadow({ op: plan.op, title: plan.title, start: plan.start, end: end });
    remember({
      op: plan.op,
      eventId: eventId,
      sessionId: plan.sessionId,
      title: plan.title,
      start: plan.start,
      end: end,
      calendarId: plan.calendarId || config.calendarId
    });
    updateRecord(plan.sessionId, 'shadow', eventId, null, true);
    persist();
    log('info', plan.op);
  }

  function enqueue(plan) {
    if (plan.op === 'retitle') {
      for (let i = 0; i < queue.length; i += 1) {
        const existing = queue[i];
        if (existing.sessionId !== plan.sessionId) continue;
        if (existing.op === 'create' && !existing.eventId) {
          existing.title = plan.title || existing.title;
          saveQueue();
          queueRecordState(existing, 'pending', null, true);
          return;
        }
        if (existing.op === 'retitle') {
          existing.title = plan.title || existing.title;
          if (plan.eventId) existing.eventId = plan.eventId;
          saveQueue();
          queueRecordState(existing, 'pending', null, true);
          return;
        }
      }
    }
    if (plan.op === 'finalize') {
      for (let i = 0; i < queue.length; i += 1) {
        const existing = queue[i];
        if (existing.op === 'finalize' && existing.sessionId === plan.sessionId) {
          existing.end = plan.end;
          existing.title = plan.title;
          existing.start = plan.start;
          if (plan.eventId) existing.eventId = plan.eventId;
          saveQueue();
          queueRecordState(existing, 'pending', null, true);
          return;
        }
      }
    }
    queue.push({
      id: 'q' + (++seq),
      op: plan.op,
      eventId: plan.eventId || '',
      sessionId: plan.sessionId || '',
      title: plan.title || '',
      start: plan.start || '',
      end: plan.end || '',
      activityStart: plan.activityStart || '',
      activityEnd: plan.activityEnd || '',
      description: plan.description == null ? config.description : plan.description,
      calendarId: plan.calendarId || config.calendarId,
      attempts: 0,
      nextAt: 0
    });
    saveQueue();
    queueRecordState(queue[queue.length - 1], 'pending', null, true);
  }

  function convertExtendToCreate(item) {
    const skipped = item.eventId;
    item.op = 'create';
    item.eventId = '';
    if (item.activityStart) item.start = item.activityStart;
    if (item.activityEnd) item.end = item.activityEnd;
    if (last && skipped && last.eventId === skipped) last = null;
    if (active && active.sessionId === item.sessionId) {
      active.eventId = '';
      active.start = item.start;
      active.end = item.end;
      active.pending = true;
    }
    for (let i = 0; i < queue.length; i += 1) {
      const other = queue[i];
      if (other !== item && other.op === 'finalize' && other.sessionId === item.sessionId) other.eventId = '';
    }
  }

  function disarm() {
    if (timer == null) return;
    try { clearTimer(timer); } catch (err) { /* タイマー解除の失敗は無視 */ }
    timer = null;
    timerAt = 0;
  }

  function arm(ms) {
    disarm();
    const delay = Math.max(0, Math.floor(ms));
    try {
      const at = nowMs() + delay;
      timer = setTimer(() => {
        timer = null;
        timerAt = 0;
        kickDrain().catch(() => {});
      }, delay);
      timerAt = at;
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch (err) {
      timer = null;
      timerAt = 0;
    }
  }

  function armNextQueue() {
    if (!queue.length) { disarm(); return; }
    // Queue order is FIFO. Scheduling from the minimum future item can strand
    // a due item behind a just-retried head item. A due head gets one turn.
    const now = nowMs();
    const due = Number(queue[0].nextAt);
    const nextAt = Number.isFinite(due) ? Math.max(now + 1, due) : now + 1;
    if (!(timer != null && timerAt > now && timerAt <= nextAt)) arm(nextAt - now);
  }

  async function send(item) {
    if (item.op === 'create') {
      const eventId = calendarEventId(item.sessionId);
      const body = insertBody(item);
      body.id = eventId;
      try {
        const data = await calendar(eventsUrl(item.calendarId), 'POST', body);
        return {
          op: 'create',
          eventId: data.id,
          sessionId: item.sessionId,
          title: item.title,
          start: item.start,
          end: item.end,
          calendarId: item.calendarId
        };
      } catch (err) {
        if (err && err.code === 'http-409') {
          return {
            op: 'create',
            eventId: eventId,
            sessionId: item.sessionId,
            title: item.title,
            start: item.start,
            end: item.end,
            calendarId: item.calendarId
          };
        }
        throw err;
      }
    }
    if (item.op === 'extend') {
      let data;
      try {
        data = await calendar(eventUrl(item.calendarId, item.eventId), 'GET');
      } catch (err) {
        if (err && err.code === 'http-404') throw fail('unmarked');
        throw err;
      }
      if (!isMarked(data)) throw fail('unmarked');
      await calendar(eventUrl(item.calendarId, item.eventId), 'PATCH', {
        end: { dateTime: item.end },
        extendedProperties: {
          private: {
            marust: '1',
            sessionId: String(item.sessionId || '')
          }
        }
      });
      return {
        op: 'extend',
        eventId: item.eventId,
        sessionId: item.sessionId,
        title: item.title,
        start: item.start,
        end: item.end,
        calendarId: item.calendarId
      };
    }
    if (item.op === 'retitle') {
      let data;
      try {
        data = await calendar(eventUrl(item.calendarId, item.eventId), 'GET');
      } catch (err) {
        if (err && err.code === 'http-404') throw fail('unmarked');
        throw err;
      }
      if (!isMarked(data)) throw fail('unmarked');
      await calendar(eventUrl(item.calendarId, item.eventId), 'PATCH', {
        summary: clipChars(item.title, 1024),
        extendedProperties: {
          private: {
            marust: '1',
            sessionId: String(item.sessionId || '')
          }
        }
      });
      return {
        op: 'retitle',
        eventId: item.eventId,
        sessionId: item.sessionId,
        title: item.title,
        start: item.start,
        end: item.end,
        calendarId: item.calendarId
      };
    }
    if (item.op === 'finalize') {
      let data;
      try {
        data = await calendar(eventUrl(item.calendarId, item.eventId), 'GET');
      } catch (err) {
        if (err && err.code === 'http-404') throw fail('http-404');
        throw err;
      }
      if (!isMarked(data)) throw fail('unmarked');
      const start = data.start && data.start.dateTime ? isoOr(data.start.dateTime, '') : '';
      if (!start) throw fail('not-timed');
      const end = effectiveEnd(start, item.end, config.minEventSeconds);
      await calendar(eventUrl(item.calendarId, item.eventId), 'PATCH', {
        end: { dateTime: end }
      });
      return {
        op: 'finalize',
        eventId: item.eventId,
        sessionId: item.sessionId,
        title: item.title,
        start: start,
        end: end,
        calendarId: item.calendarId
      };
    }
    throw fail('bad-op');
  }

  function isNeedsLogin(code) {
    return code === 'unavailable' || code === 'bad-secret' || code === 'refresh-unavailable' ||
      code === 'refresh-failed' || code === 'http-401' || code === 'calendar-scope';
  }

  function dropPermanent(item, code, index) {
    const at = index == null ? queue.indexOf(item) : index;
    if (at >= 0) queue.splice(at, 1);
    lastError = code;
    if (item.op === 'finalize' || item.op === 'extend') {
      if (active && active.sessionId === item.sessionId) active = null;
      if (last && item.eventId && last.eventId === item.eventId) last = null;
    }
    updateRecord(item.sessionId, 'error', item.eventId || '', code, true);
    saveQueue();
    persist();
    log('warn', code);
  }

  async function loop(options) {
    const targetSessionId = options && options.sessionId ? options.sessionId : '';
    while (queue.length) {
      const index = targetSessionId
        ? queue.findIndex((row) => row && row.sessionId === targetSessionId)
        : 0;
      if (index < 0) {
        if (targetSessionId) armNextQueue();
        else disarm();
        return;
      }
      const item = queue[index];
      if (item.nextAt > nowMs()) {
        armNextQueue();
        return;
      }
      if ((item.op === 'finalize' || item.op === 'extend') && !item.eventId) {
        const id = findEventId(item.sessionId);
        if (id) {
          item.eventId = id;
          queueRecordState(item, 'pending', null, true);
          saveQueue();
        }
        else {
          arm(RETRY_BASE_MS);
          return;
        }
      }
      try {
        const sent = await send(item);
        queue.splice(index, 1);
        remember(sent);
        sentCount += 1;
        if (!targetSessionId || queue.length === 0) lastError = null;
        const hasMore = queue.some((row) => row && row.sessionId === sent.sessionId);
        updateRecord(sent.sessionId, hasMore ? 'pending' : 'sent', sent.eventId || '', null, true);
        saveQueue();
        persist();
        log('info', sent.op);
      } catch (err) {
        const code = asCode(err);
        if (code === 'unmarked' && item.op === 'extend') {
          convertExtendToCreate(item);
          queueRecordState(item, 'pending', null, true);
          saveQueue();
          continue;
        }
        if (code === 'unmarked' || code === 'not-timed' || code === 'http-404' || code === 'bad-op') {
          dropPermanent(item, code, index);
          continue;
        }
        item.attempts = (Number(item.attempts) || 0) + 1;
        const delay = backoffMs(item.attempts);
        item.nextAt = nowMs() + delay;
        if (code !== 'unavailable') lastError = code;
        updateRecord(item.sessionId, isNeedsLogin(code) ? 'needs-login' : 'error', item.eventId || '', code, true);
        saveQueue();
        armNextQueue();
        log('warn', 'queued ' + code);
        return;
      }
    }
    disarm();
  }

  function kickDrain(targetSessionId) {
    if (draining) return draining;
    draining = (async () => {
      try {
        if (currentMode() !== 'live') return;
        await loop(targetSessionId ? { sessionId: targetSessionId } : undefined);
      } finally {
        draining = null;
      }
    })();
    return draining;
  }

  async function commit(plan) {
    const mode = currentMode();
    if (mode === 'shadow') {
      applyShadow(plan);
      return;
    }
    if (mode !== 'live') return;
    enqueue(plan);
    persist();
    await kickDrain();
  }

  function activityStart(name, payload, meta) {
    if (name === 'session.resumed') {
      const segs = payload && Array.isArray(payload.segments) ? payload.segments : [];
      for (let i = segs.length - 1; i >= 0; i -= 1) {
        const seg = segs[i];
        if (seg && seg.startedAt && !seg.endedAt) {
          const iso = isoOr(seg.startedAt, '');
          if (iso) return iso;
        }
      }
      if (meta && meta.occurredAt) return isoOr(meta.occurredAt, nowIso());
    }
    if (payload && payload.startedAt) return isoOr(payload.startedAt, nowIso());
    if (meta && meta.occurredAt) return isoOr(meta.occurredAt, nowIso());
    return nowIso();
  }

  function requestedEnd(name, payload, meta) {
    if (name === 'session.ended') {
      if (payload && payload.recovered) {
        return isoOr(payload.endedAt, '') || isoOr(payload.lastAliveAt, '') || isoOr(meta && meta.occurredAt, '') || nowIso();
      }
      return isoOr(payload && payload.endedAt, '') || isoOr(meta && meta.occurredAt, '') || nowIso();
    }
    return isoOr(meta && meta.occurredAt, '') || nowIso();
  }

  const SESSION_EVENTS = new Set([
    'session.started',
    'session.resumed',
    'session.paused',
    'session.ended',
    'session.retitled'
  ]);

  function normalizeTimerEvent(name, payload, meta) {
    if (name !== 'plugin.dataChanged' || !meta || meta.source !== 'timer') return null;
    if (!payload || typeof payload !== 'object' || payload.topic !== 'timer.calendar') return null;
    const eventName = typeof payload.event === 'string' ? payload.event : '';
    if (!SESSION_EVENTS.has(eventName)) return null;
    return { name: eventName, payload: payload };
  }

  function accept(name, payload, meta) {
    const mode = currentMode();
    if (mode !== 'shadow' && mode !== 'live') return false;
    if (!payload || typeof payload !== 'object') return false;
    if (name === 'stream.metadata.changed') {
      return meta && meta.source === 'bulk-title' && active !== null && typeof payload.title === 'string';
    }
    const timerEv = normalizeTimerEvent(name, payload, meta);
    if (timerEv) {
      return config.recordSources.indexOf('timer') !== -1;
    }
    if (!meta || meta.source !== 'session') return false;
    if (!SESSION_EVENTS.has(name)) {
      return false;
    }
    const source = payload.source == null ? '' : String(payload.source);
    return config.recordSources.indexOf(source) !== -1;
  }

  async function closeActive(at) {
    if (!active) return;
    active.finalized = true;
    active.finalEndAt = at;
    await commit({
      op: 'finalize',
      eventId: active.eventId || '',
      sessionId: active.sessionId,
      title: active.title,
      start: active.start,
      end: at,
      description: config.description,
      calendarId: active.calendarId || config.calendarId
    });
  }

  function readFallbackTitle() {
    if (!ctx || typeof ctx.dataDir !== 'string' || !ctx.dataDir) return '';
    try {
      const p = path.resolve(ctx.dataDir, '..', 'bulk-title', 'title-state.json');
      if (fs.existsSync(p)) {
        const raw = String(fs.readFileSync(p, 'utf8')).replace(/^\uFEFF/, '');
        const data = JSON.parse(raw);
        if (data && typeof data.title === 'string' && data.title.trim()) return data.title.trim();
      }
    } catch (_) {}
    return '';
  }

  function matchesActive(sessionId) {
    if (!active) return false;
    if (!sessionId || !active.sessionId) return true;
    return sessionId === active.sessionId || (!!active.baseSessionId && sessionId === active.baseSessionId);
  }

  async function openSession(name, payload, meta) {
    const fallback = readFallbackTitle();
    const title = resolveTitle(payload.title, config, fallback);
    const start = activityStart(name, payload, meta);
    const end = new Date(Date.parse(start) + provisionalSeconds(payload, config) * 1000).toISOString();
    const sessionId = payload.id == null ? '' : String(payload.id);
    if (active && !matchesActive(sessionId)) await closeActive(start);
    if (matchesActive(sessionId)) return;
    if (name === 'session.resumed' && canMerge(last, title, start, config.mergeGapMinutes, config.calendarId)) {
      active = {
        eventId: last.eventId,
        sessionId: sessionId,
        title: title,
        start: last.start,
        end: end,
        calendarId: last.calendarId || config.calendarId,
        pending: false,
        finalized: false,
        finalEndAt: ''
      };
      await commit({
        op: 'extend',
        eventId: last.eventId,
        sessionId: sessionId,
        title: title,
        start: last.start,
        end: end,
        activityStart: start,
        activityEnd: end,
        description: config.description,
        calendarId: active.calendarId
      });
      return;
    }
    active = {
      eventId: '',
      sessionId: sessionId,
      title: title,
      start: start,
      end: end,
      calendarId: config.calendarId,
      pending: true,
      finalized: false,
      finalEndAt: ''
    };
    await commit({
      op: 'create',
      eventId: '',
      sessionId: sessionId,
      title: title,
      start: start,
      end: end,
      description: config.description,
      calendarId: active.calendarId
    });
  }

  async function closeSession(name, payload, meta) {
    if (!active) return;
    const sessionId = payload.id == null ? '' : String(payload.id);
    if (!matchesActive(sessionId)) return;
    await closeActive(requestedEnd(name, payload, meta));
  }

  async function retitleSession(payload, meta) {
    if (!active || !payload || typeof payload.title !== 'string') return;
    const sessionId = payload.id == null ? active.sessionId : String(payload.id);
    if (!matchesActive(sessionId)) return;
    const title = clipChars(payload.title, 1024);
    if (!title || title === active.title) return;
    const splitAt = isoOr(meta && meta.occurredAt, nowIso());
    const prevEndMs = Date.parse(active.end);
    const splitMs = Date.parse(splitAt);
    const remainMs = Number.isFinite(prevEndMs) && Number.isFinite(splitMs) && prevEndMs > splitMs
      ? (prevEndMs - splitMs)
      : (config.provisionalCountupSeconds * 1000);
    const newEnd = new Date(splitMs + remainMs).toISOString();
    const baseSessionId = active.baseSessionId || active.sessionId || '';
    const splitSeq = (Number.isFinite(Number(active.splitSeq)) ? Number(active.splitSeq) : 0) + 1;
    const newSessionId = (baseSessionId || 'split') + '-t' + splitSeq;
    const calendarId = active.calendarId || config.calendarId;
    await closeActive(splitAt);
    active = {
      eventId: '',
      sessionId: newSessionId,
      baseSessionId: baseSessionId,
      splitSeq: splitSeq,
      title: title,
      start: splitAt,
      end: newEnd,
      calendarId: calendarId,
      pending: true,
      finalized: false,
      finalEndAt: ''
    };
    await commit({
      op: 'create',
      eventId: '',
      sessionId: newSessionId,
      title: title,
      start: splitAt,
      end: newEnd,
      description: config.description,
      calendarId: calendarId
    });
  }

  async function handle(name, payload, meta) {
    if (!ctx) return;
    if (name === 'auth.reauthCompleted') {
      if (payload && payload.site === 'google' && payload.state === 'succeeded') {
        creds = null;
        if (currentMode() === 'live' && queue.length) {
          await doFlush();
        }
      }
      return;
    }
    reloadConfig();
    if (!accept(name, payload, meta)) return;
    const timerEv = normalizeTimerEvent(name, payload, meta);
    const eventName = timerEv ? timerEv.name : name;
    if (eventName === 'stream.metadata.changed' || eventName === 'session.retitled') {
      await retitleSession(payload, meta);
      return;
    }
    if (eventName === 'session.started' || eventName === 'session.resumed') {
      await openSession(eventName, payload, meta);
      return;
    }
    await closeSession(eventName, payload, meta);
  }

  function onEvent(name, payload, meta) {
    const job = chain.then(() => handle(name, payload, meta));
    chain = job.then(() => {}, () => {});
    return job.catch((err) => {
      lastError = asCode(err);
    });
  }

  function validateActionObject(params) {
    return params && typeof params === 'object' && !Array.isArray(params) ? params : null;
  }

  function getRecords(params, passed) {
    if (!ctx) return { ok: false, error: 'not-ready' };
    const input = params == null ? {} : validateActionObject(params);
    if (!input) return { ok: false, error: 'bad-value' };
    let sessionIds;
    if (Object.prototype.hasOwnProperty.call(input, 'sessionIds')) {
      if (!Array.isArray(input.sessionIds) || input.sessionIds.length > 5000) return { ok: false, error: 'bad-value' };
      sessionIds = [];
      for (let i = 0; i < input.sessionIds.length; i += 1) {
        if (cleanSessionId(input.sessionIds[i]) !== input.sessionIds[i]) return { ok: false, error: 'bad-value' };
        sessionIds.push(input.sessionIds[i]);
      }
    }
    const rows = recordsStore().get(sessionIds);
    return { ok: true, rows: Array.isArray(rows) ? rows.slice(0, 5000) : [] };
  }

  function getSettings(params, passed) {
    if (!ctx) return { ok: false, error: 'not-ready' };
    const input = params == null ? {} : validateActionObject(params);
    if (!input || Object.keys(input).length) return { ok: false, error: 'bad-value' };
    return Object.assign({ ok: true }, publicSettings(config));
  }

  function setSettings(params, passed) {
    if (!ctx) return { ok: false, error: 'not-ready' };
    const checked = validatePatch(params);
    if (!checked.ok) return checked;
    const saved = writeConfig(ctx.dataDir, checked.patch);
    if (!saved.ok) return saved;
    reloadConfig();
    return Object.assign({ ok: true }, publicSettings(config));
  }

  function retrySession(params, passed) {
    const job = chain.then(() => doRetrySession(params, passed));
    chain = job.then(() => {}, () => {});
    return job;
  }

  async function doRetrySession(params, passed) {
    if (!ctx) return { ok: false, error: 'not-ready' };
    const input = validateActionObject(params);
    if (!input || cleanSessionId(input.sessionId) !== input.sessionId) return { ok: false, error: 'bad-value' };
    if (draining) await draining;
    const sessionId = input.sessionId;
    const row = recordsStore().find(sessionId);
    const selected = queue.filter((item) => item && item.sessionId === sessionId);
    if (!selected.length) {
      if (row && row.state === 'sent') {
        return Object.assign({ ok: true, sent: 0, queueCount: queue.length }, row);
      }
      return { ok: false, error: 'not-found' };
    }
    const mode = currentMode(passed);
    if (mode !== 'live') return { ok: false, error: 'not-live' };
    for (let i = 0; i < selected.length; i += 1) selected[i].nextAt = 0;
    // Keep attempts and every other session's retry deadline unchanged.
    saveQueue();
    const before = sentCount;
    await kickDrain(sessionId);
    const after = recordsStore().find(sessionId);
    if (!after) return { ok: true, sent: sentCount - before, queueCount: queue.length };
    return Object.assign({ ok: true, sent: sentCount - before, queueCount: queue.length }, after);
  }

  function statusBody(mode, sent) {
    const body = {
      ok: true,
      mode: mode,
      lastOp: lastOp,
      lastOpAt: lastOpAt,
      queueCount: queue.length,
      lastError: lastError
    };
    if (sent != null) body.sent = sent;
    return body;
  }

  function getStatus(params, passed) {
    if (!ctx) return { ok: false, error: 'not-ready' };
    return statusBody(currentMode(passed));
  }

  function flushQueue(params, passed) {
    const job = chain.then(() => doFlush(passed));
    chain = job.then(() => {}, () => {});
    return job;
  }

  async function doFlush(passed) {
    if (!ctx) return { ok: false, error: 'not-ready' };
    const mode = currentMode(passed);
    if (mode !== 'live') return statusBody(mode, 0);
    try {
      for (let i = 0; i < queue.length; i += 1) queue[i].nextAt = 0;
      disarm();
      saveQueue();
      const before = sentCount;
      await kickDrain();
      return statusBody(mode, sentCount - before);
    } catch (err) {
      return { ok: false, error: 'flush-failed' };
    }
  }

  /** ログイン状態（V4。本体の calendar.loginStatus と同じ名前・形）。値は返さず、状態と既定の戻り先だけ。 */
  async function loginStatus() {
    const row = { ok: true, state: 'none', defaultRedirect: DEFAULT_REDIRECT };
    if (!ctx || !ctx.secrets || typeof ctx.secrets.get !== 'function') return { ok: false, error: 'unavailable' };
    let got;
    try {
      got = await ctx.secrets.get('google.oauth');
    } catch (err) {
      log('warn', 'login-status-read-failed unavailable');
      return row;
    }
    if (!got || got.ok !== true || typeof got.value !== 'string') {
      // 金庫に無い（not-found）以外の失敗は、原因が分かるようコードだけログに残す（値は出さない）
      if (got && got.error && got.error !== 'not-found') log('warn', 'login-status-read-failed ' + String(got.error).slice(0, 40));
      return row;
    }
    let doc = null;
    try { doc = JSON.parse(got.value); } catch (err) { doc = null; }
    row.state = oauthState(doc, nowMs());
    return row;
  }

  function registerApi(passed) {
    if (!passed || !passed.api || typeof passed.api.register !== 'function') return;
    const res = passed.api.register('calendar.loginStatus', loginStatus, {
      access: 'read',
      windowOnly: true,
      description: 'Google カレンダー連携のログイン状態（none / keys-only / logged-in / expired）を返す。値は返さない',
      params: {}
    });
    if (res && res.ok === false) log('warn', 'api-register-failed calendar.loginStatus ' + res.error);
  }

  function load(passed) {
    registerApi(passed);
    const job = chain.then(async () => {
      ctx = passed;
      creds = null;
      reloadConfig();
      records = createRecordStore({ dir: ctx && ctx.dataDir ? ctx.dataDir : '' });
      records.load();
      readState();
      readQueue();
      if (last && last.sessionId && last.eventId && !queue.some((item) => item.sessionId === last.sessionId)) {
        updateRecord(last.sessionId, 'sent', last.eventId, null, false);
      }
      // Existing queues from before the per-session snapshot are still valid;
      // rebuild only their bounded, secret-free pending rows without emitting
      // a second notification during startup.
      for (let i = 0; i < queue.length; i += 1) {
        queueRecordState(queue[i], 'pending', null, false);
      }
      if (currentMode() === 'live' && queue.length) await kickDrain();
    });
    chain = job.then(() => {}, () => {});
    return job.catch((err) => {
      lastError = asCode(err);
    });
  }

  function start() {
    if (!ctx || currentMode() !== 'live' || !queue.length) return undefined;
    return kickDrain();
  }

  function stop() {
    disarm();
  }

  function destroy() {
    disarm();
    creds = null;
  }

  function health() {
    return { ok: true, detail: 'gcal' };
  }

  return {
    load: load,
    start: start,
    stop: stop,
    destroy: destroy,
    onEvent: onEvent,
    health: health,
    actions: {
      getStatus: getStatus,
      flushQueue: flushQueue,
      getRecords: getRecords,
      retrySession: retrySession,
      getSettings: getSettings,
      setSettings: setSettings
    }
  };
}

const singleton = createGcal();
singleton.createGcal = createGcal;
module.exports = singleton;
