'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const M = require('../../../_marust');
const { ACTION_RE, containsSecretWord } = require(M.at('host/layer1/plugin-surface'));

const { createPlugin } = require('../index');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(PLUGIN_DIR, 'manifest.json');

function makeTempDir(prefix = 'vdb-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rimraf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    // Ignore cleanup errors in tests
  }
}

function assertNoSecretFieldNames(value, trail = 'root') {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoSecretFieldNames(item, `${trail}[${idx}]`));
    return;
  }
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const key of Object.keys(value)) {
    assert.equal(
      containsSecretWord(key),
      false,
      `Secret-like field name "${key}" found at ${trail}`,
    );
    assertNoSecretFieldNames(value[key], `${trail}.${key}`);
  }
}

function createFakeExecutor() {
  const calls = [];
  let monitors = [
    { id: 'DISPLAY1:0', deviceName: '\\\\.\\DISPLAY1', primary: true, supported: true, minRaw: 0, maxRaw: 100, currentPercent: 50, updated: false },
    { id: 'DISPLAY2:0', deviceName: '\\\\.\\DISPLAY2', primary: false, supported: false, skippedReason: 'unsupported', updated: false },
    { id: 'DISPLAY3:0', deviceName: '\\\\.\\DISPLAY3', primary: false, supported: true, minRaw: 0, maxRaw: 50, currentPercent: 50, updated: false },
  ];

  return {
    calls,
    async probeMonitors() {
      calls.push({ type: 'probe' });
      return { ok: true, monitors: structuredClone(monitors), error: '' };
    },
    async setBrightness(percent, opts = {}) {
      calls.push({ type: 'set', percent, opts });
      const scope = opts.targetScope === 'primary' ? 'primary' : 'all';
      monitors = monitors.map((m) => {
        if (!m.supported) return { ...m, updated: false, skippedReason: 'unsupported' };
        if (scope === 'primary' && !m.primary) return { ...m, updated: false, skippedReason: 'not-primary' };
        return { ...m, currentPercent: percent, targetPercent: percent, updated: true, skippedReason: '' };
      });
      const updatedCount = monitors.filter((m) => m.updated).length;
      const skippedCount = monitors.filter((m) => !m.updated).length;
      return {
        ok: updatedCount > 0,
        status: updatedCount > 0 ? 'executed' : 'no-supported-monitor',
        percent,
        targetScope: scope,
        updatedCount,
        skippedCount,
        monitors: structuredClone(monitors),
        error: '',
        message: `ディスプレイ明るさを ${percent}% に変更しました（更新 ${updatedCount}台 / 非対応等スキップ ${skippedCount}台）`,
      };
    },
  };
}

