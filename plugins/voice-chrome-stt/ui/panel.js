'use strict';

(function () {
  var ID = 'voice-chrome-stt';
  var $ = function (id) { return document.getElementById(id); };
  var waiting = new Map();
  var seq = 0;

  function call(method, params) {
    seq += 1;
    var id = String(seq);
    return new Promise(function (resolve) {
      waiting.set(id, resolve);
      parent.postMessage(
        { type: 'marust:call', id: id, method: 'plugin.' + ID + '.' + method, params: params || {} },
        location.origin
      );
      setTimeout(function () {
        if (waiting.has(id)) {
          waiting.delete(id);
          resolve({ ok: false, error: 'timeout' });
        }
      }, 15000);
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== location.origin) return;
    var msg = ev.data;
    if (!msg || msg.type !== 'marust:result' || !waiting.has(msg.id)) return;
    var done = waiting.get(msg.id);
    waiting.delete(msg.id);
    done(msg.result || {});
  });

  function setBadge(id, text, cls) {
    var el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'badge' + (cls ? ' ' + cls : '');
  }

  function renderStatus(s) {
    if (!s || !s.ok) return;
    setBadge('badge-mode', 'モード: ' + s.mode, s.mode === 'live' ? 'ok' : 'warn');
    setBadge(
      'badge-server',
      s.server && s.server.listening ? 'サーバー: :' + s.server.port : 'サーバー: 停止',
      s.server && s.server.listening ? 'ok' : ''
    );
    var chromeText = 'Chrome: 未接続';
    var chromeCls = '';
    if (s.chrome && s.chrome.recognizing) {
      chromeText = 'Chrome: 認識中';
      chromeCls = 'ok';
    } else if (s.chrome && s.chrome.connected) {
      chromeText = 'Chrome: 接続済み';
      chromeCls = 'warn';
    }
    setBadge('badge-chrome', chromeText, chromeCls);

    var ync = s.yukacone || {};
    var yncText = 'ゆかコネ: OFF';
    var yncCls = '';
    if (ync.enabled) {
      if (ync.blockedByConflict) {
        yncText = 'ゆかコネ: 競合ブロック';
        yncCls = 'warn';
      } else if (ync.connected) {
        yncText = 'ゆかコネ: 接続 (:' + ync.port + ')';
        yncCls = 'ok';
      } else {
        yncText = 'ゆかコネ: 待機 (:' + ync.port + ')';
        yncCls = 'warn';
      }
    }
    setBadge('badge-ync', yncText, yncCls);

    var banner = $('conflict-banner');
    if (banner) {
      if (ync.conflict && ync.conflict.conflict) {
        banner.textContent = ync.conflict.message;
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    }
  }

  async function refresh() {
    var s = await call('getStatus');
    renderStatus(s);

    var rec = await call('getRecent', { limit: 20 });
    if (rec && rec.ok) {
      $('interim-box').textContent = rec.currentInterim ? '《' + rec.currentInterim + '》' : '待機中...';
      var list = $('final-list');
      list.textContent = '';
      if (!rec.finals || !rec.finals.length) {
        var empty = document.createElement('li');
        empty.className = 'muted';
        empty.textContent = 'まだ認識結果がありません';
        list.appendChild(empty);
      } else {
        rec.finals.forEach(function (item) {
          var li = document.createElement('li');
          var hhmmss = typeof item.receivedAt === 'string' ? item.receivedAt.slice(11, 19) : '';
          li.textContent = (hhmmss ? hhmmss + ' ' : '') + item.text;
          list.appendChild(li);
        });
      }
    }
  }

  async function loadSettings() {
    var r = await call('getSettings');
    if (!r || !r.ok || !r.settings) return;
    var cfg = r.settings;
    var yb = cfg.yukaconeBridge || {};
    $('cfg-lang').value = cfg.lang || 'ja-JP';
    $('cfg-port').value = cfg.port || 18776;
    $('cfg-autostart').checked = Boolean(cfg.autoStart);
    $('cfg-inlet').checked = cfg.forwardToVoiceInlet !== false;
    $('cfg-ync-enabled').checked = Boolean(yb.enabled);
    $('cfg-ync-interim').checked = yb.sendInterim !== false;
    $('cfg-ync-mode').value = yb.portMode === 'fixed' ? 'fixed' : 'auto';
    $('cfg-ync-port').value = yb.fixedPort || 30000;
    $('cfg-chrome-path').value = cfg.chromePath || '';
  }

  $('refresh-btn').addEventListener('click', refresh);
  $('start-btn').addEventListener('click', async function () {
    var r = await call('start');
    $('status-msg').textContent = r && r.ok ? '音声認識を開始しました。' : (r && (r.note || r.error) || '開始に失敗しました。');
    refresh();
  });
  $('stop-btn').addEventListener('click', async function () {
    var r = await call('stop');
    $('status-msg').textContent = r && r.ok ? '音声認識を停止しました。' : '停止に失敗しました。';
    refresh();
  });
  $('restart-chrome-btn').addEventListener('click', async function () {
    var r = await call('restartChrome');
    $('status-msg').textContent = r && r.ok ? '専用 Chrome を立て直しました。' : (r && r.error || '立て直しに失敗しました。');
    refresh();
  });
  $('reconnect-ync-btn').addEventListener('click', async function () {
    var r = await call('reconnectYukacone');
    $('status-msg').textContent = r && r.ok ? 'ゆかコネへ再接続を試行しました。' : (r && r.error || '再接続に失敗しました。');
    refresh();
  });
  $('save-btn').addEventListener('click', async function () {
    var payload = {
      settings: {
        lang: $('cfg-lang').value.trim(),
        port: Number($('cfg-port').value),
        autoStart: $('cfg-autostart').checked,
        forwardToVoiceInlet: $('cfg-inlet').checked,
        chromePath: $('cfg-chrome-path').value.trim(),
        yukaconeBridge: {
          enabled: $('cfg-ync-enabled').checked,
          sendInterim: $('cfg-ync-interim').checked,
          portMode: $('cfg-ync-mode').value,
          fixedPort: Number($('cfg-ync-port').value)
        }
      }
    };
    var r = await call('saveSettings', payload);
    $('save-msg').textContent = r && r.ok ? '保存しました' : (r && r.error ? '失敗: ' + r.error : '保存に失敗しました');
    refresh();
  });

  setInterval(function () {
    if (document.visibilityState === 'visible') refresh();
  }, 2000);

  loadSettings();
  refresh();
})();
