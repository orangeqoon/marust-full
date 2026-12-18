'use strict';

const assert = require('assert');
const { createPerformanceMetrics } = require('../lib/performance-metrics');

let t = 0;
let cpu = { user: 1000, system: 500 };
const logs = [];
const metrics = createPerformanceMetrics({
  enabled: true,
  now: () => t,
  cpuUsage: () => ({ user: cpu.user, system: cpu.system }),
  memoryUsage: () => ({ rss: 10, heapUsed: 4, heapTotal: 8, external: 1, arrayBuffers: 0 }),
  log: (line) => logs.push(line)
});

assert.strictEqual(metrics.snapshot().intervalMs, null);
const token = metrics.begin('hub.getState');
t = 25;
metrics.end(token);
cpu = { user: 21000, system: 6500 };
t = 1025;
const snap = metrics.snapshot();
assert.strictEqual(snap.intervalMs, 1025);
assert.strictEqual(snap.cpuMs, 26);
assert.strictEqual(snap.cpuPercent, 2.5);
assert.deepStrictEqual(snap.memory, { rss: 10, heapUsed: 4, heapTotal: 8, external: 1, arrayBuffers: 0 });
assert.deepStrictEqual(snap.api['hub.getState'], { count: 1, totalMs: 25, maxMs: 25 });
const disabled = createPerformanceMetrics({ enabled: false, log: () => { throw new Error('disabled must not log'); } });
assert.strictEqual(disabled.begin('x'), null);
assert.strictEqual(disabled.snapshot(), null);
assert.strictEqual(disabled.start(), false);
assert.strictEqual(logs.length, 0);
console.log('performance-metrics ok');