function createMockCtx({ dataDir, mode = 'live' }) {
  const published = [];
  const logs = [];
  let currentMode = mode;

  return {
    published,
    logs,
    setMode(next) {
      currentMode = next;
    },
    ctx: {
      dataDir,
      pluginDir: PLUGIN_DIR,
      mode: () => currentMode,
      logger: (level, msg) => logs.push({ level, msg }),
      redact: (s) => String(s),
      events: { NAMES: { PLUGIN_DATA_CHANGED: 'plugin.dataChanged' } },
      bus: {
        publish: (eventName, payload) => published.push({ eventName, payload }),
      },
    },
  };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe('voice-display-brightness manifest & plugin behavior', () => {
  it('manifest.json satisfies Marust v2 & surface constraints', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.id, 'voice-display-brightness');
    assert.equal(manifest.defaultMode, 'legacy');
    assert.equal(manifest.coreApi, 2);
    assert.deepEqual(manifest.subscribes, ['plugin.dataChanged']);
    assert.deepEqual(manifest.needs, ['storage', 'events.emit', 'logger']);
    assert.ok(manifest.panels[0].menu.key.length <= 25);

    for (const [actionName, perm] of Object.entries(manifest.actions)) {
      assert.match(actionName, ACTION_RE);
      assert.equal(containsSecretWord(actionName), false);
      assert.ok(perm === 'read' || perm === 'write');
    }
  });

  it('ignores utterances in legacy mode, dry-runs in shadow mode, and executes in live mode', async () => {
    const dir = makeTempDir();
    try {
      let fakeNow = 1700000000000;
      const fakeExec = createFakeExecutor();
      const mock = createMockCtx({ dataDir: dir, mode: 'legacy' });
      const plugin = createPlugin({ executor: fakeExec, now: () => fakeNow });

      plugin.load(mock.ctx);
      plugin.start(mock.ctx);

      // Legacy: ignored completely
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'ディスプレイ明るさ変更 90%', utteranceId: 'u1', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 0);
      assert.equal(plugin.actions.getLogs({}, mock.ctx).logs.length, 0);

      // Shadow: dry-run logged without calling executor
      mock.setMode('shadow');
      fakeNow += 3000;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'ディスプレイ明るさ変更 90%', utteranceId: 'u2', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 0);
      const shadowLogs = plugin.actions.getLogs({}, mock.ctx).logs;
      assert.equal(shadowLogs[0].outcome, 'dry-run');
      assert.equal(shadowLogs[0].appliedPercent, 90);

      // Live: executes brightness change
      mock.setMode('live');
      fakeNow += 3000;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'ディスプレイ明るさ変更　９０％', utteranceId: 'u3', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 1);
      assert.equal(fakeExec.calls[0].percent, 90);

      const st = plugin.actions.getState({}, mock.ctx);
      assert.equal(st.ok, true);
      assert.equal(st.lastAppliedPercent, 90);
      assertNoSecretFieldNames(st);
    } finally {
      rimraf(dir);
    }
  });

  it('applies minBrightness guard, cooldown, and duplicate utteranceId filtering', async () => {
    const dir = makeTempDir();
    try {
      let fakeNow = 1700000000000;
      const fakeExec = createFakeExecutor();
      const mock = createMockCtx({ dataDir: dir, mode: 'live' });
      const plugin = createPlugin({ executor: fakeExec, now: () => fakeNow });

      plugin.load(mock.ctx);
      plugin.start(mock.ctx);

      // Default minBrightness is 5 -> 0% clamps to 5%
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '画面の明るさ 0%', utteranceId: 'u1', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 1);
      assert.equal(fakeExec.calls[0].percent, 5);

      // Cooldown (default 1.5s) skips rapid subsequent match
      fakeNow += 500;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '画面の明るさ 80%', utteranceId: 'u2', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 1);

      // Duplicate utteranceId is skipped even after cooldown window
      fakeNow += 5000;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '画面の明るさ 80%', utteranceId: 'u1', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 1);

      // After cooldown, update settings minBrightness=0 & targetScope=primary and execute
      const saveRes = plugin.actions.saveSettings({ minBrightness: 0, targetScope: 'primary' }, mock.ctx);
      assert.equal(saveRes.ok, true);
      fakeNow += 3000;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '画面の明るさ 0%', utteranceId: 'u3', receivedAt: new Date(fakeNow).toISOString() },
        { source: 'voice-inlet' },
      );
      await flush();
      assert.equal(fakeExec.calls.length, 2);
      assert.equal(fakeExec.calls[1].percent, 0);
      assert.equal(fakeExec.calls[1].opts.targetScope, 'primary');
    } finally {
      rimraf(dir);
    }
  });

  it('supports manual actions (parsePreview, probeMonitors, setBrightness, toggleEnabled)', async () => {
    const dir = makeTempDir();
    try {
      const fakeExec = createFakeExecutor();
      const mock = createMockCtx({ dataDir: dir, mode: 'live' });
      const plugin = createPlugin({ executor: fakeExec });

      plugin.load(mock.ctx);
      plugin.start(mock.ctx);

      const probe = await plugin.actions.probeMonitors({}, mock.ctx);
      assert.equal(probe.ok, true);
      assert.equal(probe.monitors.length, 3);

      const preview = plugin.actions.parsePreview({ text: 'モニター明度 2%' }, mock.ctx);
      assert.equal(preview.ok, true);
      assert.equal(preview.matched, true);
      assert.equal(preview.requestedPercent, 2);
      assert.equal(preview.effectivePercent, 5);
      assert.equal(preview.clamped, true);

      const setRes = await plugin.actions.setBrightness({ percent: 70 }, mock.ctx);
      assert.equal(setRes.ok, true);
      assert.equal(setRes.percent, 70);
      assert.equal(setRes.updatedCount, 2);
      assertNoSecretFieldNames(setRes);

      const tog = plugin.actions.toggleEnabled({ enabled: false }, mock.ctx);
      assert.equal(tog.ok, true);
      assert.equal(tog.enabled, false);
    } finally {
      rimraf(dir);
    }
  });
});
