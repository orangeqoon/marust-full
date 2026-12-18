'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const M = require('../../../_marust');
const { k2 } = require(M.at('test/_k2-ctx'));
const { reasonCode, withCalendarErrors, calendarErrorHint } = require('../lib/calendar-errors');
const { createGcal } = require('../runtime');

async function main() {
  for (const [reason, expected] of [
    ['insufficientPermissions', 'calendar-scope'], ['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'calendar-scope'],
    ['SERVICE_DISABLED', 'calendar-api-disabled'], ['accessNotConfigured', 'calendar-api-disabled'],
    ['forbidden', 'calendar-forbidden'], ['userRateLimitExceeded', 'calendar-rate-limit']
  ]) {
    assert.strictEqual(reasonCode({ error: { errors: [{ reason }] } }), expected);
    assert.strictEqual(reasonCode({ error: { details: [{ reason }] } }), expected);
  }
  assert.strictEqual(reasonCode({ error: { message: 'SECRET', errors: [{ reason: 'SECRET' }] } }), '');
  assert.ok(calendarErrorHint('calendar-scope').includes('書込許可'));
  assert.ok(calendarErrorHint('needs-missing').includes('依存宣言'));
  assert.ok(calendarErrorHint('calendar-api-disabled').includes('Calendar API'));
  assert.ok(calendarErrorHint('calendar-forbidden').includes('権限'));
  assert.ok(calendarErrorHint('calendar-rate-limit').includes('利用制限'));
  assert.ok(calendarErrorHint('http-403').includes('403'));
  assert.ok(calendarErrorHint('http-401').includes('ログイン'));
  assert.ok(calendarErrorHint('unknown-code').includes('再送'));
  assert.strictEqual(calendarErrorHint('message with SECRET'), '');
  let calls = 0;
  const denied = { status: 403, ok: false, json: async () => ({ error: {
    message: 'SECRET', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', metadata: { token: 'SECRET' } }]
  } }) };
  const wrapped = withCalendarErrors(async () => { calls++; return denied; });
  await assert.rejects(wrapped('https://www.googleapis.com/calendar/v3/calendars/primary/events', {}), e =>
    e.code === 'calendar-scope' && !String(e.stack).includes('SECRET'));
  assert.strictEqual(calls, 1, 'classification must not retry');
  assert.strictEqual(await wrapped('https://oauth2.googleapis.com/token', {}), denied);
  const malformed = { status: 403, json: async () => { throw new Error('SECRET'); } };
  assert.strictEqual(await withCalendarErrors(async () => malformed)('https://www.googleapis.com/calendar/v3/x'), malformed);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-error-'));
  const plugin = createGcal({ fetch: async () => denied, now: () => new Date('2026-10-28T00:00:00Z'),
    setTimeout: () => 1, clearTimeout: () => {} });
  const ctx = { id: 'gcal', dataDir: dir, ...k2(dir), mode: () => 'live', logger: () => {},
    secrets: { get: async () => ({ ok: true, value: JSON.stringify({ access_token: 'FAKE-SECRET',
      expiry_date: Date.parse('2026-10-29T00:00:00Z') }) }) } };
  try {
    await plugin.load(ctx);
    await plugin.onEvent('session.started', { id: 'fake-session', source: 'timer', title: 'test',
      startedAt: '2026-10-28T00:00:00Z', plannedSec: 60 }, { source: 'session' });
    const status = plugin.actions.getStatus({}, ctx);
    assert.strictEqual(status.lastError, 'calendar-scope');
    assert.ok(status.errorHint.includes('書込許可'));
    assert.strictEqual(status.queueCount, 1, 'denied record stays queued');
    assert.ok(!JSON.stringify(status).includes('SECRET'));
  } finally { await plugin.destroy(); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('calendar errors: classification, privacy, queue preservation PASS');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
