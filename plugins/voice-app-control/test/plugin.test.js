'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const M = require('../../../_marust');
const { createRegistry } = require(M.at('host/layer1/plugin-registry'));
const { buildFeatureList, findFeature } = require(M.at('host/layer1/features'));
const { handlePanelCall } = require(M.at('host/layer1/panel-messages'));
const { createApi } = require(M.at('host/layer1/api'));
const { createEventBus } = require(M.at('host/core/event-bus'));
const { CORE_NAMESPACES } = require(M.at('host/layer1/plugin-api-check'));
const { ACTION_RE, containsSecretWord } = require(M.at('host/layer1/plugin-surface'));

const PLUGIN_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(PLUGIN_DIR, 'manifest.json');
const INDEX_PATH = path.join(PLUGIN_DIR, 'index.js');

const EXPECTED_READ_ACTIONS = [
  'getState',
  'listCommands',
  'matchPreview',
  'getLogs',
  'detectRunning',
];
const EXPECTED_WRITE_ACTIONS = [
  'saveCommands',
  'upsertCommand',
  'deleteCommand',
  'toggleEnabled',
  'testCommand',
  'importCsv',
];
const ALL_EXPECTED_ACTIONS = [...EXPECTED_READ_ACTIONS, ...EXPECTED_WRITE_ACTIONS];

function makeTempDir(prefix = 'vac-plugin-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rimraf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    // Best-effort cleanup in tests
  }
}

function makeSampleCommand(overrides = {}) {
  return {
    id: 'cmd-ivcam-start',
    name: 'キッチンカメラ起動',
    enabled: true,
    phrases: ['キッチンカメラ付けて'],
    actionType: 'app_start',
    target: {
      kind: 'exe',
      path: 'D:\\Apps\\iVCam\\iVCam.exe',
      args: [],
      workingDir: '',
      processName: 'iVCam',
      appId: '',
    },
    options: {
      skipIfRunning: true,
      stopWaitMs: 3000,
    },
    ...overrides,
  };
}

function makeMediaCommand(overrides = {}) {
  return {
    id: 'cmd-mm-play',
    name: 'MediaMonkey 再生',
    enabled: true,
    phrases: ['MediaMonkey再生', 'メディアモンキー再生'],
    actionType: 'media_play',
    target: {
      kind: 'media_app',
      path: '',
      args: [],
      workingDir: '',
      processName: 'MediaMonkey',
      appId: 'MediaMonkey.exe',
    },
    options: {
      skipIfRunning: true,
      stopWaitMs: 3000,
    },
    ...overrides,
  };
}

function createMockCtx({
  dataDir,
  pluginDir = dataDir,
  mode = 'live',
  now = () => Date.now(),
} = {}) {
  let currentMode = mode;
  const published = [];
  const logs = [];
  const manifest = fs.existsSync(MANIFEST_PATH)
    ? JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'))
    : { id: 'voice-app-control', needs: ['storage', 'events.emit', 'logger'] };

  return {
    ctx: {
      id: 'voice-app-control',
      pluginDir,
      manifest,
      dataDir,
      logger(level, message) {
        logs.push({ level, message, at: now() });
      },
      redact(text) {
        return String(text || '').replace(
          /\b(token|password|secret|cookie|api_key)\s*=\s*\S+/gi,
          '$1=***'
        );
      },
      events: {
        NAMES: {
          PLUGIN_DATA_CHANGED: 'plugin.dataChanged',
        },
      },
      mode() {
        return currentMode;
      },
      bus: {
        publish(name, payload, info) {
          published.push({ name, payload, info });
          return 1;
        },
      },
    },
    setMode(next) {
      currentMode = next;
    },
    published,
    logs,
  };
}

function createFakeExecutor() {
  const executed = [];
  const detectCalls = [];
  let nextExecuteResult = { ok: true, status: 'started', code: 'started', message: '起動しました' };
  let nextDetectResult = {
    ok: true,
    byCommandId: {},
    smtcSessions: [{ appId: 'MediaMonkey.exe', status: 'Paused' }],
  };

  return {
    executed,
    detectCalls,
    setExecuteResult(res) {
      nextExecuteResult = res;
    },
    setDetectResult(res) {
      nextDetectResult = res;
    },
    async execute(command) {
      executed.push(structuredClone(command));
      return typeof nextExecuteResult === 'function'
        ? nextExecuteResult(command)
        : structuredClone(nextExecuteResult);
    },
    async detectStatus(commands) {
      detectCalls.push(structuredClone(commands));
      return typeof nextDetectResult === 'function'
        ? nextDetectResult(commands)
        : structuredClone(nextDetectResult);
    },
  };
}

function flushMicrotasksAndImmediates() {
  return new Promise((resolve) => setImmediate(resolve));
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
      `Secret-like field name "${key}" found at ${trail}`
    );
    assertNoSecretFieldNames(value[key], `${trail}.${key}`);
  }
}

