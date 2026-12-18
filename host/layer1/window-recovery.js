'use strict';

/**
 * BrowserWindow の描画プロセス応答停止（unresponsive）および異常終了（render-process-gone）を検知し、
 * 配信バックエンドを止めずに UI のみ安全に自動リロード復旧する。
 */

const DEFAULT_GRACE_MS = 5000;
const DEFAULT_COOLDOWN_MS = 30000;
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RELOADS_IN_WINDOW = 3;

function attachWindowRecovery(win, opts = {}) {
  if (!win || typeof win.on !== 'function' || !win.webContents || typeof win.webContents.on !== 'function') {
    return () => {};
  }

  const graceMs = Number.isFinite(opts.graceMs) ? Math.max(0, opts.graceMs) : DEFAULT_GRACE_MS;
  const cooldownMs = Number.isFinite(opts.cooldownMs) ? Math.max(0, opts.cooldownMs) : DEFAULT_COOLDOWN_MS;
  const windowMs = Number.isFinite(opts.windowMs) ? Math.max(1000, opts.windowMs) : DEFAULT_WINDOW_MS;
  const maxReloads = Number.isFinite(opts.maxReloadsInWindow) ? Math.max(1, opts.maxReloadsInWindow) : DEFAULT_MAX_RELOADS_IN_WINDOW;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const isQuitting = typeof opts.isQuitting === 'function' ? opts.isQuitting : () => false;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const setTimer = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
  const clearTimer = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;

  let graceTimer = null;
  let lastReloadAt = 0;
  let reloadTimestamps = [];
  let disposed = false;

  function clearGrace() {
    if (graceTimer !== null) {
      clearTimer(graceTimer);
      graceTimer = null;
    }
  }

  function tryReload(reason) {
    if (disposed || isQuitting()) return false;
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
    const contents = win.webContents;
    if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return false;

    const now = nowFn();
    if (lastReloadAt > 0 && now - lastReloadAt < cooldownMs) {
      log('warn', `ui auto-reload skipped (cooldown): ${reason}`);
      return false;
    }
    reloadTimestamps = reloadTimestamps.filter((ts) => now - ts < windowMs);
    if (reloadTimestamps.length >= maxReloads) {
      log('warn', `ui auto-reload skipped (rate limit ${maxReloads}): ${reason}`);
      return false;
    }

    lastReloadAt = now;
    reloadTimestamps.push(now);
    log('warn', `ui auto-reload triggered: ${reason}`);
    try {
      if (typeof contents.reloadIgnoringCache === 'function') {
        contents.reloadIgnoringCache();
      } else if (typeof contents.reload === 'function') {
        contents.reload();
      }
      return true;
    } catch (err) {
      log('warn', `ui auto-reload failed: ${err && err.message ? err.message : String(err)}`);
      return false;
    }
  }

  function onUnresponsive() {
    if (disposed || isQuitting()) return;
    if (graceTimer !== null) return;
    log('warn', 'renderer unresponsive detected; scheduling ui auto-reload');
    if (graceMs === 0) {
      tryReload('unresponsive');
      return;
    }
    graceTimer = setTimer(() => {
      graceTimer = null;
      tryReload('unresponsive');
    }, graceMs);
    if (graceTimer && typeof graceTimer.unref === 'function') graceTimer.unref();
  }

  function onResponsive() {
    if (graceTimer !== null) {
      clearGrace();
      log('info', 'renderer became responsive again; cancelled ui auto-reload');
    }
  }

  function onRenderProcessGone(_event, details) {
    clearGrace();
    const reason = details && details.reason ? String(details.reason) : 'unknown';
    if (reason === 'clean-exit') return;
    tryReload(`render-process-gone:${reason}`);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearGrace();
  }

  win.on('unresponsive', onUnresponsive);
  win.on('responsive', onResponsive);
  win.webContents.on('render-process-gone', onRenderProcessGone);
  win.once('closed', dispose);

  return dispose;
}

module.exports = {
  attachWindowRecovery,
  DEFAULT_GRACE_MS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_RELOADS_IN_WINDOW
};
