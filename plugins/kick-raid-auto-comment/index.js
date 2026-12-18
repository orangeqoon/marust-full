'use strict';

const {
  createStore,
  formatHostMessage,
} = require('./lib/store');
const { createKickRealtimeClient } = require('./lib/realtime');
const {
  resolveGroqApiKey,
  fetchKickRaiderProfile,
  generateHostShoutout,
} = require('./lib/ai');

function createPlugin(options = {}) {
  let ctx = null;
  let store = null;
  let realtime = null;
  let settings = null;
  let started = false;
  let destroyed = false;
  let lastSentAt = 0;
  let lastResult = null;
  let realtimeStatus = {
    state: 'disconnected',
    lastError: '',
    channelSlug: '',
    channelId: '',
    chatroomId: '',
  };
  const seenHosts = new Set();
  const seenOrder = [];
  const history = [];

  function log(level, message) {
    if (ctx && ctx.logger && typeof ctx.logger[level] === 'function') {
      ctx.logger[level](message);
    }
  }

  function rememberHost(id) {
    if (!id) return;
    seenHosts.add(id);
    seenOrder.push(id);
    while (seenOrder.length > 200) {
      seenHosts.delete(seenOrder.shift());
    }
  }

  function pushHistory(entry) {
    history.unshift(entry);
    while (history.length > 20) history.pop();
  }

  function emitState() {
    if (ctx && ctx.events && typeof ctx.events.emit === 'function') {
      ctx.events.emit('stateChanged', getState());
    }
  }

  function ensureReady(nextCtx) {
    if (nextCtx) ctx = nextCtx;
    if (!ctx) return false;
    if (!store) {
      store = createStore(ctx.dataDir || '.');
      settings = store.load();
    }
    if (!realtime) {
      realtime = createKickRealtimeClient({
        secrets: ctx.secrets,
        logger: ctx.logger,
        fetchImpl: options.fetchImpl,
        fetchChannelV2: options.fetchChannelV2,
        WebSocketImpl: options.WebSocketImpl,
        getSlugOverride: () => (settings ? settings.channelSlug : ''),
        onHost: handleIncomingHost,
        onStatus: (status) => {
          realtimeStatus = { ...status };
          emitState();
        },
      });
    }
    return true;
  }

  function getState() {
    return {
      ok: true,
      settings: settings ? { ...settings } : {},
      aiConfigured: Boolean(resolveGroqApiKey()),
      realtime: { ...realtimeStatus },
      lastResult: lastResult ? { ...lastResult } : null,
      history: history.slice(),
    };
  }

  async function buildCommentText(host) {
    if (settings && settings.useAi && resolveGroqApiKey()) {
      const profile = await fetchKickRaiderProfile({
        fromLogin: host.fromLogin,
        secrets: ctx.secrets,
        fetchImpl: options.fetchImpl,
        fetchChannelV2: options.fetchChannelV2,
      });
      const aiText = await generateHostShoutout({
        host,
        profile,
        fetchImpl: options.fetchImpl,
      });
      if (aiText) {
        return { text: aiText, usedAi: true, profile };
      }
    }
    return {
      text: formatHostMessage(settings ? settings.template : '', host),
      usedAi: false,
      profile: null,
    };
  }

  async function sendHostComment(host, sendOpts = {}) {
    if (!ensureReady()) return { ok: false, error: 'not-loaded' };
    const dryRun = Boolean(sendOpts.dryRun);
    const built = await buildCommentText(host);
    const text = built.text;
    const entry = {
      at: new Date().toISOString(),
      fromLogin: host.fromLogin,
      fromName: host.fromName,
      viewers: host.viewers,
      text,
      usedAi: built.usedAi,
      dryRun,
      ok: false,
      error: '',
    };

    if (dryRun) {
      entry.ok = true;
      lastResult = entry;
      pushHistory(entry);
      emitState();
      return { ok: true, dryRun: true, text, usedAi: built.usedAi, profile: built.profile };
    }

    try {
      const res = await ctx.peers.run(
        'sink-kick',
        'sendComment',
        [
          { text, site: 'kick', account: '' },
          { clientId: `plugin:${ctx.id || 'kick-raid-auto-comment'}`, dryRun: false },
        ],
        { queue: 'fanout' }
      );
      if (!res) {
        entry.ok = false;
        entry.error = 'no-response';
      } else if (res.result === 'skip' || res.result === 'timeout' || res.result === 'error') {
        entry.ok = false;
        entry.error = res.message || res.result;
      } else {
        const val = res.value && typeof res.value === 'object' ? res.value : res;
        entry.ok = val.ok === true;
        entry.error = val.error ? String(val.error) : '';
      }
      if (entry.ok) lastSentAt = Date.now();
    } catch (err) {
      entry.ok = false;
      entry.error = err && err.message ? err.message : 'sendComment failed';
    }

    lastResult = entry;
    pushHistory(entry);
    emitState();
    return entry;
  }

  async function handleIncomingHost(host) {
    if (!ensureReady()) return { ok: false, skipped: 'not-loaded' };
    if (!host || !host.fromLogin) return { ok: false, skipped: 'invalid' };
    if (host.id && seenHosts.has(host.id)) return { ok: true, skipped: 'duplicate' };
    rememberHost(host.id);

    if (!settings.enabled) return { ok: true, skipped: 'disabled' };
    if (host.viewers < settings.minViewers) return { ok: true, skipped: 'min-viewers' };

    const now = Date.now();
    if (settings.cooldownSec > 0 && now - lastSentAt < settings.cooldownSec * 1000) {
      return { ok: true, skipped: 'cooldown' };
    }

    log('info', `kick host received from ${host.fromLogin} (${host.viewers} viewers)`);
    return sendHostComment(host, { dryRun: false });
  }

  const actions = {
    async getState() {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      return getState();
    },
    async saveSettings(input) {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      const prevSlug = settings.channelSlug;
      settings = store.save(input);
      emitState();
      if (settings.channelSlug !== prevSlug && started && options.autoConnect !== false) {
        realtime.reconnect();
      }
      return getState();
    },
    async toggleEnabled(input) {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      const nextEnabled = input && typeof input.enabled === 'boolean' ? input.enabled : !settings.enabled;
      settings = store.save({ enabled: nextEnabled });
      emitState();
      return getState();
    },
    async reconnect() {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      realtime.reconnect();
      return getState();
    },
    async testHostComment(input) {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      const payload = input && typeof input === 'object' ? input : {};
      const login = String(payload.login || 'orangeqoon').trim().toLowerCase().replace(/^@/, '');
      const host = {
        id: `test:${Date.now()}`,
        fromLogin: login,
        fromName: String(payload.name || login).trim(),
        viewers: Number.isFinite(Number(payload.viewers)) ? Number(payload.viewers) : 12,
      };
      return sendHostComment(host, { dryRun: payload.dryRun !== false });
    },
  };

  return {
    load(nextCtx) {
      destroyed = false;
      ensureReady(nextCtx);
    },
    start() {
      if (!ensureReady()) return;
      started = true;
      if (options.autoConnect !== false) {
        realtime.start();
      }
    },
    stop() {
      started = false;
      if (realtime) realtime.stop();
    },
    destroy() {
      started = false;
      destroyed = true;
      if (realtime) realtime.stop();
      realtime = null;
      store = null;
      ctx = null;
    },
    actions,
    health() {
      return { ok: !destroyed, started, realtime: realtime ? realtime.getStatus() : { state: 'idle' } };
    },
    handleIncomingHost,
  };
}

const defaultInstance = createPlugin();

module.exports = {
  ...defaultInstance,
  createPlugin,
};
