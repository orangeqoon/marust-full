'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const home = require('../shell/panels/home');
const siteAdd = require('../shell/panels/site-add');
const destinations = require('../shell/panels/destinations');

test('homeRemoveTargetFlow: blocks main target from deletion', async () => {
  const res1 = await home.homeRemoveTargetFlow({ id: 'main', main: true, name: 'メイン出力' }, {});
  assert.equal(res1.ok, false);
  assert.equal(res1.error, 'main-protected');

  const res2 = await home.homeRemoveTargetFlow({ id: 'custom-main', main: true, name: 'メイン' }, {});
  assert.equal(res2.ok, false);
  assert.equal(res2.error, 'main-protected');
});

test('homeRemoveTargetFlow: confirm cancellation halts flow before call', async () => {
  let called = false;
  const res = await home.homeRemoveTargetFlow({ id: '42', name: 'Twitch', state: 'stopped' }, {
    call: async () => { called = true; return { ok: true }; },
    confirm: () => false
  });
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(called, false);
});

test('homeRemoveTargetFlow: stopped target calls remove then unlinks destinationId and refreshes', async () => {
  const calls = [];
  let refreshed = false;
  const res = await home.homeRemoveTargetFlow({ id: '42', name: 'Twitch', state: 'stopped', destinationId: 'twitch-42' }, {
    call: async (method, params) => {
      calls.push({ method, params });
      return { ok: true };
    },
    confirm: () => true,
    refresh: () => { refreshed = true; }
  });
  assert.equal(res.ok, true);
  assert.equal(refreshed, true);
  assert.deepEqual(calls, [
    { method: 'engine.remove', params: { id: '42' } },
    { method: 'engine.unlink', params: { destinationId: 'twitch-42' } }
  ]);
});

test('homeRemoveTargetFlow: active/reconnecting target stops, waits, removes and unlinks', async () => {
  for (const state of ['live', 'connecting', 'reconnecting', 'starting']) {
    const calls = [];
    const waitList = [];
    let refreshed = false;
    const res = await home.homeRemoveTargetFlow({ id: '42', name: 'Twitch', state, destinationId: 'twitch-42' }, {
      call: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
      wait: async (tid) => {
        waitList.push(tid);
        return true;
      },
      confirm: () => true,
      refresh: () => { refreshed = true; }
    });
    assert.equal(res.ok, true);
    assert.equal(refreshed, true);
    assert.deepEqual(waitList, ['42']);
    assert.deepEqual(calls, [
      { method: 'engine.stop', params: { id: '42' } },
      { method: 'engine.remove', params: { id: '42' } },
      { method: 'engine.unlink', params: { destinationId: 'twitch-42' } }
    ]);
  }
});

test('homeRemoveTargetFlow: stop failure halts flow and reports stop error without removing', async () => {
  const calls = [];
  const errors = [];
  const res = await home.homeRemoveTargetFlow({ id: '42', name: 'Twitch', state: 'live', destinationId: 'twitch-42' }, {
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === 'engine.stop') return { ok: false, error: 'obs-busy' };
      return { ok: true };
    },
    notifyError: (err) => { errors.push(err); }
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'stop');
  assert.equal(res.error, 'obs-busy');
  assert.deepEqual(errors, ['obs-busy']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'engine.stop');
});

test('homeRemoveTargetFlow: remove failure reports clear error without unlinking', async () => {
  const calls = [];
  const errors = [];
  const res = await home.homeRemoveTargetFlow({ id: '42', name: 'Twitch', state: 'stopped', destinationId: 'twitch-42' }, {
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === 'engine.remove') return { ok: false, error: 'target-not-found' };
      return { ok: true };
    },
    notifyError: (err) => { errors.push(err); }
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, 'remove');
  assert.equal(res.error, 'target-not-found');
  assert.deepEqual(errors, ['target-not-found']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'engine.remove');
});

test('siteAddHasPresetIngest: detects whether ingest URL is available', () => {
  assert.equal(siteAdd.siteAddHasPresetIngest({ ingest: [{ url: 'rtmp://live.picarto.tv/live' }] }), true);
  assert.equal(siteAdd.siteAddHasPresetIngest({ ingest: [{ url: null }, { label: '手動' }] }), false);
  assert.equal(siteAdd.siteAddHasPresetIngest({ ingest: [] }), false);
  assert.equal(siteAdd.siteAddHasPresetIngest(null), false);
  assert.equal(siteAdd.siteAddHasPresetIngest({}), false);
});

