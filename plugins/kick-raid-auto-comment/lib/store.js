'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TEMPLATE = '{name}さん、{viewers}人でのホスト（レイド）ありがとうございます！ ぜひ遊びに行ってみてください → {url}';
const MAX_COMMENT_LENGTH = 200;

function defaultSettings() {
  return {
    enabled: true,
    useAi: true,
    channelSlug: '',
    template: DEFAULT_TEMPLATE,
    minViewers: 1,
    cooldownSec: 15,
  };
}

function normalizeSlug(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^@/, '').replace(/^https?:\/\/(?:www\.)?kick\.com\//i, '').split(/[/?#]/)[0].trim();
}

function normalizeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const minViewers = Number(raw.minViewers);
  const cooldownSec = Number(raw.cooldownSec);
  const template = typeof raw.template === 'string' && raw.template.trim()
    ? raw.template.trim().slice(0, 300)
    : base.template;
  return {
    enabled: raw.enabled !== false,
    useAi: raw.useAi !== false,
    channelSlug: normalizeSlug(raw.channelSlug || ''),
    template,
    minViewers: Number.isFinite(minViewers) && minViewers >= 0 ? Math.min(10000, Math.floor(minViewers)) : base.minViewers,
    cooldownSec: Number.isFinite(cooldownSec) && cooldownSec >= 0 ? Math.min(3600, Math.floor(cooldownSec)) : base.cooldownSec,
  };
}

function formatHostMessage(template, host) {
  const name = (host && (host.fromName || host.fromLogin)) || '配信者';
  const login = (host && host.fromLogin) || '';
  const viewers = host && Number.isFinite(Number(host.viewers)) ? String(Math.max(0, Math.floor(Number(host.viewers)))) : '0';
  const url = login ? `https://kick.com/${login}` : 'https://kick.com/';
  const tpl = typeof template === 'string' && template.trim() ? template : DEFAULT_TEMPLATE;
  const rendered = tpl
    .replace(/\{name\}/g, name)
    .replace(/\{login\}/g, login || name)
    .replace(/\{viewers\}/g, viewers)
    .replace(/\{url\}/g, url)
    .replace(/\s+/g, ' ')
    .trim();
  if (rendered.length <= MAX_COMMENT_LENGTH) return rendered;
  return rendered.slice(0, MAX_COMMENT_LENGTH - 1) + '…';
}

function createStore(dataDir) {
  const filePath = path.join(String(dataDir || '.'), 'settings.json');
  let current = defaultSettings();

  function load() {
    try {
      if (fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        current = normalizeSettings(raw);
      }
    } catch (_) {
      current = defaultSettings();
    }
    return { ...current };
  }

  function save(patch) {
    current = normalizeSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(current, null, 2), 'utf8');
    return { ...current };
  }

  function get() {
    return { ...current };
  }

  return { load, save, get, filePath };
}

module.exports = {
  DEFAULT_TEMPLATE,
  MAX_COMMENT_LENGTH,
  defaultSettings,
  normalizeSlug,
  normalizeSettings,
  formatHostMessage,
  createStore,
};
