'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { emergencyButtonState } = require('../host/core/engine/emergency-button');
const tray = require('../host/layer1/tray');
const { createCore, resolveCoreDir, PATHS_JS } = require('../host/core/core-bridge');

let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log('ok ' + name);
  } catch (err) {
    failed += 1;
    console.error('FAIL ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'w21-packaging-'));
}

function settingsPath(dir) {
  return path.join(dir, 'data', 'marust', 'app-settings.json');
}

function writerFor(dir) {
  return {
    STATE_DIR: dir,
    atomicWriteJsonSync: function (file, obj) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
    }
  };
}

function fakeImage() {
  return {
    createFromPath: function (file) {
      return { file: file };
    }
  };
}

function FakeTray(image) {
  this.image = image;
  this.menu = null;
  this.tip = '';
  this.destroyed = false;
}

FakeTray.prototype.setContextMenu = function (menu) { this.menu = menu; };
FakeTray.prototype.setToolTip = function (tip) { this.tip = tip; };
FakeTray.prototype.setImage = function (image) { this.image = image; };
FakeTray.prototype.destroy = function () { this.destroyed = true; };

function fakeMenu() {
  return {
    template: null,
    buildFromTemplate: function (template) {
      this.template = template;
      return { template: template };
    }
  };
}

function harness(options) {
  const opts = options || {};
  const menu = fakeMenu();
  const dialogs = [];
  const stops = [];
  const opened = [];
  const browsers = [];
  const quits = [];
  let state = Object.prototype.hasOwnProperty.call(opts, 'state')
    ? opts.state
    : emergencyButtonState([], false);
  const handle = tray.createTray({
    Tray: FakeTray,
    Menu: menu,
    nativeImage: fakeImage(),
    dialog: {
      showMessageBox: function (spec) {
        dialogs.push(spec);
        if (opts.dialog) return opts.dialog(spec, dialogs.length);
        return Promise.resolve({ response: opts.confirm === true ? 0 : 1 });
      }
    },
    shell: {
      openExternal: function (url) {
        browsers.push(url);
        return Promise.resolve();
      }
    },
    getButtonState: function () {
      if (typeof state === 'function') return state();
      return state;
    },
    emergencyStop: function () {
      stops.push(true);
      if (opts.stopGate) return opts.stopGate.then(function () { return { ok: true }; });
      return Promise.resolve({ ok: true });
    },
    openWindow: function () { opened.push(true); },
    quit: function () { quits.push(true); },
    assetsDir: opts.assetsDir || path.join(__dirname, '..', 'assets')
  });
  return {
    handle: handle,
    menu: menu,
    dialogs: dialogs,
    stops: stops,
    opened: opened,
    browsers: browsers,
    quits: quits,
    setState: function (next) { state = next; }
  };
}

