'use strict';

/**
 * ポップアウトに必要な本体/UI資産が、配布用 full 版へ同じ内容で入っていることを確認する。
 * ソースだけ更新されて配布物が古いままになると、ポップアウトだけ機能・表示が変わるため、
 * ビルド後の回帰検知として固定する。
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST_ROOT = process.env.MARUST_TEST_DIST || path.join(ROOT, 'dist', 'marust-win32-x64');
const DIST_APP = path.join(DIST_ROOT, 'resources', 'app');
const DIST_PLUGINS = path.join(DIST_ROOT, 'plugins');

const FILES = [
  'electron-main.js',
  'node_modules/dockview/dist/dockview.js',
  'ui/plugin-host.js',
  'ui/popout.html',
  'ui/popout-bridge.js',
  'ui/popout-preload.js',
  'plugins/ui-standard/shell/core/dock.js',
  'plugins/ui-standard/shell/hub.css',
  'plugins/ui-standard/manifest.json'
];


const shell = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/ui-standard/manifest.json'), 'utf8'));
for (const file of shell.shell.scripts) FILES.push('plugins/ui-standard/shell/' + file);
for (const row of require('../cli/panel-inventory').inventory(ROOT)) {
  if (row.source !== 'plugins' && row.source !== 'plugins/sites') continue;
  function collectUi(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) collectUi(file);
      else if (/\.(html|js|css|svg|json)$/.test(item.name)) FILES.push(path.relative(ROOT, file).split(path.sep).join('/'));
    }
  }
  collectUi(path.dirname(row.html));
  FILES.push(path.relative(ROOT, row.manifest).split(path.sep).join('/'));
  FILES.push(path.relative(ROOT, row.html).split(path.sep).join('/'));
  FILES.push(path.relative(ROOT, path.join(path.dirname(row.html), 'panel-state.js')).split(path.sep).join('/'));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function packagedPath(relative) {
  return relative.startsWith('plugins/')
    ? path.join(DIST_PLUGINS, relative.slice('plugins/'.length))
    : path.join(DIST_APP, relative);
}

for (const relative of new Set(FILES)) {
  const source = path.join(ROOT, relative);
  const packaged = packagedPath(relative);
  assert.ok(fs.existsSync(source), `source asset missing: ${relative}`);
  assert.ok(fs.existsSync(packaged), `packaged asset missing: ${relative}`);
  assert.strictEqual(
    sha256(source),
    sha256(packaged),
    `packaged popout asset is stale: ${relative}`
  );
}

console.log(`[marust] popout runtime parity passed (${FILES.length} files)`);
