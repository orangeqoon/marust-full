'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const home = read('plugins/ui-standard/shell/panels/home.js');
const sites = read('plugins/ui-standard/shell/panels/sites.js');

assert.ok(home.includes('var skipModeRefreshId ='), 'ホームは送信オフの再取得を抑える状態を持つ');
assert.ok(home.includes('if (!want) skipModeRefreshId = id;'), 'ホームの送信オフで対象を記録する');
assert.ok(home.includes('paintSites(); paintTitlePluginBar();'), 'ホームは送信オフを局所反映する');
assert.ok(sites.includes('var skipSendRefreshId ='), 'サイト一覧は送信オフの再取得を抑える状態を持つ');
assert.ok(sites.includes('if (!want) skipSendRefreshId = id;'), 'サイト一覧の送信オフで対象を記録する');
assert.ok(sites.includes('if (want) refresh({ modesOnly: true });'), 'サイト一覧の送信オンもモードだけを再取得する');
console.log('[w65] title send-off fast path tests passed');
