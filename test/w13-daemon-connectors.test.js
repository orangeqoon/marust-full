'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const realFetch = global.fetch;
global.fetch = async function blockedFetch() {
  throw new Error('real fetch blocked');
};

const { createRegistry } = require('../host/layer1/plugin-registry');
const { createExtViewers } = require('../plugins-author/ext-viewers');
const { createExtMonitor } = require('../plugins-author/ext-monitor');
const { createExtNico } = require('../plugins-author/ext-nico');

const ROOT = path.join(__dirname, '..');
const NOW = new Date(2026, 9, 4, 12, 0, 0);
const NOW_SEC = Math.floor(NOW.getTime() / 1000);
const PLUGINS = ['ext-viewers', 'ext-monitor', 'ext-nico'];
const BANNED = [
  { re: /\bPOST\b/, label: 'POST' },
  { re: /\bPUT\b/, label: 'PUT' },
  { re: /\bPATCH\b/, label: 'PATCH' },
  { re: /\bDELETE\b/, label: 'DELETE' },
  { re: /\/end\b/, label: '/end' }
];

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

function localDay(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function jsonResponse(status, body, extra) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = Object.assign({}, extra || {});
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: {
      get(name) {
        const key = String(name || '').toLowerCase();
        if (key === 'content-length' && headers['content-length'] != null) return String(headers['content-length']);
        return null;
      }
    },
    async text() {
      if (headers.throwText) throw new Error('text should not be read');
      return text;
    }
  };
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function guardFetch(port, calls) {
  return async function guarded(url, init) {
    const parsed = new URL(String(url));
    const method = init && init.method ? String(init.method).toUpperCase() : 'GET';
    calls.push({ url: String(url), method: method, init: init || {} });
    if (parsed.protocol !== 'http:') throw new Error('protocol');
    if (parsed.hostname !== '127.0.0.1') throw new Error('host');
    if (String(parsed.port) !== String(port)) throw new Error('port');
    if (method !== 'GET') throw new Error('method');
    if (init && init.body != null) throw new Error('body');
    return realFetch(url, init);
  };
}

function boot(factory, id, options) {
  const opts = options || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w13-' + id + '-'));
  const calls = [];
  const published = [];
  const overlays = [];
  const logs = [];
  let mode = opts.mode || 'shadow';
  if (opts.config) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(opts.config));
  const plugin = factory({
    fetch: opts.fetch || async function fetch(url, init) {
      calls.push({ url: String(url), method: init && init.method, init: init || {} });
      if (opts.onFetch) return opts.onFetch(url, init, calls);
      return jsonResponse(200, opts.body == null ? {} : opts.body);
    },
    now: opts.now || function () { return new Date(NOW.getTime()); },
    schedule: opts.schedule
  });
  const ctx = {
    id: id,
    dataDir: dir,
    mode() { return mode; },
    logger(level, message) { logs.push(String(message)); },
    bus: {
      publish(name, payload) {
        published.push({ name: name, payload: payload });
        return 1;
      }
    },
    overlay: {
      publish(name, values) {
        overlays.push({ name: name, values: values });
        return { ok: true, values: values };
      }
    }
  };
  plugin.load(ctx);
  return {
    plugin: plugin,
    ctx: ctx,
    dir: dir,
    calls: calls,
    published: published,
    overlays: overlays,
    logs: logs,
    setMode(next) { mode = next; }
  };
}

function jsFiles(dir, out) {
  const names = fs.readdirSync(dir);
  for (let i = 0; i < names.length; i += 1) {
    const abs = path.join(dir, names[i]);
    if (fs.statSync(abs).isDirectory()) jsFiles(abs, out);
    else if (names[i].endsWith('.js')) out.push(abs);
  }
  return out;
}

