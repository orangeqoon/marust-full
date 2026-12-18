'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'ui', 'label-picker.js'), 'utf8');

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    this.bubbles = Boolean(init && init.bubbles);
    this.cancelable = Boolean(init && init.cancelable);
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.immediatePropagationStopped = false;
    if (init) Object.assign(this, init);
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }

  stopImmediatePropagation() {
    this.immediatePropagationStopped = true;
    this.propagationStopped = true;
  }
}

class FakeEventTarget {
  constructor() {
    this.listeners = new Map();
    this.parentNode = null;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    const listeners = (this.listeners.get(event.type) || []).slice();
    for (const listener of listeners) {
      if (event.immediatePropagationStopped) break;
      listener.call(this, event);
    }
    if (event.bubbles && !event.propagationStopped && this.parentNode) {
      this.parentNode.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }
}

class FakeElement extends FakeEventTarget {
  constructor(tagName, ownerDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = new Map();
    this.className = '';
    this.id = '';
    this.value = '';
    this.title = '';
    this.hidden = false;
    this.open = false;
    this.dataset = {};
    this._textContent = '';
  }

  set textContent(value) {
    this._textContent = String(value == null ? '' : value);
    this.children = [];
  }

  get textContent() {
    return this._textContent + this.children.map((child) => child.textContent).join('');
  }

  appendChild(child) {
    this._textContent = '';
    child.parentNode = this;
    if (!child.ownerDocument) child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }

  replaceChildren(...children) {
    this._textContent = '';
    this.children = [];
    children.forEach((child) => this.appendChild(child));
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'hidden') this.hidden = true;
    if (name === 'open') this.open = true;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'hidden') this.hidden = false;
    if (name === 'open') this.open = false;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
    this.setAttribute('open', '');
  }

  close() {
    this.open = false;
    this.removeAttribute('open');
  }

  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const parts = selector.split('.');
    const tag = parts[0];
    if (tag && tag !== '*' && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return parts.slice(1).every((className) => this.className.split(/\\s+/).includes(className));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const result = [];
    const visit = (node) => {
      node.children.forEach((child) => {
        if (child.matches(selector)) result.push(child);
        visit(child);
      });
    };
    visit(this);
    return result;
  }
}

