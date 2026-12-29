'use strict';

function siteAddHasPresetIngest(site) {
  var list = site && Array.isArray(site.ingest) ? site.ingest : [];
  return list.some(function (r) { return !!(r && r.url); });
}

function siteAddStreamParams(serverRaw, keyRaw, customName, isCustom) {
  var name = typeof customName === 'string' ? customName.trim() : '';
  if (isCustom && !name) return { ok: false, error: 'need-name' };
  var server = typeof serverRaw === 'string' ? serverRaw.trim() : '';
  if (!server) return { ok: false, error: 'need-server' };
  var key = typeof keyRaw === 'string' ? keyRaw.trim() : '';
  if (!key) return { ok: false, error: 'need-key' };
  if (/^https?:\/\//i.test(server)) {
    return { ok: false, error: 'wrong-url-scheme' };
  }
  if (!/^rtmps?:\/\/[^/]/i.test(server) || /\\/.test(server) || server.length > 300 || /[\s\u0000]/.test(server)) {
    return { ok: false, error: 'server' };
  }
  try {
    var parsed = new URL(server.replace(/^rtmps?:/i, 'https:'));
    if (!parsed.hostname || parsed.hash || parsed.protocol !== 'https:') {
      return { ok: false, error: 'server' };
    }
    if (parsed.port) {
      var p = Number(parsed.port);
      if (isNaN(p) || p < 1 || p > 65535) return { ok: false, error: 'server' };
    }
  } catch (_) {
    return { ok: false, error: 'server' };
  }
  if (key.length > 300 || /[\r\n\u0000]/.test(key)) {
    return { ok: false, error: 'key' };
  }
  return { ok: true, server: server, key: key, name: name };
}

function siteAddMatchingTargets(siteId, targets, siteName) {
  var list = Array.isArray(targets) ? targets : (targets && Array.isArray(targets.targets) ? targets.targets : []);
  if (!siteId) return [];
  var sName = siteName ? String(siteName).trim() : '';
  return list.filter(function (r) {
    if (!r || r.main === true || r.id === 'main') return false;
    if (r.site === siteId) return true;
    if (typeof r.destinationId === 'string' && r.destinationId.indexOf(siteId + '-') === 0) return true;
    if (!r.site && sName && String(r.name || '').trim() === sName) return true;
    return false;
  });
}

function siteAddRemoveExistingFlow(targets, opts) {
  var rows = Array.isArray(targets) ? targets : [];
  var options = opts || {};
  var removeOne = options.removeOne || (typeof marustRemoveTargetFlow === 'function'
    ? marustRemoveTargetFlow
    : (typeof require === 'function' ? require('../core/util').marustRemoveTargetFlow : null));
  if (typeof removeOne !== 'function') {
    return Promise.resolve({ ok: false, error: 'missing-remove-helper' });
  }
  var removedCount = 0;
  var chain = Promise.resolve({ ok: true, count: 0 });
  rows.forEach(function (tg) {
    chain = chain.then(function (prev) {
      if (!prev || !prev.ok) return prev;
      return removeOne(tg, {
        call: options.call,
        wait: options.wait
      }).then(function (res) {
        if (!res || res.ok === false) {
          return { ok: false, stage: res && res.stage, error: (res && res.error) || 'remove-failed', count: removedCount };
        }
        removedCount += 1;
        return { ok: true, count: removedCount };
      });
    });
  });
  return chain;
}

