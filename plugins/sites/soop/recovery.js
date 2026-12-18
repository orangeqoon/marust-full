'use strict';

function createRecovery(options) {
  const opts = options;
  const timer = opts.setTimeout || setTimeout, clear = opts.clearTimeout || clearTimeout;
  let active = false, generation = 0, handle = null, running = false;
  let pending = null, revision = 0, configured = null, requireAuth = false;
  let state = 'idle', error = '', attempts = 0, forceSync = false;
  function schedule(ms) {
    if (!active) return;
    clear(handle);
    handle = timer(() => { handle = null; tick(); }, ms);
    if (handle && handle.unref) handle.unref();
  }
  function snapshot() { return { state, error, attempts, pending: !!pending }; }
  async function run(input) {
    pending = { title: String(input.title || ''), category: String(input.category || '') };
    revision++; attempts = 0; requireAuth = false;
    if (running) { schedule(15000); return { ok: false, error: 'retry-pending' }; }
    return tick(true);
  }
  async function tick(manual) {
    if (running || (!manual && !active)) return { ok: false, error: 'retry-pending' };
    if (!opts.isLive()) { state = 'paused'; schedule(60000); return { ok: false, error: 'legacy' }; }
    running = true;
    const epoch = generation;
    let capturedRevision = revision;
    let delay = 60000;
    try {
      const ready = await opts.ready();
      if (epoch !== generation) return { ok: false, error: 'stopped' };
      const restored = configured === false && ready.ready;
      configured = !!ready.ready;
      if (!ready.ready) { state = ready.need === 'cookies' ? 'needs-login' : 'needs-sync'; error = 'not-configured'; return { ok: false, error }; }
      if (forceSync) requireAuth = false;
      if (!pending && (restored || forceSync)) {
        const latest = await opts.latest();
        if (epoch !== generation) return { ok: false, error: 'stopped' };
        if (revision === capturedRevision && latest && latest.title) pending = { title: String(latest.title), category: String(latest.category || '') };
      }
      forceSync = false;
      if (requireAuth) { state = error === 'bad-response' ? 'needs-sync' : 'needs-login'; return { ok: false, error }; }
      if (!pending) { state = 'ready'; error = ''; return { ok: true }; }
      capturedRevision = revision;
      const payload = pending;
      state = 'sending';
      const result = await opts.send(payload);
      if (epoch !== generation) return { ok: false, error: 'stopped' };
      if (revision !== capturedRevision) { delay = 1; return result; }
      if (result && result.ok) { pending = null; state = 'ready'; error = ''; attempts = 0; }
      else {
        error = result && /^[a-z0-9-]{1,40}$/.test(result.error || '') ? result.error : 'network';
        requireAuth = ['unauthorized','login-expired','redirect','bad-response'].includes(error);
        state = requireAuth ? (error === 'bad-response' ? 'needs-sync' : 'needs-login') : 'retrying';
        if (!requireAuth) { attempts++; delay = Math.min(60000, 15000 * Math.pow(2, Math.min(attempts - 1, 2))); }
      }
      return result;
    } catch (_) { state = 'retrying'; error = 'network'; return { ok: false, error }; }
    finally { running = false; if (epoch === generation) schedule(delay); }
  }
  return {
    run, status: snapshot,
    start() { if (!active) { active = true; schedule(60000); } },
    stop() { active = false; generation++; clear(handle); handle = null; pending = null; state = 'idle'; },
    authUpdated(force) { if (active) { forceSync = force === true || configured !== true || requireAuth || !!pending; schedule(1000); } }
  };
}
module.exports = { createRecovery };
