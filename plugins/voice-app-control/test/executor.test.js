'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const { createPsHelperRunner, createExecutor } = require('../lib/executor');
const { createMediaControl } = require('../lib/media-control');

const WIN_HELPER_PATH = path.resolve(__dirname, '..', 'scripts', 'win-helper.ps1');

function makeCommand(overrides) {
  return {
    id: 'cmd-test',
    name: 'Test Command',
    enabled: true,
    phrases: ['テスト実行'],
    actionType: 'app_start',
    target: {
      kind: 'exe',
      path: 'D:\\Apps\\Tool\\tool.exe',
      args: [],
      workingDir: '',
      processName: 'tool',
      appId: '',
    },
    options: {
      skipIfRunning: true,
      stopWaitMs: 3000,
    },
    ...overrides,
  };
}

function createMockSpawn({ pid = 4321 } = {}) {
  const calls = [];
  let unrefCount = 0;

  function spawn(command, args, options) {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = pid;
    child.unref = () => {
      unrefCount += 1;
    };
    return child;
  }

  return {
    spawn,
    calls,
    getUnrefCount: () => unrefCount,
  };
}

function createMockFs(existingPaths = []) {
  const normalized = new Set(existingPaths.map((p) => String(p).toLowerCase()));
  return {
    existsSync(targetPath) {
      return normalized.has(String(targetPath).toLowerCase());
    },
  };
}

describe('lib/executor createPsHelperRunner', () => {
  it('spawns powershell.exe with -File, -Action, shell: false, env vars, and parses stdout JSON', async () => {
    const calls = [];
    function fakeSpawn(cmd, args, options) {
      calls.push({ cmd, args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('{"ok":true,"count":1,"closed":1,"killed":0}\r\n', 'utf8'));
        child.emit('close', 0);
      });
      return child;
    }

    const runner = createPsHelperRunner({
      scriptPath: 'D:\\Plugins\\voice-app-control\\scripts\\win-helper.ps1',
      spawn: fakeSpawn,
      env: { SYSTEMROOT: 'C:\\Windows' },
    });

    const result = await runner('stop-procs', {
      VAC_PATH: 'D:\\Apps\\iVCam\\iVCam.exe',
      VAC_PROCESS: 'iVCam',
      VAC_WAIT_MS: '4000',
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'powershell.exe');
    assert.deepEqual(calls[0].args, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'D:\\Plugins\\voice-app-control\\scripts\\win-helper.ps1',
      '-Action',
      'stop-procs',
    ]);
    assert.equal(calls[0].options.shell, false);
    assert.equal(calls[0].options.windowsHide, true);
    assert.equal(calls[0].options.env.VAC_PATH, 'D:\\Apps\\iVCam\\iVCam.exe');
    assert.equal(calls[0].options.env.VAC_PROCESS, 'iVCam');
    assert.equal(calls[0].options.env.VAC_WAIT_MS, '4000');
    assert.deepEqual(result, { ok: true, count: 1, closed: 1, killed: 0 });
  });

  it('kills helper process when execution exceeds timeoutMs', async () => {
    let killed = false;
    function hangingSpawn() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        killed = true;
      };
      return child;
    }

    const runner = createPsHelperRunner({
      scriptPath: 'D:\\Plugins\\voice-app-control\\scripts\\win-helper.ps1',
      spawn: hangingSpawn,
      timeoutMs: 25,
    });

    await assert.rejects(() => runner('list-procs', {}), /timed out/i);
    assert.equal(killed, true);
  });

  it('scales timeout above VAC_WAIT_MS + 5000 when VAC_WAIT_MS is large', async () => {
    const timeouts = [];
    const origSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => {
      timeouts.push(ms);
      return origSetTimeout(fn, ms, ...args);
    };
    try {
      function quickSpawn() {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => {
          child.stdout.emit('data', '{"ok":true,"count":0,"closed":0,"killed":0}\n');
          child.emit('close', 0);
        });
        return child;
      }
      const runner = createPsHelperRunner({
        scriptPath: 'D:\\Plugins\\voice-app-control\\scripts\\win-helper.ps1',
        spawn: quickSpawn,
        timeoutMs: 10000,
      });
      await runner('stop-procs', { VAC_PROCESS: 'notepad', VAC_WAIT_MS: '12000' });
      assert.equal(timeouts[0], 17000);
    } finally {
      global.setTimeout = origSetTimeout;
    }
  });
});

