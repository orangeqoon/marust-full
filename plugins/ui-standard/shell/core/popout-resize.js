'use strict';
// Dockview's retained overlays can wait on the hidden opener's animation clock.
// Keep their geometry in the owning popout realm, without moving/reloading content.
function createPopoutResize(options) {
  var dock = (options || {}).dockview;
  var records = new Map();
  function attach(target) {
    if (!target || target.closed || records.has(target)) return function () {};
    var disposed = false, pending = null, observed = new Set();
    var observer = target.ResizeObserver ? new target.ResizeObserver(schedule) : null;
    function update() {
      pending = null;
      if (disposed || target.closed) return;
      var refs = new Set();
      (dock && dock.panels || []).forEach(function (panel) {
        try {
          var group = panel.group;
          if (!group || group.activePanel !== panel || !group.element) return;
          var content = panel.view && panel.view.content && panel.view.content.element;
          if (!content || content.ownerDocument !== target.document) return;
          var overlay = content.closest('.dv-render-overlay');
          var ref = group.element.querySelector('.dv-content-container');
          if (!overlay || !ref || !overlay.parentElement || ref.ownerDocument !== target.document) return;
          refs.add(ref);
          var box = ref.getBoundingClientRect(), parent = overlay.parentElement.getBoundingClientRect();
          if (!(box.width > 0 && box.height > 0)) return;
          var values = {left: box.left - parent.left + overlay.parentElement.scrollLeft,
            top: box.top - parent.top + overlay.parentElement.scrollTop, width: box.width, height: box.height};
          Object.keys(values).forEach(function (key) {
            var value = Math.round(values[key] * 100) / 100 + 'px';
            if (overlay.style[key] !== value) overlay.style[key] = value;
          });
        } catch (_) { /* A tab can move or its window can close during layout. */ }
      });
      if (observer) {
        observed.forEach(function (ref) { if (!refs.has(ref)) observer.unobserve(ref); });
        refs.forEach(function (ref) { if (!observed.has(ref)) observer.observe(ref); });
      }
      observed = refs;
    }
    function schedule() {
      if (disposed || target.closed || pending !== null) return;
      pending = target.requestAnimationFrame(update);
    }
    var subscriptions = [];
    ['onDidLayoutChange', 'onDidActivePanelChange'].forEach(function (name) {
      if (dock && typeof dock[name] === 'function') subscriptions.push(dock[name](schedule));
    });
    function dispose() {
      if (disposed) return;
      disposed = true;
      if (pending !== null) target.cancelAnimationFrame(pending);
      target.removeEventListener('resize', schedule);
      target.removeEventListener('pagehide', onHide);
      if (observer) observer.disconnect();
      subscriptions.forEach(function (item) { if (item && item.dispose) item.dispose(); });
      observed.clear(); records.delete(target);
    }
    function onHide(event) { if (!event.persisted) dispose(); }
    target.addEventListener('resize', schedule);
    target.addEventListener('pagehide', onHide);
    records.set(target, dispose);
    schedule();
    return dispose;
  }
  return { attach: attach, detach: function (target) { var dispose = records.get(target); if (dispose) dispose(); },
    dispose: function () { Array.from(records.values()).forEach(function (dispose) { dispose(); }); } };
}
if (typeof module === 'object' && module.exports) module.exports = {createPopoutResize: createPopoutResize};
