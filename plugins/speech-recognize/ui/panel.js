'use strict';

// パネルは本体へ postMessage で頼む（直接つながない）。文字は textContent だけで出す。秘密は扱わない。
const ID = 'speech-recognize';
const CODE_RE = /^[a-z0-9-]{1,40}$/;
const $ = (id) => document.getElementById(id);
const waiting = new Map();
let seq = 0;

const ENGINE_WORDS = {
  running: '聞いています',
  idle: '止まっています',
  'engine-not-configured': '認識ソフトが未設定です（下の設定に入れてください）',
  'engine-exited': '認識ソフトが止まりました',
  'engine-error': '認識ソフトを起こせませんでした'
};
const ERROR_WORDS = {
  'mode-legacy': '丸ストでこのプラグインを「使う」にしてください',
  'engine-not-configured': '認識ソフトが未設定です',
  'command-not-absolute': '場所は絶対パスで入れてください',
  'command-bad-extension': '.exe のファイルを選んでください',
  'command-not-found': 'そのファイルが見つかりません',
  'args-invalid': '引数の形が正しくありません',
  'engine-running': '先に聞き取りを止めてください',
  'not-found': '提案が見つかりません（取り消し済みか、時間切れ）',
  forbidden: 'この画面には書き込みの許可がありません'
};

function call(method, params) {
  seq += 1;
  const id = String(seq);
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    parent.postMessage({ type: 'marust:call', id: id, method: 'plugin.' + ID + '.' + method, params: params || {} }, location.origin);
    setTimeout(() => { if (waiting.has(id)) { waiting.delete(id); resolve({ ok: false, error: 'timeout' }); } }, 15000);
  });
}

window.addEventListener('message', (ev) => {
  if (ev.origin !== location.origin) return;
  const msg = ev.data;
  if (!msg || msg.type !== 'marust:result' || !waiting.has(msg.id)) return;
  const done = waiting.get(msg.id);
  waiting.delete(msg.id);
  done(msg.result || {});
});

function say(text) { $('msg').textContent = text || ''; }
function why(r) { const c = r && CODE_RE.test(r.error || '') ? r.error : ''; return ERROR_WORDS[c] || (c ? '失敗: ' + c : '失敗しました'); }

function li(text, cls) { const el = document.createElement('li'); el.textContent = text; if (cls) el.className = cls; return el; }

function showNext(r) {
  const box = $('next');
  if (!r || !r.next) { box.hidden = true; box.textContent = ''; return; }
  const args = Array.isArray(r.next.cliArgs) ? r.next.cliArgs : [];
  box.textContent = '次の手順（このプラグインは実行しません。丸ストの承認と確認を通ります）:\nnode cli/marust.js ' + args.map((a, i) => (i === 2 ? "'" + a + "'" : a)).join(' ');
  box.hidden = false;
}

async function refresh() {
  const s = await call('getStatus');
  if (s && s.ok) {
    $('mode').textContent = s.mode === 'live' ? '使っています' : (s.mode === 'shadow' ? '試しに動かしています' : '使っていません（丸ストの画面で「使う」にすると聞き取りを始められます）');
    const st = s.engine && s.engine.state;
    $('engine').textContent = ENGINE_WORDS[st] || '-';
  }
  const p = await call('listPending');
  const ul = $('pending');
  ul.textContent = '';
  if (!p || !p.ok || !p.pending.length) ul.appendChild(li('ありません', 'muted'));
  else p.pending.forEach((item) => {
    const row = li(item.label + '（「' + item.sourceText + '」から）');
    const ok = document.createElement('button'); ok.type = 'button'; ok.textContent = '確定';
    ok.addEventListener('click', async () => { const r = await call('confirm', { id: item.id }); showNext(r); say(r.ok ? '確定しました。下の手順で送ってください' : why(r)); refresh(); });
    const no = document.createElement('button'); no.type = 'button'; no.textContent = '取り消し';
    no.addEventListener('click', async () => { const r = await call('cancel', { id: item.id }); say(r.ok ? '取り消しました' : why(r)); refresh(); });
    row.appendChild(document.createTextNode(' ')); row.appendChild(ok); row.appendChild(no);
    ul.appendChild(row);
  });
  const t = await call('getLast', { n: 20 });
  const tl = $('texts');
  tl.textContent = '';
  if (!t || !t.ok || !t.texts.length) tl.appendChild(li('まだありません', 'muted'));
  else t.texts.forEach((row) => tl.appendChild(li(row.at.slice(11, 19) + ' ' + row.text + (row.intent && row.intent !== 'unknown' ? '  → ' + row.intent : ''))));
}

async function loadSettings() {
  const r = await call('getSettings');
  if (!r || !r.ok) return;
  $('cmd').value = r.engine.command || '';
  $('args').value = (r.engine.args || []).join('\n');
}

$('start').addEventListener('click', async () => { const r = await call('start'); say(r.ok ? '聞き取りを始めました' : why(r)); refresh(); });
$('stop').addEventListener('click', async () => { const r = await call('stop'); say(r.ok ? '止めました' : why(r)); refresh(); });
$('refresh').addEventListener('click', refresh);
$('tryBtn').addEventListener('click', async () => {
  const text = $('tryText').value;
  const r = await call('push', { text: text });
  say(r.ok ? (r.note || '受け取りました') : why(r));
  refresh();
});
$('save').addEventListener('click', async () => {
  const args = $('args').value.split(/\r?\n/).map((a) => a.trim()).filter(Boolean);
  const r = await call('setSettings', { engine: { command: $('cmd').value.trim(), args: args } });
  $('saveMsg').textContent = r.ok ? '保存しました' : why(r);
  refresh();
});

// 表示中だけ、15 秒ごとに読み直す（読むだけ）
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 15000);
refresh();
loadSettings();