describe('lib/executor app_start (5 kinds) & app_stop', () => {
  it('app_start exe: spawns detached with shell: false and unref(), handles already-running and skipIfRunning: false, and rejects missing exe', async () => {
    const exePath = 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe';
    const cmd = makeCommand({
      actionType: 'app_start',
      target: {
        kind: 'exe',
        path: exePath,
        args: ['--minimized'],
        workingDir: '',
        processName: 'iVCam',
        appId: '',
      },
    });

    // Case 1: exists and not running -> spawn
    {
      const mockSpawn = createMockSpawn({ pid: 1001 });
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs([exePath]),
        runHelper: async (action) => {
          assert.equal(action, 'list-procs');
          return [];
        },
      });
      const res = await executor.execute(cmd);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'started');
      assert.equal(mockSpawn.calls.length, 1);
      assert.equal(mockSpawn.calls[0].command, exePath);
      assert.deepEqual(mockSpawn.calls[0].args, ['--minimized']);
      assert.equal(mockSpawn.calls[0].options.cwd, 'C:\\Program Files\\e2eSoft\\iVCam');
      assert.equal(mockSpawn.calls[0].options.detached, true);
      assert.equal(mockSpawn.calls[0].options.stdio, 'ignore');
      assert.equal(mockSpawn.calls[0].options.shell, false);
      assert.equal(mockSpawn.getUnrefCount(), 1);
    }

    // Case 2: already running with skipIfRunning: true -> skip (both ImagePath match and null-ImagePath processName fallback)
    {
      const mockSpawn = createMockSpawn();
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs([exePath]),
        runHelper: async () => [{ ProcessName: 'iVCam', Pid: 500, ImagePath: exePath }],
      });
      const res = await executor.execute(cmd);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'already-running');
      assert.equal(mockSpawn.calls.length, 0);
    }

    {
      const mockSpawn = createMockSpawn();
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs([exePath]),
        runHelper: async () => [{ ProcessName: 'iVCam', Pid: 501, ImagePath: null }],
      });
      const res = await executor.execute(cmd);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'already-running');
      assert.equal(mockSpawn.calls.length, 0);
    }

    // Case 3: already running with skipIfRunning: false -> still spawn
    {
      const mockSpawn = createMockSpawn({ pid: 1002 });
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs([exePath]),
        runHelper: async () => {
          throw new Error('list-procs should not be called when skipIfRunning is false');
        },
      });
      const res = await executor.execute({
        ...cmd,
        options: { skipIfRunning: false, stopWaitMs: 3000 },
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'started');
      assert.equal(mockSpawn.calls.length, 1);
    }

    // Case 4: missing exe -> missing-target
    {
      const mockSpawn = createMockSpawn();
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs([]),
        runHelper: async () => [],
      });
      const res = await executor.execute(cmd);
      assert.equal(res.ok, false);
      assert.equal(res.status, 'missing-target');
      assert.equal(mockSpawn.calls.length, 0);
    }
  });

  it('app_start bat: spawns ComSpec with /d /c and shell: false', async () => {
    const batPath = 'D:\\Tools\\launch.cmd';
    const mockSpawn = createMockSpawn({ pid: 2001 });
    const executor = createExecutor({
      platform: 'win32',
      spawn: mockSpawn.spawn,
      fs: createMockFs([batPath]),
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      runHelper: async () => [],
    });

    const res = await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: {
          kind: 'bat',
          path: batPath,
          args: ['/quiet', '--mode=live'],
          workingDir: 'D:\\Tools',
          processName: '',
          appId: '',
        },
      })
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'started');
    assert.equal(mockSpawn.calls.length, 1);
    assert.equal(mockSpawn.calls[0].command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(mockSpawn.calls[0].args, ['/d', '/c', batPath, '/quiet', '--mode=live']);
    assert.equal(mockSpawn.calls[0].options.cwd, 'D:\\Tools');
    assert.equal(mockSpawn.calls[0].options.shell, false);
    assert.equal(mockSpawn.getUnrefCount(), 1);
  });

  it('app_start shortcut: verifies .lnk exists and calls start-lnk with VAC_TARGET, VAC_WORKDIR, VAC_ARGS_JSON', async () => {
    const lnkPath = 'D:\\Links\\ObsStudio.lnk';
    const helperCalls = [];
    const mockSpawn = createMockSpawn();
    const executor = createExecutor({
      platform: 'win32',
      spawn: mockSpawn.spawn,
      fs: createMockFs([lnkPath]),
      runHelper: async (action, envVars) => {
        helperCalls.push({ action, envVars });
        return { ok: true, pid: 3001 };
      },
    });

    const res = await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: {
          kind: 'shortcut',
          path: lnkPath,
          args: ['--minimize-to-tray'],
          workingDir: 'D:\\Apps\\OBS',
          processName: '',
          appId: '',
        },
      })
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'started');
    assert.equal(mockSpawn.calls.length, 0);
    assert.deepEqual(helperCalls, [
      {
        action: 'start-lnk',
        envVars: {
          VAC_TARGET: lnkPath,
          VAC_WORKDIR: 'D:\\Apps\\OBS',
          VAC_ARGS_JSON: JSON.stringify(['--minimize-to-tray']),
        },
      },
    ]);

    const missingRes = await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: { kind: 'shortcut', path: 'D:\\Links\\Missing.lnk', args: [], workingDir: '', processName: '', appId: '' },
      })
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.status, 'missing-target');
  });

  it('app_start url: launches https:// via explorer.exe with shell: false and rejects file:// or javascript:', async () => {
    const mockSpawn = createMockSpawn({ pid: 4001 });
    const executor = createExecutor({
      platform: 'win32',
      spawn: mockSpawn.spawn,
      fs: createMockFs(),
      runHelper: async () => [],
    });

    const okRes = await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: { kind: 'url', path: 'https://example.com', args: [], workingDir: '', processName: '', appId: '' },
      })
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'started');
    assert.equal(mockSpawn.calls.length, 1);
    assert.equal(mockSpawn.calls[0].command, 'explorer.exe');
    assert.deepEqual(mockSpawn.calls[0].args, ['https://example.com/']);
    assert.equal(mockSpawn.calls[0].options.shell, false);

    for (const badUrl of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'ftp://example.com']) {
      const badRes = await executor.execute(
        makeCommand({
          actionType: 'app_start',
          target: { kind: 'url', path: badUrl, args: [], workingDir: '', processName: '', appId: '' },
        })
      );
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 'invalid-target');
    }
    assert.equal(mockSpawn.calls.length, 1);
  });

  it('app_start store_app: launches valid AUMID via explorer.exe, validates AUMID format, and honors skipIfRunning', async () => {
    const validAumid = '50072StevenMayall.MusicBee_kcr266et74avj!MusicBeePackage';
    const baseStoreCmd = makeCommand({
      actionType: 'app_start',
      target: {
        kind: 'store_app',
        path: '',
        args: [],
        workingDir: '',
        processName: 'MusicBee',
        appId: validAumid,
      },
    });

    // Not running -> launch
    {
      const mockSpawn = createMockSpawn({ pid: 5001 });
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs(),
        runHelper: async () => [],
      });
      const res = await executor.execute(baseStoreCmd);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'started');
      assert.equal(mockSpawn.calls[0].command, 'explorer.exe');
      assert.deepEqual(mockSpawn.calls[0].args, [`shell:AppsFolder\\${validAumid}`]);
      assert.equal(mockSpawn.calls[0].options.shell, false);
    }

    // Running + skipIfRunning: true -> already-running
    {
      const mockSpawn = createMockSpawn();
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs(),
        runHelper: async () => [{ ProcessName: 'MusicBee', Pid: 900, ImagePath: null }],
      });
      const res = await executor.execute(baseStoreCmd);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'already-running');
      assert.equal(mockSpawn.calls.length, 0);
    }

    // Running + skipIfRunning: false -> still spawns
    {
      const mockSpawn = createMockSpawn({ pid: 5002 });
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs(),
        runHelper: async () => {
          throw new Error('list-procs should not be called when skipIfRunning is false');
        },
      });
      const res = await executor.execute({
        ...baseStoreCmd,
        options: { skipIfRunning: false, stopWaitMs: 3000 },
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'started');
      assert.equal(mockSpawn.calls.length, 1);
    }

    // Invalid AUMID -> invalid-target
    {
      const mockSpawn = createMockSpawn();
      const executor = createExecutor({
        platform: 'win32',
        spawn: mockSpawn.spawn,
        fs: createMockFs(),
        runHelper: async () => [],
      });
      const badRes = await executor.execute({
        ...baseStoreCmd,
        target: { ...baseStoreCmd.target, appId: 'bad id & calc.exe' },
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 'invalid-target');
      assert.equal(mockSpawn.calls.length, 0);
    }
  });

  it('app_stop: returns not-running when count=0, and passes VAC_PATH/VAC_PROCESS/VAC_WAIT_MS returning { ok: true, closed, killed }', async () => {
    const helperCalls = [];
    let nextResult = { ok: true, count: 0, closed: 0, killed: 0 };

    const executor = createExecutor({
      platform: 'win32',
      spawn: createMockSpawn().spawn,
      fs: createMockFs(),
      runHelper: async (action, envVars, runOpts) => {
        helperCalls.push({ action, envVars, runOpts });
        return nextResult;
      },
    });

    const stopExeCmd = makeCommand({
      actionType: 'app_stop',
      target: {
        kind: 'exe',
        path: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
        args: [],
        workingDir: '',
        processName: 'iVCam',
        appId: '',
      },
      options: { skipIfRunning: true, stopWaitMs: 4500 },
    });

    const notRunningRes = await executor.execute(stopExeCmd);
    assert.equal(notRunningRes.ok, true);
    assert.equal(notRunningRes.status, 'not-running');
    assert.equal(helperCalls[0].action, 'stop-procs');
    assert.deepEqual(helperCalls[0].envVars, {
      VAC_PATH: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
      VAC_PROCESS: 'iVCam',
      VAC_WAIT_MS: '4500',
    });
    assert.equal(helperCalls[0].runOpts.timeoutMs, 10000);

    nextResult = { ok: true, count: 2, closed: 1, killed: 1 };
    const stoppedRes = await executor.execute(stopExeCmd);
    assert.equal(stoppedRes.ok, true);
    assert.equal(stoppedRes.status, 'stopped');
    assert.equal(stoppedRes.closed, 1);
    assert.equal(stoppedRes.killed, 1);

    // Clamp check via validateCommand (100ms -> 500ms) for process target
    nextResult = { ok: true, count: 1, closed: 1, killed: 0 };
    const procRes = await executor.execute(
      makeCommand({
        actionType: 'app_stop',
        target: { kind: 'process', path: '', args: [], workingDir: '', processName: 'notepad', appId: '' },
        options: { skipIfRunning: true, stopWaitMs: 100 },
      })
    );
    assert.equal(procRes.ok, true);
    assert.equal(procRes.closed, 1);
    assert.equal(procRes.killed, 0);
    assert.deepEqual(helperCalls[2].envVars, {
      VAC_PATH: '',
      VAC_PROCESS: 'notepad',
      VAC_WAIT_MS: '500',
    });
    assert.equal(helperCalls[2].runOpts.timeoutMs, 10000);

    // Large stopWaitMs (> 5000ms) raises timeoutMs above 10000ms floor
    nextResult = { ok: true, count: 0, closed: 0, killed: 0 };
    await executor.execute(
      makeCommand({
        actionType: 'app_stop',
        target: { kind: 'process', path: '', args: [], workingDir: '', processName: 'notepad', appId: '' },
        options: { skipIfRunning: true, stopWaitMs: 8000 },
      })
    );
    assert.equal(helperCalls[3].runOpts.timeoutMs, 13000);
  });
});

