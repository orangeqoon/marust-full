'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const STR = require('../shell/strings');
const source = fs.readFileSync(path.join(__dirname, '../shell/panels/destinations.js'), 'utf8');
function setup(overrides = {}) {
  const writes = [];
  const targets = [{id: '42', destinationId: 'tc', linked: true, enabled: true, state: 'stopped'}];
  const values = {
    'engine.listTargets': targets,
    'broadcast.status': {ok: true, mode: 'live'},
    'broadcast.preflight': {globalOk: true, items: [{level: 'error', code: 'destination-disabled', destinationId: 'tc'}]},
    'engine.start': {ok: true}, ...overrides
  };
  const api = async (method, params) => {
    if (method === 'engine.start') writes.push(params);
    assert.ok(Object.hasOwn(values, method), method);
    return values[method];
  };
  const context = vm.createContext({STR, call: api, module: {exports: {}}});
  vm.runInContext(source, context);
  return {context, writes, values, targets, api};
}
test('explicit recovery starts only freshly resolved dedicated target as a string', async () => {
  const s = setup();
  assert.equal((await s.context.streamResumeDisabledOutput('tc', s.api)).ok, true);
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].id, '42');
});
for (const [name, mutate] of [
  ['main', s => {s.targets[0].main = true;}],
  ['reserved main id', s => {s.targets[0].id = 'main';}],
  ['unlinked', s => {s.targets[0].linked = false;}],
  ['disabled OBS target', s => {s.targets[0].enabled = false;}],
  ['duplicate destination', s => {s.targets.push({...s.targets[0], id: '43'});}],
  ['shared target id', s => {s.targets.push({...s.targets[0], destinationId: 'other'});}],
  ['missing target', s => {s.targets.length = 0;}],
  ['unknown state', s => {s.targets[0].state = 'unknown';}],
  ['shadow', s => {s.values['broadcast.status'].mode = 'shadow';}],
  ['legacy', s => {s.values['broadcast.status'].mode = 'legacy';}],
  ['global preflight failure', s => {s.values['broadcast.preflight'].globalOk = false;}],
  ['other error', s => {s.values['broadcast.preflight'].items.push({level: 'error', code: 'missing-key', destinationId: 'tc'});}],
  ['different destination error', s => {s.values['broadcast.preflight'].items[0].destinationId = 'other';}],
  ['not disabled anymore', s => {s.values['broadcast.preflight'].items = [];}]
]) test('no start for ' + name, async () => {
  const s = setup(); mutate(s);
  assert.equal((await s.context.streamResumeDisabledOutput('tc', s.api)).ok, false);
  assert.equal(s.writes.length, 0);
});
for (const state of ['live', 'reconnecting', 'connecting', 'starting']) test('never toggles active target: ' + state, async () => {
  const s = setup(); s.targets[0].state = state;
  assert.equal((await s.context.streamResumeDisabledOutput('tc', s.api)).alreadyActive, true);
  assert.equal(s.writes.length, 0);
});
test('dry run and start rejection are not reported as accepted', async () => {
  for (const result of [{ok: true, dryRun: true}, {ok: false}, null]) {
    const s = setup({'engine.start': result});
    assert.equal((await s.context.streamResumeDisabledOutput('tc', s.api)).ok, false);
  }
});
class Element {
  constructor(tag, text, attrs = {}) {this.tag = tag; this.textContent = text || ''; this.attrs = attrs; this.children = []; this.events = {};}
  appendChild(child) {this.children.push(child); return child;}
  get firstChild() {return this.children[0];}
  removeChild(child) {this.children.splice(this.children.indexOf(child), 1);}
  addEventListener(event, callback) {this.events[event] = callback;}
  get innerHTML() {throw Error('unsafe DOM');}
  set innerHTML(_) {throw Error('unsafe DOM');}
}
test('shared Home/popout failure UI replaces futile retry; click deduplicates and reports acceptance only', async () => {
  const s = setup(); const messages = []; const box = new Element('div');
  s.context.mk = (tag, cls, text, attrs) => new Element(tag, text, attrs);
  s.context.document = {createTextNode: text => new Element('#text', text)};
  const ctl = s.context.streamBindFailed({box, say: text => messages.push(text), canWrite: () => true});
  ctl.show([{items: [{ok: false, destinationId: 'tc', error: 'destination-disabled'}]}]);
  const buttons = box.children[0].children.flatMap(el => el.children).filter(el => el.tag === 'button');
  assert.equal(buttons.some(b => b.attrs['data-failed-act'] === 'retry'), false);
  const button = buttons.find(b => b.attrs['data-failed-act'] === 'resume-output');
  assert.ok(button);
  await Promise.all([button.events.click(), button.events.click()]);
  // DOM event callback intentionally doesn't return the async operation.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.writes.length, 1);
  assert.ok(messages.at(-1).includes('開始を依頼'));
  assert.ok(messages.at(-1).includes('無効設定は残'));
  assert.equal(messages.at(-1).includes('全部出しました'), false);
});
