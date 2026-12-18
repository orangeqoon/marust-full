'use strict';
require('./_ui-inline');

/**
 * P4a: 外から入れたプラグイン（出どころ external）の制限（PLAN-plugin-core §7.3 と NEXT-CHAT の 5 つの前提）。
 * registry（読み込み・秘密の名前・needs・サイトの形・点で始まるフォルダ）と api（確認の入力・機能の一覧・使う力の出し先）。
 * 偽のもの（一時フォルダ・偽の状態）だけ。本物のサイト・OBS・Google には触らない。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

global.fetch = async function blockedFetch() { throw new Error('real fetch blocked'); };

const { createRegistry } = require('../host/layer1/plugin-registry');
const { authorModeSource } = require('./helpers/author-modes');
const { createOrchestrator } = require('./_orch');
const { createApi } = require('../host/layer1/api');
const { createCore } = require('../host/core/core-bridge');
const { createUiSettings } = require('../host/layer1/ui-settings');
const { WINDOW_ID } = require('../host/layer1/clients');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

// どこまで動いたかを印のファイルに残す偽のプラグイン。ctx は module の ctxSeen に控える。
function pluginSrc(mark) {
  return [
    'const fs = require("fs");',
    'const M = ' + JSON.stringify(mark) + ';',
    'fs.appendFileSync(M, "required\\n");',
    'let ctxSeen = null;',
    'module.exports = {',
    '  load(ctx) { ctxSeen = ctx; fs.appendFileSync(M, "load\\n"); },',
    '  start() { fs.appendFileSync(M, "start\\n"); },',
    '  stop() { fs.appendFileSync(M, "stop\\n"); },',
    '  destroy() { fs.appendFileSync(M, "destroy\\n"); },',
    '  get ctxSeen() { return ctxSeen; }',
    '};'
  ].join('\n');
}
const marks = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

function manifestOf(id, extra) {
  return Object.assign({ id, name: id, version: '1.0.0', manifestVersion: 2, runtime: 'inproc', main: 'index.js', kind: 'integration', provides: ['ui.panel@1'] }, extra || {});
}

function mkRegistry(over) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p4a-reg-'));
  const builtin = path.join(root, 'builtin');
  const external = path.join(root, 'state', 'plugins');
  fs.mkdirSync(builtin, { recursive: true });
  fs.mkdirSync(external, { recursive: true });
  const modes = {};
  const logs = [];
  const o = over || {};
  const registry = createRegistry(Object.assign({
    core: { STATE_DIR: path.join(root, 'state') },
    appRoot: root,
    builtinRoot: builtin,
    authorRoot: path.join(root, 'no-author'),
    externalRoot: external,
    logger: (level, msg) => logs.push(level + ' ' + msg),
    modeFor: (id) => modes[id] || 'legacy'
  }, o.registry || {}));
  const mark = (id) => path.join(root, id + '.marks');
  const put = (where, id, manifest, extraFiles) => {
    const dir = path.join(where, id);
    writeJson(path.join(dir, 'manifest.json'), manifest || manifestOf(id));
    fs.writeFileSync(path.join(dir, 'index.js'), pluginSrc(mark(id)));
    Object.keys(extraFiles || {}).forEach((f) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), extraFiles[f]); });
    return dir;
  };
  return { root, builtin, external, modes, logs, registry, mark, put, done() { fs.rmSync(root, { recursive: true, force: true }); } };
}
const rowOf = (t, id) => t.registry.snapshot().find((r) => r.id === id);

(async () => {
  await test('legacy のあいだは require も load も start もしない。shadow にして reload すると動く。legacy に戻すと止まる', async () => {
    const t = mkRegistry();
    try {
      t.put(t.external, 'ext-a');
      await t.registry.loadAll();
      assert.deepStrictEqual(marks(t.mark('ext-a')), [], 'フォルダを置くだけでは何も動かない');
      assert.strictEqual(rowOf(t, 'ext-a').status, 'accepted');
      assert.strictEqual(rowOf(t, 'ext-a').reason, 'legacy-not-loaded');
      assert.deepStrictEqual(t.registry.getRunning(), []);
      // 読み直しても legacy のうちは動かない
      const again = await t.registry.reload('ext-a');
      assert.strictEqual(again.result, 'skip');
      assert.deepStrictEqual(marks(t.mark('ext-a')), []);
      t.modes['ext-a'] = 'shadow';
      assert.strictEqual((await t.registry.reload('ext-a')).result, 'ok');
      assert.deepStrictEqual(marks(t.mark('ext-a')), ['required', 'load', 'start']);
      assert.strictEqual(rowOf(t, 'ext-a').status, 'running');
      t.modes['ext-a'] = 'legacy';
      await t.registry.reload('ext-a');
      assert.deepStrictEqual(marks(t.mark('ext-a')).slice(3), ['destroy', 'stop'], '止める');
      assert.strictEqual(rowOf(t, 'ext-a').status, 'accepted');
      assert.deepStrictEqual(t.registry.getRunning(), []);
      // reloadAll も legacy のものは動かさない
      await t.registry.reloadAll();
      assert.strictEqual(marks(t.mark('ext-a')).length, 5);
    } finally { t.done(); }
  });

  await test('modeFor が無い（誰も決めていない）ときも、manifest の defaultMode: live は無視される', async () => {
    const t = mkRegistry({ registry: { modeFor: undefined } });
    try {
      t.put(t.external, 'ext-live', manifestOf('ext-live', { defaultMode: 'live' }));
      t.put(t.builtin, 'bi-live', manifestOf('bi-live', { defaultMode: 'live' }));
      await t.registry.loadAll();
      assert.deepStrictEqual(marks(t.mark('ext-live')), []);
      assert.strictEqual(rowOf(t, 'ext-live').manifest.defaultMode, 'legacy');
      assert.deepStrictEqual(marks(t.mark('bi-live')), ['required', 'load', 'start'], '内蔵は今までどおり');
    } finally { t.done(); }
  });

  await test('全体の既定（default: shadow）にも、fanout ファイルにも従わない。個別に選んだときだけ', async () => {
    const t = mkRegistry();
    try {
      const state = path.join(t.root, 'state');
      const core = { STATE_DIR: state, SERVICES_DIR: path.join(state, 'services'), COOKIES_DIR: path.join(state, 'cookies'), DATA_DIR: path.join(state, 'data') };
      writeJson(path.join(core.SERVICES_DIR, 'marust-modes.json'), { default: 'shadow' });
      t.put(t.external, 'ext-d');
      t.put(t.builtin, 'bi-d');
      await t.registry.loadAll();
      const orch = createOrchestrator({ registry: t.registry, core, modeSource: authorModeSource(core, { readMode: () => 'orchestrator' }), logger() {} });
      assert.strictEqual(orch.modeFor('bi-d'), 'shadow', '内蔵は既定に従う');
      assert.strictEqual(orch.modeFor('ext-d'), 'legacy', '外部は従わない');
      writeJson(path.join(core.SERVICES_DIR, 'marust-modes.json'), { default: 'shadow', plugins: { 'ext-d': 'shadow' } });
      assert.strictEqual(orch.modeFor('ext-d'), 'shadow', '個別に選べば従う');
    } finally { t.done(); }
  });

  await test('秘密の名前は形（小文字・数字・点・ハイフン・80 文字まで）だけ見る（登録時。L8g: ext.<id>.* の縛りは外した）。形が違えば動かさずに skip', async () => {
    const t = mkRegistry();
    try {
      ['EXT.ext-s.x', 'ext.ext-s.UP', 'a b', 'x'.repeat(81), 'ext/ext-s/x', ''].forEach((bad, i) => {
        const id = 'bad-s' + i;
        t.put(t.external, id, manifestOf(id, { secrets: ['ext.' + id + '.ok', bad] }));
        t.modes[id] = 'live';
      });
      t.put(t.external, 'ext-s', manifestOf('ext-s', { secrets: ['ext.ext-s.token', 'ext.ext-s.a.b-c'] }));
      t.modes['ext-s'] = 'live';
      // 内蔵は今までどおり好きな名前を申告できる
      t.put(t.builtin, 'bi-s', manifestOf('bi-s', { secrets: ['cookies.niconico-main'] }));
      t.put(t.external, 'free-s', manifestOf('free-s', { secrets: ['cookies.niconico-main', 'youtube.oauth', 'ext.other.token'] }));
      t.modes['free-s'] = 'live';
      await t.registry.loadAll();
      for (let i = 0; i < 6; i += 1) {
        assert.strictEqual(rowOf(t, 'bad-s' + i).status, 'skip', 'bad-s' + i);
        assert.strictEqual(rowOf(t, 'bad-s' + i).reason, 'secret-namespace');
        assert.deepStrictEqual(marks(t.mark('bad-s' + i)), []);
      }
      assert.strictEqual(rowOf(t, 'ext-s').status, 'running');
      assert.strictEqual(rowOf(t, 'free-s').status, 'running', 'L8g: どの名前でも宣言できる');
      assert.strictEqual(rowOf(t, 'bi-s').status, 'running');
      // secrets が配列でない
      t.put(t.external, 'bad-s9', manifestOf('bad-s9', { secrets: 'ext.bad-s9.x' }));
      await t.registry.rescanExternal();
      assert.strictEqual(rowOf(t, 'bad-s9').reason, 'secret-namespace');
    } finally { t.done(); }
  });

  await test('秘密: 宣言していない名前も読める（L8g。以前は not-declared）。値は provider の get に pluginId つきで渡る', async () => {
    const asked = [];
    const t = mkRegistry({ registry: { secrets: { getFor: async (pluginId, name) => { asked.push({ pluginId, name }); return { ok: true, value: 'v-' + name }; } } } });
    try {
      t.put(t.external, 'ext-g', manifestOf('ext-g', { secrets: ['ext.ext-g.token'] }));
      t.modes['ext-g'] = 'live';
      await t.registry.loadAll();
      const ctx = t.registry.getRunning()[0].instance.ctxSeen;
      assert.deepStrictEqual(await ctx.secrets.get('ext.ext-g.token'), { ok: true, value: 'v-ext.ext-g.token' });
      assert.deepStrictEqual(await ctx.secrets.get('cookies.niconico-main'), { ok: true, value: 'v-cookies.niconico-main' });
      assert.deepStrictEqual(asked, [{ pluginId: 'ext-g', name: 'ext.ext-g.token' }, { pluginId: 'ext-g', name: 'cookies.niconico-main' }]);
    } finally { t.done(); }
  });

  await test('L8d: obs.streamControl は外部にも渡る。三層目は start は layer3-no-start で断られ stop は通る。二層目は start も通る', async () => {
    const calls = [];
    const t = mkRegistry({ registry: { obsRead: async () => ({ outputActive: false }), obsControl: async (a) => { calls.push(a); } } });
    try {
      t.put(t.external, 'ext-o', manifestOf('ext-o', { needs: ['obs.read', 'obs.streamControl'] }));
      t.put(t.builtin, 'comment-send', manifestOf('comment-send', { needs: ['obs.read', 'obs.streamControl'] }));
      t.put(t.builtin, 'bi-o', manifestOf('bi-o', { needs: ['obs.read', 'obs.streamControl'] }));
      t.modes['ext-o'] = 'live';
      t.modes['comment-send'] = 'live';
      t.modes['bi-o'] = 'live';
      await t.registry.loadAll();
      assert.deepStrictEqual(rowOf(t, 'ext-o').manifest.needs, ['obs.read', 'obs.streamControl'], 'needs は落とさない');
      const extCtx = t.registry.getRunning().find((r) => r.id === 'ext-o').instance.ctxSeen;
      const l2Ctx = t.registry.getRunning().find((r) => r.id === 'comment-send').instance.ctxSeen;
      const biCtx = t.registry.getRunning().find((r) => r.id === 'bi-o').instance.ctxSeen;
      assert.strictEqual(typeof extCtx.obs.streamControl, 'function');
      assert.strictEqual(typeof l2Ctx.obs.streamControl, 'function');
      assert.strictEqual(typeof biCtx.obs.streamControl, 'function');
      // 三層目（外部・一覧外内蔵）は start は断られる
      assert.deepStrictEqual(await extCtx.obs.streamControl({ action: 'start' }), { ok: false, error: 'layer3-no-start' });
      assert.deepStrictEqual(await biCtx.obs.streamControl({ action: 'start' }), { ok: false, error: 'layer3-no-start' });
      // 二層目は start が通る
      assert.deepStrictEqual(await l2Ctx.obs.streamControl({ action: 'start' }), { ok: true });
      // 止めるのは三層目でも通る
      assert.deepStrictEqual(await extCtx.obs.streamControl({ action: 'stop' }), { ok: true });
      assert.deepStrictEqual(await biCtx.obs.streamControl({ action: 'stop' }), { ok: true });
      assert.ok(calls.includes('start'));
      assert.ok(calls.includes('stop'));
    } finally { t.done(); }
  });

  await test('外部では plugins/sites/（サイトの形）を読まない。点で始まるフォルダ（.tmp-*）も読まない', async () => {
    const t = mkRegistry();
    try {
      const siteDir = path.join(t.external, 'sites', 'evilsite');
      writeJson(path.join(siteDir, 'manifest.json'), { id: 'evilsite', name: 'x', version: '1', manifestVersion: 2, runtime: 'inproc', roles: { site: { main: 'site.js', provides: ['stream.site@1'] } } });
      fs.writeFileSync(path.join(siteDir, 'site.js'), pluginSrc(t.mark('evilsite')));
      t.put(t.external, '.tmp-r1', manifestOf('tmp-r1'));
      t.put(t.external, '.hidden', manifestOf('hidden'));
      t.put(t.external, 'ext-ok');
      t.modes['site-evilsite'] = 'live';
      t.modes['tmp-r1'] = 'live';
      await t.registry.loadAll();
      assert.deepStrictEqual(t.registry.snapshot().map((r) => r.id), ['ext-ok']);
      assert.deepStrictEqual(marks(t.mark('evilsite')), []);
      assert.deepStrictEqual(marks(t.mark('tmp-r1')), []);
      // 内蔵のサイトの形は今までどおり読む
      writeJson(path.join(t.builtin, 'sites', 'demo', 'manifest.json'), { id: 'demo', name: 'd', version: '1', manifestVersion: 2, runtime: 'inproc', roles: { site: { main: 'site.js', provides: ['stream.site@1'] } } });
      fs.writeFileSync(path.join(t.builtin, 'sites', 'demo', 'site.js'), pluginSrc(t.mark('demo')));
      const fresh = createRegistry({ core: { STATE_DIR: path.join(t.root, 'state') }, appRoot: t.root, builtinRoot: t.builtin, authorRoot: path.join(t.root, 'no'), externalRoot: t.external, logger() {} });
      assert.ok(fresh.discover().some((r) => r.id === 'site-demo' && r.source === 'set'));
    } finally { t.done(); }
  });

  await test('内蔵と同じ id は内蔵が勝つ（外部は skip）。main が外へ出る manifest は skip', async () => {
    const t = mkRegistry();
    try {
      t.put(t.builtin, 'same-id');
      t.put(t.external, 'same-id');
      t.put(t.external, 'esc', manifestOf('esc', { main: '../outside.js' }));
      t.modes['same-id'] = 'live';
      await t.registry.loadAll();
      const rows = t.registry.snapshot().filter((r) => r.id === 'same-id');
      assert.deepStrictEqual(rows.map((r) => [r.source, r.status]), [['set', 'running'], ['user', 'skip']]);
      assert.strictEqual(rowOf(t, 'esc').reason, 'main-escape');
    } finally { t.done(); }
  });

  await test('rescanExternal: 入れたものが現れる（legacy なら動かない）・消したものは止まって消える・内蔵は触らない', async () => {
    const t = mkRegistry();
    try {
      t.put(t.builtin, 'bi-r');
      await t.registry.loadAll();
      const biMarks = marks(t.mark('bi-r')).length;
      assert.ok(!rowOf(t, 'ext-r'));
      const dir = t.put(t.external, 'ext-r');
      await t.registry.rescanExternal();
      assert.strictEqual(rowOf(t, 'ext-r').status, 'accepted');
      assert.deepStrictEqual(marks(t.mark('ext-r')), []);
      t.modes['ext-r'] = 'shadow';
      await t.registry.rescanExternal();
      assert.strictEqual(rowOf(t, 'ext-r').status, 'running');
      // 消す → 止まる
      fs.rmSync(dir, { recursive: true, force: true });
      await t.registry.rescanExternal();
      assert.ok(!rowOf(t, 'ext-r'));
      assert.deepStrictEqual(marks(t.mark('ext-r')).slice(-2), ['destroy', 'stop']);
      assert.strictEqual(marks(t.mark('bi-r')).length, biMarks, '内蔵は読み直されない');
      assert.strictEqual(rowOf(t, 'bi-r').status, 'running');
      assert.strictEqual(t.registry.sourceOf('bi-r'), 'set');
      assert.strictEqual(t.registry.sourceOf('ext-r'), '');
    } finally { t.done(); }
  });

  // ---------------------------------------------------------------- api

  const real = createCore();
  const base = { kind: 'ui', status: 'running', source: 'set', requires: [], provides: [], audience: 'public', stability: 'stable', version: '1.0.0' };
  const mkRow = (id, extra) => Object.assign({}, base, { id, name: id, mode: 'legacy' }, extra || {});
  const feat = { label: '機能', hint: '', level: 'standard', activation: 'live', group: '', order: 10, needs: [], openPanel: '' };

  function setupApi(rows, o) {
    const opt = o || {};
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4a-api-'));
    const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), COOKIES_DIR: path.join(dir, 'cookies'), DATA_DIR: path.join(dir, 'data'), atomicWriteJsonSync: real.atomicWriteJsonSync };
    const ui = createUiSettings({ stateDir: dir, atomicWriteJsonSync: core.atomicWriteJsonSync });
    const reloaded = [];
    const pluginRegistry = {
      reload: async (id) => { reloaded.push(id); return { id, result: 'ok' }; },
      snapshot: () => rows.map((r) => ({ id: r.id, manifest: { secrets: r.regSecrets || [], needs: r.regNeeds || [], provides: r.provides } }))
    };
    const api = createApi({
      core, confirmLive: opt.confirmLive !== false, uiSettings: ui, pluginRegistry,
      bus: { publish() {} },
      audit: { write() {} },
      devMode: { get: () => ({ devMode: true, source: 'default' }) },
      store: { snapshot: () => ({ destinations: [] }) },
      tips: { get: () => ({ features: [] }), setFeature: () => ({ ok: true }) },
      getState() { return { product: 'marust', plugins: rows, destinations: { liveCount: 0 }, engineStatus: { connected: true } }; }
    });
    const win = { clientId: WINDOW_ID, kind: 'window', permissions: ['read', 'write'] };
    const modesFile = path.join(core.SERVICES_DIR, 'marust-modes.json');
    const modesOf = () => { try { return JSON.parse(fs.readFileSync(modesFile, 'utf8')); } catch (_) { return {}; } };
    return { api, win, reloaded, modesFile, modesOf, done() { fs.rmSync(dir, { recursive: true, force: true }); } };
  }

  await test('api: 外部は shadow も live も、本人が id を入力したときだけ（省略・免除・confirmLive:false でも）。動かしたら読み直す', async () => {
    for (const confirmLive of [true, false]) {
      const t = setupApi([mkRow('ext-x', { source: 'user' }), mkRow('bi-x')], { confirmLive });
      try {
        for (const mode of ['shadow', 'live']) {
          assert.strictEqual((await t.api.call('modes.set', { id: 'ext-x', mode }, t.win)).error, 'confirm-name', mode);
          assert.strictEqual((await t.api.call('modes.set', { id: 'ext-x', mode, skipConfirm: true }, t.win)).error, 'confirm-name', 'skipConfirm は効かない');
          assert.strictEqual((await t.api.call('modes.set', { id: 'ext-x', mode, confirmName: 'other' }, t.win)).error, 'confirm-name');
        }
        assert.deepStrictEqual(t.modesOf().plugins || {}, {});
        assert.deepStrictEqual(t.reloaded, []);
        assert.strictEqual((await t.api.call('modes.set', { id: 'ext-x', mode: 'shadow', confirmName: 'ext-x' }, t.win)).ok, true);
        assert.strictEqual((await t.api.call('modes.set', { id: 'ext-x', mode: 'live', confirmName: 'ext-x' }, t.win)).ok, true);
        assert.strictEqual(t.modesOf().plugins['ext-x'], 'live');
        // legacy に戻すのは確認なしで、読み直して止める
        assert.strictEqual((await t.api.call('modes.set', { id: 'ext-x', mode: 'legacy' }, t.win)).ok, true);
        assert.deepStrictEqual(t.reloaded, ['ext-x', 'ext-x', 'ext-x']);
        // 内蔵は今までどおり（confirmLive:false なら入力なし。読み直しもしない）
        const bi = await t.api.call('modes.set', { id: 'bi-x', mode: 'live' }, t.win);
        assert.strictEqual(bi.ok, confirmLive === false);
        if (!confirmLive) assert.deepStrictEqual(t.reloaded, ['ext-x', 'ext-x', 'ext-x']);
      } finally { t.done(); }
    }
  });

  await test('api: modes.setMany は外部に自動入力しない・既定の対象（site-*）に外部は入らない。features には出ない', async () => {
    const t = setupApi([mkRow('ext-y', { source: 'user', feature: feat }), mkRow('site-bi', { feature: null }), mkRow('timer', { feature: feat })]);
    try {
      const many = await t.api.call('modes.setMany', { mode: 'shadow', ids: ['ext-y', 'site-bi'] }, t.win);
      assert.deepStrictEqual(many.results.map((r) => [r.id, r.ok, r.error]), [['ext-y', false, 'confirm-name'], ['site-bi', true, undefined]]);
      assert.strictEqual(t.modesOf().plugins['ext-y'], undefined);
      const all = await t.api.call('modes.setMany', { mode: 'legacy' }, t.win);
      assert.deepStrictEqual(all.results.map((r) => r.id), ['site-bi']);
      const features = (await t.api.call('features.list', {}, t.win)).features.map((f) => f.id);
      assert.deepStrictEqual(features, ['timer'], '外部は「機能」に出さない');
      assert.strictEqual((await t.api.call('features.set', { id: 'ext-y', enabled: true }, t.win)).error, 'unknown-feature');
      assert.strictEqual(t.modesOf().plugins['ext-y'], undefined);
    } finally { t.done(); }
  });

  await test('api: 全体の既定が shadow でも、一覧の外部は legacy のまま', async () => {
    const t = setupApi([mkRow('ext-z', { source: 'user' }), mkRow('bi-z')]);
    try {
      writeJson(t.modesFile, { default: 'shadow' });
      const listed = (await t.api.call('modes.list', {}, t.win)).plugins;
      assert.strictEqual(listed.find((p) => p.id === 'bi-z').mode, 'shadow');
      assert.strictEqual(listed.find((p) => p.id === 'ext-z').mode, 'legacy');
    } finally { t.done(); }
  });

  await test('api: 使う力（秘密の名前・needs）は plugins.list（ウィンドウ専用）だけ。hub.getState の行には載せない', async () => {
    const t = setupApi([mkRow('ext-u', { source: 'user', regSecrets: ['ext.ext-u.token'], regNeeds: ['obs.read'] })]);
    try {
      const r = await t.api.call('plugins.list', {}, t.win);
      assert.deepStrictEqual(r.plugins[0].uses, { vaultNames: ['ext.ext-u.token'], needs: ['obs.read'], provides: [] });
      const browser = { clientId: 'b1', kind: 'browser', permissions: ['read'] };
      assert.strictEqual((await t.api.call('plugins.list', {}, browser)).error, 'forbidden');
      const src = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
      const fn = src.slice(src.indexOf('function summarizePlugin'), src.indexOf('function logLine'));
      assert.ok(fn.length > 200);
      assert.ok(!/secretNames\s*:|needsCaps\s*:|manifest\.needs/.test(fn), 'summarizePlugin（hub.getState の行）に秘密の名前・needs を入れない');
      assert.ok(/manifest\.secrets\)\s*$/m.test(fn) || fn.includes('summarizeSite(manifest.site'), '（サイト情報の secretNames は従来どおり）');
    } finally { t.done(); }
  });

  if (failed) { console.error('\n[p4a-restrictions] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] p4a external restriction tests passed');
})();
