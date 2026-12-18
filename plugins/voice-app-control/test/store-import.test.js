'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ACTION_TYPES,
  validateCommand,
  validateStoreData,
  createStore,
} = require('../lib/store');
const {
  parseAppVoiceCsv,
  csvRowsToCommands,
  findDefaultCsvPath,
} = require('../lib/csv-import');

function makeTempDir(prefix = 'vac-store-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('lib/store validateCommand & validateStoreData (RF3)', () => {
  it('exports the 6 expected ACTION_TYPES', () => {
    assert.deepEqual([...ACTION_TYPES], [
      'app_start',
      'app_stop',
      'media_play',
      'media_pause',
      'media_next',
      'media_prev',
    ]);
  });

  it('accepts all valid actionType and target.kind combinations and strips extraneous fields', () => {
    const validCases = [
      {
        id: 'c-exe-start',
        name: 'iVCam Start',
        phrases: ['キッチンカメラ付けて'],
        actionType: 'app_start',
        mediaBackend: 'should-be-stripped',
        target: {
          kind: 'exe',
          path: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
          args: ['--minimized'],
          processName: 'iVCam',
          mediaBackend: 'ignore-me',
        },
      },
      {
        id: 'c-bat',
        phrases: ['バッチ起動'],
        actionType: 'app_start',
        target: { kind: 'bat', path: 'D:\\Tools\\launch.cmd', args: ['/q'] },
      },
      {
        id: 'c-lnk',
        phrases: ['ショートカット起動'],
        actionType: 'app_start',
        target: { kind: 'shortcut', path: 'D:\\Links\\App.lnk' },
      },
      {
        id: 'c-url',
        phrases: ['ダッシュボード開いて'],
        actionType: 'app_start',
        target: { kind: 'url', path: 'https://example.com/live' },
      },
      {
        id: 'c-store',
        phrases: ['ミュージックビー起動'],
        actionType: 'app_start',
        target: {
          kind: 'store_app',
          appId: '50072StevenMayall.MusicBee_kcr266et74avj!MusicBeePackage',
        },
      },
      {
        id: 'c-stop-exe',
        phrases: ['キッチンカメラ消して'],
        actionType: 'app_stop',
        target: {
          kind: 'exe',
          path: 'C:\\Program Files\\e2eSoft\\iVCam\\iVCam.exe',
          processName: 'iVCam',
        },
      },
      {
        id: 'c-stop-proc',
        phrases: ['メモ帳閉じて'],
        actionType: 'app_stop',
        target: { kind: 'process', processName: 'notepad' },
      },
      {
        id: 'c-media-play',
        phrases: ['メディアモンキー再生'],
        actionType: 'media_play',
        target: {
          kind: 'media_app',
          appId: 'MediaMonkey.exe',
          processName: 'MediaMonkey',
        },
      },
      {
        id: 'c-media-pause',
        phrases: ['メディアモンキー止めて'],
        actionType: 'media_pause',
        target: { kind: 'media_app', appId: 'MediaMonkey.exe' },
      },
      {
        id: 'c-media-next',
        phrases: ['次の曲'],
        actionType: 'media_next',
        target: { kind: 'media_app', appId: 'MediaMonkey.exe' },
      },
      {
        id: 'c-media-prev',
        phrases: ['前の曲'],
        actionType: 'media_prev',
        target: { kind: 'media_app', appId: 'MediaMonkey.exe' },
      },
    ];

    for (const raw of validCases) {
      const res = validateCommand(raw);
      assert.equal(res.ok, true, `Expected ${raw.id} to be valid: ${res.error}`);
      assert.equal('mediaBackend' in res.command, false);
      assert.equal('mediaBackend' in res.command.target, false);
      assert.deepEqual(Object.keys(res.command).sort(), [
        'actionType',
        'enabled',
        'id',
        'name',
        'options',
        'phrases',
        'target',
      ]);
      assert.deepEqual(Object.keys(res.command.target).sort(), [
        'appId',
        'args',
        'kind',
        'path',
        'processName',
        'workingDir',
      ]);
    }
  });

  it('rejects disallowed actionType and target.kind combinations and invalid phrases', () => {
    const invalidCombos = [
      { actionType: 'unknown_action', target: { kind: 'exe', path: 'D:\\a.exe' } },
      { actionType: 'app_start', target: { kind: 'process', processName: 'iVCam' } },
      { actionType: 'app_start', target: { kind: 'media_app', appId: 'MediaMonkey.exe' } },
      { actionType: 'app_stop', target: { kind: 'url', path: 'https://example.com' } },
      { actionType: 'app_stop', target: { kind: 'bat', path: 'D:\\a.bat' } },
      { actionType: 'app_stop', target: { kind: 'shortcut', path: 'D:\\a.lnk' } },
      { actionType: 'app_stop', target: { kind: 'store_app', appId: 'Pkg!App' } },
      { actionType: 'app_stop', target: { kind: 'media_app', appId: 'MediaMonkey.exe' } },
      { actionType: 'media_play', target: { kind: 'exe', path: 'D:\\mm.exe' } },
      { actionType: 'media_pause', target: { kind: 'process', processName: 'MediaMonkey' } },
    ];
    for (const item of invalidCombos) {
      const res = validateCommand({ phrases: ['テスト'], ...item });
      assert.equal(res.ok, false);
    }

    assert.equal(
      validateCommand({
        phrases: [],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\a.exe' },
      }).ok,
      false
    );
    assert.equal(
      validateCommand({
        phrases: ['', '   ', '\t'],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\a.exe' },
      }).ok,
      false
    );
  });

  it('clamps or rejects out-of-range stopWaitMs (500..15000)', () => {
    const low = validateCommand({
      phrases: ['止めて'],
      actionType: 'app_stop',
      target: { kind: 'process', processName: 'notepad' },
      options: { stopWaitMs: 100 },
    });
    if (low.ok) {
      assert.equal(low.command.options.stopWaitMs, 500);
    }

    const high = validateCommand({
      phrases: ['止めて'],
      actionType: 'app_stop',
      target: { kind: 'process', processName: 'notepad' },
      options: { stopWaitMs: 99999 },
    });
    if (high.ok) {
      assert.equal(high.command.options.stopWaitMs, 15000);
    }

    const nanWait = validateCommand({
      phrases: ['止めて'],
      actionType: 'app_stop',
      target: { kind: 'process', processName: 'notepad' },
      options: { stopWaitMs: 'not-a-number' },
    });
    assert.equal(nanWait.ok, false);
  });

  it('RF3: rejects dangerous URLs, invalid AUMIDs, and control chars in path/args', () => {
    const dangerousUrls = [
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'ftp://example.com',
      'not-a-url',
    ];
    for (const url of dangerousUrls) {
      const res = validateCommand({
        phrases: ['危険URL'],
        actionType: 'app_start',
        target: { kind: 'url', path: url },
      });
      assert.equal(res.ok, false, `Expected URL ${url} to be rejected`);
    }

    const invalidAumids = ['bad id', 'a!b!c', '..\\evil', 'no_bang_separator', ''];
    for (const appId of invalidAumids) {
      const res = validateCommand({
        phrases: ['不正AUMID'],
        actionType: 'app_start',
        target: { kind: 'store_app', appId },
      });
      assert.equal(res.ok, false, `Expected AUMID "${appId}" to be rejected`);
    }

    assert.equal(
      validateCommand({
        phrases: ['改行パス'],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\Apps\\a.exe\nevil' },
      }).ok,
      false
    );
    assert.equal(
      validateCommand({
        phrases: ['NULLパス'],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\Apps\\a.exe\0evil' },
      }).ok,
      false
    );
    assert.equal(
      validateCommand({
        phrases: ['改行引数'],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\Apps\\a.exe', args: ['ok', 'bad\narg'] },
      }).ok,
      false
    );
    assert.equal(
      validateCommand({
        phrases: ['NULL引数'],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\Apps\\a.exe', args: ['bad\0arg'] },
      }).ok,
      false
    );
  });

  it('validateStoreData validates top-level structure and rejects invalid commands', () => {
    const valid = validateStoreData({
      version: 1,
      enabled: true,
      dedupeSec: 3,
      maxUtteranceAgeSec: 30,
      importedCsvPaths: ['D:\\data\\app_voice_commands.csv'],
      commands: [
        {
          id: 'cmd-1',
          phrases: ['テスト起動'],
          actionType: 'app_start',
          target: { kind: 'exe', path: 'D:\\Apps\\app.exe' },
        },
      ],
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.data.commands.length, 1);

    assert.equal(validateStoreData(null).ok, false);
    assert.equal(validateStoreData({ commands: 'not-array' }).ok, false);
    assert.equal(
      validateStoreData({
        version: 1,
        commands: [
          {
            id: 'bad',
            phrases: ['bad'],
            actionType: 'app_start',
            target: { kind: 'url', path: 'javascript:alert(1)' },
          },
        ],
      }).ok,
      false
    );
  });
});