async function main() {
  await test('manifests are v2 inproc legacy and the registry accepts them', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w13-reg-'));
    try {
      const registry = createRegistry({
        appRoot: ROOT,
        core: { STATE_DIR: stateDir },
        logger() {}
      });
      const rows = registry.discover();
      for (let i = 0; i < PLUGINS.length; i += 1) {
        const id = PLUGINS[i];
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins-author', id, 'manifest.json'), 'utf8'));
        assert.strictEqual(manifest.id, id);
        assert.strictEqual(manifest.manifestVersion, 2);
        assert.strictEqual(manifest.runtime, 'inproc');
        assert.strictEqual(manifest.defaultMode, 'legacy');
        assert.strictEqual(manifest.kind, 'integration');
        assert.deepStrictEqual(manifest.provides, ['ui.panel@1']);
        assert.strictEqual(manifest.configSchema, 'config.schema.json');
        assert.strictEqual(manifest.actions.getStatus, 'read');
        assert.strictEqual(manifest.panels.length, 1);
        assert.strictEqual(manifest.panels[0].file, 'ui/panel.html');
        assert.ok(fs.existsSync(path.join(ROOT, 'plugins-author', id, 'config.schema.json')));
        const found = rows.filter((rec) => rec.id === id);
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0].status, 'accepted', found[0].reason);
      }
      const viewers = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins-author', 'ext-viewers', 'manifest.json'), 'utf8'));
      assert.deepStrictEqual(viewers.overlays[0].fields, [
        'total', 'youtube', 'twitch', 'kick', 'niconico', 'fc2', 'twitcasting', 'picarto', 'rumble', 'soop', 'kukulu'
      ]);
      const nico = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins-author', 'ext-nico', 'manifest.json'), 'utf8'));
      assert.strictEqual(JSON.stringify(nico.provides).indexOf('stream.slot'), -1);
      const events = fs.readFileSync(path.join(ROOT, 'host', 'core', 'events.js'), 'utf8');
      assert.ok(events.indexOf('destination.observed') !== -1);
    } finally {
      rimraf(stateDir);
    }
  });

  await test('plugin sources issue GET only', async () => {
    const files = [];
    for (let i = 0; i < PLUGINS.length; i += 1) jsFiles(path.join(ROOT, 'plugins-author', PLUGINS[i]), files);
    assert.ok(files.length >= 6);
    for (let i = 0; i < files.length; i += 1) {
      const text = fs.readFileSync(files[i], 'utf8');
      for (let j = 0; j < BANNED.length; j += 1) {
        assert.strictEqual(BANNED[j].re.test(text), false, files[i] + ' ' + BANNED[j].label);
      }
    }
  });

  await test('legacy does not fetch and shadow and live both GET', async () => {
    const specs = [
      [createExtViewers, 'ext-viewers', '/api/series'],
      [createExtMonitor, 'ext-monitor', '/api/status'],
      [createExtNico, 'ext-nico', '/status']
    ];
    for (let i = 0; i < specs.length; i += 1) {
      let hit = 0;
      const legacy = boot(specs[i][0], specs[i][1], {
        mode: 'legacy',
        fetch: async function fail() {
          hit += 1;
          throw new Error('legacy fetched');
        }
      });
      try {
        legacy.plugin.start();
        await legacy.plugin.pollOnce();
        assert.strictEqual(hit, 0);
        assert.strictEqual(legacy.published.length, 0);
        assert.strictEqual(legacy.plugin.actions.getStatus().label, '通信しない');
      } finally {
        legacy.plugin.destroy();
        rimraf(legacy.dir);
      }
      for (const mode of ['shadow', 'live']) {
        const box = boot(specs[i][0], specs[i][1], {
          mode: mode,
          body: mode === 'ext-nico' ? { programId: 'lv1', status: 'TEST' } : []
        });
        try {
          if (specs[i][1] === 'ext-nico') {
            box.plugin = createExtNico({
              fetch: async function fetch(url, init) {
                box.calls.push({ url: String(url), method: init && init.method, init: init || {} });
                return jsonResponse(200, { programId: 'lv1', status: 'TEST' });
              },
              now() { return new Date(NOW.getTime()); }
            });
            box.plugin.load(box.ctx);
          }
          if (specs[i][1] === 'ext-monitor') {
            box.plugin = createExtMonitor({
              fetch: async function fetch(url, init) {
                box.calls.push({ url: String(url), method: init && init.method, init: init || {} });
                return jsonResponse(200, { streaming: false, anomalies: [] });
              },
              now() { return new Date(NOW.getTime()); }
            });
            box.plugin.load(box.ctx);
          }
          await box.plugin.pollOnce();
          assert.strictEqual(box.calls.length, 1, specs[i][1] + ' ' + mode);
          assert.strictEqual(box.calls[0].method, 'GET');
          assert.strictEqual(box.calls[0].init.redirect, 'manual');
          assert.ok(box.calls[0].init.body == null);
          const parsed = new URL(box.calls[0].url);
          assert.strictEqual(parsed.protocol, 'http:');
          assert.strictEqual(parsed.hostname, '127.0.0.1');
          assert.strictEqual(parsed.pathname, specs[i][2]);
        } finally {
          box.plugin.destroy();
          rimraf(box.dir);
        }
      }
    }
  });

  await test('a stopped peer does not throw', async () => {
    const specs = [
      [createExtViewers, 'ext-viewers'],
      [createExtMonitor, 'ext-monitor'],
      [createExtNico, 'ext-nico']
    ];
    for (let i = 0; i < specs.length; i += 1) {
      const box = boot(specs[i][0], specs[i][1], {
        fetch: async function down() { throw new Error('ECONNREFUSED'); }
      });
      try {
        const result = await box.plugin.pollOnce();
        assert.strictEqual(result.ok, true);
        const status = box.plugin.actions.getStatus();
        assert.strictEqual(status.ok, true);
        assert.strictEqual(status.link, 'down');
        assert.strictEqual(status.label, '未接続');
        assert.strictEqual(box.published.length, 0);
      } finally {
        box.plugin.destroy();
        rimraf(box.dir);
      }
    }
  });

  await test('viewers publishes fresh counts and overlay fields', async () => {
    const seen = [];
    const server = await listen((req, res) => {
      seen.push({ method: req.method, url: req.url });
      if (req.method !== 'GET') {
        res.writeHead(405);
        res.end('no');
        return;
      }
      const body = [
        { ts: NOW_SEC - 4, site: '#YouTube', viewers: 3 },
        { ts: NOW_SEC - 5, site: 'YouTube', viewers: 1 },
        { ts: NOW_SEC - 10, site: 'Picarto', viewers: 4 },
        { ts: NOW_SEC - 8, site: 'FC2', viewers: 2 },
        { ts: NOW_SEC - 500, site: 'Twitch', viewers: 99 },
        { ts: NOW_SEC - 3, site: 'Mystery', viewers: 5 },
        { ts: NOW_SEC - 2, site: 'Twitch', viewers: 1.5 }
      ];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    const port = server.address().port;
    const calls = [];
    const box = boot(createExtViewers, 'ext-viewers', {
      config: { baseUrl: 'http://127.0.0.1:' + port + '/ignored' },
      fetch: guardFetch(port, calls)
    });
    try {
      await box.plugin.pollOnce();
      assert.deepStrictEqual(seen.map((row) => row.method), ['GET']);
      const url = new URL(calls[0].url);
      assert.strictEqual(url.pathname, '/api/series');
      assert.strictEqual(url.searchParams.get('day'), localDay(NOW));
      assert.strictEqual(url.pathname.indexOf('ignored'), -1);
      const status = box.plugin.actions.getStatus();
      assert.strictEqual(status.link, 'up');
      assert.strictEqual(status.label, '接続中');
      assert.strictEqual(status.total, 14);
      const youtube = status.sites.find((row) => row.site === 'youtube');
      const picarto = status.sites.find((row) => row.site === 'picarto');
      const fc2 = status.sites.find((row) => row.site === 'fc2');
      const mystery = status.sites.find((row) => row.name === 'Mystery');
      assert.strictEqual(youtube.count, 3);
      assert.strictEqual(picarto.count, 4);
      assert.strictEqual(fc2.count, 2);
      assert.strictEqual(mystery.site, '');
      assert.strictEqual(mystery.count, 5);
      assert.strictEqual(status.sites.some((row) => row.site === 'twitch'), false);
      assert.strictEqual(box.published.length, 1);
      assert.strictEqual(box.published[0].name, 'viewer.count');
      assert.strictEqual(box.published[0].payload.at, NOW.toISOString());
      assert.strictEqual(box.published[0].payload.total, 14);
      const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins-author', 'ext-viewers', 'manifest.json'), 'utf8'));
      const values = box.overlays[0].values;
      assert.strictEqual(box.overlays[0].name, 'viewers');
      assert.deepStrictEqual(Object.keys(values), manifest.overlays[0].fields);
      for (let i = 0; i < manifest.overlays[0].fields.length; i += 1) {
        assert.strictEqual(typeof values[manifest.overlays[0].fields[i]], 'number');
      }
      assert.strictEqual(values.total, 14);
      assert.strictEqual(values.youtube, 3);
      assert.strictEqual(values.picarto, 4);
      assert.strictEqual(values.fc2, 2);
      assert.strictEqual(values.twitch, 0);
      assert.strictEqual(values.kick, 0);
    } finally {
      box.plugin.destroy();
      rimraf(box.dir);
      await close(server);
    }
  });

  await test('viewers discards a bad body and keeps the last good reading', async () => {
    let phase = 'good';
    const box = boot(createExtViewers, 'ext-viewers', {
      fetch: async function fetch() {
        if (phase === 'good') {
          return jsonResponse(200, [{ ts: NOW_SEC - 1, site: 'Kick', viewers: 6 }]);
        }
        if (phase === 'object') return jsonResponse(200, { viewers: 6 });
        if (phase === 'strings') return jsonResponse(200, [{ ts: '1', site: 'Kick', viewers: '6' }]);
        if (phase === 'size') return jsonResponse(200, [], { 'content-length': String(3 * 1024 * 1024), throwText: true });
        if (phase === 'down') throw new Error('reset');
        return jsonResponse(500, {});
      }
    });
    try {
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().total, 6);
      phase = 'object';
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().link, 'bad');
      assert.strictEqual(box.plugin.actions.getStatus().label, '状態を取れない');
      assert.strictEqual(box.plugin.actions.getStatus().total, 6);
      phase = 'strings';
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().link, 'bad');
      assert.strictEqual(box.plugin.actions.getStatus().total, 6);
      phase = 'size';
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().link, 'bad');
      assert.strictEqual(box.plugin.actions.getStatus().total, 6);
      phase = 'down';
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().link, 'down');
      assert.strictEqual(box.plugin.actions.getStatus().total, 6);
      assert.strictEqual(box.published.length, 1);
    } finally {
      box.plugin.destroy();
      rimraf(box.dir);
    }
  });

  await test('viewers treats an all-stale series as zero and refuses a non-loopback URL', async () => {
    const stale = boot(createExtViewers, 'ext-viewers', {
      body: [{ ts: NOW_SEC - 500, site: 'YouTube', viewers: 9 }]
    });
    try {
      await stale.plugin.pollOnce();
      assert.strictEqual(stale.plugin.actions.getStatus().link, 'up');
      assert.strictEqual(stale.plugin.actions.getStatus().total, 0);
      assert.strictEqual(stale.overlays[0].values.total, 0);
      assert.strictEqual(stale.overlays[0].values.youtube, 0);
    } finally {
      stale.plugin.destroy();
      rimraf(stale.dir);
    }
    const blocked = boot(createExtViewers, 'ext-viewers', {
      config: { baseUrl: 'http://example.com:8930/api/series' },
      fetch: async function fetch() { throw new Error('left the machine'); }
    });
    try {
      await blocked.plugin.pollOnce();
      assert.strictEqual(blocked.calls.length, 0);
      assert.strictEqual(blocked.plugin.actions.getStatus().link, 'down');
      assert.ok(blocked.logs.indexOf('bad-base-url') !== -1);
    } finally {
      blocked.plugin.destroy();
      rimraf(blocked.dir);
    }
    const userinfo = boot(createExtViewers, 'ext-viewers', {
      config: { baseUrl: 'http://a:b@127.0.0.1:8930/' },
      fetch: async function fetch() { throw new Error('userinfo'); }
    });
    try {
      await userinfo.plugin.pollOnce();
      assert.strictEqual(userinfo.calls.length, 0);
    } finally {
      userinfo.plugin.destroy();
      rimraf(userinfo.dir);
    }
  });

  await test('monitor publishes destination.observed from a fake server', async () => {
    const seen = [];
    const server = await listen((req, res) => {
      seen.push({ method: req.method, url: req.url });
      if (req.method !== 'GET') {
        res.writeHead(405);
        res.end('no');
        return;
      }
      const body = {
        streaming: true,
        has_anomaly: true,
        anomalies: [
          { name: 'YouTube', status: 'NO_FRAME', detail: '枠<x>', time: '12:00:00' },
          { name: 'Twitch', status: 'DISCONNECTED', detail: '送信切断' },
          { name: 'わんコメ(ニコニコ)', status: 'DISCONNECTED', detail: 'コメント' },
          { name: 'Rumble', status: 'OK', detail: '配信中' },
          { name: 'Picarto', status: 'not-a-code', detail: 'x' }
        ]
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    const port = server.address().port;
    const calls = [];
    const box = boot(createExtMonitor, 'ext-monitor', {
      config: { port: port },
      fetch: guardFetch(port, calls)
    });
    try {
      await box.plugin.pollOnce();
      assert.deepStrictEqual(seen.map((row) => row.method), ['GET']);
      assert.strictEqual(seen[0].url, '/api/status');
      assert.strictEqual(calls[0].url, 'http://127.0.0.1:' + port + '/api/status');
      const status = box.plugin.actions.getStatus();
      assert.strictEqual(status.link, 'up');
      assert.strictEqual(status.obsStreaming, true);
      assert.strictEqual(box.published.length, 1);
      assert.strictEqual(box.published[0].name, 'destination.observed');
      const payload = box.published[0].payload;
      assert.strictEqual(payload.at, NOW.toISOString());
      assert.strictEqual(payload.obsStreaming, true);
      const youtube = payload.readings.find((row) => row.site === 'youtube');
      const twitch = payload.readings.find((row) => row.site === 'twitch');
      const comment = payload.readings.find((row) => row.name.indexOf('わんコメ') === 0);
      const rumble = payload.readings.find((row) => row.site === 'rumble');
      assert.strictEqual(youtube.kind, 'frame');
      assert.strictEqual(youtube.status, 'NO_FRAME');
      assert.strictEqual(youtube.siteLive, false);
      assert.strictEqual(youtube.detail, '枠x');
      assert.strictEqual(twitch.kind, 'send');
      assert.strictEqual(twitch.siteLive, null);
      assert.strictEqual(comment.kind, 'comment');
      assert.strictEqual(comment.site, '');
      assert.strictEqual(comment.siteLive, null);
      assert.strictEqual(rumble.kind, 'other');
      assert.strictEqual(rumble.siteLive, null);
      assert.strictEqual(payload.readings.some((row) => row.name === 'Picarto'), false);
      const quiet = {
        streaming: false,
        anomalies: []
      };
      box.plugin = createExtMonitor({
        fetch: async function fetch(url, init) {
          calls.push({ url: String(url), method: init.method, init: init });
          return jsonResponse(200, quiet);
        },
        now() { return new Date(NOW.getTime()); }
      });
      box.plugin.load(box.ctx);
      await box.plugin.pollOnce();
      assert.strictEqual(box.published[1].payload.obsStreaming, false);
      assert.deepStrictEqual(box.published[1].payload.readings, []);
    } finally {
      box.plugin.destroy();
      rimraf(box.dir);
      await close(server);
    }
  });

  await test('monitor discards a bad status body', async () => {
    const box = boot(createExtMonitor, 'ext-monitor', {
      fetch: async function fetch() {
        return jsonResponse(200, { streaming: true, anomalies: new Array(65).fill({ name: 'YouTube', status: 'NO_FRAME' }) });
      }
    });
    try {
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().link, 'bad');
      assert.strictEqual(box.published.length, 0);
    } finally {
      box.plugin.destroy();
      rimraf(box.dir);
    }
    const missing = boot(createExtMonitor, 'ext-monitor', {
      body: { anomalies: [] }
    });
    try {
      await missing.plugin.pollOnce();
      assert.strictEqual(missing.plugin.actions.getStatus().link, 'bad');
      assert.strictEqual(missing.published.length, 0);
    } finally {
      missing.plugin.destroy();
      rimraf(missing.dir);
    }
  });

  await test('nico shows the program id and status and ignores other paths', async () => {
    const seen = [];
    const server = await listen((req, res) => {
      seen.push({ method: req.method, url: req.url });
      if (req.method !== 'GET') {
        res.writeHead(405);
        res.end('no');
        return;
      }
      if (req.url === '/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ programId: 'lv123', status: 'ON_AIR', extra: 'ignore' }));
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });
    const port = server.address().port;
    const calls = [];
    const box = boot(createExtNico, 'ext-nico', {
      config: { baseUrl: 'http://127.0.0.1:' + port + '/ignored' },
      fetch: guardFetch(port, calls)
    });
    try {
      await box.plugin.pollOnce();
      assert.deepStrictEqual(seen.map((row) => row.method), ['GET']);
      assert.strictEqual(seen[0].url, '/status');
      const status = box.plugin.actions.getStatus();
      assert.strictEqual(status.link, 'up');
      assert.strictEqual(status.programId, 'lv123');
      assert.strictEqual(status.status, 'ON_AIR');
      assert.strictEqual(status.statusLabel, '放送中');
      assert.strictEqual(box.published.length, 0);
    } finally {
      box.plugin.destroy();
      rimraf(box.dir);
      await close(server);
    }

    const bad = boot(createExtNico, 'ext-nico', {
      config: { baseUrl: 'http://127.0.0.1:9/end' },
      fetch: async function fetch(url, init) {
        bad.calls.push({ url: String(url), method: init.method });
        return jsonResponse(200, { programId: 'lv1', status: 'LIVE' });
      }
    });
    try {
      await bad.plugin.pollOnce();
      const parsed = new URL(bad.calls[0].url);
      assert.strictEqual(parsed.pathname, '/status');
      assert.strictEqual(parsed.href.indexOf('end'), -1);
      assert.strictEqual(bad.plugin.actions.getStatus().link, 'bad');
      assert.strictEqual(bad.plugin.actions.getStatus().programId, '');
    } finally {
      bad.plugin.destroy();
      rimraf(bad.dir);
    }
  });

  await test('a redirect is not followed', async () => {
    const seen = [];
    const server = await listen((req, res) => {
      seen.push(req.method + ' ' + req.url);
      res.writeHead(302, { Location: 'http://127.0.0.1:' + server.address().port + '/tracked' });
      res.end();
    });
    const port = server.address().port;
    const calls = [];
    const box = boot(createExtViewers, 'ext-viewers', {
      config: { port: port },
      fetch: guardFetch(port, calls)
    });
    try {
      await box.plugin.pollOnce();
      assert.strictEqual(box.plugin.actions.getStatus().link, 'bad');
      assert.deepStrictEqual(seen, ['GET /api/series?day=' + localDay(NOW)]);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(box.published.length, 0);
    } finally {
      box.plugin.destroy();
      rimraf(box.dir);
      await close(server);
    }
  });

  await test('the poll interval stays between 10 and 30 seconds', async () => {
    const delays = [];
    let cleared = 0;
    let started = 0;
    const box = boot(createExtViewers, 'ext-viewers', {
      config: { intervalSec: 10 },
      body: [],
      schedule(fn, ms) {
        delays.push(ms);
        started += 1;
        return { clear() { cleared += 1; }, fn: fn };
      }
    });
    try {
      box.plugin.start();
      box.plugin.start();
      assert.deepStrictEqual(delays, [10000]);
      assert.strictEqual(started, 1);
      await box.plugin.pollOnce();
      box.plugin.stop();
      assert.strictEqual(cleared, 1);
      box.plugin.destroy();
    } finally {
      rimraf(box.dir);
    }
    const fallback = boot(createExtMonitor, 'ext-monitor', {
      config: { intervalSec: 9 },
      body: { streaming: false, anomalies: [] },
      schedule(fn, ms) {
        delays.push(ms);
        return { clear() {} };
      }
    });
    try {
      fallback.plugin.start();
      assert.strictEqual(delays[delays.length - 1], 15000);
    } finally {
      fallback.plugin.destroy();
      rimraf(fallback.dir);
    }
    const wide = boot(createExtNico, 'ext-nico', {
      config: { intervalSec: 31 },
      body: { programId: 'lv1', status: 'ENDED' },
      schedule(fn, ms) {
        delays.push(ms);
        return { clear() {} };
      }
    });
    try {
      wide.plugin.start();
      assert.strictEqual(delays[delays.length - 1], 15000);
      const status = wide.plugin.actions.getStatus();
      await new Promise((resolve) => setImmediate(resolve));
      await wide.plugin.pollOnce();
      assert.strictEqual(wide.plugin.actions.getStatus().statusLabel, '終了');
      assert.strictEqual(status.mode, 'shadow');
    } finally {
      wide.plugin.destroy();
      rimraf(wide.dir);
    }
    const legacy = boot(createExtNico, 'ext-nico', {
      mode: 'legacy',
      schedule() { throw new Error('legacy scheduled'); }
    });
    try {
      legacy.plugin.start();
      assert.strictEqual(legacy.plugin.actions.getStatus().label, '通信しない');
    } finally {
      legacy.plugin.destroy();
      rimraf(legacy.dir);
    }
  });

  if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
  }
  console.log('all ok');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
