'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createOauthJobs, TERMINAL_TTL_MS, MAX_TERMINAL_JOBS } = require('../lib/oauth-jobs');
const plugin = require('../index');

let failed = 0;

async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); }
  catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function harness(options) {
  const opts = options || {};
  const clock = opts.clock || { value: 0 };
  const events = [];
  const calls = [];
  const ids = opts.ids || { value: 0 };
  const reauth = opts.reauth || {
    reauth: async (site) => { calls.push(site); return { ok: true, site: site }; }
  };
  const jobs = createOauthJobs({
    reauth: reauth,
    sites: { google: {}, youtube: {}, twitch: {}, kick: {} },
    now: () => clock.value,
    randomUUID: () => 'job-' + (++ids.value),
    publish: (name, payload) => events.push({ name: name, payload: payload })
  });
  return { jobs, clock, events, calls };
}

(async () => {
  await test('legacy awaited login shares pending ownership and never cancels an exchange', async () => {
    const held = deferred(); let writes = 0; let launches = 0;
    const h = harness({ reauth: { reauth: async () => { launches++; await held.promise; writes++; return { ok: true }; } } });
    const accepted = h.jobs.start('google');
    const same = h.jobs.run('google');
    assert.deepStrictEqual(await h.jobs.run('youtube'), { ok: false, error: 'busy' });
    await flush(); assert.strictEqual(launches, 1); assert.strictEqual(writes, 0);
    held.resolve(); assert.deepStrictEqual(await same, { ok: true, site: 'google' });
    assert.strictEqual(writes, 1); assert.strictEqual(h.events.length, 1);
    assert.strictEqual(h.events[0].payload.jobId, accepted.jobId);
  });
  await test('start returns before a reauth that completes after the 15 second RPC lifetime', async () => {
    const held = deferred();
    const h = harness({ reauth: { reauth: () => held.promise } });
    const started = h.jobs.start('google');
    assert.deepStrictEqual(started, { ok: true, jobId: 'job-1', site: 'google', state: 'pending' });
    h.clock.value = 15001;
    assert.deepStrictEqual(h.jobs.status({ jobId: started.jobId }), started);
    held.resolve({ ok: true, site: 'google' });
    await flush();
    assert.deepStrictEqual(h.jobs.status({ jobId: started.jobId }), { ok: true, jobId: 'job-1', site: 'google', state: 'succeeded' });
    assert.deepStrictEqual(h.events, [{ name: 'auth.reauthCompleted', payload: { jobId: 'job-1', site: 'google', state: 'succeeded' } }]);
  });

  await test('same-site duplicate returns the same job and another site is busy', async () => {
    const held = deferred();
    const h = harness({ reauth: { reauth: (site) => { h.calls.push(site); return held.promise; } } });
    const first = h.jobs.start('google');
    assert.deepStrictEqual(h.jobs.start('google'), first);
    assert.deepStrictEqual(h.jobs.start('twitch'), { ok: false, error: 'busy' });
    await flush();
    assert.deepStrictEqual(h.calls, ['google']);
    held.resolve({ ok: true });
    await flush();
  });

  await test('failure exposes only a sanitized lowercase code and emits the same terminal payload', async () => {
    const h = harness({ reauth: { reauth: async () => {
      const err = new Error('https://client-secret.example/token?secret=value');
      err.code = 'BAD/SECRET';
      throw err;
    } } });
    const started = h.jobs.start('google');
    await flush();
    const result = h.jobs.status({ jobId: started.jobId });
    assert.deepStrictEqual(result, { ok: true, jobId: started.jobId, site: 'google', state: 'failed', error: 'failed' });
    assert.deepStrictEqual(h.events, [{ name: 'auth.reauthCompleted', payload: { jobId: started.jobId, site: 'google', state: 'failed', error: 'failed' } }]);
    assert.ok(!JSON.stringify(result).includes('client-secret'));
    assert.ok(!JSON.stringify(result).includes('https://'));
  });

  await test('unknown jobs are not exposed and terminal jobs expire after ten minutes', async () => {
    const h = harness();
    assert.deepStrictEqual(h.jobs.status({ jobId: 'missing' }), { ok: false, error: 'not-found' });
    const started = h.jobs.start('google');
    await flush();
    h.clock.value += TERMINAL_TTL_MS;
    assert.deepStrictEqual(h.jobs.status({ jobId: started.jobId }), { ok: false, error: 'not-found' });
  });

  await test('only the newest 32 terminal jobs are retained', async () => {
    const h = harness();
    const ids = [];
    for (let i = 0; i < MAX_TERMINAL_JOBS + 1; i += 1) {
      const started = h.jobs.start('google');
      ids.push(started.jobId);
      await flush();
      h.clock.value += 1;
    }
    assert.deepStrictEqual(h.jobs.status({ jobId: ids[0] }), { ok: false, error: 'not-found' });
    assert.strictEqual(h.jobs.status({ jobId: ids[1] }).state, 'succeeded');
    assert.strictEqual(h.jobs.status({ jobId: ids[ids.length - 1] }).state, 'succeeded');
  });

  await test('site-login still registers auth.reauth alongside the new window-only APIs', async () => {
    const registered = [];
    plugin.load({
      secrets: { get: async () => ({ ok: false, error: 'not-found' }), set: async () => ({ ok: true }) },
      api: {
        call: async () => ({ ok: true, sites: [] }),
        register: (name, handler, spec) => registered.push({ name: name, handler: handler, spec: spec })
      },
      peers: { run: async () => ({ result: 'error' }) },
      external: { open: async () => ({ ok: true }) },
      bus: { publish: () => 1 },
      logger: { warn: () => {} }
    });
    const names = registered.map((row) => row.name);
    assert.ok(names.includes('auth.reauth'));
    assert.ok(names.includes('auth.reauthStart'));
    assert.ok(names.includes('auth.reauthStatus'));
    for (const name of ['auth.reauthStart', 'auth.reauthStatus']) {
      const row = registered.find((entry) => entry.name === name);
      assert.strictEqual(row.spec.windowOnly, true, name);
    }
    const status = registered.find((entry) => entry.name === 'auth.reauthStatus');
    assert.strictEqual(status.spec.params.jobId.max, 80);
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.version, '1.0.2');
    assert.ok(manifest.needs.includes('events.emit'));
  });

  if (failed) process.exit(1);
  console.log('oauth jobs: ok');
})();
