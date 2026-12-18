'use strict';

(function () {
  var curSceneEl = document.getElementById('cur-scene');
  var curTargetEl = document.getElementById('cur-target');
  var curLastEl = document.getElementById('cur-last');
  var enabledEl = document.getElementById('cfg-enabled');
  var destListEl = document.getElementById('cfg-destinations');
  var sleepScenesEl = document.getElementById('cfg-sleep-scenes');
  var requireOtherEl = document.getElementById('cfg-require-other-live');
  var reloadBtn = document.getElementById('btn-reload');
  var syncBtn = document.getElementById('btn-sync');
  var saveBtn = document.getElementById('btn-save');
  var statusEl = document.getElementById('status');
  var historyEl = document.getElementById('history-list');

  function setStatus(text) {
    statusEl.textContent = text || '';
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fillDestinations(list, selectedIds) {
    clearNode(destListEl);
    var items = Array.isArray(list) ? list : [];
    var selected = Array.isArray(selectedIds) ? selectedIds : ['vk-main', 'rumble-main'];
    var seen = new Set();

    function addRow(id, labelText, checked) {
      var row = document.createElement('div');
      row.className = 'check-row';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = id;
      cb.id = 'dest-cb-' + id;
      cb.checked = checked;
      var lbl = document.createElement('label');
      lbl.htmlFor = cb.id;
      lbl.textContent = labelText;
      row.appendChild(cb);
      row.appendChild(lbl);
      destListEl.appendChild(row);
    }

    items.forEach(function (d) {
      if (!d || !d.id) return;
      seen.add(d.id);
      var label = d.id + (d.site ? ' (' + d.site + ')' : '') + ' [' + (d.status || 'unknown') + ']';
      addRow(d.id, label, selected.indexOf(d.id) !== -1);
    });
    selected.forEach(function (id) {
      if (id && !seen.has(id)) {
        addRow(id, id + ' (未登録)', true);
      }
    });
  }

  function selectedDestinationIds() {
    var boxes = destListEl.querySelectorAll('input[type="checkbox"]:checked');
    var ids = [];
    for (var i = 0; i < boxes.length; i += 1) {
      if (boxes[i].value) ids.push(boxes[i].value);
    }
    return ids;
  }

  function renderHistory(history) {
    clearNode(historyEl);
    (Array.isArray(history) ? history : []).forEach(function (item) {
      var li = document.createElement('li');
      var time = item.at ? item.at.replace('T', ' ').slice(0, 19) : '';
      li.textContent = '[' + time + '] (' + (item.trigger || '-') + ') ' + (item.scene || '-') + ' -> ' + (item.action || '-') + (item.reason ? ': ' + item.reason : '');
      historyEl.appendChild(li);
    });
  }

  function applyState(res) {
    if (!res || res.ok !== true) {
      setStatus('状態の取得に失敗しました');
      return;
    }
    var cfg = res.config || {};
    var selectedIds = Array.isArray(cfg.destinationIds) && cfg.destinationIds.length
      ? cfg.destinationIds
      : (cfg.destinationId ? [cfg.destinationId] : ['vk-main', 'rumble-main']);
    curSceneEl.textContent = res.currentScene || '(未取得 / OBS未接続)';
    curTargetEl.textContent = res.targetStatus || selectedIds.join(', ');
    curLastEl.textContent = (res.lastAction || 'none') + (res.lastReason ? ' — ' + res.lastReason : '');

    enabledEl.checked = cfg.enabled !== false;
    requireOtherEl.checked = cfg.requireOtherLiveForStart !== false;
    sleepScenesEl.value = Array.isArray(cfg.sleepScenes) ? cfg.sleepScenes.join('\n') : '寝る';
    fillDestinations(res.destinations, selectedIds);
    renderHistory(res.history);
  }

  async function refresh() {
    setStatus('読込中...');
    var res = await window.marust.call('plugin.scene-stream-gate.getStatus', {});
    applyState(res);
    setStatus('');
  }

  async function save() {
    setStatus('保存中...');
    var selectedIds = selectedDestinationIds();
    var payload = {
      enabled: enabledEl.checked,
      destinationIds: selectedIds,
      destinationId: selectedIds[0] || 'vk-main',
      sleepScenes: sleepScenesEl.value,
      requireOtherLiveForStart: requireOtherEl.checked
    };
    var res = await window.marust.call('plugin.scene-stream-gate.saveConfig', payload);
    if (res && res.ok === true) {
      setStatus('保存しました');
      await refresh();
    } else {
      setStatus('保存に失敗しました');
    }
  }

  async function syncNow() {
    setStatus('判定中...');
    var res = await window.marust.call('plugin.scene-stream-gate.syncNow', {});
    if (res && res.ok === true) {
      await refresh();
      setStatus('判定を実行しました');
    } else {
      setStatus('判定に失敗しました');
    }
  }

  reloadBtn.addEventListener('click', refresh);
  saveBtn.addEventListener('click', save);
  syncBtn.addEventListener('click', syncNow);

  refresh();
})();
