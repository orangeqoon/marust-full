'use strict';
const { hubSource } = require('./_ui-source');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOrchestrator } = require('./_orch');
const { authorModeSource } = require('./helpers/author-modes');
const { createApi } = require('../host/layer1/api');
const { createRegistry } = require('../host/layer1/plugin-registry');
const { createSecretProvider } = require('../host/core/vault');
const { createFakeBackend } = require('../host/core/vault-backends/fake');
const { WINDOW_ID } = require('../host/layer1/clients');
const { run } = require('../host/core/safe-runner');
const { atomicWriteJsonSync } = require('../../../scripts_core/js/atomic_io');
const { createImporter, listCatalog } = require('../plugins-author/dev-legacy-import/lib/catalog');

const WHEN = new Date('2026-10-04T03:04:05.000Z');
const SECRET = 'import-secret-9f3c-SHOULD-NOT-LOG';
const OTHER = 'import-other-9f3c-SHOULD-NOT-LOG';
const PLACEHOLDER = 'YOUR_KUKULU_APIKEY_HERE';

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

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w25-'));
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  return {
    root: root,
    state: state,
    core: {
      ROOT_DIR: root,
      STATE_DIR: state,
      atomicWriteJsonSync: atomicWriteJsonSync
    }
  };
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function spyFs() {
  const reads = [];
  return {
    reads: reads,
    existsSync(file) { return fs.existsSync(file); },
    statSync(file) { return fs.statSync(file); },
    readFileSync(file) {
      reads.push(path.resolve(file));
      return fs.readFileSync(file);
    }
  };
}

function openVault(core, logs) {
  return createSecretProvider({
    core: core,
    backend: createFakeBackend(),
    allowFake: true,
    now: function () { return WHEN; },
    logger: function (level, message) { logs.push(String(level) + ':' + String(message)); }
  });
}

// 本物の dev-legacy-import（作者用の置き場）を読み込んだ登録簿と api。金庫は偽の裏口。
function apiWithImport(bag, vault) {
  const author = path.join(bag.root, 'author-plugins');
  const dir = path.join(author, 'dev-legacy-import');
  const real = path.join(__dirname, '..', 'plugins-author', 'dev-legacy-import');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(real, 'manifest.json'), path.join(dir, 'manifest.json'));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = require(' + JSON.stringify(path.join(real, 'index.js')) + ');' + String.fromCharCode(10));
  const registry = createRegistry({
    core: bag.core, appRoot: bag.root, builtinRoot: path.join(bag.root, 'no-builtin'), authorRoot: author, externalRoot: path.join(bag.state, 'plugins'),
    secrets: vault, logger: function () {}, tierFor: function () { return 'advanced'; }, devModeFor: function () { return true; }, modeFor: function () { return 'live'; }
  });
  const api = createApi({ core: bag.core, secrets: vault, pluginRegistry: registry, now: function () { return WHEN.getTime(); } });
  registry.attachApi(api);
  return { api: api, registry: registry };
}

function logText(dir) {
  const folder = path.join(dir, 'logs', 'marust');
  if (!fs.existsSync(folder)) return '';
  return fs.readdirSync(folder).map(function (name) {
    return fs.readFileSync(path.join(folder, name), 'utf8');
  }).join('\n');
}

function assertNoLeak(text) {
  const body = String(text);
  assert.strictEqual(body.includes(SECRET), false);
  assert.strictEqual(body.includes(OTHER), false);
  assert.strictEqual(body.includes(PLACEHOLDER), false);
}

function windowCtx(permissions) {
  return { clientId: WINDOW_ID, kind: 'window', permissions: permissions };
}

