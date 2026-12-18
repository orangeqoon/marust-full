'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHistory } = require('../lib/history');
const { createTimer } = require('../index');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'marust-history-'));
}

function remove(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function clock(isoText) {
  let ms = Date.parse(isoText);
  return {
    now: () => new Date(ms),
    advance(seconds) { ms += seconds * 1000; }
  };
}

async function main() {
  {
    const dir = tempDir();
    try {
      const time = clock('2026-10-28T23:59:00.000Z');
      const history = createHistory({ dir, now: time.now });
      assert.deepStrictEqual(history.load(), { ok: true, recovered: false });
      const started = history.start({ sessionId: 's-1', title: '配信', category: 'ゲーム', mode: 'live' });
      assert.strictEqual(started.ok, true);
      const runId = started.row.runId;
      time.advance(120);
      history.updateElapsed(runId, 120, time.now());
      const stopped = history.finish({ runId, state: 'completed', reason: 'stopped', elapsedSec: 120, endedAt: time.now() });
      assert.strictEqual(stopped.row.state, 'completed');
      assert.strictEqual(stopped.row.sessionId, 's-1');
      assert.strictEqual(stopped.row.elapsedSec, 120);
      const listed = history.list({ timeZone: 'Asia/Tokyo', limit: 999 });
      assert.strictEqual(listed.total, 1);
      assert.strictEqual(listed.limit, 100);
      assert.strictEqual(history.list({ status: 'all', timeZone: 'Asia/Tokyo' }).total, 1);
      assert.strictEqual(history.list({ status: 'pending', timeZone: 'Asia/Tokyo' }).total, 1);
      assert.strictEqual(history.list({ status: 'sent', timeZone: 'Asia/Tokyo' }).total, 0);
      const summary = history.summary({ timeZone: 'Asia/Tokyo' });
      assert.strictEqual(summary.totalSeconds, 120);
      assert.deepStrictEqual(summary.days, [{ date: '2026-10-29', seconds: 120 }]);
      const csv = history.csv({ timeZone: 'Asia/Tokyo' });
      assert.strictEqual(csv.ok, true);
      assert.ok(csv.csv.includes('runId,sessionId,title'));
      assert.ok(csv.csv.includes('配信'));
      assert.strictEqual(history.remove(runId).ok, true);
      assert.strictEqual(history.list({}).total, 0);
    } finally {
      remove(dir);
    }
  }

  {
    const dir = tempDir();
    try {
      const time = clock('2026-10-28T00:00:00.000Z');
      const history = createHistory({ dir, now: time.now });
      history.load();
      history.setSettings({ maxRows: 1, retentionDays: 90 });
      const one = history.start({ sessionId: 's-1', title: '=formula', mode: 'legacy' });
      history.finish({ runId: one.row.runId, state: 'completed', elapsedSec: 1, endedAt: time.now() });
      const two = history.start({ sessionId: 's-2', title: 'two', mode: 'legacy' });
      history.finish({ runId: two.row.runId, state: 'completed', elapsedSec: 2, endedAt: time.now() });
      assert.strictEqual(history.list({}).total, 1);
      const archives = history.listArchives({ limit: 100 });
      assert.strictEqual(archives.total, 1);
      const archivedCsv = history.archiveCsv(archives.archives[0].archiveId);
      assert.strictEqual(archivedCsv.ok, true);
      assert.ok(archivedCsv.csv.includes("'=formula"));
      assert.strictEqual(history.archiveCsv('../escape').error, 'bad-archive');
    } finally {
      remove(dir);
    }
  }

  {
    // A failed replacement must not destroy the last readable history file.
    const dir = tempDir();
    try {
      const time = clock('2026-10-28T00:00:00.000Z');
      const history = createHistory({ dir, now: time.now });
      history.load();
      const started = history.start({ sessionId: 's-atomic', title: '原本', mode: 'legacy' });
      const file = path.join(dir, 'history.json');
      const before = fs.readFileSync(file);
      const originalRename = fs.renameSync;
      fs.renameSync = function injectedRename(from, to) {
        if (path.resolve(to) === path.resolve(file)) throw new Error('injected rename failure');
        return originalRename.apply(this, arguments);
      };
      try {
        const finished = history.finish({ runId: started.row.runId, elapsedSec: 1, endedAt: time.now() });
        assert.strictEqual(finished.ok, false);
        assert.strictEqual(finished.error, 'write-failed');
        assert.deepStrictEqual(fs.readFileSync(file), before);
        assert.strictEqual(fs.existsSync(file + '.tmp'), false);
      } finally {
        fs.renameSync = originalRename;
      }
      assert.strictEqual(history.get(started.row.runId).state, 'running');
      assert.strictEqual(history.finish({ runId: started.row.runId, elapsedSec: 1, endedAt: time.now() }).ok, true);
    } finally {
      remove(dir);
    }
  }

  {
    // The loader must accept the largest bounded file with valid Unicode text.
    const dir = tempDir();
    try {
      const time = clock('2026-10-28T00:00:00.000Z');
      const title = '計測'.repeat(100);
      const rows = Array.from({ length: 5000 }, (_, index) => ({
        runId: 'r-' + index,
        sessionId: 's-' + index,
        title,
        category: '配信',
        startedAt: '2026-10-28T00:00:00.000Z',
        endedAt: '2026-10-28T00:00:01.000Z',
        elapsedSec: 1,
        state: 'completed',
        reason: 'stopped',
        sync: { state: 'local', error: null, eventId: '', updatedAt: '2026-10-28T00:00:01.000Z' }
      }));
      fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({ version: 1, rows }), 'utf8');
      const history = createHistory({ dir, now: time.now });
      assert.deepStrictEqual(history.load(), { ok: true, recovered: false });
      assert.strictEqual(history.list({ limit: 1 }).total, 5000);
    } finally {
      remove(dir);
    }
  }

  {
    const dir = tempDir();
    try {
      const time = clock('2026-10-28T00:00:00.000Z');
      const first = createHistory({ dir, now: time.now });
      first.load();
      const run = first.start({ sessionId: 's-recover', title: '途中', mode: 'live' });
      time.advance(60);
      first.checkpoint(run.row.runId, 60, time.now());
      const restarted = createHistory({ dir, now: time.now });
      const recovered = restarted.load();
      assert.strictEqual(recovered.recovered, true);
      const row = restarted.list({}).rows[0];
      assert.strictEqual(row.state, 'interrupted');
      assert.strictEqual(row.reason, 'reload');
      assert.strictEqual(row.elapsedSec, 60);
      assert.strictEqual(row.endedAt, '2026-10-28T00:01:00.000Z');
    } finally {
      remove(dir);
    }
  }

  {
    const dir = tempDir();
    try {
      let nowMs = Date.parse('2026-10-28T00:00:00.000Z');
      const calls = [];
      const events = [];
      let active = false;
      const ctx = {
        id: 'timer',
        dataDir: dir,
        logger() {},
        mode: () => 'live',
        bus: { publish(name, payload) { events.push({ name, payload }); } },
        api: {
          call(method, params) {
            calls.push({ method, params });
            if (method === 'plugin.gcal.getRecords') return Promise.resolve({ ok: true, rows: [] });
            if (method === 'plugin.gcal.retrySession') return Promise.resolve({ ok: true, state: 'pending', sessionId: params.sessionId });
            if (method === 'plugin.gcal.getSettings') return Promise.resolve({ ok: true, calendarId: 'primary' });
            return Promise.resolve({ ok: true, calendarId: params.calendarId || 'primary' });
          }
        },
        sessions: {
          view() { return { active, title: '', state: active ? 'running' : 'none', elapsedMs: 0 }; },
          start(input) { active = true; return { ok: true, session: { id: 'session-1', title: input.title } }; },
          end() { active = false; return { ok: true }; }
        },
        overlay: { publish() { return { ok: true }; } }
      };
      const timer = createTimer({ now: () => nowMs, setInterval() { return 1; }, clearInterval() {} });
      timer.load(ctx);
      timer.actions.start({ title: '固定題名', category: '固定カテゴリ' }, ctx);
      nowMs += 65 * 1000;
      timer.actions.stop({}, ctx);
      const listed = timer.actions.historyList({ timeZone: 'UTC' }, ctx);
      assert.strictEqual(listed.total, 1);
      assert.strictEqual(listed.rows[0].sessionId, 'session-1');
      assert.strictEqual(listed.rows[0].title, '固定題名');
      const retried = await timer.actions.historyRetry({ runId: listed.rows[0].runId }, ctx);
      assert.strictEqual(retried.ok, true);
      assert.strictEqual(calls.filter((row) => row.method === 'plugin.gcal.retrySession').length, 1);
      assert.strictEqual(calls.find((row) => row.method === 'plugin.gcal.retrySession').params.sessionId, 'session-1');
      await timer.actions.historyCalendarSettings({}, ctx);
      assert.ok(calls.some((row) => row.method === 'plugin.gcal.getSettings'));
      timer.onEvent('plugin.dataChanged', {
        topic: 'calendar.record', sessionId: 'session-1', state: 'sent', eventId: 'evt-1', updatedAt: new Date(nowMs).toISOString()
      }, { source: 'gcal' });
      assert.strictEqual(timer.actions.historyList({ timeZone: 'UTC' }, ctx).rows[0].sync.state, 'sent');
      const before = timer.actions.historyList({ timeZone: 'UTC' }, ctx).rows[0].sync.state;
      timer.onEvent('plugin.dataChanged', { topic: 'calendar.record', sessionId: 'session-1', state: 'error' }, { source: 'other' });
      assert.strictEqual(timer.actions.historyList({ timeZone: 'UTC' }, ctx).rows[0].sync.state, before);
      assert.ok(events.some((row) => row.name === 'plugin.dataChanged' && row.payload.topic === 'timer.history'));
    } finally {
      remove(dir);
    }
  }

  console.log('[marust] timer history tests passed');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
