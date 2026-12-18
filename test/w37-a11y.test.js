'use strict';

const C = require('./_community');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const a11y = require('../ui/a11y');

const root = path.join(__dirname, '..');
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function read(rel) {
  return fs.readFileSync(C.resolveRel(rel), 'utf8');
}

function ownedCss() {
  const files = ['plugins/ui-standard/shell/hub.css'];
  const plugins = path.join(root, 'plugins');
  fs.readdirSync(plugins).forEach(function (name) {
    const dir = path.join(plugins, name, 'ui');
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir).forEach(function (file) {
      if (file.endsWith('.css')) files.push(path.join('plugins', name, 'ui', file).replace(/\\/g, '/'));
    });
  });
  return files;
}

function ownedHtml() {
  const files = ['ui/hub.html'];
  const plugins = path.join(root, 'plugins');
  fs.readdirSync(plugins).forEach(function (name) {
    const dir = path.join(plugins, name, 'ui');
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir).forEach(function (file) {
      if (file.endsWith('.html')) files.push(path.join('plugins', name, 'ui', file).replace(/\\/g, '/'));
    });
  });
  return files;
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function hexOf(token) {
  if (!token) return '';
  const m = String(token).match(/#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/);
  if (!m) return '';
  let h = m[1].toLowerCase();
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  return '#' + h;
}

function channel(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function contrast(a, b) {
  function lum(hex) {
    const n = hex.slice(1);
    const r = channel(parseInt(n.slice(0, 2), 16));
    const g = channel(parseInt(n.slice(2, 4), 16));
    const bl = channel(parseInt(n.slice(4, 6), 16));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  }
  const L1 = lum(a);
  const L2 = lum(b);
  const hi = Math.max(L1, L2);
  const lo = Math.min(L1, L2);
  return (hi + 0.05) / (lo + 0.05);
}

function varsIn(css) {
  const vars = {};
  const re = /(--[A-Za-z0-9-]+)\s*:\s*([^;}{]+)/g;
  let m;
  while ((m = re.exec(css))) {
    const hex = hexOf(m[2]);
    if (hex) vars[m[1]] = hex;
  }
  return vars;
}

function resolveColor(value, vars) {
  const direct = hexOf(value);
  if (direct) return direct;
  const ref = String(value || '').match(/var\(\s*(--[A-Za-z0-9-]+)/);
  if (ref && vars[ref[1]]) return vars[ref[1]];
  return '';
}

function blocks(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) out.push({ selector: m[1], body: m[2] });
  return out;
}

function decl(body, name) {
  const re = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]+)', 'i');
  const m = body.match(re);
  return m ? m[1].trim() : '';
}

function fontSizes(css) {
  const found = [];
  const clean = stripComments(css);
  const rules = blocks(clean);
  rules.forEach(function (rule) {
    ['font-size', 'font'].forEach(function (prop) {
      const value = decl(rule.body, prop);
      if (!value || value === 'inherit') return;
      const re = /([0-9]*\.?[0-9]+)(px|rem|em)\b/g;
      let m;
      while ((m = re.exec(value))) {
        const n = parseFloat(m[1]);
        const unit = m[2].toLowerCase();
        const px = unit === 'px' ? n : n * 16;
        found.push({ px: px, raw: m[0], selector: rule.selector.trim() });
      }
    });
  });
  return found;
}

