'use strict';

const configuredEl = document.getElementById('configured');
const channelEl = document.getElementById('channel');
const resultEl = document.getElementById('result');
const atEl = document.getElementById('at');
const stateEl = document.getElementById('recovery-state');

const RESULT = { ok: '成功', ng: '失敗', none: 'なし' };
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

let seq = 0;
let pending = '';
let panelActive = true;
const actionRequests = new Set();

function call() {
  seq += 1;
  pending = String(seq);
  parent.postMessage({
    type: 'marust:call',
    id: pending,
    method: 'plugin.site-vk.getStatus',
    params: {}
  }, location.origin);
}

function show(result) {
  const configured = result && result.configured === true;
  configuredEl.textContent = configured ? 'あり' : 'なし';
  channelEl.textContent = result && result.channelUrl ? result.channelUrl : '-';
  const code = result && result.lastResult;
  resultEl.textContent = RESULT[code] || '-';
  resultEl.className = code === 'ng' ? 'is-bad' : '';
  const at = result && result.lastAt;
  atEl.textContent = typeof at === 'string' && TIME_RE.test(at) ? at : '-';
  if (!configured) {
    stateEl.textContent = '認証情報がありません。live.vkvideo.ru へログインし、Marust 拡張で同期してください。';
  } else if (result.mode !== 'live') {
    stateEl.textContent = '題名更新が無効（' + (result.mode || 'legacy') + '）です。設定から有効化してください。';
  } else if (code === 'ng' && result.lastError === 'unauthorized') {
    stateEl.textContent = '認証が切れています。live.vkvideo.ru へ再ログインして拡張で同期してください。';
  } else {
    stateEl.textContent = '連携準備完了';
  }
}

document.getElementById('refresh').addEventListener('click', call);
document.getElementById('open-login').addEventListener('click', () => {
  const key = 'vk-action-' + (++seq);
  actionRequests.add(key);
  parent.postMessage({
    type: 'marust:call',
    id: key,
    method: 'plugin.site-vk.openLogin',
    params: {}
  }, location.origin);
});

window.addEventListener('message', (event) => {
  if (event.source !== parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || msg.type !== 'marust:result') return;
  if (actionRequests.delete(String(msg.id))) {
    if (!msg.result || !msg.result.ok) {
      stateEl.textContent = '操作できませんでした。VK 機能と書き込み権限を確認してください。';
    } else {
      stateEl.textContent = '開いた画面でログインしてください。';
    }
    return;
  }
  if (String(msg.id) !== pending) return;
  if (!msg.result || msg.result.ok !== true) {
    resultEl.textContent = '失敗';
    resultEl.className = 'is-bad';
    return;
  }
  show(msg.result);
});

call();
window.addEventListener('message', (event) => {
  if (event.source !== parent) return;
  const msg = event && event.data;
  if (!msg || msg.type !== 'marust:panel-activity') return;
  panelActive = msg.active !== false;
  if (panelActive) call();
});
setInterval(() => { if (panelActive && !document.hidden) call(); }, 15000);
