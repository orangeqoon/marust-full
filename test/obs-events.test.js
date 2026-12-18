'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createObsConnection, HIGH_VOLUME_OBS_EVENTS, isAllowedObsEvent } = require('../host/core/engine/obs-connection');
const { createRegistry } = require('../host/layer1/plugin-registry');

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

class FakeObsSocket extends EventEmitter {
  constructor() {
    super();
    this.connectedCalls = 0;
    this.handlers = {};
  }
  async connect() {
    this.connectedCalls += 1;
  }
  async disconnect() {
    this.emit('ConnectionClosed');
  }
  async call(name) {
    if (this.handlers[name]) return this.handlers[name]();
    if (name === 'GetCurrentProgramScene') {
      return { currentProgramSceneName: '寝るシーン', currentProgramSceneUuid: 'uuid-sleep' };
    }
    if (name === 'GetSceneList') {
      return {
        currentProgramSceneName: '寝るシーン',
        scenes: [{ sceneName: '雑談' }, { sceneName: '寝るシーン' }]
      };
    }
    if (name === 'GetStreamStatus') {
      return { outputActive: true };
    }
    throw new Error('unexpected call: ' + name);
  }
}

function writePlugin(root, id, manifestExtra, source) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = Object.assign({
    manifestVersion: 2,
    coreApi: 2,
    id: id,
    name: id,
    version: '0.1.0',
    kind: 'integration',
    runtime: 'inproc',
    defaultMode: 'shadow'
  }, manifestExtra || {});
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'), source);
}

