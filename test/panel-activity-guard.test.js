'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const files = [
  'plugins/session/ui/panel.js',
  'plugins/ai-connect/ui/panel.js',
  'plugins/notify-discord/ui/panel.js',
  'plugins/kukulu-port/ui/panel.js',
  'plugins/sites/fc2/ui/panel.js',
  'plugins/sites/rumble/ui/panel.js',
  'plugins/sites/picarto/ui/panel.js',
  'plugins/sites/kukulu/ui/panel.js',
  'plugins/sites/niconico/ui/panel.js',
  'plugins/sites/soop/ui/panel.js',
  'plugins/sites/twitcasting/ui/panel.js',
  'plugins/dev-shadow/ui/plugins.js',
  'plugins/dev-shadow/ui/modes.js',
  'plugins/comment-send/ui/panel.js',
  'plugins/bulk-title/ui/panel.js',
  'plugins/sites/fc2/ui/panel-sink.js',
  'plugins/sites/kukulu/ui/panel-sink.js',
  'plugins/sites/picarto/ui/panel-sink.js',
  'plugins/sites/niconico/ui/panel-sink.js',
  'plugins/sites/twitcasting/ui/panel-sink.js'
  ,'plugins/sites/youtube/ui/panel-slot.js'
  ,'plugins/sites/niconico/ui/panel-slot.js'
  ,'plugins/sites/rumble/ui/panel-slot.js'
];

for (const rel of files) {
  const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  assert.match(source, /marust:panel-activity/, rel + ' must consume panel activity');
  assert.match(source, /panelActive\s*=\s*msg\.active !== false/, rel + ' must track inactive state');
  assert.match(source, /if \(panelActive\)/, rel + ' must guard polling');
}

console.log('panel activity guards: high-frequency panels PASS');