test('siteAddStreamParams: validates inputs and rejects wrong url schemes / missing fields', () => {
  // Valid RTMP / RTMPS
  const v1 = siteAdd.siteAddStreamParams(' rtmp://live.example.com/app ', ' fake-key ', '', false);
  assert.equal(v1.ok, true);
  assert.equal(v1.server, 'rtmp://live.example.com/app');
  assert.equal(v1.key, 'fake-key');

  const v2 = siteAdd.siteAddStreamParams('rtmps://live.example.com:443/app', 'key123', 'マイサイト', true);
  assert.equal(v2.ok, true);
  assert.equal(v2.server, 'rtmps://live.example.com:443/app');
  assert.equal(v2.name, 'マイサイト');

  // Wrong scheme: browser watch page mistakenly pasted
  const badScheme = siteAdd.siteAddStreamParams('https://twitcasting.tv/mychannel', 'key', '', false);
  assert.equal(badScheme.ok, false);
  assert.equal(badScheme.error, 'wrong-url-scheme');

  const badHttp = siteAdd.siteAddStreamParams('http://example.com/live', 'key', '', false);
  assert.equal(badHttp.ok, false);
  assert.equal(badHttp.error, 'wrong-url-scheme');

  // Missing fields
  assert.equal(siteAdd.siteAddStreamParams('', 'key', '', false).error, 'need-server');
  assert.equal(siteAdd.siteAddStreamParams('rtmp://example.com', '', '', false).error, 'need-key');
  assert.equal(siteAdd.siteAddStreamParams('rtmp://example.com', 'key', ' ', true).error, 'need-name');

  // Invalid servers
  assert.equal(siteAdd.siteAddStreamParams('rtmp://', 'key', '', false).ok, false);
  assert.equal(siteAdd.siteAddStreamParams('garbage', 'key', '', false).ok, false);
  assert.equal(siteAdd.siteAddStreamParams('rtmp://example.com/live#frag', 'key', '', false).ok, false);
});

test('siteAddMatchingTargets: finds existing targets by site or destinationId prefix, excluding main', () => {
  const targets = [
    { id: '1', site: 'twitcasting', destinationId: 'twitcasting-1', name: 'TC 1', main: false },
    { id: '2', site: 'youtube', destinationId: 'youtube-2', name: 'YT 1', main: false },
    { id: '3', site: '', destinationId: 'twitcasting-3', name: 'TC 2', main: false },
    { id: 'main', site: 'twitcasting', destinationId: 'obs-main', name: 'メイン出力', main: true }
  ];
  const tcHits = siteAdd.siteAddMatchingTargets('twitcasting', targets);
  assert.equal(tcHits.length, 2);
  assert.deepEqual(tcHits.map(t => t.id), ['1', '3']);

  const ytHits = siteAdd.siteAddMatchingTargets('youtube', targets);
  assert.equal(ytHits.length, 1);
  assert.equal(ytHits[0].id, '2');

  assert.deepEqual(siteAdd.siteAddMatchingTargets('twitch', targets), []);
  assert.deepEqual(siteAdd.siteAddMatchingTargets('', targets), []);
});

test('siteAddRemoveExistingFlow: sequentially stops active targets, waits, removes, unlinks, and halts on error', async () => {
  const calls = [];
  const waits = [];
  const resOk = await siteAdd.siteAddRemoveExistingFlow([
    { id: '10', state: 'reconnecting', destinationId: 'twitcasting-10' },
    { id: '11', state: 'stopped', destinationId: 'twitcasting-11' }
  ], {
    call: async (method, params) => {
      calls.push({ method, params });
      return { ok: true };
    },
    wait: async (tid) => { waits.push(tid); return true; }
  });
  assert.equal(resOk.ok, true);
  assert.equal(resOk.count, 2);
  assert.deepEqual(waits, ['10']);
  assert.deepEqual(calls, [
    { method: 'engine.stop', params: { id: '10' } },
    { method: 'engine.remove', params: { id: '10' } },
    { method: 'engine.unlink', params: { destinationId: 'twitcasting-10' } },
    { method: 'engine.remove', params: { id: '11' } },
    { method: 'engine.unlink', params: { destinationId: 'twitcasting-11' } }
  ]);

  const failCalls = [];
  const resFail = await siteAdd.siteAddRemoveExistingFlow([
    { id: '10', state: 'stopped', destinationId: 'twitcasting-10' },
    { id: '11', state: 'stopped', destinationId: 'twitcasting-11' }
  ], {
    call: async (method, params) => {
      failCalls.push({ method, params });
      if (method === 'engine.remove' && params.id === '10') return { ok: false, error: 'obs-busy' };
      return { ok: true };
    }
  });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.stage, 'remove');
  assert.equal(resFail.error, 'obs-busy');
  assert.equal(resFail.count, 0);
  assert.equal(failCalls.length, 1);
});

