'use strict';

const path = require('node:path');

const MEDIA_ACTION_TO_OP = Object.freeze({
  media_play: 'play',
  media_pause: 'pause',
  media_next: 'next',
  media_prev: 'prev',
});

const SMTC_SETUP_HINT_CODE = 'SMTC_PLUGIN_REQUIRED';
const SMTC_SETUP_HINT =
  'Windows メディア制御 (SMTC) セッションが見つかりません。プレイヤー側の SMTC 設定（MusicBee の場合は mb_MediaControl 等のプラグイン）を確認してください。';

function stripExeExtension(name) {
  return String(name || '').trim().replace(/\.exe$/i, '');
}

function getSmtcMatchRank(sessionAppId, queryAppId) {
  const cand = String(sessionAppId || '').trim();
  const query = String(queryAppId || '').trim();
  if (!cand || !query) {
    return 0;
  }

  const candLower = cand.toLowerCase();
  const queryLower = query.toLowerCase();
  if (candLower === queryLower) {
    return 3;
  }

  const lastSlash = Math.max(cand.lastIndexOf('\\'), cand.lastIndexOf('/'));
  const candFile = lastSlash >= 0 ? cand.slice(lastSlash + 1) : cand;
  const bangIdx = candFile.lastIndexOf('!');
  const candBang = bangIdx >= 0 ? candFile.slice(bangIdx + 1) : candFile;

  const candFileLower = candFile.toLowerCase();
  const candStemLower = stripExeExtension(candFile).toLowerCase();
  const candBangLower = candBang.toLowerCase();
  const candBangStemLower = stripExeExtension(candBang).toLowerCase();
  const queryStemLower = stripExeExtension(query).toLowerCase();

  if (
    candFileLower === queryLower ||
    candStemLower === queryStemLower ||
    candBangLower === queryLower ||
    candBangStemLower === queryStemLower
  ) {
    return 2;
  }

  if (queryStemLower.length >= 2 && candLower.includes(queryStemLower)) {
    return 1;
  }
  return 0;
}

/**
 * Find the best matching SMTC session for a given appId or processName query.
 * @param {Array<{ appId?: string, status?: string }>} sessions
 * @param {string} query
 * @returns {{ appId: string, status: string } | null}
 */
function matchSmtcSession(sessions, query) {
  if (!Array.isArray(sessions) || !query) {
    return null;
  }
  let best = null;
  let bestRank = 0;
  for (const session of sessions) {
    if (!session) continue;
    const appId = String(session.appId || session.SourceAppUserModelId || '');
    const rank = getSmtcMatchRank(appId, query);
    if (rank > bestRank) {
      bestRank = rank;
      best = {
        appId,
        status: String(session.status || session.playbackStatus || 'Unknown'),
      };
    }
  }
  return best;
}

function normalizeProcessList(raw) {
  if (raw && !Array.isArray(raw) && raw.ok === false) {
    const err = new Error(raw.error || 'list-procs failed');
    err.helperCode = raw.code || 'helper-error';
    throw err;
  }
  if (Array.isArray(raw)) {
    return raw;
  }
  if (raw && Array.isArray(raw.processes)) {
    return raw.processes;
  }
  return [];
}

