'use strict';
const fs = require('fs');
const path = require('path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../dist/performance-20261027'));
function readLines(name) {
  return fs.readFileSync(path.join(root, name), 'utf8').split(/\r?\n/).filter(Boolean);
}
const mib = value => Math.round(value / 1048576 * 100) / 100;
function processSummary(rows) {
  const first = rows[0], last = rows[rows.length - 1];
  const durationMs = rows.reduce((n, x) => n + x.intervalMs, 0);
  return { samples: rows.length, durationSeconds: Math.round(durationMs / 1000),
    cpuPercentOneCore: Math.round(rows.reduce((n, x) => n + x.cpuPercentOneCore * x.intervalMs, 0) / durationMs * 1000) / 1000,
    rssMiB: { first: mib(first.rssBytes), last: mib(last.rssBytes), max: mib(Math.max(...rows.map(x => x.rssBytes))) },
    privateMiB: { first: mib(first.privateBytes), last: mib(last.privateBytes), delta: mib(last.privateBytes - first.privateBytes) } };
}
const after = readLines('after.jsonl').map(line => JSON.parse(line));
const windows = [];
for (let i = 0; i < after.length; i += 30) windows.push(processSummary(after.slice(i, i + 30)));
const metrics = readLines('runtime.log').filter(line => line.startsWith('[marust][perf] ')).map(line => JSON.parse(line.slice('[marust][perf] '.length)));
const api = {};
for (const sample of metrics) for (const [method, row] of Object.entries(sample.api)) {
  const out = api[method] || (api[method] = { count: 0, totalMs: 0, maxMs: 0 });
  out.count += row.count; out.totalMs += row.totalMs; out.maxMs = Math.max(out.maxMs, row.maxMs);
}
console.log(JSON.stringify({ before: processSummary(readLines('before.jsonl').map(line => JSON.parse(line))),
  after: processSummary(after), lastSixtySamples: processSummary(after.slice(-60)), fiveMinuteWindows: windows, api,
  heapMiB: metrics.length ? { first: mib(metrics[0].memory.heapUsed), last: mib(metrics[metrics.length - 1].memory.heapUsed),
    max: mib(Math.max(...metrics.map(x => x.memory.heapUsed))) } : null }, null, 2));
