'use strict';

const { createGcal } = require('./index');
const { withCalendarErrors, calendarErrorHint } = require('./lib/calendar-errors');

// 既存の依存注入口を使う。Googleへの要求数・認証・キュー処理は変更しない。
function createRuntime(deps) {
  const options = Object.assign({}, deps);
  const fetchImpl = options.fetch || function (url, init) { return global.fetch(url, init); };
  options.fetch = withCalendarErrors(fetchImpl);
  const plugin = createGcal(options);
  if (!plugin || !plugin.actions || typeof plugin.actions.getStatus !== 'function') return plugin;
  const actions = plugin.actions;
  plugin.actions = Object.assign({}, actions, {
    getStatus(params, passed) {
      const result = actions.getStatus.call(plugin, params, passed);
      if (!result || typeof result !== 'object' || result.ok !== true) return result;
      const hint = calendarErrorHint(result.lastError);
      return Object.assign({}, result, { errorHint: hint });
    }
  });
  return plugin;
}

module.exports = createRuntime();
module.exports.createGcal = createRuntime;