describe('RF5: shell metacharacter isolation, SMTC single-path control, detectStatus, and PS1 AST', () => {
  it('passes shell metacharacters (& | ; $() ") strictly via shell: false array args or env vars without command string interpolation', async () => {
    const metaArg = '--expr=foo & calc | echo ; $(whoami) "quoted"';
    const exePath = 'D:\\Apps\\Meta & (Test)\\tool.exe';
    const lnkPath = 'D:\\Links\\App & | ; $(calc) "test".lnk';

    const mockSpawn = createMockSpawn({ pid: 6001 });
    const helperCalls = [];
    const executor = createExecutor({
      platform: 'win32',
      spawn: mockSpawn.spawn,
      fs: createMockFs([exePath, lnkPath]),
      runHelper: async (action, envVars) => {
        helperCalls.push({ action, envVars });
        return action === 'list-procs' ? [] : { ok: true, pid: 6002 };
      },
    });

    await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: { kind: 'exe', path: exePath, args: [metaArg], workingDir: '', processName: '', appId: '' },
        options: { skipIfRunning: false, stopWaitMs: 3000 },
      })
    );
    assert.equal(mockSpawn.calls[0].options.shell, false);
    assert.deepEqual(mockSpawn.calls[0].args, [metaArg]);

    await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: { kind: 'shortcut', path: lnkPath, args: [metaArg], workingDir: '', processName: '', appId: '' },
      })
    );
    assert.equal(helperCalls[0].action, 'start-lnk');
    assert.equal(helperCalls[0].envVars.VAC_TARGET, lnkPath);
    assert.deepEqual(JSON.parse(helperCalls[0].envVars.VAC_ARGS_JSON), [metaArg]);
  });

  it('SMTC single-path: idempotent play/pause, next/prev, multi-session isolation (MSEdge untouched), and not-running/not-found errors', async () => {
    const mmPlay = makeCommand({
      id: 'mm-play',
      actionType: 'media_play',
      target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MediaMonkey', appId: 'MediaMonkey.exe' },
    });
    const mmPause = makeCommand({
      id: 'mm-pause',
      actionType: 'media_pause',
      target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MediaMonkey', appId: 'MediaMonkey.exe' },
    });
    const mmNext = makeCommand({
      id: 'mm-next',
      actionType: 'media_next',
      target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MediaMonkey', appId: 'MediaMonkey.exe' },
    });
    const mmPrev = makeCommand({
      id: 'mm-prev',
      actionType: 'media_prev',
      target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MediaMonkey', appId: 'MediaMonkey.exe' },
    });

    let smtcSessions = [];
    let runningProcs = [];
    const controlCalls = [];

    const mockRunHelper = async (action, envVars) => {
      if (action === 'smtc-list') return smtcSessions;
      if (action === 'list-procs') return runningProcs;
      if (action === 'smtc-control') {
        controlCalls.push(envVars);
        return { ok: true, appId: envVars.VAC_APP_ID, op: envVars.VAC_OP };
      }
      throw new Error(`Unexpected action: ${action}`);
    };

    const executor = createExecutor({
      platform: 'win32',
      spawn: createMockSpawn().spawn,
      fs: createMockFs(),
      mediaControl: createMediaControl({ runHelper: mockRunHelper }),
      runHelper: mockRunHelper,
    });

    // 1. MediaMonkey Playing + MSEdge Paused -> media_play returns already-playing without calling smtc-control
    smtcSessions = [
      { appId: 'MSEdge', status: 'Paused' },
      { appId: 'MediaMonkey.exe', status: 'Playing' },
    ];
    let res = await executor.execute(mmPlay);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'already-playing');
    assert.equal(controlCalls.length, 0);

    // 2. MediaMonkey Paused + MSEdge Playing -> media_play triggers play ONLY for MediaMonkey.exe
    smtcSessions = [
      { appId: 'MSEdge', status: 'Playing' },
      { appId: 'MediaMonkey.exe', status: 'Paused' },
    ];
    res = await executor.execute(mmPlay);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'executed');
    assert.deepEqual(controlCalls, [{ VAC_APP_ID: 'MediaMonkey.exe', VAC_OP: 'play' }]);

    // 3. media_pause when MediaMonkey Paused + MSEdge Playing -> already-paused (MSEdge untouched)
    controlCalls.length = 0;
    res = await executor.execute(mmPause);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'already-paused');
    assert.equal(controlCalls.length, 0);

    // 4. media_pause when MediaMonkey Playing -> pause ONLY MediaMonkey.exe
    smtcSessions = [
      { appId: 'MSEdge', status: 'Playing' },
      { appId: 'MediaMonkey.exe', status: 'Playing' },
    ];
    res = await executor.execute(mmPause);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'executed');
    assert.deepEqual(controlCalls, [{ VAC_APP_ID: 'MediaMonkey.exe', VAC_OP: 'pause' }]);

    // 5. media_next / media_prev
    controlCalls.length = 0;
    res = await executor.execute(mmNext);
    assert.equal(res.ok, true);
    res = await executor.execute(mmPrev);
    assert.equal(res.ok, true);
    assert.deepEqual(controlCalls, [
      { VAC_APP_ID: 'MediaMonkey.exe', VAC_OP: 'next' },
      { VAC_APP_ID: 'MediaMonkey.exe', VAC_OP: 'prev' },
    ]);

    // 6. Player process not running -> player-not-running
    smtcSessions = [{ appId: 'MSEdge', status: 'Playing' }];
    runningProcs = [{ ProcessName: 'msedge', Pid: 10, ImagePath: null }];
    const mbPlay = makeCommand({
      id: 'mb-play',
      actionType: 'media_play',
      target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MusicBee', appId: 'MusicBee.exe' },
    });
    res = await executor.execute(mbPlay);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'player-not-running');
    assert.equal(res.code, 'player-not-running');

    // 7. Player running but SMTC missing -> smtc-session-not-found with mb_MediaControl guidance
    runningProcs = [{ ProcessName: 'MusicBee', Pid: 30232, ImagePath: null }];
    res = await executor.execute(mbPlay);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'smtc-session-not-found');
    assert.equal(res.code, 'smtc-session-not-found');
    assert.ok(res.hintCode);
    assert.match(res.hint || res.message, /mb_MediaControl/);

    // 8. Unsupported platform returns unsupported-platform without spawning
    const nonWinExecutor = createExecutor({
      platform: 'linux',
      spawn: createMockSpawn().spawn,
      fs: createMockFs(),
      runHelper: async () => {
        throw new Error('runHelper should not be called on linux');
      },
    });
    const linuxRes = await nonWinExecutor.execute(mmPlay);
    assert.equal(linuxRes.ok, false);
    assert.equal(linuxRes.status, 'unsupported-platform');
  });

  it('detectStatus(commands) aggregates running, smtcStatus, and smtcFound per command kind', async () => {
    const exePath = 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe';
    const commands = [
      makeCommand({
        id: 'cmd-exe-up',
        actionType: 'app_start',
        target: { kind: 'exe', path: exePath, args: [], workingDir: '', processName: 'iVCam', appId: '' },
      }),
      makeCommand({
        id: 'cmd-stop-exe-proc-only',
        actionType: 'app_stop',
        target: { kind: 'exe', path: '', args: [], workingDir: '', processName: 'iVCam', appId: '' },
      }),
      makeCommand({
        id: 'cmd-proc-down',
        actionType: 'app_stop',
        target: { kind: 'process', path: '', args: [], workingDir: '', processName: 'notepad', appId: '' },
      }),
      makeCommand({
        id: 'cmd-url',
        actionType: 'app_start',
        target: { kind: 'url', path: 'https://example.com/live', args: [], workingDir: '', processName: '', appId: '' },
      }),
      makeCommand({
        id: 'cmd-mm',
        actionType: 'media_play',
        target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MediaMonkey', appId: 'MediaMonkey.exe' },
      }),
      makeCommand({
        id: 'cmd-mb',
        actionType: 'media_pause',
        target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MusicBee', appId: 'MusicBee.exe' },
      }),
    ];

    const smtcSessions = [{ appId: 'MediaMonkey.exe', status: 'Playing' }];
    const procs = [
      { ProcessName: 'iVCam', Pid: 101, ImagePath: exePath },
      { ProcessName: 'MediaMonkey', Pid: 202, ImagePath: 'C:\\Program Files (x86)\\MediaMonkey\\MediaMonkey.exe' },
      { ProcessName: 'MusicBee', Pid: 303, ImagePath: null },
    ];

    const executor = createExecutor({
      platform: 'win32',
      spawn: createMockSpawn().spawn,
      fs: createMockFs([exePath]),
      runHelper: async (action) => {
        if (action === 'list-procs') return procs;
        if (action === 'smtc-list') return smtcSessions;
        throw new Error(`Unexpected action: ${action}`);
      },
    });

    const statusRes = await executor.detectStatus(commands);
    assert.equal(statusRes.ok, true);
    assert.deepEqual(statusRes.smtcSessions, smtcSessions);
    assert.deepEqual(statusRes.byCommandId['cmd-exe-up'], {
      running: true,
      smtcStatus: null,
      smtcFound: false,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-stop-exe-proc-only'], {
      running: true,
      smtcStatus: null,
      smtcFound: false,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-proc-down'], {
      running: false,
      smtcStatus: null,
      smtcFound: false,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-url'], {
      running: null,
      smtcStatus: null,
      smtcFound: false,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-mm'], {
      running: true,
      smtcStatus: 'Playing',
      smtcFound: true,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-mb'], {
      running: true,
      smtcStatus: null,
      smtcFound: false,
    });
  });

  it('win-helper.ps1 parses cleanly with PowerShell AST parser (0 syntax errors, ValidateSet intact, no Invoke-Expression)', () => {
    const psScript = [
      '$tokens = $null',
      '$errors = $null',
      '$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:VAC_CHECK_PS1, [ref]$tokens, [ref]$errors)',
      '$errList = @($errors | ForEach-Object { $_.Message })',
      '$actionParam = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq "Action" } | Select-Object -First 1',
      '$validateAttr = $actionParam.Attributes | Where-Object { $_.TypeName.Name -eq "ValidateSet" } | Select-Object -First 1',
      '$validateActions = @($validateAttr.PositionalArguments | ForEach-Object { $_.Value })',
      '$iexCalls = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and ($n.GetCommandName() -in @("Invoke-Expression", "iex")) }, $true))',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ errorCount = $errList.Count; errors = $errList; hasAst = ($null -ne $ast); validateActions = $validateActions; iexCount = $iexCalls.Count } -Compress))',
    ].join('; ');

    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, VAC_CHECK_PS1: WIN_HELPER_PATH },
      encoding: 'utf8',
    });

    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.hasAst, true);
    assert.equal(parsed.errorCount, 0, `PS AST errors: ${JSON.stringify(parsed.errors)}`);
    assert.deepEqual(parsed.validateActions, ['list-procs', 'stop-procs', 'start-lnk', 'smtc-list', 'smtc-control']);
    assert.equal(parsed.iexCount, 0);
  });

  it('Invoke-StopProcs guards ProcessName fallback on (-not $targetPath) -or (-not $normImg) so same-name exes at other paths are not killed', () => {
    const psScript = [
      '$tokens = $null',
      '$errors = $null',
      '$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:VAC_CHECK_PS1, [ref]$tokens, [ref]$errors)',
      '$normFn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq "Normalize-WinPath" }, $true)',
      '$stopFn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq "Invoke-StopProcs" }, $true)',
      '$loopAst = $stopFn.Find({ param($n) $n -is [System.Management.Automation.Language.ForEachStatementAst] -and $n.Variable.VariablePath.UserPath -eq "p" }, $true)',
      '$ifTargetPath = $loopAst.Find({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text -eq \'$targetPath\' }, $true)',
      '$ifTargetProc = $loopAst.Find({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text -match \'targetProc\' }, $true)',
      'if ($null -eq $ifTargetPath) { throw "ifTargetPath not found" }',
      'if ($null -eq $ifTargetProc) { throw "ifTargetProc not found" }',
      '$condText = $ifTargetProc.Clauses[0].Item1.Extent.Text',
      '. ([scriptblock]::Create($normFn.Extent.Text))',
      '$matcherBody = @(',
      "  'param($p, $targetPath, $targetProc)'",
      "  '$keep = $false'",
      "  '$normImg = $null'",
      '  $ifTargetPath.Extent.Text',
      '  $ifTargetProc.Extent.Text',
      "  'return $keep'",
      ') -join "`n"',
      '$matcher = [scriptblock]::Create($matcherBody)',
      '$pSamePath = [pscustomobject]@{ ProcessName = "App"; MainModule = [pscustomobject]@{ FileName = "C:\\Apps\\Foo\\App.exe" } }',
      '$pDiffPath = [pscustomobject]@{ ProcessName = "App"; MainModule = [pscustomobject]@{ FileName = "D:\\Other\\App.exe" } }',
      '$pThrowing = [pscustomobject]@{ ProcessName = "App" }; $pThrowing | Add-Member -MemberType ScriptProperty -Name MainModule -Value { throw "Access denied" }',
      '$pOtherNameSamePath = [pscustomobject]@{ ProcessName = "AliasApp"; MainModule = [pscustomobject]@{ FileName = "C:\\Apps\\Foo\\App.exe" } }',
      '$pOtherNameThrowing = [pscustomobject]@{ ProcessName = "Other" }; $pOtherNameThrowing | Add-Member -MemberType ScriptProperty -Name MainModule -Value { throw "Access denied" }',
      '$res = @{',
      '  condText = $condText',
      '  samePathKeep = [bool](& $matcher $pSamePath "C:\\Apps\\Foo\\App.exe" "App")',
      '  diffPathKeep = [bool](& $matcher $pDiffPath "C:\\Apps\\Foo\\App.exe" "App")',
      '  throwingFallbackKeep = [bool](& $matcher $pThrowing "C:\\Apps\\Foo\\App.exe" "App")',
      '  noTargetPathKeep = [bool](& $matcher $pDiffPath $null "App")',
      '  otherNameSamePathKeep = [bool](& $matcher $pOtherNameSamePath "C:\\Apps\\Foo\\App.exe" "App")',
      '  otherNameThrowingKeep = [bool](& $matcher $pOtherNameThrowing "C:\\Apps\\Foo\\App.exe" "App")',
      '}',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '[Console]::Out.WriteLine((ConvertTo-Json -InputObject $res -Compress))',
    ].join('\n');

    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, VAC_CHECK_PS1: WIN_HELPER_PATH },
      encoding: 'utf8',
    });

    const parsed = JSON.parse(out.trim());
    assert.match(parsed.condText, /-not\s+\$keep\b/);
    assert.match(parsed.condText, /\$targetProc\b/);
    assert.match(parsed.condText, /\(-not\s+\$targetPath\)\s*-or\s*\(-not\s+\$normImg\)/);
    assert.equal(parsed.samePathKeep, true);
    assert.equal(parsed.diffPathKeep, false, 'Must NOT kill same-ProcessName binary when resolved ImagePath differs');
    assert.equal(parsed.throwingFallbackKeep, true, 'Fallback allowed when MainModule.FileName cannot be resolved');
    assert.equal(parsed.noTargetPathKeep, true, 'Fallback allowed when VAC_PATH is empty');
    assert.equal(parsed.otherNameSamePathKeep, true);
    assert.equal(parsed.otherNameThrowingKeep, false);
  });
});

