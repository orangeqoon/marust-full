'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadObsCommandsFile, parseObsCommandsText } = require('../lib/csv-parser');
const { findBestMatch } = require('../lib/matcher');
const { writeSignalCommand } = require('../lib/signal-writer');
const { createAiLink } = require('../lib/ai-link');
const { createVoiceObsControl } = require('../index');

describe('voice-obs-control csv-parser and head-drop matcher', () => {
  it('parses real state/data/obs_scene_commands.csv and matches head-drop without false positives', () => {
    const res = loadObsCommandsFile();
    assert.equal(res.ok, true);
    assert.ok(res.commands.length >= 20);

    // 語頭欠け・促音抜けが IVcam off に一致する
    const m1 = findBestMatch('ちんカメラ消して', res.commands);
    assert.ok(m1);
    assert.equal(m1.command.id, 'source:*:IVcam:off');
    assert.equal(m1.matchedBy, 'head-drop');

    const m2 = findBestMatch('チンカメラ消して', res.commands);
    assert.ok(m2);
    assert.equal(m2.command.id, 'source:*:IVcam:off');
    assert.equal(m2.matchedBy, 'head-drop');

    const m3 = findBestMatch('きちん カメラ消して', res.commands);
    assert.ok(m3);
    assert.equal(m3.command.id, 'source:*:IVcam:off');
    assert.equal(m3.matchedBy, 'head-drop');

    // "カメラつけて" は既存コマンド Logi720 on に Stage 1 一致し、IVcam には誤爆しない
    const m4 = findBestMatch('カメラつけて', res.commands);
    assert.ok(m4);
    assert.equal(m4.command.id, 'source:*:Logi720:on');
    assert.equal(m4.matchedBy, 'direct');

    // 内蔵録画コマンドと signal コマンドが含まれる
    const m5 = findBestMatch('Grokミュート', res.commands);
    assert.ok(m5);
    assert.equal(m5.command.kind, 'signal');
    assert.equal(m5.command.target, 'grokmic');
    assert.equal(m5.command.mode, 'mute');

    const m6 = findBestMatch('録画開始', res.commands);
    assert.ok(m6);
    assert.equal(m6.command.kind, 'record');
    assert.equal(m6.command.mode, 'start');
  });

  it('supports BOM, comments, quoted fields, and mute/source lines', () => {
    const csv = '\uFEFF# comment\n顔面に変えて,顔面\nミュート,mute,マイク,on\n"テスト,句",source,シーン1,Cam,toggle\n';
    const parsed = parseObsCommandsText(csv);
    assert.ok(parsed.commands.some((c) => c.id === 'scene:顔面'));
    assert.ok(parsed.commands.some((c) => c.id === 'mute:マイク:on'));
    assert.ok(parsed.commands.some((c) => c.id === 'source:シーン1:Cam:toggle'));
  });
});

