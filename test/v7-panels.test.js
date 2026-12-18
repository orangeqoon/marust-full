'use strict';

const C = require('./_community');

// V7 C3: 題名・コメントの画面は bulk-title・comment-send の iframe パネル。
// 確認の門は親の窓（marust.confirm）、本物への送信は窓の中継（marust.relay）だけを通ること、
// 書き込みはプラグイン自身の操作（actions）だけであることを確かめる。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { relayMethods } = require('../host/layer1/panel-messages');

const ROOT = path.join(__dirname, '..');
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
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

function manifestOf(id) {
  return JSON.parse(read('plugins/' + id + '/manifest.json'));
}

// ---- ごく小さい偽の DOM（panel.js が使う分だけ） ----
function makeDom() {
  const byId = {};
  function El(tag) {
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    const self = this;
    this.classList = {
      toggle(name, on) {
        const names = self.className.split(' ').filter(Boolean);
        const has = names.indexOf(name) !== -1;
        const want = on === undefined ? !has : !!on;
        if (want && !has) names.push(name);
        if (!want && has) names.splice(names.indexOf(name), 1);
        self.className = names.join(' ');
      }
    };
    Object.defineProperty(this, 'firstChild', { get() { return self.children[0] || null; } });
  }
  El.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
  El.prototype.getAttribute = function (k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; };
  El.prototype.addEventListener = function (type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); };
  El.prototype.appendChild = function (child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    this.children.push(child);
    child.parentNode = this;
    return child;
  };
  El.prototype.removeChild = function (child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  };
  El.prototype.insertBefore = function (child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
    child.parentNode = this;
    return child;
  };
  El.prototype.contains = function (node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  };
  El.prototype.closest = function (tag) {
    for (let n = this; n; n = n.parentNode) if (n.tagName === tag) return n;
    return null;
  };
  El.prototype.querySelector = function (selector) {
    const m = /^\[data-field="([a-z]+)"\]$/.exec(selector);
    if (!m) return null;
    const hit = (node) => {
      for (const child of node.children) {
        if (child.attrs['data-field'] === m[1]) return child;
        const deeper = hit(child);
        if (deeper) return deeper;
      }
      return null;
    };
    return hit(this);
  };
  El.prototype.all = function (tag) {
    let out = [];
    this.children.forEach((child) => {
      if (child.tagName === tag) out.push(child);
      out = out.concat(child.all(tag));
    });
    return out;
  };
  El.prototype.fire = function (type, ev) {
    (this.listeners[type] || []).forEach((fn) => fn(ev || {}));
  };
  El.prototype.text = function () {
    return this.textContent + this.children.map((c) => c.text()).join('');
  };
  const document = {
    createElement(tag) { return new El(tag); },
    createTextNode(text) { const e = new El('#text'); e.textContent = text; return e; },
    getElementById(id) { return byId[id] || null; },
    querySelectorAll() { return []; },
    addEventListener() {}, dispatchEvent() {},
    documentElement: { scrollHeight: 100 }
  };
  function add(id, tag, parent) {
    const e = new El(tag);
    e.attrs.id = id;
    byId[id] = e;
    if (parent) parent.appendChild(e);
    return e;
  }
  return { document, add, El, byId };
}

function runPanel(rel, setupDom, marust) {
  const dom = makeDom();
  setupDom(dom);
  const timers = [];
  const win = {
    marust,
    addEventListener() {},
    parent: {}
  };
  const sandbox = {
    Event: class { constructor(type) { this.type = type; } },
    document: dom.document,
    window: win,
    parent: win.parent,
    setInterval(fn) { timers.push(fn); return timers.length; },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    Promise,
    Math,
    String,
    Object,
    Array,
    JSON
  };
  vm.createContext(sandbox);
  vm.runInContext(read(rel), sandbox, { filename: rel });
  return { dom, sandbox };
}

// vm の中で作られた値は prototype が違うので、比べる前に JSON を通す
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