describe('Fix Round 1: stop-procs partial failures & list-procs helper-error propagation', () => {
  it('app_stop returns { ok: false, status: "stop-failed", code: "stop-failed", count, closed, killed, failed, error } when stop-procs emits stop-failed', async () => {
    const executor = createExecutor({
      platform: 'win32',
      spawn: createMockSpawn().spawn,
      fs: createMockFs(),
      runHelper: async (action) => {
        assert.equal(action, 'stop-procs');
        return {
          ok: false,
          code: 'stop-failed',
          error: 'Access is denied',
          count: 2,
          closed: 1,
          killed: 0,
          failed: 1,
        };
      },
    });

    const res = await executor.execute(
      makeCommand({
        actionType: 'app_stop',
        target: { kind: 'process', path: '', args: [], workingDir: '', processName: 'protectedApp', appId: '' },
      })
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'stop-failed');
    assert.equal(res.code, 'stop-failed');
    assert.equal(res.count, 2);
    assert.equal(res.closed, 1);
    assert.equal(res.killed, 0);
    assert.equal(res.failed, 1);
    assert.equal(res.error, 'Access is denied');
  });

  it('createMediaControl.execute returns helper-error (not player-not-running) when list-procs emits { ok: false }', async () => {
    const mediaControl = createMediaControl({
      runHelper: async (action) => {
        if (action === 'smtc-list') return [];
        if (action === 'list-procs') {
          return { ok: false, code: 'helper-error', error: 'list-procs failed in session' };
        }
        throw new Error(`Unexpected action: ${action}`);
      },
    });

    const res = await mediaControl.execute(
      makeCommand({
        actionType: 'media_play',
        target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MusicBee', appId: 'MusicBee.exe' },
      })
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'helper-error');
    assert.equal(res.code, 'helper-error');
    assert.equal(res.error, 'list-procs failed in session');
  });

  it('detectStatus returns running: null (not false) when list-procs emits { ok: false }', async () => {
    const exePath = 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe';
    const commands = [
      makeCommand({
        id: 'cmd-exe',
        actionType: 'app_start',
        target: { kind: 'exe', path: exePath, args: [], workingDir: '', processName: 'iVCam', appId: '' },
      }),
      makeCommand({
        id: 'cmd-proc',
        actionType: 'app_stop',
        target: { kind: 'process', path: '', args: [], workingDir: '', processName: 'notepad', appId: '' },
      }),
      makeCommand({
        id: 'cmd-mm',
        actionType: 'media_play',
        target: { kind: 'media_app', path: '', args: [], workingDir: '', processName: 'MediaMonkey', appId: 'MediaMonkey.exe' },
      }),
    ];

    const executor = createExecutor({
      platform: 'win32',
      spawn: createMockSpawn().spawn,
      fs: createMockFs([exePath]),
      runHelper: async (action) => {
        if (action === 'list-procs') {
          return { ok: false, code: 'helper-error', error: 'win-helper crashed' };
        }
        if (action === 'smtc-list') {
          return [{ appId: 'MediaMonkey.exe', status: 'Playing' }];
        }
        throw new Error(`Unexpected action: ${action}`);
      },
    });

    const statusRes = await executor.detectStatus(commands);
    assert.equal(statusRes.ok, true);
    assert.deepEqual(statusRes.byCommandId['cmd-exe'], {
      running: null,
      smtcStatus: null,
      smtcFound: false,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-proc'], {
      running: null,
      smtcStatus: null,
      smtcFound: false,
    });
    assert.deepEqual(statusRes.byCommandId['cmd-mm'], {
      running: null,
      smtcStatus: 'Playing',
      smtcFound: true,
    });
  });

  it('app_start (skipIfRunning: true) returns helper-error without launching when list-procs emits { ok: false }', async () => {
    const exePath = 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe';
    const mockSpawn = createMockSpawn();
    const executor = createExecutor({
      platform: 'win32',
      spawn: mockSpawn.spawn,
      fs: createMockFs([exePath]),
      runHelper: async (action) => {
        assert.equal(action, 'list-procs');
        return { ok: false, code: 'helper-error', error: 'helper permission failure' };
      },
    });

    const res = await executor.execute(
      makeCommand({
        actionType: 'app_start',
        target: { kind: 'exe', path: exePath, args: [], workingDir: '', processName: 'iVCam', appId: '' },
        options: { skipIfRunning: true, stopWaitMs: 3000 },
      })
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'helper-error');
    assert.equal(res.code, 'helper-error');
    assert.equal(res.error, 'helper permission failure');
    assert.equal(mockSpawn.calls.length, 0);
  });
});
