'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = 1;
const MAX_FINISHED = 20;
const STATES = Object.freeze(['pending', 'processing', 'succeeded', 'partial', 'failed']);
const FINISHED_STATES = new Set(['succeeded', 'partial', 'failed']);
const DEDUPE_WINDOW_MS = 5000;
const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const MAX_CHUNK_BASE64 = 256 * 1024;
const MAX_IMPORTS = 4;
const IMPORT_TTL_MS = 5 * 60 * 1000;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function nowValue(now) {
  const value = Number(now());
  return Number.isFinite(value) ? value : Date.now();
}

function safeText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function createId(now) {
  const stamp = Math.max(0, Math.floor(Number(now()) || Date.now())).toString(36);
  let suffix = '';
  try {
    suffix = crypto.randomBytes(7).toString('hex');
  } catch (_) {
    suffix = Math.random().toString(36).slice(2, 16);
  }
  return 'thumb-' + stamp + '-' + suffix;
}

function finishedAt(job) {
  return Number.isFinite(Number(job && job.finishedAt))
    ? Number(job.finishedAt)
    : Number(job && job.createdAt) || 0;
}

function normalizeResults(results) {
  if (!Array.isArray(results)) return [];
  return results.map((row) => {
    const site = safeText(row && row.site, 32);
    const out = { site, ok: row && row.ok === true };
    if (row && typeof row.videoId === 'string' && row.videoId) out.videoId = row.videoId.slice(0, 120);
    if (row && typeof row.error === 'string' && row.error) out.error = row.error.slice(0, 120);
    if (row && row.skipped === true) out.skipped = true;
    return out;
  }).filter((row) => row.site);
}

function normalizeJob(input, now) {
  const source = input && typeof input === 'object' ? input : {};
  const state = STATES.indexOf(source.state) !== -1 ? source.state : 'pending';
  const createdAt = Number.isFinite(Number(source.createdAt)) ? Number(source.createdAt) : now;
  const job = {
    id: safeText(source.id, 160) || createId(() => now),
    state,
    createdAt,
    source: safeText(source.source, 32) || 'share',
    requestId: safeText(source.requestId, 160),
    file: safeText(source.file, 2048),
    hash: safeText(source.hash, 128),
    dedupeKey: safeText(source.dedupeKey, 4096),
    settingsSnapshot: clone(source.settingsSnapshot || {}),
    results: normalizeResults(source.results),
    error: safeText(source.error, 160),
    startedAt: Number.isFinite(Number(source.startedAt)) ? Number(source.startedAt) : undefined,
    finishedAt: Number.isFinite(Number(source.finishedAt)) ? Number(source.finishedAt) : undefined,
    interrupted: source.interrupted === true
  };
  if (job.startedAt === undefined) delete job.startedAt;
  if (job.finishedAt === undefined) delete job.finishedAt;
  if (!job.settingsSnapshot || typeof job.settingsSnapshot !== 'object' || Array.isArray(job.settingsSnapshot)) {
    job.settingsSnapshot = {};
  }
  return job;
}

function trimJobs(rows) {
  const all = Array.isArray(rows) ? rows : [];
  const unfinished = all.filter((job) => !FINISHED_STATES.has(job.state));
  const finished = all
    .filter((job) => FINISHED_STATES.has(job.state))
    .sort((a, b) => finishedAt(b) - finishedAt(a));
  const kept = unfinished.concat(finished.slice(0, MAX_FINISHED));
  return kept.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

function readJobs(file, now) {
  if (!file) return { jobs: [], changed: false };
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return { jobs: [], changed: false, error: 'jobs-read-failed' };
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    } catch (_) {
      return { jobs: [], changed: false, error: 'jobs-read-failed' };
    }
    const rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.jobs) ? raw.jobs : []);
    if (!Array.isArray(raw) && (!raw || !Array.isArray(raw.jobs))) return { jobs: [], changed: false, error: 'jobs-read-failed' };
    let changed = !Array.isArray(raw) && (!raw || raw.version !== VERSION);
    const normalized = rows.map((row) => {
      const job = normalizeJob(row, now);
      if (job.state === 'processing') {
        job.state = 'failed';
        job.error = 'interrupted';
        job.interrupted = true;
        job.finishedAt = now;
        changed = true;
      }
      return job;
    });
    const trimmed = trimJobs(normalized);
    if (trimmed.length !== normalized.length) changed = true;
    return { jobs: trimmed, changed };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { jobs: [], changed: false };
    return { jobs: [], changed: false, error: 'jobs-read-failed' };
  }
}