describe('voice-app-control manifest.json & module export contracts', () => {
  it('manifest.json satisfies Marust v2 specification (§5.2) and security rules', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.id, 'voice-app-control');
    assert.equal(manifest.name, '音声アプリ操作');
    assert.equal(manifest.version, '0.1.0');
    assert.equal(manifest.category, 'tool');
    assert.equal(manifest.tier, 'advanced');
    assert.equal(manifest.runtime, 'inproc');
    assert.equal(manifest.main, 'index.js');
    assert.equal(manifest.kind, 'ui');
    assert.equal(manifest.audience, 'public');
    assert.equal(manifest.stability, 'beta');
    assert.equal(manifest.defaultMode, 'legacy');
    assert.equal(manifest.coreApi, 2);

    assert.deepEqual(manifest.feature, {
      label: '音声アプリ操作',
      hint: 'ゆかコネ等の音声認識で、PCアプリの起動・終了や音楽プレイヤーの再生・一時停止を操作します。',
      level: 'advanced',
      activation: 'live',
      group: 'voice',
      order: 65,
      openPanel: 'plugin:voice-app-control:main',
    });

    assert.deepEqual(manifest.provides, ['ui.panel@1']);
    assert.deepEqual(manifest.requires, []);
    assert.deepEqual(manifest.subscribes, ['plugin.dataChanged']);
    assert.deepEqual(manifest.needs, ['storage', 'events.emit', 'logger']);

    assert.equal(manifest.secrets, undefined);
    assert.equal(manifest.api, undefined);

    const actionNames = Object.keys(manifest.actions);
    assert.deepEqual([...actionNames].sort(), [...ALL_EXPECTED_ACTIONS].sort());
    for (const name of EXPECTED_READ_ACTIONS) {
      assert.match(name, ACTION_RE);
      assert.equal(manifest.actions[name], 'read');
    }
    for (const name of EXPECTED_WRITE_ACTIONS) {
      assert.match(name, ACTION_RE);
      assert.equal(manifest.actions[name], 'write');
    }

    assert.equal(Array.isArray(manifest.panels), true);
    assert.equal(manifest.panels.length, 1);
    const panel = manifest.panels[0];
    assert.equal(panel.name, 'main');
    assert.equal(panel.file, 'ui/panel.html');
    assert.equal(panel.menu.key, 'voice-app-control');
    assert.ok(panel.menu.key.length <= 25);
    assert.equal(panel.menu.in, 'tools');
    assert.equal(panel.menu.min, 'advanced');

    assert.equal(CORE_NAMESPACES.includes(manifest.id), false);
  });

  it('index.js exports Marust lifecycle, onEvent, health, all 11 actions, and createPlugin', () => {
    const plugin = require('..');
    for (const method of ['load', 'start', 'stop', 'destroy', 'health', 'onEvent', 'createPlugin']) {
      assert.equal(typeof plugin[method], 'function', `Expected export ${method}`);
    }
    assert.ok(plugin.actions && typeof plugin.actions === 'object');
    assert.deepEqual(
      Object.keys(plugin.actions).sort(),
      [...ALL_EXPECTED_ACTIONS].sort()
    );
    for (const actionName of ALL_EXPECTED_ACTIONS) {
      assert.equal(typeof plugin.actions[actionName], 'function');
    }

    const indexSrc = fs.readFileSync(INDEX_PATH, 'utf8');
    const manifestSrc = fs.readFileSync(MANIFEST_PATH, 'utf8');
    for (const src of [indexSrc, manifestSrc]) {
      assert.equal(/[A-Za-z]:\\scripts/i.test(src), false);
      assert.equal(/[A-Za-z]:\\Users/i.test(src), false);
    }
  });
});

