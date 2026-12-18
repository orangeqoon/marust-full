'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PANEL = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'thumbnail', 'ui', 'panel.js'), 'utf8');

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(value) { this.values.add(value); }
  remove(value) { this.values.delete(value); }
  contains(value) { return this.values.has(value); }
}

class FakeElement {
  constructor(tag, id) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = id || '';
    this.type = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.files = [];
    this.textContent = '';
    this.innerHTML = '';
    this.src = '';
    this.className = '';
    this.classList = new FakeClassList();
    this.children = [];
    this.parentNode = null;
    this.listeners = Object.create(null);
    this.attributes = Object.create(null);
  }
  addEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn); }
  dispatchEvent(event) {
    const item = event || { type: '' };
    item.target = item.target || this;
    (this.listeners[item.type] || []).slice().forEach((fn) => fn(item));
    return true;
  }
  click() { this.dispatchEvent({ type: 'click' }); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((item) => item !== child); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
}

class FakeDocument {
  constructor() {
    this.hidden = false;
    this.listeners = Object.create(null);
    this.elements = Object.create(null);
    [
      ['file', 'input'], ['drop', 'div'], ['status', 'p'], ['preview', 'img'], ['send', 'button'],
      ['check', 'button'], ['screenshot', 'button'], ['mode-state', 'strong'], ['mode-detail', 'span'],
      ['source-info', 'p'], ['transform-info', 'p'], ['video-youtube', 'select'], ['video-id-youtube', 'input'],
      ['video-niconico', 'select'], ['video-id-niconico', 'input'], ['immediate', 'input'],
      ['clipboard-enabled', 'input'], ['watcher-state', 'p'], ['pending', 'p'], ['jobs', 'ul'],
      ['context-menu-enabled','input'], ['context-menu-repair','button'], ['context-menu-state','p']
    ].forEach(([id, tag]) => { this.elements[id] = new FakeElement(tag, id); });
    this.elements.file.type = 'file';
    this.elements.send.type = 'button';
    this.elements.check.type = 'button';
    this.elements.screenshot.type = 'button';
    this.elements.immediate.type = 'checkbox';
    this.elements['clipboard-enabled'].type = 'checkbox';
    this.siteChoices = ['youtube', 'niconico'].map((value) => {
      const el = new FakeElement('input'); el.type = 'checkbox'; el.value = value; el.className = 'site-choice'; return el;
    });
  }
  getElementById(id) { return this.elements[id] || null; }
  querySelectorAll(selector) {
    if (selector === '.site-choice') return this.siteChoices.slice();
    if (selector === '.site-choice:checked') return this.siteChoices.filter((el) => el.checked);
    return [];
  }
  addEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn); }
  dispatchEvent(event) { (this.listeners[event.type] || []).slice().forEach((fn) => fn(event)); }
  createElement(tag) {
    const el = new FakeElement(tag);
    if (String(tag).toLowerCase() === 'video') {
      el.videoWidth = 1280; el.videoHeight = 720;
      el.play = () => Promise.resolve();
    }
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({ drawImage: () => { if (this.throwScreenshot) throw new Error('draw-failed'); } });
      el.toDataURL = () => 'data:image/jpeg;base64,YWJj';
    }
    return el;
  }
}

