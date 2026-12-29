'use strict';

/**
 * api の名前空間 obs（計画 X・S8a。host/core/api.js から機械的に移した。動きは変えていない）。
 * specs は params・権限の定義、runs(S) は実装。S は host/core/api/index.js の createApi の中の道具（同じ名前で受ける）。
 */


const { tailOf } = require('../../../core');

const specs = {
  'obs.getConnection': {
    permission: 'read',
    windowOnly: true,
    description: 'OBS の接続先（host・port）とパスワードがあるかどうかを返す。パスワードの値は返さない',
    params: {}
  },
  'obs.setConnection': {
    permission: 'write',
    windowOnly: true,
    description: 'OBS の接続先を金庫に保存し、つなぎ直す。password を省くと今のまま。値は返さない',
    params: {
      host: { type: 'string', required: false, max: 253, typeError: 'bad-host', lengthError: 'bad-host' },
      port: { type: 'number', required: false, min: 1, max: 65535, integer: true, rangeError: 'bad-port', typeError: 'bad-port' },
      password: { type: 'string', required: false, max: 256, lengthError: 'bad-password', typeError: 'bad-password' }
    }
  },
  'obs.testConnection': {
    permission: 'write',
    windowOnly: true,
    description: 'OBS につないでみて、結果と改造プラグインの有無だけ返す（配信は操作しない）。値は返さない',
    params: {
      host: { type: 'string', required: false, max: 253, typeError: 'bad-host', lengthError: 'bad-host' },
      port: { type: 'number', required: false, min: 1, max: 65535, integer: true, rangeError: 'bad-port', typeError: 'bad-port' },
      password: { type: 'string', required: false, max: 256, lengthError: 'bad-password', typeError: 'bad-password' }
    }
  },
  'obs.importConfig': {
    permission: 'write',
    windowOnly: true,
    description: 'OBS 自身の obs-websocket 設定（config.json）を読んで、接続先とパスワードを金庫に保存しつなぎ直す。押されたときだけ。config.json は書き換えない。値は返さない（パスワードはあるかどうかだけ）',
    params: {}
  },
  'obs.pluginInfo': {
    permission: 'read',
    windowOnly: true,
    description: 'OBS に入れる丸スト用プラグインの状態（同梱の有無・入れる場所・missing／same／different・古い場所にもあるか・OBS が動いているか）を返す。読むだけ',
    params: {}
  },
  'obs.installPlugin': {
    permission: 'write',
    windowOnly: true,
    description: '同梱の丸スト用プラグインを OBS の場所（ProgramData の obs-studio\plugins）へ写す。OBS が動いていれば入れない。別の版があるときは overwrite:true が要る。書けなければ管理者の確認を 1 回出す。ウィンドウだけ',
    params: {
      overwrite: { type: 'boolean', required: false, typeError: 'bad-value' }
    }
  },
  'obs.setControl': {
    permission: 'write',
    windowOnly: true,
    description: '丸ストから OBS の配信開始・停止を操作できるようにするか（obs-engine と broadcast を live／legacy）。サイトの「送る」とは別。ウィンドウだけ',
    params: {
      enabled: { type: 'boolean', required: true, typeError: 'bad-value' }
    }
  },
  'obs.diagnose': {
    permission: 'read',
    windowOnly: true,
    description: 'OBS 側の配信設定と Marust 台帳の競合（Enhanced Broadcasting・二重送信等）を診断する',
    params: {}
  },
  'obs.repair': {
    permission: 'write',
    windowOnly: true,
    description: '診断された OBS 競合（重複ターゲット無効化等）を 1 クリックで修復する（配信中は拒否）。ウィンドウだけ',
    params: {
      issue: { type: 'string', required: true, enum: ['duplicate-main-site', 'multitrack-conflict', 'obs-main-mismatch'], error: 'bad-issue' }
    }
  }
};

