'use strict';

const childProcess = require('child_process');
const path = require('path');

const ACTIONS = Object.freeze(['install', 'check', 'repair', 'uninstall']);
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_ERROR_LENGTH = 40;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function timestamp(now) {
  try {
    const value = new Date(now()).toISOString();
    return value;
  } catch (_) {
    return '';
  }
}

function safeError(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const code = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(code)) return fallback;
  return code.slice(0, MAX_ERROR_LENGTH);
}

function appendOutput(current, chunk) {
  const value = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk == null ? '' : chunk);
  return (current + value).slice(0, MAX_OUTPUT_BYTES);
}

function parseOutput(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const candidates = [text].concat(text.split(/\r?\n/).reverse());
  for (const candidate of candidates) {
    const line = candidate.trim();
    if (!line || line[0] !== '{' || line[line.length - 1] !== '}') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }
  return null;
}

function targetState(payload) {
  const targets = Array.isArray(payload && payload.targets) ? payload.targets : [];
  if (targets.length && targets.every((target) => target && target.exists === false)) return 'missing';
  return 'invalid';
}

function createContextMenuBridge(options) {
  const opts = options || {};
  const spawn = typeof opts.spawn === 'function' ? opts.spawn : childProcess.spawn;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setTimer = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
  const clearTimer = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(1, Math.floor(opts.timeoutMs)) : DEFAULT_TIMEOUT_MS;
  const scriptPath = typeof opts.scriptPath === 'string' && opts.scriptPath
    ? opts.scriptPath
    : path.resolve(__dirname, '..', 'windows', 'context-menu.ps1');
  const powershell = typeof opts.powershell === 'string' && opts.powershell
    ? opts.powershell
    : (process.platform === 'win32' ? 'powershell.exe' : 'powershell');
  let cache = {
    ok: null,
    action: '',
    state: 'unknown',
    changed: false,
    error: '',
    at: ''
  };
  let active = null;
  let activeChild = null;
  let generation = 0;

  function status() {
    return clone(cache);
  }

  function update(value) {
    cache = {
      ok: value.ok === true ? true : (value.ok === false ? false : null),
      action: ACTIONS.includes(value.action) ? value.action : '',
      state: typeof value.state === 'string' ? value.state : 'error',
      changed: value.changed === true,
      error: typeof value.error === 'string' ? value.error.slice(0, MAX_ERROR_LENGTH) : '',
      at: timestamp(now)
    };
    return status();
  }

  function resultFor(action, payload, exitCode, processError) {
    if (processError) return update({ ok: false, action, state: 'error', error: processError });
    if (!payload || typeof payload.ok !== 'boolean') {
      return update({ ok: false, action, state: 'error', error: exitCode === 0 ? 'invalid-json' : 'process-failed' });
    }
    if (payload.ok === true && exitCode === 0) {
      return update({
        ok: true,
        action,
        state: action === 'uninstall' ? 'uninstalled' : 'installed',
        changed: payload.changed === true,
        error: ''
      });
    }
    if (action === 'check') {
      return update({
        ok: false,
        action,
        state: targetState(payload),
        changed: false,
        error: safeError(payload.error, 'context-menu-invalid')
      });
    }
    return update({
      ok: false,
      action,
      state: 'error',
      changed: false,
      error: safeError(payload.error, 'context-menu-failed')
    });
  }

  function run(action) {
    if (!ACTIONS.includes(action)) {
      return Promise.resolve(update({ ok: false, action: '', state: 'error', error: 'unsupported-action' }));
    }
    if (active) return Promise.resolve({ ok: false, action, state: cache.state, changed: false, error: 'busy', at: cache.at });
    const currentGeneration = generation;

    const args = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Action',
      action,
      '-Json'
    ];
    const promise = new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;
      const finish = (code, errorCode) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimer(timer);
        activeChild = null;
        if (currentGeneration !== generation) { resolve({ok:false,state:'unknown',error:'cancelled'}); return; }
        const result = errorCode
          ? resultFor(action, null, code, errorCode)
          : resultFor(action, parseOutput(stdout), code, '');
        resolve(result);
      };
      const attach = (stream, event, handler) => {
        if (!stream) return;
        if (typeof stream.on === 'function') stream.on(event, handler);
      };
      try {
        activeChild = spawn(powershell, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        attach(activeChild && activeChild.stdout, 'data', (chunk) => { stdout = appendOutput(stdout, chunk); });
        attach(activeChild && activeChild.stderr, 'data', (chunk) => { stderr = appendOutput(stderr, chunk); });
        const onExit = (code) => finish(Number.isInteger(code) ? code : 1, '');
        attach(activeChild, 'error', () => finish(1, 'spawn-failed'));
        attach(activeChild, 'close', onExit);
        timer = setTimer(() => {
          try { if (activeChild && typeof activeChild.kill === 'function') activeChild.kill('SIGTERM'); } catch (_) {}
          finish(1, 'timeout');
        }, timeoutMs);
      } catch (_) {
        finish(1, 'spawn-failed');
      }
    });
    active = promise.then((result) => {
      active = null;
      return result;
    });
    return active;
  }

  return {
    run,
    check() { return run('check'); },
    repair() { return run('repair'); },
    status,
    reset() {
      generation += 1;
      if (activeChild && typeof activeChild.kill === 'function') {
        try { activeChild.kill('SIGTERM'); } catch (_) {}
      }
      cache = { ok: null, action: '', state: 'unknown', changed: false, error: '', at: '' };
      return status();
    }
  };
}

module.exports = {
  ACTIONS,
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  safeError,
  createContextMenuBridge
};