function visibleButtonText(inner) {
  return inner
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasWords(text) {
  return /[0-9A-Za-z\u3040-\u30ff\u4e00-\u9fff]/.test(text);
}

function makeEl(tag, attrs, children) {
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    disabled: false,
    hidden: false,
    isConnected: true,
    attrs: Object.assign({}, attrs || {}),
    children: children || [],
    setAttribute: function (name, value) { this.attrs[name] = String(value); },
    getAttribute: function (name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    hasAttribute: function (name) { return this.getAttribute(name) != null; },
    contains: function (node) {
      if (node === this) return true;
      return this.children.some(function (child) {
        return child === node || (child.contains && child.contains(node));
      });
    },
    querySelectorAll: function () {
      const out = [];
      function walk(node) {
        node.children.forEach(function (child) {
          out.push(child);
          walk(child);
        });
      }
      walk(this);
      return out;
    },
    focus: function () {
      this.focusCount = (this.focusCount || 0) + 1;
      global.document.activeElement = this;
    }
  };
  el.children.forEach(function (child) { child.parentNode = el; });
  return el;
}

test('icon-only buttons have an accessible name', function () {
  ownedHtml().forEach(function (rel) {
    const html = read(rel);
    const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
    let m;
    while ((m = re.exec(html))) {
      const open = m[1];
      const text = visibleButtonText(m[2]);
      const labelled = /aria-label\s*=\s*"[^"]+"|aria-labelledby\s*=\s*"[^"]+"/i.test(open) || hasWords(text);
      assert.ok(labelled, rel + ' button has no name: ' + m[0].slice(0, 120));
    }
  });
});

test('focus-visible rules exist in hub and plugin css', function () {
  const files = ownedCss();
  assert.ok(files.indexOf('plugins/ui-standard/shell/hub.css') !== -1);
  assert.ok(files.length > 10);
  files.forEach(function (rel) {
    assert.ok(read(rel).indexOf(':focus-visible') !== -1, rel);
  });
  assert.ok(read('plugins-author/sample-v2/ui/panel.html').indexOf('panel.css') !== -1);
});

test('result regions and the hotkey toast are polite live regions', function () {
  const hub = require('./_ui-source').shellDocument();
  assert.ok(read('plugins/bulk-title/ui/panel.html').indexOf('id="results" aria-live="polite"') !== -1);
  assert.ok(hub.indexOf('id="hotkey-toast"') !== -1);
  assert.ok(hub.indexOf('aria-live="polite"') !== -1);
  const a11yAt = hub.indexOf('<script src="/ui/a11y.js"></script>');
  const hubAt = hub.indexOf('<script src="/plugins/ui-standard/shell/hub.js"></script>');
  assert.ok(a11yAt !== -1 && hubAt !== -1 && a11yAt < hubAt);
  const expect = [
    'plugins/sites/fc2/ui/panel.html',
    'plugins/gcal/ui/panel.html',
    'plugins/raid-twitch/ui/panel.html',
    'plugins/timer/ui/clock.html',
    'plugins-author/sample-v2/ui/panel.html'
  ];
  expect.forEach(function (rel) {
    assert.ok(read(rel).indexOf('aria-live="polite"') !== -1, rel);
  });
});

test('no positive tabindex in hub or plugin html', function () {
  ownedHtml().forEach(function (rel) {
    const html = read(rel);
    const re = /tabindex\s*=\s*"(-?\d+)"/gi;
    let m;
    while ((m = re.exec(html))) {
      assert.ok(Number(m[1]) <= 0, rel + ' tabindex ' + m[1]);
    }
  });
});

test('text colors contrast at least 4.5 against their surfaces', function () {
  ownedCss().forEach(function (rel) {
    const css = stripComments(read(rel));
    const vars = varsIn(css);
    const surfaces = [];
    ['--bg', '--panel'].forEach(function (name) {
      if (vars[name]) surfaces.push(vars[name]);
    });
    blocks(css).forEach(function (rule) {
      const sel = rule.selector;
      const bg = resolveColor(decl(rule.body, 'background'), vars) || resolveColor(decl(rule.body, 'background-color'), vars);
      if (bg && /(^|[\s,])(body|:root|\.card)(?=[\s,{]|$)/.test(sel) && !/disabled/i.test(sel)) surfaces.push(bg);
      const color = resolveColor(decl(rule.body, 'color'), vars);
      if (!color) return;
      const targets = [];
      if (bg) targets.push(bg);
      else surfaces.forEach(function (surface) { targets.push(surface); });
      if (!targets.length) return;
      targets.forEach(function (surface) {
        const ratio = contrast(color, surface);
        assert.ok(ratio >= 4.5, rel + ' ' + color + ' on ' + surface + ' = ' + ratio.toFixed(2) + ' in ' + sel.trim());
      });
    });
  });
});

test('owned css has no font-size under 12px', function () {
  ownedCss().forEach(function (rel) {
    fontSizes(read(rel)).forEach(function (item) {
      assert.ok(item.px >= 12, rel + ' ' + item.raw + ' (' + item.px + 'px) ' + item.selector);
    });
  });
});

test('emergency and destination color is not the only cue in the hub markup', function () {
  const hub = require('./_ui-source').shellDocument();
  // 計画 L1: 「全部止める」は色で状態を分けない（青＝押せる・灰＝未接続で、文字が同じことを言う）。色の説明は要らない。
  assert.ok(hub.indexOf('id="emergency-color-note"') === -1);
  assert.ok(read('host/core/engine/emergency-button.js').indexOf("label: 'OBS 未接続'") !== -1, '未接続は色だけでなく文字でも示す');
  assert.ok(hub.indexOf('id="stream-buttons"') !== -1);
  assert.ok(read('plugins/ui-standard/shell/panels/destinations.js').indexOf('stateText') !== -1, '配信ボタンは色だけでなく文字（配信中・停止中）でも状態を示す');
  assert.ok(read('plugins/ui-standard/shell/panels/destinations.js').indexOf('STR.stateStopped') !== -1);
});

test('dialog helpers move focus in and restore it without watching the DOM', function () {
  const src = read('ui/a11y.js');
  assert.ok(src.indexOf('MutationObserver') === -1);
  assert.ok(src.indexOf('DOMContentLoaded') === -1);
  assert.strictEqual(typeof a11y.focusDialog, 'function');
  assert.strictEqual(typeof a11y.restoreDialogFocus, 'function');

  const opener = makeEl('button');
  const field = makeEl('input', { type: 'text' });
  const cancel = makeEl('button');
  const skip = makeEl('button', { tabindex: '-1' });
  const dialog = makeEl('div', {}, [field, skip, cancel]);
  global.document = { activeElement: opener };
  const focused = a11y.focusDialog(dialog);
  assert.strictEqual(focused, field);
  assert.strictEqual(field.focusCount, 1);
  assert.strictEqual(skip.focusCount, undefined);
  const restored = a11y.restoreDialogFocus(dialog);
  assert.strictEqual(restored, opener);
  assert.strictEqual(opener.focusCount, 1);
  assert.strictEqual(a11y.focusDialog(null), null);
  opener.isConnected = false;
  global.document.activeElement = opener;
  const again = makeEl('div', {}, [makeEl('input')]);
  a11y.focusDialog(again);
  assert.strictEqual(a11y.restoreDialogFocus(again), null);
});

if (failed) {
  console.error(failed + ' failed');
  process.exit(1);
}
console.log('w37-a11y ok');
