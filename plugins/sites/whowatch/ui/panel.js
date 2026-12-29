'use strict';

const statusMsg = document.getElementById('status-msg');
const clampMsg = document.getElementById('clamp-msg');
const form = document.getElementById('policy-form');
const videoEncoderEl = document.getElementById('videoEncoder');
const widthEl = document.getElementById('width');
const heightEl = document.getElementById('height');
const fpsEl = document.getElementById('fps');
const bitrateEl = document.getElementById('bitrateKbps');
const audioBitrateEl = document.getElementById('audioBitrateKbps');

let seq = 0;
const pending = new Map();

function call(method, params) {
  const id = 'ww-' + (++seq);
  pending.set(id, method);
  parent.postMessage({
    type: 'marust:call',
    id,
    method,
    params: params || {}
  }, location.origin);
}

function render(res) {
  const p = res && res.profile;
  if (!p) return;
  videoEncoderEl.value = p.videoEncoder || 'obs_nvenc_h264_tex';
  widthEl.value = String(p.width);
  heightEl.value = String(p.height);
  fpsEl.value = String(p.fps);
  bitrateEl.value = String(p.bitrateKbps);
  audioBitrateEl.value = String(p.audioBitrateKbps);
  statusMsg.textContent = '現在値: ' + p.width + '×' + p.height + ' / ' + p.fps + 'fps / CBR ' + p.bitrateKbps + 'kbps / B=0 / AAC ' + p.audioBitrateKbps + 'kbps';
  const clamped = Array.isArray(res.clampedFields) ? res.clampedFields : [];
  const parts = [];
  if (clamped.length > 0) {
    parts.push('上限/規定値に調整: ' + clamped.map((c) => c.field + ' ' + c.requested + '→' + c.applied).join(', '));
  }
  if (res.obsSync) {
    if (res.obsSync.ok) {
      parts.push('OBS反映済み (id=' + res.obsSync.targetId + ')');
    } else if (res.obsSync.error === 'streaming') {
      parts.push('OBS未反映: ふわっち停止後に再保存してください');
    } else if (res.obsSync.skipped === 'target-not-found') {
      parts.push('OBS未反映: ふわっちターゲットが見つかりません');
    } else if (res.obsSync.error || res.obsSync.skipped) {
      parts.push('OBS未反映: ' + (res.obsSync.error || res.obsSync.skipped));
    }
  }
  clampMsg.textContent = parts.join(' / ');
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  call('plugin.site-whowatch.setEncoderPolicy', {
    videoEncoder: videoEncoderEl.value,
    width: Number(widthEl.value),
    height: Number(heightEl.value),
    fps: Number(fpsEl.value),
    bitrateKbps: Number(bitrateEl.value),
    audioBitrateKbps: Number(audioBitrateEl.value),
    bf: 0,
    keyintSec: 2,
    rateControl: 'CBR'
  });
});

document.getElementById('reset-btn').addEventListener('click', () => {
  call('plugin.site-whowatch.resetEncoderPolicy', {});
});

document.getElementById('open-login').addEventListener('click', () => {
  call('plugin.site-whowatch.openLogin', {});
});

const slotStatusEl = document.getElementById('slot-status');
const slotForm = document.getElementById('slot-form');
const slotTitleEl = document.getElementById('slotTitle');
const slotCategoryEl = document.getElementById('slotCategoryId');
const slotTagsEl = document.getElementById('slotTags');
const slotStyleEl = document.getElementById('slotLiveStyle');
const slotTelopEl = document.getElementById('slotTelop');
const slotAutoStartOnObsEl = document.getElementById('slotAutoStartOnObs');
const slotAutoRestartEl = document.getElementById('slotAutoRestart');
const slotAutoSwitchGameModeEl = document.getElementById('slotAutoSwitchGameMode');
const liveSyncStatusEl = document.getElementById('live-sync-status');
const userPathEl = document.getElementById('userPath');
const activeLiveIdEl = document.getElementById('activeLiveId');

const slotLiveTypeEl = document.getElementById('slotLiveType');
const slotGameSearchEl = document.getElementById('slotGameSearch');
const slotGameSelectEl = document.getElementById('slotGameSelect');
const slotGameTitleNameEl = document.getElementById('slotGameTitleName');
const slotGamesLoadBtn = document.getElementById('slot-games-load-btn');
const slotUpdateGameBtn = document.getElementById('slot-update-game-btn');
let allGames = [];

function selectedGameMeta() {
  const id = slotGameSelectEl ? Number(slotGameSelectEl.value) : 0;
  const hit = allGames.find((g) => g.id === id) || null;
  const isMisc = hit ? hit.isMiscellaneous === true : false;
  const name = isMisc && slotGameTitleNameEl ? slotGameTitleNameEl.value.trim() : (hit ? hit.title : '');
  return { gameTitleId: id > 0 ? id : 0, gameTitleName: name, gameIsMiscellaneous: isMisc };
}