function sitePlugin(id, calls) {
  const v2 = String(id).indexOf('site-') === 0;
  const manifest = {
    manifestVersion: v2 ? 2 : 1,
    defaultMode: 'legacy',
    capabilities: ['title'],
    provides: ['stream.site@1']
  };
  if (!v2) manifest.fanout = { requires: 'title', method: 'updateTitle' };
  return {
    id: id,
    manifest: manifest,
    instance: {
      isConfigured() { return true; },
      updateTitle(title, meta) {
        calls.push({ id: id, method: 'updateTitle', dryRun: !!(meta && meta.dryRun) });
        return { ok: true };
      },
      updateMetadata(input, meta) {
        calls.push({
          id: id,
          method: 'updateMetadata',
          title: input && input.title,
          category: input && input.category,
          dryRun: !!(meta && meta.dryRun),
          mode: meta && meta.mode
        });
        return { ok: true };
      }
    }
  };
}

function fanoutHost(dir, calls) {
  return createOrchestrator({
    registry: {
      isLoaded: function () { return true; },
      loadAll: async function () {},
      getRunning: function () {
        return [sitePlugin('youtube', calls), sitePlugin('site-youtube', calls)];
      }
    },
    core: { STATE_DIR: dir },
    modeSource: authorModeSource({ STATE_DIR: dir }),
    logger: function () {},
    run: function (target, method, args, options) {
      return run(target, method, args, Object.assign({}, options, { timeoutMs: 500 }));
    }
  });
}

function writeModes(dir, plugins) {
  writeJson(path.join(dir, 'services', 'marust-modes.json'), { default: 'legacy', plugins: plugins });
}

function shadowText(dir) {
  const folder = path.join(dir, 'logs', 'marust');
  const names = fs.readdirSync(folder).filter(function (name) { return name.indexOf('shadow-') === 0; });
  assert.strictEqual(names.length, 1);
  return fs.readFileSync(path.join(folder, names[0]), 'utf8');
}