function runs(S) {
  const { obsControlOn, setObsControl, src, engine, destinationRows } = S;

  function isAnyStreaming(targets) {
    if (!Array.isArray(targets)) return false;
    return targets.some(function (t) {
      return t && (t.state === 'live' || t.state === 'connecting' || t.state === 'reconnecting');
    });
  }

  function findDuplicateMainTargets(targets, rows) {
    const mainRow = Array.isArray(rows) ? rows.find(function (d) { return d && d.id === 'obs-main'; }) : null;
    const mainSite = mainRow && typeof mainRow.site === 'string' ? mainRow.site.trim() : '';
    if (!mainSite || !mainRow.enabled) return { mainSite: '', duplicates: [] };
    const dups = (Array.isArray(targets) ? targets : []).filter(function (t) {
      return t && !t.main && t.id !== 'main' && t.enabled === true && String(t.site || '').trim() === mainSite;
    });
    return { mainSite: mainSite, duplicates: dups };
  }

  return {
    'obs.getConnection': function () {
      if (!src.obsSetup) return { ok: false, error: 'unavailable' };
      return Promise.resolve(src.obsSetup.getConnection()).then(async function (res) {
        if (!res || res.ok !== true) return res;
        let passwordTail = '';
        if (res.hasPassword) {
          try {
            const stored = typeof src.obsSetup.readStored === 'function' ? await src.obsSetup.readStored() : null;
            if (stored && typeof stored.password === 'string' && stored.password.length > 0) {
              passwordTail = tailOf(stored.password);
            } else {
              passwordTail = '••••';
            }
          } catch (_) {
            passwordTail = '••••';
          }
        }
        return Object.assign({}, res, {
          control: obsControlOn(),
          passwordTail: passwordTail
        });
      });
    },
    'obs.setConnection': function (params) {
      if (!src.obsSetup) return { ok: false, error: 'unavailable' };
      return src.obsSetup.setConnection(params);
    },
    'obs.testConnection': function (params) {
      if (!src.obsSetup) return { ok: false, error: 'unavailable' };
      return src.obsSetup.testConnection(params);
    },
    'obs.importConfig': function () {
      if (!src.obsSetup || typeof src.obsSetup.importFromObs !== 'function') return { ok: false, error: 'unavailable' };
      return src.obsSetup.importFromObs();
    },
    'obs.pluginInfo': async function () {
      if (!src.pluginInstaller) return { ok: false, error: 'unavailable' };
      const info = await src.pluginInstaller.info();
      // OBS が動いていてつながるときだけ、vendor API の版（checkPlugin の結果）も添える
      if (info && info.obsRunning && src.obsSetup && typeof src.obsSetup.testConnection === 'function') {
        try {
          const res = await src.obsSetup.testConnection({});
          if (res && res.ok === true && res.plugin) info.vendor = res.plugin;
        } catch (_) { /* 添えないだけ */ }
      }
      return info;
    },
    'obs.installPlugin': function (params) {
      if (!src.pluginInstaller) return { ok: false, error: 'unavailable' };
      return src.pluginInstaller.install(params);
    },
    'obs.setControl': function (params, ctx) { return setObsControl(params, ctx); },
    'obs.diagnose': async function () {
      const issues = [];
      const curEngine = typeof engine === 'function' ? engine() : null;
      const targets = curEngine && typeof curEngine.listTargets === 'function' ? curEngine.listTargets() : [];
      const rows = typeof destinationRows === 'function' ? destinationRows() : [];
      const dupInfo = findDuplicateMainTargets(targets, rows);
      if (dupInfo.duplicates.length > 0) {
        issues.push({
          id: 'duplicate-main-site',
          site: dupInfo.mainSite,
          targetIds: dupInfo.duplicates.map(function (t) { return String(t.id); }),
          streaming: isAnyStreaming(targets)
        });
      }
      if (src.obsConnection && typeof src.obsConnection.call === 'function') {
        try {
          const hasMulti = Array.isArray(targets) && targets.some(function (t) { return t && !t.main && t.id !== 'main' && t.enabled === true; });
          if (hasMulti) {
            const mt = await src.obsConnection.call('GetProfileParameter', { parameterCategory: 'Stream1', parameterName: 'EnableMultitrackVideo' });
            if (mt && mt.parameterValue === 'true') {
              issues.push({ id: 'multitrack-conflict', streaming: isAnyStreaming(targets) });
            }
          }
        } catch (_) {}
      }
      return { ok: true, issues: issues };
    },
    'obs.repair': async function (params) {
      const curEngine = typeof engine === 'function' ? engine() : null;
      const targets = curEngine && typeof curEngine.listTargets === 'function' ? curEngine.listTargets() : [];
      if (isAnyStreaming(targets)) return { ok: false, error: 'streaming' };
      const rows = typeof destinationRows === 'function' ? destinationRows() : [];
      if (params.issue === 'duplicate-main-site') {
        const dupInfo = findDuplicateMainTargets(targets, rows);
        if (!dupInfo.duplicates.length) return { ok: true, repaired: 0 };
        if (!curEngine || typeof curEngine.setEnabled !== 'function') return { ok: false, error: 'no-engine' };
        let count = 0;
        for (const t of dupInfo.duplicates) {
          const r = await curEngine.setEnabled(t.id, false);
          if (r && r.ok === true) count += 1;
        }
        return { ok: true, repaired: count };
      }
      if (params.issue === 'multitrack-conflict') {
        if (!src.obsConnection || typeof src.obsConnection.call !== 'function') return { ok: false, error: 'not-connected' };
        try {
          await src.obsConnection.call('SetProfileParameter', { parameterCategory: 'Stream1', parameterName: 'EnableMultitrackVideo', parameterValue: 'false' });
          return { ok: true, repaired: 1 };
        } catch (_) {
          return { ok: false, error: 'failed' };
        }
      }
      return { ok: false, error: 'unsupported' };
    }
  };
}

module.exports = { specs, runs };
