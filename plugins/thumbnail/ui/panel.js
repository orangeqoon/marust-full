'use strict';
(function () {
  var SITES = ['youtube', 'niconico', 'fc2', 'twitcasting', 'vk', 'whowatch'];
  var CHUNK_BYTES = 192 * 1024;
  var MAX_CHUNK_BASE64 = 256 * 1024;
  var fileInput = document.getElementById('file');
  var drop = document.getElementById('drop');
  var status = document.getElementById('status');
  var preview = document.getElementById('preview');
  var send = document.getElementById('send');
  var checkButton = document.getElementById('check');
  var screenshot = document.getElementById('screenshot');
  var modeState = document.getElementById('mode-state');
  var modeDetail = document.getElementById('mode-detail');
  var sourceInfo = document.getElementById('source-info');
  var transformInfo = document.getElementById('transform-info');
  var watcherState = document.getElementById('watcher-state');
  var pendingInfo = document.getElementById('pending');
  var jobsList = document.getElementById('jobs');
  var selected = { file: null, filePath: '', jobId: '', origin: '', state: '', previewReady: false };
  var currentMode = 'legacy';
  var applying = false;
  var importing = false;
  var statusRequest = null;
  var settingsTouched = false;
  var settingsLoaded = false;
  var settingsSaveSequence = 0;
  var selectionGeneration = 0;
  var previewGeneration = 0;
  var lastPendingFile = '';
  var pollTimer = null;
  var panelActive = true;
  var contextMenuBusy = false;
  function renderContextMenu(value) {
    var el = get('context-menu-state');
    var labels = { installed: '登録済み（緑のアイコン付き）', uninstalled: '登録解除済み', missing: '登録がありません', invalid: '修復が必要です', unknown: '未確認', error: '登録処理に失敗しました' };
    if (el) el.textContent = contextMenuBusy ? '登録処理中…' : ((labels[value && value.state] || '未確認') + (value && value.error ? '：' + value.error : ''));
  }
  function changeContextMenu(method, params) {
    if (contextMenuBusy) return Promise.resolve();
    contextMenuBusy = true;
    ['context-menu-enabled', 'context-menu-repair'].forEach(function(id){if(get(id))get(id).disabled=true;});
    renderContextMenu(null);
    return call(method, params).then(function(result){
      if (result && typeof result.enabled === 'boolean' && get('context-menu-enabled')) get('context-menu-enabled').checked = result.enabled;
      return result;
    }, function(){return {state:'error',error:'request-failed'};}).then(function(result){
      contextMenuBusy=false;
      ['context-menu-enabled', 'context-menu-repair'].forEach(function(id){if(get(id))get(id).disabled=false;});
      renderContextMenu(result);return result;
    });
  }
  function notePanelState() { document.dispatchEvent(new Event('marust:panel-state-publish')); }
  var saveQueue = Promise.resolve({ ok: true });
  var savedSettingsKey = '';

  function get(id) { return document.getElementById(id); }
  function call(method, params) {
    if (!window.thumbnailBridge || typeof window.thumbnailBridge.call !== 'function') return Promise.reject(new Error('bridge-unavailable'));
    return window.thumbnailBridge.call(method, params || {});
  }
  function text(value) { return typeof value === 'string' ? value : ''; }
  function errorText(result, fallback) { return result && result.error ? String(result.error) : (fallback || 'unknown'); }
  function site() {
    var chosen = sites();
    return chosen.length ? chosen[0] : '';
  }
  function sites() {
    return Array.prototype.map.call(document.querySelectorAll('.site-choice:checked'), function (el) { return el.value; });
  }
  function immediate() { var input = get('immediate'); return !!(input && input.checked); }
  function clipboardEnabled() { var input = get('clipboard-enabled'); return !!(input && input.checked); }
  function targetFor(siteName) {
    var select = get('video-' + siteName);
    var idInput = get('video-id-' + siteName);
    var mode = select && select.value === 'explicit' ? 'explicit' : 'live';
    return { video: mode, videoId: mode === 'explicit' && idInput ? idInput.value.trim() : '' };
  }
  function targets() {
    var result = {};
    SITES.forEach(function (siteName) { result[siteName] = targetFor(siteName); });
    return result;
  }
  function preferencesPayload() {
    return { sites: sites(), immediate: immediate(), clipboardEnabled: clipboardEnabled(), targets: targets() };
  }
  function modeText(mode) { return mode === 'live' ? '本番送信' : (mode === 'shadow' ? '確認用（送信なし）' : '停止中'); }
  function applyMode(result) {
    currentMode = result && result.ok !== false && typeof result.mode === 'string' ? result.mode : 'legacy';
    if (modeState) { modeState.textContent = modeText(currentMode); modeState.className = 'mode-' + currentMode; }
    if (modeDetail) {
      modeDetail.textContent = currentMode === 'live' ? (result && result.configured === false ? '認証情報がありません。' : '保存設定に従って送信します。') : (currentMode === 'shadow' ? '画像確認とジョブ表示だけできます。' : '画面またはCLIでthumbnailを有効にしてください。');
    }
    updateButtons();
  }
  function show(message) { if (status) status.textContent = message; }
  function showResult(result) { show(result && result.ok ? (result.state ? 'ジョブを受付しました: ' + result.state : '処理を受付しました。') : '失敗: ' + errorText(result)); }
  function setTargetVisibility(siteName) {
    var select = get('video-' + siteName);
    var row = get('video-id-' + siteName + '-row');
    if (row) row.hidden = !select || select.value !== 'explicit';
  }
  function targetFromSaved(saved, siteName) {
    var all = saved && saved.targets;
    if (Array.isArray(all)) {
      var row = all.find(function (item) { return item && item.site === siteName; });
      return row || {};
    }
    return all && typeof all === 'object' && all[siteName] ? all[siteName] : {};
  }
  function applySettings(saved) {
    if (!saved || typeof saved !== 'object') return;
    var dirty = false;
    function preserved(el) { var yes = !!(el && window.marustPanelFieldDirty && window.marustPanelFieldDirty(el)); dirty = dirty || yes; return yes; }
    var savedSites = Array.isArray(saved.sites) ? saved.sites : [];
    Array.prototype.forEach.call(document.querySelectorAll('.site-choice'), function (el) { if (!preserved(el)) el.checked = savedSites.indexOf(el.value) !== -1; });
    var immediateInput = get('immediate'); if (immediateInput && !preserved(immediateInput)) immediateInput.checked = saved.immediate === true;
    var clipboardInput = get('clipboard-enabled'); if (clipboardInput && !preserved(clipboardInput)) clipboardInput.checked = saved.clipboardEnabled === true;
    var contextInput = get('context-menu-enabled'); if (contextInput) contextInput.checked = saved.contextMenuEnabled === true;
    SITES.forEach(function (siteName) {
      var target = targetFromSaved(saved, siteName);
      var select = get('video-' + siteName);
      var idInput = get('video-id-' + siteName);
      if (select && !preserved(select)) select.value = target.video === 'explicit' ? 'explicit' : 'live';
      if (idInput && !preserved(idInput)) idInput.value = text(target.videoId || target.id);
      setTargetVisibility(siteName);
    });
    settingsLoaded = true;
    savedSettingsKey = dirty ? '' : JSON.stringify(preferencesPayload());
    updateButtons();
  }
  function savePreferences() {
    var sequence = ++settingsSaveSequence;
    var payload = preferencesPayload();
    settingsTouched = true;
    var run = saveQueue.then(function () { return call('thumbnail.preferences', payload); }).then(function (result) {
      if (sequence !== settingsSaveSequence) return result;
      if (!result || result.ok === false) { show('設定保存に失敗しました: ' + errorText(result)); return result; }
      settingsTouched = false;
      savedSettingsKey = JSON.stringify(payload);
      if (window.marustPanelReleaseFields && JSON.stringify(preferencesPayload()) === savedSettingsKey) {
        window.marustPanelReleaseFields(Array.prototype.slice.call(document.querySelectorAll('.site-choice')).concat(['immediate', 'clipboard-enabled', 'video-youtube', 'video-id-youtube', 'video-niconico', 'video-id-niconico'].map(get).filter(Boolean)));
      }
      updateButtons();
      return result;
    }).catch(function (err) { if (sequence === settingsSaveSequence) show('設定保存に失敗しました: ' + errorText({ error: err && err.message }, 'network')); return { ok: false, error: 'settings-save-failed' }; });
    saveQueue = run;
    return run;
  }
  function requireSavedSettings() {
    return saveQueue.then(function () {
      if (!settingsTouched && savedSettingsKey === JSON.stringify(preferencesPayload())) return { ok: true };
      return savePreferences();
    }).then(function (result) {
      if (!result || result.ok === false || settingsTouched || savedSettingsKey !== JSON.stringify(preferencesPayload())) return { ok: false, error: 'settings-save-failed' };
      return result;
    });
  }
  function markSettingsChanged() {
    settingsTouched = true;
    savePreferences();
    updateButtons();
  }
  function resetPreview() {
    previewGeneration += 1;
    if (preview) { preview.hidden = true; preview.src = ''; }
    if (sourceInfo) sourceInfo.textContent = '';
    if (transformInfo) transformInfo.textContent = '';
    selected.previewReady = false;
    updateButtons();
  }
  function updateButtons() {
    notePanelState();
    var hasImage = !!selected.filePath;
    var hasSites = sites().length > 0;
    var busy = importing || applying;
    var pendingManual = selected.origin === 'pending' && !!selected.jobId;
    var jobLocked = !!selected.jobId && !!selected.state && selected.state !== 'pending';
    if (checkButton) checkButton.disabled = busy || !hasImage || !hasSites;
    if (screenshot) screenshot.disabled = busy;
    if (send) send.disabled = busy || settingsTouched || !settingsLoaded || currentMode !== 'live' || (immediate() && !pendingManual) || jobLocked || !hasImage || !hasSites || !selected.previewReady;
  }
  function currentSelection(generation, previewGenerationAtStart, filePath) {
    return generation === selectionGeneration && previewGenerationAtStart === previewGeneration && selected.filePath === filePath;
  }
  function setSelection(filePath, fileObject, jobId, origin) {
    selected.file = fileObject || null;
    selected.filePath = text(filePath);
    selected.jobId = text(jobId);
    selected.origin = origin || 'local';
    selected.state = '';
    selected.previewReady = false;
    selected.acceptance = 'none'; selected.acceptanceError = '';
    resetPreview();
  }
  function readBase64(blob) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader !== 'function') { reject(new Error('filereader-unavailable')); return; }
      var reader = new FileReader();
      reader.onload = function () {
        var value = reader.result;
        if (typeof value === 'string') {
          var comma = value.indexOf(',');
          var data = comma >= 0 ? value.slice(comma + 1) : value;
          if (data.length > MAX_CHUNK_BASE64) { reject(new Error('chunk-too-large')); return; }
          resolve(data);
          return;
        }
        if (value && typeof value.byteLength === 'number' && typeof btoa === 'function') {
          var bytes = new Uint8Array(value); var binary = '';
          for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
          var encoded = btoa(binary);
          if (encoded.length > MAX_CHUNK_BASE64) { reject(new Error('chunk-too-large')); return; }
          resolve(encoded);
          return;
        }
        reject(new Error('invalid-file-data'));
      };
      reader.onerror = function () { reject(new Error('file-read-failed')); };
      reader.onabort = function () { reject(new Error('file-read-aborted')); };
      try { reader.readAsDataURL(blob); } catch (err) { reject(err); }
    });
  }
  function importFile(fileObject) {
    if (!fileObject || typeof fileObject.slice !== 'function') return Promise.reject(new Error('file-required'));
    var bytes = Number(fileObject.size);
    if (!Number.isFinite(bytes) || bytes < 0) bytes = 0;
    var name = text(fileObject.name) || 'thumbnail-image';
    return call('thumbnail.importBegin', { name: name, bytes: bytes }).then(function (begin) {
      if (!begin || begin.ok === false || !begin.importId) throw new Error(errorText(begin, 'import-begin-failed'));
      var importId = begin.importId;
      var count = Math.ceil(bytes / CHUNK_BYTES);
      function sendChunk(index) {
        if (index >= count) return call('thumbnail.importCommit', { importId: importId }).then(function (commit) {
          if (!commit || commit.ok === false || !commit.file) throw new Error(errorText(commit, 'import-commit-failed'));
          return commit;
        });
        var start = index * CHUNK_BYTES;
        return readBase64(fileObject.slice(start, Math.min(bytes, start + CHUNK_BYTES))).then(function (data) {
          return call('thumbnail.importChunk', { importId: importId, index: index, data: data });
        }).then(function (chunk) {
          if (chunk && chunk.ok === false) throw new Error(errorText(chunk, 'import-chunk-failed'));
          return sendChunk(index + 1);
        });
      }
      return sendChunk(0);
    });
  }
  function acceptImmediately(filePath, generation) {
    selected.acceptance = 'pending';
    return requireSavedSettings().then(function (saved) {
      if (!saved.ok || generation !== selectionGeneration) return { ok: false, error: saved.error || 'selection-changed' };
      return call('thumbnail.captureReady', { file: filePath });
    }).then(function (result) {
      if (generation !== selectionGeneration) return result;
      if (!result || result.ok === false) { selected.acceptance = 'failed'; selected.acceptanceError = errorText(result); show('即時反映の受付に失敗しました: ' + errorText(result)); return result; }
      selected.acceptance = 'accepted';
      selected.jobId = text(result.jobId);
      selected.state = text(result.state);
      show(result.state ? '即時反映を受付しました: ' + result.state : '即時反映を受付しました。');
      refreshStatus();
      updateButtons();
      return result;
    }).catch(function (err) { if (generation === selectionGeneration) { selected.acceptance = 'failed'; selected.acceptanceError = 'capture-ready-failed'; show('即時反映の受付に失敗しました: ' + errorText({ error: err && err.message })); } return { ok: false, error: 'capture-ready-failed' }; });
  }
  function selectFile(fileObject) {
    var generation = ++selectionGeneration;
    setSelection('', fileObject, '', 'local');
    importing = true;
    show('画像を取り込み中…');
    updateButtons();
    importFile(fileObject).then(function (result) {
      if (generation !== selectionGeneration) return;
      importing = false;
      setSelection(result.file, fileObject, '', 'local');
      updateButtons();
      var accepted = immediate() ? acceptImmediately(result.file, generation) : Promise.resolve();
      inspect(generation);
      return accepted;
    }).catch(function (err) {
      if (generation !== selectionGeneration) return;
      importing = false;
      setSelection('', null, '', 'local');
      show('画像の取り込みに失敗しました: ' + errorText({ error: err && err.message }));
      updateButtons();
    });
  }
  function inspect(generation) {
    var filePath = selected.filePath;
    var chosenSite = site();
    var selectedSites = sites();
    var view = ++previewGeneration;
    selected.previewReady = false;
    updateButtons();
    if (!filePath) { show('画像を選択してください'); return; }
    if (!chosenSite || !selectedSites.length) { show('反映先を1つ以上選択してください'); return; }
    show('画像を確認中…');
    call('thumbnail.check', { site: chosenSite, file: filePath }).then(function (result) {
      if (!currentSelection(generation, view, filePath)) return null;
      if (!result || result.ok === false) { showResult(result); return null; }
      if (sourceInfo) sourceInfo.textContent = '元画像: ' + (result.width || '?') + '×' + (result.height || '?') + ' / ' + (result.bytes || 0) + ' bytes';
      return call('thumbnail.preview', { site: chosenSite, file: filePath });
    }).then(function (result) {
      if (!result || !currentSelection(generation, view, filePath)) return;
      if (result.ok === false || typeof result.previewDataUrl !== 'string' || !result.previewDataUrl) { show('プレビューに失敗しました: ' + errorText(result, 'preview-unavailable')); return; }
      preview.src = result.previewDataUrl;
      preview.hidden = false;
      selected.previewReady = true;
      if (transformInfo) transformInfo.textContent = '変換後: ' + (result.width || '?') + '×' + (result.height || '?') + ' / ' + (result.bytes || 0) + ' bytes / ' + (result.fit || 'cover') + ' / 中央切り抜き / JPEG';
      if (selected.acceptance === 'failed') show('即時反映の受付に失敗しました: ' + selected.acceptanceError);
      else if (settingsTouched) show('設定保存を確認できていません。送信前に設定を保存してください。');
      else show(immediate() ? (selected.acceptance === 'accepted' ? '即時反映を受付しました。プレビューは確認用です。' : 'プレビューを表示しました。受付を確認中です。') : 'プレビューを確認してから反映できます。');
      updateButtons();
    }).catch(function (err) { if (currentSelection(generation, view, filePath)) show('プレビューに失敗しました: ' + errorText({ error: err && err.message })); });
  }
  function applyResult(result) {
    if (!result || result.ok === false) { show('送信に失敗しました: ' + errorText(result)); return; }
    if (Array.isArray(result.results)) {
      show(result.results.map(function (row) { return row.site + ': ' + (row.ok ? '成功' + (row.videoId ? ' (' + row.videoId + ')' : '') : '失敗(' + errorText(row) + ')'); }).join(' / '));
      return;
    }
    if (result.state) { show('ジョブを受付しました: ' + result.state); return; }
    show('処理を受付しました。');
  }
  function applyJob(jobId, requestedSites, generation) {
    if (applying || currentMode !== 'live' || !jobId || !requestedSites.length) return;
    applying = true;
    show('選択サイトへ送信中…');
    updateButtons();
    requireSavedSettings().then(function (saved) { if (!saved.ok) return saved; return call('thumbnail.applyFile', { jobId: jobId, sites: requestedSites }); }).then(function (result) {
      if (generation === selectionGeneration || generation == null) applyResult(result);
      if (result && result.state && generation === selectionGeneration) selected.state = result.state;
      refreshStatus();
      return result;
    }).catch(function (err) { if (generation === selectionGeneration || generation == null) show('送信に失敗しました: ' + errorText({ error: err && err.message })); }).then(function () { applying = false; updateButtons(); });
  }
  function applyNow() {
    var pendingManual = selected.origin === 'pending' && !!selected.jobId;
    if (applying || importing || currentMode !== 'live' || (immediate() && !pendingManual) || !selected.filePath || !sites().length || !selected.previewReady) return;
    var generation = selectionGeneration;
    var params = { sites: sites() };
    if (selected.jobId) params.jobId = selected.jobId; else params.file = selected.filePath;
    applying = true;
    show('選択サイトへ送信中…');
    updateButtons();
    requireSavedSettings().then(function (saved) { if (!saved.ok || generation !== selectionGeneration) return { ok: false, error: saved.error || 'selection-changed' }; return call('thumbnail.applyFile', params); }).then(function (result) {
      if (generation === selectionGeneration) { applyResult(result); if (result && result.state) selected.state = result.state; }
      refreshStatus();
      return result;
    }).catch(function (err) { if (generation === selectionGeneration) show('送信に失敗しました: ' + errorText({ error: err && err.message })); }).then(function () { applying = false; updateButtons(); });
  }
  function resultRows(job) {
    if (Array.isArray(job && job.results)) return job.results;
    if (job && job.results && typeof job.results === 'object') return Object.keys(job.results).map(function (key) { return Object.assign({ site: key }, job.results[key]); });
    return [];
  }
  function failedSites(job) {
    var failed = resultRows(job).filter(function (row) { return row && row.ok === false && (row.site === 'youtube' || row.site === 'niconico'); }).map(function (row) { return row.site; });
    if (!failed.length && job && job.state === 'failed' && Array.isArray(job.sites)) failed = job.sites.slice();
    return Array.from(new Set(failed));
  }
  function jobStateText(state) { return ({ pending: '確認待ち', processing: '処理中', succeeded: '成功', partial: '一部成功', failed: '失敗', interrupted: '中断後の失敗' })[state] || text(state) || '状態不明'; }
  function selectPendingJob(job) {
    var filePath = text(job && (job.file || job.pendingFile));
    if (!filePath || !job || !job.id) { show('確認待ち画像を開けません'); return; }
    var generation = ++selectionGeneration;
    setSelection(filePath, null, String(job.id), 'pending');
    show('確認待ち画像を選択しました。送信するまで保持します。');
    inspect(generation);
  }
  function renderJobs(result) {
    if (!jobsList) return;
    jobsList.textContent = '';
    var jobs = result && Array.isArray(result.jobs) ? result.jobs.slice(0, 20) : [];
    jobs.forEach(function (job) {
      if (!job || !job.id) return;
      var item = document.createElement('li'); item.className = 'job job-' + (job.state || 'unknown');
      var heading = document.createElement('strong'); heading.textContent = String(job.id) + ' / ' + jobStateText(job.state); item.appendChild(heading);
      if (job.state === 'pending' && text(job.file || job.pendingFile)) {
        var open = document.createElement('button'); open.type = 'button'; open.className = 'open-pending'; open.textContent = '確認する'; open.disabled = applying || importing; open.addEventListener('click', function () { selectPendingJob(job); }); item.appendChild(open);
      }
      var rows = resultRows(job);
      if (rows.length) {
        var details = document.createElement('span'); details.className = 'job-results'; details.textContent = ' ' + rows.map(function (row) { return row.site + ': ' + (row.ok ? '成功' + (row.videoId ? ' (' + row.videoId + ')' : '') : '失敗(' + errorText(row) + ')'); }).join(' / '); item.appendChild(details);
      }
      var failed = failedSites(job);
      if (failed.length) {
        var retry = document.createElement('button'); retry.type = 'button'; retry.className = 'retry-job'; retry.textContent = '失敗サイトを再試行'; retry.disabled = applying || currentMode !== 'live';
        retry.addEventListener('click', function () { applyJob(String(job.id), failed, selectionGeneration); }); item.appendChild(retry);
      }
      jobsList.appendChild(item);
    });
  }
  function watcherText(result) {
    var watcher = result && (result.watcher || result.clipboard || result.clipboardWatcher);
    if (!watcher || typeof watcher !== 'object') return clipboardEnabled() ? 'クリップボード監視: 起動状態を確認中' : 'クリップボード監視: OFF';
    if (watcher.error || watcher.state === 'failed') return 'クリップボード監視: 失敗(' + errorText(watcher) + ')';
    if (watcher.running === true || watcher.state === 'running') return 'クリップボード監視: ON（稼働中）';
    if (watcher.enabled === true || clipboardEnabled()) return 'クリップボード監視: ON（停止中）';
    return 'クリップボード監視: OFF';
  }
  function adoptPending(result, pendingFile) {
    var pendingJob = (result.jobs || []).find(function (job) { return job && (job.file === pendingFile || job.state === 'pending'); });
    var generation = ++selectionGeneration;
    setSelection(pendingFile, null, pendingJob && pendingJob.id, 'pending');
    show('確認待ち画像を受け取りました。送信するまで保持します。');
    inspect(generation);
  }
  function renderStatus(result) {
    if (!contextMenuBusy) renderContextMenu(result && result.contextMenu);
    applyMode(result);
    if (result && result.settings && !settingsTouched && !settingsLoaded) applySettings(result.settings);
    if (result && result.settingsError) {
      settingsTouched = true; savedSettingsKey = '';
      show('設定を読み込めません。送信を停止しています: ' + result.settingsError);
    } else if (result && result.jobsError) show('受信・送信記録を読み込めません: ' + result.jobsError);
    if (watcherState) watcherState.textContent = watcherText(result);
    renderJobs(result || {});
    if (selected.jobId && result && Array.isArray(result.jobs)) {
      var currentJob = result.jobs.find(function (job) { return job && String(job.id) === selected.jobId; });
      if (currentJob && typeof currentJob.state === 'string') selected.state = currentJob.state;
    }
    var pendingFile = result && typeof result.pendingFile === 'string' ? result.pendingFile : '';
    if (pendingInfo) pendingInfo.textContent = pendingFile ? '確認待ち画像があります。送信するまで自動削除しません。' : '確認待ちはありません';
    if (pendingFile && pendingFile !== lastPendingFile && !selected.filePath && !importing && !applying) adoptPending(result || {}, pendingFile);
    lastPendingFile = pendingFile;
    updateButtons();
  }
  function refreshStatus() {
    if (statusRequest) return statusRequest;
    statusRequest = call('thumbnail.status').then(function (result) { renderStatus(result); return result; }).catch(function (err) { applyMode(null); if (watcherState) watcherState.textContent = '監視状態を取得できません: ' + errorText({ error: err && err.message }); show('状態取得に失敗しました'); return { ok: false, error: 'status-failed' }; }).then(function (result) { statusRequest = null; return result; });
    return statusRequest;
  }
  function dataUrlFile(dataUrl) {
    var match = /^data:([^;,]+)?;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!match || typeof atob !== 'function' || typeof Blob !== 'function') throw new Error('screenshot-data-unavailable');
    var binary = atob(match[2]); var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    var blob = new Blob([bytes], { type: match[1] || 'image/jpeg' });
    try { Object.defineProperty(blob, 'name', { value: 'screenshot.jpg' }); } catch (_) {}
    return blob;
  }
  function stopStream(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    try { stream.getTracks().forEach(function (track) { if (track && typeof track.stop === 'function') track.stop(); }); } catch (_) {}
  }
  function captureScreenshot() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') { show('この画面ではスクリーンショット取得に対応していません'); return; }
    var generation = ++selectionGeneration;
    var stream = null;
    show('画面共有を準備中…');
    navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).then(function (received) {
      stream = received;
      var video = document.createElement('video'); video.srcObject = stream; video.muted = true; video.playsInline = true;
      return Promise.resolve(video.play()).then(function () { return new Promise(function (resolve, reject) {
        var frame = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 0); };
        frame(function () {
          try {
            var canvas = document.createElement('canvas'); var width = Number(video.videoWidth) || 1280; var height = Number(video.videoHeight) || 720; var scale = Math.min(1, 1920 / width);
            canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
            canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height); resolve(canvas.toDataURL('image/jpeg', 0.78));
          } catch (error) { reject(error); }
        });
      }); });
    }).then(function (dataUrl) {
      if (generation !== selectionGeneration) return;
      selectFile(dataUrlFile(dataUrl));
    }).catch(function () { if (generation === selectionGeneration) show('スクリーンショットを取り込みませんでした'); }).then(function () { stopStream(stream); });
  }
  function onVisibilityChange() {
    if (pollTimer) { window.clearInterval(pollTimer); pollTimer = null; }
    if (panelActive && !document.hidden) { refreshStatus(); pollTimer = window.setInterval(function () { if (panelActive && !document.hidden) refreshStatus(); }, 15000); }
  }

  if (fileInput) fileInput.addEventListener('change', function () { var item = fileInput.files && fileInput.files[0]; if (item) selectFile(item); });
  if (drop) {
    drop.addEventListener('dragover', function (event) { event.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', function () { drop.classList.remove('over'); });
    drop.addEventListener('drop', function (event) { event.preventDefault(); drop.classList.remove('over'); var item = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]; if (item) selectFile(item); });
  }
  if (checkButton) checkButton.addEventListener('click', function () { if (selected.filePath) inspect(selectionGeneration); });
  if (send) send.addEventListener('click', applyNow);
  if (preview) preview.addEventListener('click', applyNow);
  if (screenshot) screenshot.addEventListener('click', captureScreenshot);
  Array.prototype.forEach.call(document.querySelectorAll('.site-choice'), function (input) { input.addEventListener('change', function () { markSettingsChanged(); resetPreview(); if (selected.filePath && sites().length) inspect(selectionGeneration); }); });
  SITES.forEach(function (siteName) {
    var select = get('video-' + siteName); var idInput = get('video-id-' + siteName);
    if (select) select.addEventListener('change', function () { setTargetVisibility(siteName); markSettingsChanged(); updateButtons(); });
    if (idInput) idInput.addEventListener('change', function () { markSettingsChanged(); });
    setTargetVisibility(siteName);
  });
  var immediateInput = get('immediate'); if (immediateInput) immediateInput.addEventListener('change', function () { markSettingsChanged(); if (immediate() && selected.filePath && !selected.jobId) acceptImmediately(selected.filePath, selectionGeneration); updateButtons(); });
  var clipboardInput = get('clipboard-enabled'); if (clipboardInput) clipboardInput.addEventListener('change', function () { markSettingsChanged(); });
  var contextInput = get('context-menu-enabled'); if (contextInput) contextInput.addEventListener('change', function(){changeContextMenu('thumbnail.contextMenuSetEnabled',{enabled:contextInput.checked});});
  var contextRepair = get('context-menu-repair'); if (contextRepair) contextRepair.addEventListener('click', function(){changeContextMenu('thumbnail.contextMenuRepair',{});});
  window.marustPanelStateAdapter = {
    capture: function () { return { filePath: selected.filePath, jobId: selected.jobId, origin: selected.origin, state: selected.state, acceptance: selected.acceptance, importing: importing }; },
    restore: function (value) {
      if (!value || typeof value.filePath !== 'string') return;
      if (!value.filePath) { if (value.importing) show('取り込み中に画面が移動しました。画像を選び直してください。送信は再実行していません。'); return; }
      var generation = ++selectionGeneration;
      setSelection(value.filePath, null, text(value.jobId), text(value.origin));
      selected.state = text(value.state);
      selected.acceptance = text(value.acceptance);
      // Preview/check are read-only; never re-import or re-submit a restored image.
      refreshStatus().then(function () { if (generation === selectionGeneration) inspect(generation); });
    }
  };
  window.addEventListener('message', function (event) {
    if (event.source !== parent || !event.data || event.data.type !== 'marust:panel-activity') return;
    var next = event.data.active !== false;
    if (next === panelActive) return;
    panelActive = next;
    onVisibilityChange();
  });
  document.addEventListener('visibilitychange', onVisibilityChange);
  onVisibilityChange();
}());
