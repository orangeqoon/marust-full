'use strict';

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

function findChromeExecutable(configuredPath, deps = {}) {
  const fsx = deps.fs || fs;
  const env = deps.env || process.env;
  const candidates = [];

  if (typeof configuredPath === 'string' && configuredPath.trim()) {
    candidates.push(configuredPath.trim());
  }
  if (env.ProgramFiles) {
    candidates.push(path.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (env['ProgramFiles(x86)']) {
    candidates.push(path.join(env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fsx.existsSync(candidate) && fsx.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch (_) {}
  }
  return '';
}

function createChromeLauncher(options = {}) {
  const fsx = options.fs || fs;
  const spawnFn = options.spawn || childProcess.spawn;
  const execFileFn = options.execFile || childProcess.execFile;
  const env = options.env || process.env;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};

  let child = null;
  let lastPid = null;
  let lastChromePath = '';
  let lastProfileDir = '';

  function ensureProfileDir(dataDir) {
    const dir = path.join(dataDir || process.cwd(), 'chrome-profile');
    try {
      fsx.mkdirSync(dir, { recursive: true });
    } catch (_) {}
    lastProfileDir = dir;
    return dir;
  }

  function buildArgs({ profileDir, port, lang, wsPort }) {
    const url = `http://127.0.0.1:${port}/?lang=${encodeURIComponent(lang || 'ja-JP')}&wsPort=${encodeURIComponent(String(wsPort || port))}`;
    return [
      `--user-data-dir=${profileDir}`,
      `--app=${url}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=520,380'
    ];
  }

  function launch({ configuredPath, dataDir, port, lang }) {
    const chromePath = findChromeExecutable(configuredPath, { fs: fsx, env });
    if (!chromePath) {
      return { ok: false, error: 'chrome-not-found' };
    }
    lastChromePath = chromePath;
    const profileDir = ensureProfileDir(dataDir);
    const args = buildArgs({ profileDir, port, lang, wsPort: port });

    try {
      const proc = spawnFn(chromePath, args, {
        shell: false,
        windowsHide: false,
        stdio: 'ignore',
        detached: false
      });
      child = proc;
      lastPid = proc && proc.pid ? proc.pid : null;
      if (proc && typeof proc.on === 'function') {
        proc.on('exit', () => {
          if (child === proc) {
            child = null;
          }
        });
        proc.on('error', (err) => {
          logger('warn', `Chrome 起動エラー: ${err && err.message}`);
          if (child === proc) {
            child = null;
          }
        });
      }
      return { ok: true, pid: lastPid, chromePath, profileDir };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'spawn-failed' };
    }
  }

  function stopOwned() {
    if (child) {
      try {
        child.kill();
      } catch (_) {}
      child = null;
    }
  }

  async function killProfileProcesses(dataDir) {
    stopOwned();
    const profileDir = ensureProfileDir(dataDir);
    if (process.platform !== 'win32') return;
    // Only kill chrome.exe instances explicitly using our dedicated profile directory
    const escaped = profileDir.replace(/'/g, "''");
    const psScript = `$p = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${escaped}') }; if ($p) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300 }`;
    await new Promise((resolve) => {
      try {
        execFileFn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', psScript],
          { windowsHide: true, timeout: 5000 },
          () => resolve()
        );
      } catch (_) {
        resolve();
      }
    });
  }

  return {
    launch,
    stopOwned,
    killProfileProcesses,
    findChromeExecutable: (p) => findChromeExecutable(p, { fs: fsx, env }),
    isOwnedRunning: () => Boolean(child && !child.killed),
    getState: () => ({
      ownedRunning: Boolean(child && !child.killed),
      pid: lastPid,
      chromePath: lastChromePath,
      profileDir: lastProfileDir
    })
  };
}

module.exports = {
  findChromeExecutable,
  createChromeLauncher
};