describe('lib/store persistence & corruption guard (RF3)', () => {
  it('backs up corrupt commands.json to commands.json.corrupt-<timestamp> without overwriting', () => {
    const dir = makeTempDir();
    try {
      const commandsPath = path.join(dir, 'commands.json');
      const corruptContent = '{ "version": 1, "commands": [ broken json ';
      fs.writeFileSync(commandsPath, corruptContent, 'utf8');

      const fixedNow = 1732240000123;
      const store = createStore({
        dataDir: dir,
        pluginDir: dir,
        env: {},
        now: () => fixedNow,
      });

      const loadRes = store.load();
      assert.equal(loadRes.ok, false);
      assert.ok(store.getLoadError().length > 0);
      assert.equal(fs.existsSync(commandsPath), false);

      const corruptFiles = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith('commands.json.corrupt-'));
      assert.equal(corruptFiles.length, 1);
      assert.equal(
        fs.readFileSync(path.join(dir, corruptFiles[0]), 'utf8'),
        corruptContent
      );
      assert.deepEqual(store.getData().commands, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saves atomically via .tmp and supports upsert/remove/toggleEnabled', () => {
    const dir = makeTempDir();
    try {
      const renameCalls = [];
      const writtenPaths = [];
      const wrappedFs = {
        ...fs,
        writeFileSync(filePath, content, enc) {
          writtenPaths.push(filePath);
          return fs.writeFileSync(filePath, content, enc);
        },
        renameSync(from, to) {
          renameCalls.push({ from, to });
          return fs.renameSync(from, to);
        },
      };

      const store = createStore({
        dataDir: dir,
        pluginDir: dir,
        env: {},
        fs: wrappedFs,
      });
      store.load();

      const up = store.upsert({
        id: 'cmd-ivcam',
        name: 'iVCam',
        phrases: ['キッチンカメラ付けて'],
        actionType: 'app_start',
        target: { kind: 'exe', path: 'D:\\Apps\\iVCam\\iVCam.exe' },
      });
      assert.equal(up.ok, true);
      assert.ok(writtenPaths.some((p) => p.endsWith('commands.json.tmp')));
      assert.ok(
        renameCalls.some(
          (c) => c.from.endsWith('commands.json.tmp') && c.to.endsWith('commands.json')
        )
      );
      assert.equal(fs.existsSync(path.join(dir, 'commands.json.tmp')), false);
      assert.equal(store.getData().commands.length, 1);

      const tog = store.toggleEnabled(false);
      assert.equal(tog.ok, true);
      assert.equal(store.getData().enabled, false);

      const rem = store.remove('cmd-ivcam');
      assert.equal(rem.ok, true);
      assert.equal(store.getData().commands.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('backs up valid JSON with invalid store schema and supports importFromCsvFile', () => {
    const dir = makeTempDir();
    try {
      const commandsPath = path.join(dir, 'commands.json');
      fs.writeFileSync(commandsPath, JSON.stringify({ version: 99, commands: [] }), 'utf8');

      const store = createStore({
        dataDir: dir,
        pluginDir: dir,
        env: {},
        now: () => 1732240000999,
      });
      const res = store.load();
      assert.equal(res.ok, false);
      assert.ok(store.getLoadError().length > 0);
      assert.equal(fs.existsSync(path.join(dir, 'commands.json.corrupt-1732240000999')), true);

      const missingImp = store.importFromCsvFile(path.join(dir, 'missing.csv'));
      assert.equal(missingImp.ok, false);

      const csvPath = path.join(dir, 'sample.csv');
      fs.writeFileSync(csvPath, '\uFEFF起動して,start,D:\\Apps\\Tool\\tool.exe\r\n', 'utf8');
      const fileImp = store.importFromCsvFile(csvPath);
      assert.equal(fileImp.ok, true);
      assert.equal(fileImp.addedCommands, 1);
      assert.equal(store.getData().commands.length, 1);
      assert.equal(store.getData().importedCsvPaths.includes(path.resolve(csvPath)), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('lib/csv-import & store auto-import (RF4)', () => {
  it('parseAppVoiceCsv handles UTF-8 BOM, CRLF, # comments, quoted cells, and malformed rows', () => {
    const csv =
      '\uFEFF' +
      '# comment line, ignored\r\n' +
      '\r\n' +
      'キッチンカメラ付けて,start,"D:\\Apps\\iVCam, v2\\iVCam.exe"\r\n' +
      '"カメラ ""起動""",start,D:\\Apps\\iVCam\\iVCam.exe\r\n' +
      'bad_missing_col,start\r\n' +
      '無効アクション,jump,D:\\Apps\\app.exe\r\n' +
      ',start,D:\\Apps\\app.exe\r\n' +
      'キッチンカメラ消して,stop,D:\\Apps\\iVCam\\iVCam.exe\r\n';

    const { rows, warnings } = parseAppVoiceCsv(csv);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0], {
      phrase: 'キッチンカメラ付けて',
      kind: 'start',
      target: 'D:\\Apps\\iVCam, v2\\iVCam.exe',
      line: 3,
    });
    assert.equal(rows[1].phrase, 'カメラ "起動"');
    assert.equal(rows[2].kind, 'stop');
    assert.equal(warnings.length, 3);
  });

  it('csvRowsToCommands converts start/stop kinds and merges phrases for same target without duplicates on re-import', () => {
    const dir = makeTempDir();
    try {
      const csv1 = [
        'キッチンカメラ付けて,start,D:\\Apps\\iVCam\\iVCam.exe',
        'キッチンカメラ起動,start,D:\\Apps\\iVCam\\iVCam.exe',
        'バッチ実行,start,D:\\Tools\\run.bat',
        'ショートカット実行,start,D:\\Links\\App.lnk',
        'キッチンカメラ消して,stop,D:\\Apps\\iVCam\\iVCam.exe',
        'メモ帳終了,stop,notepad',
      ].join('\r\n');

      const parsed = parseAppVoiceCsv(csv1);
      const cmds = csvRowsToCommands(parsed.rows);
      assert.equal(cmds.length, 5);
      assert.deepEqual(cmds[0].phrases, ['キッチンカメラ付けて', 'キッチンカメラ起動']);
      assert.equal(cmds[0].actionType, 'app_start');
      assert.equal(cmds[0].target.kind, 'exe');
      assert.equal(cmds[0].target.processName, 'iVCam');
      assert.equal(cmds[1].target.kind, 'bat');
      assert.equal(cmds[2].target.kind, 'shortcut');
      assert.equal(cmds[3].actionType, 'app_stop');
      assert.equal(cmds[3].target.kind, 'exe');
      assert.equal(cmds[3].target.processName, 'iVCam');
      assert.equal(cmds[4].actionType, 'app_stop');
      assert.equal(cmds[4].target.kind, 'process');
      assert.equal(cmds[4].target.processName, 'notepad');

      const store = createStore({ dataDir: dir, pluginDir: dir, env: {} });
      store.load();

      const imp1 = store.importFromCsvText(csv1, 'initial');
      assert.equal(imp1.ok, true);
      assert.equal(store.getData().commands.length, 5);

      const imp2 = store.importFromCsvText(
        'キッチン カメラ 付けて,start,D:\\Apps\\iVCam\\iVCam.exe\n新しいフレーズ,start,D:\\Apps\\iVCam\\iVCam.exe',
        'reimport'
      );
      assert.equal(imp2.ok, true);
      assert.equal(store.getData().commands.length, 5);
      assert.deepEqual(store.getData().commands[0].phrases, [
        'キッチンカメラ付けて',
        'キッチンカメラ起動',
        '新しいフレーズ',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('findDefaultCsvPath prioritizes SCRIPTS_ROOT and falls back to ancestor search (up to 6 levels), and auto-imports once without modifying source CSV', () => {
    const root = makeTempDir('vac-root-');
    const envRoot = makeTempDir('vac-env-');
    const dataDir = makeTempDir('vac-data-');
    const emptyPluginDir = makeTempDir('vac-public-');
    const emptyDataDir = makeTempDir('vac-public-data-');
    try {
      const ancestorCsv = path.join(root, 'state', 'data', 'app_voice_commands.csv');
      fs.mkdirSync(path.dirname(ancestorCsv), { recursive: true });
      const originalCsv = '\uFEFFキッチンカメラ付けて,start,D:\\Apps\\iVCam\\iVCam.exe\r\n';
      fs.writeFileSync(ancestorCsv, originalCsv, 'utf8');

      // 6 levels deep under root
      const deepPluginDir = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f');
      fs.mkdirSync(deepPluginDir, { recursive: true });
      assert.equal(
        findDefaultCsvPath({ pluginDir: deepPluginDir, env: {} }),
        ancestorCsv
      );

      // 7 levels deep -> beyond 6 levels, should return ''
      const tooDeepDir = path.join(deepPluginDir, 'g');
      fs.mkdirSync(tooDeepDir, { recursive: true });
      assert.equal(findDefaultCsvPath({ pluginDir: tooDeepDir, env: {} }), '');

      // SCRIPTS_ROOT takes priority over ancestor search
      const envCsv = path.join(envRoot, 'state', 'data', 'app_voice_commands.csv');
      fs.mkdirSync(path.dirname(envCsv), { recursive: true });
      fs.writeFileSync(
        envCsv,
        '環境優先,start,D:\\Apps\\EnvApp\\EnvApp.exe\r\n',
        'utf8'
      );
      assert.equal(
        findDefaultCsvPath({
          pluginDir: deepPluginDir,
          env: { SCRIPTS_ROOT: envRoot },
        }),
        envCsv
      );

      // First load auto-imports once and does not modify source CSV
      const store = createStore({
        dataDir,
        pluginDir: deepPluginDir,
        env: {},
      });
      const firstLoad = store.load();
      assert.equal(firstLoad.ok, true);
      assert.equal(firstLoad.autoImported, true);
      assert.equal(store.getData().commands.length, 1);
      assert.deepEqual(store.getData().importedCsvPaths, [ancestorCsv]);
      assert.equal(fs.readFileSync(ancestorCsv, 'utf8'), originalCsv);

      // Modify CSV after first import -> second load must NOT re-import since commands.json exists
      fs.writeFileSync(
        ancestorCsv,
        originalCsv + '追加テスト,start,D:\\Apps\\Other\\Other.exe\r\n',
        'utf8'
      );
      const secondLoad = store.load();
      assert.equal(secondLoad.autoImported, false);
      assert.equal(store.getData().commands.length, 1);

      // Public environment simulation (no CSV found anywhere) -> empty commands []
      const publicStore = createStore({
        dataDir: emptyDataDir,
        pluginDir: emptyPluginDir,
        env: {},
      });
      const pubLoad = publicStore.load();
      assert.equal(pubLoad.ok, true);
      assert.equal(pubLoad.autoImported, false);
      assert.deepEqual(publicStore.getData().commands, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(envRoot, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(emptyPluginDir, { recursive: true, force: true });
      fs.rmSync(emptyDataDir, { recursive: true, force: true });
    }
  });

  it('rejects disallowed URI schemes during CSV import instead of misclassifying them as exe', () => {
    const dir = makeTempDir('vac-uri-csv-');
    try {
      const csv = [
        'ファイルスキーム,start,file:///C:/Windows/win.ini',
        'スクリプトスキーム,start,javascript:alert(1)',
        'FTPスキーム,start,ftp://example.com/resource',
        '安全URL,start,https://example.com/dashboard',
        '通常EXE,start,D:\\Apps\\Tool\\tool.exe',
      ].join('\r\n');

      const parsed = parseAppVoiceCsv(csv);
      const cmds = csvRowsToCommands(parsed.rows);
      assert.equal(cmds[0].target.kind, 'url');
      assert.equal(cmds[1].target.kind, 'url');
      assert.equal(cmds[2].target.kind, 'url');
      assert.equal(cmds[3].target.kind, 'url');
      assert.equal(cmds[4].target.kind, 'exe');

      const store = createStore({ dataDir: dir, pluginDir: dir, env: {} });
      store.load();
      const imp = store.importFromCsvText(csv, 'uri-check');
      assert.equal(imp.ok, true);
      assert.equal(imp.addedCommands, 2);
      assert.equal(imp.warnings.length, 3);
      assert.deepEqual(
        store.getData().commands.map((c) => c.target.path),
        ['https://example.com/dashboard', 'D:\\Apps\\Tool\\tool.exe']
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
