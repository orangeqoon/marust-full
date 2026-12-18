'use strict';

(function () {
  function $(id) {
    return document.getElementById(id);
  }

  async function callPlugin(action, params) {
    if (!window.marust || typeof window.marust.call !== 'function') {
      return { ok: false, error: 'marust-api-unavailable' };
    }
    return window.marust.call('plugin.voice-obs-control.' + action, params || {});
  }

  async function refresh() {
    var st = await callPlugin('getState');
    if (st && st.ok) {
      $('badge-mode').textContent = 'mode: ' + st.mode;
      $('badge-mode').className = st.mode === 'live' ? 'badge ok' : 'badge';
      $('badge-count').textContent = 'コマンド: ' + st.commandCount + ' 件';
      var aiText = st.aiLink && st.aiLink.enabled
        ? 'AI返答: ' + (st.aiLink.lastAction || '待機中')
        : 'AI返答: OFF';
      $('badge-ailink').textContent = aiText;
      $('status-msg').textContent = st.loadError ? 'CSV エラー: ' + st.loadError : 'CSV: ' + st.csvPath;
    }

    var lg = await callPlugin('getLogs', { limit: 20 });
    var ul = $('log-list');
    while (ul.firstChild) ul.removeChild(ul.firstChild);
    var items = (lg && lg.logs) || [];
    for (var i = 0; i < items.length; i += 1) {
      var l = items[i];
      var li = document.createElement('li');
      li.textContent = '[' + (l.outcome || '') + '] ' + (l.text || '') + ' — ' + (l.message || '');
      ul.appendChild(li);
    }
  }

  $('btn-refresh').addEventListener('click', refresh);
  $('btn-reload-csv').addEventListener('click', async function () {
    var r = await callPlugin('reloadCsv');
    $('status-msg').textContent = r && r.ok ? 'CSV を再読込しました (' + r.commandCount + ' 件)' : 'CSV 再読込失敗';
    await refresh();
  });
  $('btn-check-ai').addEventListener('click', async function () {
    var r = await callPlugin('checkAiLink');
    $('status-msg').textContent = r && r.ok ? 'AI返答確認完了' : 'AI返答確認失敗';
    await refresh();
  });
  $('btn-preview').addEventListener('click', async function () {
    var text = $('preview-input').value || '';
    var r = await callPlugin('matchPreview', { text: text });
    if (r && r.ok && r.matched && r.match) {
      $('preview-result').textContent =
        '一致 (' + r.match.matchedBy + '): ' + r.match.commandId + ' [' + r.match.phrase + ']';
    } else {
      $('preview-result').textContent = '一致なし';
    }
  });

  refresh();
})();