async function main() {
  await test('対応表はファイル名を秘密の名前へ固定する', async () => {
    assert.deepStrictEqual(listCatalog(), [
      { name: 'tokens/credentials.json', secret: 'youtube.oauth' },
      { name: 'tokens/token.json', secret: 'youtube.oauth' },
      { name: 'services/twitch-config.json', secret: 'twitch.oauth' },
      { name: 'services/kick-config.json', secret: 'kick.oauth' },
      { name: 'tokens/kick-token.json', secret: 'kick.oauth' },
      { name: 'cookies/twitcasting-cookies.json', secret: 'cookies.twitcasting-main' },
      { name: 'services/twitcasting-config.json', secret: 'twitcasting.config' },
      { name: 'cookies/niconico-cookies.json', secret: 'cookies.niconico-main' },
      { name: 'cookies/fc2-cookies.json', secret: 'cookies.fc2-main' },
      { name: 'services/fc2-config.json', secret: 'fc2.config' },
      { name: 'cookies/soop-cookies.json', secret: 'cookies.soop-main' },
      { name: 'services/soop-config.json', secret: 'cookies.soop-main' },
      { name: 'services/soop_captured.json', secret: 'capture.soop-main.soop-save' },
      { name: 'cookies/rumble-cookies.json', secret: 'cookies.rumble-main' },
      { name: 'services/kukulu-config.json', secret: 'kukulu.config' },
      { name: 'services/picarto-config.json', secret: 'picarto.config' },
      { name: 'services/rumble-config.json', secret: 'rumble.livestream-api' }
    ]);
  });

  await test('scan は中身を読まず名前・大きさ・更新日時と秘密の名前だけ返す', async () => {
    const bag = tempRoot();
    try {
      const canonical = path.join(bag.state, 'services', 'twitch-config.json');
      const legacy = path.join(bag.root, 'streaming', 'NeonTimerApp', 'twitch-config.json');
      writeJson(canonical, { client_id: 'id', access_token: SECRET });
      writeJson(legacy, { client_id: 'id', access_token: OTHER });
      const now = Date.now();
      fs.utimesSync(canonical, now / 1000, (now - 5000) / 1000);
      fs.utimesSync(legacy, now / 1000, now / 1000);
      const legacySize = fs.statSync(legacy).size;
      const io = {
        existsSync: function (file) { return fs.existsSync(file); },
        statSync: function (file) { return fs.statSync(file); },
        readFileSync: function () { throw new Error('scan-read'); }
      };
      const scanned = createImporter({ core: bag.core, fs: io }).scan();
      assert.strictEqual(scanned.ok, true);
      const row = scanned.entries.find(function (item) { return item.name === 'services/twitch-config.json'; });
      assert.ok(row);
      assert.strictEqual(row.secret, 'twitch.oauth');
      assert.strictEqual(row.size, legacySize);
      assert.strictEqual(typeof row.mtime, 'string');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'value'), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(row, 'path'), false);
      assertNoLeak(JSON.stringify(scanned));
      const absent = path.join(bag.state, 'services', 'kick-config.json');
      assert.strictEqual(fs.existsSync(absent), false);
      assert.strictEqual(scanned.entries.some(function (item) { return item.name === 'services/kick-config.json'; }), false);
    } finally {
      rimraf(bag.root);
    }
  });

  await test('1 秒以内の二重存在は旧配置を採用し、それより新しければ正本を採用する', async () => {
    const bag = tempRoot();
    try {
      const canonical = path.join(bag.state, 'cookies', 'fc2-cookies.json');
      const legacy = path.join(bag.root, 'NeonTimerApp', 'fc2-cookies.json');
      writeJson(canonical, { cookies: { sid: 'new' } });
      writeJson(legacy, { cookies: { sid: 'old-file' } });
      const now = Date.now();
      fs.utimesSync(legacy, now / 1000, (now - 200) / 1000);
      fs.utimesSync(canonical, now / 1000, now / 1000);
      const near = createImporter({ core: bag.core, fs: fs }).scan();
      const nearRow = near.entries.find(function (item) { return item.name === 'cookies/fc2-cookies.json'; });
      assert.strictEqual(nearRow.size, fs.statSync(legacy).size);
      fs.utimesSync(canonical, now / 1000, (now + 5000) / 1000);
      const far = createImporter({ core: bag.core, fs: fs }).scan();
      const farRow = far.entries.find(function (item) { return item.name === 'cookies/fc2-cookies.json'; });
      assert.strictEqual(farRow.size, fs.statSync(canonical).size);
    } finally {
      rimraf(bag.root);
    }
  });

  await test('importSelected は選んだものだけ入れ、元ファイルは変えず、値をログに出さない', async () => {
    const bag = tempRoot();
    const logs = [];
    try {
      const twitchFile = path.join(bag.state, 'services', 'twitch-config.json');
      const kickFile = path.join(bag.state, 'services', 'kick-config.json');
      writeJson(twitchFile, {
        client_id: 'twitch-client',
        client_secret: SECRET,
        access_token: SECRET,
        refresh_token: SECRET,
        user_id: '9988',
        note: OTHER
      });
      writeJson(kickFile, { client_id: 'kick-client', client_secret: OTHER });
      const beforeTwitch = fs.readFileSync(twitchFile);
      const beforeKick = fs.readFileSync(kickFile);
      const io = spyFs();
      const vault = openVault(bag.core, logs);
      const ran = await createImporter({ core: bag.core, fs: io, secrets: vault }).importSelected(
        ['services/twitch-config.json', 'services/missing.json'],
        { actor: WINDOW_ID }
      );
      assert.strictEqual(ran.ok, true);
      assert.strictEqual(ran.results.length, 2);
      assert.strictEqual(ran.results[0].name, 'services/twitch-config.json');
      assert.strictEqual(ran.results[0].ok, true);
      assert.strictEqual(ran.results[0].secret, 'twitch.oauth');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(ran.results[0], 'error'), false);
      assert.deepStrictEqual(ran.results[1], { name: 'services/missing.json', ok: false, error: 'unknown' });
      assert.deepStrictEqual(io.reads, [path.resolve(twitchFile)]);
      assert.ok(beforeTwitch.equals(fs.readFileSync(twitchFile)));
      assert.ok(beforeKick.equals(fs.readFileSync(kickFile)));
      const stored = await vault.coreReader('import', () => true).get('twitch.oauth');
      assert.strictEqual(stored.ok, true);
      assert.deepStrictEqual(JSON.parse(stored.value), {
        access_token: SECRET,
        broadcaster_id: '9988',
        client_id: 'twitch-client',
        client_secret: SECRET,
        refresh_token: SECRET
      });
      const listed = await vault.list();
      assert.deepStrictEqual(listed.secrets.map(function (row) { return row.name; }), ['twitch.oauth']);
      assertNoLeak(JSON.stringify(ran));
      assertNoLeak(JSON.stringify(listed));
      assertNoLeak(logs.join('\n'));
      assertNoLeak(logText(bag.state));
      assert.ok(logText(bag.state).includes('twitch.oauth'));
    } finally {
      rimraf(bag.root);
    }
  });

  await test('変換は表の秘密の名前になり、同じ秘密は一度の選択でまとまる', async () => {
    const bag = tempRoot();
    const logs = [];
    try {
      writeJson(path.join(bag.state, 'tokens', 'credentials.json'), {
        installed: { client_id: 'yt-client', client_secret: SECRET, redirect_uris: ['http://localhost'] }
      });
      writeJson(path.join(bag.state, 'tokens', 'token.json'), {
        refresh_token: SECRET,
        access_token: SECRET,
        expiry_date: 1700000000000
      });
      writeJson(path.join(bag.state, 'services', 'kick-config.json'), { client_id: 'kick-client', client_secret: OTHER, redirect_uri: 'http://localhost' });
      writeJson(path.join(bag.state, 'tokens', 'kick-token.json'), { access_token: OTHER, refresh_token: OTHER });
      writeJson(path.join(bag.state, 'cookies', 'niconico-cookies.json'), { cookies: { user_session: SECRET }, csrf_token: OTHER });
      writeJson(path.join(bag.state, 'cookies', 'soop-cookies.json'), { cookieString: 'sid=' + SECRET });
      writeJson(path.join(bag.state, 'services', 'kukulu-config.json'), { apikey: SECRET, _comment: OTHER });
      writeJson(path.join(bag.state, 'services', 'picarto-config.json'), { channel: 'room', token: SECRET });
      writeJson(path.join(bag.state, 'services', 'rumble-config.json'), {
        liveStreamApiKey: 'https://rumble.com/-livestream-api/get-data?key=' + SECRET,
        cookies: OTHER
      });
      writeJson(path.join(bag.state, 'cookies', 'rumble-cookies.json'), { cookies: { u: OTHER } });
      writeJson(path.join(bag.state, 'services', 'soop_captured.json'), { url: 'https://example.invalid/save', method: 'POST', body: 'a=1&b=2', cookies: 'COOKIE-SENTINEL-' + OTHER, headers: { x: OTHER } });
      const vault = openVault(bag.core, logs);
      const names = [
        'tokens/credentials.json',
        'tokens/token.json',
        'services/kick-config.json',
        'tokens/kick-token.json',
        'cookies/niconico-cookies.json',
        'cookies/soop-cookies.json',
        'services/kukulu-config.json',
        'services/picarto-config.json',
        'services/rumble-config.json',
        'cookies/rumble-cookies.json',
        'services/soop_captured.json'
      ];
      const ran = await createImporter({ core: bag.core, secrets: vault }).importSelected(names, { actor: WINDOW_ID });
      assert.strictEqual(ran.ok, true);
      const byName = {};
      for (let i = 0; i < ran.results.length; i += 1) byName[ran.results[i].name] = ran.results[i];
      assert.strictEqual(byName['tokens/credentials.json'].secret, 'youtube.oauth');
      assert.strictEqual(byName['tokens/token.json'].secret, 'youtube.oauth');
      assert.strictEqual(byName['services/kick-config.json'].secret, 'kick.oauth');
      assert.strictEqual(byName['tokens/kick-token.json'].secret, 'kick.oauth');
      assert.strictEqual(byName['cookies/niconico-cookies.json'].secret, 'cookies.niconico-main');
      assert.strictEqual(byName['cookies/soop-cookies.json'].secret, 'cookies.soop-main');
      assert.strictEqual(byName['services/kukulu-config.json'].secret, 'kukulu.config');
      assert.strictEqual(byName['services/picarto-config.json'].secret, 'picarto.config');
      assert.strictEqual(byName['services/rumble-config.json'].secret, 'rumble.livestream-api');
      assert.strictEqual(byName['cookies/rumble-cookies.json'].secret, 'cookies.rumble-main');
      assert.strictEqual(byName['services/soop_captured.json'].secret, 'capture.soop-main.soop-save');
      assert.strictEqual(byName['services/soop_captured.json'].ok, true);
      const soopCap = await vault.coreReader('import', () => true).get('capture.soop-main.soop-save');
      assert.deepStrictEqual(JSON.parse(soopCap.value), { url: 'https://example.invalid/save', body: 'a=1&b=2' });
      const youtube = await vault.coreReader('import', () => true).get('youtube.oauth');
      assert.deepStrictEqual(JSON.parse(youtube.value), {
        access_token: SECRET,
        client_id: 'yt-client',
        client_secret: SECRET,
        expiry_date: 1700000000000,
        refresh_token: SECRET
      });
      const kick = await vault.coreReader('import', () => true).get('kick.oauth');
      assert.deepStrictEqual(JSON.parse(kick.value), {
        access_token: OTHER,
        client_id: 'kick-client',
        client_secret: OTHER,
        refresh_token: OTHER
      });
      const nico = await vault.coreReader('import', () => true).get('cookies.niconico-main');
      assert.deepStrictEqual(JSON.parse(nico.value), { user_session: SECRET });
      const soop = await vault.coreReader('import', () => true).get('cookies.soop-main');
      assert.deepStrictEqual(JSON.parse(soop.value), { sid: SECRET });
      const rumbleKey = await vault.coreReader('import', () => true).get('rumble.livestream-api');
      assert.strictEqual(rumbleKey.value, SECRET);
      const rumbleCookies = await vault.coreReader('import', () => true).get('cookies.rumble-main');
      assert.deepStrictEqual(JSON.parse(rumbleCookies.value), { u: OTHER });
      assertNoLeak(JSON.stringify(ran));
      assertNoLeak(logs.join('\n'));
      assertNoLeak(logText(bag.state));
    } finally {
      rimraf(bag.root);
    }
  });

  await test('見本のままの鍵は入れず、値はエラーにも出ない', async () => {
    const bag = tempRoot();
    const logs = [];
    try {
      writeJson(path.join(bag.state, 'services', 'kukulu-config.json'), { apikey: PLACEHOLDER });
      const vault = openVault(bag.core, logs);
      const ran = await createImporter({ core: bag.core, secrets: vault }).importSelected(
        ['services/kukulu-config.json'],
        { actor: WINDOW_ID }
      );
      assert.deepStrictEqual(ran.results, [
        { name: 'services/kukulu-config.json', ok: false, secret: 'kukulu.config', error: 'placeholder' }
      ]);
      const listed = await vault.list();
      assert.deepStrictEqual(listed.secrets, []);
      assertNoLeak(JSON.stringify(ran));
      assertNoLeak(logText(bag.state));
    } finally {
      rimraf(bag.root);
    }
  });

  await test('ウィンドウ以外の取り込みは forbidden で、監査には名前だけ', async () => {
    const bag = tempRoot();
    const logs = [];
    try {
      writeJson(path.join(bag.state, 'services', 'twitch-config.json'), {
        client_id: 'twitch-client',
        access_token: SECRET
      });
      const vault = openVault(bag.core, logs);
      const world = apiWithImport(bag, vault);
      await world.registry.loadAll();
      const api = world.api;
      const browser = { clientId: 'browser-1', kind: 'browser', permissions: ['read', 'write'] };
      const leakedName = SECRET.slice(0, 40);
      const deniedScan = await api.call('legacyImport.scan', {}, browser);
      const deniedRun = await api.call('legacyImport.run', {
        names: ['services/twitch-config.json', leakedName],
        value: SECRET
      }, browser);
      assert.deepStrictEqual(deniedScan, { ok: false, error: 'forbidden' });
      assert.deepStrictEqual(deniedRun, { ok: false, error: 'forbidden' });
      const readOnly = await api.call('legacyImport.run', { names: ['services/twitch-config.json'] }, windowCtx(['read']));
      assert.deepStrictEqual(readOnly, { ok: false, error: 'forbidden' });
      const scanned = await api.call('legacyImport.scan', {}, windowCtx(['read', 'write']));
      assert.strictEqual(scanned.ok, true);
      assert.strictEqual(scanned.entries[0].name, 'services/twitch-config.json');
      assert.strictEqual(scanned.entries[0].secretName, 'twitch.oauth');
      assert.strictEqual(scanned.entries[0].inVault, false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(scanned.entries[0], 'value'), false);
      const imported = await api.call('legacyImport.run', { names: ['services/twitch-config.json', leakedName], value: SECRET }, windowCtx(['read', 'write']));
      assert.strictEqual(imported.ok, true);
      assert.strictEqual(imported.results[0].ok, true);
      assert.strictEqual(imported.results[0].secretName, 'twitch.oauth');
      assert.deepStrictEqual(imported.results[1], { name: 'unknown', ok: false, error: 'unknown' }, '知らない名前は入力をそのまま返さない');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(imported.results[0], 'value'), false);
      const again = await api.call('legacyImport.scan', {}, windowCtx(['read']));
      assert.strictEqual(again.entries[0].inVault, true);
      const text = logText(bag.state);
      assert.ok(text.includes('services/twitch-config.json'));
      assert.ok(text.includes('unknown'));
      assert.ok(text.includes('twitch.oauth'));
      assertNoLeak(text);
      assertNoLeak(JSON.stringify(scanned) + JSON.stringify(imported) + JSON.stringify(again));
      assertNoLeak(logs.join('\n'));
      const bytes = fs.readFileSync(path.join(bag.state, 'services', 'twitch-config.json'));
      assert.ok(bytes.includes(Buffer.from(SECRET)));
    } finally {
      rimraf(bag.root);
    }
  });

  await test('v2 が live なら v1 は superseded-by-v2 で記録され、legacy なら v1 が動く', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w25-fan-'));
    try {
      writeModes(dir, { youtube: 'live', 'site-youtube': 'live' });
      const liveCalls = [];
      const liveRows = await fanoutHost(dir, liveCalls).fanout({ title: '題名', category: '', source: 'timer-ui' });
      const liveV1 = liveRows.find(function (row) { return row.id === 'youtube'; });
      const liveV2 = liveRows.find(function (row) { return row.id === 'site-youtube'; });
      assert.strictEqual(liveV1.result, 'skip');
      assert.strictEqual(liveV1.message, 'superseded-by-v2');
      assert.strictEqual(liveV2.result, 'ok');
      assert.deepStrictEqual(liveCalls, [{
        id: 'site-youtube',
        method: 'updateMetadata',
        title: '題名',
        category: '',
        dryRun: false,
        mode: 'live'
      }]);
      const liveLog = shadowText(dir);
      assert.ok(liveLog.includes('superseded-by-v2'));
      assert.ok(liveLog.includes('"id":"youtube"'));

      writeModes(dir, { youtube: 'live', 'site-youtube': 'legacy' });
      const legacyCalls = [];
      const legacyRows = await fanoutHost(dir, legacyCalls).fanout({ title: '題名', category: '', source: 'timer-ui' });
      const legacyV1 = legacyRows.find(function (row) { return row.id === 'youtube'; });
      const legacyV2 = legacyRows.find(function (row) { return row.id === 'site-youtube'; });
      assert.strictEqual(legacyV1.result, 'ok');
      assert.strictEqual(legacyV2.message, 'legacy-mode');
      assert.deepStrictEqual(legacyCalls, [{ id: 'youtube', method: 'updateTitle', dryRun: false }]);

      writeModes(dir, { youtube: 'live', 'site-youtube': 'shadow' });
      const shadowCalls = [];
      const shadowRows = await fanoutHost(dir, shadowCalls).fanout({ title: '題名', category: '', source: 'timer-ui' });
      const shadowV1 = shadowRows.find(function (row) { return row.id === 'youtube'; });
      assert.strictEqual(shadowV1.message, 'superseded-by-v2');
      assert.deepStrictEqual(shadowCalls, [{
        id: 'site-youtube',
        method: 'updateMetadata',
        title: '題名',
        category: '',
        dryRun: true,
        mode: 'shadow'
      }]);
    } finally {
      rimraf(dir);
    }
  });

  await test('twitcasting.config と fc2.config は設定ファイルの項目だけを金庫へコピーする', async () => {
    const bag = tempRoot();
    const logs = [];
    try {
      const twitcastingFile = path.join(bag.state, 'services', 'twitcasting-config.json');
      const fc2Legacy = path.join(bag.root, 'NeonTimerApp', 'fc2-config.json');
      writeJson(twitcastingFile, { access_token: SECRET, client_secret: OTHER, client_id: 'tc-client' });
      writeJson(fc2Legacy, { channel_id: 555, title: OTHER });
      const beforeTwitcasting = fs.readFileSync(twitcastingFile);
      const beforeFc2 = fs.readFileSync(fc2Legacy);
      const vault = openVault(bag.core, logs);
      const scanned = createImporter({ core: bag.core, secrets: vault }).scan();
      const names = scanned.entries.map(function (row) { return row.name; });
      assert.ok(names.indexOf('services/twitcasting-config.json') !== -1);
      assert.ok(names.indexOf('services/fc2-config.json') !== -1);
      const ran = await createImporter({ core: bag.core, secrets: vault }).importSelected(
        ['services/twitcasting-config.json', 'services/fc2-config.json'],
        { actor: WINDOW_ID }
      );
      assert.strictEqual(ran.ok, true);
      assert.strictEqual(ran.results[0].secret, 'twitcasting.config');
      assert.strictEqual(ran.results[1].secret, 'fc2.config');
      const twitcasting = await vault.coreReader('import', () => true).get('twitcasting.config');
      const fc2 = await vault.coreReader('import', () => true).get('fc2.config');
      assert.deepStrictEqual(JSON.parse(twitcasting.value), { access_token: SECRET });
      assert.deepStrictEqual(JSON.parse(fc2.value), { channel_id: '555' });
      assert.ok(beforeTwitcasting.equals(fs.readFileSync(twitcastingFile)));
      assert.ok(beforeFc2.equals(fs.readFileSync(fc2Legacy)));
      assertNoLeak(JSON.stringify(ran));
      assertNoLeak(JSON.stringify(scanned));
      assertNoLeak(logs.join('\n'));
      assertNoLeak(logText(bag.state));
      const bad = await createImporter({ core: bag.core, secrets: vault }).importSelected(
        ['services/fc2-config.json'],
        { actor: WINDOW_ID }
      );
      writeJson(fc2Legacy, { channel_id: 'not-a-channel' });
      const rejected = await createImporter({ core: bag.core, secrets: vault }).importSelected(
        ['services/fc2-config.json'],
        { actor: WINDOW_ID }
      );
      assert.strictEqual(bad.results[0].ok, true);
      assert.strictEqual(rejected.results[0].ok, false);
      assert.strictEqual(rejected.results[0].error, 'missing-field');
      assertNoLeak(JSON.stringify(rejected));
    } finally {
      rimraf(bag.root);
    }
  });

  await test('v2 は fanout 宣言を見ずに updateMetadata を受け、失敗符号だけ記録する', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-w25-meta-'));
    try {
      writeModes(dir, { kick: 'live', 'site-kick': 'shadow', timer: 'shadow' });
      const calls = [];
      const orch = createOrchestrator({
        registry: {
          isLoaded: function () { return true; },
          loadAll: async function () {},
          getRunning: function () {
            return [
              {
                id: 'kick',
                manifest: {
                  manifestVersion: 1,
                  fanout: { requires: 'title', method: 'updateTitle' },
                  provides: ['stream.site@1']
                },
                instance: {
                  isConfigured: function () { return true; },
                  updateTitle: function () { calls.push('v1'); return { ok: true }; }
                }
              },
              {
                id: 'site-kick',
                manifest: {
                  manifestVersion: 2,
                  fanout: { requires: 'title', method: 'updateTitle' },
                  provides: ['stream.site@1', 'ui.panel@1']
                },
                instance: {
                  isConfigured: function () { return true; },
                  updateTitle: function () { calls.push('v2-title'); return { ok: true }; },
                  updateMetadata: function () { calls.push('v2-metadata'); return { ok: false, error: 'needs-title' }; }
                }
              },
              {
                id: 'timer',
                manifest: { manifestVersion: 2, provides: ['session.controller@1'], defaultMode: 'shadow' },
                instance: {
                  isConfigured: function () { return true; },
                  updateMetadata: function () { calls.push('timer'); return { ok: true }; }
                }
              }
            ];
          }
        },
        core: { STATE_DIR: dir },
        modeSource: authorModeSource({ STATE_DIR: dir }),
        logger: function () {},
        run: function (target, method, args, options) {
          return run(target, method, args, Object.assign({}, options, { timeoutMs: 500 }));
        }
      });
      const rows = await orch.fanout({ title: '', category: '', source: 'timer-ui' });
      const v1 = rows.find(function (row) { return row.id === 'kick'; });
      const v2 = rows.find(function (row) { return row.id === 'site-kick'; });
      const timer = rows.find(function (row) { return row.id === 'timer'; });
      assert.strictEqual(v1.message, 'superseded-by-v2');
      assert.strictEqual(v2.result, 'error');
      assert.strictEqual(v2.message, 'needs-title');
      assert.strictEqual(timer.message, 'no-fanout');
      assert.deepStrictEqual(calls, ['v2-metadata']);
      const text = shadowText(dir);
      assert.ok(text.indexOf('needs-title') !== -1);
      assert.ok(text.indexOf('superseded-by-v2') !== -1);
    } finally {
      rimraf(dir);
    }
  });

  await test('取り込みの画面（dev-legacy-import のパネル）は取り込みの名前だけを描く', async () => {
    const dir = path.join(__dirname, '..', 'plugins-author', 'dev-legacy-import', 'ui');
    const html = fs.readFileSync(path.join(dir, 'panel.html'), 'utf8');
    const js = fs.readFileSync(path.join(dir, 'panel.js'), 'utf8');
    assert.ok(html.includes('値は表示しません'));
    assert.ok(js.includes("relay('legacyImport.scan'"));
    assert.ok(js.includes("relay('legacyImport.run'"));
    assert.ok(js.includes('data-import-name'));
    const paint = js.slice(js.indexOf('function paintList'), js.indexOf('function paintResults'));
    const resultPaint = js.slice(js.indexOf('function paintResults'), js.indexOf('// which:'));
    assert.strictEqual(paint.includes('row.value'), false);
    assert.strictEqual(resultPaint.includes('row.value'), false);
  });
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
}).then(function () {
  if (failed) {
    console.error('[marust] w25 tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] w25 tests passed');
});
