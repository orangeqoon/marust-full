'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createExecutor } = require('../lib/executor');

function createMockSpawn(handler) {
  const calls = [];
  function spawn(command, args, opts) {
    calls.push({ command, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    setImmediate(() => handler({ command, args, opts, child }));
    return child;
  }
  return { spawn, calls };
}

describe('voice-display-brightness executor', () => {
  it('invokes brightness.ps1 with shell: false and parses probe output', async () => {
    const { spawn, calls } = createMockSpawn(({ child }) => {
      child.stdout.emit(
        'data',
        JSON.stringify({
          ok: true,
          status: 'probed',
          monitors: [
            { id: '\\\\.\\DISPLAY1:0', primary: true, supported: true, currentPercent: 60 },
          ],
        }),
      );
      child.emit('close', 0);
    });

    const executor = createExecutor({ spawn, scriptPath: '/fake/brightness.ps1' });
    const res = await executor.probeMonitors();

    assert.equal(res.ok, true);
    assert.equal(res.monitors.length, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.ok(calls[0].args.includes('-Action'));
    assert.ok(calls[0].args.includes('probe'));
  });

  it('passes VDB_PERCENT and VDB_TARGET_SCOPE via env and handles partial skip cleanly', async () => {
    const { spawn, calls } = createMockSpawn(({ child }) => {
      child.stdout.emit(
        'data',
        JSON.stringify({
          ok: true,
          status: 'executed',
          percent: 90,
          updatedCount: 2,
          skippedCount: 1,
          monitors: [
            { id: 'DISPLAY1:0', updated: true, currentPercent: 90 },
            { id: 'DISPLAY2:0', updated: false, skippedReason: 'unsupported' },
            { id: 'DISPLAY3:0', updated: true, currentPercent: 90 },
          ],
        }),
      );
      child.emit('close', 0);
    });

    const executor = createExecutor({ spawn, scriptPath: '/fake/brightness.ps1' });
    const res = await executor.setBrightness(90, { targetScope: 'primary' });

    assert.equal(res.ok, true);
    assert.equal(res.updatedCount, 2);
    assert.equal(res.skippedCount, 1);
    assert.match(res.message, /90%/);
    assert.equal(calls[0].opts.env.VDB_PERCENT, '90');
    assert.equal(calls[0].opts.env.VDB_TARGET_SCOPE, 'primary');
  });

  it('rejects out-of-range or non-integer percent before spawning', async () => {
    const { spawn, calls } = createMockSpawn(() => {});
    const executor = createExecutor({ spawn, scriptPath: '/fake/brightness.ps1' });

    const r1 = await executor.setBrightness(101);
    const r2 = await executor.setBrightness(-1);
    const r3 = await executor.setBrightness(50.5);

    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    assert.equal(r3.ok, false);
    assert.equal(calls.length, 0);
  });

  it('rejects on helper timeout and kills child process', async () => {
    let capturedChild = null;
    const { spawn } = createMockSpawn(({ child }) => {
      capturedChild = child;
      // Intentionally never emit close
    });
    const executor = createExecutor({
      spawn,
      scriptPath: '/fake/brightness.ps1',
      timeoutMs: 30,
    });

    await assert.rejects(
      () => executor.probeMonitors(),
      /timed out after 30ms/,
    );
    assert.equal(capturedChild.killed, true);
  });
});
