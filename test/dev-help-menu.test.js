'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const menubar = fs.readFileSync(path.join(ROOT, 'plugins', 'ui-standard', 'shell', 'menubar.js'), 'utf8');
const host = fs.readFileSync(path.join(ROOT, 'ui', 'plugin-host.js'), 'utf8');
const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'dev-shadow', 'manifest.json'), 'utf8'));
const session = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'session', 'manifest.json'), 'utf8'));

assert.ok(host.includes('where: m.where === \'help\' ? \'help\' : \'tools\''), 'plugin menu keeps help/tools destination');
assert.ok(menubar.includes("listMenu().filter(function (item) { return item.where !== 'help'; })"), 'tools excludes help-only developer menu');
assert.ok(menubar.includes("listMenu().filter(function (item) { return item.where === 'help'; })"), 'help includes developer menu');
assert.ok(menubar.includes('配信の経過時間') && menubar.includes("'配信の経過時間'"), 'elapsed time is classified as development feature');
assert.deepStrictEqual(dev.ui.menu.map((x) => x.where), ['help', 'help']);
assert.strictEqual(session.panels[0].menu, undefined, 'session remains a development-feature bucket item');
console.log('[marust] developer help menu tests passed');
