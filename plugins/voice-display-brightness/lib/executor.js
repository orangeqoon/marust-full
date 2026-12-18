'use strict';

const childProcess = require('node:child_process');
const path = require('node:path');

const DEFAULT_SCRIPT_PATH = path.resolve(__dirname, '..', 'scripts', 'brightness.ps1');
const DEFAULT_TIMEOUT_MS = 10000;

function tryParseJsonLine(text) {
  const trimmed = String(text || '').trim().replace(/^\uFEFF/, '');
  if (!trimmed) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (_) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 1) {
      try {
        return { ok: true, value: JSON.parse(lines[lines.length - 1]) };
      } catch (_ignored) {
        return { ok: false };
      }
    }
    return { ok: false };
  }
}

/**
 * Create a brightness executor backed by scripts/brightness.ps1 (shell: false).
 * @param {{ scriptPath?: string, spawn?: Function, timeoutMs?: number, env?: Record<string, string | undefined>, powershellPath?: string }} [opts]
 */
function createExecutor(opts = {}) {
  const scriptPath = opts.scriptPath || DEFAULT_SCRIPT_PATH;
  const spawnFn = opts.spawn || childProcess.spawn;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const baseEnv = opts.env || process.env;
  const powershellPath = opts.powershellPath || 'powershell.exe';

  function runHelper(action, envVars = {}) {
    if (action !== 'probe' && action !== 'set') {
      return Promise.reject(new Error(`Invalid helper action: ${action}`));
    }

    const childEnv = { ...baseEnv };
    for (const [k, v] of Object.entries(envVars)) {
      if (v !== undefined && v !== null) {
        childEnv[k] = String(v);
      }
    }

    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Action',
      action,
    ];

    return new Promise((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';

      let child;
      try {
        child = spawnFn(powershellPath, args, {
          shell: false,
          windowsHide: true,
          env: childEnv,
        });
      } catch (err) {
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          if (child && typeof child.kill === 'function') {
            child.kill();
          }
        } catch (_) {
          // Ignore kill failures
        }
        reject(new Error(`brightness helper timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
      }

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const parsed = tryParseJsonLine(stdout);
        if (parsed.ok) {
          resolve(parsed.value);
          return;
        }
        if (code !== 0) {
          reject(
            new Error(
              stderr.trim() || stdout.trim() || `brightness helper exited with code ${code}`,
            ),
          );
          return;
        }
        reject(new Error('brightness helper returned invalid JSON'));
      });
    });
  }

  async function probeMonitors() {
    const res = await runHelper('probe', {});
    return {
      ok: Boolean(res && res.ok !== false),
      monitors: res && Array.isArray(res.monitors) ? res.monitors : [],
      error: (res && res.error) || '',
    };
  }

  async function setBrightness(percent, options = {}) {
    const num = Number(percent);
    if (!Number.isInteger(num) || num < 0 || num > 100) {
      return {
        ok: false,
        status: 'invalid-percent',
        error: 'percent must be an integer between 0 and 100',
        message: '明るさは 0〜100 の整数で指定してください',
      };
    }

    const scope = options.targetScope === 'primary' ? 'primary' : 'all';
    const res = await runHelper('set', {
      VDB_PERCENT: String(num),
      VDB_TARGET_SCOPE: scope,
    });

    const monitors = res && Array.isArray(res.monitors) ? res.monitors : [];
    const updatedCount =
      res && typeof res.updatedCount === 'number'
        ? res.updatedCount
        : monitors.filter((m) => m && m.updated).length;
    const skippedCount =
      res && typeof res.skippedCount === 'number'
        ? res.skippedCount
        : monitors.filter((m) => m && !m.updated).length;

    const ok = Boolean(res && res.ok && updatedCount > 0);
    return {
      ok,
      status: ok ? 'executed' : (res && res.status) || 'no-supported-monitor',
      percent: num,
      targetScope: scope,
      updatedCount,
      skippedCount,
      monitors,
      error: ok ? '' : (res && res.error) || '明るさを変更できるモニターが見つかりませんでした',
      message: ok
        ? `ディスプレイ明るさを ${num}% に変更しました（更新 ${updatedCount}台${skippedCount > 0 ? ` / 非対応等スキップ ${skippedCount}台` : ''}）`
        : (res && (res.message || res.error)) ||
          '明るさを変更できるモニターが見つかりませんでした',
    };
  }

  return {
    probeMonitors,
    setBrightness,
  };
}

module.exports = {
  createExecutor,
};
