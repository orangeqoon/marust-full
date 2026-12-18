'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const M = require('../../../_marust');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const UI_DIR = path.join(PLUGIN_DIR, 'ui');
const BRIDGE_PATH = path.join(UI_DIR, 'bridge.js');
const PANEL_STATE_PATH = path.join(UI_DIR, 'panel-state.js');
const PANEL_CSS_PATH = path.join(UI_DIR, 'panel.css');
const PANEL_HTML_PATH = path.join(UI_DIR, 'panel.html');
const PANEL_JS_PATH = path.join(UI_DIR, 'panel.js');

const DANGER = 'title|name|text|comment|message|author|userName|displayName';
const DANGER_RE = new RegExp(
  '(?:\\+\\s*|\\.innerHTML\\s*=\\s*|\\$\\{\\s*)(?:[A-Za-z_$][\\w$]*\\.)*(?:' + DANGER + ')\\b'
);

const VOID_TAGS = new Set([
  'meta', 'link', 'input', 'br', 'hr', 'img', 'area', 'base', 'col', 'embed', 'param', 'source', 'track', 'wbr',
]);

function decodeEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function createFakeDom(html) {
  const listenersByNode = new WeakMap();
  const docListeners = new Map();
  const winListeners = new Map();

  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }

  function dispatchOn(map, type, event) {
    const list = map.get(type) || [];
    for (const fn of list.slice()) {
      fn.call(event.currentTarget || event.target, event);
    }
  }

  class FakeClassList {
    constructor(el) {
      this._el = el;
    }
    _list() {
      return String(this._el._className || '').split(/\s+/).filter(Boolean);
    }
    _save(arr) {
      this._el._className = arr.join(' ');
    }
    add(...tokens) {
      const set = new Set(this._list());
      for (const t of tokens) if (t) set.add(t);
      this._save(Array.from(set));
    }
    remove(...tokens) {
      const removeSet = new Set(tokens);
      this._save(this._list().filter((c) => !removeSet.has(c)));
    }
    contains(token) {
      return this._list().includes(token);
    }
    toggle(token, force) {
      const has = this.contains(token);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.add(token);
      else this.remove(token);
      return next;
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this._className = '';
      this.attributes = Object.create(null);
      this.dataset = Object.create(null);
      this.children = [];
      this.parentNode = null;
      this._textContent = '';
      this._value = '';
      this.type = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.scope = '';
      this.title = '';
      this.placeholder = '';
      this.multiple = false;
      this.style = {
        _props: Object.create(null),
        setProperty(k, v) { this._props[k] = String(v); },
        removeProperty(k) { delete this._props[k]; },
        getPropertyValue(k) { return this._props[k] || ''; },
      };
      this.classList = new FakeClassList(this);
      listenersByNode.set(this, new Map());
    }

    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || '');
    }

    get value() {
      if (this.tagName === 'SELECT' && !this._value) {
        const opt = this.children.find((c) => c.tagName === 'OPTION');
        return opt ? opt.value : '';
      }
      return this._value;
    }
    set value(val) {
      this._value = val == null ? '' : String(val);
    }

    get options() {
      if (this.tagName !== 'SELECT') return [];
      return this.children.filter((c) => c.tagName === 'OPTION');
    }

    get firstChild() {
      return this.children[0] || null;
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.children = [];
      this._textContent = val == null ? '' : String(val);
    }

    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== this) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      newNode.parentNode = this;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }

    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      const str = value == null ? '' : String(value);
      this.attributes[key] = str;
      if (key === 'id') this.id = str;
      else if (key === 'class') this._className = str;
      else if (key === 'type') this.type = str;
      else if (key === 'value') this._value = str;
      else if (key === 'hidden') this.hidden = true;
      else if (key === 'disabled') this.disabled = true;
      else if (key === 'checked') this.checked = true;
      else if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
    }

    getAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === 'id') return this.id || null;
      if (key === 'class') return this._className || null;
      if (key === 'type') return this.type || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null;
    }

    hasAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === 'hidden') return this.hidden;
      if (key === 'disabled') return this.disabled;
      return Object.prototype.hasOwnProperty.call(this.attributes, key);
    }

    removeAttribute(name) {
      const key = String(name).toLowerCase();
      delete this.attributes[key];
      if (key === 'hidden') this.hidden = false;
      if (key === 'disabled') this.disabled = false;
    }

    addEventListener(type, fn) {
      addListener(listenersByNode.get(this), type, fn);
    }

    dispatchEvent(event) {
      const ev = typeof event === 'string' ? { type: event } : { ...event };
      ev.target = ev.target || this;
      ev.currentTarget = this;
      ev.preventDefault = ev.preventDefault || (() => {});
      dispatchOn(listenersByNode.get(this), ev.type, ev);
      return true;
    }

    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent({ type: 'change', target: this });
      }
      this.dispatchEvent({ type: 'click', target: this });
    }

    contains(other) {
      if (other === this) return true;
      for (const child of this.children) {
        if (child.contains(other)) return true;
      }
      return false;
    }

    _matchesSimple(selector) {
      const s = selector.trim();
      if (!s) return false;
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      const attrMatch = s.match(/^([a-zA-Z0-9_-]+)?\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        const actual = this.getAttribute(attr);
        if (val !== undefined) return actual === val;
        return this.hasAttribute(attr);
      }
      return this.tagName === s.toUpperCase();
    }

    querySelectorAll(selector) {
      const parts = String(selector).split(',').map((p) => p.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (parts.some((sel) => child._matchesSimple(sel))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur._matchesSimple(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
  }

  const documentElement = new FakeElement('html');
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  // Parse HTML into head & body
  const tokenRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  const stack = [documentElement];
  let match;
  while ((match = tokenRe.exec(html)) !== null) {
    if (match[0].startsWith('<!--')) continue;
    if (match[3] !== undefined) {
      const text = decodeEntities(match[3]);
      const parent = stack[stack.length - 1];
      if (parent && parent.tagName !== 'HTML' && text.trim()) {
        parent._textContent += text;
      }
      continue;
    }
    const isClose = match[0].startsWith('</');
    const tag = match[1].toLowerCase();
    if (isClose) {
      while (stack.length > 1) {
        const popped = stack.pop();
        if (popped.tagName === tag.toUpperCase()) break;
      }
      continue;
    }
    let node;
    if (tag === 'html') {
      node = documentElement;
    } else if (tag === 'head') {
      node = head;
    } else if (tag === 'body') {
      node = body;
    } else {
      node = new FakeElement(tag);
      const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = attrRe.exec(match[2] || '')) !== null) {
        const val = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : '';
        node.setAttribute(am[1], decodeEntities(val));
      }
      stack[stack.length - 1].appendChild(node);
    }
    if (!VOID_TAGS.has(tag) && !match[0].endsWith('/>')) {
      stack.push(node);
    }
  }

  const doc = {
    readyState: 'complete',
    hidden: false,
    visibilityState: 'visible',
    documentElement,
    head,
    body,
    scrollingElement: { scrollLeft: 0, scrollTop: 0 },
    activeElement: null,
    createElement(tag) {
      return new FakeElement(tag);
    },
    getElementById(id) {
      const walk = (node) => {
        if (node.id === id) return node;
        for (const child of node.children) {
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(documentElement);
    },
    querySelectorAll(selector) {
      return documentElement.querySelectorAll(selector);
    },
    querySelector(selector) {
      return documentElement.querySelector(selector);
    },
    addEventListener(type, fn) {
      addListener(docListeners, type, fn);
    },
    dispatchEvent(ev) {
      const event = typeof ev === 'string' ? { type: ev } : { ...ev };
      event.target = event.target || doc;
      event.currentTarget = doc;
      dispatchOn(docListeners, event.type, event);
    },
  };

  const windowObj = {
    document: doc,
    addEventListener(type, fn) {
      addListener(winListeners, type, fn);
    },
    dispatchEvent(ev) {
      const event = typeof ev === 'string' ? { type: ev } : { ...ev };
      event.target = event.target || windowObj;
      event.currentTarget = windowObj;
      dispatchOn(winListeners, event.type, event);
    },
  };

  return { doc, windowObj };
}

function flushMicrotasks(rounds = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) {
    p = p.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return p;
}

function bootPanel(opts = {}) {
  const html = fs.readFileSync(PANEL_HTML_PATH, 'utf8');
  const bridgeCode = fs.readFileSync(BRIDGE_PATH, 'utf8');
  const panelCode = fs.readFileSync(PANEL_JS_PATH, 'utf8');
  const { doc, windowObj } = createFakeDom(html);

  const calls = [];
  const toasts = [];
  const confirms = [];
  const sizes = [];
  let intervalCalls = 0;

  const confirmResult = opts.confirmResult !== undefined ? opts.confirmResult : true;
  const initialPerm = opts.perm || { read: true, write: true };

  const parentObj = {
    postMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'marust:ui') {
        if (msg.action === 'toast') {
          toasts.push(msg.text);
          queueMicrotask(() => {
            windowObj.dispatchEvent({
              type: 'message',
              source: parentObj,
              data: { type: 'marust:result', id: msg.id, result: { ok: true } },
            });
          });
          return;
        }
        if (msg.action === 'confirm') {
          confirms.push({ text: msg.text, yes: msg.yes, no: msg.no });
          queueMicrotask(() => {
            windowObj.dispatchEvent({
              type: 'message',
              source: parentObj,
              data: {
                type: 'marust:result',
                id: msg.id,
                result: { ok: true, confirmed: Boolean(confirmResult) },
              },
            });
          });
          return;
        }
        if (msg.action === 'size') {
          sizes.push(msg.height);
          queueMicrotask(() => {
            windowObj.dispatchEvent({
              type: 'message',
              source: parentObj,
              data: { type: 'marust:result', id: msg.id, result: { ok: true } },
            });
          });
          return;
        }
      }

      if (msg.type === 'marust:call') {
        calls.push({ method: msg.method, params: msg.params || {} });
        const rawResult = typeof opts.onCall === 'function'
          ? opts.onCall(msg.method, msg.params || {})
          : { ok: true };
        Promise.resolve(rawResult).then(
          (result) => {
            windowObj.dispatchEvent({
              type: 'message',
              source: parentObj,
              data: { type: 'marust:result', id: msg.id, result },
            });
          },
          (err) => {
            windowObj.dispatchEvent({
              type: 'message',
              source: parentObj,
              data: {
                type: 'marust:result',
                id: msg.id,
                result: { ok: false, error: err && err.message ? err.message : String(err) },
              },
            });
          }
        );
      }
    },
  };

  function CustomEvent(name, init) {
    this.type = name;
    this.detail = init && init.detail;
  }

  const context = {
    window: windowObj,
    self: windowObj,
    parent: parentObj,
    document: doc,
    CustomEvent,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => {
      intervalCalls += 1;
      return intervalCalls;
    },
    clearInterval: () => {},
    Promise,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
    RegExp,
    JSON,
    Map,
    Set,
    WeakSet,
    Error,
  };
  windowObj.parent = parentObj;
  windowObj.CustomEvent = CustomEvent;

  vm.createContext(context);
  vm.runInContext(bridgeCode, context, { filename: 'bridge.js' });
  windowObj.dispatchEvent({
    type: 'message',
    source: parentObj,
    data: { type: 'marust:event', name: 'perm', payload: initialPerm },
  });
  vm.runInContext(panelCode, context, { filename: 'panel.js' });

  function emitEvent(name, payload) {
    windowObj.dispatchEvent({
      type: 'message',
      source: parentObj,
      data: { type: 'marust:event', name, payload },
    });
  }

  function emitPanelActivity(active, source = parentObj) {
    windowObj.dispatchEvent({
      type: 'message',
      source,
      data: { type: 'marust:panel-activity', active },
    });
  }

  return {
    doc,
    windowObj,
    parentObj,
    calls,
    toasts,
    confirms,
    sizes,
    getIntervalCalls: () => intervalCalls,
    emitEvent,
    emitPanelActivity,
  };
}

