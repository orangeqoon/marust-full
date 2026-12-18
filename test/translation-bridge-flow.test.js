'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');
const { APP_ROOT, createRuntime } = require('./helpers/translation-bridge/runtime');

const bridgePlugin = require(path.join(
  APP_ROOT,
  '..',
  '..',
  'onecomme_plugins',
  'onecomme-plugin-marust',
  'plugin.js'
));

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(predicate, label, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await wait(20);
  }
  throw new Error('timeout: ' + label);
}

function bridgeSocket(url, token, handlers) {
  const ws = new WebSocket(url, {
    handshakeTimeout: 4000,
    headers: {
      Authorization: 'Bearer ' + token,
      // The production gateway currently validates this host literal. The
      // server itself is still bound to the test's ephemeral TCP port.
      Host: '127.0.0.1:18770'
    }
  });
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    handlers.close();
  };
  ws.on('open', () => handlers.open());
  ws.on('message', (data) => handlers.message(data.toString()));
  ws.on('close', finish);
  ws.on('error', () => handlers.error());
  ws.on('unexpected-response', (_request, response) => {
    response.resume();
    handlers.error();
  });
  return {
    send(text) { if (ws.readyState === WebSocket.OPEN) ws.send(text); },
    close() { try { ws.close(); } catch (_) {} }
  };
}

function rpc(runtime, token, method, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + runtime.serverPort + '/ws', {
      handshakeTimeout: 4000,
      headers: { Authorization: 'Bearer ' + token, Host: '127.0.0.1:18770' }
    });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch (_) {}
      reject(new Error('rpc timeout: ' + method));
    }, 4000);
    const done = (fn, value) => {
      clearTimeout(timer);
      try { ws.close(); } catch (_) {}
      fn(value);
    };
    ws.on('open', () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} })));
    ws.on('message', (data) => {
      let body;
      try { body = JSON.parse(data.toString()); } catch (error) { done(reject, error); return; }
      if (body && body.id === 1) done(resolve, body.result);
    });
    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode;
      response.resume();
      done(reject, new Error('unexpected websocket status ' + status));
    });
    ws.on('error', (error) => done(reject, error));
  });
}

function rejectedNativeSocket(runtime, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + runtime.serverPort + '/ws', {
      handshakeTimeout: 4000,
      headers: { Authorization: 'Bearer ' + token, Host: '127.0.0.1:18770' }
    });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch (_) {}
      reject(new Error('rejection timeout'));
    }, 4000);
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      const status = response.statusCode;
      response.resume();
      resolve(status);
    });
    ws.on('open', () => {
      clearTimeout(timer);
      try { ws.close(); } catch (_) {}
      reject(new Error('invalid native token was accepted'));
    });
    ws.on('error', () => {
      // ws emits error after an HTTP rejection on some Node/ws combinations;
      // unexpected-response is the assertion-bearing event.
    });
  });
}

function oneCommeComment(site, account, id, text) {
  return {
    service: site,
    name: account,
    data: {
      id,
      userId: 'user-' + id,
      name: 'viewer-' + site,
      comment: text,
      badges: ['member'],
      isOwner: false,
      hasGift: false,
      timestamp: '2026-11-10T00:00:00.000Z'
    }
  };
}