async function main() {
  await test('ブラックリストは高頻度 4 種だけ弾き、設定・Vendor・ソケット制御・Connected は通す', async () => {
    for (const high of HIGH_VOLUME_OBS_EVENTS) {
      assert.strictEqual(isAllowedObsEvent(high), false, high + ' は拒否されるべき');
    }
    const allowed = [
      'CurrentProgramSceneChanged',
      'InputMuteStateChanged',
      'InputSettingsChanged',
      'SourceFilterSettingsChanged',
      'StreamServiceSettingsChanged',
      'VendorEvent',
      'CustomEvent',
      'ConnectionOpened',
      'ConnectionClosed',
      'ConnectionError',
      'Identified',
      'Connected',
      'Disconnected'
    ];
    for (const name of allowed) {
      assert.strictEqual(isAllowedObsEvent(name), true, name + ' は許可されるべき');
    }
    assert.strictEqual(isAllowedObsEvent(''), false);
    assert.strictEqual(isAllowedObsEvent('bad_snake_case'), false);
  });

  await test('obs-connection: 接続前の購読（遅延バインド）・Connected/Disconnected・設定/Vendorイベント受信・ConnectionError 整形', async () => {
    let sock = null;
    const warnings = [];
    const conn = createObsConnection({
      ObsWebSocket: function () {
        sock = new FakeObsSocket();
        return sock;
      },
      logger: (level, msg) => warnings.push(level + ':' + msg)
    });

    const events = [];
    // 接続前（client === null）の時点で購読
    const unsubScene = conn.onEvent('CurrentProgramSceneChanged', (ev) => events.push(['scene', ev]));
    conn.onEvent('Connected', (ev) => events.push(['connected', ev]));
    conn.onEvent('Disconnected', (ev) => events.push(['disconnected', ev]));
    conn.onEvent('InputSettingsChanged', (ev) => events.push(['settings', ev]));
    conn.onEvent('VendorEvent', (ev) => events.push(['vendor', ev]));
    conn.onEvent('ConnectionError', (ev) => events.push(['connErr', ev]));

    // 高頻度は拒否されて空関数が返る
    const noopUnsub = conn.onEvent('InputVolumeMeters', () => events.push(['meters']));
    assert.strictEqual(typeof noopUnsub, 'function');

    await conn.start();
    assert.ok(sock, 'ソケットが作られている');
    assert.deepStrictEqual(events[0], ['connected', { connected: true }]);

    sock.emit('CurrentProgramSceneChanged', { sceneName: '寝るシーン', sceneUuid: 'u1' });
    sock.emit('InputSettingsChanged', { inputName: 'Browser', inputSettings: { url: 'https://example.test?key=secret123' } });
    sock.emit('VendorEvent', { vendorName: 'custom', eventType: 'ping', eventData: { ok: 1 } });
    sock.emit('ConnectionError', { code: 4009, message: 'ws://localhost:4455 secret-password-leak' });
    sock.emit('InputVolumeMeters', { inputs: [] });

    assert.deepStrictEqual(events[1], ['scene', { sceneName: '寝るシーン', sceneUuid: 'u1' }]);
    assert.deepStrictEqual(events[2], ['settings', { inputName: 'Browser', inputSettings: { url: 'https://example.test?key=secret123' } }]);
    assert.deepStrictEqual(events[3], ['vendor', { vendorName: 'custom', eventType: 'ping', eventData: { ok: 1 } }]);
    assert.deepStrictEqual(events[4], ['connErr', { code: '4009' }]);
    assert.strictEqual(events.some((row) => row[0] === 'meters'), false);

    unsubScene();
    sock.emit('CurrentProgramSceneChanged', { sceneName: '雑談', sceneUuid: 'u2' });
    assert.strictEqual(events.filter((row) => row[0] === 'scene').length, 1, '解除後は届かない');

    conn.stop();
    assert.deepStrictEqual(events[events.length - 1], ['disconnected', { connected: false }]);
  });

  await test('registry: needs: [obs.events] で on / getCurrentProgramScene / getSceneList が使え、reload で自動解除される', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-obs-ev-'));
    const pluginsDir = path.join(root, 'plugins');
    const externalDir = path.join(root, 'state', 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    let sock = null;
    const conn = createObsConnection({
      ObsWebSocket: function () {
        sock = new FakeObsSocket();
        return sock;
      },
      logger() {}
    });

    global.__obsEvSeen = [];
    const pluginCode = [
      "'use strict';",
      'module.exports = {',
      '  load(ctx) {',
      '    global.__lastObsCtx = ctx;',
      "    ctx.obs.on('CurrentProgramSceneChanged', (ev) => {",
      "      global.__obsEvSeen.push({ id: ctx.id, mode: ctx.mode(), scene: ev.sceneName });",
      '    });',
      '  },',
      '  async start(ctx) {',
      '    global.__initialScene = await ctx.obs.getCurrentProgramScene();',
      '    global.__sceneList = await ctx.obs.getSceneList();',
      '  },',
      '  stop() {},',
      '  destroy() {}',
      '};',
      ''
    ].join('\n');

    // 外部（user）プラグインでも認証手順追加なしでそのまま動くことを確認
    writePlugin(externalDir, 'user-scene-watcher', { needs: ['obs.events'] }, pluginCode);
    writePlugin(pluginsDir, 'read-only-plugin', { needs: ['obs.read'] }, [
      "'use strict';",
      'module.exports = { load(ctx) { global.__readOnlyCtx = ctx; }, start() {}, stop() {}, destroy() {} };'
    ].join('\n'));

    try {
      await conn.start();
      const registry = createRegistry({
        core: { STATE_DIR: path.join(root, 'state') },
        appRoot: root,
        builtinRoot: pluginsDir,
        externalRoot: externalDir,
        tierFor: () => 'advanced',
        devModeFor: () => true,
        modeFor: (id) => (id === 'user-scene-watcher' ? 'shadow' : 'live'),
        obsRead: (req) => conn.call(req),
        obsSubscribe: (name, fn) => conn.onEvent(name, fn),
        logger() {}
      });

      registry.discover();
      await registry.loadAll();

      // 起動直後のシーン取得とシーン一覧取得
      assert.deepStrictEqual(global.__initialScene, { sceneName: '寝るシーン', sceneUuid: 'uuid-sleep' });
      assert.deepStrictEqual(global.__sceneList, { currentProgramSceneName: '寝るシーン', scenes: ['雑談', '寝るシーン'] });

      // obs.read のみのプラグインは on を持たず、触ると needs-missing になる
      assert.throws(() => { void global.__readOnlyCtx.obs.on; }, (err) => err && err.code === 'needs-missing');
      // obs.events のみのプラグインは getStreamStatus を触ると needs-missing になる
      assert.throws(() => { void global.__lastObsCtx.obs.getStreamStatus; }, (err) => err && err.code === 'needs-missing');

      sock.emit('CurrentProgramSceneChanged', { sceneName: '寝るシーン' });
      assert.strictEqual(global.__obsEvSeen.length, 1);
      assert.deepStrictEqual(global.__obsEvSeen[0], { id: 'user-scene-watcher', mode: 'shadow', scene: '寝るシーン' });

      // reload しても古いリスナーが二重発火しないこと
      const reloadRes = await registry.reload('user-scene-watcher');
      assert.strictEqual(reloadRes.result, 'ok');
      sock.emit('CurrentProgramSceneChanged', { sceneName: '雑談' });
      assert.strictEqual(global.__obsEvSeen.length, 2, 'reload 後に古い購読が残っていないこと');
      assert.strictEqual(global.__obsEvSeen[1].scene, '雑談');
    } finally {
      conn.stop();
      delete global.__obsEvSeen;
      delete global.__lastObsCtx;
      delete global.__readOnlyCtx;
      delete global.__initialScene;
      delete global.__sceneList;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  if (failed) process.exit(1);
  console.log('[marust] obs-events tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