function renderGameOptions(selectedId) {
  if (!slotGameSelectEl) return;
  const keepId = selectedId != null ? Number(selectedId) : Number(slotGameSelectEl.value || 0);
  const q = slotGameSearchEl ? slotGameSearchEl.value.trim().toLowerCase() : '';
  const list = q
    ? allGames.filter((g) => g.title.toLowerCase().includes(q) || g.kana.toLowerCase().includes(q) || g.gameCompanyName.toLowerCase().includes(q))
    : allGames;
  slotGameSelectEl.innerHTML = '';
  const emptyOpt = document.createElement('option');
  emptyOpt.value = '0';
  emptyOpt.textContent = '（未選択）';
  slotGameSelectEl.appendChild(emptyOpt);
  for (const g of list) {
    const opt = document.createElement('option');
    opt.value = String(g.id);
    opt.textContent = g.title + (g.enabledMonetization ? '' : ' [収益化不可]');
    slotGameSelectEl.appendChild(opt);
  }
  if (keepId > 0 && Array.from(slotGameSelectEl.options).some((o) => Number(o.value) === keepId)) {
    slotGameSelectEl.value = String(keepId);
  }
  if (slotGameTitleNameEl) {
    const meta = selectedGameMeta();
    slotGameTitleNameEl.hidden = !meta.gameIsMiscellaneous;
  }
}

function renderSlot(res) {
  if (!slotStatusEl || !res) return;
  const cfg = res.config;
  if (cfg) {
    if (slotLiveTypeEl) slotLiveTypeEl.value = cfg.liveType === 'GAME' ? 'GAME' : 'MOVIE';
    slotTitleEl.value = cfg.title || '';
    slotCategoryEl.value = String(cfg.categoryId || 156);
    slotTagsEl.value = cfg.tags || '';
    slotStyleEl.value = String(cfg.liveStyle != null ? cfg.liveStyle : 4);
    slotTelopEl.value = cfg.telop || '';
    if (slotAutoStartOnObsEl) slotAutoStartOnObsEl.checked = cfg.autoStartOnObs !== false;
    if (slotAutoRestartEl) slotAutoRestartEl.checked = cfg.autoRestart === true;
    if (slotAutoSwitchGameModeEl) slotAutoSwitchGameModeEl.checked = cfg.autoSwitchGameMode !== false;
    if (slotGameTitleNameEl && cfg.gameTitleName) slotGameTitleNameEl.value = cfg.gameTitleName;
    if (cfg.gameTitleId > 0) renderGameOptions(cfg.gameTitleId);
  }
  if (userPathEl && res.userPath) userPathEl.value = res.userPath;
  if (activeLiveIdEl && res.lastLiveId != null) activeLiveIdEl.value = res.lastLiveId;
  if (liveSyncStatusEl) {
    liveSyncStatusEl.textContent = res.lastLiveId
      ? ('連携中ライブID: ' + res.lastLiveId + (res.lastLiveUrl ? ' (' + res.lastLiveUrl + ')' : ''))
      : '連携中ライブID: なし';
  }
  const authText = (res.hasCookie ? 'Cookieあり' : 'Cookieなし') + ' / ' + (res.hasDeviceId ? 'DeviceIDあり' : 'DeviceIDなし');
  let autoText = '自動再開: OFF';
  if (cfg && cfg.autoRestart) {
    if (res.autoRestartPaused) {
      const reason = res.manualStopped
        ? '手動終了・再開はOFF→ONで保存'
        : ('連続失敗 ' + (res.consecutiveFails || 0) + '回' + (res.lastError ? ': ' + res.lastError : ''));
      autoText = '自動再開: 停止中(' + reason + ')';
    } else {
      autoText = '自動再開: ON' + (res.autoRestartCount ? ' (' + res.autoRestartCount + '回)' : '');
    }
  }
  slotStatusEl.textContent = 'モード: ' + (res.mode || '-') + ' / ' + authText + ' / ' + autoText + (res.lastLiveUrl ? ' / ' + res.lastLiveUrl : '');
}

