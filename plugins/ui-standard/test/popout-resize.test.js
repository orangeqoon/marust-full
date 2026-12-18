'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createPopoutResize} = require('../shell/core/popout-resize');
function fixture() {
  const events = new Map(), frames = new Map(), subscriptions = [];
  let serial = 0, writes = 0;
  const observed = new Set();
  const target = {document: {}, closed: false, requestAnimationFrame(fn) {frames.set(++serial, fn); return serial;}, cancelAnimationFrame(id) {frames.delete(id);},
    addEventListener(name, fn) {events.set(name, fn);}, removeEventListener(name) {events.delete(name);},
    ResizeObserver: class {constructor(fn) {this.fn = fn;} observe(ref) {observed.add(ref);} unobserve(ref) {observed.delete(ref);} disconnect() {observed.clear();}}};
  const dock = {panels: [], onDidLayoutChange(fn) {subscriptions.push(fn); return {dispose() {subscriptions.splice(subscriptions.indexOf(fn), 1);}};}};
  function panel(left = 0, width = 400) {
    const rect = {left, top: 30, width, height: 280};
    const ref = {ownerDocument: target.document, getBoundingClientRect: () => rect};
    const overlay = {style: new Proxy({}, {set(o, k, v) {writes++; o[k] = v; return true;}}), parentElement: {scrollLeft: 0, scrollTop: 0, getBoundingClientRect: () => ({left: 0, top: 0})}};
    const content = {ownerDocument: target.document, closest: () => overlay};
    const p = {view: {content: {element: content}}, group: {element: {querySelector: () => ref}}};
    p.group.activePanel = p; dock.panels.push(p);
    return {p, rect, ref, overlay};
  }
  const control = createPopoutResize({dockview: dock});
  function flush() {const queue = [...frames.values()]; frames.clear(); queue.forEach(fn => fn());}
  return {target, dock, events, frames, subscriptions, observed, panel, control, flush, writes: () => writes};
}
test('owner-window animation clock corrects shrink/grow and skips unchanged style writes', () => {
  const f = fixture(), p = f.panel(); f.control.attach(f.target); f.flush();
  assert.equal(p.overlay.style.width, '400px');
  const count = f.writes(); f.events.get('resize')(); f.flush(); assert.equal(f.writes(), count);
  p.rect.width = 180; f.events.get('resize')(); f.flush(); assert.equal(p.overlay.style.width, '180px');
  p.rect.width = 900; f.events.get('resize')(); f.flush(); assert.equal(p.overlay.style.width, '900px');
});
test('split groups get distinct bounds, inactive and other-window panels untouched', () => {
  const f = fixture(), a = f.panel(0, 300), b = f.panel(300, 500), inactive = f.panel(), other = f.panel();
  inactive.p.group.activePanel = null; other.p.view.content.element.ownerDocument = {};
  f.control.attach(f.target); f.flush();
  assert.equal(a.overlay.style.width, '300px'); assert.equal(b.overlay.style.left, '300px');
  assert.equal(b.overlay.style.width, '500px'); assert.deepEqual(inactive.overlay.style, {}); assert.deepEqual(other.overlay.style, {});
  assert.equal(f.observed.size, 2);
});
test('rapid resize coalesces, zero geometry is ignored, close disposes frames/observers/events/subscriptions', () => {
  const f = fixture(), p = f.panel(); f.control.attach(f.target); f.control.attach(f.target);
  for (let n = 0; n < 10; n++) f.events.get('resize')();
  assert.equal(f.frames.size, 1); f.flush();
  p.rect.width = 0; f.events.get('resize')(); f.flush(); assert.equal(p.overlay.style.width, '400px');
  f.events.get('resize')(); const late = [...f.frames.values()][0];
  f.control.dispose(); assert.equal(f.frames.size, 0); assert.equal(f.events.size, 0); assert.equal(f.observed.size, 0); assert.equal(f.subscriptions.length, 0);
  p.rect.width = 999; late(); assert.equal(p.overlay.style.width, '400px');
});
test('tab moves remove old observations and bfcache does not tear down live binding', () => {
  const f = fixture(), p = f.panel(); f.control.attach(f.target); f.flush();
  f.events.get('pagehide')({persisted: true}); assert.equal(f.events.has('resize'), true);
  p.p.view.content.element.ownerDocument = {}; f.subscriptions[0](); f.flush(); assert.equal(f.observed.size, 0);
  f.events.get('pagehide')({persisted: false}); assert.equal(f.events.size, 0);
});
