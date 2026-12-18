'use strict';

const crypto = require('crypto');
const { SITES } = require('./oauth-reauth');

const EVENT_NAME = 'auth.reauthCompleted';
const MAX_JOB_ID = 80;
const MAX_TERMINAL_JOBS = 32;
const TERMINAL_TTL_MS = 10 * 60 * 1000;
const CODE_RE = /^[a-z0-9-]{1,40}$/;

function sanitizeError(error) {
  const raw = error && typeof error.code === 'string' ? error.code : '';
  return CODE_RE.test(raw) ? raw : 'failed';
}

function createOauthJobs(options) {
  const opts = options || {};
  const sites = opts.sites && typeof opts.sites === 'object' ? opts.sites : SITES;
  const reauth = opts.reauth;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const randomUUID = typeof opts.randomUUID === 'function' ? opts.randomUUID : () => crypto.randomUUID();
  const publish = typeof opts.publish === 'function' ? opts.publish : () => {};
  const jobs = new Map();
  let pending = null;
  let terminalOrder = 0;

  function validSite(site) {
    return typeof site === 'string' && Object.prototype.hasOwnProperty.call(sites, site);
  }

  function prune(at) {
    const terminals = [];
    for (const [jobId, job] of jobs) {
      if (job.state === 'pending') continue;
      if (at - job.finishedAt >= TERMINAL_TTL_MS) jobs.delete(jobId);
      else terminals.push(job);
    }
    terminals.sort((left, right) => left.order - right.order);
    while (terminals.length > MAX_TERMINAL_JOBS) jobs.delete(terminals.shift().jobId);
  }

  function snapshot(job) {
    const out = { ok: true, jobId: job.jobId, site: job.site, state: job.state };
    if (job.state === 'failed') out.error = job.error;
    return out;
  }

  function completedPayload(job) {
    const out = { jobId: job.jobId, site: job.site, state: job.state };
    if (job.state === 'failed') out.error = job.error;
    return out;
  }

  function emitCompleted(job) {
    try { publish(EVENT_NAME, completedPayload(job)); } catch (_) { /* event delivery must not change the job result */ }
  }

  function settle(job, error, result) {
    if (!job || job.state !== 'pending') return;
    if (!error && result && result.ok === false) {
      error = { code: result.error };
    }
    if (error) {
      job.state = 'failed';
      job.error = sanitizeError(error);
    } else {
      job.state = 'succeeded';
    }
    job.finishedAt = now();
    job.order = ++terminalOrder;
    if (pending === job) pending = null;
    prune(job.finishedAt);
    emitCompleted(job);
    job.resolve(snapshot(job));
  }

  function launch(job) {
    Promise.resolve().then(() => {
      if (!reauth || typeof reauth.reauth !== 'function') throw { code: 'unavailable' };
      return reauth.reauth(job.site);
    }).then((result) => settle(job, null, result), (error) => settle(job, error));
  }

  function newJobId() {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const jobId = randomUUID();
      if (typeof jobId === 'string' && jobId.length > 0 && jobId.length <= MAX_JOB_ID && !jobs.has(jobId)) return jobId;
    }
    return '';
  }

  function start(site) {
    if (site && typeof site === 'object' && !Array.isArray(site)) site = site.site;
    prune(now());
    if (!validSite(site)) return { ok: false, error: 'unknown-site' };
    if (pending) {
      return pending.site === site ? snapshot(pending) : { ok: false, error: 'busy' };
    }
    const jobId = newJobId();
    if (!jobId) return { ok: false, error: 'failed' };
    const job = { jobId: jobId, site: site, state: 'pending', createdAt: now(), finishedAt: 0, order: 0 };
    job.promise = new Promise((resolve) => { job.resolve = resolve; });
    jobs.set(jobId, job);
    pending = job;
    launch(job);
    return snapshot(job);
  }

  function status(params) {
    const input = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    prune(now());
    let job = null;
    if (input.jobId !== undefined && input.jobId !== null) {
      if (typeof input.jobId !== 'string' || input.jobId.length < 1 || input.jobId.length > MAX_JOB_ID) {
        return { ok: false, error: 'bad-job-id' };
      }
      job = jobs.get(input.jobId) || null;
    } else if (input.site !== undefined && input.site !== null) {
      if (!validSite(input.site)) return { ok: false, error: 'unknown-site' };
      const rows = Array.from(jobs.values()).reverse();
      job = rows.find((row) => row.site === input.site) || null;
    }
    return job ? snapshot(job) : { ok: false, error: 'not-found' };
  }

  async function run(site) {
    const accepted = start(site);
    if (!accepted.ok) return accepted;
    const result = await jobs.get(accepted.jobId).promise;
    return result.state === 'succeeded' ? { ok: true, site: result.site } : { ok: false, error: result.error };
  }
  return { start, status, run };
}

module.exports = {
  EVENT_NAME,
  MAX_JOB_ID,
  MAX_TERMINAL_JOBS,
  TERMINAL_TTL_MS,
  sanitizeError,
  createOauthJobs
};
