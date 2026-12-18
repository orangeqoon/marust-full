'use strict';

/**
 * V3 評価の Should 1: タイマーの確認の門が使う要約は、題名の送り先（サイト）だけを数える。
 * timer-link・bulk-title・timer などの印・機能のプラグインが live でも、サイトが全部 legacy なら「legacy」。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOrchestrator } = require('../host/layer1/orchestrator');
const { createFanoutReserved } = require('../host/layer1/fanout-gate');
const { createEventBus } = require('../host/core/event-bus');
const { authorModeSource } = require('./helpers/author-modes');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-summary-'));
fs.mkdirSync(path.join(dir, 'services'), { recursive: true });
const core = { STATE_DIR: dir, SERVICES_DIR: path.join(dir, 'services'), atomicWriteJsonSync: (f, d) => fs.writeFileSync(f, JSON.stringify(d)) };
const setModes = (plugins) => fs.writeFileSync(path.join(dir, 'services', 'marust-modes.json'), JSON.stringify({ plugins }));
const rec = (id, manifest) => ({ id, manifest: Object.assign({ id, manifestVersion: 2 }, manifest) });
const running = [
  rec('timer', { provides: ['session.controller@1'] }),
  rec('bulk-title', { provides: ['title.fanout@1'] }),
  rec('timer-link', { requires: ['session.controller@1'] }),
  rec('hotkeys', {}),
  rec('site-twitch', { provides: ['stream.site@1'] }),
  rec('kick', { manifestVersion: 1, fanout: { requires: 'title', method: 'updateTitle' } })
];
const orch = createOrchestrator({ registry: { getRunning: () => running, isLoaded: () => true }, core, modeSource: authorModeSource(core) });

(async () => {
  try {
    setModes({ timer: 'live', 'bulk-title': 'live', 'timer-link': 'live', hotkeys: 'live', 'site-twitch': 'legacy', kick: 'legacy' });
    let s = orch.summarizeModes({ titleTargets: true });
    assert.deepStrictEqual([s.live, s.shadow, s.legacy, s.liveIds], [0, 0, 2, []], '送り先だけ数える');
    s = orch.summarizeModes();
    assert.strictEqual(s.live, 4, '引数なしは今までどおり全部数える');

    const sent = [];
    let ack = false;
    // K3: 送る係は核の予約（host/core/fanout-gate.js）。予約の送り先は確認したときの live
    const tf = createFanoutReserved({ summarize: () => orch.summarizeModes({ titleTargets: true }), getReservation: () => ({ ack: ack, liveIds: ['site-twitch'] }), setReservation() {}, fanout: async (p) => { sent.push(p); } });
    let r = await tf.send({ title: 't', category: '' });
    assert.strictEqual(r.error, 'legacy', 'サイトが全部 legacy なら、未確認でも needs-ack にならない');
    assert.strictEqual(sent.length, 0);

    setModes({ timer: 'live', 'bulk-title': 'live', 'timer-link': 'live', 'site-twitch': 'live', kick: 'legacy' });
    r = await tf.send({ title: 't', category: '' });
    assert.strictEqual(r.error, 'needs-ack', 'サイトが 1 つ live・未確認なら確認が要る');
    ack = true;
    r = await tf.send({ title: 't', category: '' });
    assert.deepStrictEqual([r.ok, sent[0].allowedLiveIds], [true, ['site-twitch']], 'allowedLiveIds も送り先だけ');

    setModes({ 'timer-link': 'live', 'site-twitch': 'shadow' });
    ack = false;
    r = await tf.send({ title: 't', category: '' });
    assert.strictEqual(r.ok, true, 'shadow だけなら確認なしで送る（今までどおり）');

    const src = fs.readFileSync(path.join(__dirname, '..', 'electron-main.js'), 'utf8');
    assert.ok(/summarize: \(\) => orchestrator\.summarizeModes\(\{ titleTargets: true \}\)/.test(src));
    console.log('[marust] v3 summary tests passed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exit(1); });
