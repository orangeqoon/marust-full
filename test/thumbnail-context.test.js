'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const context = require('../cli/thumbnail-context');

const ROOT = path.join(__dirname, '..');
const MANAGER = path.join(ROOT, 'plugins', 'thumbnail', 'windows', 'context-menu.ps1');
const INSTALLER = path.join(ROOT, 'cli', 'install-thumbnail-context-menu.ps1');

function runPowerShell(script, args) {
  return spawnSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    ...args
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true });
}

function readPlan(result) {
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.trim(), 'dry-run must return a JSON plan');
  return JSON.parse(result.stdout.trim());
}

function makeFakeInstallRoot() {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'marust-thumbnail-context-'));
  const appRoot = path.join(temp, 'Marust 日本語 & build');
  const cliRoot = path.join(appRoot, 'cli');
  const nodeRoot = path.join(appRoot, 'Node 日本語 & runtime');
  fs.mkdirSync(cliRoot, { recursive: true });
  fs.mkdirSync(nodeRoot, { recursive: true });
  const entry = path.join(cliRoot, 'thumbnail-context.js');
  const node = path.join(nodeRoot, 'node.exe');
  fs.writeFileSync(entry, '// dry-run fixture\n', 'utf8');
  fs.writeFileSync(node, 'dry-run fixture\n', 'utf8');
  return { temp, appRoot, entry, node };
}

function testDryRunPlan(script) {
  const fixture = makeFakeInstallRoot();
  try {
    const result = runPowerShell(script, [
      '-Action', 'install',
      '-DryRun',
      '-Json',
      '-RootOverride', fixture.appRoot,
      '-NodePathOverride', fixture.node,
      '-ProgIdOverride', '.png=Mock.Image,.jpg=Mock.Image,.jpeg=Mock.Image'
    ]);
    const plan = readPlan(result);
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.dryRun, true);
    assert.strictEqual(plan.changed, false, 'dry-run must not report a registry mutation');
    assert.strictEqual(plan.command, '"' + fixture.node + '" "' + fixture.entry + '" "%1"');
    assert.ok(plan.icon.endsWith(path.join('plugins', 'thumbnail', 'windows', 'assets', 'thumbnail.ico')));
    assert.strictEqual(plan.targets.filter((row) => row.kind === 'progId' && row.progId === 'Mock.Image').length, 1);
    assert.strictEqual(plan.targets.filter((row) => row.kind === 'extension').length, 3);
    assert.ok(plan.operations.length >= plan.targets.length * 6);
    assert.ok(plan.operations.every((row) => row.operation === 'set'), 'install dry-run only plans writes');
    assert.ok(!result.stdout.includes('token') && !result.stderr.includes('token'), 'dry-run must not expose secrets');
  } finally {
    fs.rmSync(fixture.temp, { recursive: true, force: true });
  }
}

function testCliWrapperBehavior() {
  const shown = [];
  const calls = [];
  const status = context.main(['C:\\画像 日本語 & sample.png'], {
    cliPath: 'C:\\Marust\u0020build\\cli\\marust.js',
    nodePath: 'C:\\Node\\node.exe',
    spawnSync(node, args, options) {
      calls.push({ node, args, options });
      return { status: 0, stdout: JSON.stringify({ ok: true, jobId: 'job-test', state: 'pending' }), stderr: '' };
    },
    showMessage(message) { shown.push(message); }
  });
  assert.strictEqual(status, 0);
  assert.deepStrictEqual(shown, []);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].args[2], 'file');
  assert.strictEqual(calls[0].args[3], path.resolve('C:\\画像 日本語 & sample.png'));
  assert.ok(calls[0].args.includes('--yes'));
  assert.ok(calls[0].args.includes('--json'));

  const errors = [];
  const down = context.main(['C:\\画像 日本語 & sample.png'], {
    spawnSync() { return { status: 1, stdout: '', stderr: 'Agent が動いていません\n' }; },
    showMessage(message) { errors.push(message); }
  });
  assert.strictEqual(down, 3);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /起動していない/);
  assert.match(errors[0], /変更・削除していません/);

  const unpaired = context.main(['C:\\画像 日本語 & sample.png'], {
    spawnSync() { return { status: 2, stdout: '', stderr: 'ペアリングされていません。' }; },
    showMessage(message) { errors.push(message); }
  });
  assert.strictEqual(unpaired, 3);
  assert.match(errors[1], /CLIがまだ接続されていません/);

  const invalid = context.main(['C:\\画像 日本語 & sample.txt'], { showMessage(message) { errors.push(message); } });
  assert.strictEqual(invalid, 2);
  assert.match(errors[2], /PNG\/JPG\/JPEG/);

  const timedOut = context.main(['C:\\画像 日本語 & sample.png'], {
    spawnSync() { return { status: 1, stdout: '', stderr: '時間切れです\n' }; },
    showMessage(message) { errors.push(message); }
  });
  assert.strictEqual(timedOut, 1);
  assert.match(errors[3], /時間内に応答がありませんでした/);

  const spawnTimedOut = context.main(['C:\\画像 日本語 & sample.png'], {
    spawnSync() { return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }; },
    showMessage(message) { errors.push(message); }
  });
  assert.strictEqual(spawnTimedOut, 1);
  assert.match(errors[4], /時間内に応答がありませんでした/);
}

function main() {
  assert.strictEqual(context.isSupportedImage('C:\\画像 日本語 & sample.PNG'), true);
  assert.strictEqual(context.isSupportedImage('C:\\画像 日本語 & sample.txt'), false);
  assert.strictEqual(context.parseReply('diagnostic\n{"ok":true,"jobId":"j"}\n').jobId, 'j');
  testDryRunPlan(MANAGER);
  testDryRunPlan(INSTALLER);
  testCliWrapperBehavior();
  console.log('[marust] thumbnail context-menu dry-run and CLI tests passed');
}

main();
