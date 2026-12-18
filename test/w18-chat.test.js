'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

global.fetch = async function blockedFetch() {
  throw new Error('real fetch blocked');
};

const { createCore } = require('../host/core/core-bridge');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createStateStore } = require('../host/core/state-store');
const fc2Mod = require('../plugins-author/chat-fc2');
const kukuluMod = require('../plugins-author/chat-kukulu');
const picartoMod = require('../plugins-author/chat-picarto');

const ROOT = path.join(__dirname, '..');
const NOW = Date.parse('2026-10-04T12:00:00.000Z');
const TOKEN = 'SuperSecretToken99';
const APIKEY = 'SuperSecretApiKey99';
const PIC_TOKEN = 'SuperSecretPicTok99';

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

function fnv(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function jsonRes(status, body) {
  const text = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  return {
    status: status,
    async text() { return text; }
  };
}

function redirectRes(location) {
  return {
    status: 302,
    headers: { location: location },
    body: { async cancel() {} },
    async text() { return ''; }
  };
}

function makeClock() {
  const pending = [];
  let seq = 1;
  function setTimeout(fn, ms) {
    const handle = { id: seq++, fn: fn, ms: ms, live: true };
    pending.push(handle);
    return handle;
  }
  function clearTimeout(handle) {
    if (handle && typeof handle === 'object') handle.live = false;
  }
  function live() {
    return pending.filter((handle) => handle.live);
  }
  async function drain() {
    for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  async function fireOldest() {
    await drain();
    const items = live();
    if (!items.length) throw new Error('no timer');
    const handle = items[0];
    handle.live = false;
    handle.fn();
    await drain();
    return handle.ms;
  }
  return { setTimeout: setTimeout, clearTimeout: clearTimeout, live: live, fireOldest: fireOldest, drain: drain };
}

function makeSocket() {
  const handlers = { message: [], close: [], error: [] };
  const sock = {
    closed: false,
    on(event, fn) {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(fn);
      return sock;
    },
    close() {
      if (this.closed) return;
      this.closed = true;
      handlers.close.forEach((fn) => fn());
    },
    emit(event, data) {
      (handlers[event] || []).forEach((fn) => fn(data));
    }
  };
  return sock;
}

function hostOf(url) {
  return new URL(url).hostname;
}

function assertShape(msg, site) {
  assert.strictEqual(typeof msg.id, 'string');
  assert.ok(msg.id.length > 0 && msg.id.length <= 120);
  assert.strictEqual(msg.site, site);
  assert.strictEqual(typeof msg.account, 'string');
  assert.strictEqual(typeof msg.userId, 'string');
  assert.ok(msg.userId.length <= 80);
  assert.strictEqual(typeof msg.name, 'string');
  assert.ok([...msg.name].length <= 100);
  assert.strictEqual(typeof msg.text, 'string');
  assert.ok([...msg.text].length <= 500);
  assert.ok(Array.isArray(msg.badges));
  msg.badges.forEach((badge) => assert.strictEqual(typeof badge, 'string'));
  assert.strictEqual(typeof msg.isOwner, 'boolean');
  assert.strictEqual(typeof msg.hasGift, 'boolean');
  assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(msg.at));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(msg, 'source'), false);
}

function assertClean(status, logs, marker) {
  const blob = JSON.stringify(status) + '\n' + logs.join('\n');
  assert.ok(!blob.includes(marker), blob);
}

