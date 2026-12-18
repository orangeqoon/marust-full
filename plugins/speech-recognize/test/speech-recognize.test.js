'use strict';

/** 音声認識（speech-recognize）。偽物だけ。外へは通信しない。本物の認識ソフト・マイクは使わない。 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

global.fetch = async function blockedFetch() { throw new Error('real fetch blocked'); };

const ROOT = path.join(__dirname, '..', '..', '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'speech-recognize');
const { createRegistry } = require('../../../host/layer1/plugin-registry');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8'));
const plugin = require('..');
const intents = require('../lib/intents');
const engines = require('../lib/engine');

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok ' + name); } catch (err) { failed += 1; console.error('FAIL ' + name); console.error(err && err.stack ? err.stack : err); }
}

/** 偽の ctx。api.call は「呼ばれたら記録する」だけ（呼ばれないことを確かめる）。 */
function fakeCtx(opts) {
  const o = opts || {};
  const dir = o.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'speech-recognize-'));
  const published = [];
  const apiCalls = [];
  return {
    dir: dir,
    published: published,
    apiCalls: apiCalls,
    ctx: {
      id: 'speech-recognize',
      dataDir: dir,
      mode: () => o.mode || 'live',
      redact: (s) => String(s).replace(/test-key-[a-z0-9]+/g, '***'),
      events: { NAMES: { PLUGIN_DATA_CHANGED: 'plugin.dataChanged' } },
      bus: { publish: (name, payload) => published.push({ name: name, payload: payload }) },
      api: { call: (method, params) => { apiCalls.push({ method: method, params: params }); return Promise.resolve({ ok: true }); } },
      logger() {}
    }
  };
}

function cleanup(f) { try { fs.rmSync(f.dir, { recursive: true, force: true }); } catch (_) { /* 無視 */ } }

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stdout.setEncoding = () => {};
  c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', null)); };
  return c;
}

