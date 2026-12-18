'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_COMMANDS = Object.freeze(['!bgm', '!song', '!曲', '!music']);
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  commands: DEFAULT_COMMANDS,
  replyScope: 'all',
  cooldownSec: 15,
  allowPaused: false,
  replyTemplate: '♪ {title} - {artist} {url} !bgm (で曲情報・Music Info)',
  noLinkMode: 'silent',
  noLinkText: '♪ {title} - {artist}（リンク未登録） !bgm (で曲情報・Music Info)',
});

function sanitizeCommands(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    list = raw.split(/[\s,、\r\n]+/);
  } else {
    return DEFAULT_COMMANDS.slice();
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const token = String(item || '').normalize('NFKC').trim().toLowerCase();
    if (!token || token.length > 32 || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out.length ? out : DEFAULT_COMMANDS.slice();
}

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cooldown = Number(src.cooldownSec);
  const replyTemplate = typeof src.replyTemplate === 'string' && src.replyTemplate.trim()
    ? src.replyTemplate.trim().slice(0, 180)
    : DEFAULT_SETTINGS.replyTemplate;
  const noLinkMode = src.noLinkMode === 'title-only' ? 'title-only' : 'silent';
  const noLinkText = typeof src.noLinkText === 'string' && src.noLinkText.trim()
    ? src.noLinkText.trim().slice(0, 180)
    : DEFAULT_SETTINGS.noLinkText;

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
    commands: sanitizeCommands(src.commands),
    replyScope: src.replyScope === 'origin' ? 'origin' : 'all',
    cooldownSec: Number.isFinite(cooldown) ? Math.max(0, Math.min(300, Math.round(cooldown))) : DEFAULT_SETTINGS.cooldownSec,
    allowPaused: src.allowPaused === true,
    replyTemplate,
    noLinkMode,
    noLinkText,
  };
}

/**
 * Create JSON settings store inside ctx.dataDir.
 * @param {{ dataDir: string }} opts
 */
function createStore({ dataDir }) {
  const filePath = path.join(dataDir, 'settings.json');

  function load() {
    try {
      if (!fs.existsSync(filePath)) {
        return sanitizeSettings(DEFAULT_SETTINGS);
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return sanitizeSettings(parsed);
    } catch (_) {
      return sanitizeSettings(DEFAULT_SETTINGS);
    }
  }

  function save(patch) {
    const merged = sanitizeSettings({ ...load(), ...(patch && typeof patch === 'object' ? patch : {}) });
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
  DEFAULT_COMMANDS,
  DEFAULT_SETTINGS,
  sanitizeCommands,
  sanitizeSettings,
  createStore,
};