async function main() {
  await test('manifest: パネル main・窓の中継・自分の書き込みと外部リンクの操作を宣言している', () => {
    const t = manifestOf('bulk-title');
    const c = manifestOf('comment-send');
    assert.deepStrictEqual(t.panels.map((p) => p.name), ['main']);
    assert.deepStrictEqual(c.panels.map((p) => p.name), ['main']);
    // windowOnly の書き込みは操作に包むと windowOnly でなくなる（CLI・MCP からも呼べる）ので、窓の中継で通す
    assert.deepStrictEqual(t.ui.relay, ['hub.fanout', 'favorites.add', 'favorites.remove', 'favorites.merge', 'auth.reauth']);
    assert.strictEqual(t.actions, undefined);
    assert.deepStrictEqual(c.ui.relay, ['sites.setCommentSend', 'auth.reauth', 'fc2comment.setDisplayName']);
    assert.deepStrictEqual(Object.keys(c.actions), ['send', 'openFc2']);
    assert.strictEqual(c.actions.send, 'write');
    assert.strictEqual(c.actions.openFc2, 'write');
    const tm = require('../plugins/bulk-title/index.js');
    const cm = require('../plugins/comment-send/index.js');
    assert.strictEqual(tm.actions, undefined);
    assert.strictEqual(typeof cm.actions.send, 'function');
    assert.strictEqual(typeof cm.actions.openFc2, 'function');
    assert.strictEqual(typeof cm.onEvent, 'function', 'subscribes を持つので onEvent が要る');
    // 外から入れたものの宣言は無視される・内蔵なら通る
    assert.deepStrictEqual(relayMethods('set', t), t.ui.relay);
    assert.deepStrictEqual(relayMethods('user', t), []);
  });

  await test('画面のファイル: インラインの script・style・innerHTML を使わない（CSP と XSS）', () => {
    ['bulk-title', 'comment-send', 'uplink-estimate', 'hotkeys', 'overlay-basic'].forEach((id) => {
      const html = read('plugins/' + id + '/ui/panel.html');
      assert.ok(!/<script(?![^>]*\ssrc=)/i.test(html), id + ': インライン script');
      assert.ok(!/\sstyle=/i.test(html) && !/<style/i.test(html), id + ': インライン style');
      ['panel.js', 'bridge.js'].forEach((file) => {
        const js = read('plugins/' + id + '/ui/' + file);
        assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(js), id + '/' + file);
      });
    });
  });

  await test('bulk-title の画面: 本物の送信は中継 1 回だけ。確認の印（confirmed など）は iframe が付けない。親が「やめる」と答えたらキャンセルと出す', async () => {
    async function drive(reply) {
      const calls = [];
      const marust = {
        can: () => ({ read: true, write: true }),
        onPerm() {},
        onEvent() {},
        size() {},
        toast() {},
        call(method) {
          calls.push(['call', method]);
          if (method === 'hub.getState') {
            return Promise.resolve({ ok: true, modeSummary: { live: 1, shadow: 0, legacy: 0 }, plugins: [{ id: 'site-twitch', name: 'Twitch' }], engineStatus: { detail: '接続済み' }, devMode: false });
          }
          if (method === 'favorites.get') return Promise.resolve({ ok: true, titles: [], categories: [] });
          return Promise.resolve({ ok: true, destinations: [] });
        },
        relay(method, params) {
          calls.push(['relay', method, params]);
          return Promise.resolve(reply);
        },
        confirm() {
          calls.push(['confirm']);
          return Promise.resolve(true);
        }
      };
      const run = runPanel('plugins/bulk-title/ui/panel.js', (dom) => {
        const setup = dom.add('setup', 'div');
        const label1 = new dom.El('label');
        setup.appendChild(label1);
        const title = dom.add('title', 'input', label1);
        const label2 = new dom.El('label');
        setup.appendChild(label2);
        const category = dom.add('category', 'input', label2);
        dom.add('send', 'button');
        dom.add('obs-status', 'p');
        dom.add('results', 'div');
        dom.add('category-suggestions', 'datalist');
        title.value = '新しい題名';
        category.value = 'ゲーム';
      }, marust);
      await flush();
      run.dom.byId.send.fire('click');
      await flush();
      await flush();
      return { calls, results: run.dom.byId.results.text() };
    }

    const done = await drive({ ok: true, results: [{ id: 'site-twitch', result: 'ok', message: '' }], summary: { live: 1 }, mode: 'live' });
    const relays = done.calls.filter((c) => c[0] === 'relay');
    assert.strictEqual(relays.length, 1);
    assert.deepStrictEqual(plain(relays[0][2]), { title: '新しい題名', category: 'ゲーム' });
    assert.ok(!done.calls.some((c) => c[0] === 'confirm'), '確認の窓は親が出す。iframe は頼まない');
    assert.ok(done.results.indexOf('site-twitch') !== -1);
    assert.ok(!done.calls.some((c) => c[0] === 'call' && c[1] === 'hub.fanout'), 'call では呼ばない');
    const canceled = await drive({ ok: true, canceled: true });
    assert.ok(canceled.results.indexOf('キャンセル') !== -1);
  });

  await test('comment-send の操作 send: 送る前の検査は chat.send と同じ・サイトが無ければ no-sink', async () => {
    const mod = require('../plugins/comment-send/index.js');
    mod.load({ peers: { run: async () => ({ result: 'skip' }), list: () => [] }, bus: { publish() {} }, logger() {}, api: { register() { return { ok: true }; } } });
    assert.strictEqual((await mod.actions.send({ text: '', sites: ['twitch'] })).error, 'bad-text');
    assert.strictEqual((await mod.actions.send({ text: 'a', sites: [] })).error, 'sites-length');
    assert.strictEqual((await mod.actions.send({ text: 'a', sites: ['Bad Site'] })).error, 'bad-site');
    const out = await mod.actions.send({ text: 'こんにちは', sites: ['twitch'] });
    assert.strictEqual(out.ok, true);
    assert.deepStrictEqual(out.results, [{ site: 'twitch', ok: false, error: 'no-sink' }]);
    mod.stop();
    assert.strictEqual((await mod.actions.send({ text: 'a', sites: ['twitch'] })).error, 'unavailable');
  });

  await test('comment-send の画面: 送る・全部／なし・書き込めないサイトは選べない', async () => {
    const calls = [];
    const marust = {
      can: () => ({ read: true, write: true }),
      onPerm() {},
      onEvent() {},
      toast() {},
      relay(method, params) { calls.push(['relay', method, params]); return Promise.resolve({ ok: true }); },
      call(method, params) {
        calls.push(['call', method, params]);
        if (method === 'chat.recent') return Promise.resolve({ ok: true, messages: [{ site: 'fc2', name: '<b>A</b>', text: '<img src=x>', at: '2026-10-10T12:00:01' }] });
         if (method === 'modes.list') return Promise.resolve({ ok: true, plugins: [{ id: 'sink-twitch', mode: 'live' }, { id: 'sink-youtube', mode: 'live' }, { id: 'sink-kick', mode: 'legacy' }, { id: 'site-youtube', mode: 'live' }, { id: 'site-kick', mode: 'live' }] });
         if (method === 'sites.loginStatus') return Promise.resolve({ ok: true, sites: [{ id: 'youtube', state: 'logged-in' }, { id: 'kick', state: 'logged-in' }] });
        if (method === 'plugin.comment-send.send') return Promise.resolve({ ok: true, results: [{ site: 'twitch', ok: true }] });
        return Promise.resolve({ ok: false });
      }
    };
    // querySelectorAll は pill の input を返す必要がある。チェックボックスを集める簡易版にする
    const run = runPanel('plugins/comment-send/ui/panel.js', (dom) => {
      dom.add('chat-list', 'div');
      dom.add('chat-text', 'input');
      dom.add('chat-sites', 'div');
      dom.add('chat-send', 'button');
      dom.add('chat-send-results', 'div');
      dom.add('chat-all', 'button');
      dom.add('chat-none', 'button');
      const boxes = [];
      const realCreate = dom.document.createElement;
      dom.document.createElement = function (tag) {
        const e = realCreate.call(dom.document, tag);
        if (tag === 'input') boxes.push(e);
        return e;
      };
      dom.document.querySelectorAll = function (sel) {
        return sel === '[data-chat-site]' ? boxes.filter((b) => b.getAttribute('data-chat-site')) : [];
      };
    }, marust);
    await flush();
    await flush();
    const list = run.dom.byId['chat-list'];
    assert.ok(list.text().indexOf('<b>A</b>') !== -1, 'タグは文字として出る');
    assert.ok(list.text().indexOf('FC2') !== -1);
    const sitesText = run.dom.byId['chat-sites'].text();
    assert.ok(sitesText.indexOf('Twitch') !== -1 && sitesText.indexOf('Kick') !== -1);
    assert.ok(sitesText.indexOf('コメントの書き込みがオフです。') !== -1, 'kick は理由つきで選べない');
     const siteBoxes = run.dom.document.querySelectorAll('[data-chat-site]');
     assert.strictEqual(siteBoxes.filter((box) => box.checked).length, 2, '初期状態は送信可能なサイトを全部選ぶ');
     siteBoxes.find((box) => box.getAttribute('data-chat-site') === 'twitch').fire('click', { preventDefault() {} });
     assert.strictEqual(siteBoxes.filter((box) => box.checked).length, 1, '送信先をクリックすると単独選択になる');
     assert.strictEqual(siteBoxes[0].checked, true, 'クリックした送信先だけ選ぶ');
    run.dom.byId['chat-text'].value = 'やあ';
    run.dom.byId['chat-send'].fire('click');
    assert.strictEqual(run.dom.byId['chat-text'].value, '', '送信開始時に入力欄を空にする');
    await flush();
    const sent = calls.filter((c) => c[1] === 'plugin.comment-send.send');
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(plain(sent[0][2]), { text: 'やあ', sites: ['twitch'] });
    assert.ok(run.dom.byId['chat-send-results'].text().indexOf('Twitch') !== -1);
    assert.ok(!calls.some((c) => c[1] === 'chat.send'), 'iframe は chat.send を直接呼ばない');
  });

  await test('comment-send の画面: 失敗コードごとの対策を日本語で表示する', async () => {
    const marust = {
      can: () => ({ read: true, write: true }),
      onPerm() {},
      onEvent() {},
      toast() {},
      call(method) {
        if (method === 'chat.recent') return Promise.resolve({ ok: true, messages: [] });
        if (method === 'modes.list') return Promise.resolve({ ok: true, plugins: [{ id: 'sink-youtube', mode: 'live' }, { id: 'site-youtube', mode: 'live' }] });
        if (method === 'sites.loginStatus') return Promise.resolve({ ok: true, sites: [{ id: 'youtube', state: 'logged-in' }] });
        if (method === 'plugin.comment-send.send') return Promise.resolve({ ok: true, results: [{ site: 'youtube', ok: false, error: 'no-credentials' }] });
        if (method === 'plugin.comment-send.openFc2') return Promise.resolve({ ok: true });
        return Promise.resolve({ ok: false });
      }
    };
    const run = runPanel('plugins/comment-send/ui/panel.js', (dom) => {
      dom.add('chat-list', 'div');
      dom.add('chat-text', 'input');
      dom.add('chat-sites', 'div');
      dom.add('chat-send', 'button');
      dom.add('chat-send-results', 'div');
      dom.add('chat-all', 'button');
      dom.add('chat-none', 'button');
      const boxes = [];
      const realCreate = dom.document.createElement;
      dom.document.createElement = function (tag) {
        const e = realCreate.call(dom.document, tag);
        if (tag === 'input') boxes.push(e);
        return e;
      };
      dom.document.querySelectorAll = function (sel) {
        return sel === '[data-chat-site]' ? boxes.filter((b) => b.getAttribute('data-chat-site')) : [];
      };
    }, marust);
    await flush();
    await flush();
    run.dom.byId['chat-text'].value = '確認';
    run.dom.byId['chat-send'].fire('click');
    await flush();
    const text = run.dom.byId['chat-send-results'].text();
    assert.ok(text.indexOf('YouTube') !== -1 && text.indexOf('ログイン情報または配信枠情報がありません') !== -1, text);
  });

  await test('Kickの結び直しは両画面から明示操作で起動する', async () => {
    for (const rel of ['plugins/comment-send/ui/panel.js', 'plugins/bulk-title/ui/panel.js']) {
      const src = read(rel);
      const match = /function addKickRelink\(container\) \{[\s\S]*?\n\}/.exec(src);
      assert.ok(match, rel);
      const children = [];
      const calls = [];
      const make = (tag, cls, text) => ({ tag, textContent: text, disabled: false, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
      const context = {
        el: make,
        writable: () => true,
        window: { marust: { can: () => ({ write: true }), relay: (method, params) => { calls.push([method, params]); return Promise.resolve({ ok: true }); } } },
        Promise
      };
      vm.runInNewContext(match[0], context);
      context.addKickRelink({ appendChild: (node) => children.push(node) });
      assert.strictEqual(calls.length, 0, '描画だけでは認証を始めない');
      children[0].listeners.click();
      await flush();
      assert.deepStrictEqual(plain(calls), [['auth.reauth', { site: 'kick' }]]);
      assert.ok(children[1].textContent.includes('完了'));
    }
  });

  await test('YouTube の題名エラーから明示操作でつなぎ直す', async () => {
    const src = read('plugins/bulk-title/ui/panel.js');
    assert.ok(src.includes("if (site === 'youtube' && (info.tone === 'card-error'"));
    const match = /function addYouTubeRelink\(container\) \{[\s\S]*?\n\}/.exec(src);
    assert.ok(match);
    const children = [];
    const calls = [];
    const make = (tag, cls, text) => ({ textContent: text, disabled: false, listeners: {}, setAttribute() {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
    const context = { el: make, window: { marust: { can: () => ({ write: true }), relay: (method, params) => { calls.push([method, params]); return Promise.resolve({ ok: true }); } } }, Promise };
    vm.runInNewContext(match[0], context);
    context.addYouTubeRelink({ appendChild: node => children.push(node) });
    assert.strictEqual(calls.length, 0);
    children[0].listeners.click();
    await flush();
    assert.deepStrictEqual(plain(calls), [['auth.reauth', { site: 'youtube' }]]);
    assert.ok(children[1].textContent.includes('再送'));
  });

  await test('L9c: わんコメとつながっていないとコメントの窓に案内が出て、つながると消える（調べられないときは出さない）', async () => {
    async function paint(inletsReply) {
      const marust = {
        can: () => ({ read: true, write: true }),
        onPerm() {},
        onEvent() {},
        toast() {},
        relay() { return Promise.resolve({ ok: true }); },
        call(method) {
          if (method === 'chat.inlets') return Promise.resolve(inletsReply);
          if (method === 'chat.recent') return Promise.resolve({ ok: true, messages: [] });
          if (method === 'modes.list') return Promise.resolve({ ok: true, plugins: [] });
          return Promise.resolve({ ok: false });
        }
      };
      const run = runPanel('plugins/comment-send/ui/panel.js', (dom) => {
        ['chat-list', 'chat-sites', 'chat-send-results'].forEach((id) => dom.add(id, 'div'));
        dom.add('chat-text', 'input');
        ['chat-send', 'chat-all', 'chat-none', 'chat-onecomme-open'].forEach((id) => dom.add(id, 'button'));
        const box = dom.add('chat-onecomme', 'div');
        box.hidden = true;
        const steps = dom.add('chat-onecomme-steps', 'div');
        steps.hidden = true;
      }, marust);
      await flush();
      await flush();
      return run;
    }
    const none = await paint({ ok: true, inlets: {} });
    assert.strictEqual(none.dom.byId['chat-onecomme'].hidden, false, 'コメントが一度も来ていなければ案内を出す');
    const other = await paint({ ok: true, inlets: { twitch: { owner: 'x', skipped: 0, lastSource: 'chat-twitch', lastAt: '' } } });
    assert.strictEqual(other.dom.byId['chat-onecomme'].hidden, false, 'わんコメ以外の入り口だけでも案内は消さない');
    const linked = await paint({ ok: true, inlets: { youtube: { owner: '', skipped: 0, lastSource: 'onecomme', lastAt: '2026-10-14T00:00:00Z' } } });
    assert.strictEqual(linked.dom.byId['chat-onecomme'].hidden, true, 'わんコメから来たコメントがあれば案内は出ない');
    const unknown = await paint({ ok: false, error: 'unavailable' });
    assert.strictEqual(unknown.dom.byId['chat-onecomme'].hidden, true, '調べられないときは出さない');
    const steps = none.dom.byId['chat-onecomme-steps'];
    assert.strictEqual(steps.hidden, true);
    none.dom.byId['chat-onecomme-open'].fire('click');
    assert.strictEqual(steps.hidden, false, '「入れ方を見る」で手順が開く');
    none.dom.byId['chat-onecomme-open'].fire('click');
    assert.strictEqual(steps.hidden, true);
  });

  await test('L9c: 案内ページ plugins/ui-standard/shell/guide/onecomme.html は公式の URL（onecomme.com）だけを載せ、ヘルプメニューからつながる', () => {
    const STRS = new Function(read('plugins/ui-standard/shell/strings.js') + '; return STR;')();
    assert.strictEqual(STRS.onecommeGuidePath, '/plugins/ui-standard/shell/guide/onecomme.html');
    assert.ok(fs.existsSync(path.join(ROOT, 'plugins/ui-standard/shell/guide/onecomme.html')));
    assert.ok(/STR\.helpOnecommeGuide/.test(read('plugins/ui-standard/shell/menubar.js')) && /STR\.onecommeGuidePath/.test(read('plugins/ui-standard/shell/menubar.js')));
    const page = read('plugins/ui-standard/shell/guide/onecomme.html');
    const urls = page.match(/https?:\/\/[^\s"'<>)]+/g) || [];
    assert.ok(urls.length >= 1);
    urls.forEach((u) => assert.ok(/^https:\/\/onecomme\.com(\/|$)/.test(u), 'onecomme.com 以外の URL: ' + u));
    assert.ok(!/<script|<style/i.test(page), '案内ページにインラインの script / style は置かない');
    const panel = read('plugins/comment-send/ui/panel.html');
    (panel.match(/https?:\/\/[^\s"'<>)]+/g) || []).forEach((u) => assert.ok(/^https:\/\/onecomme\.com(\/|$)/.test(u), 'パネルに onecomme.com 以外の URL: ' + u));
  });

  await test('uplink-estimate の画面: 結果を文字で出し、保存は窓の中継（uplink.setSettings）だけ', async () => {
    const calls = [];
    const marust = {
      can: () => ({ read: true, write: true }),
      onPerm() {},
      onEvent() {},
      toast() {},
      call(method) {
        calls.push(['call', method]);
        return Promise.resolve({
          ok: true, verdict: 'ok', uplinkMbps: 10, plannedKbps: 4000, ratioPercent: 40, knownCount: 1, unknownCount: 0,
          thresholds: { tightPercent: 80, shortPercent: 100 },
          targets: [{ name: '<b>Twitch</b>', enabled: true, kbps: 4000, source: 'live' }, { name: '切', enabled: false, kbps: 1 }]
        });
      },
      relay(method, params) {
        calls.push(['relay', method, params]);
        return Promise.resolve({ ok: true });
      }
    };
    const run = runPanel('plugins/uplink-estimate/ui/panel.js', (dom) => {
      ['uplink-mbps', 'uplink-tight', 'uplink-short'].forEach((id) => dom.add(id, 'input'));
      dom.add('uplink-status', 'p');
      dom.add('uplink-result', 'div');
      dom.add('uplink-save', 'button');
      dom.add('uplink-run', 'button');
    }, marust);
    await flush();
    const text = run.dom.byId['uplink-result'].text();
    assert.ok(text.indexOf('余裕あり') !== -1 && text.indexOf('<b>Twitch</b>') !== -1 && text.indexOf('4.0 Mbps（配信中の実測）') !== -1, text);
    assert.ok(text.indexOf('切') === -1, '使わない配信先は出さない');
    assert.strictEqual(run.dom.byId['uplink-tight'].value, '80');
    run.dom.byId['uplink-mbps'].value = '20';
    run.dom.byId['uplink-save'].fire('click');
    await flush();
    const relays = calls.filter((c) => c[0] === 'relay');
    assert.strictEqual(relays.length, 1);
    assert.strictEqual(relays[0][1], 'uplink.setSettings');
    assert.deepStrictEqual(plain(relays[0][2]), { uplinkMbps: 20, tightPercent: 80, shortPercent: 100 });
    assert.ok(!calls.some((c) => c[0] === 'call' && c[1] === 'uplink.setSettings'), '書き込みは call で直接呼ばない');
    run.dom.byId['uplink-mbps'].value = '';
    run.dom.byId['uplink-save'].fire('click');
    await flush();
    assert.strictEqual(calls.filter((c) => c[0] === 'relay').length, 1, '空の速さは送らない');
    assert.ok(run.dom.byId['uplink-status'].textContent.indexOf('0 以上の数字') !== -1);
  });

  await test('hotkeys の画面: 一覧を読み、保存には off・registered を送らず、窓の中継（hotkeys.save）だけ', async () => {
    const calls = [];
    const marust = {
      can: () => ({ read: true, write: true }),
      onPerm() {},
      onEvent() {},
      toast() {},
      call(method) {
        calls.push(['call', method]);
        if (method === 'hub.getState') return Promise.resolve({ ok: true, clientId: 'local-window' });
        if (method === 'hotkeys.list') {
          return Promise.resolve({ ok: true, bindings: [{ accelerator: 'Ctrl+1', method: 'engine.start', label: '開始', params: { id: 'a' }, registered: true, off: true }] });
        }
        return Promise.resolve({ ok: false });
      },
      relay(method, params) {
        calls.push(['relay', method, params]);
        return Promise.resolve({ ok: true });
      }
    };
    const run = runPanel('plugins/hotkeys/ui/panel.js', (dom) => {
      dom.add('hotkey-list', 'div');
      dom.add('hotkey-editor', 'div');
      dom.add('hotkey-rows', 'div');
      dom.add('hotkey-status', 'p');
      dom.add('hotkey-add', 'button');
      dom.add('hotkey-save', 'button');
    }, marust);
    await flush();
    await flush();
    assert.strictEqual(run.dom.byId['hotkey-editor'].hidden, false);
    assert.strictEqual(run.dom.byId['hotkey-rows'].children.length, 1);
    assert.ok(run.dom.byId['hotkey-rows'].text().indexOf('このキーの機能は切ってあります') !== -1);
    run.dom.byId['hotkey-save'].fire('click');
    await flush();
    const relays = calls.filter((c) => c[0] === 'relay');
    assert.strictEqual(relays.length, 1);
    assert.strictEqual(relays[0][1], 'hotkeys.save');
    assert.deepStrictEqual(plain(relays[0][2]), { bindings: [{ accelerator: 'Ctrl+1', method: 'engine.start', label: '開始', params: { id: 'a' } }] });
    // 行を足す → 2 行
    run.dom.byId['hotkey-add'].fire('click');
    assert.strictEqual(run.dom.byId['hotkey-rows'].children.length, 2);
    assert.ok(!calls.some((c) => c[0] === 'call' && c[1] === 'hotkeys.save'), '書き込みは call で直接呼ばない');
  });

  await test('overlay-basic の画面: 読み込まれたプラグインの overlays を一覧にし、プレビューは sandbox allow-scripts だけ', async () => {
    const marust = {
      can: () => ({ read: true, write: false }),
      onPerm() {},
      onEvent() {},
      toast() {},
      call(method) {
        if (method !== 'hub.getState') return Promise.resolve({ ok: false });
        return Promise.resolve({
          ok: true,
          plugins: [
            { id: 'timer', name: 'タイマー', status: 'running', overlays: [{ name: 'clock' }] },
            { id: 'hidden', status: 'skip', overlays: [{ name: 'nope' }] },
            { id: '../x', overlays: [{ name: 'bad' }] },
            { id: 'overlay-basic', name: '基本オーバーレイ', overlays: [{ name: 'title' }, { name: 'Bad Name' }] }
          ]
        });
      }
    };
    const run = runPanel('plugins/overlay-basic/ui/panel.js', (dom) => {
      dom.add('overlay-list', 'ul');
      dom.add('overlay-empty', 'p');
    }, marust);
    await flush();
    const list = run.dom.byId['overlay-list'];
    assert.strictEqual(list.children.length, 2);
    const inputs = list.all('input');
    assert.deepStrictEqual(inputs.map((e) => e.value), ['http://127.0.0.1:18770/overlay/timer/clock', 'http://127.0.0.1:18770/overlay/overlay-basic/title']);
    const frames = list.all('iframe');
    assert.strictEqual(frames.length, 2);
    frames.forEach((f) => {
      assert.strictEqual(f.getAttribute('sandbox'), 'allow-scripts');
      assert.ok(f.getAttribute('src').indexOf('http://127.0.0.1:18770/overlay/') === 0);
    });
    assert.strictEqual(run.dom.byId['overlay-empty'].hidden, true);
    assert.ok(list.text().indexOf('hidden') === -1 && list.text().indexOf('nope') === -1);
  });

  await test('backup の画面: 書き出し・反映は窓の中継だけ。反映の前に親の確認の窓。切ってあるときは 1 行', async () => {
    const calls = [];
    let exportAnswer = { ok: true, dir: 'exports', filename: 'a.json' };
    let confirmAnswer = true;
    const marust = {
      can: () => ({ read: true, write: true }),
      onPerm() {},
      onEvent() {},
      toast() {},
      confirm(text) { calls.push(['confirm', text]); return Promise.resolve(confirmAnswer); },
      call(method, params) {
        calls.push(['call', method, params]);
        if (method === 'hub.getState') return Promise.resolve({ ok: true, clientId: 'local-window' });
        if (method === 'settings.preview') return Promise.resolve({ ok: true, items: [{ section: 'layout', name: '配置', count: 2, names: ['a', 'b'] }] });
        return Promise.resolve({ ok: false });
      },
      relay(method, params) {
        calls.push(['relay', method, params]);
        return Promise.resolve(method === 'settings.exportToFile' ? exportAnswer : { ok: true });
      }
    };
    let fileEl = null;
    const run = runPanel('plugins/backup/ui/panel.js', (dom) => {
      ['settings-export-status', 'settings-export-list'].forEach((id) => dom.add(id, 'div'));
      fileEl = dom.add('settings-export-file', 'input');
      dom.add('settings-export-save', 'button');
      dom.add('settings-export-open', 'button');
      dom.add('settings-export-apply', 'button');
      const realCreate = dom.document.createElement;
      dom.document.createElement = function (tag) {
        const e = realCreate.call(dom.document, tag);
        return e;
      };
      dom.byId['settings-export-list'].querySelectorAll = function () { return this.all('input'); };
    }, marust);
    await flush();
    run.dom.byId['settings-export-save'].fire('click');
    await flush();
    assert.deepStrictEqual(plain(calls.filter((c) => c[0] === 'relay')[0]), ['relay', 'settings.exportToFile', {}]);
    assert.ok(run.dom.byId['settings-export-status'].textContent.indexOf('書き出しました: exports/a.json') !== -1);
    exportAnswer = { ok: false, error: 'unknown-method' };
    run.dom.byId['settings-export-save'].fire('click');
    await flush();
    assert.ok(run.dom.byId['settings-export-status'].textContent.indexOf('切ってあります') !== -1);
    // 読み込み → 項目を選ぶ → 反映（確認の窓で「やめる」なら送らない）
    fileEl.files = [{}];
    const OriginalReader = run.sandbox.FileReader;
    run.sandbox.FileReader = function () { this.readAsText = () => { this.result = '{"version":1}'; this.onload(); }; };
    fileEl.fire('change');
    await flush();
    assert.ok(calls.some((c) => c[0] === 'call' && c[1] === 'settings.preview'));
    const box = run.dom.byId['settings-export-list'].all('input')[0];
    box.checked = true;
    box.fire('change');
    confirmAnswer = false;
    run.dom.byId['settings-export-apply'].fire('click');
    await flush();
    assert.ok(!calls.some((c) => c[0] === 'relay' && c[1] === 'settings.import'), 'やめたら反映しない');
    confirmAnswer = true;
    run.dom.byId['settings-export-apply'].fire('click');
    await flush();
    const imp = calls.filter((c) => c[0] === 'relay' && c[1] === 'settings.import');
    assert.strictEqual(imp.length, 1);
    assert.deepStrictEqual(plain(imp[0][2]), { document: { version: 1 }, sections: ['layout'] });
    assert.ok(!calls.some((c) => c[0] === 'call' && (c[1] === 'settings.import' || c[1] === 'settings.exportToFile')), '書き込みは call で直接呼ばない');
    void OriginalReader;
  });

  await test('ui.relay の上限: 内蔵の中継は windowOnly の書き込みと hub.fanout だけ。金庫・モード・配信キー・再起動は入れない', () => {
    const denied = /^(secrets|vault|modes|clients|approval|devmode|plugins?)\./;
    const forbidden = ['hub.forceLegacy', 'engine.setKey', 'app.restart'];
    ['plugins', 'plugins-author'].forEach((root) => {
      const base = path.join(ROOT, root);
      if (!fs.existsSync(base)) return;
      fs.readdirSync(base).forEach((dir) => {
        const file = path.join(base, dir, 'manifest.json');
        if (!fs.existsSync(file)) return;
        const relay = (JSON.parse(fs.readFileSync(file, 'utf8')).ui || {}).relay || [];
        relay.forEach((method) => {
          assert.ok(!denied.test(method) && forbidden.indexOf(method) === -1, dir + ': ' + method);
        });
      });
    });
  });

  await test('6 つの ui/bridge.js は同じ中身（コピーのずれを防ぐ。コメントの plugin id だけ違ってよい）', () => {
    const ids = ['bulk-title', 'comment-send', 'uplink-estimate', 'hotkeys', 'overlay-basic', 'backup'];
    const norm = (id) => read('plugins/' + id + '/ui/bridge.js').replace(/plugin\.[a-z-]+\.\*/g, 'plugin.<id>.*');
    const first = norm(ids[0]);
    ids.forEach((id) => assert.strictEqual(norm(id), first, id));
  });

  if (failed) {
    console.error('[marust] v7 panels tests failed ' + failed);
    process.exit(1);
  }
  console.log('[marust] v7 panels tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