describe('voice-app-control onEvent behavior, modes, dedupe & logging', () => {
  it('ignores non-voice-inlet sources, wrong topics, and non-string text', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      const executor = createFakeExecutor();
      const plugin = createPlugin({ executor });
      const { ctx, published } = createMockCtx({ dataDir: tmp, mode: 'live' });
      plugin.load(ctx);
      plugin.start(ctx);
      plugin.actions.upsertCommand(makeSampleCommand());
      published.length = 0;

      // Spoofed or unrelated events
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'キッチンカメラ付けて', utteranceId: 'u-spoof' },
        { source: 'evil-plugin' }
      );
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'キッチンカメラ付けて', utteranceId: 'u-nometa' },
        null
      );
      plugin.onEvent(
        'other.event',
        { topic: 'voice.utterance', text: 'キッチンカメラ付けて' },
        { source: 'voice-inlet' }
      );
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.command', text: 'キッチンカメラ付けて' },
        { source: 'voice-inlet' }
      );
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 12345 },
        { source: 'voice-inlet' }
      );

      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 0);
      assert.equal(plugin.actions.getLogs().logs.length, 0);
      assert.equal(published.length, 0);
      assert.equal(plugin.actions.getState().lastVoiceAt, null);
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });

  it('does nothing in legacy mode, dry-runs in shadow mode, and executes in live mode only when enabled', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      let currentNow = 1_700_000_000_000;
      const executor = createFakeExecutor();
      const plugin = createPlugin({ executor, now: () => currentNow });
      const { ctx, setMode, published } = createMockCtx({
        dataDir: tmp,
        mode: 'legacy',
        now: () => currentNow,
      });

      plugin.load(ctx);
      plugin.start(ctx);
      plugin.actions.upsertCommand(makeSampleCommand());
      published.length = 0;

      // 1. legacy mode: completely ignored
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-legacy',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 0);
      assert.equal(plugin.actions.getLogs().logs.length, 0);
      assert.equal(published.length, 0);

      // 2. shadow mode: matches & logs dry-run without calling executor.execute
      setMode('shadow');
      currentNow += 5000;
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けてください',
          utteranceId: 'u-shadow',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 0);
      const shadowLogs = plugin.actions.getLogs().logs;
      assert.equal(shadowLogs.length, 1);
      assert.equal(shadowLogs[0].outcome, 'dry-run');
      assert.equal(shadowLogs[0].commandId, 'cmd-ivcam-start');
      assert.equal(shadowLogs[0].actionType, 'app_start');
      assert.equal(published.length, 1);
      assert.equal(published[0].name, 'plugin.dataChanged');
      assert.equal(published[0].payload.topic, 'voiceAppControl.updated');
      assert.equal(published[0].payload.kind, 'logs');

      // 3. live mode with global enabled=false: does not execute
      setMode('live');
      plugin.actions.toggleEnabled({ enabled: false });
      currentNow += 5000;
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-disabled',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 0);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'disabled');

      // 4. live mode with enabled=true: executes once and emits voiceAppControl.updated (kind=execution)
      plugin.actions.toggleEnabled({ enabled: true });
      published.length = 0;
      currentNow += 5000;
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-live',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 1);
      assert.equal(executor.executed[0].id, 'cmd-ivcam-start');
      const liveLogs = plugin.actions.getLogs().logs;
      assert.equal(liveLogs[0].outcome, 'executed');
      assert.equal(liveLogs[0].status, 'started');
      assert.equal(published.length, 1);
      assert.equal(published[0].payload.topic, 'voiceAppControl.updated');
      assert.equal(published[0].payload.kind, 'execution');
      assert.ok(plugin.actions.getState().lastVoiceAt);

      // 5. no-match emits kind=logs so panel skips detectRunning
      published.length = 0;
      currentNow += 5000;
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'まったく関係ない雑談です',
          utteranceId: 'u-nomatch',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 1);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'no-match');
      assert.equal(published.length, 1);
      assert.equal(published[0].payload.kind, 'logs');
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });

  it('enforces utteranceId dedupe, 3s cooldown, 30s expiration, and 50-entry log cap without secret words', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      let currentNow = 1_700_000_000_000;
      const executor = createFakeExecutor();
      const plugin = createPlugin({ executor, now: () => currentNow });
      const { ctx } = createMockCtx({
        dataDir: tmp,
        mode: 'live',
        now: () => currentNow,
      });

      plugin.load(ctx);
      plugin.start(ctx);
      plugin.actions.upsertCommand(makeSampleCommand());

      // Expired (> 30s)
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-old',
          receivedAt: new Date(currentNow - 31_000).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 0);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'expired');

      // Valid utterance executes
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-dup',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 1);

      // Duplicate utteranceId even after cooldown time
      currentNow += 4000;
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-dup',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 1);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'duplicate-id');

      // New utterance triggers cooldown within 3s
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-cool-1',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 2);

      currentNow += 1500;
      plugin.onEvent(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'キッチンカメラ付けて',
          utteranceId: 'u-cool-2',
          receivedAt: new Date(currentNow).toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 2);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'cooldown');

      // Cap at 50 logs and verify no secret words in keys
      for (let i = 0; i < 60; i += 1) {
        currentNow += 5000;
        plugin.onEvent(
          'plugin.dataChanged',
          {
            topic: 'voice.utterance',
            text: `雑談その${i}`,
            utteranceId: `u-chat-${i}`,
            receivedAt: new Date(currentNow).toISOString(),
          },
          { source: 'voice-inlet' }
        );
      }
      await flushMicrotasksAndImmediates();
      const { logs } = plugin.actions.getLogs();
      assert.equal(logs.length, 50);
      assertNoSecretFieldNames(logs, 'logs');
      assertNoSecretFieldNames(plugin.actions.getState(), 'state');
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });

  it('returns synchronously without blocking on slow execution and cancels queued tasks on destroy()', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      let releaseFirst;
      const firstGate = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      const executed = [];
      const slowExecutor = {
        async execute(cmd) {
          executed.push(cmd.id);
          if (executed.length === 1) {
            await firstGate;
          }
          return { ok: true, status: 'started', code: 'started', message: 'ok' };
        },
        async detectStatus() {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        },
      };

      const plugin = createPlugin({ executor: slowExecutor, now: () => 1_700_000_000_000 });
      const { ctx, published } = createMockCtx({ dataDir: tmp, mode: 'live' });
      plugin.load(ctx);
      plugin.start(ctx);
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-1', phrases: ['一つ目起動'] }));
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-2', phrases: ['二つ目起動'] }));
      published.length = 0;

      const ret = plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '一つ目起動', utteranceId: 'u-slow-1' },
        { source: 'voice-inlet' }
      );
      assert.equal(ret, undefined);

      // Enqueue a second item behind the in-flight item, then destroy before release
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '二つ目起動', utteranceId: 'u-slow-2' },
        { source: 'voice-inlet' }
      );

      await flushMicrotasksAndImmediates();
      assert.deepEqual(executed, ['cmd-1']);

      plugin.destroy(ctx);
      releaseFirst();
      await flushMicrotasksAndImmediates();

      // Second queued task must not run after destroy, and in-flight task must not publish after destroy
      assert.deepEqual(executed, ['cmd-1']);
      assert.equal(published.length, 0);
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });

  it('serializes testCommand onto executionQueue with concurrent voice onEvent (no overlapping executor.execute calls)', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      let inFlight = 0;
      let maxConcurrent = 0;
      const timeline = [];
      const gates = {};

      const gatedExecutor = {
        async execute(cmd) {
          inFlight += 1;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
          timeline.push(`start:${cmd.id}`);
          await new Promise((resolve) => {
            gates[cmd.id] = resolve;
          });
          timeline.push(`end:${cmd.id}`);
          inFlight -= 1;
          return { ok: true, status: 'started', code: 'started', message: `${cmd.id} ok` };
        },
        async detectStatus() {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        },
      };

      const plugin = createPlugin({ executor: gatedExecutor, now: () => 1_700_000_000_000 });
      const { ctx, published } = createMockCtx({ dataDir: tmp, mode: 'live' });
      plugin.load(ctx);
      plugin.start(ctx);
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-voice', phrases: ['音声一つ目'] }));
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-manual', phrases: ['手動二つ目'] }));
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-voice-2', phrases: ['音声三つ目'] }));
      published.length = 0;

      // 1. Voice event starts cmd-voice
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '音声一つ目', utteranceId: 'u-seq-1' },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.deepEqual(timeline, ['start:cmd-voice']);
      assert.equal(inFlight, 1);

      // 2. Concurrent testCommand and second voice event must wait behind cmd-voice
      const testPromise = plugin.actions.testCommand({ id: 'cmd-manual' });
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '音声三つ目', utteranceId: 'u-seq-2' },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.deepEqual(timeline, ['start:cmd-voice'], 'testCommand and second utterance must not overlap first execution');
      assert.equal(maxConcurrent, 1);

      // 3. Release cmd-voice -> cmd-manual testCommand runs next
      gates['cmd-voice']();
      await flushMicrotasksAndImmediates();
      assert.deepEqual(timeline, ['start:cmd-voice', 'end:cmd-voice', 'start:cmd-manual']);
      assert.equal(maxConcurrent, 1);

      // 4. Release cmd-manual -> testPromise resolves and cmd-voice-2 runs last
      gates['cmd-manual']();
      const testRes = await testPromise;
      assert.equal(testRes.ok, true);
      assert.equal(testRes.command.id, 'cmd-manual');

      await flushMicrotasksAndImmediates();
      assert.deepEqual(timeline, [
        'start:cmd-voice',
        'end:cmd-voice',
        'start:cmd-manual',
        'end:cmd-manual',
        'start:cmd-voice-2',
      ]);
      gates['cmd-voice-2']();
      await flushMicrotasksAndImmediates();

      assert.equal(maxConcurrent, 1);
      assert.deepEqual(timeline, [
        'start:cmd-voice',
        'end:cmd-voice',
        'start:cmd-manual',
        'end:cmd-manual',
        'start:cmd-voice-2',
        'end:cmd-voice-2',
      ]);
      assert.equal(plugin.actions.getLogs().logs.length, 3);
      assert.equal(published.filter((e) => e.payload.kind === 'test').length, 1);
      assert.equal(published.filter((e) => e.payload.kind === 'execution').length, 2);
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });

  it('lifecycleGen guard cancels stale post-await logging/events when destroy() + re-load() occur mid-execution', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      const gates = [];
      const executed = [];
      const gatedExecutor = {
        async execute(cmd) {
          executed.push(cmd.id);
          await new Promise((resolve) => {
            gates.push(resolve);
          });
          return { ok: true, status: 'started', code: 'started', message: 'ok' };
        },
        async detectStatus() {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        },
      };

      const plugin = createPlugin({ executor: gatedExecutor, now: () => 1_700_000_000_000 });

      // Part A: in-flight voice execution + queued testCommand interrupted by destroy() + load(ctx2)
      const mock1 = createMockCtx({ dataDir: tmp, mode: 'live' });
      plugin.load(mock1.ctx);
      plugin.start(mock1.ctx);
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-gen1-a', phrases: ['世代一A'] }));
      plugin.actions.upsertCommand(makeSampleCommand({ id: 'cmd-gen1-b', phrases: ['世代一B'] }));
      mock1.published.length = 0;

      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: '世代一A', utteranceId: 'u-gen1' },
        { source: 'voice-inlet' }
      );
      const queuedTest = plugin.actions.testCommand({ id: 'cmd-gen1-b' });
      await flushMicrotasksAndImmediates();
      assert.deepEqual(executed, ['cmd-gen1-a']);

      // Destroy then immediately re-load into ctx2 while cmd-gen1-a is still awaiting
      plugin.destroy(mock1.ctx);
      const mock2 = createMockCtx({ dataDir: tmp, mode: 'live' });
      plugin.load(mock2.ctx);
      plugin.start(mock2.ctx);

      // Release stale cmd-gen1-a
      gates.shift()();
      const queuedTestRes = await queuedTest;
      await flushMicrotasksAndImmediates();

      assert.deepEqual(executed, ['cmd-gen1-a'], 'queued cmd-gen1-b from prior generation must not execute');
      assert.deepEqual(queuedTestRes, { ok: false, error: 'plugin-destroyed' });
      assert.equal(mock1.published.length, 0);
      assert.equal(mock2.published.length, 0, 'stale execution must not publish onto reloaded ctx2');
      assert.equal(plugin.actions.getLogs().logs.length, 0, 'stale execution must not write logs to reloaded instance');
      assert.equal(plugin.actions.getState().lastExecutionAt, null);

      // Part B: in-flight testCommand directly interrupted by destroy() + load(ctx3)
      const directTest = plugin.actions.testCommand({ id: 'cmd-gen1-b' });
      await flushMicrotasksAndImmediates();
      assert.deepEqual(executed, ['cmd-gen1-a', 'cmd-gen1-b']);

      plugin.destroy(mock2.ctx);
      const mock3 = createMockCtx({ dataDir: tmp, mode: 'live' });
      plugin.load(mock3.ctx);
      plugin.start(mock3.ctx);

      gates.shift()();
      const directTestRes = await directTest;
      await flushMicrotasksAndImmediates();

      assert.deepEqual(directTestRes, { ok: false, error: 'plugin-destroyed' });
      assert.equal(mock2.published.length, 0);
      assert.equal(mock3.published.length, 0, 'stale testCommand must not publish onto reloaded ctx3');
      assert.equal(plugin.actions.getLogs().logs.length, 0, 'stale testCommand must not log to reloaded instance');
      assert.equal(plugin.actions.getState().lastExecutionAt, null);
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });
});

