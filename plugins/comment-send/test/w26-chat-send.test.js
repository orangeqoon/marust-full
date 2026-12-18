'use strict';

/**
 * w26: コメント送信（chat.send）。V2 から plugins/comment-send が出す（ctx.peers 経由）。
 * 本物の registry ＋ orchestrator ＋ api ＋ 本物の plugins/comment-send。サイトは一時フォルダの偽の sink だけ。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const { createApi } = require('../../../host/layer1/api');
const { createRegistry } = require('../../../host/layer1/plugin-registry');
const { createOrchestrator, createPeersBridge } = require('../../../host/layer1/orchestrator');
const { authorModeSource } = require('../../../test/helpers/author-modes');
const { WINDOW_ID } = require('../../../host/layer1/clients');

const CLI = path.join(__dirname, '..', '..', '..', 'cli', 'marust.js');
const REAL = path.join(__dirname, '..', '..', '..', 'plugins', 'comment-send');
const BODY = 'w26-body-UNIQUE-should-not-leak-past-twenty';

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(function () { console.log('ok ' + name); })
    .catch(function (err) {
      console.error('FAIL ' + name);
      throw err;
    });
}

function bus() {
  const events = [];
  return {
    events: events,
    publish: function (name, payload, info) {
      events.push({ name: name, payload: payload, info: info || {} });
      return events.length;
    },
    subscribe: function () { return function () {}; }
  };
}

// sinks: { 'sink-twitch': 'live', ... }。sendComment は globalThis.__w26.send(input, meta, id) へ渡る
async function world(sinks, options) {
  const o = options || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w26-'));
  const state = path.join(root, 'state');
  const builtin = path.join(root, 'builtin');
  fs.mkdirSync(path.join(state, 'services'), { recursive: true });
  fs.mkdirSync(path.join(state, 'plugins'), { recursive: true });
  fs.mkdirSync(builtin, { recursive: true });
  const core = { STATE_DIR: state };
  const modes = Object.assign({ 'comment-send': 'live' }, sinks);
  const setModes = function (map) { fs.writeFileSync(path.join(state, 'services', 'marust-modes.json'), JSON.stringify({ plugins: map })); };
  setModes(modes);
  const events = o.bus || bus();
  const logs = [];
  let orchestrator = null;
  const registry = createRegistry({
    core: core,
    appRoot: root,
    builtinRoot: builtin,
    authorRoot: path.join(root, 'no-author'),
    externalRoot: path.join(state, 'plugins'),
    bus: events,
    logger: function (_level, message) { logs.push(message); },
    peers: createPeersBridge(function () { return orchestrator; }),
    modeFor: function (id) { return orchestrator ? orchestrator.modeFor(id) : 'legacy'; }
  });
  orchestrator = createOrchestrator({ registry: registry, core: core, modeSource: authorModeSource(core), logger: function () {} });
  // 本物の comment-send（manifest を写し、index.js は本物へ向ける）
  const cs = path.join(builtin, 'comment-send');
  fs.mkdirSync(cs, { recursive: true });
  fs.copyFileSync(path.join(REAL, 'manifest.json'), path.join(cs, 'manifest.json'));
  fs.writeFileSync(path.join(cs, 'index.js'), 'module.exports = require(' + JSON.stringify(path.join(REAL, 'index.js')) + ');\n');
  Object.keys(sinks).forEach(function (id) {
    const dir = path.join(builtin, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: id, name: id, version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', provides: ['chat.sink@1'], timeouts: o.sinkTimeouts }));
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = { load() {}, start() {}, stop() {}, destroy() {}, health() { return { ok: true }; }, sendComment(a, b) { return globalThis.__w26.send(a, b, ' + JSON.stringify(id) + '); } };\n');
  });
  const api = createApi({
    core: core,
    pluginRegistry: registry,
    orchestrator: orchestrator,
    bus: events,
    audit: { write: function (row) { (o.audit || []).push(row); } },
    getState: function () { return { ok: true }; }
  });
  registry.attachApi(api);
  await registry.loadAll();
  return { api: api, registry: registry, orchestrator: orchestrator, bus: events, logs: logs, setModes: setModes, modes: modes, done: function () { fs.rmSync(root, { recursive: true, force: true }); } };
}

const win = { permissions: ['read', 'write'], kind: 'window', clientId: WINDOW_ID };

function deferred() {
  let release;
  const gate = new Promise(function (resolve) { release = resolve; });
  return { gate: gate, release: release };
}

async function main() {
  await test('parallel send returns one result per site', async function () {
    const gate = deferred();
    let started = 0;
    const seen = [];
    globalThis.__w26 = { send: function (input, meta) {
      started += 1;
      seen.push({ site: input.site, text: input.text, meta: meta });
      if (started === 2) gate.release();
      return gate.gate.then(function () { return { ok: input.site === 'twitch' }; });
    } };
    const w = await world({ 'sink-twitch': 'live', 'sink-kick': 'shadow' });
    try {
      const result = await w.api.call('chat.send', { text: 'hello', sites: ['twitch', 'kick'] }, { clientId: 'cli-1', kind: 'window', permissions: ['read', 'write'] });
      assert.strictEqual(started, 2);
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(result.results.map(function (row) { return row.site; }), ['twitch', 'kick']);
      assert.strictEqual(result.results[0].ok, true);
      assert.strictEqual(result.results[1].ok, false);
      assert.strictEqual(result.results[1].error, 'failed');
      assert.strictEqual(seen[0].meta.clientId, 'cli-1');
      assert.strictEqual(seen.find(function (row) { return row.site === 'twitch'; }).meta.dryRun, false);
      assert.strictEqual(seen.find(function (row) { return row.site === 'kick'; }).meta.dryRun, true);
      assert.ok(w.logs.some(function (line) { return line.indexOf('chat send count=2 ok=1') !== -1; }));
      assert.ok(!w.logs.join('\n').includes('hello'));
    } finally { w.done(); }
  });

  await test('missing and legacy sinks are named and not called', async function () {
    let calls = 0;
    globalThis.__w26 = { send: function () { calls += 1; return { ok: true }; } };
    const w = await world({ 'sink-youtube': 'legacy', 'sink-other': 'live' });
    try {
      const result = await w.api.call('chat.send', { text: 'hi', sites: ['youtube', 'twitch'] }, win);
      assert.strictEqual(calls, 0);
      assert.deepStrictEqual(result.results, [
        { site: 'youtube', ok: false, error: 'legacy' },
        { site: 'twitch', ok: false, error: 'no-sink' }
      ]);
    } finally { w.done(); }
  });

  await test('validation rejects text, sites, shape, and duplicates before calling', async function () {
    let calls = 0;
    globalThis.__w26 = { send: function () { calls += 1; return { ok: true }; } };
    const w = await world({ 'sink-twitch': 'live' });
    try {
      const say = function (p) { return w.api.call('chat.send', p, win); };
      assert.strictEqual((await say({ text: '', sites: ['twitch'] })).error, 'bad-text');
      assert.strictEqual((await say({ text: 'x'.repeat(201), sites: ['twitch'] })).error, 'text-length');
      assert.strictEqual((await say({ text: 'hi', sites: [] })).error, 'sites-length');
      assert.strictEqual((await say({ text: 'hi', sites: new Array(11).fill('a') })).error, 'sites-length');
      assert.strictEqual((await say({ text: 'hi', sites: ['Twitch'] })).error, 'bad-site');
      assert.strictEqual((await say({ text: 'hi', sites: ['twitch', 'twitch'] })).error, 'bad-site');
      assert.strictEqual(calls, 0);
    } finally { w.done(); }
  });

  await test('chat.sent keeps only a 20 character preview and does not publish chat.message', async function () {
    globalThis.__w26 = { send: function () { return { ok: true, dryRun: true }; } };
    const w = await world({ 'sink-twitch': 'live' });
    try {
      const result = await w.api.call('chat.send', { text: BODY, sites: ['twitch'] }, win);
      assert.strictEqual(result.results[0].dryRun, true);
      assert.ok(!JSON.stringify(result).includes(BODY));
      const sent = w.bus.events.filter(function (row) { return row.name === 'chat.sent'; });
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].payload.text, BODY.slice(0, 20));
      assert.ok(!JSON.stringify(w.bus.events).includes(BODY));
      assert.ok(!w.bus.events.some(function (row) { return row.name === 'chat.message'; }));
    } finally { w.done(); }
  });

  await test('chat.send is write, pending until approved; comment-send を切ると unknown-method', async function () {
    let calls = 0;
    globalThis.__w26 = { send: function (input) { calls += 1; return { ok: true, echo: input.text }; } };
    const audits = [];
    const w = await world({ 'sink-twitch': 'live' }, { audit: audits });
    try {
      const described = await w.api.call('api.describe', {}, win);
      const spec = described.methods.find(function (row) { return row.method === 'chat.send'; });
      assert.strictEqual(spec.permission, 'write');
      assert.strictEqual(spec.windowOnly, false);
      assert.strictEqual(spec.owner, 'comment-send');
      assert.strictEqual(spec.params.text.max, 200);
      assert.strictEqual(spec.params.sites.min, 1);
      assert.strictEqual(spec.params.sites.max, 10);

      const writeCtx = { permissions: ['read', 'write'], kind: 'native', clientId: 'cli-1', requiresApproval: true };
      const pending = await w.api.call('chat.send', { text: BODY, sites: ['twitch'] }, writeCtx);
      assert.strictEqual(pending.pending, true);
      assert.strictEqual(calls, 0);
      assert.ok(!JSON.stringify(pending).includes(BODY));
      const listed = await w.api.call('approval.list', {}, { permissions: ['read'], clientId: WINDOW_ID, kind: 'window' });
      assert.ok(listed.approvals.some(function (row) { return row.approvalId === pending.approvalId; }));
      assert.ok(!JSON.stringify(listed).includes(BODY));

      const approved = await w.api.call('approval.approve', { id: pending.approvalId }, { permissions: ['read', 'write'], kind: 'window', clientId: WINDOW_ID });
      assert.strictEqual(approved.ok, true);
      assert.strictEqual(calls, 1);
      assert.strictEqual(approved.result.results[0].ok, true);
      assert.ok(!JSON.stringify(approved).includes(BODY));
      assert.ok(!JSON.stringify(w.bus.events).includes(BODY));
      assert.ok(audits.some(function (row) { return row.method === 'chat.send' && row.paramNames.indexOf('text') !== -1; }));
      assert.ok(!JSON.stringify(audits).includes(BODY));

      const chatCtx = { permissions: ['read', 'chat-write'], kind: 'native', clientId: 'one', requiresApproval: true };
      assert.strictEqual((await w.api.call('chat.send', { text: 'hi', sites: ['twitch'] }, chatCtx)).error, 'forbidden');
      assert.strictEqual((await w.api.call('chat.send', { text: '', sites: ['twitch'] }, win)).error, 'bad-text');

      // 切る（legacy）と表から消える。入れ直すと戻る
      w.setModes(Object.assign({}, w.modes, { 'comment-send': 'legacy' }));
      assert.strictEqual((await w.api.call('chat.send', { text: 'hi', sites: ['twitch'] }, win)).error, 'unknown-method');
      const after = await w.api.call('api.describe', {}, win);
      assert.ok(!after.methods.some(function (row) { return row.method === 'chat.send'; }));
      w.setModes(Object.assign({}, w.modes, { 'comment-send': 'live' }));
      assert.strictEqual((await w.api.call('chat.send', { text: 'hi', sites: ['twitch'] }, win)).ok, true);

      // プラグインが無い api では chat.send そのものが無い
      const bare = createApi({ audit: { write: function () {} }, getState: function () { return { ok: true }; } });
      assert.strictEqual((await bare.call('chat.send', { text: 'hi', sites: ['twitch'] }, { permissions: ['read', 'write'], kind: 'native', clientId: 'cli-2' })).error, 'unknown-method');
    } finally { w.done(); }
  });

  await test('sendComment が時間切れなら、その行は timeout（相手の manifest の timeouts が先）', async function () {
    globalThis.__w26 = { send: function () { return new Promise(function () {}); } };
    const w = await world({ 'sink-twitch': 'live' }, { sinkTimeouts: { sendComment: 1200 } });
    try {
      const result = await w.api.call('chat.send', { text: 'hi', sites: ['twitch'] }, win);
      assert.deepStrictEqual(result.results, [{ site: 'twitch', ok: false, error: 'timeout' }]);
    } finally { w.done(); }
  });

  await test('全部 legacy に固定（forceLegacy）しても chat.send は表に残り、送る側が legacy で止める', async function () {
    let calls = 0;
    globalThis.__w26 = { send: function () { calls += 1; return { ok: true }; } };
    const w = await world({ 'sink-twitch': 'live' });
    try {
      w.orchestrator.forceLegacy('test');
      const result = await w.api.call('chat.send', { text: 'hi', sites: ['twitch'] }, win);
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(result.results, [{ site: 'twitch', ok: false, error: 'legacy' }]);
      assert.strictEqual(calls, 0);
    } finally { w.done(); }
  });

  await test('CLI say does not send without --yes', async function () {
    const ran = await runCli(['say', BODY, '--sites', 'twitch,kick']);
    assert.notStrictEqual(ran.code, 0);
    assert.ok(ran.stderr.includes('--yes'));
    assert.ok(!ran.stdout.includes(BODY));
    assert.ok(!ran.stderr.includes(BODY));
  });

  await test('CLI say --yes posts chat.send and does not print the whole body', async function () {
    const fake = fakeGateway();
    const port = await fake.listen();
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w26-cli-'));
    try {
      fs.mkdirSync(path.join(state, 'services'), { recursive: true });
      fs.writeFileSync(path.join(state, 'services', 'marust-cli.json'), JSON.stringify({
        token: 'ab'.repeat(32),
        name: 'CLI'
      }));
      const ran = await runCli(['say', 'hello there', '--sites', 'twitch, kick', '--yes', '--json', '--port', String(port)], {
        SCRIPTS_STATE: state
      });
      assert.strictEqual(ran.code, 0, ran.stderr + ran.stdout);
      const posted = fake.seen.find(function (row) { return row.method === 'chat.send'; });
      assert.ok(posted);
      assert.strictEqual(posted.params.text, 'hello there');
      assert.deepStrictEqual(posted.params.sites, ['twitch', 'kick']);
      const printed = JSON.parse(ran.stdout);
      assert.strictEqual(printed.ok, true);
      assert.ok(!ran.stdout.includes('hello there'));
    } finally {
      await fake.close();
      fs.rmSync(state, { recursive: true, force: true });
    }
  });
}

function runCli(args, env) {
  return new Promise(function (resolve, reject) {
    const child = spawn(process.execPath, [CLI].concat(args), {
      env: Object.assign({}, process.env, env || {}),
      cwd: path.join(__dirname, '..', '..', '..')
    });
    const out = [];
    const err = [];
    child.stdout.on('data', function (chunk) { out.push(chunk); });
    child.stderr.on('data', function (chunk) { err.push(chunk); });
    child.on('error', reject);
    child.on('close', function (code) {
      resolve({
        code: code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8')
      });
    });
  });
}

function fakeGateway() {
  const seen = [];
  const server = http.createServer(function (_req, res) {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', function (req, socket, head) {
    wss.handleUpgrade(req, socket, head, function (ws) {
      ws.on('message', function (data) {
        const msg = JSON.parse(data.toString());
        seen.push(msg);
        if (msg.method !== 'chat.send') return;
        const sites = msg.params && Array.isArray(msg.params.sites) ? msg.params.sites : [];
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            ok: true,
            results: sites.map(function (site) { return { site: site, ok: true }; })
          }
        }));
      });
    });
  });
  return {
    seen: seen,
    listen: function () {
      return new Promise(function (resolve) {
        server.listen(0, '127.0.0.1', function () { resolve(server.address().port); });
      });
    },
    close: function () {
      wss.clients.forEach(function (client) { client.close(); });
      return new Promise(function (resolve) { server.close(function () { resolve(); }); });
    }
  };
}

main().catch(function (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