function writeJsonAtomic(file, value) {
  if (!file) return { ok: true };
  let tmp = '';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    fs.writeFileSync(tmp, JSON.stringify(value) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (_) {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    return { ok: false, error: 'jobs-save-failed' };
  }
}

function createJobStore(options) {
  const opts = options || {};
  const dir = typeof opts.dir === 'string' ? opts.dir : '';
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const file = typeof opts.file === 'string' && opts.file ? opts.file : (dir ? path.join(dir, 'thumbnail-jobs.json') : '');
  const jobsDir = typeof opts.jobsDir === 'string' && opts.jobsDir ? opts.jobsDir : (dir ? path.join(dir, 'thumbnail-jobs') : '');
  let lastError = '';
  let blockedError = '';
  let jobs = [];

  function persist(next) {
    if (blockedError) {
      lastError = blockedError;
      return { ok: false, error: blockedError };
    }
    const result = writeJsonAtomic(file, { version: VERSION, jobs: next });
    if (!result.ok) {
      lastError = result.error;
      return result;
    }
    lastError = '';
    jobs = next;
    return { ok: true };
  }

  function load() {
    const loaded = readJobs(file, nowValue(now));
    blockedError = loaded.error || '';
    if (blockedError) {
      lastError = blockedError;
      jobs = [];
      return list();
    }
    jobs = loaded.jobs;
    if (loaded.changed && file) {
      const saved = writeJsonAtomic(file, { version: VERSION, jobs });
      if (!saved.ok) lastError = saved.error;
    }
    return list();
  }

  function get(id) {
    const target = safeText(id, 160);
    const found = jobs.find((job) => job.id === target);
    return found ? clone(found) : null;
  }

  function list() {
    return clone(jobs);
  }

  function duplicate(hash, dedupeKey, at) {
    const targetHash = safeText(hash, 128);
    const targetKey = safeText(dedupeKey, 4096);
    if (!targetHash || !targetKey) return null;
    const found = jobs
      .filter((job) => job.hash === targetHash && job.dedupeKey === targetKey)
      .filter((job) => Math.abs(at - Number(job.createdAt || 0)) <= DEDUPE_WINDOW_MS)
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0];
    return found ? clone(found) : null;
  }

  function newId() {
    return createId(() => nowValue(now));
  }

  function managedFile(id, extension) {
    const safeId = safeText(id, 160).replace(/[^A-Za-z0-9_-]/g, '_') || newId();
    const ext = typeof extension === 'string' && /^\.[A-Za-z0-9]{1,8}$/.test(extension) ? extension.toLowerCase() : '.bin';
    const root = jobsDir || path.join(require('os').tmpdir(), 'marust-thumbnail-jobs');
    return path.join(root, safeId + ext);
  }

  function create(input) {
    const at = nowValue(now);
    const source = input && typeof input === 'object' ? input : {};
    const found = duplicate(source.hash, source.dedupeKey, at);
    if (found) return { ok: true, deduped: true, job: found };
    const job = normalizeJob(Object.assign({}, source, { id: source.id || newId(), state: 'pending', createdAt: at }), at);
    const next = trimJobs(jobs.concat(job));
    const saved = persist(next);
    if (!saved.ok) return { ok: false, error: saved.error };
    return { ok: true, deduped: false, job: clone(job) };
  }

  function update(id, patch) {
    const target = safeText(id, 160);
    const index = jobs.findIndex((job) => job.id === target);
    if (index < 0) return { ok: false, error: 'job-not-found' };
    const nextJob = normalizeJob(Object.assign({}, jobs[index], patch || {}), nowValue(now));
    if (FINISHED_STATES.has(nextJob.state) && !nextJob.finishedAt) nextJob.finishedAt = nowValue(now);
    const next = jobs.slice();
    next[index] = nextJob;
    const saved = persist(trimJobs(next));
    if (!saved.ok) return { ok: false, error: saved.error, job: clone(jobs[index]) };
    return { ok: true, job: clone(nextJob) };
  }

  function remove(id) {
    const target = safeText(id, 160);
    const removed = jobs.find((job) => job.id === target);
    if (!removed) return { ok: false, error: 'job-not-found' };
    const saved = persist(jobs.filter((job) => job.id !== target));
    if (!saved.ok) return { ok: false, error: saved.error, job: clone(removed) };
    return { ok: true, job: clone(removed) };
  }

  load();

  return {
    file,
    jobsDir,
    constants: Object.freeze({ VERSION, MAX_FINISHED, DEDUPE_WINDOW_MS }),
    load,
    list,
    get,
    duplicate,
    newId,
    managedFile,
    create,
    update,
    remove,
    lastError() { return lastError; },
    blocked() { return blockedError; },
    isManagedFile(file) {
      if (typeof file !== 'string' || !file) return false;
      const root = path.resolve(jobsDir || path.join(require('os').tmpdir(), 'marust-thumbnail-jobs'));
      const target = path.resolve(file);
      return target.indexOf(root + path.sep) === 0;
    }
  };
}

module.exports = {
  VERSION,
  MAX_FINISHED,
  STATES,
  FINISHED_STATES,
  DEDUPE_WINDOW_MS,
  MAX_IMPORT_BYTES,
  MAX_CHUNK_BASE64,
  MAX_IMPORTS,
  IMPORT_TTL_MS,
  createJobStore,
  writeJsonAtomic,
  trimJobs
};
