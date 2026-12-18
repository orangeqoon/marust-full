'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_COMMENT_LENGTH = 200;
const DEFAULT_TEMPLATE = '{name} raided my channel! Please check their channel: {url}';

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  useAi: true,
  template: DEFAULT_TEMPLATE,
  minViewers: 1,
  cooldownSec: 10,
});

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const template = typeof src.template === 'string' && src.template.trim()
    ? src.template.trim().slice(0, MAX_COMMENT_LENGTH)
    : DEFAULT_SETTINGS.template;
  const minViewers = Number(src.minViewers);
  const cooldownSec = Number(src.cooldownSec);

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
    useAi: typeof src.useAi === 'boolean' ? src.useAi : DEFAULT_SETTINGS.useAi,
    template,
    minViewers: Number.isFinite(minViewers) ? Math.max(0, Math.min(10000, Math.round(minViewers))) : DEFAULT_SETTINGS.minViewers,
    cooldownSec: Number.isFinite(cooldownSec) ? Math.max(0, Math.min(600, Math.round(cooldownSec))) : DEFAULT_SETTINGS.cooldownSec,
  };
}

/**
 * Format a raid auto-comment template within Twitch chat's 200-char limit.
 * @param {string} template
 * @param {{ name?: string, login?: string, url?: string, viewers?: number }} raid
 */
function formatRaidMessage(template, raid) {
  const info = raid && typeof raid === 'object' ? raid : {};
  const login = typeof info.login === 'string' ? info.login.trim().toLowerCase() : '';
  const name = typeof info.name === 'string' && info.name.trim() ? info.name.trim() : login || 'streamer';
  const url = typeof info.url === 'string' && info.url.trim()
    ? info.url.trim()
    : (login ? `https://www.twitch.tv/${login}` : '');
  const viewers = Number.isFinite(Number(info.viewers)) ? String(Math.max(0, Math.round(Number(info.viewers)))) : '0';

  const base = typeof template === 'string' && template.trim() ? template.trim() : DEFAULT_TEMPLATE;
  const rendered = base
    .replace(/\{name\}/g, name)
    .replace(/\{login\}/g, login || name)
    .replace(/\{url\}/g, url)
    .replace(/\{viewers\}/g, viewers)
    .replace(/\s+/g, ' ')
    .trim();

  if (rendered.length <= MAX_COMMENT_LENGTH) return rendered;
  return `${rendered.slice(0, MAX_COMMENT_LENGTH - 1)}…`;
}

/**
 * Create JSON settings store inside ctx.dataDir.
 * @param {{ dataDir: string }} opts
 */
function createStore({ dataDir }) {
  const filePath = dataDir ? path.join(dataDir, 'settings.json') : '';

  function load() {
    if (!filePath) return sanitizeSettings(DEFAULT_SETTINGS);
    try {
      if (!fs.existsSync(filePath)) return sanitizeSettings(DEFAULT_SETTINGS);
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return sanitizeSettings(parsed);
    } catch (_) {
      return sanitizeSettings(DEFAULT_SETTINGS);
    }
  }

  function save(patch) {
    const merged = sanitizeSettings({ ...load(), ...(patch && typeof patch === 'object' ? patch : {}) });
    if (!filePath) return { ok: true, data: merged };
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
      return { ok: true, data: merged };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err), data: merged };
    }
  }

  return { load, save, filePath };
}

module.exports = {
  MAX_COMMENT_LENGTH,
  DEFAULT_TEMPLATE,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  formatRaidMessage,
  createStore,
};