test('source contract: site-add calls engine.setEnabled true after link, and home wires refresh and jump', () => {
  const siteAddSrc = fs.readFileSync(path.join(__dirname, '../shell/panels/site-add.js'), 'utf8');
  assert.ok(siteAddSrc.includes("call('engine.setEnabled', { id: String(target.id), enabled: true })"), 'engine.setEnabled is called with true');
  assert.ok(siteAddSrc.includes("params.error === 'wrong-url-scheme' || params.error === 'server'"), 'server syntax errors show URL error instead of key error');

  const homeSrc = fs.readFileSync(path.join(__dirname, '../shell/panels/home.js'), 'utf8');
  assert.ok(homeSrc.includes("window.addEventListener('marust:home-refresh'"), 'home listens to marust:home-refresh');
  assert.ok(homeSrc.includes("homeOpenSiteAdd"), 'home has homeOpenSiteAdd helper');
});

function mockElement(tag, cls, text, attrs) {
  const children = [];
  const listeners = {};
  const attributes = Object.assign({}, attrs || {});
  const el = {
    tagName: tag.toUpperCase(),
    className: cls || '',
    textContent: text || '',
    children: children,
    attributes: attributes,
    listeners: listeners,
    disabled: false,
    title: '',
    appendChild(child) {
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx !== -1) children.splice(idx, 1);
      return child;
    },
    get firstChild() {
      return children[0] || null;
    },
    addEventListener(evt, fn) {
      listeners[evt] = listeners[evt] || [];
      listeners[evt].push(fn);
    },
    dispatchEvent(evt) {
      const fns = listeners[evt.type] || [];
      for (const fn of fns) fn(evt);
    },
    click() {
      const fns = listeners['click'] || [];
      for (const fn of fns) fn({ type: 'click', preventDefault() {} });
    },
    setAttribute(k, v) {
      attributes[k] = String(v);
    },
    getAttribute(k) {
      return attributes[k] || null;
    },
    querySelectorAll(sel) {
      const res = [];
      function walk(node) {
        for (const c of node.children) {
          if (sel === 'button' && c.tagName === 'BUTTON') res.push(c);
          else if (sel.startsWith('.') && c.className.split(' ').includes(sel.slice(1))) res.push(c);
          walk(c);
        }
      }
      walk(this);
      return res;
    }
  };
  return el;
}

test('homeSiteRows and homeOrphanTargets: matches unlinked targets by name and extracts orphans', () => {
  const modeRows = [
    { id: 'site-twitcasting', site: { id: 'twitcasting', name: 'ツイキャス', tier: 'extra' }, audience: 'public', visible: true, stability: 'stable' },
    { id: 'site-youtube', site: { id: 'youtube', name: 'YouTube', tier: 'core' }, audience: 'public', visible: true, stability: 'stable' }
  ];
  const targets = [
    { id: '1', site: '', destinationId: '', name: 'ツイキャス', state: 'stopped', enabled: true },
    { id: '2', site: 'twitcasting', destinationId: 'twitcasting-2', name: 'ツイキャス 2', state: 'live', enabled: true },
    { id: '3', site: '', destinationId: '', name: 'ツイキャス', state: 'stopped', enabled: false },
    { id: '4', site: '', destinationId: '', name: 'マイク独自出力', state: 'stopped', enabled: false },
    { id: 'main', site: '', destinationId: 'obs-main', name: 'メイン出力', main: true, state: 'stopped', enabled: true }
  ];

  const rows = home.homeSiteRows(modeRows, targets);
  const tcRow = rows.find(r => r.site === 'twitcasting');
  assert.ok(tcRow, 'twitcasting row found');
  assert.equal(tcRow.targets.length, 3, 'all 3 twitcasting targets matched (including unlinked by name)');
  assert.deepEqual(tcRow.targets.map(t => t.id), ['1', '2', '3']);

  const orphans = home.homeOrphanTargets(modeRows, targets);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].id, '4');
  assert.equal(orphans[0].name, 'マイク独自出力');
});

test('siteAddMatchingTargets: matches unlinked targets by siteName 3rd arg while preserving 2-arg behavior', () => {
  const targets = [
    { id: '1', site: 'twitcasting', destinationId: 'twitcasting-1', name: 'TC 1' },
    { id: '2', site: '', destinationId: '', name: 'ツイキャス' },
    { id: '3', site: '', destinationId: '', name: '別の配信先' },
    { id: 'main', site: '', destinationId: 'obs-main', name: 'メイン出力', main: true }
  ];

  // 2-arg call (backwards-compatible: only site or destinationId prefix)
  const hits2 = siteAdd.siteAddMatchingTargets('twitcasting', targets);
  assert.equal(hits2.length, 1);
  assert.equal(hits2[0].id, '1');

  // 3-arg call with siteName 'ツイキャス'
  const hits3 = siteAdd.siteAddMatchingTargets('twitcasting', targets, 'ツイキャス');
  assert.equal(hits3.length, 2);
  assert.deepEqual(hits3.map(t => t.id), ['1', '2']);
});

