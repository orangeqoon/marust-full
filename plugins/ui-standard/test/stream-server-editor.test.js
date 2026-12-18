'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const STR = require('../shell/strings');
const source = fs.readFileSync(path.join(__dirname, '../shell/panels/home.js'), 'utf8');
function setup() {
  const context = vm.createContext({STR, URL, module: {exports: {}}});
  vm.runInContext(source, context);
  return context;
}
test('URL blank keeps existing server; URL+key preserves trimmed RTMP/RTMPS value', () => {
  const c = setup();
  const keyOnly = c.homeStreamKeyParams('42', ' fake-key ', ' ');
  assert.equal(keyOnly.ok, true);
  assert.equal(Object.hasOwn(keyOnly.params, 'server'), false);
  assert.equal(keyOnly.params.key, 'fake-key');
  for (const url of ['rtmp://example.test/live', 'rtmps://example.test:443/app?auth=fake']) {
    const result = c.homeStreamKeyParams('42', 'fake-key', ' ' + url + ' ');
    assert.equal(result.ok, true);
    assert.equal(result.params.server, url);
  }
});
test('view-page URLs, malformed URLs, multiline inputs and missing keys never produce write params', () => {
  const c = setup();
  for (const url of ['https://example.test/watch', 'file:///test', 'rtmp://', 'garbage', 'rtmp://example.test/a\nb', 'rtmp://example.test/live#fragment', 'rtmp://example.test/' + 'a'.repeat(300)]) {
    const result = c.homeStreamKeyParams('42', 'fake-key', url);
    assert.equal(result.ok, false);
    assert.equal(Object.hasOwn(result, 'params'), false);
  }
  for (const key of ['', ' ', 'a\nb', 'a'.repeat(301)]) assert.equal(c.homeStreamKeyParams('42', key, '').ok, false);
});
test('older Chromium URL parser compatibility: validate authority with HTTPS, preserve original RTMPS', () => {
  const c = setup();
  c.URL = class extends URL {constructor(value) {assert.ok(value.startsWith('https://')); super(value);}};
  const result = c.homeStreamKeyParams('42', 'fake-key', 'rtmps://example.test/live');
  assert.equal(result.ok, true);
  assert.equal(result.params.server, 'rtmps://example.test/live');
});
test('URL field has persistent label, no stored value, masking and disabled state', () => {
  const c = setup();
  c.mk = (tag, cls, text, attrs = {}) => ({tag, text, attrs, children: [], appendChild(el) {this.children.push(el);}});
  for (const disabled of [false, true]) {
    const label = c.homeStreamUrlField({id: '42', name: 'Example'}, disabled);
    const input = label.children[1];
    assert.ok(label.children[0].text.includes('配信先URL'));
    assert.equal(input.attrs.type, 'password');
    assert.equal(input.attrs.autocomplete, 'off');
    assert.equal(input.disabled, disabled);
    assert.equal(input.value, undefined);
  }
});
function saveFlow({state = 'stopped', main = false, url = 'rtmps://example.test/live', key = 'fake-key', confirmed = true, result = {ok: true}} = {}) {
  const c = setup(); const writes = []; const messages = [];
  const keyInput = {value: key}; const urlInput = {value: url};
  c.act = 'key-save'; c.tid = '42'; c.target = {id: '42', state, main}; c.tname = 'Example';
  c.root = {};
  c.sitesBox = {querySelector: selector => selector.includes('data-key-input') ? keyInput : urlInput};
  c.say = (id, text) => messages.push(text);
  c.panelWindow = () => ({confirm: () => confirmed});
  c.window = c.panelWindow();
  c.call = async (method, params) => {writes.push({method, params}); return result;};
  c.refreshFast = () => {}; c.lastSig = '';
  const start = source.indexOf("    if (act === 'key-save')");
  const end = source.indexOf("    if (act === 'remove')", start);
  const run = vm.runInContext('(function(){' + source.slice(start, end) + '})', c);
  run();
  return {writes, messages, keyInput, urlInput};
}
test('actual save branch sends URL and key only to engine.setKey, clears both, never restarts', async () => {
  const s = saveFlow();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].method, 'engine.setKey');
  assert.equal(s.writes[0].params.server, 'rtmps://example.test/live');
  assert.equal(s.keyInput.value, ''); assert.equal(s.urlInput.value, '');
  assert.ok(s.messages.at(-1).includes('自動再開はしません'));
  assert.ok(s.messages.every(t => !t.includes('fake-key') && !t.includes('example.test')));
});
test('active/reconnecting/main/invalid/cancelled writes blocked, blank URL still supports key-only', () => {
  for (const config of [{state: 'live'}, {state: 'connecting'}, {state: 'reconnecting'}, {main: true}, {url: 'https://example.test'}, {confirmed: false}, {key: ''}]) assert.equal(saveFlow(config).writes.length, 0);
  assert.equal(Object.hasOwn(saveFlow({url: ''}).writes[0].params, 'server'), false);
});
test('rejected/dry-run/unknown result never claims saved', async () => {
  for (const result of [{ok: false}, {ok: true, dryRun: true}, null]) {
    const s = saveFlow({result});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(s.messages.at(-1), STR.homeBroadcastFailed);
  }
});