describe('voice-app-control UI static security and contract checks', () => {
  it('ui/panel-state.js is byte-identical to comment-send and cli template (when present)', () => {
    assert.ok(fs.existsSync(PANEL_STATE_PATH), 'ui/panel-state.js must exist');
    const actual = fs.readFileSync(PANEL_STATE_PATH);
    const commentSendPath = M.at('plugins/comment-send/ui/panel-state.js');
    assert.ok(fs.existsSync(commentSendPath), 'comment-send panel-state.js must exist');
    assert.equal(
      Buffer.compare(actual, fs.readFileSync(commentSendPath)),
      0,
      'ui/panel-state.js must be byte-identical to plugins/comment-send/ui/panel-state.js'
    );

    const cliTemplatePath = M.at('cli/templates/panel-state.js');
    if (fs.existsSync(cliTemplatePath)) {
      assert.equal(
        Buffer.compare(actual, fs.readFileSync(cliTemplatePath)),
        0,
        'ui/panel-state.js must be byte-identical to cli/templates/panel-state.js'
      );
    }
  });

  it('panel.html loads panel-state.js in <head> and obeys CSP (no inline script/style/on*)', () => {
    const html = fs.readFileSync(PANEL_HTML_PATH, 'utf8');
    const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
    assert.ok(headMatch, '<head> must exist in panel.html');
    const headHtml = headMatch[1];

    assert.ok(
      /<script\b[^>]*\bsrc\s*=\s*["']panel-state\.js["'][^>]*>\s*<\/script>/i.test(headHtml),
      '<head> must load <script src="panel-state.js"></script>'
    );
    assert.ok(
      /<link\b[^>]*\bhref\s*=\s*["']panel\.css["'][^>]*>/i.test(headHtml),
      '<head> must load panel.css'
    );
    assert.ok(
      /<script\b[^>]*\bsrc\s*=\s*["']bridge\.js["'][^>]*>\s*<\/script>/i.test(html),
      'panel.html must load bridge.js'
    );
    assert.ok(
      /<script\b[^>]*\bsrc\s*=\s*["']panel\.js["'][^>]*>\s*<\/script>/i.test(html),
      'panel.html must load panel.js'
    );

    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    for (const tag of scriptTags) {
      assert.ok(/\bsrc\s*=\s*["'][^"']+["']/i.test(tag), `Inline script forbidden: ${tag}`);
      const inner = tag.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '').trim();
      assert.equal(inner, '', `Script tag with src must have empty body: ${tag}`);
    }

    assert.equal(/<style\b/i.test(html), false, 'Inline <style> forbidden');
    assert.equal(/\sstyle\s*=/i.test(html), false, 'Inline style= attribute forbidden');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Inline on*= attribute forbidden');
    assert.equal(/<form\b/i.test(html), false, '<form> tag forbidden');
    assert.equal(/type\s*=\s*["']submit["']/i.test(html), false, 'type="submit" forbidden');

    const buttons = html.match(/<button\b[^>]*>/gi) || [];
    assert.ok(buttons.length > 0, 'panel.html must define buttons');
    for (const btn of buttons) {
      assert.ok(/type\s*=\s*["']button["']/i.test(btn), `Every <button> must have type="button": ${btn}`);
    }
  });

  it('panel.js and bridge.js contain no innerHTML, DANGER_RE, form/submit, eval, or hardcoded paths', () => {
    for (const filePath of [BRIDGE_PATH, PANEL_JS_PATH, PANEL_CSS_PATH, PANEL_HTML_PATH]) {
      const text = fs.readFileSync(filePath, 'utf8');
      assert.equal(/C:\\scripts|C:\\\\scripts|C:\\Users|C:\\\\Users/i.test(text), false, `No hardcoded path in ${filePath}`);
    }

    for (const filePath of [PANEL_JS_PATH, BRIDGE_PATH]) {
      const js = fs.readFileSync(filePath, 'utf8');
      const label = path.basename(filePath);
      assert.equal(/\.innerHTML\b|\.outerHTML\b|\.insertAdjacentHTML\b/.test(js), false, `innerHTML/outerHTML/insertAdjacentHTML forbidden in ${label}`);
      assert.equal(/\bdocument\.write\b|\beval\s*\(|\bnew\s+Function\b/.test(js), false, `document.write/eval/new Function forbidden in ${label}`);
      assert.equal(/<form\b|type\s*=\s*["']submit["']/i.test(js), false, `<form> or type="submit" forbidden in ${label}`);
      assert.equal(/\bsetInterval\s*\(/.test(js), false, `Background setInterval polling forbidden in ${label}`);
      const jsForDanger = filePath === BRIDGE_PATH
        ? js
            .replace(/\.setProperty\(\s*'--'\s*\+\s*name\b/g, '.setProperty("--"')
            .replace(/\.removeProperty\(\s*'--'\s*\+\s*name\b/g, '.removeProperty("--"')
        : js;
      assert.equal(DANGER_RE.test(jsForDanger), false, `DANGER_RE match forbidden in ${label}`);
    }
  });
});

describe('voice-app-control UI DOM smoke tests (node:vm)', () => {
  function makeSampleCommands() {
    return [
      {
        id: 'cmd-ivcam-start',
        name: 'キッチンカメラ起動',
        enabled: true,
        phrases: ['キッチンカメラ付けて'],
        actionType: 'app_start',
        target: {
          kind: 'exe',
          path: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
          args: [],
          workingDir: '',
          processName: 'iVCam',
          appId: '',
        },
        options: { skipIfRunning: true, stopWaitMs: 3000 },
      },
      {
        id: 'cmd-mb-play',
        name: 'MusicBee 再生',
        enabled: true,
        phrases: ['MusicBee再生', 'ミュージックビー再生'],
        actionType: 'media_play',
        target: {
          kind: 'media_app',
          path: '',
          args: [],
          workingDir: '',
          processName: 'MusicBee',
          appId: 'MusicBee.exe',
        },
        options: { skipIfRunning: true, stopWaitMs: 3000 },
      },
    ];
  }

  it('initial load calls getState/listCommands/detectRunning/getLogs and renders commands, status badges, and loadError banner', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return {
            ok: true,
            mode: 'live',
            enabled: true,
            dedupeSec: 3,
            maxUtteranceAgeSec: 30,
            commandCount: commands.length,
            loadError: 'Corrupt commands.json backed up to commands.json.corrupt-123',
            lastVoiceAt: '2026-11-22T02:10:05.000Z',
            lastVoiceSource: 'yukacone',
          };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return {
            ok: true,
            byCommandId: {
              'cmd-ivcam-start': { running: true, smtcStatus: null, smtcFound: false },
              'cmd-mb-play': { running: true, smtcStatus: null, smtcFound: false },
            },
            smtcSessions: [],
          };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return {
            ok: true,
            logs: [
              {
                id: 'log-1',
                at: '2026-11-22T02:09:50.000Z',
                source: 'voice-inlet',
                mode: 'live',
                text: 'キッチンカメラ付けて',
                outcome: 'executed',
                status: 'started',
                ok: true,
                message: '起動しました',
              },
            ],
            total: 1,
          };
        }
        return { ok: true };
      },
    });

    await flushMicrotasks();

    const calledMethods = env.calls.map((c) => c.method);
    assert.ok(calledMethods.includes('plugin.voice-app-control.getState'));
    assert.ok(calledMethods.includes('plugin.voice-app-control.listCommands'));
    assert.ok(calledMethods.includes('plugin.voice-app-control.detectRunning'));
    assert.ok(calledMethods.includes('plugin.voice-app-control.getLogs'));

    const modeBadge = env.doc.getElementById('mode-badge');
    assert.ok(modeBadge.textContent.includes('live'));

    const banner = env.doc.getElementById('load-error-banner');
    assert.equal(banner.hidden, false);
    assert.ok(banner.textContent.includes('commands.json.corrupt-123'));

    const tbody = env.doc.getElementById('commands-tbody');
    assert.equal(tbody.children.length, 2);
    assert.ok(tbody.textContent.includes('キッチンカメラ起動'));
    assert.ok(tbody.textContent.includes('稼働中'));
    assert.ok(tbody.textContent.includes('SMTC未検出'));

    const logsBody = env.doc.getElementById('logs-tbody');
    assert.equal(logsBody.children.length, 1);
    assert.ok(logsBody.textContent.includes('キッチンカメラ付けて'));
  });

  it('add command -> select MediaMonkey preset -> edit -> save calls upsertCommand', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      onCall(method, params) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'shadow', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.upsertCommand') {
          return { ok: true, command: params.command, commands: [...commands, params.command] };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    const addBtn = env.doc.getElementById('add-cmd-btn');
    addBtn.click();

    const editor = env.doc.getElementById('editor-panel');
    assert.equal(editor.hidden, false);

    const preset = env.doc.getElementById('preset-select');
    preset.value = 'mediamonkey_play';
    preset.dispatchEvent({ type: 'change', target: preset });

    const nameInput = env.doc.getElementById('edit-name');
    assert.ok(nameInput.value.includes('MediaMonkey'));
    nameInput.value = 'MM再生カスタム';

    const phrasesInput = env.doc.getElementById('edit-phrases');
    phrasesInput.value = 'MediaMonkey再生\nMM再生';

    const saveBtn = env.doc.getElementById('save-cmd-btn');
    assert.equal(saveBtn.getAttribute('type'), 'button');
    saveBtn.click();
    await flushMicrotasks();

    const upsertCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.upsertCommand');
    assert.ok(upsertCall, 'upsertCommand must be called');
    assert.equal(upsertCall.params.command.name, 'MM再生カスタム');
    assert.equal(upsertCall.params.command.actionType, 'media_play');
    assert.equal(upsertCall.params.command.target.kind, 'media_app');
    assert.deepEqual(
      Array.from(upsertCall.params.command.phrases),
      ['MediaMonkey再生', 'MM再生']
    );
  });

  it('toggles dynamic editor fields by actionType and targetKind', async () => {
    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'legacy', enabled: false, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: false, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands: [] };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    env.doc.getElementById('add-cmd-btn').click();
    const actionSel = env.doc.getElementById('edit-action-type');
    const kindSel = env.doc.getElementById('edit-target-kind');

    // app_start + url -> path visible, args/workdir/process/appid/stopWait hidden, skipRunning visible
    actionSel.value = 'app_start';
    actionSel.dispatchEvent({ type: 'change', target: actionSel });
    kindSel.value = 'url';
    kindSel.dispatchEvent({ type: 'change', target: kindSel });
    assert.equal(env.doc.getElementById('row-target-path').hidden, false);
    assert.equal(env.doc.getElementById('row-target-args').hidden, true);
    assert.equal(env.doc.getElementById('row-target-workdir').hidden, true);
    assert.equal(env.doc.getElementById('row-target-process').hidden, true);
    assert.equal(env.doc.getElementById('row-target-appid').hidden, true);
    assert.equal(env.doc.getElementById('row-skip-running').hidden, false);
    assert.equal(env.doc.getElementById('row-stop-wait').hidden, true);

    // app_stop + process -> process & stopWait visible, path/args/workdir/appid/skipRunning hidden
    actionSel.value = 'app_stop';
    actionSel.dispatchEvent({ type: 'change', target: actionSel });
    kindSel.value = 'process';
    kindSel.dispatchEvent({ type: 'change', target: kindSel });
    assert.equal(env.doc.getElementById('row-target-path').hidden, true);
    assert.equal(env.doc.getElementById('row-target-process').hidden, false);
    assert.equal(env.doc.getElementById('row-stop-wait').hidden, false);
    assert.equal(env.doc.getElementById('row-skip-running').hidden, true);

    // media_play + media_app -> appId & process visible, path/args/workdir/skipRunning/stopWait hidden
    actionSel.value = 'media_play';
    actionSel.dispatchEvent({ type: 'change', target: actionSel });
    assert.equal(kindSel.value, 'media_app');
    assert.equal(env.doc.getElementById('row-target-path').hidden, true);
    assert.equal(env.doc.getElementById('row-target-appid').hidden, false);
    assert.equal(env.doc.getElementById('row-target-process').hidden, false);
    assert.equal(env.doc.getElementById('row-skip-running').hidden, true);
    assert.equal(env.doc.getElementById('row-stop-wait').hidden, true);
  });

  it('handles global toggle, settings save, detectRunning button, and delete cancel cleanly', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      confirmResult: false,
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.toggleEnabled') {
          return { ok: true, enabled: false, commands };
        }
        if (method === 'plugin.voice-app-control.saveCommands') {
          return { ok: true, commands };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    // Global toggle
    env.doc.getElementById('global-enabled-btn').click();
    await flushMicrotasks();
    const toggleCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.toggleEnabled');
    assert.ok(toggleCall);
    assert.equal(toggleCall.params.enabled, false);

    // Save global settings
    env.doc.getElementById('setting-dedupe-sec').value = '5';
    env.doc.getElementById('setting-max-age-sec').value = '45';
    env.doc.getElementById('save-settings-btn').click();
    await flushMicrotasks();
    const saveCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.saveCommands');
    assert.ok(saveCall);
    assert.equal(saveCall.params.dedupeSec, 5);
    assert.equal(saveCall.params.maxUtteranceAgeSec, 45);

    // Re-detect running
    const detectBefore = env.calls.filter((c) => c.method === 'plugin.voice-app-control.detectRunning').length;
    env.doc.getElementById('detect-btn').click();
    await flushMicrotasks();
    const detectAfter = env.calls.filter((c) => c.method === 'plugin.voice-app-control.detectRunning').length;
    assert.equal(detectAfter, detectBefore + 1);

    // Delete canceled -> deleteCommand NOT called
    env.doc.querySelectorAll('.btn-delete')[0].click();
    await flushMicrotasks();
    assert.equal(env.confirms.length, 1);
    assert.equal(env.calls.some((c) => c.method === 'plugin.voice-app-control.deleteCommand'), false);
  });

  it('matchPreview, testCommand (with SMTC hint), deleteCommand (with confirm), and importCsv call expected actions', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      confirmResult: true,
      onCall(method, params) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.matchPreview') {
          return {
            ok: true,
            text: params.text,
            mode: 'live',
            globalEnabled: true,
            matched: true,
            match: {
              commandId: 'cmd-ivcam-start',
              commandName: 'キッチンカメラ起動',
              actionType: 'app_start',
              phrase: 'キッチンカメラ付けて',
              matchedBy: 'direct',
            },
          };
        }
        if (method === 'plugin.voice-app-control.testCommand') {
          return {
            ok: false,
            error: 'SMTC session not found',
            status: 'smtc-session-not-found',
            code: 'smtc-session-not-found',
            result: {
              ok: false,
              code: 'smtc-session-not-found',
              hintCode: 'SMTC_PLUGIN_REQUIRED',
              hint: 'mb_MediaControl 等を確認してください',
            },
          };
        }
        if (method === 'plugin.voice-app-control.deleteCommand') {
          return { ok: true, removedId: params.id, commands: [] };
        }
        if (method === 'plugin.voice-app-control.importCsv') {
          return { ok: true, addedCommands: 1, addedPhrases: 0, skippedDuplicates: 0, warnings: [], commands };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    // Phrase test
    env.doc.getElementById('phrase-test-input').value = 'キッチンカメラ付けてください';
    env.doc.getElementById('phrase-test-btn').click();
    await flushMicrotasks();
    const matchCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.matchPreview');
    assert.ok(matchCall);
    assert.equal(matchCall.params.text, 'キッチンカメラ付けてください');
    assert.ok(env.doc.getElementById('phrase-test-result').textContent.includes('キッチンカメラ起動'));

    // Row test button (2nd row: MusicBee -> returns SMTC_PLUGIN_REQUIRED)
    const testBtns = env.doc.querySelectorAll('.btn-test');
    assert.equal(testBtns.length, 2);
    testBtns[1].click();
    await flushMicrotasks();
    const testCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.testCommand');
    assert.ok(testCall);
    assert.equal(testCall.params.id, 'cmd-mb-play');
    const smtcBanner = env.doc.getElementById('smtc-hint-banner');
    assert.equal(smtcBanner.hidden, false);
    assert.ok(smtcBanner.textContent.includes('mb_MediaControl'));

    // Row delete button
    const delBtns = env.doc.querySelectorAll('.btn-delete');
    delBtns[0].click();
    await flushMicrotasks();
    assert.equal(env.confirms.length, 1);
    const delCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.deleteCommand');
    assert.ok(delCall);
    assert.equal(delCall.params.id, 'cmd-ivcam-start');

    // CSV import
    env.doc.getElementById('csv-text').value = 'サンプル,start,C:\\Tools\\app.exe';
    env.doc.getElementById('csv-import-btn').click();
    await flushMicrotasks();
    const csvCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.importCsv');
    assert.ok(csvCall);
    assert.ok(csvCall.params.text.includes('サンプル'));
  });

  it('disables all mutating controls when window.marust.can().write === false', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      perm: { read: true, write: false },
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    assert.equal(env.doc.getElementById('global-enabled-btn').disabled, true);
    assert.equal(env.doc.getElementById('add-cmd-btn').disabled, true);
    assert.equal(env.doc.getElementById('save-settings-btn').disabled, true);
    assert.equal(env.doc.getElementById('save-cmd-btn').disabled, true);
    assert.equal(env.doc.getElementById('csv-import-btn').disabled, true);

    for (const btn of env.doc.querySelectorAll('.btn-test')) assert.equal(btn.disabled, true);
    for (const btn of env.doc.querySelectorAll('.btn-delete')) assert.equal(btn.disabled, true);
    for (const btn of env.doc.querySelectorAll('.btn-edit')) assert.equal(btn.disabled, true);
    for (const cb of env.doc.querySelectorAll('.cmd-enabled-toggle')) assert.equal(cb.disabled, true);

    // Dynamic perm restore -> re-enables controls
    env.emitEvent('perm', { read: true, write: true });
    assert.equal(env.doc.getElementById('global-enabled-btn').disabled, false);
    assert.equal(env.doc.getElementById('add-cmd-btn').disabled, false);
    assert.equal(env.doc.getElementById('save-cmd-btn').disabled, false);
  });

  it('reloads only on voiceAppControl.updated event when visible, and never polls when hidden', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    assert.equal(env.getIntervalCalls(), 0, 'must not register setInterval polling');
    const countAfterInit = env.calls.length;

    // Unrelated event must not trigger reload
    env.emitEvent('plugin.dataChanged', { topic: 'otherPlugin.updated' });
    await flushMicrotasks();
    assert.equal(env.calls.length, countAfterInit);

    // Hidden panel must not reload immediately on event
    env.doc.hidden = true;
    env.doc.visibilityState = 'hidden';
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated' });
    await flushMicrotasks();
    assert.equal(env.calls.length, countAfterInit, 'must not reload while hidden');

    // Visible panel reloads on voiceAppControl.updated
    env.doc.hidden = false;
    env.doc.visibilityState = 'visible';
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated' });
    await flushMicrotasks();
    assert.ok(env.calls.length > countAfterInit, 'must reload on voiceAppControl.updated when visible');
  });

  it('never calls window.marust.size() across load, editor open, save, and close (dock panel rule)', async () => {
    const commands = makeSampleCommands();
    const env = bootPanel({
      onCall(method, params) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.upsertCommand') {
          return { ok: true, command: params.command, commands };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();
    assert.equal(env.sizes.length, 0, 'must not call size on initial load');

    env.doc.getElementById('add-cmd-btn').click();
    assert.equal(env.sizes.length, 0, 'must not call size when opening create editor');

    env.doc.getElementById('cancel-cmd-btn').click();
    assert.equal(env.sizes.length, 0, 'must not call size when closing editor');

    env.doc.querySelectorAll('.btn-edit')[0].click();
    assert.equal(env.sizes.length, 0, 'must not call size when opening edit editor');

    env.doc.getElementById('save-cmd-btn').click();
    await flushMicrotasks();
    assert.equal(env.sizes.length, 0, 'must not call size when saving command');
  });

  it('refreshes on marust:panel-activity false -> true only from parent source, and ignores no-op true -> true', async () => {
    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands: [] };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    const getStateCount = () => env.calls.filter((c) => c.method === 'plugin.voice-app-control.getState').length;
    const initialCount = getStateCount();

    // Non-parent source must be ignored
    env.emitPanelActivity(false, {});
    env.emitPanelActivity(true, {});
    await flushMicrotasks();
    assert.equal(getStateCount(), initialCount);

    // Already active -> active: true should not extra-reload
    env.emitPanelActivity(true);
    await flushMicrotasks();
    assert.equal(getStateCount(), initialCount);

    // Deactivate then reactivate without any voiceAppControl.updated event -> must refresh
    env.emitPanelActivity(false);
    await flushMicrotasks();
    assert.equal(getStateCount(), initialCount);

    env.emitPanelActivity(true);
    await flushMicrotasks();
    assert.equal(getStateCount(), initialCount + 1, 'must refresh when reactivating dock tab');
  });

  it('strips stale hidden editor fields in buildCommandPayload and branches describeTarget by target.kind', async () => {
    const staleLegacyCommand = {
      id: 'cmd-stale-process',
      name: '旧プロセス停止',
      enabled: true,
      phrases: ['旧プロセス停止'],
      actionType: 'app_stop',
      target: {
        kind: 'process',
        path: 'C:\\Program Files\\Stale\\stale.exe',
        args: ['--stale'],
        workingDir: 'C:\\Program Files\\Stale',
        processName: 'MyApp',
        appId: 'Stale!App',
      },
      options: { skipIfRunning: true, stopWaitMs: 3000 },
    };

    const env = bootPanel({
      onCall(method, params) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands: [staleLegacyCommand] };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.upsertCommand') {
          return { ok: true, command: params.command, commands: [staleLegacyCommand, params.command] };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    // describeTarget for process must render processName only (ignoring stale path/args/appId)
    const targetLines = env.doc.querySelectorAll('.target-line');
    assert.equal(targetLines.length, 1);
    assert.equal(targetLines[0].textContent, 'process: MyApp');

    // Open editor, apply ivcam_start preset (which fills path), then switch to app_stop + process
    env.doc.getElementById('add-cmd-btn').click();
    const preset = env.doc.getElementById('preset-select');
    preset.value = 'ivcam_start';
    preset.dispatchEvent({ type: 'change', target: preset });
    env.doc.getElementById('edit-target-args').value = '--tray';
    env.doc.getElementById('edit-target-workdir').value = 'C:\\Tools';

    const actionSel = env.doc.getElementById('edit-action-type');
    actionSel.value = 'app_stop';
    actionSel.dispatchEvent({ type: 'change', target: actionSel });
    const kindSel = env.doc.getElementById('edit-target-kind');
    kindSel.value = 'process';
    kindSel.dispatchEvent({ type: 'change', target: kindSel });

    env.doc.getElementById('edit-name').value = 'MyApp 停止';
    env.doc.getElementById('edit-phrases').value = 'MyApp停止';
    env.doc.getElementById('edit-target-process').value = 'MyApp';

    env.doc.getElementById('save-cmd-btn').click();
    await flushMicrotasks();

    const upsertCall = env.calls.find((c) => c.method === 'plugin.voice-app-control.upsertCommand');
    assert.ok(upsertCall, 'upsertCommand must be called');
    assert.equal(upsertCall.params.command.target.kind, 'process');
    assert.equal(upsertCall.params.command.target.path, '');
    assert.deepEqual(Array.from(upsertCall.params.command.target.args), []);
    assert.equal(upsertCall.params.command.target.workingDir, '');
    assert.equal(upsertCall.params.command.target.appId, '');
    assert.equal(upsertCall.params.command.target.processName, 'MyApp');
  });

  it('coalesces concurrent refreshAll() calls into single-flight + at most 1 trailing rerun', async () => {
    const commands = makeSampleCommands();
    let inFlightDetect = 0;
    let maxConcurrentDetect = 0;
    let pendingDetectResolvers = [];
    let holdDetect = false;

    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          inFlightDetect += 1;
          if (inFlightDetect > maxConcurrentDetect) {
            maxConcurrentDetect = inFlightDetect;
          }
          if (!holdDetect) {
            inFlightDetect -= 1;
            return { ok: true, byCommandId: {}, smtcSessions: [] };
          }
          return new Promise((resolve) => {
            pendingDetectResolvers.push(() => {
              inFlightDetect -= 1;
              resolve({ ok: true, byCommandId: {}, smtcSessions: [] });
            });
          });
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.saveCommands') {
          return { ok: true, commands };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    const detectCountBefore = env.calls.filter((c) => c.method === 'plugin.voice-app-control.detectRunning').length;
    assert.equal(detectCountBefore, 1);

    // Hold detectRunning open, then fire saveCommands + two overlapping voiceAppControl.updated events
    holdDetect = true;
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated' });
    env.doc.getElementById('save-settings-btn').click();
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated' });
    await flushMicrotasks();

    // Only 1 detectRunning should be in flight right now (no duplicate concurrent spawn)
    assert.equal(inFlightDetect, 1);
    assert.equal(maxConcurrentDetect, 1);
    assert.equal(pendingDetectResolvers.length, 1);

    // Resolve first in-flight refresh -> triggers at most 1 trailing rerun
    holdDetect = false;
    pendingDetectResolvers.shift()();
    await flushMicrotasks();

    const detectCountAfter = env.calls.filter((c) => c.method === 'plugin.voice-app-control.detectRunning').length;
    assert.equal(maxConcurrentDetect, 1, 'detectRunning must never run concurrently');
    assert.equal(detectCountAfter - detectCountBefore, 2, 'overlapping refreshes must coalesce to 1 in-flight + 1 trailing');
  });

  it('protects focused settings inputs during refresh and rejects blank/negative/NaN numeric settings', async () => {
    let stateDedupe = 3;
    let stateMaxAge = 30;
    let stateEnabled;
    const commands = makeSampleCommands();

    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          const st = { ok: true, mode: 'live', dedupeSec: stateDedupe, maxUtteranceAgeSec: stateMaxAge, loadError: '' };
          if (stateEnabled !== undefined) st.enabled = stateEnabled;
          return st;
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, dedupeSec: stateDedupe, maxUtteranceAgeSec: stateMaxAge, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.saveCommands') {
          return { ok: true, commands };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    const dedupeInput = env.doc.getElementById('setting-dedupe-sec');
    const maxAgeInput = env.doc.getElementById('setting-max-age-sec');

    // Focus #setting-dedupe-sec and edit value; refresh must NOT clobber it, while unfocused #setting-max-age-sec updates
    env.doc.activeElement = dedupeInput;
    dedupeInput.value = '12.5';
    stateDedupe = 9;
    stateMaxAge = 60;
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated', kind: 'logs' });
    await flushMicrotasks();
    assert.equal(dedupeInput.value, '12.5', 'focused #setting-dedupe-sec must not be overwritten');
    assert.equal(maxAgeInput.value, '60', 'unfocused #setting-max-age-sec must update');

    // Now focus #setting-max-age-sec and unfocus dedupe
    env.doc.activeElement = maxAgeInput;
    maxAgeInput.value = '99';
    stateDedupe = 7;
    stateMaxAge = 45;
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated', kind: 'logs' });
    await flushMicrotasks();
    assert.equal(dedupeInput.value, '7');
    assert.equal(maxAgeInput.value, '99', 'focused #setting-max-age-sec must not be overwritten');

    env.doc.activeElement = null;

    // Blank, whitespace, negative, and NaN settings must be rejected without calling saveCommands
    const saveCalls = () => env.calls.filter((c) => c.method === 'plugin.voice-app-control.saveCommands');
    for (const [badDedupe, badMaxAge] of [['', '30'], ['   ', '30'], ['3', ''], ['-1', '30'], ['3', '-5'], ['abc', '30']]) {
      const toastsBefore = env.toasts.length;
      dedupeInput.value = badDedupe;
      maxAgeInput.value = badMaxAge;
      env.doc.getElementById('save-settings-btn').click();
      await flushMicrotasks();
      assert.equal(saveCalls().length, 0, `invalid settings (${badDedupe}, ${badMaxAge}) must not call saveCommands`);
      assert.equal(env.toasts.length, toastsBefore + 1, 'invalid settings must emit error toast');
    }

    // Explicit "0" is valid, and missing enabled on pluginState defaults to false (aligned with === true)
    dedupeInput.value = '0';
    maxAgeInput.value = ' 0 ';
    env.doc.getElementById('save-settings-btn').click();
    await flushMicrotasks();
    assert.equal(saveCalls().length, 1);
    assert.equal(saveCalls()[0].params.dedupeSec, 0);
    assert.equal(saveCalls()[0].params.maxUtteranceAgeSec, 0);
    assert.equal(saveCalls()[0].params.enabled, false);
  });

  it('skips detectRunning on log-only voiceAppControl.updated and calls detectRunning on full updates', async () => {
    let logs = [];
    const commands = makeSampleCommands();
    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs, total: logs.length };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    const detectCount = () => env.calls.filter((c) => c.method === 'plugin.voice-app-control.detectRunning').length;
    const getLogsCount = () => env.calls.filter((c) => c.method === 'plugin.voice-app-control.getLogs').length;
    const listCount = () => env.calls.filter((c) => c.method === 'plugin.voice-app-control.listCommands').length;

    assert.equal(detectCount(), 1);
    const logsBefore = getLogsCount();
    const listBefore = listCount();

    // Log-only updates ('logs' and 'log') update logs + state without calling detectRunning or listCommands
    logs = [
      { id: 'log-nm', at: '2026-11-22T03:00:00.000Z', source: 'voice-inlet', mode: 'live', text: '雑談', status: 'no-match', message: '一致するコマンドなし' },
    ];
    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated', kind: 'logs' });
    await flushMicrotasks();
    assert.equal(detectCount(), 1, 'kind=logs must skip detectRunning');
    assert.equal(listCount(), listBefore, 'kind=logs must skip listCommands');
    assert.equal(getLogsCount(), logsBefore + 1);
    assert.ok(env.doc.getElementById('logs-tbody').textContent.includes('雑談'));

    env.emitEvent('plugin.dataChanged', { topic: 'voiceAppControl.updated', kind: 'log' });
    await flushMicrotasks();
    assert.equal(detectCount(), 1, 'kind=log must skip detectRunning');
    assert.equal(getLogsCount(), logsBefore + 2);

    // Full update kinds ('execution', 'commands', 'test', 'state', and omitted kind) MUST call detectRunning
    for (const fullKind of ['execution', 'commands', 'test', 'state', undefined]) {
      const before = detectCount();
      const payload = fullKind === undefined
        ? { topic: 'voiceAppControl.updated' }
        : { topic: 'voiceAppControl.updated', kind: fullKind };
      env.emitEvent('plugin.dataChanged', payload);
      await flushMicrotasks();
      assert.equal(detectCount(), before + 1, `kind=${String(fullKind)} must call detectRunning`);
    }
  });

  it('preserves pendingRefresh when marust:panel-activity transitions false -> true while document.hidden === true', async () => {
    const env = bootPanel({
      onCall(method) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands: [] };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    const getStateCount = () => env.calls.filter((c) => c.method === 'plugin.voice-app-control.getState').length;
    const initialCount = getStateCount();

    env.emitPanelActivity(false);
    env.doc.hidden = true;
    env.doc.visibilityState = 'hidden';

    // Reactivate panel-activity while document is still hidden -> no immediate refresh
    env.emitPanelActivity(true);
    await flushMicrotasks();
    assert.equal(getStateCount(), initialCount, 'must not refresh while document.hidden is true');

    // Unhide document and fire visibilitychange -> preserved pendingRefresh triggers refreshAll()
    env.doc.hidden = false;
    env.doc.visibilityState = 'visible';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks();
    assert.equal(getStateCount(), initialCount + 1, 'visibilitychange after hidden reactivation must trigger refreshAll');
  });

  it('closes editor when deleting the currently edited command and renders CSV warnings via textContent', async () => {
    let commands = makeSampleCommands();
    const env = bootPanel({
      confirmResult: true,
      onCall(method, params) {
        if (method === 'plugin.voice-app-control.getState') {
          return { ok: true, mode: 'live', enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '' };
        }
        if (method === 'plugin.voice-app-control.listCommands') {
          return { ok: true, enabled: true, dedupeSec: 3, maxUtteranceAgeSec: 30, loadError: '', commands };
        }
        if (method === 'plugin.voice-app-control.detectRunning') {
          return { ok: true, byCommandId: {}, smtcSessions: [] };
        }
        if (method === 'plugin.voice-app-control.getLogs') {
          return { ok: true, logs: [], total: 0 };
        }
        if (method === 'plugin.voice-app-control.deleteCommand') {
          commands = commands.filter((c) => c.id !== params.id);
          return { ok: true, removedId: params.id, commands };
        }
        if (method === 'plugin.voice-app-control.importCsv') {
          return {
            ok: true,
            addedCommands: 1,
            addedPhrases: 2,
            skippedDuplicates: 0,
            warnings: [
              'Line 2: expected 3 columns, got 1',
              'Line 4: unsupported kind "pause"',
            ],
            commands,
          };
        }
        return { ok: true };
      },
    });
    await flushMicrotasks();

    // Open editor for row 0 ('cmd-ivcam-start')
    env.doc.querySelectorAll('.btn-edit')[0].click();
    const editor = env.doc.getElementById('editor-panel');
    assert.equal(editor.hidden, false);
    assert.equal(editor.getAttribute('data-editing'), 'edit');

    // Deleting row 1 ('cmd-mb-play') leaves editor for row 0 open
    env.doc.querySelectorAll('.btn-delete')[1].click();
    await flushMicrotasks();
    assert.equal(editor.hidden, false, 'deleting a different command must keep editor open');

    // Deleting row 0 ('cmd-ivcam-start', currently being edited) must close editor & clear editingId
    env.doc.querySelectorAll('.btn-delete')[0].click();
    await flushMicrotasks();
    assert.equal(editor.hidden, true, 'deleting currently edited command must close editor');
    assert.equal(editor.getAttribute('data-editing'), 'false');

    // CSV import surfaces actual warnings strings in #csv-result via textContent
    env.doc.getElementById('csv-text').value = 'テスト,start,https://example.com\nbadline\n';
    env.doc.getElementById('csv-import-btn').click();
    await flushMicrotasks();
    const csvResultText = env.doc.getElementById('csv-result').textContent;
    assert.ok(csvResultText.includes('Line 2: expected 3 columns, got 1'));
    assert.ok(csvResultText.includes('Line 4: unsupported kind "pause"'));
  });
});