describe('voice-app-control all 11 actions & lifecycle', () => {
  it('supports all 11 actions including saveCommands deduper sync, shadow testCommand, and importCsv', async () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      let currentNow = 1_700_000_000_000;
      const executor = createFakeExecutor();
      const plugin = createPlugin({ executor, now: () => currentNow });
      const { ctx, setMode, published } = createMockCtx({
        dataDir: tmp,
        mode: 'shadow',
        now: () => currentNow,
      });

      plugin.load(ctx);
      plugin.start(ctx);

      // 1. getState
      const st0 = plugin.actions.getState();
      assert.equal(st0.ok, true);
      assert.equal(st0.mode, 'shadow');
      assert.equal(st0.enabled, true);
      assert.equal(st0.commandCount, 0);
      assert.equal(st0.loadError, '');

      // 2. upsertCommand
      const up1 = plugin.actions.upsertCommand({ command: makeSampleCommand() });
      assert.equal(up1.ok, true);
      assert.equal(up1.command.id, 'cmd-ivcam-start');
      const up2 = plugin.actions.upsertCommand(makeMediaCommand());
      assert.equal(up2.ok, true);

      // Reject dangerous command
      const badUp = plugin.actions.upsertCommand(
        makeSampleCommand({
          id: 'cmd-bad',
          target: { kind: 'url', path: 'file:///C:/Windows/win.ini' },
        })
      );
      assert.equal(badUp.ok, false);

      // 3. listCommands
      const listRes = plugin.actions.listCommands();
      assert.equal(listRes.ok, true);
      assert.equal(listRes.commands.length, 2);

      // 4. matchPreview (non-executing)
      const prev1 = plugin.actions.matchPreview({ text: 'メディアモンキーをさいせいして' });
      assert.equal(prev1.ok, true);
      assert.equal(prev1.matched, true);
      assert.equal(prev1.match.commandId, 'cmd-mm-play');
      assert.equal(executor.executed.length, 0);

      const prev2 = plugin.actions.matchPreview({ text: '関係ない話題' });
      assert.equal(prev2.ok, true);
      assert.equal(prev2.matched, false);
      assert.equal(prev2.match, null);

      // 5. detectRunning
      executor.setDetectResult({
        ok: true,
        byCommandId: {
          'cmd-ivcam-start': { running: true, smtcStatus: null, smtcFound: false },
          'cmd-mm-play': { running: true, smtcStatus: 'Playing', smtcFound: true },
        },
        smtcSessions: [{ appId: 'MediaMonkey.exe', status: 'Playing' }],
      });
      const det = await plugin.actions.detectRunning();
      assert.equal(det.ok, true);
      assert.equal(det.byCommandId['cmd-mm-play'].smtcStatus, 'Playing');
      assert.equal(executor.detectCalls.length, 1);

      // 6. testCommand executes even in shadow mode (allowlisted by id)
      published.length = 0;
      const testRes = await plugin.actions.testCommand({ id: 'cmd-mm-play' });
      assert.equal(testRes.ok, true);
      assert.equal(executor.executed.length, 1);
      assert.equal(executor.executed[0].id, 'cmd-mm-play');
      assert.equal(published.some((e) => e.payload.topic === 'voiceAppControl.updated'), true);

      const badTest = await plugin.actions.testCommand({ id: 'non-existent' });
      assert.equal(badTest.ok, false);
      assert.equal(executor.executed.length, 1);

      // testCommand failure propagation
      executor.setExecuteResult({
        ok: false,
        status: 'player-not-running',
        code: 'player-not-running',
        message: 'プレイヤーが起動していません',
      });
      const failTest = await plugin.actions.testCommand({ id: 'cmd-mm-play' });
      assert.equal(failTest.ok, false);
      assert.equal(failTest.status, 'player-not-running');
      assert.equal(plugin.actions.getLogs({ limit: 1 }).logs[0].outcome, 'failed');
      executor.setExecuteResult({ ok: true, status: 'started', code: 'started', message: '起動しました' });

      // 7. getLogs
      const logsRes = plugin.actions.getLogs({ limit: 5 });
      assert.equal(logsRes.ok, true);
      assert.equal(logsRes.logs.length, 2);
      assert.equal(logsRes.logs[0].source, 'manual-test');

      // 8. toggleEnabled (global explicit, flip, and per-command)
      const togOff = plugin.actions.toggleEnabled({ enabled: false });
      assert.equal(togOff.ok, true);
      assert.equal(togOff.enabled, false);
      assert.equal(plugin.actions.getState().enabled, false);
      const togFlip = plugin.actions.toggleEnabled({});
      assert.equal(togFlip.ok, true);
      assert.equal(togFlip.enabled, true);
      const togCmd = plugin.actions.toggleEnabled({ id: 'cmd-ivcam-start', enabled: false });
      assert.equal(togCmd.ok, true);
      assert.equal(togCmd.command.enabled, false);
      assert.equal(
        plugin.actions.listCommands().commands.find((c) => c.id === 'cmd-ivcam-start').enabled,
        false
      );

      // 9. saveCommands syncs deduper.setOptions (dedupeSec -> 1.0s)
      setMode('live');
      const saveRes = plugin.actions.saveCommands({
        enabled: true,
        dedupeSec: 1.0,
        maxUtteranceAgeSec: 15,
        commands: [makeSampleCommand()],
      });
      assert.equal(saveRes.ok, true);
      assert.equal(plugin.actions.getState().dedupeSec, 1.0);

      executor.executed.length = 0;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'キッチンカメラ付けて', utteranceId: 'u-d1', receivedAt: new Date(currentNow).toISOString() },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 1);

      // After 1.2s (> new 1.0s dedupeSec, < default 3.0s) should execute!
      currentNow += 1200;
      plugin.onEvent(
        'plugin.dataChanged',
        { topic: 'voice.utterance', text: 'キッチンカメラ付けて', utteranceId: 'u-d2', receivedAt: new Date(currentNow).toISOString() },
        { source: 'voice-inlet' }
      );
      await flushMicrotasksAndImmediates();
      assert.equal(executor.executed.length, 2);

      // 10. importCsv (text & filePath)
      const csvImportText = plugin.actions.importCsv({
        text: 'キッチンカメラ消して,stop,iVCam\nブラウザ開いて,start,https://example.com/app\n',
      });
      assert.equal(csvImportText.ok, true);
      assert.equal(csvImportText.addedCommands, 2);

      const csvPath = path.join(tmp, 'extra.csv');
      fs.writeFileSync(csvPath, '別名で開く,start,https://example.com/app\n', 'utf8');
      const csvImportFile = plugin.actions.importCsv({ filePath: csvPath });
      assert.equal(csvImportFile.ok, true);
      assert.equal(csvImportFile.addedPhrases, 1);

      // 11. deleteCommand
      const delRes = plugin.actions.deleteCommand({ id: 'cmd-ivcam-start' });
      assert.equal(delRes.ok, true);
      assert.equal(
        plugin.actions.listCommands().commands.some((c) => c.id === 'cmd-ivcam-start'),
        false
      );

      // destroy cleans up without throwing
      plugin.stop(ctx);
      plugin.destroy(ctx);
      assert.equal(plugin.health().ok, false);
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });

  it('surfaces loadError in getState when commands.json is corrupt without overwriting backup', () => {
    const { createPlugin } = require('..');
    const tmp = makeTempDir();
    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;
    try {
      fs.writeFileSync(path.join(tmp, 'commands.json'), '{broken json', 'utf8');
      const plugin = createPlugin({ executor: createFakeExecutor(), now: () => 1700000000123 });
      const { ctx } = createMockCtx({ dataDir: tmp, mode: 'legacy' });
      plugin.load(ctx);
      const st = plugin.actions.getState();
      assert.equal(st.ok, true);
      assert.ok(st.loadError.length > 0);
      assert.equal(st.commandCount, 0);
      assert.equal(fs.existsSync(path.join(tmp, 'commands.json.corrupt-1700000000123')), true);
    } finally {
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(tmp);
    }
  });
});