class FakeDocument extends FakeEventTarget {
  constructor() {
    super();
    this.activeElement = null;
    this.body = new FakeElement('body', this);
    this.body.parentNode = this;
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  getElementById(id) {
    return this.body.querySelector('#' + id);
  }

  querySelector(selector) {
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
}

class FakeWindow extends FakeEventTarget {
  constructor(parent) {
    super();
    this.parent = parent;
    this.location = { origin: 'https://timer.test' };
    this.setTimeout = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return timer; };
    this.clearTimeout = clearTimeout;
  }
}

function createHarness() {
  const document = new FakeDocument();
  const title = document.createElement('input');
  title.id = 'title';
  title.value = 'Shared title';
  const titleLabel = document.createElement('label');
  titleLabel.appendChild(title);
  document.body.appendChild(titleLabel);

  const category = document.createElement('input');
  category.id = 'category';
  category.value = 'Shared category';
  const categoryLabel = document.createElement('label');
  categoryLabel.appendChild(category);
  document.body.appendChild(categoryLabel);

  const messages = [];
  const parent = {
    postMessage(message) {
      messages.push(message);
    }
  };
  const window = new FakeWindow(parent);
  window.document = document;
  document.defaultView = window;
  const context = {
    window,
    document,
    location: window.location,
    parent,
    Event: FakeEvent,
    console,
    setTimeout,
    clearTimeout
  };
  vm.runInNewContext(source, context, { filename: 'label-picker.js' });
  return { window, document, parent, messages, title, category, titleLabel, categoryLabel };
}

function click(element) {
  element.focus();
  element.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
}

function deliver(harness, message, result, sourceWindow, origin) {
  harness.window.dispatchEvent(new FakeEvent('message', {
    source: sourceWindow || harness.parent,
    origin: origin || harness.window.location.origin,
    data: { type: 'marust:result', id: message.id, result }
  }));
}

function messagesFor(harness, method) {
  return harness.messages.filter((message) => message.method === method);
}

function controlButton(label, className) {
  return label.querySelector('button.' + className);
}

test('favorites, history, stale replies, and parent-only messaging', () => {
  const harness = createHarness();
  const initial = messagesFor(harness, 'favorites.get')[0];
  assert.ok(initial);
  assert.equal(typeof initial.id, 'string');
  deliver(harness, initial, {
    ok: true,
    titles: ['Shared title'],
    categories: ['Shared category']
  });

  const titleStar = controlButton(harness.titleLabel, 'label-picker-star');
  const categoryStar = controlButton(harness.categoryLabel, 'label-picker-star');
  assert.equal(titleStar.textContent, '★');
  assert.equal(categoryStar.textContent, '★');

  click(controlButton(harness.categoryLabel, 'label-picker-favorites-toggle'));
  assert.deepEqual(
    harness.categoryLabel.querySelectorAll('button.label-picker-favorite-value').map((button) => button.textContent),
    ['Shared category']
  );
  click(controlButton(harness.titleLabel, 'label-picker-favorites-toggle'));
  assert.deepEqual(
    harness.titleLabel.querySelectorAll('button.label-picker-favorite-value').map((button) => button.textContent),
    ['Shared title']
  );

  let inputEvents = 0;
  let changeEvents = 0;
  harness.title.addEventListener('input', () => { inputEvents += 1; });
  harness.title.addEventListener('change', () => { changeEvents += 1; });
  const beforeSelection = harness.messages.length;
  click(harness.titleLabel.querySelector('button.label-picker-favorite-value'));
  assert.equal(harness.title.value, 'Shared title');
  assert.equal(inputEvents, 1);
  assert.equal(changeEvents, 1);
  assert.equal(harness.messages.length, beforeSelection);

  harness.title.value = 'Saved title';
  harness.title.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  click(titleStar);
  const add = messagesFor(harness, 'favorites.add')[0];
  assert.ok(add);
  assert.equal(add.type, 'marust:relay');
  assert.deepEqual(JSON.parse(JSON.stringify(add.params)), { kind: 'title', value: 'Saved title' });
  deliver(harness, add, { ok: true });
  assert.equal(titleStar.textContent, '★');

  click(controlButton(harness.titleLabel, 'label-picker-favorites-toggle'));
  const removeButton = harness.titleLabel.querySelector('button.label-picker-favorite-remove');
  assert.ok(removeButton);
  click(removeButton);
  const remove = messagesFor(harness, 'favorites.remove')[0];
  assert.ok(remove);
  assert.equal(remove.type, 'marust:relay');
  assert.deepEqual(JSON.parse(JSON.stringify(remove.params)), { kind: 'title', value: 'Saved title' });
  deliver(harness, remove, { ok: true });
  assert.equal(titleStar.textContent, '☆');

  const historyButton = controlButton(harness.titleLabel, 'label-picker-history');
  click(historyButton);
  const historyA = messagesFor(harness, 'plugin.timer.historyList')[0];
  assert.ok(historyA);
  const foreign = {};
  deliver(harness, historyA, { ok: true, rows: [{ title: 'Foreign title' }] }, foreign);
  assert.equal(harness.document.querySelectorAll('button.label-picker-history-value').length, 0);

  click(historyButton);
  const historyMessages = messagesFor(harness, 'plugin.timer.historyList');
  const historyB = historyMessages[historyMessages.length - 1];
  assert.notEqual(historyA.id, historyB.id);
  deliver(harness, historyB, { ok: true, rows: [{ title: 'Fresh title' }] });
  deliver(harness, historyA, { ok: true, rows: [{ title: 'Stale title' }] });
  assert.deepEqual(
    harness.document.querySelectorAll('button.label-picker-history-value').map((button) => button.textContent),
    ['Fresh title']
  );
  click(harness.document.querySelector('button.label-picker-history-value'));
  assert.equal(harness.title.value, 'Fresh title');
  assert.equal(inputEvents, 3);
  assert.equal(changeEvents, 2);

  assert.equal(new Set(harness.messages.map((message) => message.id)).size, harness.messages.length);
  assert.equal(harness.messages.some((message) => message.type === 'marust:send'), false);
  assert.equal(harness.messages.some((message) => message.method === 'start' || message.method === 'timer.start'), false);
});

test('serializes same-value favorite mutations and reconciles failed removal', () => {
  const harness = createHarness();
  const initial = messagesFor(harness, 'favorites.get')[0];
  deliver(harness, initial, { ok: true, titles: [], categories: [] });

  harness.title.value = 'Race title';
  harness.title.dispatchEvent(new FakeEvent('input', { bubbles: true }));
  const titleStar = controlButton(harness.titleLabel, 'label-picker-star');
  click(titleStar);
  const add = messagesFor(harness, 'favorites.add')[0];
  assert.ok(add);
  assert.equal(titleStar.disabled, true);

  click(controlButton(harness.titleLabel, 'label-picker-favorites-toggle'));
  const pendingRemove = harness.titleLabel.querySelector('button.label-picker-favorite-remove');
  assert.ok(pendingRemove);
  assert.equal(pendingRemove.disabled, true);
  click(pendingRemove);
  assert.equal(messagesFor(harness, 'favorites.remove').length, 0, 'same-value remove must wait for add acknowledgement');

  deliver(harness, add, { ok: true });
  assert.equal(titleStar.disabled, false);
  assert.equal(titleStar.textContent, '★');

  click(harness.titleLabel.querySelector('button.label-picker-favorite-remove'));
  const remove = messagesFor(harness, 'favorites.remove')[0];
  assert.ok(remove);
  deliver(harness, remove, { ok: false, error: 'write-failed' });
  assert.equal(titleStar.disabled, false);
  assert.equal(titleStar.textContent, '★', 'failed removal after successful add must keep the favorite');
  assert.deepEqual(
    harness.titleLabel.querySelectorAll('button.label-picker-favorite-value').map((button) => button.textContent),
    ['Race title']
  );
});