function boot(factory, opts) {
  const options = opts || {};
  const clock = makeClock();
  const calls = [];
  const logs = [];
  const ingested = [];
  const secretGets = [];
  const connects = [];
  const touches = { dataDir: 0, state: 0, list: 0 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w18-chat-'));
  const dataDir = path.join(dir, 'plugin');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(options.config || {}), 'utf8');
  if (options.state) {
    const statePath = path.join(stateDir, 'data', 'marust');
    fs.mkdirSync(statePath, { recursive: true });
    fs.writeFileSync(path.join(statePath, 'state.json'), JSON.stringify(options.state), 'utf8');
  }
  const bag = {
    mode: options.mode || 'live',
    secret: Object.prototype.hasOwnProperty.call(options, 'secret') ? options.secret : null
  };
  const ctx = {
    mode() { return bag.mode; },
    get dataDir() {
      touches.dataDir += 1;
      return dataDir;
    },
    core: {
      get STATE_DIR() {
        touches.state += 1;
        return stateDir;
      }
    },
    secrets: {
      async get(name) {
        secretGets.push(name);
        if (bag.secret == null) return { ok: false };
        return { ok: true, value: String(bag.secret) };
      }
    },
    chat: {
      ingest(message) {
        ingested.push(message);
        return { ok: true };
      }
    },
    logger(level, code) { logs.push(String(code)); }
  };
  if (options.api) ctx.destinations = options.api;
  else if (typeof options.rows === 'function' || Array.isArray(options.rows)) {
    ctx.destinations = {
      async list() {
        touches.list += 1;
        const rows = typeof options.rows === 'function' ? options.rows() : options.rows;
        return { ok: true, destinations: Array.isArray(rows) ? rows : [] };
      }
    };
  }
  const deps = {
    fetch: async function fetch(url, init) {
      calls.push({ url: String(url), init: init });
      if (options.fetch) return options.fetch(url, init, calls);
      return jsonRes(200, {});
    },
    now: options.now || function now() { return new Date(NOW); },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    connect: options.connect || function connect(spec) {
      connects.push(spec);
      throw new Error('connect blocked');
    }
  };
  const plugin = factory(deps);
  plugin.load(ctx);
  plugin.start();
  return {
    plugin: plugin,
    ctx: ctx,
    clock: clock,
    calls: calls,
    logs: logs,
    ingested: ingested,
    secretGets: secretGets,
    connects: connects,
    touches: touches,
    bag: bag,
    dir: dir,
    dataDir: dataDir,
    writeConfig(obj) {
      fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(obj), 'utf8');
    },
    cleanup() {
      try { plugin.destroy(); } catch (err) { /* 破棄済みでも消す */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function step(clock) {
  const before = clock.live();
  assert.strictEqual(before.length, 1, 'timers ' + before.map((handle) => handle.ms).join(','));
  const fired = await clock.fireOldest();
  const left = clock.live();
  assert.ok(!left.some((handle) => handle.ms === 8000), 'abort timer leaked');
  return { fired: fired, next: left.length ? left[0].ms : null, n: left.length };
}

function liveRows(site, account, status) {
  return [{ site: site, account: account || 'main', status: status || 'live' }];
}

function assertManual(calls, host) {
  assert.ok(calls.length > 0);
  calls.forEach((call) => {
    const url = new URL(call.url);
    assert.strictEqual(url.protocol, 'https:');
    assert.strictEqual(url.hostname, host);
    assert.strictEqual(call.init.redirect, 'manual');
    assert.strictEqual(call.init.method, 'GET');
    assert.ok(!call.url.includes('evil.example'));
  });
}

function walk(dir) {
  const st = fs.lstatSync(dir);
  assert.strictEqual(st.isSymbolicLink(), false, dir);
  if (!st.isDirectory()) return;
  fs.readdirSync(dir).forEach((name) => walk(path.join(dir, name)));
}

function readTree(dir) {
  const out = [];
  function visit(current) {
    fs.readdirSync(current).forEach((name) => {
      const full = path.join(current, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) visit(full);
      else out.push(fs.readFileSync(full, 'utf8'));
    });
  }
  visit(dir);
  return out.join('\n');
}

async function main() {
  await test('manifest とリンクでないこと', async () => {
    assert.deepStrictEqual(fc2Mod.actions.getStatus(), { ok: false, error: 'not-ready' });
    assert.deepStrictEqual(kukuluMod.actions.getStatus(), { ok: false, error: 'not-ready' });
    assert.deepStrictEqual(picartoMod.actions.getStatus(), { ok: false, error: 'not-ready' });
    const specs = [
      ['chat-fc2', 'cookies.fc2-main', 'FC2 コメント'],
      ['chat-kukulu', 'cookies.kukulu-main', 'kukulu コメント'],
      ['chat-picarto', 'cookies.picarto-main', 'Picarto コメント']
    ];
    specs.forEach((spec) => {
      const dir = path.join(ROOT, 'plugins-author', spec[0]);
      walk(dir);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      assert.strictEqual(manifest.id, spec[0]);
      assert.strictEqual(manifest.manifestVersion, 2);
      assert.strictEqual(manifest.runtime, 'inproc');
      assert.strictEqual(manifest.defaultMode, 'legacy');
      assert.deepStrictEqual(manifest.provides, ['chat.source@1', 'ui.panel@1']);
      assert.deepStrictEqual(manifest.secrets, [spec[1]]);
      assert.deepStrictEqual(manifest.subscribes, ['stream.started', 'stream.stopped', 'engine.target.changed', 'auth.updated']);
      assert.strictEqual(manifest.actions.getStatus, 'read');
      assert.strictEqual(manifest.panels[0].title, spec[2]);
      assert.strictEqual(manifest.panels[0].file, 'ui/panel.html');
      const schema = JSON.parse(fs.readFileSync(path.join(dir, 'config.schema.json'), 'utf8'));
      assert.strictEqual(schema.additionalProperties, false);
      const html = fs.readFileSync(path.join(dir, 'ui', 'panel.html'), 'utf8');
      assert.ok(html.includes('id="label"'));
      assert.ok(html.includes('id="at"'));
      assert.ok(html.includes('id="count"'));
      assert.ok(html.includes('id="refresh"'));
      assert.ok(!html.includes('innerHTML'));
      assert.ok(!/<script\b(?![^>]*\bsrc=)/i.test(html));
      const panel = fs.readFileSync(path.join(dir, 'ui', 'panel.js'), 'utf8');
      assert.ok(panel.includes('plugin.' + spec[0] + '.getStatus'));
      assert.ok(panel.includes('textContent'));
      assert.ok(panel.includes('marust:call'));
      assert.ok(!panel.includes('innerHTML'));
      assert.ok(!panel.includes('fetch('));
    });
  });

  await test('ソース検査（他サイトへ出ない・わんコメへ送らない・リダイレクトを追わない）', async () => {
    const banned = ['11180', '/api/comments', 'localhost', '127.0.0.1', 'port_get', 'port_status', 'port_publish', 'innerHTML', 'http://'];
    const hosts = {
      'chat-fc2': ['erinn.biz', 'picarto.tv'],
      'chat-kukulu': ['fc2.com', 'picarto.tv'],
      'chat-picarto': ['fc2.com', 'erinn.biz']
    };
    Object.keys(hosts).forEach((id) => {
      const text = readTree(path.join(ROOT, 'plugins-author', id));
      const index = fs.readFileSync(path.join(ROOT, 'plugins-author', id, 'index.js'), 'utf8');
      assert.ok(!text.toLowerCase().includes('onecomme'), id);
      banned.forEach((word) => assert.ok(!text.includes(word), id + ' ' + word));
      hosts[id].forEach((host) => assert.ok(!text.includes(host), id + ' ' + host));
      assert.ok(index.includes("redirect: 'manual'"), id);
    });
    const picarto = fs.readFileSync(path.join(ROOT, 'plugins-author', 'chat-picarto', 'index.js'), 'utf8');
    assert.ok(picarto.includes('followRedirects: false'));
  });

  await test('FC2 コメントの形', async () => {
    const fresh = NOW - 1000;
    const old = NOW - 16 * 60 * 1000;
    const bodies = [
      {
        status: 0,
        last_comment_index: 77,
        comments: [
          { timestamp: old, user_name: '古い', comment: '古い文', hash: 'old' },
          { timestamp: fresh, user_name: '太郎', comment: 'こんにちは', hash: 'h1' },
          { timestamp: fresh + 1, anonymous: 1, hash: 'anonA', comment: 'hi-a', user_name: '隠す' },
          { timestamp: fresh + 2, anonymous: true, hash: 'anonB', comment: 'hi-b' },
          { timestamp: fresh + 3, anonymous: '0', hash: 'notanon', user_name: '表示名', comment: 'vis' },
          { timestamp: fresh + 4, anonymous: 0, user_name: 'ゼロ', comment: 'zero', hash: 'z' },
          { timestamp: fresh + 5, owner: 1, user_name: '配信太郎', comment: 'よ', hash: 'own' },
          { timestamp: fresh + 6, user_name: '花子', hash: 'tip', comment: '', system_comment: { type: 'tip', tip_amount: 100 } },
          { timestamp: fresh + 7, user_name: '贈', hash: 'g999', comment: '', system_comment: { type: 'gift', gift_id: 999 } },
          { timestamp: fresh + 8, user_name: '贈2', hash: 'g0', comment: '', system_comment: { type: 'gift', gift_id: 0 } },
          { timestamp: fresh + 9, user_name: 'NGさん', hash: 'ngk', comment: 'badword', ng_comment_keyword: 1 },
          { timestamp: fresh + 10, user_name: 'NG2', hash: 'ngu', comment: 'userbad', ng_comment_user: 1 },
          { timestamp: fresh + 11, user_name: 'html', hash: 'html', comment: '<b>x</b>\nline' },
          { timestamp: fresh + 12, user_name: 'long', hash: 'long', comment: 'あ'.repeat(600) },
          { timestamp: fresh + 13, user_name: 'n'.repeat(150), hash: 'namen', comment: 'nm' },
          { timestamp: fresh + 14, user_name: 'dup', hash: 'dup', comment: 'same' },
          { timestamp: fresh + 14, user_name: 'dup', hash: 'dup', comment: 'same' }
        ]
      },
      {
        status: 0,
        last_comment_index: 80,
        comments: [
          { timestamp: fresh + 14, user_name: 'dup', hash: 'dup', comment: 'same' },
          { timestamp: fresh + 20, user_name: '次', hash: 'next', comment: 'next' }
        ]
      }
    ];
    let n = 0;
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345', account: 'main', intervalMs: 2500 },
      secret: JSON.stringify({ token: TOKEN, fc2id: 'sessValue' }),
      rows: liveRows('fc2'),
      fetch: async function fetch() {
        const body = bodies[Math.min(n, bodies.length - 1)];
        n += 1;
        return jsonRes(200, body);
      }
    });
    try {
      const first = await step(w.clock);
      assert.strictEqual(first.fired, 0);
      assert.strictEqual(first.next, 2500);
      assert.strictEqual(w.secretGets[0], 'cookies.fc2-main');
      assertManual(w.calls, 'live.fc2.com');
      const firstUrl = new URL(w.calls[0].url);
      assert.strictEqual(firstUrl.pathname, '/api/getChannelComment.php');
      assert.strictEqual(firstUrl.searchParams.get('channel_id'), '12345');
      assert.strictEqual(firstUrl.searchParams.get('last_comment_index'), '-1');
      assert.strictEqual(firstUrl.searchParams.get('token'), TOKEN);
      assert.strictEqual(w.calls[0].init.headers.cookie, 'fc2id=sessValue');
      assert.ok(!w.calls[0].init.headers.cookie.includes(TOKEN));
      assert.strictEqual(w.ingested.length, 15);
      w.ingested.forEach((msg) => assertShape(msg, 'fc2'));
      assert.ok(!w.ingested.some((msg) => msg.userId === 'old' || msg.text === '古い文'));
      const taro = w.ingested.find((msg) => msg.userId === 'h1');
      assert.strictEqual(taro.name, '太郎');
      assert.strictEqual(taro.text, 'こんにちは');
      assert.strictEqual(taro.isOwner, false);
      assert.strictEqual(taro.hasGift, false);
      assert.strictEqual(taro.id, 'fc2:12345:' + String(fresh) + ':' + fnv('h1|こんにちは'));
      assert.strictEqual(taro.at, new Date(fresh).toISOString());
      assert.deepStrictEqual(taro.badges, []);
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'anonA').name, '匿名(1)');
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'anonB').name, '匿名(2)');
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'notanon').name, '表示名');
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'z').name, 'ゼロ');
      const owner = w.ingested.find((msg) => msg.userId === 'own');
      assert.strictEqual(owner.name, '配信太郎 (配信者)');
      assert.strictEqual(owner.isOwner, true);
      const tip = w.ingested.find((msg) => msg.userId === 'tip');
      assert.strictEqual(tip.text, '100 pt を花子さんがチップしました。');
      assert.strictEqual(tip.hasGift, true);
      assert.strictEqual(tip.amount, 100);
      assert.strictEqual(tip.currency, 'pt');
      const gift = w.ingested.find((msg) => msg.userId === 'g999');
      assert.strictEqual(gift.text, 'オチャコ を贈さんがプレゼントしました。');
      assert.strictEqual(gift.hasGift, true);
      assert.strictEqual(gift.amount, undefined);
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'g0').text, '風船 を贈2さんがプレゼントしました。');
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'ngk').text, '--NGキーワードが含まれるコメントです--');
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'ngu').text, '--NGユーザーのコメントです--');
      assert.strictEqual(w.ingested.find((msg) => msg.userId === 'html').text, '<b>x</b> line');
      assert.strictEqual([...w.ingested.find((msg) => msg.userId === 'long').text].length, 500);
      assert.strictEqual([...w.ingested.find((msg) => msg.userId === 'namen').name].length, 80);
      assert.strictEqual(w.ingested.filter((msg) => msg.userId === 'dup').length, 1);
      const status = w.plugin.actions.getStatus();
      assert.strictEqual(status.label, '受信中');
      assert.strictEqual(status.count, 15);
      assert.strictEqual(status.mode, 'live');
      assertClean(status, w.logs, TOKEN);

      const second = await step(w.clock);
      assert.strictEqual(second.fired, 2500);
      assert.strictEqual(second.next, 2500);
      const secondUrl = new URL(w.calls[1].url);
      assert.strictEqual(secondUrl.searchParams.get('last_comment_index'), '77');
      assert.strictEqual(w.ingested.filter((msg) => msg.userId === 'dup').length, 1);
      assert.strictEqual(w.ingested.filter((msg) => msg.userId === 'next').length, 1);
      assert.strictEqual(w.plugin.actions.getStatus().count, 16);
      assert.strictEqual(w.calls.length, 2);
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 クエリに秘密の文字を足させない', async () => {
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '9', account: 'main' },
      secret: JSON.stringify({ token: 'abc&last_comment_index=999&evil=1' }),
      rows: liveRows('fc2'),
      fetch: async function fetch() { return jsonRes(200, { status: 0, comments: [], last_comment_index: 1 }); }
    });
    try {
      await step(w.clock);
      const url = new URL(w.calls[0].url);
      assert.strictEqual(url.searchParams.get('token'), 'abc&last_comment_index=999&evil=1');
      assert.strictEqual(url.searchParams.get('last_comment_index'), '-1');
      assert.strictEqual(url.searchParams.get('evil'), null);
      assert.strictEqual(url.searchParams.getAll('last_comment_index').length, 1);
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 配信していないときは取りに行かない', async () => {
    const cases = [
      [],
      liveRows('twitch'),
      liveRows('fc2', 'other'),
      null
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const config = i === 3 ? { channel: '', account: 'main' } : { channel: '12345', account: 'main' };
      const w = boot(fc2Mod.createChatFc2, {
        config: config,
        secret: JSON.stringify({ token: TOKEN }),
        rows: cases[i] || liveRows('fc2'),
        fetch: async function fetch() { throw new Error('fetched'); }
      });
      try {
        const fired = await step(w.clock);
        assert.strictEqual(fired.next, 5000);
        assert.strictEqual(w.calls.length, 0);
        assert.strictEqual(w.secretGets.length, i === 3 ? 0 : 0);
        assert.strictEqual(w.plugin.actions.getStatus().label, '待機');
        if (i !== 3) assert.strictEqual(w.touches.list, 1);
      } finally {
        w.cleanup();
      }
    }
    const rows = [];
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345', account: 'main' },
      secret: JSON.stringify({ token: TOKEN }),
      rows: function rowsFn() { return rows; },
      fetch: async function fetch() { return jsonRes(200, { status: 0, comments: [], last_comment_index: 3 }); }
    });
    try {
      await step(w.clock);
      assert.strictEqual(w.calls.length, 0);
      assert.strictEqual(w.secretGets.length, 0);
      rows.push({ site: 'fc2', account: 'main', status: 'live' });
      w.plugin.onEvent('stream.started');
      const again = await step(w.clock);
      assert.strictEqual(again.fired, 0);
      assert.strictEqual(w.calls.length, 1);
      assert.strictEqual(w.secretGets.length, 1);
      assert.strictEqual(hostOf(w.calls[0].url), 'live.fc2.com');
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 秘密が無いと未設定で止まり、更新で再開する', async () => {
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345', account: 'main' },
      secret: 'LEAK MARKER',
      rows: liveRows('fc2'),
      fetch: async function fetch() { return jsonRes(200, { status: 0, comments: [], last_comment_index: 1 }); }
    });
    try {
      const fired = await step(w.clock);
      assert.strictEqual(fired.next, null);
      assert.strictEqual(fired.n, 0);
      assert.strictEqual(w.calls.length, 0);
      assert.strictEqual(w.secretGets[0], 'cookies.fc2-main');
      const status = w.plugin.actions.getStatus();
      assert.strictEqual(status.label, '未設定');
      assert.strictEqual(status.state, 'unset');
      assert.deepStrictEqual(w.logs, ['unset']);
      assertClean(status, w.logs, 'LEAK');
      w.bag.secret = JSON.stringify({ token: TOKEN });
      w.plugin.onEvent('auth.updated');
      const again = await step(w.clock);
      assert.strictEqual(again.fired, 0);
      assert.strictEqual(w.calls.length, 1);
      assert.strictEqual(w.plugin.actions.getStatus().label, '受信中');
      assertClean(w.plugin.actions.getStatus(), w.logs, TOKEN);
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 状態11は間隔のまま、通信失敗は5秒から60秒', async () => {
    let n = 0;
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345', account: 'main', intervalMs: 3000 },
      secret: JSON.stringify({ token: TOKEN }),
      rows: liveRows('fc2'),
      fetch: async function fetch() {
        n += 1;
        if (n === 1) return jsonRes(200, { status: 11, comments: [{ comment: 'no', timestamp: NOW }] });
        throw new Error('down');
      }
    });
    try {
      const delays = [];
      let fired = await step(w.clock);
      delays.push(fired.next);
      assert.strictEqual(w.plugin.actions.getStatus().label, 'エラー');
      assert.strictEqual(w.ingested.length, 0);
      for (let i = 0; i < 6; i += 1) {
        fired = await step(w.clock);
        delays.push(fired.next);
      }
      assert.deepStrictEqual(delays, [3000, 5000, 10000, 20000, 40000, 60000, 60000]);
      assert.ok(w.calls.every((call) => hostOf(call.url) === 'live.fc2.com'));
      assert.ok(w.logs.every((code) => code === 'reconnect'));
      assertClean(w.plugin.actions.getStatus(), w.logs, TOKEN);
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 リダイレクトを追わない', async () => {
    let n = 0;
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345', account: 'main' },
      secret: JSON.stringify({ token: TOKEN }),
      rows: liveRows('fc2'),
      fetch: async function fetch() {
        n += 1;
        if (n === 1) return redirectRes('https://evil.example/fc2');
        return jsonRes(200, { status: 0, comments: [], last_comment_index: 1 });
      }
    });
    try {
      const first = await step(w.clock);
      assert.strictEqual(first.next, 5000);
      assert.strictEqual(w.calls.length, 1);
      assert.strictEqual(w.calls[0].init.redirect, 'manual');
      assert.strictEqual(w.plugin.actions.getStatus().label, '再接続');
      const second = await step(w.clock);
      assert.strictEqual(second.fired, 5000);
      assert.strictEqual(w.calls.length, 2);
      assert.ok(w.calls.every((call) => hostOf(call.url) === 'live.fc2.com'));
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 は ctx.destinations.list だけを見て state.json は開かない', async () => {
    const fileLive = {
      destinations: [
        { id: 'd1', site: 'fc2', accountId: 'main', actual: { engineState: 'OBS_WEBSOCKET_OUTPUT_STARTED' } }
      ]
    };
    const viaApi = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345' },
      secret: JSON.stringify({ token: TOKEN }),
      state: fileLive,
      api: {
        async list() {
          return {
            ok: true,
            destinations: [{
              id: 'fc2-main',
              site: 'fc2',
              accountId: 'main',
              enabled: true,
              engine: { id: 'obs-local' },
              actual: { engineState: 'OBS_WEBSOCKET_OUTPUT_STARTED', siteLive: false }
            }]
          };
        }
      },
      fetch: async function fetch() { return jsonRes(200, { status: 0, comments: [], last_comment_index: 1 }); }
    });
    try {
      await step(viaApi.clock);
      assert.strictEqual(viaApi.calls.length, 1);
      assert.strictEqual(viaApi.touches.state, 0);
      assert.strictEqual(hostOf(viaApi.calls[0].url), 'live.fc2.com');
    } finally {
      viaApi.cleanup();
    }

    const idle = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345' },
      secret: JSON.stringify({ token: TOKEN }),
      state: fileLive,
      api: {
        async list() { return { ok: true, destinations: [{ site: 'fc2', account: 'main', status: 'idle' }] }; }
      },
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      const fired = await step(idle.clock);
      assert.strictEqual(fired.next, 5000);
      assert.strictEqual(idle.calls.length, 0);
      assert.strictEqual(idle.secretGets.length, 0);
      assert.strictEqual(idle.touches.state, 0);
    } finally {
      idle.cleanup();
    }

    const refused = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345' },
      secret: JSON.stringify({ token: TOKEN }),
      state: fileLive,
      api: { async list() { return { ok: false }; } },
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      await step(refused.clock);
      assert.strictEqual(refused.calls.length, 0);
      assert.strictEqual(refused.touches.state, 0);
    } finally {
      refused.cleanup();
    }
  });

  await test('FC2 stream.stopped のあいだは配信先が live でも取りに行かない', async () => {
    const rows = liveRows('fc2');
    let n = 0;
    const w = boot(fc2Mod.createChatFc2, {
      config: { channel: '12345', intervalMs: 2500 },
      secret: JSON.stringify({ token: TOKEN }),
      rows: function rowsFn() { return rows; },
      fetch: async function fetch() {
        n += 1;
        return jsonRes(200, { status: 0, comments: [], last_comment_index: n });
      }
    });
    try {
      await step(w.clock);
      assert.strictEqual(w.calls.length, 1);
      w.plugin.onEvent('stream.stopped');
      const held = await step(w.clock);
      assert.strictEqual(held.fired, 0);
      assert.strictEqual(held.next, 5000);
      assert.strictEqual(w.calls.length, 1);
      const still = await step(w.clock);
      assert.strictEqual(still.next, 5000);
      assert.strictEqual(w.calls.length, 1);
      rows[0] = { site: 'fc2', account: 'main', status: 'idle' };
      await step(w.clock);
      assert.strictEqual(w.calls.length, 1);
      rows[0] = { site: 'fc2', account: 'main', status: 'live' };
      const resumed = await step(w.clock);
      assert.strictEqual(resumed.fired, 5000);
      assert.strictEqual(w.calls.length, 2);
    } finally {
      w.cleanup();
    }
  });

  await test('FC2 legacy は何も触らず、shadow は live と同じく読む', async () => {
    let lists = 0;
    const legacy = boot(fc2Mod.createChatFc2, {
      mode: 'legacy',
      config: { channel: '12345' },
      secret: JSON.stringify({ token: TOKEN }),
      rows: function rowsFn() { lists += 1; return liveRows('fc2'); },
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      assert.strictEqual(legacy.clock.live().length, 0);
      assert.strictEqual(legacy.calls.length, 0);
      assert.strictEqual(legacy.secretGets.length, 0);
      assert.strictEqual(legacy.touches.dataDir, 0);
      assert.strictEqual(legacy.touches.state, 0);
      assert.strictEqual(lists, 0);
      legacy.plugin.onEvent('stream.started');
      legacy.plugin.start();
      assert.strictEqual(legacy.clock.live().length, 0);
      assert.strictEqual(legacy.plugin.actions.getStatus().label, '停止');
      assert.strictEqual(legacy.plugin.actions.getStatus().mode, 'legacy');
    } finally {
      legacy.cleanup();
    }

    const shadow = boot(fc2Mod.createChatFc2, {
      mode: 'shadow',
      config: { channel: '12345', intervalMs: 2500 },
      secret: JSON.stringify({ token: TOKEN }),
      rows: liveRows('fc2'),
      fetch: async function fetch() { return jsonRes(200, { status: 0, comments: [], last_comment_index: 1 }); }
    });
    try {
      const fired = await step(shadow.clock);
      assert.strictEqual(fired.next, 2500);
      assert.strictEqual(shadow.calls.length, 1);
      assert.strictEqual(shadow.plugin.actions.getStatus().mode, 'shadow');
      assert.strictEqual(shadow.plugin.actions.getStatus().label, '受信中');
      shadow.bag.mode = 'legacy';
      shadow.plugin.onEvent('engine.target.changed');
      assert.strictEqual(shadow.clock.live().length, 0);
      assert.strictEqual(shadow.calls.length, 1);
      assert.strictEqual(shadow.plugin.actions.getStatus().label, '停止');
    } finally {
      shadow.cleanup();
    }
  });

  await test('ククル コメントの形と直近5件', async () => {
    const when = 1700000000;
    const comments = [];
    for (let cnum = 1; cnum <= 7; cnum += 1) {
      comments.push({
        cnum: cnum,
        name: 'n' + cnum,
        comment: cnum < 3 ? 'drop-me' : 'c' + cnum,
        time: when,
        from: 'user',
        user_hash: 'uh' + cnum,
        ip: '203.0.113.5'
      });
    }
    comments[2].comment = 'hi :e: ya';
    comments[2].emotions = { ':e:': { message: 'えも', url: 'https://cdn.example/a.png', img: '<img src=x>' } };
    comments[3].type = 'visualchat';
    comments[3].comment = '絵です';
    comments[4].type = 'sscomment';
    comments[4].comment = '画です';
    comments[5].type = 'absence';
    comments[5].comment = '離席';
    delete comments[5].user_hash;
    comments[6].from = 'master';
    comments[6].name = '主名';
    comments[6].comment = 'こん';
    let round = 0;
    const w = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1', account: 'main', intervalMs: 2000 },
      secret: JSON.stringify({ apikey: APIKEY, sid: 'cookieSid' }),
      rows: liveRows('kukulu'),
      fetch: async function fetch(url) {
        const type = new URL(url).searchParams.get('type');
        if (type === 'port_info') {
          return jsonRes(200, { success: 1, mylive: 1, liveid: 'room1' });
        }
        round += 1;
        if (round === 1) return jsonRes(200, { success: 1, cnum_now: 7, comments: comments });
        return jsonRes(200, {
          success: 1,
          cnum_now: 8,
          comments: [
            comments[6],
            { cnum: 8, name: '新', comment: 'new8', time: when, from: 'user', user_hash: 'uh8' }
          ]
        });
      }
    });
    try {
      const first = await step(w.clock);
      assert.strictEqual(first.next, 2000);
      assert.strictEqual(w.secretGets[0], 'cookies.kukulu-main');
      assertManual(w.calls, 'live.erinn.biz');
      assert.deepStrictEqual(w.calls.map((call) => new URL(call.url).searchParams.get('type')), ['port_info', 'get']);
      assert.strictEqual(new URL(w.calls[1].url).searchParams.get('cnum'), '0');
      assert.strictEqual(w.calls[0].init.headers.cookie, 'sid=cookieSid');
      assert.ok(!w.calls[0].init.headers.cookie.includes(APIKEY));
      assert.strictEqual(w.ingested.length, 5);
      w.ingested.forEach((msg) => {
        assertShape(msg, 'kukulu');
        assert.strictEqual(msg.hasGift, false);
        const blob = JSON.stringify(msg);
        assert.ok(!blob.includes('203.0.113.5'));
        assert.ok(!blob.includes('<img'));
        assert.ok(!blob.includes('http'));
        assert.ok(!blob.includes('cdn.example'));
      });
      assert.ok(!w.ingested.some((msg) => msg.text === 'drop-me'));
      assert.deepStrictEqual(w.ingested.map((msg) => msg.id), ['kukulu:3', 'kukulu:4', 'kukulu:5', 'kukulu:6', 'kukulu:7']);
      assert.strictEqual(w.ingested[0].text, 'hi えも ya');
      assert.strictEqual(w.ingested[1].text, '絵です [お絵描き]');
      assert.strictEqual(w.ingested[2].text, '画です [画像]');
      assert.strictEqual(w.ingested[3].text, '離席');
      assert.strictEqual(w.ingested[3].userId, 'anonymous');
      assert.strictEqual(w.ingested[4].name, '主名 (主)');
      assert.strictEqual(w.ingested[4].isOwner, true);
      assert.strictEqual(w.ingested[0].isOwner, false);
      assert.strictEqual(w.ingested[0].at, new Date(when * 1000).toISOString());
      assert.ok(!w.calls.some((call) => call.url.includes('port_status') || call.url.includes('port_get') || call.url.includes('port_publish')));
      assertClean(w.plugin.actions.getStatus(), w.logs, APIKEY);

      const second = await step(w.clock);
      assert.strictEqual(second.next, 2000);
      assert.strictEqual(new URL(w.calls[3].url).searchParams.get('cnum'), '7');
      assert.strictEqual(new URL(w.calls[3].url).searchParams.get('category'), 'comment');
      assert.strictEqual(w.ingested.filter((msg) => msg.id === 'kukulu:7').length, 1);
      assert.strictEqual(w.ingested.filter((msg) => msg.id === 'kukulu:8').length, 1);
      assert.strictEqual(w.plugin.actions.getStatus().count, 6);
    } finally {
      w.cleanup();
    }
  });

  await test('ククル 枠が違うときはコメントを取らず、失敗だけ間隔を伸ばす', async () => {
    const offline = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1', intervalMs: 2000 },
      secret: JSON.stringify({ apikey: APIKEY }),
      rows: liveRows('kukulu'),
      fetch: async function fetch() {
        return jsonRes(200, { success: 1, mylive: 1, liveid: 'other' });
      }
    });
    try {
      const first = await step(offline.clock);
      const second = await step(offline.clock);
      assert.strictEqual(first.next, 5000);
      assert.strictEqual(second.next, 5000);
      assert.deepStrictEqual(offline.calls.map((call) => new URL(call.url).searchParams.get('type')), ['port_info', 'port_info']);
      assert.strictEqual(offline.ingested.length, 0);
      assert.strictEqual(offline.plugin.actions.getStatus().label, '待機');
    } finally {
      offline.cleanup();
    }

    let n = 0;
    const hard = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1' },
      secret: JSON.stringify({ apikey: APIKEY }),
      rows: liveRows('kukulu'),
      fetch: async function fetch() {
        n += 1;
        return jsonRes(200, { success: 0 });
      }
    });
    try {
      const first = await step(hard.clock);
      const second = await step(hard.clock);
      assert.strictEqual(first.next, 5000);
      assert.strictEqual(second.next, 10000);
      assert.strictEqual(hard.calls.length, 2);
      assert.strictEqual(hard.plugin.actions.getStatus().label, '再接続');
      assert.ok(hard.calls.every((call) => new URL(call.url).searchParams.get('type') === 'port_info'));
    } finally {
      hard.cleanup();
    }
  });

  await test('ククル 配信外と未設定', async () => {
    const idle = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1' },
      secret: JSON.stringify({ apikey: APIKEY }),
      rows: liveRows('twitch'),
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      const fired = await step(idle.clock);
      assert.strictEqual(fired.next, 5000);
      assert.strictEqual(idle.calls.length, 0);
      assert.strictEqual(idle.secretGets.length, 0);
    } finally {
      idle.cleanup();
    }

    const empty = boot(kukuluMod.createChatKukulu, {
      config: { channel: '' },
      secret: JSON.stringify({ apikey: APIKEY }),
      rows: liveRows('kukulu'),
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      await step(empty.clock);
      assert.strictEqual(empty.calls.length, 0);
      assert.strictEqual(empty.secretGets.length, 0);
      assert.strictEqual(empty.touches.list, 0);
    } finally {
      empty.cleanup();
    }

    const unset = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1' },
      secret: null,
      rows: liveRows('kukulu'),
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      const fired = await step(unset.clock);
      assert.strictEqual(fired.n, 0);
      assert.strictEqual(unset.calls.length, 0);
      assert.strictEqual(unset.plugin.actions.getStatus().label, '未設定');
      assert.deepStrictEqual(unset.logs, ['unset']);
    } finally {
      unset.cleanup();
    }
  });

  await test('ククル リダイレクトを追わず、apikey をクエリに分解しない', async () => {
    const w = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1' },
      secret: 'abc&type=port_get&category=mylive',
      rows: liveRows('kukulu'),
      fetch: async function fetch() { return redirectRes('https://evil.example/kukulu'); }
    });
    try {
      const first = await step(w.clock);
      assert.strictEqual(first.next, 5000);
      assert.strictEqual(w.calls.length, 1);
      const url = new URL(w.calls[0].url);
      assert.strictEqual(url.hostname, 'live.erinn.biz');
      assert.strictEqual(url.pathname, '/api/');
      assert.strictEqual(url.searchParams.get('category'), 'mylive');
      assert.strictEqual(url.searchParams.get('type'), 'port_info');
      assert.strictEqual(url.searchParams.get('apikey'), 'abc&type=port_get&category=mylive');
      assert.strictEqual(url.searchParams.getAll('type').length, 1);
      assert.strictEqual(w.calls[0].init.redirect, 'manual');
      await step(w.clock);
      assert.ok(w.calls.every((call) => hostOf(call.url) === 'live.erinn.biz'));
    } finally {
      w.cleanup();
    }
  });

  await test('ククルは公開形の配信先だけで取りに行き state.json は開かない', async () => {
    const w = boot(kukuluMod.createChatKukulu, {
      config: { channel: 'room1' },
      secret: JSON.stringify({ apikey: APIKEY }),
      state: {
        destinations: [
          { id: 'k1', site: 'kukulu', accountId: 'main', actual: { siteLive: true } }
        ]
      },
      api: {
        async list() {
          return {
            ok: true,
            destinations: [{
              id: 'k1',
              site: 'kukulu',
              accountId: 'main',
              enabled: true,
              engine: { id: 'obs-local' },
              actual: { engineState: '', siteLive: true }
            }]
          };
        }
      },
      fetch: async function fetch(url) {
        const type = new URL(url).searchParams.get('type');
        if (type === 'port_info') return jsonRes(200, { success: 1, mylive: '1', liveid: 'room1' });
        return jsonRes(200, { success: 1, cnum_now: 1, comments: [] });
      }
    });
    try {
      const fired = await step(w.clock);
      assert.strictEqual(fired.next, 2000);
      assert.strictEqual(w.calls.length, 2);
      assert.strictEqual(w.touches.state, 0);
      assert.strictEqual(w.plugin.actions.getStatus().label, '受信中');
    } finally {
      w.cleanup();
    }
  });

  await test('Picarto は online が true のときだけソケットを開く', async () => {
    const holder = { online: false };
    const sockets = [];
    const w = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name', account: 'main' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      rows: liveRows('picarto'),
      fetch: async function fetch() {
        return jsonRes(200, { online: holder.online, user_id: 55, name: 'Cool_Name' });
      },
      connect: function connect(spec) {
        const sock = makeSocket();
        sockets.push(spec);
        w.connects.push(spec);
        return sock;
      }
    });
    try {
      const off = await step(w.clock);
      assert.strictEqual(off.next, 5000);
      assert.strictEqual(w.connects.length, 0);
      assert.strictEqual(w.calls.length, 1);
      assert.strictEqual(hostOf(w.calls[0].url), 'api.picarto.tv');
      assert.strictEqual(w.plugin.actions.getStatus().label, '待機');
      holder.online = 1;
      const numeric = await step(w.clock);
      assert.strictEqual(numeric.next, 5000);
      assert.strictEqual(w.connects.length, 0);
      holder.online = true;
      const on = await step(w.clock);
      assert.strictEqual(on.next, 15000);
      assert.strictEqual(w.connects.length, 1);
      assert.strictEqual(w.plugin.actions.getStatus().label, '受信中');
      const url = new URL(sockets[0].url);
      assert.strictEqual(url.protocol, 'wss:');
      assert.strictEqual(url.hostname, 'chat.picarto.tv');
      assert.strictEqual(url.pathname, '/bot/username=Cool_Name&password=' + encodeURIComponent(PIC_TOKEN));
      assert.strictEqual(sockets[0].headers.origin, 'https://picarto.tv');
      const again = await step(w.clock);
      assert.strictEqual(again.next, 15000);
      assert.strictEqual(w.connects.length, 1);
      assert.strictEqual(w.calls.length, 4);
    } finally {
      w.cleanup();
    }
  });

  await test('Picarto コメントの形と配信者', async () => {
    let sock = null;
    const w = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: PIC_TOKEN, sid: 'picSid' }),
      rows: liveRows('picarto'),
      fetch: async function fetch() {
        return jsonRes(200, { online: true, user_id: 55, name: 'Cool_Name' });
      },
      connect: function connect(spec) {
        sock = makeSocket();
        w.connects.push(spec);
        return sock;
      }
    });
    try {
      const opened = await step(w.clock);
      assert.strictEqual(opened.next, 15000);
      assert.strictEqual(w.calls[0].init.headers.cookie, 'sid=picSid');
      assert.ok(!String(w.calls[0].init.headers.cookie).includes(PIC_TOKEN));
      sock.emit('message', JSON.stringify({ t: 'authentication', success: true }));
      assert.strictEqual(w.ingested.length, 0);
      sock.emit('message', JSON.stringify({
        t: 'c',
        m: [
          { id: '99', u: 9, n: 'cool_name', m: 'hello', a: 1700000000 },
          { id: '100', u: 55, n: 'mod', m: 'owner by id', a: 1700000001 },
          { id: '101', u: 7, n: 'viewer', m: '<b>z</b>', a: 1700000002 },
          { id: '102', u: 8, n: 'long', m: 'い'.repeat(600), a: 1700000003 },
          { id: '99', u: 9, n: 'cool_name', m: 'hello', a: 1700000000 }
        ]
      }));
      assert.strictEqual(w.ingested.length, 4);
      w.ingested.forEach((msg) => {
        assertShape(msg, 'picarto');
        assert.strictEqual(msg.hasGift, false);
      });
      assert.strictEqual(w.ingested[0].id, 'picarto:99');
      assert.strictEqual(w.ingested[0].name, 'cool_name');
      assert.strictEqual(w.ingested[0].isOwner, true);
      assert.strictEqual(w.ingested[0].text, 'hello');
      assert.strictEqual(w.ingested[0].at, new Date(1700000000 * 1000).toISOString());
      assert.strictEqual(w.ingested[1].isOwner, true);
      assert.strictEqual(w.ingested[1].name, 'mod');
      assert.strictEqual(w.ingested[1].userId, '55');
      assert.strictEqual(w.ingested[2].isOwner, false);
      assert.strictEqual(w.ingested[2].text, '<b>z</b>');
      assert.strictEqual([...w.ingested[3].text].length, 500);
      assert.strictEqual(w.plugin.actions.getStatus().count, 4);
      assert.strictEqual(w.plugin.actions.getStatus().lastCommentAt, w.ingested[3].at);
      assertClean(w.plugin.actions.getStatus(), w.logs, PIC_TOKEN);
      sock.emit('message', JSON.stringify({ t: 'c', m: [{ id: '99', u: 9, n: 'cool_name', m: 'hello', a: 1700000000 }] }));
      assert.strictEqual(w.plugin.actions.getStatus().count, 4);
    } finally {
      w.cleanup();
    }
  });

  await test('Picarto 秘密のオブジェクトが空ならゲスト、無ければ未設定', async () => {
    const guest = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: '{}',
      rows: liveRows('picarto'),
      fetch: async function fetch() { return jsonRes(200, { online: true, user_id: 55 }); },
      connect: function connect(spec) {
        guest.connects.push(spec);
        return makeSocket();
      }
    });
    try {
      const fired = await step(guest.clock);
      assert.strictEqual(fired.next, 15000);
      assert.strictEqual(guest.connects.length, 1);
      const url = new URL(guest.connects[0].url);
      assert.strictEqual(url.protocol, 'wss:');
      assert.strictEqual(url.hostname, 'chat.picarto.tv');
      assert.strictEqual(url.pathname, '/chat/channel=Cool_Name');
      assert.ok(!guest.connects[0].url.includes('password'));
    } finally {
      guest.cleanup();
    }

    const encoded = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: 'pw&hack=1' }),
      rows: liveRows('picarto'),
      fetch: async function fetch() { return jsonRes(200, { online: true, user_id: 1 }); },
      connect: function connect(spec) {
        encoded.connects.push(spec);
        return makeSocket();
      }
    });
    try {
      await step(encoded.clock);
      const url = new URL(encoded.connects[0].url);
      assert.strictEqual(url.search, '');
      assert.ok(url.pathname.includes(encodeURIComponent('pw&hack=1')));
      assert.ok(!url.pathname.includes('pw&hack=1'));
    } finally {
      encoded.cleanup();
    }

    const unset = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: 'LEAK MARKER',
      rows: liveRows('picarto'),
      fetch: async function fetch() { throw new Error('fetched'); },
      connect: function connect() { throw new Error('connected'); }
    });
    try {
      const fired = await step(unset.clock);
      assert.strictEqual(fired.n, 0);
      assert.strictEqual(unset.calls.length, 0);
      assert.strictEqual(unset.connects.length, 0);
      assert.strictEqual(unset.plugin.actions.getStatus().label, '未設定');
      assertClean(unset.plugin.actions.getStatus(), unset.logs, 'LEAK');
    } finally {
      unset.cleanup();
    }
  });

  await test('Picarto 認証失敗は一度だけ戻り、リダイレクトではソケットを開かない', async () => {
    let sock = null;
    const authed = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      rows: liveRows('picarto'),
      fetch: async function fetch() { return jsonRes(200, { online: true, user_id: 55 }); },
      connect: function connect(spec) {
        sock = makeSocket();
        authed.connects.push(spec);
        return sock;
      }
    });
    try {
      await step(authed.clock);
      assert.strictEqual(authed.clock.live()[0].ms, 15000);
      sock.emit('message', JSON.stringify({ t: 'authentication', success: false }));
      await authed.clock.drain();
      assert.strictEqual(sock.closed, true);
      assert.strictEqual(authed.clock.live().length, 1);
      assert.strictEqual(authed.clock.live()[0].ms, 5000);
      assert.deepStrictEqual(authed.logs, ['reconnect']);
      sock.emit('message', JSON.stringify({ code: 'JWT_TOKEN' }));
      sock.emit('close');
      await authed.clock.drain();
      assert.strictEqual(authed.clock.live().length, 1);
      assert.strictEqual(authed.clock.live()[0].ms, 5000);
      assert.deepStrictEqual(authed.logs, ['reconnect']);
      assert.strictEqual(authed.connects.length, 1);
      assertClean(authed.plugin.actions.getStatus(), authed.logs, PIC_TOKEN);

      const beforeCalls = authed.calls.length;
      authed.plugin.onEvent('stream.stopped');
      assert.strictEqual(authed.clock.live()[0].ms, 0);
      const held = await step(authed.clock);
      assert.strictEqual(held.next, 5000);
      assert.strictEqual(authed.calls.length, beforeCalls);
      assert.strictEqual(authed.connects.length, 1);
    } finally {
      authed.cleanup();
    }

    let n = 0;
    const redirected = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      rows: liveRows('picarto'),
      fetch: async function fetch() {
        n += 1;
        if (n === 1) return redirectRes('https://evil.example/picarto');
        return jsonRes(200, { online: true, user_id: 55 });
      },
      connect: function connect(spec) {
        redirected.connects.push(spec);
        return makeSocket();
      }
    });
    try {
      const first = await step(redirected.clock);
      assert.strictEqual(first.next, 5000);
      assert.strictEqual(redirected.connects.length, 0);
      assert.strictEqual(redirected.calls.length, 1);
      assert.strictEqual(redirected.calls[0].init.redirect, 'manual');
      assert.strictEqual(hostOf(redirected.calls[0].url), 'api.picarto.tv');
      const second = await step(redirected.clock);
      assert.strictEqual(second.fired, 5000);
      assert.strictEqual(redirected.connects.length, 1);
      assert.ok(redirected.calls.every((call) => hostOf(call.url) === 'api.picarto.tv'));
      assert.strictEqual(new URL(redirected.connects[0].url).hostname, 'chat.picarto.tv');
    } finally {
      redirected.cleanup();
    }
  });

  await test('Picarto 配信外と legacy は接続しない', async () => {
    const idle = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      rows: liveRows('picarto', 'other'),
      fetch: async function fetch() { throw new Error('fetched'); },
      connect: function connect() { throw new Error('connected'); }
    });
    try {
      const fired = await step(idle.clock);
      assert.strictEqual(fired.next, 5000);
      assert.strictEqual(idle.calls.length, 0);
      assert.strictEqual(idle.secretGets.length, 0);
      assert.strictEqual(idle.connects.length, 0);
    } finally {
      idle.cleanup();
    }

    const empty = boot(picartoMod.createChatPicarto, {
      config: { channel: 'x' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      rows: liveRows('picarto'),
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      await step(empty.clock);
      assert.strictEqual(empty.calls.length, 0);
      assert.strictEqual(empty.secretGets.length, 0);
    } finally {
      empty.cleanup();
    }

    const legacy = boot(picartoMod.createChatPicarto, {
      mode: 'legacy',
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      rows: liveRows('picarto'),
      fetch: async function fetch() { throw new Error('fetched'); }
    });
    try {
      assert.strictEqual(legacy.clock.live().length, 0);
      assert.strictEqual(legacy.touches.dataDir, 0);
      assert.strictEqual(legacy.secretGets.length, 0);
      assert.strictEqual(legacy.plugin.actions.getStatus().label, '停止');
      legacy.plugin.onEvent('stream.started');
      assert.strictEqual(legacy.clock.live().length, 0);
    } finally {
      legacy.cleanup();
    }

    const viaList = boot(picartoMod.createChatPicarto, {
      config: { channel: 'Cool_Name' },
      secret: JSON.stringify({ token: PIC_TOKEN }),
      state: {
        destinations: [
          { id: 'p1', site: 'picarto', account: 'main', actual: { engineState: 'live' }, key: 'secret-key' }
        ]
      },
      api: {
        async list() {
          return {
            ok: true,
            destinations: [{
              id: 'p1',
              site: 'picarto',
              accountId: 'main',
              enabled: true,
              engine: { id: 'obs-local' },
              actual: { engineState: 'live', siteLive: false }
            }]
          };
        }
      },
      fetch: async function fetch() { return jsonRes(200, { online: true, user_id: 3 }); },
      connect: function connect(spec) {
        viaList.connects.push(spec);
        return makeSocket();
      }
    });
    try {
      const fired = await step(viaList.clock);
      assert.strictEqual(fired.next, 15000);
      assert.strictEqual(viaList.connects.length, 1);
      assert.strictEqual(viaList.touches.state, 0);
    } finally {
      viaList.cleanup();
    }
  });

  await test('ctx.destinations.list は公開形だけを返し store が無いと unavailable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w18-dest-plug-'));
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'w18-dest-state-'));
    const pluginJs = [
      "'use strict';",
      'let seen = null;',
      'module.exports = {',
      '  load(ctx) { seen = ctx; },',
      '  start() {},',
      '  stop() {},',
      '  destroy() {},',
      '  take() { return seen; }',
      '};',
      ''
    ].join('\n');
    function writePlugin(id) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
        id: id,
        name: id,
        version: '1.0.0',
        manifestVersion: 2,
        runtime: 'inproc',
        main: 'index.js'
      }));
      fs.writeFileSync(path.join(dir, 'index.js'), pluginJs);
      return path.join(dir, 'index.js');
    }
    const withStoreMain = writePlugin('destlist');
    const bareMain = writePlugin('nolist');
    try {
      const core = createCore();
      const bag = { STATE_DIR: state, atomicWriteJsonSync: core.atomicWriteJsonSync };
      const store = createStateStore({ core: bag, logger() {} });
      const put = store.putDestination({
        id: 'fc2-main',
        site: 'fc2',
        accountId: 'main',
        enabled: true,
        engine: { id: 'obs-local', targetId: 'secret-target' },
        actual: { engineState: 'OBS_WEBSOCKET_OUTPUT_STARTED', siteLive: true, lastError: 'secret-title' }
      });
      assert.strictEqual(put.ok, true);
      const raw = JSON.stringify(store.snapshot());
      assert.ok(raw.includes('secret-target'));
      assert.ok(raw.includes('secret-title'));
      const registry = createRegistry({
        core: bag,
        appRoot: root,
        builtinRoot: root,
        externalRoot: path.join(state, 'plugins'),
        store: store,
        logger() {}
      });
      const rows = await registry.loadAll();
      assert.strictEqual(rows.find((item) => item.id === 'destlist').status, 'running');
      const listed = await require(withStoreMain).take().destinations.list();
      assert.strictEqual(listed.ok, true);
      assert.strictEqual(listed.destinations.length, 1);
      const row = listed.destinations[0];
      assert.deepStrictEqual(Object.keys(row).sort(), ['accountId', 'actual', 'enabled', 'engine', 'id', 'keyTail', 'site']);
      assert.deepStrictEqual(Object.keys(row.engine), ['id']);
      assert.deepStrictEqual(Object.keys(row.actual).sort(), ['engineState', 'siteLive']);
      assert.strictEqual(row.id, 'fc2-main');
      assert.strictEqual(row.site, 'fc2');
      assert.strictEqual(row.accountId, 'main');
      assert.strictEqual(row.enabled, true);
      assert.strictEqual(row.engine.id, 'obs-local');
      assert.strictEqual(row.actual.engineState, 'OBS_WEBSOCKET_OUTPUT_STARTED');
      assert.strictEqual(row.actual.siteLive, true);
      const dumped = JSON.stringify(listed);
      assert.strictEqual(dumped.includes('secret-target'), false);
      assert.strictEqual(dumped.includes('secret-title'), false);
      const bare = createRegistry({
        core: bag,
        appRoot: root,
        builtinRoot: root,
        externalRoot: path.join(state, 'empty-plugins'),
        logger() {}
      });
      const bareRows = await bare.loadAll();
      assert.strictEqual(bareRows.find((item) => item.id === 'nolist').status, 'running');
      const missing = await require(bareMain).take().destinations.list();
      assert.deepStrictEqual(missing, { ok: false, error: 'unavailable' });
    } finally {
      delete require.cache[withStoreMain];
      delete require.cache[bareMain];
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(state, { recursive: true, force: true });
    }
  });

  if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
  }
  console.log('all passed');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
