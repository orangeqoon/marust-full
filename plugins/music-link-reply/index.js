'use strict';

const { createStore } = require('./lib/store');
const { matchCommand, formatReplyMessage } = require('./lib/matcher');
const { createMusicResolver } = require('./lib/nowplaying');

const DEFAULT_MAX_LOGS = 50;
const CHAT_MESSAGE_TOPIC = 'chat.message';
const UPDATED_TOPIC = 'musicLinkReply.updated';

/**
 * Create a music-link-reply Marust v2 plugin instance.
 * Supports dependency injection (store, resolver, now) for deterministic tests.
 * @param {{ store?: object, resolver?: object, now?: () => number, maxLogs?: number }} [opts]
 */
function createPlugin(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxLogs = Number.isInteger(options.maxLogs) && options.maxLogs >= 1 ? options.maxLogs : DEFAULT_MAX_LOGS;

  let ctx = null;
  let store = null;
  let resolver = null;
  let started = false;
  let destroyed = false;
  let logs = [];
  let logSeq = 0;
  const siteCooldownAt = new Map();
  const recentMsgKeys = new Map();
  const recentSentTexts = new Map();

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
    for (const [k, ts] of recentMsgKeys.entries()) {
      if (nowMs - ts > 60000) recentMsgKeys.delete(k);
    }
    for (const [k, ts] of recentSentTexts.entries()) {
      if (nowMs - ts > 30000) recentSentTexts.delete(k);
    }
  }

  function findSinkMode(site) {
    if (!ctx || !ctx.peers || typeof ctx.peers.list !== 'function') return null;
    let peersList = [];
    try {
      peersList = ctx.peers.list() || [];
    } catch (_) {
      return null;
    }
    const targetId = `sink-${site}`;
    for (const row of peersList) {
      if (!row || row.id !== targetId) continue;
      if (!Array.isArray(row.provides) || !row.provides.includes('chat.sink@1')) continue;
      return row.mode || 'legacy';
    }
    return null;
  }

  function findActiveSinks() {
    if (!ctx || !ctx.peers || typeof ctx.peers.list !== 'function') return [];
    let peersList = [];
    try {
      peersList = ctx.peers.list() || [];
    } catch (_) {
      return [];
    }
    const out = [];
    for (const row of peersList) {
      if (!row || typeof row.id !== 'string' || !row.id.startsWith('sink-')) continue;
      if (!Array.isArray(row.provides) || !row.provides.includes('chat.sink@1')) continue;
      if (row.mode === 'legacy') continue;
      out.push({ site: row.id.slice(5), mode: row.mode || 'shadow' });
    }
    return out;
  }

  function ensureReady(nextCtx) {
    if (nextCtx && !destroyed) ctx = nextCtx;
    if (!ctx || destroyed) return false;
    if (!store) store = options.store || createStore({ dataDir: ctx.dataDir });
    if (!resolver) resolver = options.resolver || createMusicResolver({ now: nowFn });
    return true;
  }

  function getSettingsSafe() {
    return store ? store.load() : createStore({ dataDir: '' }).load();
  }

  async function sendToSite(site, text, { dryRun }) {
    if (!ctx || !ctx.peers || typeof ctx.peers.run !== 'function') {
      return { ok: false, error: 'peers-unavailable' };
    }
    const sinkId = `sink-${site}`;
    try {
      const res = await ctx.peers.run(
        sinkId,
        'sendComment',
        [
          { text, site, account: '' },
          { clientId: `plugin:${ctx.id || 'music-link-reply'}`, dryRun: Boolean(dryRun) },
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

  async function handleChatMessage(payload) {
    if (!ensureReady() || !started) return { ok: false, skipped: 'not-started' };
    const msg = payload && typeof payload === 'object' ? payload : null;
    if (!msg) return { ok: false, skipped: 'bad-payload' };

    const site = typeof msg.site === 'string' ? msg.site.trim().toLowerCase() : '';
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    const msgId = typeof msg.id === 'string' ? msg.id : '';
    const author = typeof msg.name === 'string' ? msg.name : '';

    if (!site || !text) return { ok: false, skipped: 'empty' };

    const settings = getSettingsSafe();
    const matched = matchCommand(text, settings.commands);
    if (!matched.matched) return { ok: false, skipped: 'not-command' };

    const nowMs = nowFn();
    pruneMaps(nowMs);

    // Self-echo & duplicate message guard
    if (recentSentTexts.has(`${site}\0${text}`)) {
      return { ok: false, skipped: 'self-echo' };
    }
    if (msgId) {
      const dedupeKey = `${site}\0${msgId}`;
      if (recentMsgKeys.has(dedupeKey)) {
        return { ok: false, skipped: 'duplicate-id' };
      }
      recentMsgKeys.set(dedupeKey, nowMs);
    }

    const mode = currentMode();
    if (mode === 'legacy' || !settings.enabled) {
      pushLog({ site, author, command: matched.command, outcome: 'skipped', reason: mode === 'legacy' ? 'mode-legacy' : 'disabled', song: '', reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: mode === 'legacy' ? 'mode-legacy' : 'disabled' };
    }

    const cooldownKey = settings.replyScope === 'origin' ? site : '_all_';
    const lastAt = siteCooldownAt.get(cooldownKey) || 0;
    const cooldownMs = settings.cooldownSec * 1000;
    if (cooldownMs > 0 && nowMs - lastAt < cooldownMs) {
      pushLog({ site, author, command: matched.command, outcome: 'skipped', reason: 'cooldown', song: '', reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: 'cooldown' };
    }

    const track = resolver.readActiveTrack({ allowPaused: settings.allowPaused });
    if (!track) {
      pushLog({ site, author, command: matched.command, outcome: 'skipped', reason: 'no-active-track', song: '', reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: 'no-active-track' };
    }

    const lookup = resolver.findLinkForTrack(track);
    const songTitle = (lookup.entry && lookup.entry.title) || track.title || track.fileName || '';
    const songArtist = (lookup.entry && lookup.entry.artist) || track.artist || '';
    const songAlbum = (lookup.entry && lookup.entry.album) || track.album || '';
    const url = lookup.found && lookup.entry ? lookup.entry.url : '';

    let formatted;
    if (url) {
      formatted = formatReplyMessage({
        template: settings.replyTemplate,
        title: songTitle,
        artist: songArtist,
        album: songAlbum,
        url,
        source: lookup.entry.source || '',
      });
    } else if (settings.noLinkMode === 'title-only') {
      formatted = formatReplyMessage({
        template: settings.noLinkText,
        title: songTitle,
        artist: songArtist,
        album: songAlbum,
        url: '',
        source: '',
      });
    } else {
      pushLog({ site, author, command: matched.command, outcome: 'skipped', reason: lookup.reason || 'no-link', song: songTitle, reply: '' });
      publishUpdated('log');
      return { ok: false, skipped: lookup.reason || 'no-link' };
    }

    if (!formatted.ok) {
      pushLog({ site, author, command: matched.command, outcome: 'failed', reason: formatted.reason || 'format-failed', song: songTitle, reply: '' });
      publishUpdated('log');
      return { ok: false, error: formatted.reason || 'format-failed' };
    }

    let targets = [];
    if (settings.replyScope === 'origin') {
      const sinkMode = findSinkMode(site);
      if (!sinkMode) {
        pushLog({ site, author, command: matched.command, outcome: 'failed', reason: 'no-sink', song: songTitle, reply: formatted.text });
        publishUpdated('log');
        return { ok: false, error: 'no-sink' };
      }
      if (sinkMode === 'legacy') {
        pushLog({ site, author, command: matched.command, outcome: 'skipped', reason: 'sink-legacy', song: songTitle, reply: formatted.text });
        publishUpdated('log');
        return { ok: false, skipped: 'sink-legacy' };
      }
      targets = [{ site, mode: sinkMode }];
    } else {
      targets = findActiveSinks();
      if (!targets.length) {
        pushLog({ site, author, command: matched.command, outcome: 'skipped', reason: 'no-active-sinks', song: songTitle, reply: formatted.text });
        publishUpdated('log');
        return { ok: false, skipped: 'no-active-sinks' };
      }
    }

    siteCooldownAt.set(cooldownKey, nowMs);
    for (const t of targets) {
      recentSentTexts.set(`${t.site}\0${formatted.text}`, nowMs);
    }

    const results = await Promise.all(
      targets.map(async (t) => {
        const dryRun = mode === 'shadow' || t.mode === 'shadow';
        const r = await sendToSite(t.site, formatted.text, { dryRun });
        return { site: t.site, dryRun, ...r };
      }),
    );

    const anyOk = results.some((r) => r.ok);
    const allDry = results.every((r) => r.dryRun);
    const outcome = anyOk ? (allDry ? 'dry-run' : 'sent') : 'failed';
    const targetSitesLabel = targets.map((t) => t.site).join(',');
    const firstErr = (results.find((r) => !r.ok && r.error) || {}).error || '';
    pushLog({
      site: `${site}->${targetSitesLabel}`,
      author,
      command: matched.command,
      outcome,
      reason: firstErr || lookup.reason || '',
      song: songTitle,
      reply: formatted.text,
    });
    logHost(anyOk ? 'info' : 'warn', `music-link-reply [${site}->${targetSitesLabel}] ${outcome}: ${formatted.text.slice(0, 60)}`);
    publishUpdated('reply');
    return { ok: anyOk, outcome, site, targets: results, reply: formatted.text, error: firstErr };
  }

  function load(nextCtx) {
    destroyed = false;
    ctx = nextCtx;
    store = options.store || createStore({ dataDir: ctx.dataDir });
    resolver = options.resolver || createMusicResolver({ now: nowFn });
  }

  function start() {
    started = true;
  }

  function stop() {
    started = false;
  }

  function destroy() {
    started = false;
    destroyed = true;
    ctx = null;
  }

  function health() {
    return { ok: !destroyed };
  }

  function onEvent(topic, payload) {
    if (topic === CHAT_MESSAGE_TOPIC) {
      return handleChatMessage(payload);
    }
    return undefined;
  }

  function buildNowPlayingInfo() {
    const settings = getSettingsSafe();
    const track = resolver.readActiveTrack({ allowPaused: true });
    if (!track) {
      return { active: false, track: null, lookup: null, previewReply: '' };
    }
    const lookup = resolver.findLinkForTrack(track);
    const title = (lookup.entry && lookup.entry.title) || track.title || track.fileName || '';
    const artist = (lookup.entry && lookup.entry.artist) || track.artist || '';
    const url = lookup.found && lookup.entry ? lookup.entry.url : '';
    const fmt = url
      ? formatReplyMessage({ template: settings.replyTemplate, title, artist, album: track.album || '', url, source: lookup.entry.source || '' })
      : { ok: false, text: '' };
    return {
      active: true,
      track,
      lookup,
      previewReply: fmt.ok ? fmt.text : '',
    };
  }

  function actionGetState(_params, nextCtx) {
    if (!ensureReady(nextCtx)) return { ok: false, error: 'plugin-not-loaded' };
    return {
      ok: true,
      mode: currentMode(),
      settings: getSettingsSafe(),
      nowPlaying: buildNowPlayingInfo(),
      linksIndex: resolver.getLinksStats(),
      logs: logs.slice(),
    };
  }

  function actionLookupNowPlaying(_params, nextCtx) {
    if (!ensureReady(nextCtx)) return { ok: false, error: 'plugin-not-loaded' };
    return { ok: true, ...buildNowPlayingInfo(), linksIndex: resolver.getLinksStats() };
  }

  function actionPreviewCommand(params, nextCtx) {
    if (!ensureReady(nextCtx)) return { ok: false, error: 'plugin-not-loaded' };
    const text = params && typeof params.text === 'string' ? params.text : '';
    const settings = getSettingsSafe();
    const matched = matchCommand(text, settings.commands);
    const np = buildNowPlayingInfo();
    return {
      ok: true,
      matched: matched.matched,
      command: matched.command,
      reply: np.previewReply,
      nowPlaying: np,
    };
  }

  function actionSaveSettings(params, nextCtx) {
    if (!ensureReady(nextCtx)) return { ok: false, error: 'plugin-not-loaded' };
    const res = store.save(params || {});
    if (!res.ok) return { ok: false, error: res.error };
    publishUpdated('settings');
    return { ok: true, settings: res.data };
  }

  function actionToggleEnabled(params, nextCtx) {
    if (!ensureReady(nextCtx)) return { ok: false, error: 'plugin-not-loaded' };
    const cur = getSettingsSafe();
    const nextEnabled = typeof (params && params.enabled) === 'boolean' ? params.enabled : !cur.enabled;
    const res = store.save({ enabled: nextEnabled });
    if (!res.ok) return { ok: false, error: res.error };
    publishUpdated('settings');
    return { ok: true, enabled: res.data.enabled, settings: res.data };
  }

  async function actionTestReply(params, nextCtx) {
    if (!ensureReady(nextCtx)) return { ok: false, error: 'plugin-not-loaded' };
    const site = params && typeof params.site === 'string' ? params.site.trim().toLowerCase() : '';
    const dryRun = !(params && params.dryRun === false);
    const np = buildNowPlayingInfo();
    if (!np.active || !np.previewReply) {
      return { ok: false, error: 'no-reply-available' };
    }
    if (dryRun || !site) {
      return { ok: true, dryRun: true, site: site || '(preview)', reply: np.previewReply };
    }
    const sinkMode = findSinkMode(site);
    if (!sinkMode || sinkMode === 'legacy') {
      return { ok: false, error: sinkMode === 'legacy' ? 'sink-legacy' : 'no-sink' };
    }
    const res = await sendToSite(site, np.previewReply, { dryRun: currentMode() === 'shadow' || sinkMode === 'shadow' });
    return { ok: res.ok, dryRun: res.dryRun, site, reply: np.previewReply, error: res.error };
  }

  return {
    load,
    start,
    stop,
    destroy,
    health,
    onEvent,
    actions: {
      getState: actionGetState,
      lookupNowPlaying: actionLookupNowPlaying,
      previewCommand: actionPreviewCommand,
      saveSettings: actionSaveSettings,
      toggleEnabled: actionToggleEnabled,
      testReply: actionTestReply,
    },
  };
}

const defaultInstance = createPlugin();
defaultInstance.createPlugin = createPlugin;

module.exports = defaultInstance;
