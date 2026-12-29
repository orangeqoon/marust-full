'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createWsServer, isLoopbackAddress } = require('../lib/ws-server');
const { createSttServer } = require('../lib/stt-server');
const {
  createYukaconeBridge,
  readYukaconePortFromFile,
  checkObsVoiceConflict
} = require('../lib/yukacone-bridge');
const { createVoiceChromeStt } = require('../index');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function tick() {
      if (predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('waitFor timeout'));
      }
      setTimeout(tick, 20);
    }
    tick();
  });
}

test('isLoopbackAddress allows only local loopback addresses', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.10'), false);
  assert.equal(isLoopbackAddress(''), false);
});

test('ws-server handles short and >126B UTF-8 frames and broadcasts', async () => {
  const received = [];
  const wsServer = createWsServer({
    path: '/ws',
    onMessage: (msg) => received.push(msg)
  });

  const httpServer = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  httpServer.on('upgrade', (req, sock, head) => wsServer.handleUpgrade(req, sock, head));

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;

  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const clientMsgs = [];
  client.onmessage = (ev) => clientMsgs.push(ev.data);

  await new Promise((resolve, reject) => {
    client.onopen = resolve;
    client.onerror = reject;
  });

  const shortMsg = 'こんにちは';
  const longMsg = 'あ'.repeat(80); // 240 bytes UTF-8 (> 126B extended length)
  client.send(shortMsg);
  client.send(longMsg);

  await waitFor(() => received.length === 2);
  assert.deepEqual(received, [shortMsg, longMsg]);

  wsServer.broadcast('{"type":"ping"}');
  await waitFor(() => clientMsgs.length === 1);
  assert.equal(clientMsgs[0], '{"type":"ping"}');

  client.close();
  await waitFor(() => wsServer.clientCount() === 0);
  wsServer.closeAll();
  await new Promise((resolve) => httpServer.close(resolve));
});

test('stt-server serves recognizer assets, deduplicates finals, and forwards to voice-inlet & yukacone', async () => {
  const inletPosts = [];
  const inletServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      inletPosts.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => inletServer.listen(0, '127.0.0.1', resolve));
  const inletPort = inletServer.address().port;

  const yncInterim = [];
  const yncFinal = [];
  const mockBridge = {
    sendInterim: (t) => yncInterim.push(t),
    sendFinal: (t) => yncFinal.push(t)
  };
  const finals = [];
  const interims = [];

  const stt = createSttServer({
    port: 0,
    voiceInletUrl: `http://127.0.0.1:${inletPort}/voice`,
    dedupeMs: 1500,
    yukaconeBridge: mockBridge,
    onInterim: (ev) => interims.push(ev),
    onFinal: (ev) => finals.push(ev)
  });

  await stt.start(0);
  const port = stt.getPort();

  const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(htmlRes.status, 200);
  const jsRes = await fetch(`http://127.0.0.1:${port}/recognizer.js`);
  assert.equal(jsRes.status, 200);
  const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(healthRes.status, 200);

  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((resolve) => { client.onopen = resolve; });

  client.send(JSON.stringify({ type: 'interim', text: 'きっちん', sessionId: 's1' }));
  client.send(JSON.stringify({ type: 'final', text: 'キッチンカメラ付けて', sessionId: 's1', utteranceId: 'u1' }));
  // Duplicate utteranceId and duplicate text within 1.5s should both be dropped
  client.send(JSON.stringify({ type: 'final', text: 'キッチンカメラ付けて', sessionId: 's1', utteranceId: 'u1' }));
  client.send(JSON.stringify({ type: 'final', text: 'キッチンカメラ付けて', sessionId: 's1', utteranceId: 'u2' }));

  await waitFor(() => inletPosts.length === 1 && interims.length === 1);
  await wait(80);

  assert.equal(inletPosts.length, 1);
  assert.equal(inletPosts[0].text, 'キッチンカメラ付けて');
  assert.equal(inletPosts[0].source, 'marust-chrome-stt');
  assert.deepEqual(yncInterim, ['きっちん']);
  assert.deepEqual(yncFinal, ['キッチンカメラ付けて']);
  assert.equal(finals.length, 1);

  client.close();
  await stt.stop();
  await new Promise((resolve) => inletServer.close(resolve));
});

