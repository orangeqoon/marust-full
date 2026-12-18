'use strict';

/**
 * 音声認識（speech-recognize）。声で丸ストを操作するための入口。
 *
 * 流れ: このPCで動く認識ソフト（lib/engine.js）か、外の助っ人・CLI（push）から「聞こえた文」を受け取る
 *       → lib/intents.js で操作の候補に直す → 書き込み（題名・カテゴリ・タイマー）は「保留の提案」にする
 *       → 使う人がパネルで「確定」したときだけ、次に呼ぶ API の名前と引数（next）を返す。
 *
 * 守ること:
 * - このプラグインは丸ストの API を呼ばない（manifest に api.call を書かない）。題名を送る・配信を動かすことは、ここからは一切しない。
 *   確定しても next を返すだけ。next を CLI / MCP で呼ぶと、丸ストの窓の承認と確認の門（hub.fanout の確認）を通る。
 * - 配信の開始・停止・全部止める・緊急停止は、声では扱わない（refused）。声の「はい」「確定」でも確定しない。
 * - 聞こえた文はメモリにだけ置き、ファイルには残さない（周りの会話も入るため）。保存するのは設定（ctx.dataDir/settings.json）だけ。
 * - 認識ソフトは既定のパスを持たない。設定するまで start は engine-not-configured を返す。シェルは通さない。
 * - 秘密は扱わない。外へは通信しない。
 */

const fs = require('fs');
const path = require('path');
const intents = require('./lib/intents');
const engines = require('./lib/engine');

const TEXTS_MAX = 20;
const PENDING_MAX = 10;
const PENDING_TTL_MS = 5 * 60 * 1000;
const SETTINGS_VERSION = 1;
const EVENT_FALLBACK = 'plugin.dataChanged';

function modeOf(ctx) {
  try { return ctx && typeof ctx.mode === 'function' ? ctx.mode() : 'legacy'; } catch (_) { return 'legacy'; }
}

function redactText(ctx, text) {
  const s = String(text == null ? '' : text);
  try { return ctx && typeof ctx.redact === 'function' ? String(ctx.redact(s)) : s; } catch (_) { return s; }
}

function code(value) {
  const s = String(value || '');
  return /^[a-z0-9-]{1,40}$/.test(s) ? s : '';
}

/**
 * opts（試験用）: { engineFactory(settings) → engine, now() → ms, fs, platform }
 */
