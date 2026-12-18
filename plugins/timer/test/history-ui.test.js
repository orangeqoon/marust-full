'use strict';

/* 外部 DOM パッケージに依存しない、履歴画面の小さな fake DOM 試験。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'ui', 'history.js'), 'utf8');

class FakeElement {
  constructor(tag, id) {
    this.tagName = tag.toUpperCase();
    this.id = id || '';
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.style = {};
    this.value = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.className = '';
    this.href = '';
    this.download = '';
  }

  appendChild(node) {
    if (!node) return node;
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node) {
    const at = this.children.indexOf(node);
    if (at >= 0) this.children.splice(at, 1);
    node.parentNode = null;
    return node;
  }

  replaceChild(next, previous) {
    const at = this.children.indexOf(previous);
    if (at >= 0) {
      this.children[at] = next;
      next.parentNode = this;
      previous.parentNode = null;
    }
    return previous;
  }

  addEventListener(name, fn) {
    (this.listeners[name] || (this.listeners[name] = [])).push(fn);
  }

  dispatch(name, event) {
    (this.listeners[name] || []).forEach((fn) => fn(event || { preventDefault() {} }));
  }

  click() { this.dispatch('click', { preventDefault() {} }); }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }

  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      if (selector === '[data-write]' && Object.prototype.hasOwnProperty.call(node.attributes, 'data-write')) found.push(node);
      node.children.forEach(visit);
    };
    this.children.forEach(visit);
    return found;
  }

  get firstChild() { return this.children[0] || null; }
}

class FakeDocument extends FakeElement {
  constructor() {
    super('#document');
    this.byId = {};
    this.hidden = false;
    this.visibilityState = 'visible';
    this.body = new FakeElement('body');
    this.appendChild(this.body);
  }

  add(id, tag) {
    const node = new FakeElement(tag || 'div', id);
    this.byId[id] = node;
    return node;
  }

  getElementById(id) { return this.byId[id] || null; }
  createElement(tag) { return new FakeElement(tag); }
}

function makeDocument() {
  const document = new FakeDocument();
  [
    ['notice', 'p'], ['filters', 'form'], ['filter-from', 'input'], ['filter-to', 'input'],
    ['filter-query', 'input'], ['filter-status', 'select'], ['filter-submit', 'button'],
    ['timezone', 'span'], ['summary-total', 'p'], ['summary-days', 'ul'], ['csv', 'button'],
    ['list-status', 'p'], ['history-rows', 'tbody'], ['empty', 'p'], ['prev', 'button'],
    ['next', 'button'], ['page-label', 'span'], ['archives-refresh', 'button'],
    ['archives-status', 'p'], ['archives-list', 'ul'], ['archives-empty', 'p'],
    ['history-settings', 'form'], ['max-rows', 'input'], ['retention-days', 'input'],
    ['history-settings-save', 'button'], ['calendar-settings-section', 'section'],
    ['calendar-status', 'p'], ['calendar-settings', 'form'], ['calendar-id', 'input'],
    ['merge-gap', 'input'], ['min-event-seconds', 'input'], ['calendar-settings-save', 'button']
  ].forEach(([id, tag]) => document.add(id, tag));
  document.byId['filter-status'].value = '';
  document.byId['max-rows'].value = '5000';
  document.byId['retention-days'].value = '90';
  document.byId['merge-gap'].value = '10';
  document.byId['min-event-seconds'].value = '60';
  document.byId['calendar-settings-section'].hidden = true;
  return document;
}

function setup() {
  const document = makeDocument();
  const calls = [];
  const timers = [];
  const observers = [];
  const anchors = [];
  const parent = {
    postMessage(message) { calls.push(message); },
  };
  const window = {
    document,
    parent,
    location: { origin: 'http://test.invalid' },
    listeners: {},
    addEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn); },
    dispatch(name, event) { (this.listeners[name] || []).forEach((fn) => fn(event)); },
    setTimeout(fn) { const handle = { fn, unref() {} }; timers.push(handle); return handle; },
    clearTimeout(handle) { const at = timers.indexOf(handle); if (at >= 0) timers.splice(at, 1); },
    IntersectionObserver: class FakeIntersectionObserver {
      constructor(callback) { this.callback = callback; this.targets = []; this.disconnected = false; observers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.disconnected = true; this.targets = []; }
      trigger(entries) { if (!this.disconnected) this.callback(entries); }
    },
    Blob: class FakeBlob { constructor(parts, options) { this.parts = parts; this.options = options; } },
    URL: {
      createObjectURL(blob) { window.lastBlob = blob; return 'blob:history'; },
      revokeObjectURL() {},
    },
  };
  document.createElement = function (tag) {
    const node = new FakeElement(tag);
    if (tag === 'a') anchors.push(node);
    return node;
  };
  const context = { window, document, Intl, Promise, Number, Object, String, Array, Date, Math, RegExp, JSON };
  vm.runInNewContext(SOURCE, context, { filename: 'history.js' });
  const api = window.__timerHistory;
  assert.ok(api, '履歴 API が公開される');
  return { document, window, calls, timers, observers, anchors, api };
}

function reply(world, method, result) {
  const message = world.calls.find((item) => item.type === 'marust:call' && item.method === method && !item.replied);
  assert.ok(message, method + ' の呼び出し');
  message.replied = true;
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:result', id: message.id, result } });
}

function row(title, sync) {
  return {
    runId: 'run-1', sessionId: 'session-1', title, category: 'ゲーム',
    startedAt: '2026-10-27T23:30:00.000Z', endedAt: '2026-10-28T00:31:05.000Z',
    elapsedSec: 3665, state: 'completed', sync: { state: sync, updatedAt: '2026-10-28T00:31:06.000Z' }
  };
}

async function settle() { await new Promise((resolve) => setImmediate(resolve)); }

(async () => {
  const world = setup();
  const initial = world.calls.filter((item) => item.type === 'marust:call').map((item) => item.method);
  ['plugin.timer.historySettings', 'plugin.timer.historyCalendarSettings', 'plugin.timer.historyArchives', 'plugin.timer.historyList', 'plugin.timer.historySummary']
    .forEach((method) => assert.ok(initial.includes(method), method));
  reply(world, 'plugin.timer.historySettings', { ok: true, maxRows: 5000, retentionDays: 90 });
  reply(world, 'plugin.timer.historyCalendarSettings', { ok: false, error: 'unavailable' });
  reply(world, 'plugin.timer.historyArchives', { ok: true, rows: [], total: 0, offset: 0, limit: 50 });
  reply(world, 'plugin.timer.historyList', { ok: true, rows: [row('<img>題名', 'error')], total: 1, offset: 0, limit: 50 });
  reply(world, 'plugin.timer.historySummary', { ok: true, days: [{ date: '2026-10-28', seconds: 3665 }], totalSeconds: 3665 });
  await settle();
  assert.strictEqual(world.document.getElementById('history-rows').children.length, 1);
  assert.ok(world.document.getElementById('history-rows').children[0].children.some((cell) => cell.textContent === '<img>題名'), 'タイトルは textContent');
  assert.strictEqual(world.api.formatSeconds(3665), '01:01:05');

  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:event', name: 'perm', payload: { read: true, write: false } } });
  const deleteButton = world.document.getElementById('history-rows').children[0].children[7].children[0].children[0];
  assert.strictEqual(deleteButton.disabled, true, '読み取り専用では削除不可');

  const from = world.document.getElementById('filter-from');
  const to = world.document.getElementById('filter-to');
  const query = world.document.getElementById('filter-query');
  const status = world.document.getElementById('filter-status');
  from.value = '2026-10-28'; to.value = '2026-10-28'; query.value = '題名'; status.value = 'error';
  world.document.getElementById('filters').dispatch('submit', { preventDefault() {} });
  const filteredList = world.calls.filter((item) => item.method === 'plugin.timer.historyList').pop();
  const filteredSummary = world.calls.filter((item) => item.method === 'plugin.timer.historySummary').pop();
  assert.strictEqual(JSON.stringify(filteredList.params), JSON.stringify({ timeZone: world.api.state.timeZone, from: '2026-10-28', to: '2026-10-28', query: '題名', status: 'error', offset: 0, limit: 50 }));
  assert.strictEqual(JSON.stringify(filteredSummary.params), JSON.stringify({ timeZone: world.api.state.timeZone, from: '2026-10-28', to: '2026-10-28', query: '題名', status: 'error' }));
  reply(world, 'plugin.timer.historyList', { ok: false, error: 'unavailable' });
  reply(world, 'plugin.timer.historySummary', { ok: false, error: 'unavailable' });
  await settle();
  assert.strictEqual(world.api.state.rows.length, 1, 'API不在でも既存行を保持');

  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:event', name: 'perm', payload: { read: true, write: true } } });
  const retryButton = world.document.getElementById('history-rows').children[0].children[7].children[0].children[0];
  retryButton.click();
  const busyRetryButton = world.document.getElementById('history-rows').children[0].children[7].children[0].children[0];
  assert.strictEqual(busyRetryButton.disabled, true, '再送確認中は二重操作を防ぐ');
  const confirmCall = world.calls.find((item) => item.type === 'marust:ui' && item.action === 'confirm' && !item.replied);
  assert.ok(confirmCall, '再送は本体の確認窓を使う');
  confirmCall.replied = true;
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:result', id: confirmCall.id, result: { ok: true, confirmed: true } } });
  await settle();
  const retryCall = world.calls.filter((item) => item.method === 'plugin.timer.historyRetry').pop();
  assert.ok(retryCall, '失敗行の再送を呼ぶ');
  retryCall.replied = true;
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:result', id: retryCall.id, result: { ok: true, state: 'sent' } } });
  await settle();

  world.api.state.total = 101;
  world.api.state.offset = 0;
  world.api.renderRows();
  world.document.getElementById('next').click();
  const pageCall = world.calls.filter((item) => item.method === 'plugin.timer.historyList').pop();
  assert.strictEqual(pageCall.params.offset, 50, '次ページは50件ずつ進む');

  world.api.refreshArchives();
  const archivesCall = world.calls.filter((item) => item.method === 'plugin.timer.historyArchives').pop();
  archivesCall.replied = true;
  world.window.dispatch('message', { source: world.window.parent, data: {
    type: 'marust:result', id: archivesCall.id,
    result: { ok: true, archives: [{ archiveId: 'a-test', createdAt: '2026-10-28T00:00:00.000Z', count: 2 }], total: 1, offset: 0, limit: 50 }
  } });
  await settle();
  assert.strictEqual(world.document.getElementById('archives-list').children.length, 1, '保管済み一覧を表示する');

  const observer = world.observers[0];
  assert.ok(observer, '表示領域の監視を登録する');
  const beforeInactive = world.calls.length;
  world.window.dispatch('message', { source: {}, data: { type: 'marust:panel-activity', active: false } });
  assert.strictEqual(world.api.state.panelActive, true, '親以外の活動通知は無視する');
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:panel-activity', active: false } });
  assert.strictEqual(world.api.state.panelActive, false, '親の非活動通知を受ける');
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:event', name: 'plugin.dataChanged', payload: { topic: 'timer.history' } } });
  assert.strictEqual(world.calls.length, beforeInactive, '非活動中は通常イベント更新を止める');
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:panel-activity', active: true } });
  const afterActive = world.calls.length;
  assert.ok(afterActive > beforeInactive, '活動に戻ると一度だけ追いつく');
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:panel-activity', active: true } });
  assert.strictEqual(world.calls.length, afterActive, '同じ活動通知では二重更新しない');
  world.document.hidden = true;
  world.document.dispatch('visibilitychange', {});
  const beforeDocumentHidden = world.calls.length;
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:event', name: 'plugin.dataChanged', payload: { topic: 'timer.history' } } });
  if (world.api.state.timer && typeof world.api.state.timer.fn === 'function') world.api.state.timer.fn();
  assert.strictEqual(world.calls.length, beforeDocumentHidden, 'document.hidden 中はイベント・保険更新を止める');
  world.document.hidden = false;
  world.document.dispatch('visibilitychange', {});
  assert.ok(world.calls.length > beforeDocumentHidden, 'document.hidden 解除時に再取得する');
  const fallbackHandle = world.api.state.timer;
  const beforeViewportHidden = world.calls.length;
  observer.trigger([{ target: observer.targets[0], isIntersecting: false, intersectionRatio: 0 }]);
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:event', name: 'plugin.dataChanged', payload: { topic: 'timer.history' } } });
  if (fallbackHandle && typeof fallbackHandle.fn === 'function') fallbackHandle.fn();
  assert.strictEqual(world.calls.length, beforeViewportHidden, '非表示領域ではイベント・保険更新を止める');
  observer.trigger([{ target: observer.targets[0], isIntersecting: true, intersectionRatio: 1 }]);
  assert.ok(world.calls.length > beforeViewportHidden, '表示領域に戻ると再取得する');

  observer.trigger([{ target: observer.targets[0], isIntersecting: false, intersectionRatio: 0 }]);
  const beforeHiddenEvent = world.calls.length;
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:event', name: 'plugin.dataChanged', payload: { topic: 'timer.history' } } });
  assert.strictEqual(world.calls.length, beforeHiddenEvent, '非表示中はイベント更新しない');
  world.document.getElementById('csv').click();
  assert.strictEqual(world.calls.length, beforeHiddenEvent, '非表示中はCSV取得もしない');
  observer.trigger([{ target: observer.targets[0], isIntersecting: true, intersectionRatio: 1 }]);
  assert.ok(world.calls.some((item, at) => at >= beforeHiddenEvent && item.method === 'plugin.timer.historyList'), '表示時は再取得する');

  world.document.getElementById('csv').click();
  const csvCall = world.calls.filter((item) => item.method === 'plugin.timer.historyCsv').pop();
  assert.ok(csvCall, 'CSVはボタン操作でだけ取得する');
  csvCall.replied = true;
  world.window.dispatch('message', { source: world.window.parent, data: { type: 'marust:result', id: csvCall.id, result: { ok: true, csv: 'a,b\n1,2', filename: 'history.csv' } } });
  await settle();
  assert.strictEqual(world.anchors[0].download, 'history.csv');
  assert.strictEqual(world.anchors[0].href, 'blob:history');
  world.window.dispatch('pagehide', {});
  assert.strictEqual(world.api.state.closed, true, '閉じたパネルを終了する');
  assert.strictEqual(Object.keys(world.api.state.pending).length, 0, '保留RPCを破棄する');
  assert.strictEqual(Object.keys(world.api.state.rpcTimers).length, 0, 'RPCタイムアウトを解除する');
  assert.strictEqual(observer.disconnected, true, '表示領域の監視を解除する');
  console.log('timer history UI tests passed');
})().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