function pngSize(buf) {
  assert.strictEqual(buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.strictEqual(buf.slice(12, 16).toString('ascii'), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function writeFakeCore(root, marker) {
  const dir = path.join(root, 'scripts_core', 'js');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'paths.js'), [
    "'use strict';",
    'module.exports = { ROOT_DIR: ' + JSON.stringify(marker) + ', STATE_DIR: ' + JSON.stringify(marker + '/state') + ' };'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'atomic_io.js'), [
    "'use strict';",
    'module.exports = {',
    '  ATOMIC_MARK: ' + JSON.stringify('atomic:' + marker) + ',',
    '  resolveNewestPath: function () { return ' + JSON.stringify('atomic:' + marker) + '; },',
    '  atomicWriteJsonSync: function () {},',
    '  atomicWriteFileSync: function () {}',
    '};'
  ].join('\n'), 'utf8');
  return dir;
}

/** 起点 host から root までが depth + 1 段上になる場所を作る。 */
function fakeAppDir(root, depth) {
  let dir = root;
  for (let i = 0; i < depth; i += 1) dir = path.join(dir, 'up' + i);
  return path.join(dir, 'host');
}

async function main() {
  await test('menu lists open, browser, immediate stop-all, and quit', async () => {
    const box = harness();
    assert.deepStrictEqual(box.handle.labels, [
      'ウィンドウを開く',
      'ブラウザで開く',
      '全部止める',
      '終了'
    ]);
    assert.deepStrictEqual(box.menu.template.map(function (item) { return item.label; }), box.handle.labels);
    await box.handle.click('ウィンドウを開く');
    assert.strictEqual(box.opened.length, 1);
    await box.handle.click('ブラウザで開く');
    assert.deepStrictEqual(box.browsers, [tray.BROWSER_URL]);
    await box.handle.click('終了');
    assert.strictEqual(box.quits.length, 1);
    assert.strictEqual(box.stops.length, 0);
    assert.strictEqual(box.dialogs.length, 0);
  });

  await test('stop-all from the tray stops at once without a dialog', async () => {
    const box = harness();
    const stopped = await box.handle.click('全部止める');
    assert.strictEqual(stopped.ok, true);
    assert.strictEqual(box.stops.length, 1);
    assert.strictEqual(box.dialogs.length, 0);
  });

  await test('a second stop-all click while stopping does not stop twice', async () => {
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    const box = harness({ stopGate: gate });
    const first = box.handle.click('全部止める');
    await new Promise(function (resolve) { setImmediate(resolve); });
    const second = await box.handle.click('全部止める');
    assert.strictEqual(second.error, 'busy');
    release();
    const done = await first;
    assert.strictEqual(done.ok, true);
    assert.strictEqual(box.stops.length, 1);
  });

  await test('tray icon follows emergencyButtonState', async () => {
    assert.strictEqual(tray.trayIconFile(emergencyButtonState([], false)), 'tray-disconnected.png');
    assert.strictEqual(tray.trayIconFile(emergencyButtonState([{ state: 'stopped' }], true)), 'tray-live.png');
    assert.strictEqual(tray.trayIconFile(emergencyButtonState([{ state: 'live' }], true)), 'tray-live.png');
    assert.strictEqual(tray.trayIconFile(emergencyButtonState([{ state: 'connecting' }], true)), 'tray-live.png');
    assert.strictEqual(tray.trayIconFile(emergencyButtonState([{ state: 'reconnecting' }], true)), 'tray-live.png');
    assert.strictEqual(
      tray.trayIconFile(emergencyButtonState([{ state: 'stopped' }, { state: 'live' }], true)),
      'tray-live.png'
    );
    assert.strictEqual(tray.trayTooltip(emergencyButtonState([], false)), '丸スト — OBS 未接続');
    assert.strictEqual(tray.trayTooltip(emergencyButtonState([{ state: 'stopped' }], true)), '丸スト — 配信中 0 件');
    assert.strictEqual(
      tray.trayTooltip(emergencyButtonState([{ state: 'live' }, { state: 'connecting' }], true)),
      '丸スト — 配信中 2 件'
    );

    const box = harness();
    assert.ok(box.handle.tray.image.file.endsWith('tray-disconnected.png'));
    assert.strictEqual(box.handle.tray.tip, '丸スト — OBS 未接続');
    box.setState(emergencyButtonState([{ state: 'live' }], true));
    const live = box.handle.refresh();
    assert.strictEqual(live.icon, 'tray-live.png');
    assert.ok(box.handle.tray.image.file.endsWith('tray-live.png'));
    const again = box.handle.refresh();
    assert.strictEqual(again.icon, 'tray-live.png');
    box.setState(emergencyButtonState([{ state: 'stopped' }], true));
    assert.strictEqual(box.handle.refresh().icon, 'tray-live.png');
    box.setState(function () { throw new Error('down'); });
    assert.strictEqual(box.handle.refresh().icon, 'tray-disconnected.png');
  });

  await test('second launch focuses the existing window and a failed lock stays secondary', async () => {
    const events = {};
    const order = [];
    const win = {
      isMinimized: function () { return true; },
      isDestroyed: function () { return false; },
      restore: function () { order.push('restore'); },
      show: function () { order.push('show'); },
      focus: function () { order.push('focus'); },
      setAlwaysOnTop: function (flag) { order.push(flag ? 'top' : 'drop'); }
    };
    let current = win;
    const shown = [];
    const app = {
      requestSingleInstanceLock: function () { return true; },
      on: function (name, fn) { events[name] = fn; }
    };
    const installed = tray.installSingleInstance(app, {
      getWindow: function () { return current; },
      showWindow: function () { shown.push('show'); }
    });
    assert.strictEqual(installed.primary, true);
    events['second-instance']();
    assert.deepStrictEqual(order, ['restore', 'show', 'focus', 'top', 'drop']);
    assert.strictEqual(shown.length, 0);

    current = null;
    events['second-instance']();
    assert.deepStrictEqual(shown, ['show']);

    current = { isDestroyed: function () { return true; }, show: function () { order.push('dead'); } };
    events['second-instance']();
    assert.deepStrictEqual(shown, ['show', 'show']);
    assert.ok(order.indexOf('dead') === -1);

    assert.throws(function () {
      tray.installSingleInstance({
        requestSingleInstanceLock: function () { return true; }
      }, {});
    }, /app\.on/);

    const quiet = {
      requestSingleInstanceLock: function () { return true; },
      on: function (name, fn) { events.quiet = fn; }
    };
    tray.installSingleInstance(quiet, {
      getWindow: function () { return null; },
      showWindow: function () { throw new Error('boom'); }
    });
    events.quiet();

    let listened = false;
    const secondary = tray.installSingleInstance({
      requestSingleInstanceLock: function () { return false; },
      on: function () { listened = true; }
    }, {});
    assert.strictEqual(secondary.primary, false);
    assert.strictEqual(listened, false);
  });

  await test('openAtLogin defaults off and round-trips only a real boolean', async () => {
    const dir = tempDir();
    try {
      const file = settingsPath(dir);
      assert.deepStrictEqual(tray.readAppSettings({ STATE_DIR: dir }), { openAtLogin: false });
      assert.strictEqual(fs.existsSync(file), false);
      assert.throws(function () { tray.readAppSettings({}); }, /STATE_DIR/);
      assert.throws(function () {
        tray.writeAppSettings({ STATE_DIR: dir }, { openAtLogin: true });
      }, /atomicWriteJsonSync/);

      const store = writerFor(dir);
      assert.deepStrictEqual(tray.writeAppSettings(store, { openAtLogin: true }), { openAtLogin: true });
      assert.strictEqual(file, settingsPath(dir));
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { openAtLogin: true });
      assert.strictEqual(tray.readAppSettings(store).openAtLogin, true);

      fs.writeFileSync(file, JSON.stringify({ openAtLogin: true, note: 'keep' }), 'utf8');
      tray.writeAppSettings(store, { openAtLogin: 'yes' });
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { openAtLogin: false, note: 'keep' });
      assert.strictEqual(tray.readAppSettings(store).openAtLogin, false);

      fs.writeFileSync(file, '{', 'utf8');
      assert.strictEqual(tray.readAppSettings(store).openAtLogin, false);
      fs.writeFileSync(file, '[]', 'utf8');
      assert.strictEqual(tray.readAppSettings(store).openAtLogin, false);
      fs.writeFileSync(file, '{"openAtLogin":1}', 'utf8');
      assert.strictEqual(tray.readAppSettings(store).openAtLogin, false);
      fs.writeFileSync(file, ' '.repeat(70 * 1024), 'utf8');
      assert.strictEqual(tray.readAppSettings(store).openAtLogin, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('login item settings stay off unless openAtLogin is true', async () => {
    const seen = [];
    const unpackaged = tray.applyOpenAtLogin({
      isPackaged: false,
      execPath: 'C:\\electron\\electron.exe',
      getAppPath: function () { return 'C:\\app'; },
      setLoginItemSettings: function (options) { seen.push(options); }
    }, false);
    assert.deepStrictEqual(unpackaged, {
      openAtLogin: false,
      path: 'C:\\electron\\electron.exe',
      args: ['C:\\app']
    });
    assert.deepStrictEqual(seen[0], unpackaged);

    const quoted = tray.loginItemOptions({
      packaged: false,
      execPath: 'C:\\electron\\electron.exe',
      appPath: 'C:\\Program Files\\marust'
    }, true);
    assert.deepStrictEqual(quoted.args, ['"C:\\Program Files\\marust"']);
    assert.strictEqual(quoted.openAtLogin, true);

    const packaged = [];
    const enabled = tray.applyOpenAtLogin({
      isPackaged: true,
      execPath: 'C:\\marust\\marust.exe',
      getAppPath: function () { return 'C:\\marust\\resources\\app'; },
      setLoginItemSettings: function (options) { packaged.push(options); }
    }, true);
    assert.deepStrictEqual(enabled, { openAtLogin: true });
    assert.deepStrictEqual(packaged, [{ openAtLogin: true }]);
  });

  await test('package.json build ignores test and docs and ships the declared version', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.strictEqual(pkg.name, 'marust');
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'));
    assert.strictEqual(lock.version, pkg.version);
    assert.strictEqual(lock.packages[''].version, pkg.version);
    Object.entries(lock.packages).forEach(function (pair) {
      const entry = pair[1];
      if (entry.resolved && entry.resolved.startsWith('https://registry.npmjs.org/')) {
        assert.ok(entry.resolved.endsWith('-' + entry.version + '.tgz'), 'dependency version matches tarball: ' + pair[0]);
      }
    });
    const build = pkg.scripts.build;
    assert.ok(build.indexOf('electron-packager') !== -1);
    assert.ok(build.indexOf('--out=dist') !== -1);
    assert.ok(build.indexOf('--executable-name=marust') !== -1);
    assert.ok(build.indexOf('--platform=win32') !== -1);
    assert.ok(build.indexOf('--arch=x64') !== -1);
    assert.ok(build.split(/\s+/).includes('--app-version=' + pkg.version));
    assert.ok(build.indexOf('--icon=assets/icon.ico') !== -1);
    const ignores = [];
    const pattern = /--ignore=(\S+)/g;
    let match;
    while ((match = pattern.exec(build))) ignores.push(match[1]);
    assert.ok(ignores.some(function (item) { return item.indexOf('test') !== -1; }));
    assert.ok(ignores.some(function (item) { return item.indexOf('docs') !== -1; }));
    assert.ok(ignores.some(function (item) { return item.indexOf('dev-state') !== -1; }));
    assert.ok(ignores.some(function (item) { return item.indexOf('.git') !== -1; }));
    assert.ok(ignores.every(function (item) {
      return (item.indexOf('plugins') === -1 || item === '/plugins-author' || item === '/dist-plugins' || item === '"^/plugins$"' || item === '"^/plugins/"') && item.indexOf('cli') === -1
        && item.indexOf('mcp') === -1 && item.indexOf('/ui') === -1;
    }));
    assert.ok(pkg.scripts.test.indexOf('test/run-all.js') !== -1);
    assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'host/layer1/tray.js')));
    assert.ok(pkg.scripts.check.indexOf('node test/check-syntax.js') === 0 && fs.existsSync(path.join(__dirname, '..', 'test/w21-packaging.test.js')));
  });

  await test('icon files are a real ico and small state pngs', async () => {
    const assets = path.join(__dirname, '..', 'assets');
    const ico = fs.readFileSync(path.join(assets, 'icon.ico'));
    assert.strictEqual(ico.readUInt16LE(0), 0);
    assert.strictEqual(ico.readUInt16LE(2), 1);
    const count = ico.readUInt16LE(4);
    assert.ok(count >= 4);
    const pngs = {
      'tray-live.png': 'blue',
      'tray-stopped.png': 'red',
      'tray-disconnected.png': 'gray'
    };
    const names = Object.keys(pngs);
    for (let i = 0; i < names.length; i += 1) {
      const size = pngSize(fs.readFileSync(path.join(assets, names[i])));
      assert.strictEqual(size.width, 32);
      assert.strictEqual(size.height, 32);
      assert.strictEqual(tray.TRAY_ICONS[pngs[names[i]]], names[i]);
    }
  });

  await test('scripts_core is found 3, 4, and 5 folders up, and not 10', async () => {
    const root = tempDir();
    try {
      const core = writeFakeCore(root, 'walk-root');
      for (const depth of [2, 3, 4]) {
        const startDir = fakeAppDir(root, depth);
        fs.mkdirSync(startDir, { recursive: true });
        const found = resolveCoreDir({ startDir: startDir, envRoot: null });
        assert.strictEqual(found.dir, core, depth + ' 段のとき');
        assert.strictEqual(found.source, 'parent');
        assert.strictEqual(found.tried[found.tried.length - 1], core, '見つけたらそこで止める');
        const built = createCore({ startDir: startDir, envRoot: null });
        assert.strictEqual(built.ROOT_DIR, 'walk-root');
        assert.strictEqual(built.STATE_DIR, 'walk-root/state');
        assert.strictEqual(built.resolveNewestPath(), 'atomic:walk-root', 'atomic_io も同じフォルダから読む');
      }
      const tooDeep = fakeAppDir(root, 9);
      fs.mkdirSync(tooDeep, { recursive: true });
      assert.throws(function () {
        resolveCoreDir({ startDir: tooDeep, envRoot: null });
      }, /MARUST_SCRIPTS_ROOT/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('MARUST_SCRIPTS_ROOT wins over the parent walk-up', async () => {
    const envRoot = tempDir();
    const walkRoot = tempDir();
    const previous = process.env.MARUST_SCRIPTS_ROOT;
    try {
      const envCore = writeFakeCore(envRoot, 'env-root');
      writeFakeCore(walkRoot, 'walk-root');
      const startDir = fakeAppDir(walkRoot, 3);
      fs.mkdirSync(startDir, { recursive: true });

      const found = resolveCoreDir({ startDir: startDir, envRoot: envRoot });
      assert.strictEqual(found.dir, envCore);
      assert.strictEqual(found.source, 'env');
      const built = createCore({ startDir: startDir, envRoot: envRoot });
      assert.strictEqual(built.ROOT_DIR, 'env-root');
      assert.strictEqual(built.resolveNewestPath(), 'atomic:env-root');

      process.env.MARUST_SCRIPTS_ROOT = envRoot;
      assert.strictEqual(resolveCoreDir({ startDir: startDir }).dir, envCore, '環境変数は既定で見る');
      assert.throws(function () {
        resolveCoreDir({ startDir: startDir, envRoot: path.join(walkRoot, 'missing') });
      }, /MARUST_SCRIPTS_ROOT/, '指定が違うときは黙って別の scripts_core を使わない');
    } finally {
      if (previous === undefined) delete process.env.MARUST_SCRIPTS_ROOT;
      else process.env.MARUST_SCRIPTS_ROOT = previous;
      fs.rmSync(envRoot, { recursive: true, force: true });
      fs.rmSync(walkRoot, { recursive: true, force: true });
    }
  });

  await test('a missing scripts_core is reported by resolveCoreDir with a message that names MARUST_SCRIPTS_ROOT', async () => {
    const root = tempDir();
    try {
      const startDir = fakeAppDir(root, 5);
      fs.mkdirSync(startDir, { recursive: true });
      assert.throws(function () {
        resolveCoreDir({ startDir: startDir, envRoot: null });
      }, function (err) {
        assert.ok(err.message.indexOf('MARUST_SCRIPTS_ROOT') !== -1, err.message);
        assert.ok(err.message.indexOf(path.join('scripts_core', 'js', 'paths.js')) !== -1, err.message);
        assert.ok(err.message.indexOf(startDir) !== -1, '探した場所を書く');
        return true;
      });
      // R10: 見つからなくても createCore は止まらず、丸スト自身の保存場所（paths-local.js）に切り替わる。
      // MARUST_SCRIPTS_ROOT を明示して間違えたときだけ止まる（test/r10-local-core.test.js）。
      const local = createCore({ startDir: startDir, envRoot: null, local: { env: { MARUST_STATE: path.join(root, 'state') } } });
      assert.strictEqual(local.via, 'local');
      assert.throws(function () {
        createCore({ startDir: startDir, envRoot: root });
      }, /MARUST_SCRIPTS_ROOT/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('the source checkout still resolves to the same scripts_core', async () => {
    const repoRoot = path.join(__dirname, '..', '..', '..');
    const legacy = path.join(repoRoot, 'scripts_core', 'js', 'paths.js');
    assert.strictEqual(PATHS_JS, legacy);
    assert.ok(fs.existsSync(PATHS_JS));
    const found = resolveCoreDir({ startDir: path.join(__dirname, '..', 'host'), envRoot: null });
    assert.strictEqual(found.dir, path.dirname(legacy));
    assert.strictEqual(found.source, 'parent');
    const built = createCore();
    assert.strictEqual(built.ROOT_DIR, repoRoot);
    const expectedState = process.env.SCRIPTS_STATE
      ? path.resolve(process.env.SCRIPTS_STATE)
      : path.join(repoRoot, 'state');
    assert.strictEqual(built.STATE_DIR, expectedState);
    assert.strictEqual(typeof built.atomicWriteJsonSync, 'function');
  });

  if (failed > 0) {
    console.error('FAILED ' + failed);
    process.exit(1);
  }
  console.log('w21-packaging ok');
}

main().catch(function (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
