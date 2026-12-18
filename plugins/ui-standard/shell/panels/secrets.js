'use strict';
/** パネル `secrets`（金庫・ログインの結び直し）。 */
function initSecrets() {
  var root = panelRoot('secrets');
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';
  var list = root.querySelector('#secret-list');
  var statusEl = root.querySelector('#secret-status');
  var reauthStatus = root.querySelector('#oauth-reauth-status');
  var isWindow = false;
  function showStatus(code) {
    if (!statusEl) return;
    statusEl.textContent = code ? String(code) : '';
  }
  var currentSecrets = [];
  // サイトのログイン一覧（N3）。sites.loginStatus の答えだけで描く。値は出さない
  var loginBox = root.querySelector('#site-login');
  var loginList = root.querySelector('#site-login-list');
  var pairBox = root.querySelector('#site-login-pair');
  var pairCode = root.querySelector('#site-login-pair-code');
  var lastLogin = null;
  function paintLogin(res, plugins) {
    if (!loginBox || !loginList || typeof buildLoginList !== 'function' || !STR || typeof STR.siteLoginNeed !== 'function') return;
    if (!res || res.ok !== true || !Array.isArray(res.sites)) { loginBox.hidden = true; return; }
    lastLogin = res;
    var names = {};
    var pasteSites = {};
    (Array.isArray(plugins) ? plugins : []).forEach(function (p) {
      if (!p || !p.site || typeof p.site.id !== 'string') return;
      names[p.site.id] = p.site.name || p.site.id;
      if (Array.isArray(p.site.configSchema) && p.site.configSchema.length) pasteSites[p.site.id] = true;
    });
    var view = buildLoginList(res.sites, { names: names, pasteSites: pasteSites, paired: !!(res.extension && res.extension.paired), STR: STR });
    loginBox.hidden = !view.items.length;
    var title = root.querySelector('#site-login-title');
    if (title) title.textContent = STR.siteLoginTitle;
    if (pairBox) {
      pairBox.hidden = !(view.pairNotice && isWindow);
      var pt = root.querySelector('#site-login-pair-text');
      var pb = root.querySelector('#site-login-pair-btn');
      if (pt) pt.textContent = STR.siteLoginPairNotice;
      if (pb) { pb.textContent = STR.siteLoginPairButton; pb.disabled = !can.write; }
    }
    list_clear(loginList);
    view.items.forEach(function (it) {
      var row = document.createElement('div');
      row.className = 'secrets-site-row';

      var info = document.createElement('div');
      info.className = 'secrets-site-info';

      var head = document.createElement('div');
      head.className = 'secrets-site-head';

      var nameEl = document.createElement('span');
      nameEl.className = 'secrets-site-name';
      nameEl.textContent = it.name;
      head.appendChild(nameEl);

      var badge = document.createElement('span');
      var badgeTone = it.state === 'logged-in' ? 'ok' : (it.state === 'expired' || it.state === 'keys-only' || it.needText ? 'warn' : '');
      badge.className = 'secrets-badge' + (badgeTone ? ' ' + badgeTone : '');
      badge.textContent = it.stateText;
      head.appendChild(badge);
      info.appendChild(head);

      if (it.needText) {
        var needEl = document.createElement('div');
        needEl.className = 'secrets-site-need';
        needEl.textContent = it.needText;
        info.appendChild(needEl);
      }
      row.appendChild(info);

      if (it.action !== 'none' && isWindow) {
        var b = document.createElement('button');
        b.className = it.action === 'reauth' ? 'timer-btn primary' : 'timer-btn';
        b.type = 'button';
        b.disabled = !can.write;
        b.textContent = it.action === 'reauth' ? STR.loginRelink : STR.siteLoginGoSites;
        b.addEventListener('click', function () {
          if (it.action === 'sites') { openPanel('sites'); return; }
          if (!isWindow || !can.write || reauthBusy) return;
          if (!window.confirm(it.id + STR.uiSecrets9)) return;
          setReauthBusy(true);
          if (reauthStatus) reauthStatus.textContent = reauthMessage('');
          call('auth.reauth', { site: it.id }).then(function (r) {
            if (reauthStatus) reauthStatus.textContent = r && r.ok === true ? STR.uiSecrets10 : reauthMessage(r && r.error);
            refresh();
          }).catch(function () {
            if (reauthStatus) reauthStatus.textContent = reauthMessage('failed');
          }).then(function () { setReauthBusy(false); });
        });
        row.appendChild(b);
      }
      loginList.appendChild(row);
    });
    if (view.items.length) {
      var hint = document.createElement('div');
      hint.className = 'timer-hint secrets-hints';
      var pYt = document.createElement('p');
      pYt.textContent = STR.secretsYoutubeHint;
      hint.appendChild(pYt);
      var pNico = document.createElement('p');
      pNico.textContent = STR.secretsNicoSlotHint;
      hint.appendChild(pNico);
      loginList.appendChild(hint);
    }
  }
  function list_clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  var pairBtn = root.querySelector('#site-login-pair-btn');
  if (pairBtn) pairBtn.addEventListener('click', function () {
    // 既存のペアリング（clients パネルと同じ呼び出し）。コードを出すだけで、自動ではつながらない
    if (!isWindow || !can.write) return;
    call('clients.beginPairing', { name: STR.uiClients6, kind: 'extension' }).then(function (r) {
      if (pairCode) pairCode.textContent = r && r.ok !== false && r.code ? String(r.code) : '';
    }).catch(function () {});
  });
  function paint(rows) {
    var items = Array.isArray(rows) ? rows : [];
    currentSecrets = items;
    if (!items.length) {
      list.innerHTML = STR.uiSecrets1;
      return;
    }
    list.innerHTML = items.map(function (row) {
      var name = row && row.name ? String(row.name) : '';
      var del = '';
      if (isWindow && name) {
        del = '<button class="timer-btn" type="button" data-act="secret-remove" data-name="' + escapeHtml(name) + '"' + (can.write ? '' : ' disabled') + STR.uiSecrets2;
      }
      var tailText = row && row.tail ? ' / ' + escapeHtml(row.tail) : '';
      var meta = [escapeHtml(row && row.updatedAt), escapeHtml(row && row.size)].filter(Boolean).join(' / ') + tailText;
      return '<div class="secrets-vault-row"><div><strong>' + escapeHtml(name) + '</strong><div class="secrets-vault-meta">' + meta + '</div></div>' + del + '</div>';
    }).join('');
  }
  var refresh = function () {};
  function loadSecrets() {
    var loginRead = displayRead('sites.loginStatus'); // hub.getState と同時に読む
    return displayRead('hub.getState').then(function (state) {
      notePermissions(state && state.permissions); if (state && typeof state.confirmLive === 'boolean') confirmLiveWanted = state.confirmLive;
      isWindow = !!(state && state.clientId === 'local-window');
      if (state && !reauthBuilt) { buildReauthButtons(state.plugins); reauthBuilt = true; }
      var admin = root.querySelector('#secret-admin');
      if (admin) admin.hidden = !isWindow;
      var vaultDetails = root.querySelector('.secrets-vault-details');
      if (vaultDetails) vaultDetails.hidden = !isWindow;
      setReauthBusy(reauthBusy); // ボタンは画面の判定（ウィンドウか）が済む前に作られることがある。判定のあとで押せる状態に直す
      return loginRead.then(function (login) { paintLogin(login, state && state.plugins); }, function () { paintLogin(null); }).then(function () {
        if (!(typeof levelAtLeast === 'function' && levelAtLeast('advanced')) || !isWindow) { if (gcalBox) gcalBox.hidden = true; return; }
        return call('calendar.loginStatus', {}).then(function (st) { paintGcalSection(st); }, function () { paintGcalSection(null); });
      });
    }).catch(function () {}).then(function () {
      return displayRead('secrets.list');
    }).then(function (res) {
      if (!res || res.ok === false) {
        showStatus(res && res.error);
        paint([]);
        return;
      }
      showStatus('');
      paint(res.secrets);
    }).catch(function (err) {
      showStatus(err && err.message);
    });
  }
  list.addEventListener('click', function (ev) {
    var button = ev.target && ev.target.closest ? ev.target.closest('button') : null;
    if (!button || button.getAttribute('data-act') !== 'secret-remove') return;
    if (!isWindow || !can.write) return;
    call('secrets.remove', { name: button.getAttribute('data-name') }).then(function (res) {
      showStatus(res && res.ok === false ? res.error : '');
      refresh();
    }).catch(function (err) {
      showStatus(err && err.message);
    });
  });
  function reauthMessage(code) {
    if (!code) return STR.uiSecrets3;
    if (code === 'port-in-use') return STR.uiSecrets4;
    if (code === 'redirect-uri-unsupported') return STR.uiSecrets5;
    if (code === 'timeout') return STR.uiSecrets6;
    if (code === 'forbidden') return STR.uiSecrets7;
    return STR.uiSecrets8;
  }
  // ログインの結び直しのボタンは、OAuth でログインするサイト（manifest の site.login.type が oauth）の分だけ、サイトの並べる順で作る（計画 X・P1。サイトの名前を決め打ちしない）
  var reauthButtons = [];
  var reauthBuilt = false;
  var reauthAll = root.querySelector('#oauth-reauth-all');
  var oauthSites = [];
  var reauthBusy = false;
  function setReauthBusy(on) {
    reauthBusy = on;
    if (reauthAll) reauthAll.disabled = on || !isWindow || !can.write;
    for (var bi = 0; bi < reauthButtons.length; bi += 1) reauthButtons[bi].disabled = on || !isWindow || !can.write;
  }
  function buildReauthButtons(rows) {
    var holder = root.querySelector('#oauth-reauth-actions');
    if (!holder) return;
    reauthButtons.forEach(function (btn) { if (btn.parentNode) btn.parentNode.removeChild(btn); });
    reauthButtons = [];
    oauthSites = (Array.isArray(rows) ? rows : []).filter(function (r) {
      return r && r.site && r.site.login && r.site.login.type === 'oauth' && r.visible !== false && r.hidden !== true;
    }).sort(function (a, b) { return (Number(a.site.order) || 999) - (Number(b.site.order) || 999); })
      .map(function (r) { return { id: r.site.id, name: r.site.name || r.site.id }; });
    oauthSites.forEach(function (site) {
      var btn = document.createElement('button');
      btn.className = 'timer-btn';
      btn.type = 'button';
      btn.textContent = site.name + STR.secretsReauthOne;
      btn.setAttribute('data-auth-site', site.id);
      btn.addEventListener('click', function () {
        if (!isWindow || !can.write) return;
        if (!window.confirm(site.id + STR.uiSecrets9)) return;
        setReauthBusy(true);
        if (reauthStatus) reauthStatus.textContent = reauthMessage('');
        call('auth.reauth', { site: site.id }).then(function (res) {
          if (reauthStatus) reauthStatus.textContent = res && res.ok === true ? STR.uiSecrets10 : reauthMessage(res && res.error);
          refresh();
        }).catch(function () {
          if (reauthStatus) reauthStatus.textContent = reauthMessage('failed');
        }).then(function () { setReauthBusy(false); });
      });
      holder.insertBefore(btn, reauthAll);
      reauthButtons.push(btn);
    });
    if (reauthAll) {
      reauthAll.textContent = STR.secretsReauthAllLabel(oauthSites.length);
      reauthAll.hidden = !oauthSites.length;
    }
    setReauthBusy(false);
  }
  if (reauthAll) reauthAll.addEventListener('click', function () {
    if (!isWindow || !can.write) return;
    if (!window.confirm(STR.secretsReauthAllConfirm(oauthSites.map(function (s) { return s.name; })))) return;
    var order = oauthSites.map(function (s) { return s.id; });
    function nameOf(id) { for (var i = 0; i < oauthSites.length; i += 1) if (oauthSites[i].id === id) return oauthSites[i].name; return id; }
    var results = [];
    setReauthBusy(true);
    // 戻り先のポートは全サイトで共有なので、必ず 1 つ終わってから次を始める
    function next(i) {
      if (i >= order.length) {
        if (reauthStatus) reauthStatus.textContent = STR.secretsReauthAllDone(results);
        refresh();
        setReauthBusy(false);
        return;
      }
      if (reauthStatus) reauthStatus.textContent = STR.secretsReauthAllStep(nameOf(order[i]), i + 1, order.length);
      call('auth.reauth', { site: order[i] }).then(function (res) {
        results.push({ site: nameOf(order[i]), ok: !!(res && res.ok === true), error: res && res.error });
      }).catch(function () {
        results.push({ site: nameOf(order[i]), ok: false, error: 'failed' });
      }).then(function () { next(i + 1); });
    }
    next(0);
  });
  var nameEl = root.querySelector('#secret-name');
  var valueEl = root.querySelector('#secret-value');
  if (nameEl && valueEl) {
    nameEl.addEventListener('input', function () {
      var n = nameEl.value.trim();
      var hit = null;
      for (var i = 0; i < currentSecrets.length; i += 1) {
        if (currentSecrets[i] && currentSecrets[i].name === n) { hit = currentSecrets[i]; break; }
      }
      valueEl.placeholder = STR.secretPlaceholder(hit && hit.tail ? hit.tail : '');
    });
  }
  root.querySelector('#secret-save').addEventListener('click', function () {
    var name = nameEl ? nameEl.value : '';
    var value = valueEl ? valueEl.value : '';
    if (valueEl) valueEl.value = '';
    if (!isWindow || !can.write) return;
    call('secrets.set', { name: name, value: value }).then(function (res) {
      showStatus(res && res.ok === false ? res.error : '');
      refresh();
    }).catch(function (err) {
      showStatus(err && err.message);
    });
  });
  // Google カレンダー専用鍵（google.oauth）。上級だけ。サイト用 sites.setOAuthApp とは別経路。
  var gcalBox = root.querySelector('#gcal-oauth');
  var gcalForm = root.querySelector('#gcal-oauth-form');
  var gcalIdEl = root.querySelector('#gcal-oauth-client-id');
  var gcalSecEl = root.querySelector('#gcal-oauth-client-secret');
  var gcalSaveBtn = root.querySelector('#gcal-oauth-save');
  var gcalLoginBtn = root.querySelector('#gcal-oauth-login');
  var gcalRekeyBtn = root.querySelector('#gcal-oauth-rekey');
  var gcalStatus = root.querySelector('#gcal-oauth-status');
  var gcalStateEl = root.querySelector('#gcal-oauth-state');
  var gcalHaveKeys = false;
  var gcalShowForm = false;
  var gcalLinking = false;
  function paintGcalSection(loginRes) {
    if (!gcalBox) return;
    var advanced = typeof levelAtLeast === 'function' && levelAtLeast('advanced');
    if (!advanced || !isWindow) { gcalBox.hidden = true; return; }
    gcalBox.hidden = false;
    var title = root.querySelector('#gcal-oauth-title');
    var note = root.querySelector('#gcal-oauth-note');
    var guide = root.querySelector('#gcal-oauth-guide');
    var idLabel = root.querySelector('#gcal-oauth-id-label');
    var secLabel = root.querySelector('#gcal-oauth-secret-label');
    if (title) title.textContent = STR.secretsGcalTitle;
    if (note) note.textContent = STR.secretsGcalNote;
    if (guide) { guide.href = STR.gcalGuidePath; guide.textContent = STR.gcalGuideLink; }
    if (idLabel && gcalIdEl && idLabel.firstChild && idLabel.firstChild.nodeType === 3) idLabel.firstChild.textContent = STR.secretsGcalClientId + ' ';
    else if (idLabel && gcalIdEl) { while (idLabel.firstChild && idLabel.firstChild !== gcalIdEl) idLabel.removeChild(idLabel.firstChild); idLabel.insertBefore(document.createTextNode(STR.secretsGcalClientId + ' '), gcalIdEl); }
    if (secLabel && gcalSecEl) { while (secLabel.firstChild && secLabel.firstChild !== gcalSecEl) secLabel.removeChild(secLabel.firstChild); secLabel.insertBefore(document.createTextNode(STR.secretsGcalClientSecret + ' '), gcalSecEl); gcalSecEl.placeholder = STR.secretTailUnset; }
    if (gcalSaveBtn) gcalSaveBtn.textContent = STR.secretsGcalSave;
    var st = loginRes && loginRes.ok === true ? loginRes.state : null;
    var known = st === 'none' || st === 'keys-only' || st === 'logged-in' || st === 'expired';
    if (!known) {
      if (gcalStateEl) gcalStateEl.textContent = STR.gcalLoginUnknown;
      gcalHaveKeys = false;
    } else {
      gcalHaveKeys = st !== 'none';
      if (gcalStateEl && !gcalLinking) gcalStateEl.textContent = STR.gcalLoginState(st);
    }
    if (gcalForm) gcalForm.style.display = (!gcalHaveKeys || gcalShowForm) ? '' : 'none';
    if (gcalSaveBtn) { gcalSaveBtn.style.display = (!gcalHaveKeys || gcalShowForm) ? '' : 'none'; gcalSaveBtn.disabled = !can.write || gcalLinking; }
    if (gcalRekeyBtn) { gcalRekeyBtn.textContent = STR.loginRekey; gcalRekeyBtn.style.display = gcalHaveKeys && !gcalShowForm ? '' : 'none'; gcalRekeyBtn.disabled = !can.write; }
    if (gcalLoginBtn) {
      gcalLoginBtn.textContent = st === 'logged-in' ? STR.loginRelink : STR.gcalLogin;
      gcalLoginBtn.style.display = gcalHaveKeys && !gcalShowForm ? '' : 'none';
      gcalLoginBtn.disabled = !can.write || gcalLinking || !gcalHaveKeys;
    }
  }
  function runGcalLogin() {
    gcalLinking = true;
    if (gcalStatus) gcalStatus.textContent = STR.gcalLinking;
    return call('auth.reauth', { site: 'google' }).then(function (res) {
      if (gcalStatus) gcalStatus.textContent = res && res.ok === true ? STR.gcalLinkDone : STR.loginErr(res && res.error);
    }).catch(function () {
      if (gcalStatus) gcalStatus.textContent = STR.loginErr('failed');
    }).then(function () { gcalLinking = false; refresh(); });
  }
  if (gcalSaveBtn) gcalSaveBtn.addEventListener('click', function () {
    if (!isWindow || !can.write || gcalLinking) return;
    var body = { clientId: gcalIdEl ? gcalIdEl.value : '', clientSecret: gcalSecEl ? gcalSecEl.value : '' };
    if (gcalSecEl) gcalSecEl.value = '';
    gcalLinking = true;
    if (gcalStatus) gcalStatus.textContent = '';
    call('calendar.setOAuthApp', body).then(function (res) {
      gcalLinking = false;
      if (!res || res.ok === false) { if (gcalStatus) gcalStatus.textContent = STR.loginErr(res && res.error); paintGcalSection(null); return; }
      if (gcalIdEl) gcalIdEl.value = '';
      gcalShowForm = false;
      if (gcalStatus) gcalStatus.textContent = STR.secretsGcalSaved;
      return runGcalLogin();
    }).catch(function () { gcalLinking = false; if (gcalStatus) gcalStatus.textContent = STR.loginErr('failed'); });
  });
  if (gcalLoginBtn) gcalLoginBtn.addEventListener('click', function () {
    if (!isWindow || !can.write || gcalLinking || !gcalHaveKeys) return;
    if (!window.confirm(STR.gcalLinkConfirm)) return;
    runGcalLogin();
  });
  if (gcalRekeyBtn) gcalRekeyBtn.addEventListener('click', function () { gcalShowForm = true; paintGcalSection({ ok: true, state: gcalHaveKeys ? 'keys-only' : 'none' }); });

  refresh = watchDisplay(root, loadSecrets, function (msg) {
    return !!(msg && /^(auth|modes|plugin|feature|calendar)\./.test(msg.name || ''));
  });
}

registerPanel('secrets', initSecrets);
