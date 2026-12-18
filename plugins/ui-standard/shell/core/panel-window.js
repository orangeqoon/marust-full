(function (root, factory) {
  var createPanelWindowManager = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = createPanelWindowManager;
  if (root) root.createPanelWindowManager = createPanelWindowManager;
}(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  function isClosed(target) {
    try {
      return !!(target && target.closed === true);
    } catch (_) {
      return true;
    }
  }

  function createPanelWindowManager(options) {
    var opts = options || {};
    var pluginHost = opts.pluginHost || null;
    var applyTheme = typeof opts.applyTheme === 'function' ? opts.applyTheme : function () {};
    var fallbackWindow = opts.window || (typeof window !== 'undefined' ? window : null);
    var records = [];
    var disposed = false;

    function hostAttach(target) {
      if (!pluginHost || typeof pluginHost.attachWindow !== 'function') return;
      try { pluginHost.attachWindow(target); } catch (_) { /* 閉じた窓や古い host */ }
    }

    function hostDetach(target) {
      if (!pluginHost || typeof pluginHost.detachWindow !== 'function') return;
      try { pluginHost.detachWindow(target); } catch (_) { /* 閉じた窓 */ }
    }

    function removeUnloadListener(record) {
      if (!record.listening || !record.target || typeof record.target.removeEventListener !== 'function') return;
      try { record.target.removeEventListener('unload', record.onUnload); } catch (_) { /* 閉じた窓 */ }
      record.listening = false;
    }

    function removeRecord(record) {
      var index = records.indexOf(record);
      if (index === -1) return false;
      records.splice(index, 1);
      removeUnloadListener(record);
      hostDetach(record.target);
      return true;
    }

    function recordFor(target) {
      var i;
      for (i = 0; i < records.length; i += 1) {
        if (records[i].target === target) return records[i];
      }
      return null;
    }

    function attach(target) {
      if (disposed || !target || isClosed(target) || recordFor(target)) return false;

      var record = { target: target, onUnload: null, listening: false };
      record.onUnload = function () { removeRecord(record); };
      records.push(record);

      if (typeof target.addEventListener === 'function' && typeof target.removeEventListener === 'function') {
        try {
          target.addEventListener('unload', record.onUnload);
          record.listening = true;
        } catch (_) { /* 閉じた窓 */ }
      }
      try { applyTheme(target); } catch (_) { /* テーマ反映は窓の寿命を変えない */ }
      if (records.indexOf(record) !== -1 && !isClosed(target)) hostAttach(target);
      return true;
    }

    function detach(target) {
      var record = recordFor(target);
      return record ? removeRecord(record) : false;
    }

    function owner(element) {
      var doc = null;
      var ownerWindow = null;
      try { doc = element && element.ownerDocument; } catch (_) { doc = null; }
      try { ownerWindow = doc && doc.defaultView; } catch (_) { ownerWindow = null; }
      return ownerWindow || fallbackWindow || null;
    }

    function notify(target) {
      try {
        if (!target || typeof target.dispatchEvent !== 'function' || typeof target.Event !== 'function') return;
        target.dispatchEvent(new target.Event('marust:panel-window-changed'));
      } catch (_) { /* 閉じた窓、または古い WebView */ }
    }

    function refresh() {
      if (disposed) return 0;
      var active = 0;
      records.slice().forEach(function (record) {
        if (records.indexOf(record) === -1) return;
        if (isClosed(record.target)) {
          removeRecord(record);
          return;
        }
        active += 1;
        try { applyTheme(record.target); } catch (_) { /* 別窓ごとに継続 */ }
        if (records.indexOf(record) !== -1 && !isClosed(record.target)) notify(record.target);
      });
      return active;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      records.slice().forEach(removeRecord);
    }

    return {
      attach: attach,
      detach: detach,
      owner: owner,
      refresh: refresh,
      dispose: dispose
    };
  }

  createPanelWindowManager.createPanelWindowManager = createPanelWindowManager;
  return createPanelWindowManager;
}));
