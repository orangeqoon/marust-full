'use strict';

const { createStore, formatRaidMessage } = require('./lib/store');
const { createEventSubClient } = require('./lib/eventsub');
const { fetchRaiderProfile, generateGroqShoutout, resolveGroqApiKey } = require('./lib/ai');

const DEFAULT_MAX_LOGS = 50;
const UPDATED_TOPIC = 'raidAutoComment.updated';

/**
 * Create a raid-auto-comment Marust v2 plugin instance.
 * @param {{ store?: object, eventSub?: object, now?: () => number, maxLogs?: number, fetch?: Function, WebSocket?: Function }} [opts]
 */
function createPlugin(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxLogs = Number.isInteger(options.maxLogs) && options.maxLogs >= 1 ? options.maxLogs : DEFAULT_MAX_LOGS;

  let ctx = null;
  let store = null;
  let eventSub = null;
  let started = false;
  let destroyed = false;
  let logs = [];
  let logSeq = 0;
  const recentMessageIds = new Map();
  const seenOfflineIds = new Set();
  const lastRaiderAt = new Map();

  function currentMode() {
    if (!ctx || typeof ctx.mode !== 'function') return 'legacy';
    try {
      const m = ctx.mode();
      return m === 'live' || m === 'shadow' || m === 'legacy' ? m : 'legacy';
    } catch (_) {
      return 'legacy';
    }
  }

  function logHost(level, message) {
    if (ctx && typeof ctx.logger === 'function') {
      try {
        ctx.logger(level, String(message || ''));
      } catch (_) {}
    }
  }

  function publishUpdated(kind) {
    if (ctx && ctx.bus && typeof ctx.bus.publish === 'function') {
      try {
        ctx.bus.publish(UPDATED_TOPIC, { kind: kind || 'state', at: new Date(nowFn()).toISOString() });
      } catch (_) {}
    }
  }

  function pushLog(entry) {
    logSeq += 1;
    logs.unshift({
      seq: logSeq,
      at: new Date(nowFn()).toISOString(),
      ...entry,
    });
    if (logs.length > maxLogs) {
      logs.length = maxLogs;
    }
  }

  function pruneMaps(nowMs) {
    for (const [k, ts] of recentMessageIds.entries()) {
      if (nowMs - ts > 600000) recentMessageIds.delete(k);
    }
    for (const [k, ts] of lastRaiderAt.entries()) {
      if (nowMs - ts > 3600000) lastRaiderAt.delete(k);
    }
  }

  function getSettingsSafe() {
    return store ? store.load() : createStore({ dataDir: '' }).load();
  }

  function ensureReady(nextCtx) {
    if (nextCtx && !destroyed) ctx = nextCtx;
    if (!ctx || destroyed) return false;
    if (!store) store = options.store || createStore({ dataDir: ctx.dataDir });
    if (!eventSub) {
      eventSub = options.eventSub || createEventSubClient({
        fetch: options.fetch,
        WebSocket: options.WebSocket,
        logger: logHost,
        onRaid: (raid) => {
          Promise.resolve(handleIncomingRaid(raid)).catch((err) => {
            logHost('warn', `handleIncomingRaid error: ${err && err.message ? err.message : String(err)}`);
          });
        },
        onStreamOffline: (ev) => {
          Promise.resolve(handleStreamOffline(ev)).catch((err) => {
            logHost('warn', `handleStreamOffline error: ${err && err.message ? err.message : String(err)}`);
          });
        },
        onStatusChange: () => publishUpdated('eventsub'),
      });
    }
    return true;
  }

  async function sendTwitchComment(text, { dryRun }) {
    if (!ctx || !ctx.peers || typeof ctx.peers.run !== 'function') {
      return { ok: false, error: 'peers-unavailable' };
    }
    try {
      const res = await ctx.peers.run(
        'sink-twitch',
        'sendComment',
        [
          { text, site: 'twitch', account: '' },
          { clientId: `plugin:${ctx.id || 'raid-auto-comment'}`, dryRun: Boolean(dryRun) },
        ],
        { queue: 'fanout' },
      );
      if (!res) return { ok: false, error: 'no-response' };
      if (res.result === 'skip') return { ok: false, error: res.message || 'skipped' };
      if (res.result === 'timeout') return { ok: false, error: 'timeout' };
      if (res.result === 'error') return { ok: false, error: res.message || 'peer-error' };
      const val = res.value && typeof res.value === 'object' ? res.value : {};
      return { ok: val.ok === true, dryRun: val.dryRun === true, error: val.error || '' };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  async function handleStreamOffline(ev) {
    if (!ctx || destroyed) return { ok: false, skipped: 'not-ready' };
    const messageId = ev && ev.messageId ? String(ev.messageId) : '';
    if (messageId) {
      if (seenOfflineIds.has(messageId)) return { ok: true, skipped: 'duplicate' };
      seenOfflineIds.add(messageId);
      if (seenOfflineIds.size > 100) {
        const first = seenOfflineIds.values().next().value;
        seenOfflineIds.delete(first);
      }
    }
    logHost('info', 'EventSub stream.offline received -> notifying obs-start-sync');
    if (ctx.api && typeof ctx.api.call === 'function') {
      return ctx.api.call('plugin.obs-start-sync.notifyTwitchOffline', ev || {});
    }
    return { ok: false, skipped: 'api-unavailable' };
  }

  async function handleIncomingRaid(raid) {
    if (!ensureReady() || !started) return { ok: false, skipped: 'not-started' };
    const info = raid && typeof raid === 'object' ? raid : null;
    if (!info) return { ok: false, skipped: 'bad-payload' };

    const raiderName = typeof info.fromName === 'string' && info.fromName.trim() ? info.fromName.trim() : (info.fromLogin || 'streamer');
    const raiderLogin = typeof info.fromLogin === 'string' ? info.fromLogin.trim().toLowerCase() : '';
    const viewers = Number.isFinite(Number(info.viewers)) ? Number(info.viewers) : 0;
    const messageId = typeof info.messageId === 'string' ? info.messageId.trim() : '';

    const nowMs = nowFn();
    pruneMaps(nowMs);

    if (messageId) {
      if (recentMessageIds.has(messageId)) return { ok: false, skipped: 'duplicate-id' };
      recentMessageIds.set(messageId, nowMs);
    }

    const settings = getSettingsSafe();
    const mode = currentMode();
    if (mode === 'legacy' || !settings.enabled) {
      pushLog({ raider: raiderName, viewers, outcome: 'skipped', reason: mode === 'legacy' ? 'mode-legacy' : 'disabled', reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: mode === 'legacy' ? 'mode-legacy' : 'disabled' };
    }

    if (viewers < settings.minViewers) {
      pushLog({ raider: raiderName, viewers, outcome: 'skipped', reason: `min-viewers(${viewers}<${settings.minViewers})`, reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: 'min-viewers' };
    }

    const cooldownKey = raiderLogin || raiderName.toLowerCase();
    const lastTs = lastRaiderAt.get(cooldownKey) || 0;
    if (settings.cooldownSec > 0 && nowMs - lastTs < settings.cooldownSec * 1000) {
      pushLog({ raider: raiderName, viewers, outcome: 'skipped', reason: 'cooldown', reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: 'cooldown' };
    }

    const url = info.url || (raiderLogin ? `https://www.twitch.tv/${raiderLogin}` : '');
    let replyText = '';
    if (settings.useAi) {
      const profile = await fetchRaiderProfile({
        fromId: info.fromId || '',
        fromLogin: raiderLogin,
        secrets: ctx.secrets,
        fetchImpl: options.fetch,
      });
      const aiRes = await generateGroqShoutout({
        name: raiderName,
        login: raiderLogin,
        url,
        viewers,
        gameName: profile.gameName,
        streamTitle: profile.streamTitle,
        bio: profile.bio,
        socialLinks: profile.socialLinks,
        apiKey: options.groqApiKey,
        fetchImpl: options.fetch,
      });
      if (aiRes.ok && aiRes.text) replyText = aiRes.text;
    }
    if (!replyText) {
      replyText = formatRaidMessage(settings.template, {
        name: raiderName,
        login: raiderLogin,
        url,
        viewers,
      });
    }

    const dryRun = mode !== 'live';
    const sendRes = await sendTwitchComment(replyText, { dryRun });
    if (sendRes.ok) {
      lastRaiderAt.set(cooldownKey, nowMs);
      pushLog({
        raider: raiderName,
        viewers,
        outcome: dryRun || sendRes.dryRun ? 'dry-run' : 'sent',
        reason: '',
        reply: replyText,
      });
    } else {
      pushLog({
        raider: raiderName,
        viewers,
        outcome: 'failed',
        reason: sendRes.error || 'send-failed',
        reply: replyText,
      });
    }
    publishUpdated('log');
    return { ok: sendRes.ok, dryRun, reply: replyText, error: sendRes.error || '' };
  }

  async function syncEventSubConnection() {
    if (!ensureReady()) return;
    const settings = getSettingsSafe();
    const mode = currentMode();
    if (started && mode === 'live' && settings.enabled) {
      await eventSub.start(ctx.secrets);
    } else {
      eventSub.stop();
    }
  }

  const actions = {
    async getState() {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      return {
        ok: true,
        mode: currentMode(),
        settings: getSettingsSafe(),
        aiConfigured: Boolean(options.groqApiKey || resolveGroqApiKey()),
        eventSub: eventSub.getStatus(),
        logs: logs.slice(),
      };
    },

    async saveSettings(params) {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      const saved = store.save(params || {});
      await syncEventSubConnection();
      publishUpdated('settings');
      return { ok: saved.ok, error: saved.error || '', settings: saved.data };
    },

    async toggleEnabled(params) {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      const current = getSettingsSafe();
      const nextEnabled = params && typeof params.enabled === 'boolean' ? params.enabled : !current.enabled;
      const saved = store.save({ enabled: nextEnabled });
      await syncEventSubConnection();
      publishUpdated('settings');
      return { ok: saved.ok, error: saved.error || '', settings: saved.data };
    },

    async reconnect() {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      eventSub.stop();
      await syncEventSubConnection();
      return { ok: true, eventSub: eventSub.getStatus() };
    },

    async testRaidComment(params) {
      if (!ensureReady()) return { ok: false, error: 'not-loaded' };
      const p = params && typeof params === 'object' ? params : {};
      const settings = getSettingsSafe();
      const login = typeof p.login === 'string' && p.login.trim() ? p.login.trim().toLowerCase() : 'example_raider';
      const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : login;
      const viewers = Number.isFinite(Number(p.viewers)) ? Number(p.viewers) : 12;
      const dryRun = p.dryRun !== false;
      const url = `https://www.twitch.tv/${login}`;
      let replyText = '';
      if (settings.useAi) {
        const profile = await fetchRaiderProfile({
          fromLogin: login,
          secrets: ctx.secrets,
          fetchImpl: options.fetch,
        });
        const aiRes = await generateGroqShoutout({
          name,
          login,
          url,
          viewers,
          gameName: profile.gameName,
          streamTitle: profile.streamTitle,
          bio: profile.bio,
          socialLinks: profile.socialLinks,
          apiKey: options.groqApiKey,
          fetchImpl: options.fetch,
        });
        if (aiRes.ok && aiRes.text) replyText = aiRes.text;
      }
      if (!replyText) {
        replyText = formatRaidMessage(settings.template, {
          name,
          login,
          url,
          viewers,
        });
      }
      const res = await sendTwitchComment(replyText, { dryRun });
      pushLog({
        raider: `${name} (test)`,
        viewers,
        outcome: res.ok ? (dryRun || res.dryRun ? 'dry-run' : 'sent') : 'failed',
        reason: res.error || '',
        reply: replyText,
      });
      publishUpdated('log');
      return { ok: res.ok, dryRun, reply: replyText, error: res.error || '' };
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
      Promise.resolve(syncEventSubConnection()).catch(() => {});
    },
    stop() {
      started = false;
      if (eventSub) eventSub.stop();
    },
    destroy() {
      started = false;
      destroyed = true;
      if (eventSub) eventSub.stop();
      eventSub = null;
      ctx = null;
    },
    actions,
    health() {
      return { ok: !destroyed, started, eventSub: eventSub ? eventSub.getStatus() : { state: 'idle' } };
    },
    _handleIncomingRaid: handleIncomingRaid,
  };
}

const defaultInstance = createPlugin();

module.exports = {
  ...defaultInstance,
  createPlugin,
};
