'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const menu = read('plugins/ui-standard/shell/menubar.js');

assert.ok(menu.includes("uiLevel === 'standard' && row.menu && row.menu.key === 'signal'"), '回線の見張りは中級だけ表示メニューから除外する');
assert.ok(menu.includes("uiLevel === 'advanced' && row.pluginId === 'notify-discord'"), '上級の表示からDiscord通知を除外する');
assert.ok(menu.includes("uiLevel === 'advanced') pluginMenu = pluginMenu.filter(function (item) { return item.pluginId !== 'ai-connect';"), '上級のツールからAI接続を除外する');
assert.ok(menu.includes("cat.ids.filter(function (id) { return id !== 'home'; })"), 'ホームを個別一覧に重複表示しない');
console.log('[w64] view menu and home duplication tests passed');
