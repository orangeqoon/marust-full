'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createCore } = require('../../../host/core/core-bridge');
const { createEventBus } = require('../../../host/core/event-bus');
const { createRegistry } = require('../../../host/layer1/plugin-registry');
const { createGateway } = require('../../../host/layer1/gateway');
const { createApi } = require('../../../host/layer1/api');
const { createClients } = require('../../../host/layer1/clients');
const { createChatPort } = require('../../../host/layer1/chat-port');

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function copyPlugin(source, root, id) {
  fs.cpSync(source, path.join(root, id), { recursive: true });
}

function responseJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function requestJson(spec, marustPort) {
  const payload = spec.body == null ? null : Buffer.from(JSON.stringify(spec.body), 'utf8');
  const isMarust = Number(spec.port) === Number(marustPort);
  const headers = {
    Accept: 'application/json',
    // gateway host validation is frozen to the production host while the test
    // binds an ephemeral port; the TCP destination remains the ephemeral port.
    Host: isMarust ? '127.0.0.1:18770' : '127.0.0.1:' + String(spec.port)
  };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(payload.length);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: spec.host,
      port: spec.port,
      path: spec.path,
      method: spec.method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (text) {
          try { json = JSON.parse(text); } catch (_) { /* response is still observable */ }
        }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createRuntime(options) {
  const opts = options || {};
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-translation-bridge-'));
  const stateDir = path.join(tempRoot, 'state');
  const builtinRoot = path.join(tempRoot, 'plugins');
  const authorRoot = path.join(tempRoot, 'plugins-author');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(builtinRoot, { recursive: true });
  fs.mkdirSync(authorRoot, { recursive: true });
  copyPlugin(path.join(APP_ROOT, 'plugins', 'chat-inlet'), builtinRoot, 'chat-inlet');
  copyPlugin(path.join(APP_ROOT, 'plugins-author', 'chat-kick-translator'), authorRoot, 'chat-kick-translator');

  const config = Object.assign({
    homeLang: 'ja',
    foreignLang: 'en',
    outputPrefix: '[TR]',
    showAuthor: true,
    minIntervalMs: 0,
    maxTranslationConcurrency: 3,
    maxBacklog: 20,
    maxSendBacklog: 20,
    messageTtlMs: 30000,
    translationTimeoutMs: 2000,
    sendTimeoutMs: 2000,
    queueTtlMs: 30000,
    historyLimit: 20,
    sites: {
      kick: { account: 'kick-frame', translate: true, display: true, post: true },
      youtube: { account: 'youtube-frame', translate: true, display: true, post: true },
      twitch: { account: 'twitch-frame', translate: true, display: true, post: true }
    }
  }, opts.translatorConfig || {});
  writeJson(path.join(stateDir, 'data', 'marust', 'plugins', 'chat-kick-translator', 'config.json'), config);

  const realCore = createCore({
    locator: null,
    local: { env: { MARUST_STATE: stateDir }, appRoot: APP_ROOT }
  });
  const core = Object.assign({}, realCore, { STATE_DIR: stateDir });
  const bus = createEventBus({ logger: () => {} });
  const sinkCalls = [];
  const peers = {
    list: () => ['sink-kick', 'sink-youtube', 'sink-twitch'],
    run: async (_owner, id, method, args) => {
      if (method !== 'sendComment' || !/^sink-(kick|youtube|twitch)$/.test(id)) {
        return { result: 'error', message: 'unexpected-peer' };
      }
      sinkCalls.push({ id, args });
      return { result: 'ok', value: { ok: true, dryRun: !!(args[1] && args[1].dryRun) } };
    }
  };
  const modeFor = (id) => id === 'chat-inlet' || id === 'chat-kick-translator' ? 'live' : 'legacy';
  const registry = createRegistry({
    core,
    appRoot: APP_ROOT,
    setDirs: [
      { dir: builtinRoot, source: 'set', author: false },
      { dir: authorRoot, source: 'set', author: true }
    ],
    externalRoot: path.join(stateDir, 'plugins'),
    bus,
    modeFor,
    tierFor: () => 'advanced',
    logger: () => {},
    peers
  });

  const clients = createClients({ core });
  clients.ensureWindowClient();
  const chat = createChatPort(() => registry);
  const api = createApi({
    core,
    registry,
    pluginRegistry: registry,
    clients,
    chat,
    bus,
    getState: () => ({ product: 'marust', mode: 'live' }),
    devMode: { get: () => ({ devMode: true }) }
  });
  const receiver = { handle: () => false };
  const gateway = createGateway({
    core,
    receiver,
    clients,
    api,
    bus,
    plugins: registry,
    uiRoot: path.join(APP_ROOT, 'ui')
  });

  let serverPort = 0;
  let oneComme = null;
  let oneCommePort = 0;
  let closed = false;
  const runtime = {
    tempRoot,
    stateDir,
    core,
    bus,
    registry,
    clients,
    chat,
    api,
    gateway,
    sinkCalls,
    oneCommeRequests: [],
    get serverPort() { return serverPort; },
    get oneCommePort() { return oneCommePort; },
    requestJson: (spec) => requestJson(spec, serverPort),
    async close() {
      if (closed) return;
      closed = true;
      for (const rec of registry.getRunning()) {
        try { if (rec.instance && typeof rec.instance.stop === 'function') await rec.instance.stop(rec.ctx); } catch (_) {}
        try { if (rec.instance && typeof rec.instance.destroy === 'function') await rec.instance.destroy(rec.ctx); } catch (_) {}
      }
      try { gateway.close(); } catch (_) {}
      if (gateway.server && gateway.server.listening) await closeServer(gateway.server);
      await closeServer(oneComme);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  };

  oneComme = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const row = { method: req.method, path: url.pathname };
    if (req.method === 'GET' && url.pathname === '/api/services') {
      runtime.oneCommeRequests.push(row);
      responseJson(res, 200, [
        { id: 'oc-kick', name: 'marust:kick', enabled: true },
        { id: 'oc-youtube', name: 'marust:youtube', enabled: true },
        { id: 'oc-twitch', name: 'marust:twitch', enabled: true }
      ]);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/comments') {
      row.body = await readJson(req);
      runtime.oneCommeRequests.push(row);
      responseJson(res, 200, {});
      return;
    }
    runtime.oneCommeRequests.push(row);
    responseJson(res, 404, {});
  });
  oneCommePort = await listen(oneComme);
  await gateway.listen(0);
  serverPort = gateway.server.address().port;
  if (!Number.isInteger(serverPort) || serverPort <= 0) throw new Error('gateway did not bind an ephemeral port');

  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  const fakeFetch = async (url) => {
    fetchCalls.push(String(url));
    const parsed = new URL(String(url));
    if (parsed.hostname !== 'translate.googleapis.com') throw new Error('external fetch blocked');
    const text = parsed.searchParams.get('q') || '';
    return {
      ok: true,
      async json() { return [[[`JA:${text}`]], null, 'en']; }
    };
  };
  globalThis.fetch = fakeFetch;
  runtime.fetchCalls = fetchCalls;
  runtime.restoreFetch = () => { globalThis.fetch = originalFetch; };
  try {
    const rows = await registry.loadAll();
    const inlet = rows.find((row) => row.id === 'chat-inlet');
    const translator = rows.find((row) => row.id === 'chat-kick-translator');
    if (!inlet || inlet.status !== 'running' || !translator || translator.status !== 'running') {
      throw new Error('isolated plugin set did not start: ' + JSON.stringify({ inlet, translator }));
    }
    registry.attachApi(api);
    return runtime;
  } catch (error) {
    runtime.restoreFetch();
    await runtime.close();
    throw error;
  }
}

module.exports = {
  APP_ROOT,
  createRuntime,
  closeServer,
  listen,
  readJson,
  requestJson
};