if (slotForm) {
  slotForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const gm = selectedGameMeta();
    call('plugin.slot-whowatch.saveSlotConfig', {
      liveType: slotLiveTypeEl ? slotLiveTypeEl.value : 'MOVIE',
      gameTitleId: gm.gameTitleId,
      gameTitleName: gm.gameTitleName,
      gameIsMiscellaneous: gm.gameIsMiscellaneous,
      title: slotTitleEl.value,
      categoryId: Number(slotCategoryEl.value),
      tags: slotTagsEl.value,
      liveStyle: Number(slotStyleEl.value),
      telop: slotTelopEl.value,
      autoStartOnObs: slotAutoStartOnObsEl ? slotAutoStartOnObsEl.checked === true : true,
      autoRestart: slotAutoRestartEl ? slotAutoRestartEl.checked === true : false,
      autoSwitchGameMode: slotAutoSwitchGameModeEl ? slotAutoSwitchGameModeEl.checked === true : true
    });
  });
}

if (slotGamesLoadBtn) {
  slotGamesLoadBtn.addEventListener('click', () => {
    if (slotStatusEl) slotStatusEl.textContent = 'ゲーム一覧を読み込んでいます…';
    call('plugin.slot-whowatch.getGameTitles', { force: true });
  });
}
if (slotGameSearchEl) {
  slotGameSearchEl.addEventListener('input', () => renderGameOptions());
}
if (slotGameSelectEl) {
  slotGameSelectEl.addEventListener('change', () => {
    if (slotGameTitleNameEl) slotGameTitleNameEl.hidden = !selectedGameMeta().gameIsMiscellaneous;
  });
}
if (slotUpdateGameBtn) {
  slotUpdateGameBtn.addEventListener('click', () => {
    const gm = selectedGameMeta();
    if (!(gm.gameTitleId > 0)) {
      if (slotStatusEl) slotStatusEl.textContent = '変更先のゲームタイトルを選択してください。';
      return;
    }
    if (slotStatusEl) slotStatusEl.textContent = '配信中のゲームタイトルを変更しています…';
    call('plugin.site-whowatch.updateGameTitle', {
      liveId: activeLiveIdEl ? activeLiveIdEl.value.trim() : '',
      gameTitleId: gm.gameTitleId,
      gameTitleName: gm.gameTitleName,
      gameIsMiscellaneous: gm.gameIsMiscellaneous
    });
  });
}

const slotPublishBtn = document.getElementById('slot-publish-btn');
if (slotPublishBtn) {
  slotPublishBtn.addEventListener('click', () => {
    const gm = selectedGameMeta();
    slotStatusEl.textContent = '配信枠を開始しています…';
    call('plugin.slot-whowatch.publishNow', {
      liveType: slotLiveTypeEl ? slotLiveTypeEl.value : 'MOVIE',
      gameTitleId: gm.gameTitleId,
      gameTitleName: gm.gameTitleName,
      gameIsMiscellaneous: gm.gameIsMiscellaneous,
      title: slotTitleEl.value,
      categoryId: Number(slotCategoryEl.value),
      tags: slotTagsEl.value,
      liveStyle: Number(slotStyleEl.value),
      telop: slotTelopEl.value
    });
  });
}

const slotEndBtn = document.getElementById('slot-end-btn');
if (slotEndBtn) {
  slotEndBtn.addEventListener('click', () => {
    slotStatusEl.textContent = '配信枠を終了しています…';
    call('plugin.slot-whowatch.endNow', { liveId: activeLiveIdEl ? activeLiveIdEl.value : '' });
  });
}

const syncLiveBtn = document.getElementById('sync-live-btn');
if (syncLiveBtn) {
  syncLiveBtn.addEventListener('click', () => {
    if (liveSyncStatusEl) liveSyncStatusEl.textContent = '現在の枠IDを同期しています…';
    const up = userPathEl ? userPathEl.value.trim() : '';
    call('plugin.site-whowatch.syncLiveId', { userPath: up });
    call('plugin.slot-whowatch.syncLiveId', { userPath: up });
  });
}

const applyLiveBtn = document.getElementById('apply-live-btn');
if (applyLiveBtn) {
  applyLiveBtn.addEventListener('click', () => {
    if (liveSyncStatusEl) liveSyncStatusEl.textContent = 'ライブIDを反映しています…';
    const id = activeLiveIdEl ? activeLiveIdEl.value.trim() : '';
    call('plugin.site-whowatch.setActiveLiveId', { liveId: id });
    call('plugin.slot-whowatch.setActiveLiveId', { liveId: id });
  });
}

