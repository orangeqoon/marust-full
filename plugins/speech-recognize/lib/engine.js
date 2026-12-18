'use strict';

/**
 * 音声認識のエンジン。形はどれも同じ: { start(), stop(), onText(fn), onExit(fn), isRunning() }。
 * - createFakeEngine … 試験用。emit(text) で「聞こえた」ことにする。外へは何もしない。
 * - createLocalEngine … このPCで動く認識ソフト（whisper.cpp の whisper-stream など）を子プロセスで起こし、
 *   標準出力の 1 行を 1 回の発話として受け取る。既定のパスは持たない（設定するまで動かない）。
 *   シェルは通さない（shell: false）。ネットには出ない（出るかどうかは選んだソフト次第。ローカル動作のものを選ぶ）。
 *
 * 受け取れる行の形:
 *   - ただの文字の行
 *   - JSON の行 { "text": "..." }
 *   - whisper.cpp の形 "[00:00:00.000 --> 00:00:02.000]  こんにちは"（時刻は落とす）
 *   落とすもの: 色の制御文字、"### Transcription ..." の見出し、"[BLANK_AUDIO]" や "(音楽)" だけの行。
 */

const path = require('path');

const LINE_MAX = 500;
const ARGS_MAX = 32;
const ARG_LEN_MAX = 500;
const BUFFER_MAX = 64 * 1024;

function cleanLine(raw) {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').trim();
  if (!s) return '';
  if (s[0] === '{') {
    try {
      const o = JSON.parse(s);
      if (!o || typeof o.text !== 'string') return '';
      s = o.text.trim();
    } catch (_) { /* JSON でなければそのまま */ }
  }
  if (/^###/.test(s)) return '';
  s = s.replace(/^\[\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}\s*\]\s*/, '');
  if (/^[[(（【][^\])）】]*[\])）】]$/u.test(s)) return '';
  return s.trim().slice(0, LINE_MAX);
}

/**
 * 設定を確かめる。input: { command, args }。
 * 戻り: { ok: true, engine: { command, args } } か { ok: false, error }。
 * command は空（未設定）か、存在するファイルの絶対パス。Windows では .exe / .com だけ（.bat / .cmd はシェルを通るので断る）。
 */
function validateSettings(input, deps) {
  const d = deps || {};
  const fs = d.fs || require('fs');
  const platform = d.platform || process.platform;
  const src = input && typeof input === 'object' ? input : {};
  const command = typeof src.command === 'string' ? src.command.trim() : '';
  const args = src.args == null ? [] : src.args;
  if (!Array.isArray(args) || args.length > ARGS_MAX || !args.every((a) => typeof a === 'string' && a.length <= ARG_LEN_MAX && !/[\u0000-\u001f]/.test(a))) {
    return { ok: false, error: 'args-invalid' };
  }
  if (!command) return { ok: true, engine: { command: '', args: args.slice() } };
  if (command.length > 1000 || /[\u0000-\u001f]/.test(command)) return { ok: false, error: 'command-invalid' };
  if (!path.isAbsolute(command)) return { ok: false, error: 'command-not-absolute' };
  if (platform === 'win32' && !/\.(exe|com)$/i.test(command)) return { ok: false, error: 'command-bad-extension' };
  let st = null;
  try { st = fs.statSync(command); } catch (_) { st = null; }
  if (!st || !st.isFile()) return { ok: false, error: 'command-not-found' };
  return { ok: true, engine: { command: command, args: args.slice() } };
}

function createFakeEngine(opts) {
  const o = opts || {};
  let running = false;
  const textFns = [];
  const exitFns = [];
  const calls = { start: 0, stop: 0 };
  return {
    calls: calls,
    start() {
      calls.start += 1;
      if (o.failStart) return { ok: false, error: 'spawn-failed' };
      running = true;
      return { ok: true };
    },
    stop() { calls.stop += 1; running = false; return { ok: true }; },
    onText(fn) { if (typeof fn === 'function') textFns.push(fn); },
    onExit(fn) { if (typeof fn === 'function') exitFns.push(fn); },
    isRunning() { return running; },
    emit(text) { if (!running) return; const t = cleanLine(text); if (t) textFns.forEach((fn) => fn(t)); },
    crash(code) { running = false; exitFns.forEach((fn) => fn({ code: code == null ? 1 : code })); }
  };
}

/** settings: { command, args }。deps.spawn は試験で差し替える。 */
function createLocalEngine(settings, deps) {
  const d = deps || {};
  const spawn = d.spawn || require('child_process').spawn;
  const command = settings && settings.command;
  const args = settings && Array.isArray(settings.args) ? settings.args.slice() : [];
  let child = null;
  let buf = '';
  let last = '';
  let stopping = false;
  const textFns = [];
  const exitFns = [];

  function emitLine(line) {
    const t = cleanLine(line);
    if (!t || t === last) return;
    last = t;
    textFns.forEach((fn) => { try { fn(t); } catch (_) { /* 受け手の失敗で止めない */ } });
  }

  function finish(info) {
    if (!child) return;
    child = null;
    if (buf) { emitLine(buf); buf = ''; }
    const out = Object.assign({ stopped: stopping }, info);
    stopping = false;
    exitFns.forEach((fn) => { try { fn(out); } catch (_) { /* 同上 */ } });
  }

  return {
    start() {
      if (child) return { ok: true, already: true };
      if (!command) return { ok: false, error: 'engine-not-configured' };
      try {
        child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (_) {
        child = null;
        return { ok: false, error: 'spawn-failed' };
      }
      buf = '';
      last = '';
      stopping = false;
      const c = child;
      if (c.stdout && typeof c.stdout.setEncoding === 'function') c.stdout.setEncoding('utf8');
      if (c.stdout) {
        c.stdout.on('data', (chunk) => {
          if (child !== c) return;
          buf += String(chunk);
          if (buf.length > BUFFER_MAX) buf = buf.slice(-BUFFER_MAX);
          const parts = buf.split('\n');
          buf = parts.pop();
          parts.forEach(emitLine);
        });
      }
      // 標準エラーは読み捨てる（認識ソフトのログ。中身は画面へ出さない）
      if (c.stderr) c.stderr.on('data', () => {});
      c.on('error', () => { if (child === c) finish({ code: null, error: 'spawn-failed' }); });
      c.on('exit', (code) => { if (child === c) finish({ code: code }); });
      return { ok: true };
    },
    stop() {
      if (!child) return { ok: true, already: true };
      stopping = true;
      try { child.kill(); } catch (_) { /* もう居ない */ }
      return { ok: true };
    },
    onText(fn) { if (typeof fn === 'function') textFns.push(fn); },
    onExit(fn) { if (typeof fn === 'function') exitFns.push(fn); },
    isRunning() { return !!child; }
  };
}

module.exports = { cleanLine, validateSettings, createFakeEngine, createLocalEngine, LINE_MAX };