test('streamRenderButtons: renders clean C+A tiles (no .site-btn-edit clutter by default), distinguishes duplicate keyTails, handles toggle vs edit selection', () => {
  global.STR = require('../shell/strings');
  global.can = { write: true };
  global.mk = mockElement;

  const box = mockElement('div', 'site-buttons');
  const groups = [
    {
      key: 't:tc-1',
      site: '',
      label: 'ツイキャス',
      state: 'stopped',
      enabled: true,
      isMain: false,
      targets: [{ id: 'tc-1', keyTail: '••••3829' }]
    },
    {
      key: 't:tc-2',
      site: '',
      label: 'ツイキャス',
      state: 'stopped',
      enabled: false,
      isMain: false,
      targets: [{ id: 'tc-2', keyTail: null }]
    },
    { key: 'main', site: '', label: 'メイン出力', state: 'stopped', enabled: false, isMain: true, targets: [{ id: 'main', main: true }] }
  ];

  let edited = [];
  let toggled = [];
  const onEdit = (g) => { edited.push(g.key); };
  const onToggle = (g) => { toggled.push(g.key); };

  // A. Option A master-detail toggle mode: clean .site-btn inside .site-btn-card + subtle corner inspect button (never nested inside .site-btn)
  destinations.streamRenderButtons(box, groups, {
    clickMode: 'toggle',
    selectedKey: 't:tc-1',
    showCornerInspect: true,
    onEdit: onEdit,
    onToggle: onToggle
  });

  assert.equal(box.children.length, 3);
  const tc1Card = box.children[0];
  const tc2Card = box.children[1];
  const mainCard = box.children[2];
  const tc1Btn = tc1Card.children[0];
  const tc1Corner = tc1Card.children[1];
  const tc2Btn = tc2Card.children[0];
  const mainBtn = mainCard.children[0];
  const mainCorner = mainCard.children[1];

  assert.equal(tc1Card.className.includes('site-btn-card'), true);
  assert.equal(tc1Btn.tagName, 'BUTTON');
  assert.equal(tc1Btn.className.includes('site-btn'), true);
  assert.equal(tc1Btn.className.includes('is-selected'), true, 'active inspector selection ring shows in normal mode too');
  assert.equal(tc2Btn.className.includes('is-selected'), false);
  assert.equal(tc1Corner.className.includes('site-btn-corner'), true);
  assert.equal(box.querySelectorAll('.site-btn-edit').length, 0, 'no per-tile .site-btn-edit clutter');
  assert.equal(tc1Btn.querySelectorAll('button').length, 0, 'never nests buttons inside .site-btn');

  // Corner inspect button inspects any tile (even disabled main output) without toggling stream
  mainCorner.click();
  assert.deepEqual(edited, ['main']);
  assert.deepEqual(toggled, []);
  edited = [];

  // Duplicate label distinction via <small>
  assert.equal(tc1Btn.children[0].textContent.includes('••••3829'), true);
  assert.equal(tc2Btn.children[0].textContent.includes('未設定'), true);

  // Stopped disabled non-main tile clicks directly into editor
  assert.equal(tc2Btn.disabled, false);
  tc2Btn.click();
  assert.deepEqual(edited, ['t:tc-2']);
  assert.deepEqual(toggled, []);

  // Main output tile stays disabled in toggle mode
  assert.equal(mainBtn.disabled, true);

  // B. Edit mode with selectedKey adds is-editing + is-selected ring and edits without toggling
  edited = [];
  toggled = [];
  destinations.streamRenderButtons(box, groups, {
    clickMode: 'edit',
    selectedKey: 't:tc-1',
    showCornerInspect: true,
    onEdit: onEdit,
    onToggle: onToggle
  });
  const tc1Edit = box.children[0].children[0];
  const tc2Edit = box.children[1].children[0];
  assert.equal(tc1Edit.disabled, false);
  assert.equal(tc1Edit.className.includes('is-editing'), true);
  assert.equal(tc1Edit.className.includes('is-selected'), true);
  assert.equal(tc2Edit.className.includes('is-selected'), false);
  tc1Edit.click();
  assert.deepEqual(edited, ['t:tc-1']);
  assert.deepEqual(toggled, []);
});

test('homeRemoveTargetFlow: on unlinked stopped target (destinationId: empty) calls only engine.remove (no engine.unlink)', async () => {
  const calls = [];
  let refreshed = false;
  const res = await home.homeRemoveTargetFlow({ id: '99', name: 'ツイキャス', state: 'stopped', destinationId: '' }, {
    call: async (method, params) => {
      calls.push({ method, params });
      return { ok: true };
    },
    confirm: () => true,
    refresh: () => { refreshed = true; }
  });
  assert.equal(res.ok, true);
  assert.equal(refreshed, true);
  assert.deepEqual(calls, [
    { method: 'engine.remove', params: { id: '99' } }
  ]);
});

