'use strict';

const { createModeSource } = require('../../host/layer1/mode-source');
const { createModeResolver } = require('../../plugins-author/author-modes/resolver');

function authorModeSource(core, options) {
  const source = createModeSource();
  const readFanout = options && typeof options.readMode === 'function' ? options.readMode : undefined;
  const resolver = createModeResolver({ core, readFanout });
  source.set(resolver);
  return source;
}

module.exports = { authorModeSource };