function create(opts) {
  const o = opts || {};
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const fsx = o.fs || fs;
  /** @type {any} */
  let ctx = null;
  let settings = { version: SETTINGS_VERSION, engine: { command: '', args: [] } };
  let engine = null;
  let engineState = 'idle';
  let engineError = '';
  let texts = [];
  let pending = [];
  let seq = 0;
  let lastOk = null;
  let lastError = '';

  function settingsFile() {
    let dir = '';
    try { dir = ctx && ctx.dataDir ? String(ctx.dataDir) : ''; } catch (_) { dir = ''; }
    return dir ? path.join(dir, 'settings.json') : '';
  }

  function loadSettings() {
    const file = settingsFile();
    if (!file) return;
    try {
      const raw = JSON.parse(fsx.readFileSync(file, 'utf8'));
      const v = engines.validateSettings(raw && raw.engine, { fs: fsx, platform: o.platform });
      if (v.ok) settings = { version: SETTINGS_VERSION, engine: v.engine };
      else engineError = 'settings-invalid';
    } catch (err) {
      if (err && err.code !== 'ENOENT') engineError = 'settings-unreadable';
    }
  }

  function saveSettings() {
    const file = settingsFile();
    if (!file) return { ok: false, error: 'no-storage' };
    try {
      const tmp = file + '.tmp';
      fsx.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
      fsx.renameSync(tmp, file);
      return { ok: true };
    } catch (_) {
      return { ok: false, error: 'settings-write-failed' };
    }
  }

  function configured() { return !!(settings.engine && settings.engine.command); }

  function publish(topic, extra) {
    if (!ctx || !ctx.bus || typeof ctx.bus.publish !== 'function') return;
    const name = (ctx.events && ctx.events.NAMES && ctx.events.NAMES.PLUGIN_DATA_CHANGED) || EVENT_FALLBACK;
    try { ctx.bus.publish(name, Object.assign({ topic: topic }, extra || {})); } catch (_) { /* 合図の失敗で止めない */ }
  }

  function prune() {
    const t = now();
    const before = pending.length;
    pending = pending.filter((p) => p.expiresAt > t);
    return before !== pending.length;
  }

  function publicPending(p) {
    return { id: p.id, label: p.label, type: p.type, method: p.method, params: p.params, sourceText: p.sourceText, createdAt: new Date(p.createdAt).toISOString(), expiresAt: new Date(p.expiresAt).toISOString() };
  }

  function nextStep(method, params) {
    return {
      method: method,
      params: params,
      cliArgs: intents.cliArgsFor(method, params),
      mcpTool: 'marust_' + method.replace(/[.-]/g, '_')
    };
  }

  function engineStatus() {
    let state = engineState;
    if (!configured() && state !== 'running') state = 'engine-not-configured';
    return { configured: configured(), state: state, running: !!(engine && engine.isRunning()), lastError: code(engineError) };
  }

  // ---- 文を受け取って処理する（エンジンからも push からも同じ道） ----
  function handleText(rawText, source) {
    const clean = intents.normalize(rawText);
    if (!clean) return { ok: false, error: 'empty-text' };
    const text = redactText(ctx, clean).slice(0, 200);
    const parsed = intents.parse(text);
    const row = { at: new Date(now()).toISOString(), text: text, source: source === 'engine' ? 'engine' : 'push', intent: parsed.intent, kind: parsed.kind };
    let res;
    if (!parsed.ok) {
      res = { ok: true, recognized: true, intent: parsed.intent, kind: parsed.kind, executed: false, note: parsed.error };
    } else if (parsed.kind === 'write') {
      prune();
      seq += 1;
      const p = parsed.proposal;
      const item = {
        id: 'p' + now().toString(36) + '-' + seq,
        type: p.type, label: p.label, method: p.method, params: p.params,
        sourceText: text, createdAt: now(), expiresAt: now() + PENDING_TTL_MS
      };
      pending.push(item);
      if (pending.length > PENDING_MAX) pending = pending.slice(-PENDING_MAX);
      row.pendingId = item.id;
      res = { ok: true, intent: parsed.intent, kind: 'write', executed: false, pending: publicPending(item), note: '提案として保留しました。丸ストのパネルで「確定」を押すと、次に呼ぶ手順を出します（このプラグインは送りません）' };
      publish('speech.proposal', { id: item.id, state: 'pending', label: item.label });
    } else if (parsed.kind === 'local' && parsed.intent === 'listenStop') {
      const r = stopEngine();
      res = { ok: true, intent: parsed.intent, kind: 'local', executed: true, result: { stopped: r.ok === true } };
    } else if (parsed.kind === 'local' && parsed.intent === 'cancelLast') {
      prune();
      const last = pending.pop();
      if (last) publish('speech.proposal', { id: last.id, state: 'cancelled' });
      res = { ok: true, intent: parsed.intent, kind: 'local', executed: true, result: { cancelled: last ? last.id : '' } };
    } else if (parsed.kind === 'read') {
      res = { ok: true, intent: parsed.intent, kind: 'read', executed: false, answer: summary(), next: nextStep(parsed.next.method, parsed.next.params) };
    } else if (parsed.kind === 'help') {
      res = { ok: true, intent: 'help', kind: 'help', executed: false, examples: intents.examples() };
    } else {
      // refused / panel
      res = { ok: parsed.kind !== 'refused', intent: parsed.intent, kind: parsed.kind, executed: false, note: parsed.note };
      if (parsed.kind === 'refused') res.error = 'not-by-voice';
    }
    texts.push(row);
    if (texts.length > TEXTS_MAX) texts = texts.slice(-TEXTS_MAX);
    lastOk = res.ok === true;
    lastError = res.ok ? '' : code(res.error);
    publish('speech.text', { at: row.at, intent: row.intent, kind: row.kind });
    return res;
  }

  function summary() {
    prune();
    const e = engineStatus();
    return { engine: e.state, pendingCount: pending.length, lastText: texts.length ? texts[texts.length - 1].text : '' };
  }

  // ---- エンジン ----
  function makeEngine() {
    if (typeof o.engineFactory === 'function') return o.engineFactory(settings.engine);
    return engines.createLocalEngine(settings.engine);
  }

  function startEngine() {
    if (engine && engine.isRunning()) return { ok: true, already: true, engine: engineStatus() };
    if (modeOf(ctx) === 'legacy') return { ok: false, error: 'mode-legacy', note: '丸ストでこのプラグインを「使う」にしてから始めてください' };
    if (!configured()) { engineState = 'engine-not-configured'; return { ok: false, error: 'engine-not-configured', note: '認識ソフトの場所をパネルの設定に入れてください' }; }
    const e = makeEngine();
    e.onText((t) => { if (engine === e) handleText(t, 'engine'); });
    e.onExit((info) => {
      if (engine !== e) return;
      engine = null;
      engineState = info && info.stopped ? 'idle' : 'engine-exited';
      engineError = info && info.error ? info.error : (info && !info.stopped ? 'engine-exited' : '');
      publish('speech.engine', { state: engineState });
    });
    const r = e.start();
    if (!r || r.ok !== true) {
      engineState = 'engine-error';
      engineError = code(r && r.error) || 'spawn-failed';
      return { ok: false, error: engineError };
    }
    engine = e;
    engineState = 'running';
    engineError = '';
    publish('speech.engine', { state: engineState });
    return { ok: true, engine: engineStatus() };
  }

  function stopEngine() {
    const e = engine;
    engine = null;
    if (e) { try { e.stop(); } catch (_) { /* もう止まっている */ } }
    engineState = 'idle';
    publish('speech.engine', { state: engineState });
    return { ok: true, engine: engineStatus() };
  }

  // ---- 操作（actions） ----
  function getStatus() {
    prune();
    return {
      ok: true,
      mode: modeOf(ctx),
      engine: engineStatus(),
      pendingCount: pending.length,
      textsCount: texts.length,
      lastText: texts.length ? texts[texts.length - 1].text : '',
      lastOk: lastOk,
      lastError: code(lastError)
    };
  }

  function getLast(params) {
    const n = params && Number.isInteger(params.n) && params.n > 0 ? Math.min(params.n, TEXTS_MAX) : TEXTS_MAX;
    return { ok: true, texts: texts.slice(-n).reverse() };
  }

  function push(params) {
    const p = params && typeof params === 'object' ? params : {};
    if (typeof p.text !== 'string' || !p.text.trim()) return { ok: false, error: 'empty-text' };
    if (p.text.length > 500) return { ok: false, error: 'text-too-long' };
    return handleText(p.text, 'push');
  }

  function listPending() {
    prune();
    return { ok: true, pending: pending.map(publicPending) };
  }

  function take(params) {
    prune();
    const id = params && typeof params.id === 'string' ? params.id : '';
    const i = pending.findIndex((p) => p.id === id);
    if (i === -1) return null;
    return pending.splice(i, 1)[0];
  }

  function confirm(params) {
    const item = take(params);
    if (!item) return { ok: false, error: 'not-found', note: '提案が見つかりません（取り消し済みか、5 分を過ぎて消えました）' };
    publish('speech.proposal', { id: item.id, state: 'confirmed' });
    return {
      ok: true,
      id: item.id,
      executed: false,
      label: item.label,
      next: nextStep(item.method, item.params),
      note: item.method === 'hub.fanout'
        ? 'このプラグインは送りません。next の通りに CLI か MCP で呼ぶと、丸ストの窓の承認と送信前の確認を通ります'
        : 'このプラグインは実行しません。next の通りに CLI か MCP で呼んでください（丸ストの窓の承認を通ります）'
    };
  }

  function cancel(params) {
    const item = take(params);
    if (!item) return { ok: false, error: 'not-found' };
    publish('speech.proposal', { id: item.id, state: 'cancelled' });
    return { ok: true, id: item.id };
  }

  function getSettings() {
    return { ok: true, engine: { configured: configured(), command: settings.engine.command, args: settings.engine.args.slice() } };
  }

  function setSettings(params) {
    const p = params && typeof params === 'object' ? params : {};
    const v = engines.validateSettings(p.engine, { fs: fsx, platform: o.platform });
    if (!v.ok) return { ok: false, error: v.error };
    if (engine && engine.isRunning()) return { ok: false, error: 'engine-running', note: '先に聞き取りを止めてください' };
    const prev = settings;
    settings = { version: SETTINGS_VERSION, engine: v.engine };
    const saved = saveSettings();
    if (!saved.ok) { settings = prev; return saved; }
    engineError = '';
    engineState = 'idle';
    publish('speech.engine', { state: configured() ? 'idle' : 'engine-not-configured' });
    return getSettings();
  }

  // ---- いのち ----
  function load(passed) {
    ctx = passed || null;
    loadSettings();
  }
  function start() {}
  function stop() { stopEngine(); }
  function destroy() {
    if (engine) { try { engine.stop(); } catch (_) { /* 同上 */ } }
    engine = null; ctx = null; texts = []; pending = []; engineState = 'idle'; engineError = ''; lastOk = null; lastError = '';
  }
  function health() { return { ok: true, detail: 'speech-recognize' }; }

  return {
    load: load,
    start: start,
    stop: stop,
    destroy: destroy,
    health: health,
    getStatus: getStatus,
    actions: {
      getStatus: getStatus,
      getLast: getLast,
      start: startEngine,
      stop: stopEngine,
      push: push,
      listPending: listPending,
      confirm: confirm,
      cancel: cancel,
      getSettings: getSettings,
      setSettings: setSettings
    }
  };
}

const singleton = create();
singleton.create = create;
module.exports = singleton;