test('OneComme bridge reaches real gateway/inlet/registry and translates three sites offline', async () => {
  const runtime = await createRuntime();
  const bridgeDir = path.join(runtime.tempRoot, 'onecomme-state');
  fs.mkdirSync(bridgeDir, { recursive: true });
  const pair = runtime.clients.beginPairing({
    name: 'わんコメ',
    kind: 'native',
    permissions: ['read', 'chat-write']
  });
  assert.equal(pair.ok, true);
  assert.notEqual(runtime.serverPort, 18770, 'the test must never bind the live fixed port');

  let bridge;
  try {
    bridge = bridgePlugin.createBridge({
      dir: bridgeDir,
      marustHost: '127.0.0.1',
      marustPort: runtime.serverPort,
      onecommeHost: '127.0.0.1',
      onecommePort: runtime.oneCommePort,
      requestJson: runtime.requestJson,
      openSocket: bridgeSocket,
      transport: 'ws'
    });
    bridge.start();

    const paired = await bridge.handleRequest({ method: 'POST', body: { code: pair.code } });
    assert.equal(paired.code, 200);
    assert.equal(paired.body.success, true);
    assert.equal(Object.prototype.hasOwnProperty.call(paired.body, 'token'), false);
    const saved = JSON.parse(fs.readFileSync(path.join(bridgeDir, 'config.json'), 'utf8'));
    assert.equal(typeof saved.token, 'string');
    assert.equal(saved.siteMap && Object.keys(saved.siteMap).length, 0);

    await until(async () => {
      const view = await bridge.handleRequest({ method: 'GET' });
      return view.body.connection.state === 'connected';
    }, 'bridge websocket connected');
    const mapped = await bridge.handleRequest({
      method: 'POST',
      body: { siteMap: { kick: 'oc-kick', youtube: 'oc-youtube', twitch: 'oc-twitch' } }
    });
    assert.equal(mapped.code, 200);
    assert.deepEqual(mapped.body.config.siteMap, { kick: 'oc-kick', youtube: 'oc-youtube', twitch: 'oc-twitch' });

    bridge.onSubscribe('comments', [{comments: [
      oneCommeComment('kick', 'kick-frame', 'k1', 'hello kick'),
      oneCommeComment('youtube', 'youtube-frame', 'y1', 'hello youtube'),
      oneCommeComment('twitch', 'twitch-frame', 't1', 'hello twitch')
    ], userNameMap: {}, options: {}}]);
    // The bridge's site:id guard must suppress a duplicate before it reaches
    // the gateway; the real chat inlet also has its own duplicate guard.
    bridge.onSubscribe('comments', [{comments:[oneCommeComment('kick', 'kick-frame', 'k1', 'hello kick')]}]);
    await until(async () => {
      const view = await bridge.handleRequest({ method: 'GET' });
      return view.body.connection.publishCount === 3;
    }, 'bridge published three unique comments');

    const observer = runtime.clients.issueNative({ name: 'translation observer', permissions: ['read'] });
    assert.equal(observer.ok, true);
    await until(async () => {
      const status = await rpc(runtime, observer.token, 'plugin.chat-kick-translator.getStatus', {});
      return status && status.state === 'ready' && status.translated === 3 && status.posted === 3;
    }, 'three translated and posted messages');
    const status = await rpc(runtime, observer.token, 'plugin.chat-kick-translator.getStatus', {});
    assert.equal(status.mode, 'live');
    assert.equal(status.state, 'ready');
    assert.equal(status.seen, 3);
    assert.equal(status.translated, 3);
    assert.equal(status.posted, 3);
    assert.deepEqual(
      Object.fromEntries(Object.entries(status.sites).map(([site, row]) => [site, [row.seen, row.translated, row.posted]])),
      { kick: [1, 1, 1], youtube: [1, 1, 1], twitch: [1, 1, 1] }
    );
    assert.deepEqual(runtime.sinkCalls.map((call) => call.id).sort(), ['sink-kick', 'sink-twitch', 'sink-youtube']);
    assert.ok(runtime.sinkCalls.every((call) => call.args[1].dryRun === false));
    assert.equal(runtime.fetchCalls.length, 3);
    assert.ok(runtime.fetchCalls.every((url) => new URL(url).hostname === 'translate.googleapis.com'));
    assert.equal(runtime.oneCommeRequests.filter((row) => row.path === '/api/comments').length, 0, 'no live OneComme post');

    const guarded = runtime.clients.issueNative({ name: 'source guard', permissions: ['read', 'chat-write'] });
    assert.equal(guarded.ok, true);
    const duplicate = await rpc(runtime, guarded.token, 'chat.publish', {
      source: 'onecomme',
      messages: [
        { id: 'k1', site: 'kick', account: 'kick-frame', userId: 'user-k1', name: 'viewer-kick', text: 'hello kick', at: '2026-11-10T00:00:00.000Z' }
      ]
    });
    assert.deepEqual(duplicate, { ok: true, accepted: 0, duplicate: 1, dropped: 0, rejected: 0, ignored: 0 });
    const reserved = await rpc(runtime, guarded.token, 'chat.publish', {
      source: 'chat-kick-translator',
      messages: [
        { id: 'reserved', site: 'kick', account: 'kick-frame', userId: 'u-reserved', name: 'reserved', text: 'must reject', at: '2026-11-10T00:00:00.000Z' }
      ]
    });
    assert.deepEqual(reserved, { ok: true, accepted: 0, duplicate: 0, dropped: 0, rejected: 1, ignored: 0 });
    assert.equal((await rpc(runtime, observer.token, 'plugin.chat-kick-translator.getStatus', {})).seen, 3);

    assert.equal(await rejectedNativeSocket(runtime, 'invalid-native-token-for-test'), 401);
  } finally {
    if (bridge) bridge.stop();
    runtime.restoreFetch();
    await runtime.close();
  }
});
