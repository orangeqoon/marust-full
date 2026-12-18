'use strict';

// 対応表エディタ。読む: plugin.scene-title-editor.getEditor / favorites.get
// 書く: plugin.scene-title-editor.saveMapping（全文置換）

var rowsEl = document.getElementById('rows');
var statusEl = document.getElementById('status');
var fileEl = document.getElementById('file-path');
var reloadBtn = document.getElementById('btn-reload');
var addBtn = document.getElementById('btn-add');
var saveBtn = document.getElementById('btn-save');
var titleList = document.getElementById('title-suggestions');
var categoryList = document.getElementById('category-suggestions');

var state = {
  file: '',
  rows: [],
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

function markDirty() {
  state.dirty = true;
  syncSave();
}

function collectRows() {
  var out = [];
  var trs = rowsEl.querySelectorAll('tr');
  for (var i = 0; i < trs.length; i += 1) {
    var tr = trs[i];
    var sceneInput = tr.querySelector('input[data-field="scene"]');
    var titleInput = tr.querySelector('input[data-field="title"]');
    var categoryInput = tr.querySelector('input[data-field="category"]');
    out.push({
      scene: sceneInput ? String(sceneInput.value || '').trim() : '',
      title: titleInput ? String(titleInput.value || '').trim() : '',
      category: categoryInput ? String(categoryInput.value || '').trim() : ''
    });
  }
  return out;
}

function validateRows(rows) {
  var seen = Object.create(null);
  for (var i = 0; i < rows.length; i += 1) {
    var scene = rows[i].scene;
    if (!scene) return 'シーン名が空の行があります（' + (i + 1) + ' 行目）';
    if (seen[scene]) return 'シーン名が重複しています: ' + scene;
    seen[scene] = true;
    if (!rows[i].title && !rows[i].category) {
      // 両方空は削除扱い（保存時に落ちる）ので許可
    }
  }
  return '';
}

function makeRow(row) {
  var tr = document.createElement('tr');

  function cellInput(field, value, listId, max, placeholder) {
    var td = document.createElement('td');
    var input = document.createElement('input');
    input.type = 'text';
    input.setAttribute('data-field', field);
    if (listId) input.setAttribute('list', listId);
    if (max) input.setAttribute('maxlength', String(max));
    if (placeholder) input.placeholder = placeholder;
    input.value = value || '';
    input.addEventListener('input', markDirty);
    td.appendChild(input);
    return td;
  }

  tr.appendChild(cellInput('scene', row.scene, null, 120, 'OBSのシーン名'));
  tr.appendChild(cellInput('title', row.title, 'title-suggestions', 200, '空欄＝題名は変えない'));
  tr.appendChild(cellInput('category', row.category, 'category-suggestions', 100, '空欄＝カテゴリは変えない'));

  var tdDel = document.createElement('td');
  var delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'del-btn';
  delBtn.textContent = '削除';
  delBtn.addEventListener('click', function () {
    tr.parentNode.removeChild(tr);
    markDirty();
  });
  tdDel.appendChild(delBtn);
  tr.appendChild(tdDel);
  return tr;
}

function paintRows() {
  clearNode(rowsEl);
  state.rows.forEach(function (row) {
    rowsEl.appendChild(makeRow(row));
  });
}

function mapToRows(map) {
  var rows = [];
  Object.keys(map || {}).sort(function (a, b) {
    return String(a).localeCompare(String(b), 'ja');
  }).forEach(function (scene) {
    var entry = map[scene] || {};
    rows.push({
      scene: scene,
      title: entry && typeof entry.title === 'string' ? entry.title : '',
      category: entry && typeof entry.category === 'string' ? entry.category : ''
    });
  });
  return rows;
}

function applyEditor(res) {
  if (!res || res.ok !== true) {
    setStatus((res && res.error) ? String(res.error) : '読込に失敗しました');
    return;
  }
  state.file = res.file || '';
  state.rows = mapToRows(res.map || {});
  if (res.favorites) {
    state.favorites.titles = Array.isArray(res.favorites.titles) ? res.favorites.titles : [];
    state.favorites.categories = Array.isArray(res.favorites.categories) ? res.favorites.categories : [];
    fillDatalist(titleList, state.favorites.titles);
    fillDatalist(categoryList, state.favorites.categories);
  }
  state.dirty = false;
  fileEl.textContent = state.file ? ('ファイル: ' + state.file) : 'ファイル未検出（保存時に既定の場所へ書きます）';
  paintRows();
  syncSave();
  setStatus('読み込みました（' + state.rows.length + ' 行）');
  try { window.marust.size(document.body.scrollHeight + 24); } catch (_) {}
}

function loadFavoritesFallback() {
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
  return window.marust.call('plugin.scene-title-editor.getEditor', {})
    .then(applyEditor)
    .then(function () {
      if (!state.favorites.titles.length && !state.favorites.categories.length) return loadFavoritesFallback();
    })
    .catch(function () { setStatus('読込に失敗しました'); });
}

function addRow() {
  rowsEl.appendChild(makeRow({ scene: '', title: '', category: '' }));
  markDirty();
  try { window.marust.size(document.body.scrollHeight + 24); } catch (_) {}
}

function save() {
  if (!writable()) {
    setStatus('この画面では保存できません（ウィンドウの権限を確認）');
    return;
  }
  var rows = collectRows();
  var err = validateRows(rows);
  if (err) {
    setStatus(err);
    return;
  }
  // 両方空の行は送らない（サーバ側でも落ちる）
  var kept = rows.filter(function (r) { return r.title || r.category; });
  // シーン名だけの空行があったらエラーにしたい場合は既に validate でシーン名は必須。両方空は削除扱い。
  var emptyBoth = rows.filter(function (r) { return r.scene && !r.title && !r.category; });
  if (emptyBoth.length) {
    setStatus('題名もカテゴリも空の行があります。削除するか、どちらかを入れてください。');
    return;
  }
  setStatus('保存中…');
  saveBtn.disabled = true;
  window.marust.call('plugin.scene-title-editor.saveMapping', {
    rows: kept,
    file: state.file || undefined
  }).then(function (res) {
    if (!res || res.ok !== true) {
      var msg = res && res.error ? res.error : 'error';
      if (msg === 'duplicate-scene') msg = 'シーン名が重複しています' + (res.scene ? ': ' + res.scene : '');
      if (msg === 'empty-scene') msg = 'シーン名が空です';
      setStatus('保存失敗: ' + msg);
      syncSave();
      return;
    }
    state.file = res.file || state.file;
    state.rows = mapToRows(res.map || {});
    state.dirty = false;
    fileEl.textContent = state.file ? ('ファイル: ' + state.file) : fileEl.textContent;
    paintRows();
    syncSave();
    setStatus('保存しました（' + state.rows.length + ' 行）');
    try { window.marust.toast('対応表を保存しました'); } catch (_) {}
  }).catch(function () {
    setStatus('保存に失敗しました');
    syncSave();
  });
}

reloadBtn.addEventListener('click', function () { reload(); });
addBtn.addEventListener('click', function () { addRow(); });
saveBtn.addEventListener('click', function () { save(); });
if (window.marust && window.marust.onPerm) {
  window.marust.onPerm(function () { syncSave(); });
}
reload();
