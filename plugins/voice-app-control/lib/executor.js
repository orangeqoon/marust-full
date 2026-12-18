'use strict';

const childProcess = require('node:child_process');
const defaultFs = require('node:fs');
const path = require('node:path');

const { validateCommand } = require('./store');
const {
  createMediaControl,
  isProcRunningByName,
  matchSmtcSession,
  normalizeProcessList,
  stripExeExtension,
} = require('./media-control');

const DEFAULT_HELPER_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'win-helper.ps1');
const DEFAULT_HELPER_TIMEOUT_MS = 10000;
const AUMID_RE = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;

function normalizeWinPath(targetPath) {
  const trimmed = String(targetPath || '').trim();
  if (!trimmed) {
    return '';
  }
  return path.win32.normalize(trimmed).replace(/[\\/]+$/, '').toLowerCase();
}

function tryParseJsonLine(text) {
  const trimmed = String(text || '').trim().replace(/^\uFEFF/, '');
  if (!trimmed) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (_) {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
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
 * Create a runner for scripts/win-helper.ps1 using shell: false and VAC_* environment variables.
 * @param {{ scriptPath?: string, spawn?: Function, timeoutMs?: number, env?: Record<string, string | undefined>, powershellPath?: string }} [opts]
 */
function createPsHelperRunner(opts = {}) {
  const scriptPath = opts.scriptPath || DEFAULT_HELPER_SCRIPT;
  const spawnFn = opts.spawn || childProcess.spawn;
  const defaultTimeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_HELPER_TIMEOUT_MS;
  const baseEnv = opts.env || process.env;
  const powershellPath = opts.powershellPath || 'powershell.exe';

  return function runHelper(action, envVars = {}, runOpts = {}) {
    if (!action || typeof action !== 'string') {
      return Promise.reject(new Error('Helper action is required'));
    }

    let timeoutMs = defaultTimeoutMs;
    if (typeof runOpts.timeoutMs === 'number' && Number.isFinite(runOpts.timeoutMs) && runOpts.timeoutMs > 0) {
      timeoutMs = runOpts.timeoutMs;
    } else if (envVars && envVars.VAC_WAIT_MS !== undefined) {
      const waitNum = Number(envVars.VAC_WAIT_MS);
      if (Number.isFinite(waitNum) && waitNum > 0) {
        timeoutMs = Math.max(defaultTimeoutMs, waitNum + 5000);
      }
    }

    const childEnv = { ...baseEnv };
    if (envVars && typeof envVars === 'object') {
      for (const [key, val] of Object.entries(envVars)) {
        if (val !== undefined && val !== null) {
          childEnv[key] = String(val);
        }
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
      let timer = null;

      let child;
      try {
        child = spawnFn(powershellPath, args, {
          env: childEnv,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(err);
        return;
      }

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (err) reject(err);
        else resolve(value);
      };

      timer = setTimeout(() => {
        try {
          if (child && typeof child.kill === 'function') {
            child.kill();
          }
        } catch (_) {
          // Ignore kill failures on timeout
        }
        finish(new Error(`win-helper (${action}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => {
          stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        });
      }

      child.on('error', (err) => {
        finish(err);
      });

      child.on('close', (code) => {
        const parsed = tryParseJsonLine(stdout);
        if (code === 0) {
          if (parsed.ok) {
            finish(null, parsed.value);
          } else {
            finish(new Error(`win-helper (${action}) returned invalid JSON: ${stdout.trim()}`));
          }
          return;
        }
        if (parsed.ok && parsed.value && typeof parsed.value === 'object' && parsed.value.ok === false) {
          finish(null, parsed.value);
          return;
        }
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        finish(new Error(`win-helper (${action}) failed (${code}): ${detail}`));
      });
    });
  };
}

function isExeTargetRunning(procs, target) {
  const normTargetPath = normalizeWinPath(target.path);
  const fallbackProcName = stripExeExtension(target.processName || path.win32.basename(target.path || '')).toLowerCase();

  for (const proc of procs) {
    if (!proc) continue;
    if (normTargetPath && proc.ImagePath) {
      if (normalizeWinPath(proc.ImagePath) === normTargetPath) {
        return true;
      }
    } else if (fallbackProcName) {
      const procName = stripExeExtension(
        proc.ProcessName || proc.processName || (proc.ImagePath ? path.win32.basename(proc.ImagePath) : '')
      ).toLowerCase();
      if (procName && procName === fallbackProcName) {
        return true;
      }
    }
  }
  return false;
}

function isTargetRunning(procs, target) {
  if (!target) {
    return false;
  }
  if (target.kind === 'exe') {
    return isExeTargetRunning(procs, target);
  }
  if (target.processName) {
    return isProcRunningByName(procs, target.processName);
  }
  return false;
}

function spawnDetached(spawnFn, executable, args, options) {
  const child = spawnFn(executable, args, {
    ...options,
    detached: true,
    stdio: 'ignore',
    shell: false,
  });
  if (child && typeof child.on === 'function') {
    child.on('error', () => {});
  }
  if (child && typeof child.unref === 'function') {
    child.unref();
  }
  return child;
}

/**
 * Create a safe allowlisted command executor and status detector.
 * @param {{ spawn?: Function, runHelper?: Function, mediaControl?: { listSessions: Function, execute: Function }, fs?: object, env?: Record<string, string | undefined>, platform?: string, scriptPath?: string }} [opts]
 */
function createExecutor(opts = {}) {
  const spawnFn = opts.spawn || childProcess.spawn;
  const fsImpl = opts.fs || defaultFs;
  const envObj = opts.env || process.env;
  const platformStr = opts.platform || process.platform;
  const runHelperFn =
    opts.runHelper ||
    createPsHelperRunner({
      scriptPath: opts.scriptPath,
      spawn: spawnFn,
      env: envObj,
    });
  const mediaControlObj = opts.mediaControl || createMediaControl({ runHelper: runHelperFn });

  async function listProcessesSafe() {
    const raw = await runHelperFn('list-procs', {});
    return normalizeProcessList(raw);
  }

  async function executeAppStart(cmd) {
    const { target, options } = cmd;
    const skipIfRunning = options.skipIfRunning !== false;

    if (target.kind === 'exe') {
      if (!fsImpl.existsSync(target.path)) {
        return {
          ok: false,
          status: 'missing-target',
          code: 'missing-target',
          action: 'app_start',
          kind: 'exe',
          path: target.path,
          message: `実行ファイルが見つかりません: ${target.path}`,
        };
      }
      if (skipIfRunning) {
        const procs = await listProcessesSafe();
        if (isTargetRunning(procs, target)) {
          return {
            ok: true,
            status: 'already-running',
            code: 'already-running',
            action: 'app_start',
            kind: 'exe',
            path: target.path,
            message: `すでに起動しています: ${path.win32.basename(target.path)}`,
          };
        }
      }
      const cwd = target.workingDir || path.win32.dirname(target.path);
      const child = spawnDetached(spawnFn, target.path, target.args, {
        cwd,
        windowsHide: false,
      });
      return {
        ok: true,
        status: 'started',
        code: 'started',
        action: 'app_start',
        kind: 'exe',
        path: target.path,
        pid: child && child.pid ? child.pid : null,
        message: `起動しました: ${path.win32.basename(target.path)}`,
      };
    }

    if (target.kind === 'bat') {
      if (!/\.(bat|cmd)$/i.test(target.path)) {
        return {
          ok: false,
          status: 'invalid-target',
          code: 'invalid-target',
          action: 'app_start',
          kind: 'bat',
          message: 'バッチ対象は .bat または .cmd である必要があります',
        };
      }
      if (!fsImpl.existsSync(target.path)) {
        return {
          ok: false,
          status: 'missing-target',
          code: 'missing-target',
          action: 'app_start',
          kind: 'bat',
          path: target.path,
          message: `バッチファイルが見つかりません: ${target.path}`,
        };
      }
      if (skipIfRunning && target.processName) {
        const procs = await listProcessesSafe();
        if (isTargetRunning(procs, target)) {
          return {
            ok: true,
            status: 'already-running',
            code: 'already-running',
            action: 'app_start',
            kind: 'bat',
            path: target.path,
            message: `すでに起動しています: ${target.processName}`,
          };
        }
      }
      const comspec = envObj.ComSpec || envObj.COMSPEC || 'cmd.exe';
      const cwd = target.workingDir || path.win32.dirname(target.path);
      const child = spawnDetached(spawnFn, comspec, ['/d', '/c', target.path, ...target.args], {
        cwd,
        windowsHide: false,
      });
      return {
        ok: true,
        status: 'started',
        code: 'started',
        action: 'app_start',
        kind: 'bat',
        path: target.path,
        pid: child && child.pid ? child.pid : null,
        message: `バッチを実行しました: ${path.win32.basename(target.path)}`,
      };
    }

    if (target.kind === 'shortcut') {
      if (!/\.lnk$/i.test(target.path)) {
        return {
          ok: false,
          status: 'invalid-target',
          code: 'invalid-target',
          action: 'app_start',
          kind: 'shortcut',
          message: 'ショートカット対象は .lnk である必要があります',
        };
      }
      if (!fsImpl.existsSync(target.path)) {
        return {
          ok: false,
          status: 'missing-target',
          code: 'missing-target',
          action: 'app_start',
          kind: 'shortcut',
          path: target.path,
          message: `ショートカットが見つかりません: ${target.path}`,
        };
      }
      if (skipIfRunning && target.processName) {
        const procs = await listProcessesSafe();
        if (isTargetRunning(procs, target)) {
          return {
            ok: true,
            status: 'already-running',
            code: 'already-running',
            action: 'app_start',
            kind: 'shortcut',
            path: target.path,
            message: `すでに起動しています: ${target.processName}`,
          };
        }
      }
      const helperRes = await runHelperFn('start-lnk', {
        VAC_TARGET: target.path,
        VAC_WORKDIR: target.workingDir || '',
        VAC_ARGS_JSON: JSON.stringify(target.args || []),
      });
      if (helperRes && helperRes.ok === false) {
        const code = helperRes.code || 'helper-error';
        return {
          ok: false,
          status: code,
          code,
          action: 'app_start',
          kind: 'shortcut',
          path: target.path,
          error: helperRes.error || 'ショートカット起動に失敗しました',
          message: helperRes.error || 'ショートカット起動に失敗しました',
        };
      }
      return {
        ok: true,
        status: 'started',
        code: 'started',
        action: 'app_start',
        kind: 'shortcut',
        path: target.path,
        pid: helperRes && helperRes.pid ? helperRes.pid : null,
        message: `ショートカットを起動しました: ${path.win32.basename(target.path)}`,
      };
    }

    if (target.kind === 'url') {
      let parsed;
      try {
        parsed = new URL(target.path);
      } catch (_) {
        return {
          ok: false,
          status: 'invalid-target',
          code: 'invalid-target',
          action: 'app_start',
          kind: 'url',
          message: 'URL 形式が不正です',
        };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          ok: false,
          status: 'invalid-target',
          code: 'invalid-target',
          action: 'app_start',
          kind: 'url',
          message: `許可されていない URL スキームです: ${parsed.protocol}`,
        };
      }
      const child = spawnDetached(spawnFn, 'explorer.exe', [parsed.href], {});
      return {
        ok: true,
        status: 'started',
        code: 'started',
        action: 'app_start',
        kind: 'url',
        path: parsed.href,
        pid: child && child.pid ? child.pid : null,
        message: `URL を開きました: ${parsed.href}`,
      };
    }

    if (target.kind === 'store_app') {
      if (!AUMID_RE.test(target.appId)) {
        return {
          ok: false,
          status: 'invalid-target',
          code: 'invalid-target',
          action: 'app_start',
          kind: 'store_app',
          message: 'Store アプリ AUMID の形式が不正です',
        };
      }
      if (skipIfRunning && target.processName) {
        const procs = await listProcessesSafe();
        if (isTargetRunning(procs, target)) {
          return {
            ok: true,
            status: 'already-running',
            code: 'already-running',
            action: 'app_start',
            kind: 'store_app',
            appId: target.appId,
            message: `すでに起動しています: ${target.processName}`,
          };
        }
      }
      const child = spawnDetached(spawnFn, 'explorer.exe', [`shell:AppsFolder\\${target.appId}`], {});
      const result = {
        ok: true,
        status: 'started',
        code: 'started',
        action: 'app_start',
        kind: 'store_app',
        appId: target.appId,
        pid: child && child.pid ? child.pid : null,
        message: `Store アプリを起動しました: ${target.appId}`,
      };
      if (target.args.length > 0) {
        result.warning = 'Store アプリ起動では通常引数は渡されません';
      }
      return result;
    }

    return {
      ok: false,
      status: 'invalid-target',
      code: 'invalid-target',
      message: `未対応の target.kind です: ${target.kind}`,
    };
  }

  async function executeAppStop(cmd) {
    const { target, options } = cmd;
    const vacPath = target.kind === 'exe' ? target.path : '';
    const vacProcess = target.processName || '';
    const stopWaitMs = options.stopWaitMs;

    const res = await runHelperFn(
      'stop-procs',
      {
        VAC_PATH: vacPath,
        VAC_PROCESS: vacProcess,
        VAC_WAIT_MS: String(stopWaitMs),
      },
      { timeoutMs: Math.max(DEFAULT_HELPER_TIMEOUT_MS, stopWaitMs + 5000) }
    );

    if (!res || res.ok === false) {
      const code = (res && res.code) || 'stop-failed';
      const out = {
        ok: false,
        status: code,
        code,
        action: 'app_stop',
        error: (res && res.error) || 'プロセス終了処理に失敗しました',
        message: (res && res.error) || 'プロセス終了処理に失敗しました',
      };
      if (res && typeof res.count === 'number') out.count = res.count;
      if (res && typeof res.closed === 'number') out.closed = res.closed;
      if (res && typeof res.killed === 'number') out.killed = res.killed;
      if (res && typeof res.failed === 'number') out.failed = res.failed;
      return out;
    }

    const count = Number(res.count || 0);
    const closed = Number(res.closed || 0);
    const killed = Number(res.killed || 0);

    if (count === 0) {
      return {
        ok: true,
        status: 'not-running',
        code: 'not-running',
        action: 'app_stop',
        count: 0,
        closed: 0,
        killed: 0,
        message: '対象プロセスは起動していません',
      };
    }

    return {
      ok: true,
      status: 'stopped',
      code: 'stopped',
      action: 'app_stop',
      count,
      closed,
      killed,
      message: `close ${closed} / kill ${killed}`,
    };
  }

  async function execute(rawCommand) {
    if (platformStr !== 'win32') {
      return {
        ok: false,
        status: 'unsupported-platform',
        code: 'unsupported-platform',
        error: 'Windows only',
        message: 'Windows 環境でのみ実行できます',
      };
    }

    const validated = validateCommand(rawCommand);
    if (!validated.ok) {
      return {
        ok: false,
        status: 'invalid-target',
        code: 'invalid-target',
        error: validated.error,
        message: validated.error,
      };
    }

    const cmd = validated.command;
    try {
      if (cmd.actionType === 'app_start') {
        return await executeAppStart(cmd);
      }
      if (cmd.actionType === 'app_stop') {
        return await executeAppStop(cmd);
      }
      if (cmd.actionType.startsWith('media_')) {
        return await mediaControlObj.execute(cmd);
      }
      return {
        ok: false,
        status: 'invalid-target',
        code: 'invalid-target',
        message: `未対応の actionType です: ${cmd.actionType}`,
      };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      const code = (err && typeof err.helperCode === 'string' && err.helperCode) || 'execution-error';
      return {
        ok: false,
        status: code,
        code,
        action: cmd.actionType,
        error: msg,
        message: msg,
      };
    }
  }

  async function detectStatus(commands) {
    const list = Array.isArray(commands) ? commands : [];
    const byCommandId = Object.create(null);

    if (platformStr !== 'win32') {
      for (const cmd of list) {
        if (!cmd || !cmd.id) continue;
        byCommandId[cmd.id] = { running: null, smtcStatus: null, smtcFound: false };
      }
      return { ok: true, byCommandId, smtcSessions: [] };
    }

    const needsProcs = list.some((cmd) => {
      const t = cmd && cmd.target;
      if (!t) return false;
      return t.kind === 'exe' || t.kind === 'process' || t.kind === 'media_app' || Boolean(t.processName);
    });
    const needsSmtc = list.some((cmd) => cmd && cmd.target && cmd.target.kind === 'media_app');

    const [procs, smtcSessions] = await Promise.all([
      needsProcs ? listProcessesSafe().catch(() => null) : Promise.resolve(null),
      needsSmtc ? mediaControlObj.listSessions().catch(() => []) : Promise.resolve([]),
    ]);

    for (const cmd of list) {
      if (!cmd || !cmd.id) continue;
      const target = cmd.target || {};
      let running = null;
      let smtcStatus = null;
      let smtcFound = false;

      if (target.kind === 'exe') {
        running = procs === null ? null : isExeTargetRunning(procs, target);
      } else if (target.kind === 'process') {
        running = procs === null ? null : isProcRunningByName(procs, target.processName);
      } else if (target.kind === 'media_app') {
        const procName = stripExeExtension(target.processName || target.appId || '');
        running = procs === null || !procName ? null : isProcRunningByName(procs, procName);
        let matched = matchSmtcSession(smtcSessions, target.appId || target.processName);
        if (!matched && target.processName) {
          matched = matchSmtcSession(smtcSessions, target.processName);
        }
        if (matched) {
          smtcFound = true;
          smtcStatus = matched.status;
        }
      } else if (target.kind === 'bat' || target.kind === 'shortcut' || target.kind === 'store_app') {
        running = procs !== null && target.processName ? isProcRunningByName(procs, target.processName) : null;
      } else {
        running = null;
      }

      byCommandId[cmd.id] = {
        running,
        smtcStatus,
        smtcFound,
      };
    }

    return {
      ok: true,
      byCommandId,
      smtcSessions,
    };
  }

  return {
    execute,
    detectStatus,
  };
}

module.exports = {
  createPsHelperRunner,
  createExecutor,
};
