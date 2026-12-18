'use strict';
const { hubSource } = require('./_ui-source');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCore } = require('../host/core/core-bridge');
const { createOrchestrator, formatModeSummary, hubFanoutDecision, cliFanoutDecision } = require('./_orch');
const { run } = require('../host/core/safe-runner');
const { authorModeSource } = require('./helpers/author-modes');

let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function rimraf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

function plugin(id, calls) {
  return {
    id,
    manifest: {
      capabilities: ['title', 'obs-start'],
      fanout: { requires: 'title', method: 'updateTitle' },
      provides: ['stream.site@1']
    },
    instance: {
      isConfigured() { return true; },
      updateTitle(title, meta) {
        calls.push({ id, dryRun: !!(meta && meta.dryRun), mode: meta && meta.mode });
        return { ok: true };
      },
      onObsEvent(output, title, meta) {
        calls.push({ id, obs: true, dryRun: !!(meta && meta.dryRun), mode: meta && meta.mode });
        return { ok: true };
      }
    }
  };
}

function orch(dir, readMode, calls, running) {
  const real = createCore();
  return createOrchestrator({
    registry: {
      isLoaded: () => true,
      loadAll: async () => { throw new Error('should-not-load'); },
      getRunning: () => (running || [plugin('alpha', calls), plugin('beta', calls)])
    },
    core: { STATE_DIR: dir, atomicWriteJsonSync: real.atomicWriteJsonSync },
    modeSource: authorModeSource({ STATE_DIR: dir }, { readMode: readMode ? () => readMode : undefined }),
    logger() {},
    run: (target, method, args, options) => run(target, method, args, Object.assign({}, options, { timeoutMs: 500 }))
  });
}

function modesFile(dir) {
  return path.join(dir, 'services', 'marust-modes.json');
}

function fanoutFile(dir) {
  return path.join(dir, 'services', 'marust-fanout.json');
}

function watchReal() {
  const core = createCore();
  const files = [
    path.join(core.STATE_DIR, 'services', 'marust-modes.json'),
    path.join(core.STATE_DIR, 'services', 'marust-fanout.json')
  ];
  const before = new Map(files.map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file) : null]));
  const dataDir = path.join(core.STATE_DIR, 'data', 'marust');
  const dataBefore = fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
  return function check() {
    for (const [file, bytes] of before) {
      if (bytes == null) assert.ok(!fs.existsSync(file), 'created ' + path.basename(file));
      else assert.ok(bytes.equals(fs.readFileSync(file)), 'changed ' + path.basename(file));
    }
    if (!fs.existsSync(dataDir)) return;
    const extra = fs.readdirSync(dataDir).filter((name) => dataBefore.indexOf(name) === -1);
    for (const name of extra) fs.rmSync(path.join(dataDir, name), { force: true });
    assert.deepStrictEqual(extra, []);
  };
}

