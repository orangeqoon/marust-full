'use strict';
(function () {
  var seq = 0; var waiting = {};
  function request(method, params) {
    seq += 1; var id = 'thumbnail-' + seq;
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { delete waiting[id]; resolve({ ok: false, error: 'timeout' }); }, 120000);
      waiting[id] = function (value) { clearTimeout(timer); delete waiting[id]; resolve(value); };
      parent.postMessage({ type: 'marust:call', id: id, method: method, params: params || {} }, '*');
    });
  }
  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var msg = event.data || {};
    if (msg.type === 'marust:result' && waiting[msg.id]) { waiting[msg.id](msg.result); return; }
    var isTheme = msg.name === 'theme';
    if (msg.type !== 'marust:event' || !isTheme) return;
    var vars = msg.payload && msg.payload.vars && typeof msg.payload.vars === 'object' ? msg.payload.vars : {};
    var names = ['bg', 'panel', 'panel-2', 'line', 'line-2', 'text', 'muted', 'accent', 'ok', 'warn', 'skip', 'danger', 'input-bg', 'tab-bar-bg', 'tab-active-bg', 'tab-inactive-bg'];
    var color = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$/;
    names.forEach(function (name) { var value = vars[name]; if (typeof value === 'string' && color.test(value)) document.documentElement.style.setProperty('--' + name, value); else document.documentElement.style.removeProperty('--' + name); });
    document.documentElement.style.setProperty('color-scheme', msg.payload && msg.payload.colorScheme === 'light' ? 'light' : 'dark');
  });
  window.thumbnailBridge = { call: request };
}());
