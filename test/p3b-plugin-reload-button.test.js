'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const panel = read('plugins/ui-standard/shell/panels/plugin-manager.js');
const html = read('plugins/ui-standard/shell/template.html');
const STR = require('../plugins/ui-standard/shell/strings');

assert.ok(html.includes('id="plugin-manager-reload"'), 'reload button mount exists');
assert.ok(panel.includes("call('plugins.reloadAll', {})"), 'reload button calls the all-plugin API');
assert.ok(panel.includes('pluginManagerReloadAll'), 'reload button uses a localized label');
assert.ok(panel.includes("'data-plugin-reload': 'all'"), 'reload button has a visual test hook');
assert.ok(typeof STR.pluginManagerReloadDone === 'function');
assert.ok(STR.pluginManagerReloadDone(3, 1, 0).includes('3 個'));
console.log('[p3b] plugin reload button tests passed');