async function main() {
  const checkReal = watchReal();
  try {
    await test('mode priority covers every combination', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-modes-'));
      try {
        const calls = [];
        const none = orch(dir, null, calls);
        assert.strictEqual(none.modeFor('alpha'), 'legacy');
        assert.strictEqual(none.modeFor('beta'), 'legacy');
        const legacyRows = await none.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(legacyRows[0].message, 'legacy-mode');
        assert.strictEqual(calls.length, 0);

        calls.length = 0;
        const shadow = orch(dir, 'shadow', calls);
        const shadowRows = await shadow.fanout({ title: 't', category: '', source: 'hub-ui', dryRun: false });
        assert.deepStrictEqual(calls.map((row) => row.mode), ['shadow', 'shadow']);
        assert.ok(calls.every((row) => row.dryRun === true));
        assert.strictEqual(shadowRows[0].mode, 'shadow');
        const obsRows = await shadow.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't', dryRun: false });
        assert.ok(obsRows.every((row) => row.mode === 'shadow'));
        const logDir = path.join(dir, 'logs', 'marust');
        const logFile = fs.readdirSync(logDir).find((name) => name.startsWith('shadow-'));
        const lines = fs.readFileSync(path.join(logDir, logFile), 'utf8').trim().split(/\n/).map((line) => JSON.parse(line));
        assert.ok(lines.every((line) => line.sites.every((site) => site.mode === 'shadow')));

        calls.length = 0;
        const live = orch(dir, 'orchestrator', calls);
        await live.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.deepStrictEqual(calls.map((row) => row.mode), ['live', 'live']);
        assert.ok(calls.every((row) => row.dryRun === false));

        writeJson(modesFile(dir), { default: 'shadow' });
        calls.length = 0;
        const byDefault = orch(dir, 'legacy', calls);
        assert.strictEqual(byDefault.modeFor('alpha'), 'shadow');
        await byDefault.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.ok(calls.every((row) => row.mode === 'shadow' && row.dryRun === true));

        writeJson(modesFile(dir), { default: 'legacy' });
        calls.length = 0;
        const defaultBeatsFile = orch(dir, 'orchestrator', calls);
        const blocked = await defaultBeatsFile.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(blocked[0].message, 'legacy-mode');
        assert.strictEqual(calls.length, 0);

        writeJson(modesFile(dir), { default: 'shadow', plugins: { alpha: 'live' } });
        calls.length = 0;
        const mixed = orch(dir, 'legacy', calls);
        assert.strictEqual(mixed.modeFor('alpha'), 'live');
        assert.strictEqual(mixed.modeFor('beta'), 'shadow');
        await mixed.fanout({ title: 't', category: '', source: 'hub-ui', dryRun: false });
        const alpha = calls.find((row) => row.id === 'alpha');
        const beta = calls.find((row) => row.id === 'beta');
        assert.strictEqual(alpha.mode, 'live');
        assert.strictEqual(alpha.dryRun, false);
        assert.strictEqual(beta.mode, 'shadow');
        assert.strictEqual(beta.dryRun, true);

        writeJson(modesFile(dir), { plugins: { alpha: 'legacy' } });
        calls.length = 0;
        const partial = orch(dir, 'orchestrator', calls);
        assert.strictEqual(partial.modeFor('alpha'), 'legacy');
        assert.strictEqual(partial.modeFor('beta'), 'live');
        const partialRows = await partial.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(partialRows.find((row) => row.id === 'alpha').message, 'legacy-mode');
        assert.strictEqual(calls.map((row) => row.id).join(','), 'beta');
        assert.strictEqual(calls[0].mode, 'live');
        assert.strictEqual(calls[0].dryRun, false);

        writeJson(modesFile(dir), { default: 'live', plugins: { alpha: 'nope' } });
        const invalidPlugin = orch(dir, 'shadow', calls);
        assert.strictEqual(invalidPlugin.modeFor('alpha'), 'live');
        assert.strictEqual(invalidPlugin.modeFor('beta'), 'live');

        writeJson(modesFile(dir), { default: 'nope' });
        const invalidDefault = orch(dir, 'shadow', calls);
        assert.strictEqual(invalidDefault.modeFor('alpha'), 'shadow');
        assert.ok(!fs.existsSync(fanoutFile(dir)));
      } finally {
        rimraf(dir);
      }
    });

    await test('forceLegacy treats every plugin as legacy without writing a file', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-force-'));
      try {
        writeJson(modesFile(dir), { default: 'legacy', plugins: { alpha: 'live', beta: 'shadow' } });
        const before = fs.readFileSync(modesFile(dir));
        const calls = [];
        const host = orch(dir, 'orchestrator', calls);
        assert.strictEqual(host.modeFor('alpha'), 'live');
        const forced = host.forceLegacy('hub');
        assert.strictEqual(forced.mode, 'legacy');
        assert.strictEqual(host.readMode(), 'legacy');
        assert.strictEqual(host.modeFor('alpha'), 'legacy');
        assert.strictEqual(host.modeFor('beta'), 'legacy');
        const rows = await host.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(rows[0].message, 'legacy-mode');
        assert.strictEqual(calls.length, 0);
        const obs = await host.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING', title: 't' });
        assert.strictEqual(obs[0].message, 'legacy-mode');
        assert.ok(before.equals(fs.readFileSync(modesFile(dir))));
        assert.ok(!fs.existsSync(fanoutFile(dir)));
      } finally {
        rimraf(dir);
      }
    });

    await test('marust-modes.json and marust-fanout.json are not created', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-nomodes-'));
      try {
        const calls = [];
        const host = orch(dir, 'orchestrator', calls);
        host.forceLegacy('test');
        await host.fanout({ title: 't', category: '', source: 'hub-ui' });
        await host.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
        assert.ok(!fs.existsSync(modesFile(dir)));
        assert.ok(!fs.existsSync(fanoutFile(dir)));
        const rootDir = path.join(__dirname, '..');
        // モードの画面（dev-shadow）・経過時間の画面（session）はプラグインのパネルへ移った（K3）
        const hub = require('./_ui-source').shellDocument() + '\n' + hubSource()
          + '\n' + fs.readFileSync(path.join(rootDir, 'plugins', 'dev-shadow', 'ui', 'modes.html'), 'utf8')
          + '\n' + fs.readFileSync(path.join(rootDir, 'plugins', 'session', 'ui', 'panel.html'), 'utf8');
        const preload = fs.readFileSync(path.join(__dirname, '..', 'ui', 'preload.js'), 'utf8');
        const main = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
        assert.ok(hub.includes('全部 legacy に戻す'));
        assert.ok(hub.includes('id="session-summary"'));
        assert.ok(hub.includes('id="stream-buttons"'));
        assert.ok(hub.includes('emergency-stop'));
        const clientSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'api-client.js'), 'utf8');
        assert.ok(clientSrc.includes('call(method, params)'));
        assert.ok(clientSrc.includes('subscribe(handler)'));
        assert.ok(!preload.includes('forceLegacy'));
        assert.ok(!preload.includes('marust:call'));
        assert.ok(!main.includes('marust:call'));
        assert.ok(main.includes("loadURL('http://127.0.0.1:18770/')"));
        assert.ok(main.includes('sessions.recover'));
        const apiSrc = require('./_api-source').read();
        assert.ok(apiSrc.includes('hub.forceLegacy'));
        assert.ok(apiSrc.includes('engine.emergencyStop'));
      } finally {
        rimraf(dir);
      }
    });

    await test('fanout shadow file with twitch live asks before sending', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-s1a-'));
      try {
        writeJson(fanoutFile(dir), { mode: 'shadow' });
        writeJson(modesFile(dir), { plugins: { twitch: 'live' } });
        const calls = [];
        const running = [plugin('twitch', calls), plugin('youtube', calls)];
        const host = orch(dir, null, calls, running);
        const summary = host.summarizeModes();
        assert.strictEqual(formatModeSummary(summary), 'live 1 / shadow 1 / legacy 0');
        assert.deepStrictEqual(summary.liveIds, ['twitch']);
        const blocked = hubFanoutDecision(summary, false);
        assert.strictEqual(blocked.send, false);
        assert.strictEqual(blocked.needsConfirm, true);
        assert.deepStrictEqual(blocked.liveIds, ['twitch']);
        assert.strictEqual(calls.length, 0);
        const allowed = hubFanoutDecision(summary, true);
        assert.strictEqual(allowed.send, true);
        await host.fanout({ title: 't', category: '', source: 'hub-ui' });
        const twitch = calls.find((row) => row.id === 'twitch');
        const youtube = calls.find((row) => row.id === 'youtube');
        assert.strictEqual(twitch.mode, 'live');
        assert.strictEqual(twitch.dryRun, false);
        assert.strictEqual(youtube.mode, 'shadow');
        assert.strictEqual(youtube.dryRun, true);
        assert.strictEqual(cliFanoutDecision(summary, '').send, false);
        assert.strictEqual(cliFanoutDecision(summary, '1').send, true);
      } finally {
        rimraf(dir);
      }
    });

    await test('modes default live without a fanout file is not legacy', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-s1b-'));
      try {
        writeJson(modesFile(dir), { default: 'live' });
        assert.ok(!fs.existsSync(fanoutFile(dir)));
        const calls = [];
        const running = [plugin('twitch', calls), plugin('youtube', calls)];
        const host = orch(dir, null, calls, running);
        assert.strictEqual(host.readMode(), 'legacy');
        const summary = host.summarizeModes();
        assert.strictEqual(summary.live, 2);
        assert.strictEqual(summary.shadow, 0);
        assert.deepStrictEqual(summary.liveIds, ['twitch', 'youtube']);
        const blocked = hubFanoutDecision(summary, false);
        assert.strictEqual(blocked.legacy, undefined);
        assert.strictEqual(blocked.send, false);
        assert.strictEqual(blocked.needsConfirm, true);
        assert.strictEqual(calls.length, 0);
        assert.strictEqual(cliFanoutDecision(summary, undefined).reason, 'needs-confirm');
        assert.strictEqual(hubFanoutDecision(summary, true).send, true);
        assert.strictEqual(cliFanoutDecision(summary, '1').send, true);
        await host.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(calls.length, 2);
        assert.ok(calls.every((row) => row.mode === 'live' && row.dryRun === false));
        const electron = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
        const cli = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
        const rootDir = path.join(__dirname, '..');
        // モードの画面（dev-shadow）・経過時間の画面（session）はプラグインのパネルへ移った（K3）
        const hub = require('./_ui-source').shellDocument() + '\n' + hubSource()
          + '\n' + fs.readFileSync(path.join(rootDir, 'plugins', 'dev-shadow', 'ui', 'modes.html'), 'utf8')
          + '\n' + fs.readFileSync(path.join(rootDir, 'plugins', 'session', 'ui', 'panel.html'), 'utf8');
        const gate = electron.slice(electron.indexOf('async function fanoutFromHub'), electron.indexOf('async function startObs'));
        assert.ok(gate.indexOf('hubFanoutDecision') < gate.indexOf('orchestrator.fanout({'));
        assert.ok(gate.indexOf('needsConfirm') < gate.indexOf('orchestrator.fanout({'));
        assert.ok(gate.indexOf('fanoutProvider') !== -1 && gate.indexOf('fanoutProvider') < gate.indexOf('needsConfirm: true'), 'no-plugin は確認の窓より前');
        assert.ok(gate.includes('liveIds'));
        assert.ok(cli.includes('MARUST_CONFIRM_LIVE'));
        assert.ok(cli.includes('cliFanoutDecision'));
        assert.ok(cli.indexOf('cliFanoutDecision') < cli.indexOf('orchestrator.fanout'));
        assert.ok(hub.includes('liveIds'));
        assert.ok(hub.includes('row.name'));
        assert.ok(hub.includes('modeSummary'));
        assert.strictEqual(formatModeSummary({ live: 1, shadow: 2, legacy: 9 }), 'live 1 / shadow 2 / legacy 9');
      } finally {
        rimraf(dir);
      }
    });

    await test('one fanout reads modes once and dispatchObs reaches lifecycle plugins', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-s5-'));
      const realRead = fs.readFileSync;
      let reads = 0;
      let mutateFirst = false; // fanout は peerList / peerRun でモードを取り直す（V2-12）ので「1 回だけ」は dispatchObs だけの約束
      fs.readFileSync = function (file) {
        const out = realRead.apply(fs, arguments);
        if (String(file).endsWith('marust-modes.json')) {
          reads += 1;
          if (reads === 1 && mutateFirst) fs.writeFileSync(file, JSON.stringify({ default: 'legacy' }));
        }
        return out;
      };
      try {
        writeJson(modesFile(dir), { default: 'live' });
        const calls = [];
        const host = orch(dir, null, calls);
        await host.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.ok(reads >= 1);
        assert.deepStrictEqual(calls.map((row) => row.mode), ['live', 'live']);
        assert.ok(calls.every((row) => row.dryRun === false));

        writeJson(modesFile(dir), { default: 'live' });
        reads = 0;
        mutateFirst = true;
        const obsCalls = [];
        const obsHost = orch(dir, null, obsCalls);
        await obsHost.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
        assert.strictEqual(reads, 1);
        assert.ok(obsCalls.length >= 2);
        assert.ok(obsCalls.every((row) => row.mode === 'live' && row.obs === true));

        fs.rmSync(modesFile(dir), { force: true });
        const lifeCalls = [];
        const life = {
          id: 'v2life',
          manifest: {
            capabilities: ['title'],
            provides: ['stream.lifecycle@1'],
            fanout: { requires: 'title', method: 'updateTitle' }
          },
          instance: {
            isConfigured() { return true; },
            updateTitle() { return { ok: true }; },
            onObsEvent() {
              lifeCalls.push('v2life');
              return { ok: true };
            }
          }
        };
        const plain = {
          id: 'plain',
          manifest: {
            capabilities: ['title'],
            provides: ['stream.site@1'],
            fanout: { requires: 'title', method: 'updateTitle' }
          },
          instance: {
            isConfigured() { return true; },
            updateTitle() { return { ok: true }; },
            onObsEvent() {
              lifeCalls.push('plain');
              return { ok: true };
            }
          }
        };
        const v2 = orch(dir, 'orchestrator', lifeCalls, [life, plain]);
        const rows = await v2.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
        assert.deepStrictEqual(lifeCalls, ['v2life']);
        assert.ok(rows.some((row) => row.id === 'v2life' && row.result === 'ok'));
        assert.ok(!rows.some((row) => row.id === 'plain'));
      } finally {
        fs.readFileSync = realRead;
        rimraf(dir);
      }
    });

    await test('v2 plugins stay legacy when fanout is orchestrator', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-modes-v2-'));
      try {
        function make(id, manifest, sink) {
          return {
            id,
            manifest,
            instance: {
              isConfigured() { return true; },
              updateTitle(title, meta) {
                sink.push({ id, mode: meta && meta.mode, dryRun: !!(meta && meta.dryRun), obs: false });
                return { ok: true };
              },
              onObsEvent() {
                sink.push({ id, obs: true });
                return { ok: true };
              }
            }
          };
        }
        function logText() {
          const logDir = path.join(dir, 'logs', 'marust');
          if (!fs.existsSync(logDir)) return '';
          return fs.readdirSync(logDir).map((name) => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
        }
        const calls = [];
        const v2 = make('chat-fc2', {
          manifestVersion: 2,
          defaultMode: 'legacy',
          fanout: { requires: 'title', method: 'updateTitle' },
          capabilities: ['title', 'obs-start']
        }, calls);
        const v1 = make('alpha', {
          capabilities: ['title', 'obs-start'],
          fanout: { requires: 'title', method: 'updateTitle' },
          provides: ['stream.site@1']
        }, calls);
        const host = orch(dir, 'orchestrator', calls, [v2, v1]);
        assert.strictEqual(host.modeFor('chat-fc2'), 'legacy');
        assert.strictEqual(host.modeFor('alpha'), 'live');
        const mixed = await host.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.deepStrictEqual(calls.map((item) => item.id), ['alpha']);
        assert.strictEqual(calls[0].mode, 'live');
        assert.strictEqual(calls[0].dryRun, false);
        assert.ok(mixed.some((item) => item.id === 'chat-fc2' && item.message === 'legacy-mode'));
        assert.ok(mixed.some((item) => item.id === 'alpha' && item.result === 'ok'));

        calls.length = 0;
        const bare = make('bare-v2', {
          manifestVersion: 2,
          fanout: { requires: 'title', method: 'updateTitle' },
          capabilities: ['title', 'obs-start']
        }, calls);
        const bareHost = orch(dir, 'orchestrator', calls, [bare]);
        assert.strictEqual(bareHost.modeFor('bare-v2'), 'legacy');
        const beforeLog = logText();
        const bareRows = await bareHost.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(calls.length, 0);
        assert.strictEqual(bareRows.length, 1);
        assert.strictEqual(bareRows[0].id, '*');
        assert.strictEqual(bareRows[0].message, 'legacy-mode');
        assert.strictEqual(logText(), beforeLog);

        const obsSink = [];
        const obsRunning = [make('bare-v2', {
          manifestVersion: 2,
          capabilities: ['obs-start']
        }, obsSink)];
        const obsHost = orch(dir, 'orchestrator', obsSink, obsRunning);
        const firstObs = await obsHost.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
        assert.strictEqual(obsSink.length, 0);
        assert.strictEqual(firstObs[0].id, '*');
        assert.strictEqual(firstObs[0].message, 'legacy-mode');
        obsRunning.push(make('alpha', {
          capabilities: ['title', 'obs-start'],
          fanout: { requires: 'title', method: 'updateTitle' }
        }, obsSink));
        const secondObs = await obsHost.dispatchObs({ outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING', title: 't' });
        assert.ok(obsSink.some((item) => item.id === 'alpha' && item.obs === true));
        assert.ok(secondObs.some((item) => item.id === 'alpha' && item.result === 'ok'));

        writeJson(modesFile(dir), { plugins: { 'chat-fc2': 'shadow' } });
        calls.length = 0;
        const shadowed = orch(dir, 'orchestrator', calls, [v2]);
        assert.strictEqual(shadowed.modeFor('chat-fc2'), 'shadow');
        const shadowRows = await shadowed.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].mode, 'shadow');
        assert.strictEqual(calls[0].dryRun, true);
        assert.strictEqual(shadowRows[0].mode, 'shadow');

        writeJson(modesFile(dir), { default: 'shadow' });
        const liveManifest = make('chat-live', {
          manifestVersion: 2,
          defaultMode: 'live',
          fanout: { requires: 'title', method: 'updateTitle' },
          capabilities: ['title']
        }, calls);
        calls.length = 0;
        const defHost = orch(dir, 'orchestrator', calls, [liveManifest]);
        assert.strictEqual(defHost.modeFor('chat-live'), 'shadow');
        await defHost.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].mode, 'shadow');
        assert.strictEqual(calls[0].dryRun, true);

        fs.rmSync(modesFile(dir), { force: true });
        calls.length = 0;
        const noFile = orch(dir, null, calls, [liveManifest]);
        assert.strictEqual(noFile.modeFor('chat-live'), 'live');
        const liveRows = await noFile.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].mode, 'live');
        assert.strictEqual(calls[0].dryRun, false);
        assert.strictEqual(liveRows[0].result, 'ok');

        calls.length = 0;
        const plain = make('plain-v1', {
          capabilities: ['title'],
          provides: ['stream.site@1']
        }, calls);
        const plainHost = orch(dir, 'orchestrator', calls, [plain]);
        assert.strictEqual(plainHost.modeFor('plain-v1'), 'legacy');
        const beforePlain = logText();
        const plainRows = await plainHost.fanout({ title: 't', category: '', source: 'hub-ui' });
        assert.strictEqual(calls.length, 0);
        assert.strictEqual(plainRows[0].id, '*');
        assert.strictEqual(plainRows[0].message, 'legacy-mode');
        assert.strictEqual(logText(), beforePlain);
      } finally {
        rimraf(dir);
      }
    });

  } finally {
    checkReal();
  }

  if (failed) {
    console.error('[marust] modes tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] modes tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