class FakeReader {
  readAsDataURL(blob) {
    setImmediate(() => {
      this.result = 'data:' + (blob.type || 'image/jpeg') + ';base64,' + (blob.base64 || 'YWJj');
      if (this.onload) this.onload();
    });
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function fakeFile(name, base64) {
  const file = { name, type: 'image/jpeg', size: Math.ceil((base64.length * 3) / 4) };
  file.slice = () => ({ type: file.type, base64 });
  return file;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function main() {
  let saveFails = false; let captureFails = false;
  const document = new FakeDocument();
  const calls = [];
  const previewWaiters = Object.create(null);
  let importCounter = 0;
  let statusCounter = 0;
  const stream = { stopped: 0, getTracks() { return [{ stop: () => { this.stopped += 1; } }]; } };
  const statusRows = [
    { ok: true, mode: 'live', configured: true, settings: {
      version: 2,
      sites: ['youtube', 'niconico'],
      immediate: false,
      clipboardEnabled: true,
      targets: {
        youtube: { video: 'explicit', videoId: 'yt123456' },
        niconico: { video: 'explicit', videoId: 'lv123456' }
      }
    }, watcher: { enabled: true, state: 'running' }, jobs: [], pendingFile: '' },
    { ok: true, mode: 'live', configured: true, settings: {
      version: 2,
      sites: ['youtube', 'niconico'],
      immediate: false,
      clipboardEnabled: true,
      targets: {
        youtube: { video: 'explicit', videoId: 'yt123456' },
        niconico: { video: 'explicit', videoId: 'lv123456' }
      }
    }, watcher: { enabled: true, state: 'running' }, jobs: [{
      id: 'job-fail', state: 'partial', createdAt: '2026-11-07T00:00:00Z', results: [
        { site: 'youtube', ok: false, error: 'forbidden' }, { site: 'niconico', ok: true, videoId: 'lv123456' }
      ]
      }, {
        id: 'job-pending', state: 'pending', createdAt: '2026-11-07T00:01:00Z', file: '/tmp/pending.jpg', sites: ['youtube', 'niconico'], results: []
      }], pendingFile: '/tmp/pending.jpg' }
  ];
  const bridge = {
    call(method, params) {
      calls.push({ method, params });
      if (method === 'thumbnail.contextMenuSetEnabled') return Promise.resolve({ok:true,enabled:params.enabled,state:params.enabled?'installed':'uninstalled'});
      if (method === 'thumbnail.contextMenuRepair') return Promise.resolve({ok:true,state:'installed'});
      if (method === 'thumbnail.status') {
        return Promise.resolve(statusRows[Math.min(statusCounter++, statusRows.length - 1)]);
      }
      if (method === 'thumbnail.preferences') return Promise.resolve(saveFails ? { ok: false, error: 'settings-save-failed' } : { ok: true, settings: params });
      if (method === 'thumbnail.importBegin') return Promise.resolve({ ok: true, importId: 'import-' + (++importCounter) });
      if (method === 'thumbnail.importChunk') return Promise.resolve({ ok: true });
      if (method === 'thumbnail.importCommit') return Promise.resolve({ ok: true, file: '/data/' + (params.importId === 'import-1' ? 'a.jpg' : 'b.jpg') });
      if (method === 'thumbnail.captureReady') return Promise.resolve(captureFails ? { ok: false, error: 'capture-save-failed' } : { ok: true, jobId: 'job-immediate', state: 'processing' });
      if (method === 'thumbnail.check') return Promise.resolve({ ok: true, width: 1920, height: 1080, bytes: 40, fit: 'cover' });
      if (method === 'thumbnail.preview') {
        const key = params.file;
        const wait = deferred(); previewWaiters[key] = wait;
        return wait.promise;
      }
      if (method === 'thumbnail.applyFile') return Promise.resolve({ ok: true, jobId: params.jobId || 'job-manual', state: 'processing' });
      throw new Error('unexpected bridge call: ' + method);
    }
  };
  const parent = {};
  const messageListeners = [];
  const window = {
    thumbnailBridge: bridge,
    setInterval: (fn) => { window.poll = fn; return 1; },
    clearInterval: () => { window.poll = null; },
    requestAnimationFrame: (fn) => setImmediate(fn),
    addEventListener(name, fn) { if (name === "message") messageListeners.push(fn); }
  };
  const sandbox = {
    window,
    parent,
    Event: class { constructor(type) { this.type = type; } },
    document,
    thumbnailBridge: bridge,
    navigator: { mediaDevices: { getDisplayMedia: () => Promise.resolve(stream) } },
    FileReader: FakeReader,
    Blob: function Blob(parts, options) { this.type = options && options.type || ''; this.base64 = parts[0] && parts[0].base64 || 'YWJj'; },
    Uint8Array,
    Promise,
    setImmediate,
    setTimeout,
    clearTimeout,
    console,
    Math,
    String,
    Number,
    Array,
    Object
  };
  vm.runInNewContext(PANEL, sandbox, { filename: 'panel.js' });
  await flush();

  assert.strictEqual(document.elements['video-youtube'].value, 'explicit');
  assert.strictEqual(document.elements['video-id-youtube'].value, 'yt123456');
  assert.strictEqual(document.elements['video-id-niconico'].value, 'lv123456');
  assert.strictEqual(document.elements['clipboard-enabled'].checked, true);
  assert.match(document.elements['watcher-state'].textContent, /監視/);
  document.elements['context-menu-enabled'].checked=true;
  document.elements['context-menu-enabled'].dispatchEvent({type:'change'});await flush();
  assert.match(document.elements['context-menu-state'].textContent,/登録済み/);
  document.elements['context-menu-repair'].click();await flush();
  assert.ok(calls.some(row=>row.method==='thumbnail.contextMenuRepair'));
  assert.strictEqual(document.elements['context-menu-enabled'].disabled,false);

  const first = fakeFile('a.jpg', 'QUFB');
  const second = fakeFile('b.jpg', 'QkJC');
  document.elements.file.files = [first];
  document.elements.file.dispatchEvent({ type: 'change' });
  await flush();
  await flush();
  document.elements.file.files = [second];
  document.elements.file.dispatchEvent({ type: 'change' });
  await flush();
  await flush();

  const previewCalls = calls.filter((row) => row.method === 'thumbnail.preview');
  assert.ok(previewCalls.length >= 2, 'both selected files should be inspected');
  previewWaiters['/data/b.jpg'].resolve({ ok: true, width: 1280, height: 720, bytes: 20, previewDataUrl: 'data:image/jpeg;base64,B' });
  await flush();
  previewWaiters['/data/a.jpg'].resolve({ ok: true, width: 1280, height: 720, bytes: 20, previewDataUrl: 'data:image/jpeg;base64,A' });
  await flush();
  assert.strictEqual(document.elements.preview.src, 'data:image/jpeg;base64,B', 'stale preview must not replace latest selection');
  assert.strictEqual(calls.filter((row) => row.method === 'thumbnail.applyFile').length, 0, 'preview must never auto-send');
  assert.strictEqual(calls.filter((row) => row.method === 'thumbnail.importImage').length, 0, 'pathless file import uses chunk API');

  document.elements.immediate.checked = true;
  document.elements.immediate.dispatchEvent({ type: 'change' });
  document.elements.file.files = [fakeFile('c.jpg', 'Q0ND')];
  document.elements.file.dispatchEvent({ type: 'change' });
  await flush();
  await flush();
  const captureAt = calls.findIndex((row) => row.method === 'thumbnail.captureReady');
  const previewAt = calls.findIndex((row) => row.method === 'thumbnail.preview' && row.params.file === '/data/c.jpg');
  assert.ok(captureAt !== -1, 'immediate selection must be accepted by backend');
  assert.ok(captureAt < previewAt || previewAt === -1, 'captureReady must not wait for preview');

  await window.poll();
  await flush();
  assert.strictEqual(calls.filter((row) => row.method === 'thumbnail.clearPending').length, 0, 'polling must not clear pending files');
  assert.strictEqual(calls.filter((row) => row.method === 'thumbnail.applyFile').length, 0, 'polling must not auto-send pending jobs');
  const openPending = document.elements.jobs.children.reduce((found, child) => found.concat(child.children || []), []).find((child) => child.className === 'open-pending');
  assert.ok(openPending, 'each pending job must have an explicit select control');
  openPending.click();
  await flush();
  previewWaiters['/tmp/pending.jpg'].resolve({ ok: true, width: 1280, height: 720, bytes: 20, previewDataUrl: 'data:image/jpeg;base64,P' });
  await flush();
  assert.strictEqual(document.elements.send.disabled, false, 'an explicitly selected pending job remains manually sendable');
  document.elements.send.click();
  await flush();
  const pendingApply = calls.filter((row) => row.method === 'thumbnail.applyFile').pop();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(pendingApply.params)), { jobId: 'job-pending', sites: ['youtube', 'niconico'] });
  const retry = document.elements.jobs.children.reduce((found, child) => found.concat(child.children || []), []).find((child) => child.className === 'retry-job');
  assert.ok(retry, 'failed site must have an explicit retry control');
  retry.click();
  await flush();
  const retryCall = calls.filter((row) => row.method === 'thumbnail.applyFile').pop();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(retryCall.params)), { jobId: 'job-fail', sites: ['youtube'] });

  document.throwScreenshot = true;
  document.elements.screenshot.click();
  await flush();
  await flush();
  assert.strictEqual(stream.stopped, 1, 'capture stream must stop even after import/capture failure');

  document.elements.immediate.checked = false;
  document.elements.immediate.dispatchEvent({ type: 'change' });
  await flush();
  document.elements.file.files = [fakeFile('d.jpg', 'RERE')];
  document.elements.file.dispatchEvent({ type: 'change' });
  await flush(); await flush();
  previewWaiters['/data/b.jpg'].resolve({ ok: true, width: 1280, height: 720, bytes: 20, previewDataUrl: 'data:image/jpeg;base64,D' });
  await flush();
  saveFails = true;
  assert.strictEqual(document.elements.send.disabled, false, 'new local image must be ready before save-failure reproduction');
  document.elements['video-id-youtube'].value = 'new-target';
  document.elements['video-id-youtube'].dispatchEvent({ type: 'change' });
  await flush();
  const beforeFailedSave = calls.filter(row => row.method === 'thumbnail.applyFile').length;
  document.elements.preview.click();
  await flush(); await flush();
  assert.strictEqual(calls.filter(row => row.method === 'thumbnail.applyFile').length, beforeFailedSave, 'failed setting persistence must block transmission to the old target');

  saveFails = false; captureFails = true;
  document.elements.immediate.checked = true;
  document.elements.immediate.dispatchEvent({ type: 'change' });
  document.elements.file.files = [fakeFile('e.jpg', 'RUVF')];
  document.elements.file.dispatchEvent({ type: 'change' });
  await flush(); await flush();
  previewWaiters['/data/b.jpg'].resolve({ ok: true, width: 1280, height: 720, bytes: 20, previewDataUrl: 'data:image/jpeg;base64,E' });
  await flush();
  assert.match(document.elements.status.textContent, /受付に失敗/, 'preview success must not hide capture failure');
  assert.doesNotMatch(document.elements.status.textContent, /受付しました/);
  const beforeRestore = calls.filter(c => c.method === 'thumbnail.captureReady' || c.method === 'thumbnail.applyFile').length;
  const snapshot = window.marustPanelStateAdapter.capture();
  window.marustPanelStateAdapter.restore(snapshot);
  await flush(); await flush();
  assert.strictEqual(calls.filter(c => c.method === 'thumbnail.captureReady' || c.method === 'thumbnail.applyFile').length, beforeRestore, 'restoring selection never resubmits');
  for (const fn of messageListeners) fn({source:parent,data:{type:'marust:panel-activity',active:false}});
  assert.strictEqual(window.poll,null,'inactive tab stops status polling');
  for (const fn of messageListeners) fn({source:{},data:{type:'marust:panel-activity',active:true}});
  assert.strictEqual(window.poll,null,'foreign activity message ignored');
  for (const fn of messageListeners) fn({source:parent,data:{type:'marust:panel-activity',active:true}});
  assert.strictEqual(typeof window.poll,'function','active tab resumes polling');
  console.log('[marust] thumbnail UI tests passed');
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