function isProcRunningByName(procs, procName) {
  const needle = stripExeExtension(procName).toLowerCase();
  if (!needle) {
    return false;
  }
  for (const proc of procs) {
    if (!proc) continue;
    const name = stripExeExtension(proc.ProcessName || proc.processName || '').toLowerCase();
    if (name && name === needle) {
      return true;
    }
    if (proc.ImagePath) {
      const base = stripExeExtension(path.win32.basename(String(proc.ImagePath))).toLowerCase();
      if (base && base === needle) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Create a Windows SMTC single-path media controller.
 * @param {{ runHelper: (action: string, envVars?: Record<string, string>, opts?: object) => Promise<any> }} opts
 */
function createMediaControl(opts) {
  if (!opts || typeof opts.runHelper !== 'function') {
    throw new Error('createMediaControl requires a runHelper function');
  }
  const runHelper = opts.runHelper;

  async function listSessions() {
    const raw = await runHelper('smtc-list', {});
    if (raw && !Array.isArray(raw) && raw.ok === false) {
      throw new Error(raw.error || 'smtc-list failed');
    }
    const items = Array.isArray(raw) ? raw : Array.isArray(raw && raw.sessions) ? raw.sessions : [];
    return items.map((item) => ({
      appId: String((item && (item.appId || item.SourceAppUserModelId)) || ''),
      status: String((item && (item.status || item.playbackStatus)) || 'Unknown'),
    }));
  }

  async function execute(command) {
    const cmd = command || {};
    const op = MEDIA_ACTION_TO_OP[cmd.actionType];
    const target = cmd.target || {};
    if (!op || target.kind !== 'media_app') {
      return {
        ok: false,
        status: 'invalid-target',
        code: 'invalid-target',
        message: 'Invalid media command target',
      };
    }

    const appQuery = String(target.appId || target.processName || '').trim();
    const procQuery = stripExeExtension(target.processName || target.appId || '');
    if (!appQuery && !procQuery) {
      return {
        ok: false,
        status: 'invalid-target',
        code: 'invalid-target',
        message: 'target.appId or target.processName is required for media_app',
      };
    }

    try {
      const sessions = await listSessions();
      let matched = matchSmtcSession(sessions, appQuery);
      if (!matched && target.processName && target.processName !== appQuery) {
        matched = matchSmtcSession(sessions, target.processName);
      }

      if (!matched) {
        const procsRaw = await runHelper('list-procs', {});
        const procs = normalizeProcessList(procsRaw);
        const running = isProcRunningByName(procs, procQuery);
        if (!running) {
          return {
            ok: false,
            status: 'player-not-running',
            code: 'player-not-running',
            action: cmd.actionType,
            op,
            appId: appQuery,
            processName: procQuery,
            message: `プレイヤーが起動していません (${procQuery || appQuery})`,
          };
        }

        return {
          ok: false,
          status: 'smtc-session-not-found',
          code: 'smtc-session-not-found',
          hintCode: SMTC_SETUP_HINT_CODE,
          hint: SMTC_SETUP_HINT,
          action: cmd.actionType,
          op,
          appId: appQuery,
          processName: procQuery,
          message: SMTC_SETUP_HINT,
        };
      }

      const currentStatus = matched.status;
      const lowerStatus = currentStatus.toLowerCase();

      if (op === 'play' && lowerStatus === 'playing') {
        return {
          ok: true,
          status: 'already-playing',
          code: 'already-playing',
          action: cmd.actionType,
          op,
          appId: matched.appId,
          playbackStatus: currentStatus,
          message: `${matched.appId} はすでに再生中です`,
        };
      }

      if (op === 'pause' && lowerStatus !== 'playing') {
        return {
          ok: true,
          status: 'already-paused',
          code: 'already-paused',
          action: cmd.actionType,
          op,
          appId: matched.appId,
          playbackStatus: currentStatus,
          message: `${matched.appId} はすでに一時停止/停止中です (${currentStatus})`,
        };
      }

      const ctrlRes = await runHelper('smtc-control', {
        VAC_APP_ID: matched.appId || appQuery,
        VAC_OP: op,
      });

      if (ctrlRes && ctrlRes.ok === false) {
        const errCode = ctrlRes.code || ctrlRes.status || 'smtc-command-rejected';
        return {
          ok: false,
          status: errCode,
          code: errCode,
          action: cmd.actionType,
          op,
          appId: matched.appId,
          message: ctrlRes.error || 'SMTC コマンドが拒否されました',
        };
      }

      return {
        ok: true,
        status: (ctrlRes && ctrlRes.status) || 'executed',
        code: (ctrlRes && ctrlRes.code) || 'executed',
        action: cmd.actionType,
        op,
        appId: (ctrlRes && ctrlRes.appId) || matched.appId,
        previousStatus: currentStatus,
        message: `${matched.appId}: ${op} を実行しました`,
      };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      const code = (err && typeof err.helperCode === 'string' && err.helperCode) || 'helper-error';
      return {
        ok: false,
        status: code,
        code,
        action: cmd.actionType,
        op,
        appId: appQuery,
        error: msg,
        message: msg,
      };
    }
  }

  return {
    listSessions,
    execute,
  };
}

module.exports = {
  MEDIA_ACTION_TO_OP,
  SMTC_SETUP_HINT_CODE,
  SMTC_SETUP_HINT,
  stripExeExtension,
  matchSmtcSession,
  normalizeProcessList,
  isProcRunningByName,
  createMediaControl,
};