describe('voice-obs-control signal-writer', () => {
  it('writes command.txt atomically for allowed channels and rejects invalid inputs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voc-sig-'));
    try {
      const okRes = writeSignalCommand(tmp, 'grokmic', 'mute');
      assert.equal(okRes.ok, true);
      assert.equal(fs.readFileSync(path.join(tmp, 'grokmic', 'command.txt'), 'utf8'), 'mute\n');

      const badCh = writeSignalCommand(tmp, 'evil', 'mute');
      assert.equal(badCh.ok, false);
      assert.equal(badCh.error, 'disallowed-channel');

      const badPayload = writeSignalCommand(tmp, 'grokmic', 'rm -rf');
      assert.equal(badPayload.ok, false);
      assert.equal(badPayload.error, 'invalid-payload');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('voice-obs-control ai-link', () => {
  it('turns ai-reply ON when source visible, respects parent group hidden, skips duplicate POST, and turns OFF when OBS exits', async () => {
    const calls = [];
    let currentEnabled = false;
    let obsMode = 'visible';

    const ai = createAiLink({
      inspectSource: async () => {
        if (obsMode === 'down') return { ok: false, error: 'closed' };
        if (obsMode === 'hidden-parent') {
          return {
            ok: true,
            scene: '雑談',
            found: [{ path: [{ type: 'group', name: 'G' }], itemEnabled: true, parentsEnabled: false }],
          };
        }
        return {
          ok: true,
          scene: '雑談',
          found: [{ path: [], itemEnabled: true, parentsEnabled: true }],
        };
      },
      fetch: async (url, init) => {
        calls.push({ method: init.method, body: init.body ? JSON.parse(init.body) : null });
        if (init.method === 'POST') {
          currentEnabled = JSON.parse(init.body).enabled;
        }
        return {
          ok: true,
          json: async () => ({ response: { config: { enabled: currentEnabled } } }),
        };
      },
    });

    // 1. Source visible + plugin currently false -> GET + POST(true)
    const r1 = await ai.evaluate({}, 'startup', true);
    assert.equal(r1.ok, true);
    assert.equal(r1.want, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { method: 'POST', body: { enabled: true } });

    // 2. Same scene & same want with force=false -> no HTTP calls
    calls.length = 0;
    const r2 = await ai.evaluate({}, 'poll', false);
    assert.equal(r2.unchanged, true);
    assert.equal(calls.length, 0);

    // 3. Parent group hidden -> want false -> GET + POST(false)
    obsMode = 'hidden-parent';
    const r3 = await ai.evaluate({}, 'poll', false);
    assert.equal(r3.ok, true);
    assert.equal(r3.want, false);
    assert.deepEqual(calls[1], { method: 'POST', body: { enabled: false } });

    // 4. OBS goes down after previously connected -> offWhenObsExits -> GET (already false, no POST)
    obsMode = 'down';
    calls.length = 0;
    const r4 = await ai.evaluate({}, 'poll', false);
    assert.equal(r4.ok, true);
    assert.equal(r4.want, false);
    assert.equal(calls.length, 1);
  });
});

describe('voice-obs-control shadow vs live mode integration', () => {
  it('never executes OBS/signal/aiLink in shadow mode and executes them in live mode', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voc-plug-'));
    const csvFile = path.join(tmp, 'cmds.csv');
    fs.writeFileSync(csvFile, '顔面に変えて,顔面\nキッチンカメラ消して,source,*,IVcam,off\nGrokミュート,signal,grokmic,mute\n', 'utf8');

    const obsCalls = [];
    let mode = 'shadow';
    let busHandler = null;

    const plugin = createVoiceObsControl({
      obsClients: {
        setCurrentProgramScene: async (_cfg, scene) => {
          obsCalls.push(['scene', scene]);
          return { ok: true };
        },
        setSourceVisibility: async () => ({ ok: true }),
        setSourceVisibilityAllScenes: async (_cfg, src, m) => {
          obsCalls.push(['sourceAll', src, m]);
          return { ok: true };
        },
        setInputMute: async () => ({ ok: true }),
        controlRecord: async () => ({ ok: true }),
        inspectProgramSource: async () => ({ ok: true, scene: '顔面', found: [] }),
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({ response: { config: { enabled: false } } }),
      }),
    });

    try {
      plugin.load({
        dataDir: tmp,
        mode: () => mode,
        logger: () => {},
        secrets: { get: async () => ({ ok: false }) },
        bus: {
          subscribe: (_topic, fn) => {
            busHandler = fn;
            return () => {};
          },
        },
      });
      plugin.actions.saveSettings({
        csvPath: csvFile,
        signalDataDir: tmp,
        aiLink: { enabled: false },
      });
      plugin.start();

      // shadow mode: logs only, 0 OBS calls
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: '顔面に変えて',
        utteranceId: 'u-1',
      });
      assert.equal(obsCalls.length, 0);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'shadow');

      // live mode: head-drop matches & executes sourceAll
      mode = 'live';
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: 'ちんカメラ消して',
        utteranceId: 'u-2',
      });
      assert.deepEqual(obsCalls, [['sourceAll', 'IVcam', 'off']]);
      assert.equal(plugin.actions.getLogs().logs[0].outcome, 'executed');

      // signal execution via bus handler
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: 'Grokミュート',
        utteranceId: 'u-3',
      });
      assert.equal(fs.readFileSync(path.join(tmp, 'grokmic', 'command.txt'), 'utf8'), 'mute\n');
      assert.equal(typeof plugin.onEvent, 'function');
    } finally {
      plugin.destroy();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('voice-obs-control obs-client WebSocket mock', () => {
  it('executes scene switch, all-scenes + group source visibility, mute, and record via OBS WS v5', async () => {
    const {
      setCurrentProgramScene,
      setSourceVisibilityAllScenes,
      setInputMute,
      controlRecord,
    } = require('../lib/obs-client');

    const sentRequests = [];
    class FakeObsWs {
      constructor() {
        this.readyState = 1;
        this.listeners = {};
        setImmediate(() => this.emit('message', { data: JSON.stringify({ op: 0, d: {} }) }));
      }
      addEventListener(ev, fn) {
        (this.listeners[ev] = this.listeners[ev] || []).push(fn);
      }
      emit(ev, arg) {
        for (const fn of this.listeners[ev] || []) fn(arg);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.op === 1) {
          setImmediate(() => this.emit('message', { data: JSON.stringify({ op: 2, d: {} }) }));
          return;
        }
        if (msg.op === 6) {
          const { requestType, requestId, requestData } = msg.d;
          sentRequests.push({ requestType, requestData });
          let responseData = {};
          if (requestType === 'GetSceneList') {
            responseData = { scenes: [{ sceneName: 'S1' }, { sceneName: 'S2' }] };
          } else if (requestType === 'GetSceneItemList') {
            responseData = {
              sceneItems: [
                { sourceName: 'G1', isGroup: true, sceneItemId: 10, sceneItemEnabled: true },
              ],
            };
          } else if (requestType === 'GetGroupSceneItemList') {
            responseData = {
              sceneItems: [{ sourceName: 'IVcam', sceneItemId: 21, sceneItemEnabled: false }],
            };
          } else if (requestType === 'GetInputMute') {
            responseData = { inputMuted: false };
          } else if (requestType === 'GetRecordStatus') {
            responseData = { outputActive: false };
          }
          setImmediate(() =>
            this.emit('message', {
              data: JSON.stringify({
                op: 7,
                d: { requestId, requestStatus: { result: true }, responseData },
              }),
            })
          );
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    const opts = { WebSocket: FakeObsWs, timeoutMs: 2000 };
    const rScene = await setCurrentProgramScene({}, '顔面', opts);
    assert.equal(rScene.ok, true);

    const rSrc = await setSourceVisibilityAllScenes({}, 'IVcam', 'on', opts);
    assert.equal(rSrc.ok, true);
    assert.equal(rSrc.updatedCount, 1); // group G1 is shared across S1/S2 -> toggled once

    const rMute = await setInputMute({}, 'マイク', 'on', opts);
    assert.equal(rMute.ok, true);
    assert.equal(rMute.muted, true);

    const rRec = await controlRecord({}, 'start', opts);
    assert.equal(rRec.ok, true);
    assert.equal(rRec.active, true);
    assert.ok(sentRequests.some((r) => r.requestType === 'SetCurrentProgramScene'));
    assert.ok(sentRequests.some((r) => r.requestType === 'SetSceneItemEnabled'));
    assert.ok(sentRequests.some((r) => r.requestType === 'SetInputMute'));
    assert.ok(sentRequests.some((r) => r.requestType === 'StartRecord'));
  });
});

describe('voice-obs-control interim fast-path', () => {
  it('executes strict match immediately on isInterim=true and deduplicates subsequent final', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voc-interim-'));
    const csvFile = path.join(tmp, 'cmds.csv');
    fs.writeFileSync(csvFile, 'カメラつけて,source,*,Logi720,on\nキッチンカメラ消して,source,*,IVcam,off\n', 'utf8');

    const obsCalls = [];
    const plugin = createVoiceObsControl({
      obsClients: {
        setCurrentProgramScene: async () => ({ ok: true }),
        setSourceVisibility: async () => ({ ok: true }),
        setSourceVisibilityAllScenes: async (_cfg, src, m) => {
          obsCalls.push([src, m]);
          return { ok: true };
        },
        setInputMute: async () => ({ ok: true }),
        controlRecord: async () => ({ ok: true }),
        inspectProgramSource: async () => ({ ok: true, scene: '顔面', found: [] }),
      },
    });

    try {
      plugin.load({
        dataDir: tmp,
        mode: () => 'live',
        logger: () => {},
        secrets: { get: async () => ({ ok: false }) },
        bus: { subscribe: () => () => {} },
      });
      plugin.actions.saveSettings({ csvPath: csvFile, aiLink: { enabled: false } });
      plugin.start();

      // 1. Strict interim match executes immediately
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: 'カメラつけて',
        isInterim: true,
      });
      assert.deepEqual(obsCalls, [['Logi720', 'on']]);

      // 2. Subsequent final for the same command is deduplicated by cooldown
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: 'カメラつけて',
        utteranceId: 'f-1',
        isInterim: false,
      });
      assert.equal(obsCalls.length, 1);

      // 3. Head-drop / long chatter on interim is ignored silently (waits for final)
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: 'ちんカメラ消して',
        isInterim: true,
      });
      assert.equal(obsCalls.length, 1);
      assert.equal(plugin.actions.getLogs().logs.some((l) => l.text === 'ちんカメラ消して'), false);

      // 4. Final delivers head-drop cleanly
      await plugin._handleUtteranceForTest({
        topic: 'voice.utterance',
        text: 'ちんカメラ消して',
        utteranceId: 'f-2',
        isInterim: false,
      });
      assert.deepEqual(obsCalls, [['Logi720', 'on'], ['IVcam', 'off']]);
    } finally {
      plugin.destroy();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retries after failed execution, allows rapid ON->OFF->ON with distinct IDs, and drops stale interim after final', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voc-dedupe-'));
    const csvFile = path.join(tmp, 'cmds.csv');
    fs.writeFileSync(csvFile, 'クラフトつけて,source,*,craft,on\nクラフト消して,source,*,craft,off\n', 'utf8');

    const obsCalls = [];
    let failNext = true;
    const now = 100000;
    const plugin = createVoiceObsControl({
      now: () => now,
      obsClients: {
        setCurrentProgramScene: async () => ({ ok: true }),
        setSourceVisibility: async () => ({ ok: true }),
        setSourceVisibilityAllScenes: async (_cfg, src, mode) => {
          obsCalls.push([src, mode]);
          if (failNext) {
            failNext = false;
            return { ok: false, error: 'obs-disconnected' };
          }
          return { ok: true };
        },
        setInputMute: async () => ({ ok: true }),
        controlRecord: async () => ({ ok: true }),
        inspectProgramSource: async () => ({ ok: true, scene: '顔面', found: [] }),
      },
    });

    try {
      plugin.load({
        dataDir: tmp,
        mode: () => 'live',
        logger: () => {},
        secrets: { get: async () => ({ ok: false }) },
      });
      plugin.actions.saveSettings({ csvPath: csvFile, dedupeSec: 3, aiLink: { enabled: false } });
      plugin.start();

      // 1. Failed interim must NOT register success -> following final retries and succeeds
      await plugin._handleUtteranceForTest({
        text: 'クラフトつけて',
        utteranceId: 'u-10',
        isInterim: true,
      });
      await plugin._handleUtteranceForTest({
        text: 'クラフトつけて',
        utteranceId: 'u-10',
        isInterim: false,
      });
      assert.deepEqual(obsCalls, [['craft', 'on'], ['craft', 'on']]);

      // 2. Stale interim arriving after final with same utteranceId is dropped
      await plugin._handleUtteranceForTest({
        text: 'クラフトつけて',
        utteranceId: 'u-10',
        isInterim: true,
      });
      assert.equal(obsCalls.length, 2);

      // 3. Rapid ON -> OFF -> ON with distinct utteranceIds within 3s all execute
      await plugin._handleUtteranceForTest({
        text: 'クラフト消して',
        utteranceId: 'u-11',
        isInterim: false,
      });
      await plugin._handleUtteranceForTest({
        text: 'クラフトつけて',
        utteranceId: 'u-12',
        isInterim: false,
      });
      assert.deepEqual(obsCalls, [
        ['craft', 'on'],
        ['craft', 'on'],
        ['craft', 'off'],
        ['craft', 'on'],
      ]);
    } finally {
      plugin.destroy();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('voice-obs-control Marust registry integration', () => {
  it('loads, starts cleanly, and exposes actions via real Marust createRegistry', async () => {
    const M = require('../../../_marust');
    const { createRegistry } = require(M.at('host/layer1/plugin-registry'));
    const { createEventBus } = require(M.at('host/core/event-bus'));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voc-reg-'));
    try {
      const reg = createRegistry({
        core: {
          STATE_DIR: tmp,
          ROOT_DIR: M.at('.'),
          eventBus: createEventBus(),
          events: { NAMES: { PLUGIN_DATA_CHANGED: 'plugin.dataChanged' } },
        },
        appRoot: M.at('.'),
        dirs: [path.resolve(__dirname, '..', '..')],
        mode: () => 'live',
      });
      reg.discover();
      await reg.loadAll();
      assert.equal(reg.isLoaded('voice-obs-control'), true);
      const running = reg.getRunning('voice-obs-control');
      assert.ok(running, 'voice-obs-control should be running');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
