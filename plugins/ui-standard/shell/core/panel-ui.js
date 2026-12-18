'use strict';
// UI routing only. API authorization remains in plugin-host.
function createPanelUiRouter(mainWindow) {
  var windows = new Map(), owners = Object.create(null), snapshots = new WeakMap();
  function capture(event) {
    var target = event.currentTarget;
    if (!target || !event.data || ['marust:ui', 'marust:relay', 'marust:panel-state', 'marust:panel-state-ready'].indexOf(event.data.type) === -1) return;
    var frames = target.document.querySelectorAll('iframe.plugin-host-frame');
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow !== event.source) continue;
      var match = /^\/plugins\/([a-z][a-z0-9-]*)\/ui\//.exec(frames[i].getAttribute('src') || '');
      if (!match) return;
      if (event.data.type === 'marust:panel-state') {
        try {
          var json = JSON.stringify(event.data.state);
          if (typeof json === 'string' && json.length <= 131072) snapshots.set(frames[i], JSON.parse(json));
        } catch (_) { /* malformed, unsupported or oversized state */ }
      } else if (event.data.type === 'marust:panel-state-ready') {
        var state = snapshots.get(frames[i]);
        {
          var message = { type: 'marust:panel-state-restore', state: state || null };
          if (target === mainWindow) frames[i].contentWindow.postMessage(message, '*');
          else if (typeof target.marustPostToPanel === 'function') target.marustPostToPanel(frames[i].contentWindow, message);
        }
      } else owners[match[1]] = frames[i];
      return;
    }
  }
  var router = {
    attach: function (target) {
      if (!target || windows.has(target)) return;
      target.addEventListener('message', capture, true);
      var closed = function () { router.detach(target); };
      windows.set(target, closed);
      target.addEventListener('unload', closed);
    },
    detach: function (target) {
      var closed = windows.get(target);
      if (!closed) return;
      windows.delete(target);
      try { target.removeEventListener('unload', closed); } catch (_) {}
      try { target.removeEventListener('message', capture, true); } catch (_) { /* closed */ }
      Object.keys(owners).forEach(function (id) { if (owners[id].ownerDocument.defaultView === target) delete owners[id]; });
    },
    owner: function (pluginId) {
      var frame = owners[pluginId];
      var target = frame && frame.isConnected !== false && frame.ownerDocument.defaultView;
      return target && !target.closed ? target : mainWindow;
    },
    dispose: function () {
      var self = this;
      Array.from(windows.keys()).forEach(function (target) { self.detach(target); });
      owners = Object.create(null);
    }
  };
  return router;
}
if (typeof module !== 'undefined' && module.exports) module.exports = { createPanelUiRouter: createPanelUiRouter };