(async () => {
  await test('manifest: v2・公開・試験中・既定は使わない（legacy）・上級・パネル', () => {
    assert.strictEqual(manifest.manifestVersion, 2);
    assert.strictEqual(manifest.coreApi, 2);
    assert.strictEqual(manifest.runtime, 'inproc');
    assert.strictEqual(manifest.kind, 'integration');
    assert.strictEqual(manifest.audience, 'public');
    assert.strictEqual(manifest.stability, 'experimental');
    assert.strictEqual(manifest.tier, 'advanced');
    assert.strictEqual(manifest.defaultMode, 'legacy');
    assert.strictEqual(manifest.version, '0.1.0');
    assert.deepStrictEqual(manifest.provides, ['ui.panel@1']);
    assert.strictEqual(manifest.secrets, undefined);
    assert.deepStrictEqual(manifest.needs.slice().sort(), ['events.emit', 'storage']);
    assert.strictEqual(manifest.api, undefined, '丸ストの API は呼ばない（api.calls を持たない）');
  });

  await test('manifest: actions が index.js と同じで、書き込みは write', () => {
    const fns = Object.keys(plugin.create().actions).sort();
    assert.deepStrictEqual(Object.keys(manifest.actions).sort(), fns);
    ['start', 'stop', 'push', 'confirm', 'cancel', 'setSettings'].forEach((a) => assert.strictEqual(manifest.actions[a], 'write', a));
    ['getStatus', 'getLast', 'listPending', 'getSettings'].forEach((a) => assert.strictEqual(manifest.actions[a], 'read', a));
  });

  await test('レジストリが受け付ける', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-recognize-reg-'));
    try {
      const registry = createRegistry({ appRoot: ROOT, core: { STATE_DIR: stateDir }, logger() {} });
      const found = registry.discover().filter((r) => r.id === 'speech-recognize');
      assert.strictEqual(found.length, 1);
      assert.strictEqual(found[0].status, 'accepted', found[0].reason);
    } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
  });

  await test('intents: 題名・カテゴリ・まとめて・かぎ括弧', () => {
    let r = intents.parse('タイトルを「だらだらする」にして');
    assert.strictEqual(r.kind, 'write');
    assert.deepStrictEqual(r.proposal.params, { title: 'だらだらする' });
    assert.strictEqual(r.proposal.method, 'hub.fanout');
    r = intents.parse('カテゴリをJust Chattingに');
    assert.deepStrictEqual(r.proposal.params, { category: 'Just Chatting' });
    r = intents.parse('タイトルを風呂に、カテゴリをジャストチャッティングにして');
    assert.deepStrictEqual(r.proposal.params, { title: '風呂', category: 'ジャストチャッティング' });
    r = intents.parse('題名はリングフィットアドベンチャーでお願いします');
    assert.deepStrictEqual(r.proposal.params, { title: 'リングフィットアドベンチャー' });
    r = intents.parse('タイトルをタイマーテストに');
    assert.deepStrictEqual(r.proposal.params, { title: 'タイマーテスト' }, '題名の中の「タイマー」でタイマーにしない');
    assert.strictEqual(intents.parse('タイトル').error, 'no-value');
  });

  await test('intents: タイマー（数字・漢数字・時間）と止める', () => {
    assert.deepStrictEqual(intents.parse('タイマー20分').proposal.params, { seconds: 1200 });
    assert.deepStrictEqual(intents.parse('二十分のタイマー').proposal.params, { seconds: 1200 });
    assert.deepStrictEqual(intents.parse('タイマーを1時間半にセット').proposal.params, { seconds: 5400 });
    assert.deepStrictEqual(intents.parse('タイマー５分').proposal.params, { seconds: 300 }, '全角数字');
    assert.strictEqual(intents.parse('タイマー20分').proposal.method, 'plugin.timer.startPreset');
    assert.strictEqual(intents.parse('タイマー止めて').proposal.method, 'plugin.timer.stop');
    assert.strictEqual(intents.parse('タイマーかけて').error, 'no-minutes');
  });

  await test('intents: 配信の開始・停止・緊急停止は声では扱わない／声では確定しない／関係ない話は何もしない', () => {
    ['配信止めて', '配信を開始して', '全部止めて', '緊急停止', 'go live'].forEach((t) => assert.strictEqual(intents.parse(t).kind, 'refused', t));
    ['はい', '確定', 'OK', '送って'].forEach((t) => assert.strictEqual(intents.parse(t).kind, 'panel', t));
    ['と、鶏肉。', '900ミリリットル。', 'おととい。', 'いや。'].forEach((t) => assert.strictEqual(intents.parse(t).error, 'no-intent', t));
    assert.strictEqual(intents.parse('止めて').intent, 'listenStop');
    assert.strictEqual(intents.parse('聞き取りを止めて').intent, 'listenStop');
    assert.strictEqual(intents.parse('キャンセル').intent, 'cancelLast');
    assert.strictEqual(intents.parse('状態は？').kind, 'read');
  });

  await test('push → 保留の提案になり、実行はしない（api.call も呼ばない）', () => {
    const f = fakeCtx();
    const p = plugin.create();
    p.load(f.ctx);
    const r = p.actions.push({ text: 'タイトルを雑談にして' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.executed, false);
    assert.ok(r.pending && r.pending.id);
    assert.strictEqual(r.next, undefined, '確定前に next を出さない');
    const list = p.actions.listPending();
    assert.strictEqual(list.pending.length, 1);
    assert.deepStrictEqual(list.pending[0].params, { title: '雑談' });
    assert.ok(f.published.some((e) => e.name === 'plugin.dataChanged' && e.payload.topic === 'speech.proposal'));
    assert.ok(f.published.some((e) => e.name === 'plugin.dataChanged' && e.payload.topic === 'speech.text'));
    assert.strictEqual(f.apiCalls.length, 0);
    p.destroy(); cleanup(f);
  });

  await test('confirm は next（CLI の手順）を返すだけ。cancel は消すだけ。どちらも api.call を呼ばない', () => {
    const f = fakeCtx();
    const p = plugin.create();
    p.load(f.ctx);
    const a = p.actions.push({ text: 'タイトルを風呂に、カテゴリをJust Chattingに' }).pending.id;
    const b = p.actions.push({ text: 'タイマー20分' }).pending.id;
    const c = p.actions.confirm({ id: a });
    assert.strictEqual(c.ok, true);
    assert.strictEqual(c.executed, false);
    assert.strictEqual(c.next.method, 'hub.fanout');
    assert.deepStrictEqual(c.next.params, { title: '風呂', category: 'Just Chatting' });
    assert.deepStrictEqual(c.next.cliArgs, ['call', 'hub.fanout', JSON.stringify({ title: '風呂', category: 'Just Chatting' })]);
    assert.strictEqual(c.next.params.confirmed, undefined, '確認の印は付けない');
    assert.strictEqual(c.next.params.allowedLiveIds, undefined);
    assert.strictEqual(p.actions.confirm({ id: a }).error, 'not-found', '同じ提案は 2 回確定できない');
    assert.strictEqual(p.actions.cancel({ id: b }).ok, true);
    assert.strictEqual(p.actions.listPending().pending.length, 0);
    assert.strictEqual(p.actions.confirm({ id: 'nope' }).error, 'not-found');
    assert.strictEqual(f.apiCalls.length, 0);
    p.destroy(); cleanup(f);
  });

  await test('提案は 5 分で消える・「キャンセル」で最新を取り消す・声の「はい」では確定しない', () => {
    let t = 1000000;
    const f = fakeCtx();
    const p = plugin.create({ now: () => t });
    p.load(f.ctx);
    p.actions.push({ text: 'タイトルを雑談に' });
    p.actions.push({ text: 'カテゴリをゲームに' });
    const yes = p.actions.push({ text: 'はい' });
    assert.strictEqual(yes.kind, 'panel');
    assert.strictEqual(p.actions.listPending().pending.length, 2, '「はい」で確定も削除もしない');
    const cn = p.actions.push({ text: 'キャンセル' });
    assert.strictEqual(cn.executed, true);
    const left = p.actions.listPending().pending;
    assert.strictEqual(left.length, 1);
    assert.deepStrictEqual(left[0].params, { title: '雑談' });
    t += 5 * 60 * 1000 + 1;
    assert.strictEqual(p.actions.listPending().pending.length, 0);
    p.destroy(); cleanup(f);
  });

  await test('配信を止める声は断る（refused）。読むだけの声は自分の状態で答え、next を出すだけ', () => {
    const f = fakeCtx();
    const p = plugin.create();
    p.load(f.ctx);
    const r = p.actions.push({ text: '配信を止めて' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'not-by-voice');
    assert.strictEqual(p.actions.listPending().pending.length, 0);
    const s = p.actions.push({ text: '状態は？' });
    assert.strictEqual(s.kind, 'read');
    assert.strictEqual(s.executed, false);
    assert.strictEqual(s.next.method, 'broadcast.status');
    assert.ok(s.answer && typeof s.answer.pendingCount === 'number');
    assert.strictEqual(f.apiCalls.length, 0);
    p.destroy(); cleanup(f);
  });

  await test('engine-not-configured: 未設定なら始めない。legacy では始めない', () => {
    const f = fakeCtx();
    let made = 0;
    const p = plugin.create({ engineFactory: () => { made += 1; return engines.createFakeEngine(); } });
    p.load(f.ctx);
    assert.strictEqual(p.getStatus().engine.state, 'engine-not-configured');
    assert.strictEqual(p.getStatus().engine.configured, false);
    assert.strictEqual(p.actions.start().error, 'engine-not-configured');
    assert.strictEqual(made, 0);
    p.destroy(); cleanup(f);
    const g = fakeCtx({ mode: 'legacy' });
    const q = plugin.create({ engineFactory: () => { made += 1; return engines.createFakeEngine(); } });
    q.load(g.ctx);
    assert.strictEqual(q.actions.start().error, 'mode-legacy');
    assert.strictEqual(made, 0);
    q.destroy(); cleanup(g);
  });

  await test('設定: 絶対パス・存在・Windows は .exe だけ。保存して読み直す。文はファイルに残さない', () => {
    const f = fakeCtx();
    const exe = path.join(f.dir, 'fake-recognizer.exe');
    fs.writeFileSync(exe, '');
    const p = plugin.create({ platform: 'win32' });
    p.load(f.ctx);
    assert.strictEqual(p.actions.setSettings({ engine: { command: 'whisper-stream.exe' } }).error, 'command-not-absolute');
    assert.strictEqual(p.actions.setSettings({ engine: { command: path.join(f.dir, 'missing.exe') } }).error, 'command-not-found');
    assert.strictEqual(p.actions.setSettings({ engine: { command: path.join(f.dir, 'run.bat') } }).error, 'command-bad-extension');
    assert.strictEqual(p.actions.setSettings({ engine: { command: exe, args: [1] } }).error, 'args-invalid');
    const ok = p.actions.setSettings({ engine: { command: exe, args: ['-l', 'ja'] } });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.engine.configured, true);
    p.actions.push({ text: 'これは保存しない文です' });
    const files = fs.readdirSync(f.dir).filter((n) => n !== 'fake-recognizer.exe');
    assert.deepStrictEqual(files, ['settings.json']);
    assert.ok(!fs.readFileSync(path.join(f.dir, 'settings.json'), 'utf8').includes('保存しない'));
    const p2 = plugin.create({ platform: 'win32' });
    p2.load(f.ctx);
    assert.deepStrictEqual(p2.actions.getSettings().engine, { configured: true, command: exe, args: ['-l', 'ja'] });
    p.destroy(); p2.destroy(); cleanup(f);
  });

  await test('偽のエンジン: 聞こえた文 → 提案。「止めて」で聞き取りが止まる。落ちたら engine-exited', () => {
    const f = fakeCtx();
    const exe = path.join(f.dir, 'fake.exe');
    fs.writeFileSync(exe, '');
    let fake = null;
    const p = plugin.create({ platform: 'win32', engineFactory: () => { fake = engines.createFakeEngine(); return fake; } });
    p.load(f.ctx);
    p.actions.setSettings({ engine: { command: exe, args: [] } });
    assert.strictEqual(p.actions.start().ok, true);
    assert.strictEqual(p.getStatus().engine.state, 'running');
    fake.emit('[00:00:00.000 --> 00:00:02.000]  タイマー10分');
    assert.deepStrictEqual(p.actions.listPending().pending[0].params, { seconds: 600 });
    assert.strictEqual(p.actions.getLast({ n: 1 }).texts[0].source, 'engine');
    fake.emit('止めて');
    assert.strictEqual(fake.isRunning(), false);
    assert.strictEqual(p.getStatus().engine.state, 'idle');
    assert.strictEqual(p.actions.start().ok, true);
    fake.crash(3);
    assert.strictEqual(p.getStatus().engine.state, 'engine-exited');
    assert.strictEqual(f.apiCalls.length, 0);
    p.destroy(); cleanup(f);
  });

  await test('ローカルエンジン: 偽の spawn。shell を通さず、whisper.cpp の行を受け取り、止められる', async () => {
    const seen = [];
    let spawned = null;
    const child = fakeChild();
    const e = engines.createLocalEngine({ command: path.join(os.tmpdir(), 'x.exe'), args: ['-l', 'ja'] }, {
      spawn: (cmd, args, opts) => { spawned = { cmd: cmd, args: args, opts: opts }; return child; }
    });
    e.onText((t) => seen.push(t));
    let exited = null;
    e.onExit((info) => { exited = info; });
    assert.strictEqual(e.start().ok, true);
    assert.strictEqual(spawned.opts.shell, false);
    assert.strictEqual(spawned.opts.windowsHide, true);
    assert.deepStrictEqual(spawned.args, ['-l', 'ja']);
    child.stdout.emit('data', '### Transcription 1 START\n[00:00:00.000 --> 00:00:01.500]  タイトルを');
    child.stdout.emit('data', '雑談に\n[BLANK_AUDIO]\n{"text":"タイマー5分"}\n{"text":"タイマー5分"}\n');
    child.stderr.emit('data', 'whisper_init: loading model test-key-abc\n');
    assert.deepStrictEqual(seen, ['タイトルを雑談に', 'タイマー5分']);
    e.stop();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(child.killed, true);
    assert.strictEqual(exited.stopped, true);
    assert.strictEqual(e.isRunning(), false);
    const none = engines.createLocalEngine({ command: '', args: [] }, { spawn: () => { throw new Error('should not spawn'); } });
    assert.strictEqual(none.start().error, 'engine-not-configured');
  });

  await test('fanout / broadcast / 緊急停止を呼ぶコードが無い・外へ通信しない・既定のパスを書かない', () => {
    const files = [];
    (function walk(dir) {
      fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) { if (d.name !== 'test') walk(full); } else if (/\.(js|html)$/.test(d.name)) files.push(full);
      });
    })(PLUGIN_DIR);
    assert.ok(files.length >= 5);
    files.forEach((file) => {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(ROOT, file);
      assert.ok(!/api\.call\s*\(/.test(src), rel + ': api.call を呼ばない');
      assert.ok(!/\.call\(\s*['"](?:hub\.fanout|broadcast\.|engine\.emergencyStop)/.test(src), rel + ': fanout / broadcast を呼ばない');
      assert.ok(!/marust:relay/.test(src), rel + ': 中継（relay）で書き込まない');
      assert.ok(!/\bfetch\s*\(|require\(['"](?:https?|net|dgram)['"]\)|WebSocket/.test(src), rel + ': 外へ通信しない');
      assert.ok(!/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(src), rel + ': 絶対パスを書かない');
      assert.ok(!/shell\s*:\s*true/.test(src), rel + ': シェルを通さない');
      assert.ok(!/innerHTML/.test(src), rel + ': innerHTML を使わない');
    });
  });

  await test('getStatus は読むだけで、モードと聞き取りの状態を返す', () => {
    const p = plugin.create();
    p.load({ mode: () => 'legacy' });
    const s = p.getStatus();
    assert.strictEqual(s.ok, true);
    assert.strictEqual(s.mode, 'legacy');
    assert.strictEqual(s.engine.state, 'engine-not-configured');
    p.destroy();
  });

  if (failed) { console.error('\n[speech-recognize] ' + failed + ' failed'); process.exit(1); }
  console.log('\n[marust] speech-recognize tests passed');
})();
