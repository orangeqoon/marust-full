'use strict';

const DEFAULT_AI_LINK_SETTINGS = Object.freeze({
  enabled: true,
  sourceName: 'AI返答',
  pluginUrl: 'http://127.0.0.1:11180/api/plugins/com.orangeqoon.ai-reply',
  checkIntervalSec: 15,
  offWhenObsExits: true,
  maxDepth: 3,
  httpTimeoutSec: 3,
});

function decideVisibility(found) {
  if (!Array.isArray(found) || found.length === 0) {
    return { want: false, representative: null };
  }
  const active = found.find((f) => f && f.itemEnabled && f.parentsEnabled);
  return active
    ? { want: true, representative: active }
    : { want: false, representative: found[0] };
}

function readPluginEnabled(json) {
  const cfg = json && json.response && json.response.config;
  if (!cfg || typeof cfg.enabled !== 'boolean') {
    return null;
  }
  return cfg.enabled;
}

function createAiLink(opts = {}) {
  const inspectSourceFn = opts.inspectSource;
  const fetchFn = opts.fetch || globalThis.fetch;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};

  let cfg = { ...DEFAULT_AI_LINK_SETTINGS, ...(opts.config || {}) };
  let lastScene = null;
  let lastWant = null;
  let pending = false;
  let failCount = 0;
  let everConnectedObs = false;
  let state = {
    enabled: cfg.enabled,
    sourceName: cfg.sourceName,
    scene: null,
    hasSource: null,
    visible: null,
    want: null,
    pluginEnabled: null,
    lastAction: null,
    error: null,
    checkedAt: null,
  };

  async function requestJson(url, method, body) {
    if (typeof fetchFn !== 'function') {
      throw new Error('fetch-unavailable');
    }
    const controller = new AbortController();
    const timeoutMs = Math.max(500, Math.round((cfg.httpTimeoutSec || 3) * 1000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const init = {
        method,
        signal: controller.signal,
      };
      if (body !== undefined) {
        init.headers = { 'Content-Type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const res = await fetchFn(url, init);
      if (!res || res.ok === false) {
        throw new Error(`http-${res ? res.status : 'error'}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function setPlugin(want, reason) {
    state.want = want;
    state.checkedAt = new Date().toISOString();
    const word = want ? 'ON' : 'OFF';
    try {
      const getJson = await requestJson(cfg.pluginUrl, 'GET');
      let cur = readPluginEnabled(getJson);
      if (cur === null) {
        throw new Error('missing-enabled-field');
      }
      let action;
      if (cur === want) {
        action = `AI返答はすでに ${word}（送信なし）`;
      } else {
        const postJson = await requestJson(cfg.pluginUrl, 'POST', { enabled: want });
        const nextVal = readPluginEnabled(postJson);
        if (nextVal !== want) {
          throw new Error(`enabled-mismatch:${String(nextVal)}`);
        }
        cur = nextVal;
        action = `AI返答を ${word} にしました`;
      }
      pending = false;
      failCount = 0;
      state.pluginEnabled = cur;
      state.lastAction = action;
      state.error = null;
      logger('info', `🤖 ${reason} → ${action}`);
      return { ok: true, want, pluginEnabled: cur, action };
    } catch (err) {
      const msg = (err && err.message) || 'ai-plugin-unreachable';
      pending = true;
      failCount += 1;
      state.error = msg;
      if (failCount === 1 || failCount === 2 || failCount % 20 === 0) {
        logger('warn', `⚠️ わんコメ AI返答連動エラー: ${msg}`);
      }
      return { ok: false, error: msg };
    }
  }

  async function evaluate(obsCfg, reason = 'poll', force = false) {
    if (!cfg.enabled) {
      return { ok: true, skipped: 'disabled' };
    }
    if (typeof inspectSourceFn !== 'function') {
      return { ok: false, error: 'inspect-unavailable' };
    }
    const inspected = await inspectSourceFn(obsCfg, cfg.sourceName, cfg.maxDepth);
    if (!inspected || !inspected.ok) {
      const err = (inspected && inspected.error) || 'obs-unreachable';
      if (everConnectedObs && cfg.offWhenObsExits) {
        everConnectedObs = false;
        lastScene = null;
        lastWant = null;
        state.scene = null;
        state.hasSource = null;
        state.visible = null;
        return setPlugin(false, `OBS 切断 (${err}) → OFF`);
      }
      return { ok: false, error: err };
    }

    everConnectedObs = true;
    const scene = inspected.scene;
    const found = Array.isArray(inspected.found) ? inspected.found : [];
    const { want, representative } = decideVisibility(found);
    const hasSource = found.length > 0;
    const visible = Boolean(
      representative && representative.itemEnabled && representative.parentsEnabled
    );

    state.scene = scene;
    state.hasSource = hasSource;
    state.visible = hasSource ? visible : null;

    if (!force && !pending && scene === lastScene && lastWant === want) {
      return { ok: true, unchanged: true, scene, want };
    }

    const res = await setPlugin(
      want,
      `番組シーン「${scene}」(${reason}): ${cfg.sourceName}=${want ? '表示' : '非表示'}`
    );
    if (res.ok) {
      lastScene = scene;
      lastWant = want;
    }
    return res;
  }

  function configure(next = {}) {
    cfg = {
      ...cfg,
      ...(next && typeof next === 'object' ? next : {}),
    };
    state.enabled = Boolean(cfg.enabled);
    state.sourceName = cfg.sourceName;
  }

  function getState() {
    return { ...state, config: { ...cfg } };
  }

  return {
    evaluate,
    configure,
    getState,
  };
}

module.exports = {
  DEFAULT_AI_LINK_SETTINGS,
  decideVisibility,
  readPluginEnabled,
  createAiLink,
};