describe('Stage A: isolated Marust host integration (createRegistry, buildFeatureList, handlePanelCall)', () => {
  async function stopAll(registry) {
    for (const rec of registry.getRunning()) {
      try {
        if (rec.instance && typeof rec.instance.stop === 'function') await rec.instance.stop(rec.ctx);
      } catch (_) {}
      try {
        if (rec.instance && typeof rec.instance.destroy === 'function') await rec.instance.destroy(rec.ctx);
      } catch (_) {}
    }
  }

  it('respects tier: advanced, defaultMode: legacy, feature list, action permissions, bus events, and reload', async () => {
    const stateDir = makeTempDir('vac-stageA-state-');
    const emptyBuiltin = path.join(stateDir, 'empty-builtin');
    const emptyAuthor = path.join(stateDir, 'empty-author');
    fs.mkdirSync(emptyBuiltin, { recursive: true });
    fs.mkdirSync(emptyAuthor, { recursive: true });

    const prevRoot = process.env.SCRIPTS_ROOT;
    delete process.env.SCRIPTS_ROOT;

    // Pre-seed empty commands.json in temp STATE_DIR so Stage A never traverses above the worktree for CSV
    const vacDataDir = path.join(stateDir, 'data', 'marust', 'plugins', 'voice-app-control');
    fs.mkdirSync(vacDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(vacDataDir, 'commands.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        dedupeSec: 3.0,
        maxUtteranceAgeSec: 30,
        importedCsvPaths: [],
        commands: [],
      }),
      'utf8'
    );

    const communityRoot = path.resolve(PLUGIN_DIR, '..');
    let currentMode = 'legacy';
    let currentTier = 'standard';

    let registry = null;
    try {
      // 1. Standard tier should NOT load voice-app-control (tier: advanced)
      const busStd = createEventBus({ logger() {} });
      const regStd = createRegistry({
        core: { STATE_DIR: stateDir },
        appRoot: M.root,
        builtinRoot: emptyBuiltin,
        communityRoot,
        authorRoot: emptyAuthor,
        externalRoot: path.join(stateDir, 'ext'),
        bus: busStd,
        modeFor: () => 'legacy',
        tierFor: () => currentTier,
        devModeFor: () => true,
        logger() {},
      });
      const stdRows = await regStd.loadAll();
      const stdVac = stdRows.find((r) => r.id === 'voice-app-control');
      assert.ok(stdVac);
      assert.equal(stdVac.tier, 'advanced');
      assert.equal(stdVac.community, true);
      assert.equal(stdVac.status, 'accepted');
      assert.equal(stdVac.reason, 'tier-not-loaded');
      await stopAll(regStd);

      // 2. Advanced tier loads voice-app-control in defaultMode: legacy
      currentTier = 'advanced';
      const bus = createEventBus({ logger() {} });
      const busEvents = [];
      bus.subscribe('plugin.dataChanged', (name, payload, meta) => {
        busEvents.push({ name, payload, meta });
      });

      registry = createRegistry({
        core: { STATE_DIR: stateDir },
        appRoot: M.root,
        builtinRoot: emptyBuiltin,
        communityRoot,
        authorRoot: emptyAuthor,
        externalRoot: path.join(stateDir, 'ext'),
        bus,
        modeFor: (id) => (id === 'voice-app-control' ? currentMode : 'legacy'),
        tierFor: () => currentTier,
        devModeFor: () => true,
        logger() {},
      });

      const rows = await registry.loadAll();
      const vacRow = rows.find((r) => r.id === 'voice-app-control');
      assert.ok(vacRow);
      assert.equal(vacRow.status, 'running');
      assert.equal(vacRow.manifest.defaultMode, 'legacy');

      const api = createApi({ registry, bus });
      registry.attachApi(api);

      // Legacy mode: buildFeatureList shows off, voice.utterance does nothing
      const legacyFeatures = buildFeatureList({
        rows: rows.map((r) => ({
          id: r.id,
          visible: true,
          mode: r.id === 'voice-app-control' ? currentMode : 'legacy',
          feature: r.manifest && r.manifest.feature,
          category: r.manifest && r.manifest.category,
          tags: r.manifest && r.manifest.tags,
        })),
      });
      const legacyFeature = findFeature(legacyFeatures, 'voice-app-control');
      assert.ok(legacyFeature);
      assert.equal(legacyFeature.on, false);
      assert.equal(legacyFeature.mode, 'legacy');
      assert.equal(legacyFeature.level, 'advanced');
      assert.equal(legacyFeature.openPanel, 'plugin:voice-app-control:main');

      bus.publish(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'テストを開く',
          utteranceId: 'stage-a-legacy',
          receivedAt: new Date().toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await bus.flush();
      await flushMicrotasksAndImmediates();

      const legacyState = await api.call('plugin.voice-app-control.getState', {}, {
        clientId: 'panel',
        kind: 'window',
        permissions: ['read'],
      });
      assert.equal(legacyState.ok, true);
      assert.equal(legacyState.mode, 'legacy');
      assert.equal(legacyState.lastVoiceAt, null);

      // 3. Switch to live mode and verify all 11 actions & handlePanelCall permissions
      currentMode = 'live';
      for (const actionName of ALL_EXPECTED_ACTIONS) {
        assert.equal(
          api.methods.includes(`plugin.voice-app-control.${actionName}`),
          true,
          `Missing registered action plugin.voice-app-control.${actionName}`
        );
      }

      const liveFeatures = buildFeatureList({
        rows: rows.map((r) => ({
          id: r.id,
          visible: true,
          mode: r.id === 'voice-app-control' ? currentMode : 'legacy',
          feature: r.manifest && r.manifest.feature,
          category: r.manifest && r.manifest.category,
          tags: r.manifest && r.manifest.tags,
        })),
      });
      assert.equal(findFeature(liveFeatures, 'voice-app-control').on, true);
      assert.equal(findFeature(liveFeatures, 'voice-app-control').mode, 'live');

      // handlePanelCall allow own read & write, deny cross-plugin & core write
      const ownReadCall = handlePanelCall(
        'voice-app-control',
        { type: 'marust:call', id: 1, method: 'plugin.voice-app-control.getState', params: {} },
        api.permissionFor
      );
      assert.equal(ownReadCall.ok, true);

      const ownWriteCall = handlePanelCall(
        'voice-app-control',
        {
          type: 'marust:call',
          id: 2,
          method: 'plugin.voice-app-control.upsertCommand',
          params: {
            command: {
              id: 'cmd-stage-a',
              name: '安全なURL',
              enabled: false,
              phrases: ['ステージAを開く'],
              actionType: 'app_start',
              target: { kind: 'url', path: 'https://example.com/stage-a' },
            },
          },
        },
        api.permissionFor
      );
      assert.equal(ownWriteCall.ok, true);

      const foreignCall = handlePanelCall(
        'voice-app-control',
        { type: 'marust:call', id: 3, method: 'plugin.timer.getState', params: {} },
        api.permissionFor
      );
      assert.equal(foreignCall.ok, false);
      assert.equal(foreignCall.error, 'forbidden');

      const coreWriteCall = handlePanelCall(
        'voice-app-control',
        { type: 'marust:call', id: 4, method: 'modes.set', params: { id: 'voice-app-control', mode: 'live' } },
        api.permissionFor
      );
      assert.equal(coreWriteCall.ok, false);
      assert.equal(coreWriteCall.error, 'forbidden');

      // api.call enforces read vs write permissions
      const readClient = { clientId: 'panel-read', kind: 'browser', permissions: ['read'] };
      const writeClient = { clientId: 'panel-write', kind: 'window', permissions: ['read', 'write'] };

      assert.equal(
        (await api.call(ownWriteCall.call.method, ownWriteCall.call.params, readClient)).error,
        'forbidden'
      );
      const upsertOut = await api.call(ownWriteCall.call.method, ownWriteCall.call.params, writeClient);
      assert.equal(upsertOut.ok, true);
      assert.equal(upsertOut.command.id, 'cmd-stage-a');

      // Safe live-mode voice.utterance: global toggle disabled -> logs 'disabled', no real spawn
      await api.call('plugin.voice-app-control.toggleEnabled', { enabled: false }, writeClient);
      // Enable the command so matcher finds it, while global enabled is false
      await api.call(
        'plugin.voice-app-control.upsertCommand',
        {
          command: {
            id: 'cmd-stage-a',
            name: '安全なURL',
            enabled: true,
            phrases: ['ステージAを開く'],
            actionType: 'app_start',
            target: { kind: 'url', path: 'https://example.com/stage-a' },
          },
        },
        writeClient
      );
      busEvents.length = 0;

      bus.publish(
        'plugin.dataChanged',
        {
          topic: 'voice.utterance',
          text: 'ステージAを開く',
          utteranceId: 'stage-a-live-disabled',
          receivedAt: new Date().toISOString(),
        },
        { source: 'voice-inlet' }
      );
      await bus.flush();
      await flushMicrotasksAndImmediates();
      await bus.flush();

      const liveLogs = await api.call('plugin.voice-app-control.getLogs', {}, readClient);
      assert.equal(liveLogs.ok, true);
      assert.equal(liveLogs.logs[0].outcome, 'disabled');
      assert.equal(
        busEvents.some(
          (e) =>
            e.meta &&
            e.meta.source === 'voice-app-control' &&
            e.payload &&
            e.payload.topic === 'voiceAppControl.updated'
        ),
        true
      );

      // 4. Reload cleanly swaps instance (destroy + stop + load + start) and preserves persisted data
      const reloadRes = await registry.reload('voice-app-control');
      assert.equal(reloadRes.result, 'ok');
      assert.equal(reloadRes.message, 'running');

      const afterReload = await api.call('plugin.voice-app-control.listCommands', {}, readClient);
      assert.equal(afterReload.ok, true);
      assert.equal(afterReload.commands.some((c) => c.id === 'cmd-stage-a'), true);
    } finally {
      if (registry) await stopAll(registry);
      if (prevRoot !== undefined) process.env.SCRIPTS_ROOT = prevRoot;
      rimraf(stateDir);
    }
  });
});
