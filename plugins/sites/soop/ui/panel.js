'use strict';

const configuredEl = document.getElementById('configured');
const resultEl = document.getElementById('result');
const atEl = document.getElementById('at');

const RESULT = { ok: '成功', ng: '失敗', none: 'なし' };
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

let seq = 0;
let pending = '';
let panelActive = true;
const actionRequests = new Set();

function call(refresh) {
  seq += 1;
  pending = String(seq);
  parent.postMessage({
    type: 'marust:call',
    id: pending,
    method: 'plugin.site-soop.getStatus',
    params: { refresh: refresh === true }
  }, location.origin);
}

function show(result) {
  configuredEl.textContent = result && result.configured === true ? 'あり' : 'なし';
  const code = result && result.lastResult;
  resultEl.textContent = RESULT[code] || '-';
  resultEl.className = code === 'ng' ? 'is-bad' : '';
  const at = result && result.lastAt;
  atEl.textContent = typeof at === 'string' && TIME_RE.test(at) ? at : '-';
  const recovery = result && result.recovery || {};
  const labels = {ready:'連携準備完了',retrying:'通信復旧を待って自動再試行中',sending:'最新の題名を送信中', 'needs-login':'SOOPへ再ログインして拡張で同期してください', 'needs-sync':'配信管理画面で題名を一度保存し、拡張で同期してください',paused:'題名更新が無効です'};
  document.getElementById('recovery-state').textContent = result && result.need === 'config' ? '題名保存の同期情報がありません。下の手順で初回同期してください。' : (result && result.need === 'cookies' ? 'ログイン情報がありません。SOOPへログインして同期してください。' : (labels[recovery.state] || '連携状態を確認中'));
}

document.getElementById('refresh').addEventListener('click', () => call(true));
['dashboard','reconnect'].forEach((id) => document.getElementById(id).addEventListener('click', () => {
  const key = 'soop-action-'+(++seq); actionRequests.add(key);
  parent.postMessage({type:'marust:call',id:key,method:'plugin.site-soop.'+(id==='dashboard'?'openDashboard':'reconnect'),params:{}},location.origin);
  document.getElementById('recovery-state').textContent=id==='dashboard'?'開いた配信管理画面でログインと題名の保存を行ってください。':'再接続を受け付けました。状態は自動更新されます。';
}));

window.addEventListener('message', (event) => {
  if (event.source !== parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type !== 'marust:result') return;
  if (actionRequests.delete(String(msg.id))) {
    if (!msg.result || !msg.result.ok) document.getElementById('recovery-state').textContent='操作できませんでした。SOOP機能と書き込み権限を確認してください。';
    else call(true);
    return;
  }
  if (String(msg.id) !== pending) return;
  const result = msg.result;
  if (!result || result.ok !== true) {
    resultEl.textContent = '失敗';
    resultEl.className = 'is-bad';
    return;
  }
  show(result);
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
