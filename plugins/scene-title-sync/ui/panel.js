'use strict';

// OBS シーン ↔ 題名・カテゴリ対応表。読む: plugin.scene-title-sync.getEditor / favorites.get
// 書く: plugin.scene-title-sync.saveMapping。題名・カテゴリは空欄可（片方だけでも保存）。

var rowsEl = document.getElementById('rows');
var statusEl = document.getElementById('status');
var fileEl = document.getElementById('file-path');
var reloadBtn = document.getElementById('btn-reload');
var saveBtn = document.getElementById('btn-save');
var titleList = document.getElementById('title-suggestions');
var categoryList = document.getElementById('category-suggestions');

var state = {
  file: '',
  map: {},
  scenes: [],
  current: '',
  favorites: { titles: [], categories: [] },
  dirty: false
};

function setStatus(text) {
  statusEl.textContent = text || '';
}

function writable() {
  return window.marust && window.marust.can && window.marust.can().write === true;
}

function syncSave() {
  saveBtn.disabled = !writable() || !state.dirty;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function fillDatalist(listEl, items) {
  clearNode(listEl);
  (items || []).forEach(function (text) {
    if (!text) return;
    var opt = document.createElement('option');
    opt.value = text;
    listEl.appendChild(opt);
  });
}

function collectEntries() {
  var entries = {};
  var blocks = rowsEl.querySelectorAll('.row');
  for (let i = 0; i < blocks.length; i += 1) {
    var row = blocks[i];
    var scene = row.getAttribute('data-scene') || '';
    if (!scene) continue;
    var titleInput = row.querySelector('input[data-field="title"]');
    var categoryInput = row.querySelector('input[data-field="category"]');
    var title = titleInput ? String(titleInput.value || '').trim() : '';
    var category = categoryInput ? String(categoryInput.value || '').trim() : '';
    if (!title && !category) {
      entries[scene] = null;
    } else {
      var obj = {};
      if (title) obj.title = title;
      if (category) obj.category = category;
      entries[scene] = obj;
    }
  }
  return entries;
}

function markDirty() {
  state.dirty = true;
  syncSave();
}

function paintRows() {
  clearNode(rowsEl);
  var scenes = state.scenes.slice();
  Object.keys(state.map || {}).forEach(function (k) {
    if (scenes.indexOf(k) === -1) scenes.push(k);
  });
  scenes.sort(function (a, b) {
    return String(a).localeCompare(String(b), 'ja');
  });
  if (!scenes.length) {
    var empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'シーンがありません。OBS の接続（obs.websocket）を確認するか、対応表に行を足してください。';
    rowsEl.appendChild(empty);
    return;
  }
  scenes.forEach(function (scene) {
    var entry = state.map && state.map[scene] ? state.map[scene] : {};
    var row = document.createElement('div');
    row.className = 'row' + (scene === state.current ? ' is-current' : '');
    row.setAttribute('data-scene', scene);

    var name = document.createElement('div');
    name.className = 'scene-name';
    name.textContent = scene + (scene === state.current ? '（番組中）' : '');
    row.appendChild(name);

    var titleLabel = document.createElement('label');
    titleLabel.textContent = '題名（空欄可）';
    var titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.setAttribute('data-field', 'title');
    titleInput.setAttribute('list', 'title-suggestions');
    titleInput.setAttribute('maxlength', '200');
    titleInput.placeholder = '空欄＝題名は変えない';
    titleInput.value = entry && typeof entry.title === 'string' ? entry.title : '';
    titleInput.addEventListener('input', markDirty);
    titleLabel.appendChild(titleInput);
    row.appendChild(titleLabel);

    var catLabel = document.createElement('label');
    catLabel.textContent = 'カテゴリ（空欄可）';
    var catInput = document.createElement('input');
    catInput.type = 'text';
    catInput.setAttribute('data-field', 'category');
    catInput.setAttribute('list', 'category-suggestions');
    catInput.setAttribute('maxlength', '100');
    catInput.placeholder = '空欄＝カテゴリは変えない';
    catInput.value = entry && typeof entry.category === 'string' ? entry.category : '';
    catInput.addEventListener('input', markDirty);
    catLabel.appendChild(catInput);
    row.appendChild(catLabel);

    var clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'clear-btn';
    clearBtn.textContent = '行を空に';
    clearBtn.addEventListener('click', function () {
      titleInput.value = '';
      catInput.value = '';
      markDirty();
    });
    row.appendChild(clearBtn);

    rowsEl.appendChild(row);
  });
}

function applyEditor(res) {
  if (!res || res.ok !== true) {
    setStatus((res && res.error) ? String(res.error) : '読込に失敗しました');
    return;
  }
  state.file = res.file || '';
  state.map = res.map && typeof res.map === 'object' ? res.map : {};
  state.scenes = Array.isArray(res.scenes) ? res.scenes.slice() : [];
  state.current = res.currentProgramSceneName || '';
  state.dirty = false;
  fileEl.textContent = state.file ? ('ファイル: ' + state.file) : 'ファイル未検出（保存時に既定の場所へ書きます）';
  paintRows();
  syncSave();
  setStatus('読み込みました');
  try { window.marust.size(document.body.scrollHeight + 24); } catch (_) {}
}

function loadFavorites() {
  return window.marust.call('favorites.get', {}).then(function (res) {
    if (!res || res.ok === false) return;
    state.favorites.titles = Array.isArray(res.titles) ? res.titles : [];
    state.favorites.categories = Array.isArray(res.categories) ? res.categories : [];
    fillDatalist(titleList, state.favorites.titles);
    fillDatalist(categoryList, state.favorites.categories);
  }).catch(function () {});
}

function reload() {
  setStatus('読み込み中…');
  return window.marust.call('plugin.scene-title-sync.getEditor', {})
    .then(applyEditor)
    .then(loadFavorites)
    .catch(function () { setStatus('読込に失敗しました'); });
}

function save() {
  if (!writable()) {
    setStatus('この画面では保存できません（ウィンドウの権限を確認）');
    return;
  }
  var entries = collectEntries();
  setStatus('保存中…');
  saveBtn.disabled = true;
  window.marust.call('plugin.scene-title-sync.saveMapping', {
    entries: entries,
    file: state.file || undefined
  }).then(function (res) {
    if (!res || res.ok !== true) {
      setStatus('保存失敗: ' + (res && res.error ? res.error : 'error'));
      syncSave();
      return;
    }
    state.map = res.map || {};
    state.file = res.file || state.file;
    state.dirty = false;
    fileEl.textContent = state.file ? ('ファイル: ' + state.file) : fileEl.textContent;
    paintRows();
    syncSave();
    setStatus('保存しました');
    try { window.marust.toast('対応表を保存しました'); } catch (_) {}
  }).catch(function () {
    setStatus('保存に失敗しました');
    syncSave();
  });
}

reloadBtn.addEventListener('click', function () { reload(); });
saveBtn.addEventListener('click', function () { save(); });

if (window.marust && window.marust.onPerm) {
  window.marust.onPerm(function () { syncSave(); });
}

reload();