/** パネル `site-add`（サイトを足す）。 */
function initSiteAdd() {
  var root = panelRoot('site-add');
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';
  root.addEventListener('marust:panel-refresh', load);
  var siteSel = root.querySelector('#site-add-site');
  var ingestSel = root.querySelector('#site-add-ingest');
  var ingestWrap = root.querySelector('#site-add-ingest-wrap');
  var existingBox = root.querySelector('#site-add-existing');
  var afterBox = root.querySelector('#site-add-after');
  var serverEl = root.querySelector('#site-add-server');
  var keyEl = root.querySelector('#site-add-key');
  if (keyEl) keyEl.placeholder = STR.secretTailUnset;
  var createKeyEl = root.querySelector('#create-key');
  if (createKeyEl) createKeyEl.placeholder = STR.secretTailUnset;
  var linksEl = root.querySelector('#site-add-links');
  var notesEl = root.querySelector('#site-add-notes');
  var tosEl = root.querySelector('#site-add-tos');
  var statusEl = root.querySelector('#site-add-status');
  var expEl = root.querySelector('#site-add-experimental');
  var sites = [];
  var allSites = [];
  root.querySelector('#site-add-guide').textContent = STR.addSiteGuide;
  root.querySelector('#site-add-experimental-label').textContent = STR.showExperimental;
  function say(text) { statusEl.textContent = text || ''; }
  var CUSTOM = '__custom__';
  var nameWrap = root.querySelector('#site-add-name-wrap');
  var nameEl = root.querySelector('#site-add-name');
  function currentSite() {
    if (siteSel.value === CUSTOM) return { id: CUSTOM, name: nameEl.value.trim(), ingest: [], custom: true };
    for (var i = 0; i < sites.length; i += 1) if (sites[i].id === siteSel.value) return sites[i];
    return null;
  }
  function linkNode(text, url) {
    var a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = text;
    a.style.marginRight = '1.2em';
    return a;
  }
  function showAfterBox() {
    if (!afterBox) return;
    afterBox.hidden = false;
    while (afterBox.firstChild) afterBox.removeChild(afterBox.firstChild);
    var homeBtn = mk('button', 'timer-btn primary', STR.addSiteOpenHome || 'ホームを開く', { type: 'button' });
    homeBtn.addEventListener('click', function () {
      if (typeof openPanel === 'function') openPanel('home');
    });
    afterBox.appendChild(homeBtn);
  }
  function renderExisting() {
    if (!existingBox) return;
    var site = currentSite();
    if (!site || site.custom) {
      existingBox.hidden = true;
      while (existingBox.firstChild) existingBox.removeChild(existingBox.firstChild);
      return;
    }
    call('engine.listTargets').then(function (list) {
      var matching = siteAddMatchingTargets(site.id, list, site.name);
      if (!matching.length) {
        existingBox.hidden = true;
        while (existingBox.firstChild) existingBox.removeChild(existingBox.firstChild);
        return;
      }
      existingBox.hidden = false;
      while (existingBox.firstChild) existingBox.removeChild(existingBox.firstChild);
      var stateList = matching.map(function (m) {
        var st = STR.state(m.state);
        return m.enabled ? st : st + STR.stateDisabledSuffix;
      }).join('、');
      var notice = typeof STR.addSiteExistingNotice === 'function'
        ? STR.addSiteExistingNotice(site.name, matching.length, stateList)
        : (site.name + ' は既に ' + matching.length + ' 件登録されています（' + stateList + '）。');
      existingBox.appendChild(mk('p', 'timer-hint', notice));

      var delBtn = mk('button', 'timer-btn danger', typeof STR.addSiteExistingDelete === 'function' ? STR.addSiteExistingDelete(site.name) : ('今ある' + site.name + 'を消す（やり直し用）'), { type: 'button' });
      delBtn.addEventListener('click', function () {
        if (!can.write) return;
        var confirmMsg = typeof STR.addSiteExistingDeleteConfirm === 'function'
          ? STR.addSiteExistingDeleteConfirm(site.name, matching.length)
          : (site.name + ' の配信先（' + matching.length + ' 件）を OBS から削除します。やり直すために今ある設定を消してよいですか。');
        if (!panelWindow(root).confirm(confirmMsg)) return;
        statusEl.className = 'timer-hint';
        say(STR.addSiteCreating || '処理中…');
        siteAddRemoveExistingFlow(matching, { call: call }).then(function (res) {
          if (!res || res.ok === false) {
            statusEl.className = 'timer-hint apply-ng';
            say(typeof STR.addSiteExistingRemoveFailed === 'function'
              ? STR.addSiteExistingRemoveFailed(site.name, res && res.error)
              : (site.name + ' の配信先を削除できませんでした。'));
            renderExisting();
            return;
          }
          statusEl.className = 'timer-hint apply-ok';
          say(typeof STR.addSiteExistingDeleted === 'function' ? STR.addSiteExistingDeleted(site.name) : (site.name + ' の配信先を削除しました。新しく追加できます。'));
          renderExisting();
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('marust:home-refresh'));
          }
        }).catch(function () {
          statusEl.className = 'timer-hint apply-ng';
          say(typeof STR.addSiteExistingRemoveFailed === 'function' ? STR.addSiteExistingRemoveFailed(site.name, 'failed') : (site.name + ' の配信先を削除できませんでした。'));
        });
      });
      existingBox.appendChild(delBtn);

      matching.forEach(function (m) {
        var row = mk('div', 'site-add-target-row');
        var st = STR.state(m.state) + (m.enabled ? '' : STR.stateDisabledSuffix);
        var keyInfo = m.keyTail ? (typeof STR.homeModalKeyTail === 'function' ? STR.homeModalKeyTail(m.keyTail) : ('キー: ' + m.keyTail)) : (STR.homeModalKeyMissing || 'キー: 未設定');
        var unlinkedBadge = (!m.linked || !m.site) ? (' (' + (STR.homeModalUnlinkedBadge || '未連携') + ')') : '';
        row.appendChild(mk('span', 'timer-hint', m.name + '（' + st + '） ' + keyInfo + unlinkedBadge));
        var singleDelBtn = mk('button', 'timer-btn danger', STR.siteAddRemoveSingle || 'この 1 件を消す', { type: 'button' });
        singleDelBtn.addEventListener('click', function () {
          if (!can.write) return;
          var confirmMsg = STR.homeRemoveConfirm(m.name || site.name);
          if (!panelWindow(root).confirm(confirmMsg)) return;
          statusEl.className = 'timer-hint';
          say(STR.addSiteCreating || '処理中…');
          siteAddRemoveExistingFlow([m], { call: call }).then(function (res) {
            if (!res || res.ok === false) {
              statusEl.className = 'timer-hint apply-ng';
              say(typeof STR.addSiteExistingRemoveFailed === 'function'
                ? STR.addSiteExistingRemoveFailed(m.name || site.name, res && res.error)
                : ((m.name || site.name) + ' の配信先を削除できませんでした。'));
              renderExisting();
              return;
            }
            statusEl.className = 'timer-hint apply-ok';
            say(typeof STR.addSiteExistingDeleted === 'function' ? STR.addSiteExistingDeleted(m.name || site.name) : ((m.name || site.name) + ' の配信先を削除しました。'));
            renderExisting();
            if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
              window.dispatchEvent(new CustomEvent('marust:home-refresh'));
            }
          }).catch(function () {
            statusEl.className = 'timer-hint apply-ng';
            say(typeof STR.addSiteExistingRemoveFailed === 'function' ? STR.addSiteExistingRemoveFailed(m.name || site.name, 'failed') : ((m.name || site.name) + ' の配信先を削除できませんでした。'));
          });
        });
        row.appendChild(singleDelBtn);
        existingBox.appendChild(row);
      });
    }).catch(function () {
      existingBox.hidden = true;
    });
  }
  function paintSite(preserveInputs) {
    var site = currentSite();
    while (linksEl.firstChild) linksEl.removeChild(linksEl.firstChild);
    notesEl.textContent = '';
    tosEl.textContent = '';
    while (ingestSel.firstChild) ingestSel.removeChild(ingestSel.firstChild);
    if (nameWrap) nameWrap.hidden = !(site && site.custom);
    if (afterBox) { afterBox.hidden = true; while (afterBox.firstChild) afterBox.removeChild(afterBox.firstChild); }
    if (site && site.custom) {
      if (ingestWrap) ingestWrap.hidden = false;
      var only = document.createElement('option');
      only.value = 'manual';
      only.textContent = STR.addSiteManualUrl;
      ingestSel.appendChild(only);
      notesEl.textContent = STR.addSiteCustomNote;
      tosEl.textContent = STR.addSiteTos;
      renderExisting();
      return;
    }
    if (!site) {
      if (ingestWrap) ingestWrap.hidden = true;
      renderExisting();
      return;
    }
    var hasPreset = siteAddHasPresetIngest(site);
    if (ingestWrap) ingestWrap.hidden = !hasPreset;
    (site.ingest || []).forEach(function (row, i) {
      var opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = row.label || STR.addSiteIngestN(i + 1);
      ingestSel.appendChild(opt);
    });
    var manual = document.createElement('option');
    manual.value = 'manual';
    manual.textContent = STR.addSiteManualUrl;
    ingestSel.appendChild(manual);
    paintIngest(preserveInputs);
    if (!site.custom) { var g = linkNode(STR.addSiteKeyGuide, STR.streamKeyGuidePath + '#' + encodeURIComponent(site.id)); linksEl.appendChild(g); }
    if (site.keyHelpUrl) { linksEl.appendChild(linkNode(STR.addSiteKeyHelp, site.keyHelpUrl)); linksEl.appendChild(document.createTextNode('  ')); }
    var notes = [];
    if (!hasPreset) notes.push(STR.addSiteNoUrl);
    if (site.addHint) notes.push(site.addHint);
    notesEl.textContent = notes.join(' ');
    tosEl.textContent = STR.addSiteTos + ' ';
    if (site.tosUrl) tosEl.appendChild(linkNode(STR.addSiteTosLink, site.tosUrl));
    renderExisting();
  }
  function paintIngest(preserveServer) {
    var site = currentSite();
    if (!site) return;
    var row = ingestSel.value !== 'manual' ? (site.ingest || [])[Number(ingestSel.value)] : null;
    if (!preserveServer || !serverEl.value.trim()) {
      if (row && row.url) serverEl.value = row.url;
      else if (row || ingestSel.value === 'manual') serverEl.value = '';
    }
    var old = linksEl.querySelector('[data-ingest-link]');
    if (old) old.parentNode.removeChild(old);
    if (row && row.helpUrl) {
      var a = linkNode(STR.addSiteIngestHelp, row.helpUrl);
      a.setAttribute('data-ingest-link', '1');
      linksEl.insertBefore(a, linksEl.firstChild);
      linksEl.insertBefore(document.createTextNode('  '), a.nextSibling);
    }
  }
  function applyPendingSite(siteId) {
    if (!siteId) return;
    var found = false;
    for (var i = 0; i < sites.length; i += 1) {
      if (sites[i].id === siteId) { found = true; break; }
    }
    if (!found) {
      var expSite = null;
      for (var j = 0; j < allSites.length; j += 1) {
        if (allSites[j].id === siteId) { expSite = allSites[j]; break; }
      }
      if (expSite && expSite.stability === 'experimental' && expEl && !expEl.checked) {
        expEl.checked = true;
        call('ui.setSettings', { showExperimental: true }).catch(function () {});
        rebuildSiteOptions();
      }
    }
    if (siteSel) {
      siteSel.value = siteId;
      paintSite();
    }
  }
  function rebuildSiteOptions() {
    var showExp = expEl ? expEl.checked : false;
    sites = allSites.filter(function (s) {
      if (s.stability === 'experimental' && !showExp) return false;
      return true;
    });
    var keep = siteSel.value;
    while (siteSel.firstChild) siteSel.removeChild(siteSel.firstChild);
    sites.forEach(function (site) {
      var opt = document.createElement('option');
      opt.value = site.id;
      opt.textContent = site.name + (site.stability === 'experimental' ? '（' + STR.experimentalBadge + '）' : '');
      siteSel.appendChild(opt);
    });
    var custom = document.createElement('option');
    custom.value = CUSTOM;
    custom.textContent = STR.addSiteCustom;
    siteSel.appendChild(custom);
    if (keep) siteSel.value = keep;
    paintSite(true);
  }
  function load() {
    call('hub.getState').then(function (state) {
      notePermissions(state && state.permissions);
      var rows = state && Array.isArray(state.plugins) ? state.plugins : [];
      if (typeof noteSiteOrder === 'function') noteSiteOrder(rows);
      allSites = rows.filter(function (r) { return r.site && r.visible !== false && r.hidden !== true && r.audience === 'public'; })
        .map(function (r) { return Object.assign({ stability: r.stability }, r.site); })
        .sort(function (a, b) {
          var ia = SITE_ORDER.indexOf(a.id); var ib = SITE_ORDER.indexOf(b.id);
          return (a.tier === 'core' ? 0 : 1) - (b.tier === 'core' ? 0 : 1) || (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
      return call('ui.getSettings').then(function (res) {
        if (res && res.ok !== false && expEl) expEl.checked = res.showExperimental === true;
      }).catch(function () {}).then(function () {
        rebuildSiteOptions();
        if (typeof window !== 'undefined' && window.__marustPendingSiteAdd) {
          var pending = window.__marustPendingSiteAdd;
          window.__marustPendingSiteAdd = '';
          applyPendingSite(pending);
        }
      });
    }).catch(function () {});
    call('obs.getConnection').then(function (res) {
      var warn = root.querySelector('#site-add-obs-warn');
      if (warn) warn.textContent = res && res.ok === true && res.control === false ? STR.addSiteNeedControl : '';
    }).catch(function () {});
  }
  siteSel.addEventListener('change', function () { paintSite(false); });
  ingestSel.addEventListener('change', function () { paintIngest(false); });
  expEl.addEventListener('change', function () {
    call('ui.setSettings', { showExperimental: expEl.checked }).then(load).catch(function () {});
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('marust:site-add-select', function (e) {
      if (e && e.detail && e.detail.siteId) {
        applyPendingSite(e.detail.siteId);
      }
    });
  }
  // ターゲットの一覧。メイン出力（OBS の配信設定。サイトに結びつける相手ではない）は外す
  function targetRows(list) {
    var rows = Array.isArray(list) ? list : (list && Array.isArray(list.targets) ? list.targets : []);
    return rows.filter(function (r) { return r && !(r.main === true || r.id === 'main'); });
  }
  // 作る前の id の一覧と比べて「増えた行」を探す（同じ名前の古い配信先と取りちがえない）
  function findNewTarget(name, beforeIds, tries) {
    return call('engine.listTargets').then(function (list) {
      var hit = null;
      targetRows(list).forEach(function (r) { if (r.name === name && !r.linked && beforeIds.indexOf(String(r.id)) === -1) hit = r; });
      if (hit || tries <= 0) return hit;
      return new Promise(function (resolve) { setTimeout(resolve, 700); }).then(function () { return findNewTarget(name, beforeIds, tries - 1); });
    });
  }
  root.querySelector('#site-add-run').addEventListener('click', function () {
    if (!can.write) return;
    var site = currentSite();
    if (!site) return;
    var params = siteAddStreamParams(serverEl.value, keyEl.value, nameEl.value, site.custom);
    if (!params.ok) {
      statusEl.className = 'timer-hint apply-ng';
      if (params.error === 'wrong-url-scheme' || params.error === 'server') {
        say(STR.addSiteWrongScheme || '配信の送り先（サーバー URL）は rtmp:// または rtmps:// で始まる URL を入れてください（https:// などの視聴ページではありません）。');
      } else if (params.error === 'need-name') {
        say(STR.addSiteCustomNeedName);
      } else {
        say(STR.addSiteNeedKey);
      }
      return;
    }
    var server = params.server;
    var key = params.key;
    var name = site.custom ? params.name : site.name;

    call('engine.listTargets').then(function (list) {
      var existing = siteAddMatchingTargets(site.id, list, site.name);
      var confirmPrompt = (!site.custom && existing.length > 0 && typeof STR.addSiteConfirmAgain === 'function')
        ? STR.addSiteConfirmAgain(site.name)
        : STR.addSiteConfirm(name);
      if (!panelWindow(root).confirm(confirmPrompt)) return;
      keyEl.value = '';
      say(STR.addSiteCreating);
      statusEl.className = 'timer-hint';
      if (afterBox) { afterBox.hidden = true; while (afterBox.firstChild) afterBox.removeChild(afterBox.firstChild); }
      var beforeIds = targetRows(list).map(function (r) { return String(r.id); });
      return call('engine.create', { protocol: 'RTMP', name: name, server: server, key: key }).then(function (res) {
        if (!res || res.ok === false) { statusEl.className = 'timer-hint apply-ng'; say(STR.addSiteErr(res && res.error)); return; }
        return findNewTarget(name, beforeIds, 6).then(function (target) {
          if (!target) { say(STR.addSiteDone + STR.addSiteLinkLater); return; }
          function enableAndFinish(prefix) {
            return call('engine.setEnabled', { id: String(target.id), enabled: true }).then(function (enRes) {
              serverEl.value = '';
              var enOk = !enRes || enRes.ok !== false;
              statusEl.className = enOk ? 'timer-hint apply-ok' : 'timer-hint';
              var msg = enOk ? STR.addSiteDone : (STR.addSiteEnableWarn || STR.addSiteDone);
              say(prefix ? (msg + ' ' + prefix) : msg);
              showAfterBox();
              renderExisting();
              if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('marust:home-refresh'));
              }
              return enOk;
            }).catch(function () {
              serverEl.value = '';
              statusEl.className = 'timer-hint';
              say(STR.addSiteEnableWarn || STR.addSiteDone);
              showAfterBox();
              renderExisting();
              return false;
            });
          }
          if (site.custom) {
            var isWhowatchUrl = /whowatch/i.test(server || '');
            var customEncStep = isWhowatchUrl
              ? call('plugin.site-whowatch.resetEncoderPolicy', {}).catch(function () { return null; })
              : Promise.resolve(null);
            return customEncStep.then(function () {
              return enableAndFinish(isWhowatchUrl ? '（ふわっちURL検出: 初期エンコード 720p20 / 1800kbps / B=0 / AAC192 を適用）' : STR.addSiteCustomDone);
            });
          }
          return call('engine.link', {
            destinationId: site.id + '-' + target.id,
            targetId: String(target.id),
            site: site.id
          }).then(function (linked) {
            if (linked && linked.ok === false) {
              statusEl.className = 'timer-hint apply-ng';
              say(STR.addSiteErr(linked.error));
              return null;
            }
            var encStep = site.id === 'whowatch'
              ? call('plugin.site-whowatch.resetEncoderPolicy', {}).catch(function () { return null; })
              : Promise.resolve(null);
            return encStep.then(function () {
              return enableAndFinish(site.id === 'whowatch' ? '（初期エンコード 720p20 / 1800kbps / B=0 / AAC192 を適用）' : '').then(function () {
                return askAutoSlot(site);
              });
            });
          });
        });
      });
    }).catch(function () { statusEl.className = 'timer-hint apply-ng'; say(STR.addSiteErr('failed')); });
  });
  // 自動枠取り（部品を持つサイト）を使うか、サイトを足したときに聞く。あとからホームの「詳細」でも切り替えられる。
  function askAutoSlot(site) {
    if (site.autoSlot !== true) return null; // 自動枠取りの部品を持つサイト（manifest の site.autoSlot）だけ聞く
    if (!levelAtLeast('standard')) return null; // 初級では自動枠取りのプラグインを読み込まない（V5）。聞かない
    if (!panelWindow(root).confirm(STR.autoSlotAsk(site.name))) return null;
    return call('sites.setAutoSlot', { site: site.id, enabled: true }).then(function (res) {
      say(res && res.ok !== false ? STR.addSiteDone + ' ' + STR.autoSlotOn(site.name) : STR.autoSlotErr(res && res.error));
    }).catch(function () { say(STR.autoSlotErr('failed')); });
  }
  // 詳しい設定: URL とキーを自分で入れて OBS に配信先を作る／既にある配信先をサイトに結びつける
  var createBtn = root.querySelector('#create-target');
  if (createBtn) createBtn.addEventListener('click', function () {
    if (!can.write) return;
    var keyBox = root.querySelector('#create-key');
    var cname = root.querySelector('#create-name').value;
    if (!panelWindow(root).confirm(STR.uiSiteadd1 + cname)) return;
    var keyValue = keyBox.value;
    keyBox.value = '';
    call('engine.create', {
      name: cname,
      protocol: root.querySelector('#create-protocol').value,
      server: root.querySelector('#create-server').value,
      key: keyValue
    }).then(function (res) { say(res && res.ok === false ? STR.addSiteErr(res.error) : STR.addSiteDone); }).catch(function () { say(STR.addSiteErr('failed')); });
  });
  var linkBtn = root.querySelector('#link-save');
  if (linkBtn) linkBtn.addEventListener('click', function () {
    if (!can.write) return;
    var destinationId = root.querySelector('#link-dest').value;
    var targetId = root.querySelector('#link-target').value;
    if (!panelWindow(root).confirm(STR.uiSiteadd2 + destinationId + ' -> ' + targetId)) return;
    call('engine.link', {
      destinationId: destinationId,
      targetId: targetId,
      site: root.querySelector('#link-site').value,
      accountId: root.querySelector('#link-account').value
    }).then(function (res) { say(res && res.ok === false ? STR.addSiteErr(res.error) : STR.addSiteDone); }).catch(function () { say(STR.addSiteErr('failed')); });
  });
  load();
  setInterval(function () {
    if (!root.offsetParent || panelDocument(root).hidden) return;
    var active = panelDocument(root).activeElement;
    if (active && (active === serverEl || active === keyEl || active === nameEl)) return;
    if (serverEl.value.trim() || keyEl.value.trim() || (nameEl && nameEl.value.trim())) return;
    load();
  }, 30000);
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    siteAddHasPresetIngest: siteAddHasPresetIngest,
    siteAddStreamParams: siteAddStreamParams,
    siteAddMatchingTargets: siteAddMatchingTargets,
    siteAddRemoveExistingFlow: siteAddRemoveExistingFlow
  };
}

if (typeof registerPanel === 'function') registerPanel('site-add', initSiteAdd);