window.addEventListener('message', (event) => {
  if (event.source !== parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || msg.type !== 'marust:result') return;
  const method = pending.get(String(msg.id));
  if (!method) return;
  pending.delete(String(msg.id));
  if (method === 'plugin.slot-whowatch.getSlotStatus' || method === 'plugin.slot-whowatch.saveSlotConfig') {
    if (msg.result && msg.result.ok === true) renderSlot(msg.result);
    else if (slotStatusEl) slotStatusEl.textContent = '枠設定の取得/保存に失敗しました。';
    return;
  }
  if (method === 'plugin.slot-whowatch.getGameTitles') {
    if (msg.result && msg.result.ok === true && Array.isArray(msg.result.items)) {
      allGames = msg.result.items;
      renderGameOptions();
      if (slotStatusEl) slotStatusEl.textContent = 'ゲーム一覧を読み込みました（' + allGames.length + '件）。';
    } else if (slotStatusEl) {
      slotStatusEl.textContent = 'ゲーム一覧取得失敗: ' + ((msg.result && msg.result.error) || 'unknown');
    }
    return;
  }
  if (method === 'plugin.site-whowatch.updateGameTitle') {
    if (msg.result && msg.result.ok === true) {
      if (slotStatusEl) slotStatusEl.textContent = '配信中のゲームタイトルを変更しました。';
    } else if (slotStatusEl) {
      slotStatusEl.textContent = 'ゲームタイトル変更失敗: ' + ((msg.result && msg.result.error) || 'unknown');
    }
    return;
  }
  if (method === 'plugin.slot-whowatch.publishNow') {
    if (!msg.result || msg.result.ok !== true) {
      slotStatusEl.textContent = '枠開始失敗: ' + ((msg.result && msg.result.error) || 'unknown');
    } else if (msg.result.dryRun) {
      slotStatusEl.textContent = 'ドライランOK（shadowモード）。live切替で実開始します。';
    } else {
      slotStatusEl.textContent = '枠開始成功！ ' + (msg.result.liveUrl || '');
      if (msg.result.liveId) {
        if (activeLiveIdEl) activeLiveIdEl.value = msg.result.liveId;
        call('plugin.site-whowatch.setActiveLiveId', { liveId: msg.result.liveId });
      }
    }
    return;
  }
  if (method === 'plugin.slot-whowatch.endNow') {
    if (msg.result && msg.result.ok === true && !msg.result.dryRun) {
      slotStatusEl.textContent = '配信枠を終了しました。';
      if (activeLiveIdEl) activeLiveIdEl.value = '';
      if (liveSyncStatusEl) liveSyncStatusEl.textContent = '連携中ライブID: なし';
      call('plugin.site-whowatch.setActiveLiveId', { liveId: '' });
    } else if (msg.result && msg.result.dryRun) {
      slotStatusEl.textContent = '枠終了ドライランOK（shadowモード）。';
    } else {
      slotStatusEl.textContent = '枠終了失敗: ' + ((msg.result && msg.result.error) || 'unknown');
    }
    return;
  }
  if (method === 'plugin.site-whowatch.syncLiveId' || method === 'plugin.slot-whowatch.syncLiveId'
      || method === 'plugin.site-whowatch.setActiveLiveId' || method === 'plugin.slot-whowatch.setActiveLiveId') {
    if (msg.result && msg.result.ok === true) {
      if (activeLiveIdEl) activeLiveIdEl.value = msg.result.liveId || '';
      if (userPathEl && msg.result.userPath) userPathEl.value = msg.result.userPath;
      if (liveSyncStatusEl) {
        liveSyncStatusEl.textContent = msg.result.liveId
          ? ('連携中ライブID: ' + msg.result.liveId + (msg.result.liveUrl ? ' (' + msg.result.liveUrl + ')' : ''))
          : '連携中ライブID: なし';
      }
    } else if (liveSyncStatusEl) {
      liveSyncStatusEl.textContent = 'ライブID連携失敗: ' + ((msg.result && msg.result.error) || 'unknown');
    }
    return;
  }
  if (method === 'plugin.site-whowatch.getStatus') {
    if (msg.result && msg.result.ok === true) {
      if (activeLiveIdEl && msg.result.activeLiveId && !activeLiveIdEl.value) activeLiveIdEl.value = msg.result.activeLiveId;
      if (userPathEl && msg.result.userPath && !userPathEl.value) userPathEl.value = msg.result.userPath;
      if (liveSyncStatusEl && msg.result.activeLiveId) {
        liveSyncStatusEl.textContent = '連携中ライブID: ' + msg.result.activeLiveId + (msg.result.liveUrl ? ' (' + msg.result.liveUrl + ')' : '');
      }
    }
    return;
  }
  if (!msg.result || msg.result.ok !== true) {
    statusMsg.textContent = '操作に失敗しました。';
    return;
  }
  if (method === 'plugin.site-whowatch.openLogin') {
    statusMsg.textContent = 'ふわっちを開きました。Web画面側の「配信する」操作も確認してください。';
    return;
  }
  render(msg.result);
});

call('plugin.site-whowatch.getEncoderPolicy', {});
call('plugin.site-whowatch.getStatus', {});
call('plugin.slot-whowatch.getSlotStatus', {});
