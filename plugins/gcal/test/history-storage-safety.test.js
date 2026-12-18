'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRecordStore } = require('../lib/records');
const { writeConfig } = require('../lib/settings');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-history-safety-'));
try {
  const settingsPath = path.join(dir, 'config.json');
  fs.writeFileSync(settingsPath, '{broken-but-preserved');
  assert.strictEqual(writeConfig(dir, { calendarId: 'primary' }).error, 'config-unreadable');
  assert.strictEqual(fs.readFileSync(settingsPath, 'utf8'), '{broken-but-preserved');
  fs.writeFileSync(settingsPath, JSON.stringify({ calendarId: 'old', description: 'keep' }));
  const store = createRecordStore({ dir }); store.load();
  const row = { sessionId: 's-one', state: 'pending', eventId: '', error: null, updatedAt: '2026-10-28T00:00:00Z' };
  assert.strictEqual(store.upsert(row).ok, true);
  const oldSettings = fs.readFileSync(settingsPath, 'utf8');
  const oldRecords = fs.readFileSync(store.file(), 'utf8');
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { const error = new Error('simulated locked destination'); error.code = 'EBUSY'; throw error; };
    assert.strictEqual(writeConfig(dir, { calendarId: 'new' }).ok, false);
    assert.strictEqual(store.upsert(Object.assign({}, row, { state: 'sent', eventId: 'event-one' })).ok, false);
  } finally { fs.renameSync = rename; }
  assert.strictEqual(fs.readFileSync(settingsPath, 'utf8'), oldSettings);
  assert.strictEqual(fs.readFileSync(store.file(), 'utf8'), oldRecords);
  assert.strictEqual(store.get()[0].state, 'pending', 'failed persistence must not advertise sent');
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    sessionId: ('s-' + String(i).padStart(5, '0')).padEnd(256, 'x'), state: 'pending',
    eventId: 'e'.repeat(1024), error: 'e'.repeat(79), updatedAt: '2026-10-28T00:00:00.000Z'
  }));
  fs.writeFileSync(store.file(), JSON.stringify({ version: 1, rows }));
  const large = createRecordStore({ dir }); assert.strictEqual(large.load().length, 5000);
  assert.strictEqual(large.upsert(Object.assign({}, rows[0], { state: 'sent' })).ok, true);
  assert.strictEqual(createRecordStore({ dir }).load().length, 5000, 'largest valid table survives reload');
  assert.strictEqual(large.upsert(Object.assign({}, row, { sessionId: 'bad\nidentifier' })).ok, false);
  console.log('gcal history storage: atomic failure, config preservation, bounded reload PASS');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