test('yukacone-bridge parses port.js, detects OBSVoice conflict, and sends @interim / final', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcs-ync-'));
  const portJs = path.join(tmpDir, 'port.js');
  fs.writeFileSync(portJs, "let websocketPort=31234;\nlet httpUrl='http://127.0.0.1:15521';\n", 'utf8');
  assert.equal(readYukaconePortFromFile(portJs), 31234);

  const obsCfg = path.join(tmpDir, 'Plugin_OrangeQoon_OBSVoice.config');
  fs.writeFileSync(obsCfg, JSON.stringify({ Enabled: true, BridgeEnabled: true }), 'utf8');
  assert.equal(checkObsVoiceConflict(obsCfg).conflict, true);

  fs.writeFileSync(obsCfg, JSON.stringify({ Enabled: true, BridgeEnabled: false }), 'utf8');
  assert.equal(checkObsVoiceConflict(obsCfg).conflict, false);

  // Start mock Yukacone WS server
  const yncReceived = [];
  const yncWs = createWsServer({
    path: '/',
    onMessage: (m) => yncReceived.push(m)
  });
  const yncHttp = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  yncHttp.on('upgrade', (req, sock, head) => yncWs.handleUpgrade(req, sock, head));
  await new Promise((resolve) => yncHttp.listen(0, '127.0.0.1', resolve));
  const yncPort = yncHttp.address().port;

  const bridge = createYukaconeBridge({
    enabled: true,
    sendInterim: true,
    portMode: 'fixed',
    fixedPort: yncPort,
    obsVoiceConfigPath: obsCfg
  });

  bridge.connect();
  await waitFor(() => bridge.getStatus().connected === true);

  assert.equal(bridge.sendInterim('てすと'), true);
  assert.equal(bridge.sendFinal('テスト確定'), true);

  await waitFor(() => yncReceived.length === 2);
  assert.deepEqual(yncReceived, ['@てすと', 'テスト確定']);

  // Enable conflict -> force refresh conflict cache and verify sending is blocked
  fs.writeFileSync(obsCfg, JSON.stringify({ Enabled: true, BridgeEnabled: true }), 'utf8');
  assert.equal(bridge.checkConflict(true).conflict, true);
  assert.equal(bridge.sendFinal('ブロックされるべき'), false);
  assert.equal(bridge.getStatus().blockedByConflict, true);

  bridge.destroy();
  await wait(50);
  // Ensure "@@QUIT" was NOT sent
  assert.equal(yncReceived.includes('@@QUIT'), false);

  yncWs.closeAll();
  await new Promise((resolve) => yncHttp.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('plugin lifecycle: legacy guard, live start without chrome, testEmit, settings persistence, and destroy', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'vcs-plugin-'));
  const events = [];
  let currentMode = 'legacy';

  const plugin = createVoiceChromeStt({
    fetch: async () => ({ ok: true, status: 200 })
  });

  plugin.load({
    dataDir: tmpData,
    mode: () => currentMode,
    logger: () => {},
    events: { NAMES: { PLUGIN_DATA_CHANGED: 'plugin.dataChanged' } },
    bus: { publish: (name, payload) => events.push({ name, payload }) }
  });

  // Legacy mode blocks start and testEmit
  const legacyRes = await plugin.actions.start({ launchChrome: false });
  assert.equal(legacyRes.ok, false);
  assert.equal(legacyRes.error, 'mode-legacy');
  assert.equal(plugin.actions.testEmit({ text: '拒否' }).error, 'mode-legacy');

  // Switch to live and save unused test port
  currentMode = 'live';
  const saved = await plugin.actions.saveSettings({
    settings: { port: 18799, lang: 'ja-JP', forwardToVoiceInlet: true }
  });
  assert.equal(saved.ok, true);
  assert.equal(fs.existsSync(path.join(tmpData, 'settings.json')), true);

  const started = await plugin.actions.start({ launchChrome: false });
  assert.equal(started.ok, true);
  assert.equal(started.status.server.listening, true);

  const emitted = plugin.actions.testEmit({ text: 'タイマー5分' });
  assert.equal(emitted.ok, true);

  const recent = plugin.actions.getRecent({ limit: 5 });
  assert.equal(recent.ok, true);
  assert.equal(recent.finals.length, 1);
  assert.equal(recent.finals[0].text, 'タイマー5分');

  assert.ok(events.some((e) => e.payload && e.payload.topic === 'voice.stt.final'));

  await plugin.destroy();
  assert.equal(plugin.actions.getStatus().server.listening, false);
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('stt-server: debounces interim forwarding with isInterim=true and cancels pending interim on final', async () => {
  const { createSttServer } = require('../lib/stt-server');
  const forwarded = [];

  const srv = createSttServer({
    port: 18805,
    interimDebounceMs: 40,
    fetch: async (_url, init) => {
      forwarded.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
  });

  await srv.start(18805);
  try {
    // 1. Send interim -> debounced forward after 40ms with isInterim: true
    srv._handleWsMessageForTest(JSON.stringify({ type: 'interim', text: 'カメラつけて' }));
    assert.equal(forwarded.length, 0);
    await wait(70);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].text, 'カメラつけて');
    assert.equal(forwarded[0].isInterim, true);

    // 2. Send interim followed immediately by final -> pending interim cancelled, only final forwarded
    srv._handleWsMessageForTest(JSON.stringify({ type: 'interim', text: '顔面に' }));
    srv._handleWsMessageForTest(JSON.stringify({ type: 'final', text: '顔面に変えて', utteranceId: 'f-10' }));
    await wait(70);
    assert.equal(forwarded.length, 2);
    assert.equal(forwarded[1].text, '顔面に変えて');
    assert.equal(forwarded[1].isInterim, false);
  } finally {
    await srv.stop();
  }
});

test('stt-server: logs diag events with appropriate level and fields', async () => {
  const logs = [];
  const srv = createSttServer({
    port: 18806,
    logger: (level, message) => logs.push({ level, message })
  });

  await srv.start(18806);
  try {
    srv._handleWsMessageForTest(JSON.stringify({
      type: 'diag',
      event: 'started',
      rawTrack: true,
      gapMs: 312.4
    }));
    srv._handleWsMessageForTest(JSON.stringify({
      type: 'diag',
      event: 'recovered',
      reason: 'stuck-starting',
      count: 1,
      idleMs: 8500
    }));
    srv._handleWsMessageForTest(JSON.stringify({
      type: 'diag',
      event: 'track-fallback',
      reason: 'stalled',
      count: 2
    }));

    assert.ok(logs.some((l) => l.level === 'info' && l.message.includes('[STT:diag] started') && l.message.includes('rawTrack=true') && l.message.includes('gapMs=312')));
    assert.ok(logs.some((l) => l.level === 'warn' && l.message.includes('[STT:diag] recovered') && l.message.includes('reason=stuck-starting') && l.message.includes('count=1')));
    assert.ok(logs.some((l) => l.level === 'warn' && l.message.includes('[STT:diag] track-fallback') && l.message.includes('reason=stalled') && l.message.includes('count=2')));
  } finally {
    await srv.stop();
  }
});
