'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const M = require('../../../_marust');
const { gateCtx } = require(M.at('host/layer1/registry/ctx-ports'));
const { createGcal } = require('../runtime');
const manifest = require('../manifest.json');
const at = '2026-11-15T01:00:00.000Z';

async function exercise(declared, failNotification) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-needs-'));
  let event;
  let notifications = 0;
  let requests = 0;
  let time = Date.parse(at);
  const plugin = createGcal({ now: () => new Date(time), setTimeout: () => 1, clearTimeout() {}, fetch: async (url, init) => {
    requests++;
    assert.ok(String(url).startsWith('https://www.googleapis.com/calendar/v3/'));
    if (init.method === 'POST') event = Object.assign({ id: 'fake-event' }, JSON.parse(init.body));
    else if (init.method === 'PATCH') Object.assign(event, JSON.parse(init.body));
    else assert.strictEqual(init.method, 'GET');
    return { ok: true, status: 200, json: async () => event };
  } });
  const ctx = gateCtx({ id: 'gcal', dataDir: dir, mode: () => 'live', logger() {}, api: { register() { return { ok: true }; } },
    secrets: { get: async () => ({ ok: true, value: JSON.stringify({ access_token: 'fake-only', expiry_date: Date.parse(at) + 3600000 }) }) },
    bus: { publish() { notifications++; if (failNotification) throw new Error('simulated notification failure'); } }
  }, { id: 'gcal', manifest: Object.assign({}, manifest, { needs: declared }), strict: true });
  try {
    await plugin.load(ctx);
    await plugin.onEvent('session.started', { id: 'fake-session', title: 'fake title', source: 'timer', startedAt: at, plannedSec: 3600 }, { source: 'session', occurredAt: at });
    assert.ok(event, 'timer start must create a calendar event through the strict context');
    assert.strictEqual(plugin.actions.getStatus({}).lastError, null);
    assert.strictEqual(plugin.actions.getStatus({}).queueCount, 0);
    time += 120000;
    const end = new Date(time).toISOString();
    await plugin.onEvent('session.ended', { id: 'fake-session', source: 'timer', endedAt: end }, { source: 'session', occurredAt: end });
    assert.strictEqual(event.end.dateTime, end, 'timer stop finalizes the measured interval');
    assert.strictEqual(plugin.actions.getStatus({}).queueCount, 0);
    assert.ok(requests >= 3);
    return notifications;
  } finally { plugin.destroy(); fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
  assert.ok(await exercise(manifest.needs, false) > 0, 'declared notification port publishes status');
  await exercise(manifest.needs, true);
  await exercise(manifest.needs.filter(n => n !== 'events.emit'), false);
  console.log('gcal strict needs: start/create, stop/finalize, notification failure/isolation PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
