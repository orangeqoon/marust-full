'use strict';

/**
 * サイトごとのタイトルカスタマイズ規則（翻訳言語モード・任意テンプレート）と解決処理。
 * 既定値:
 *  - soop: ja-ko（日 : 韓国語）
 *  - vk:   ja-ru（日 : ロシア語）
 *  - 他:   inherit（元の題名をそのまま使用）
 */

const fs = require('fs');
const path = require('path');

const KNOWN_SITES = Object.freeze([
  'youtube', 'twitch', 'kick', 'twitcasting', 'niconico',
  'fc2', 'soop', 'kukulu', 'picarto', 'rumble', 'vk', 'whowatch'
]);

const LANG_MODES = Object.freeze([
  'inherit',
  'ja-ko',
  'ja-ru',
  'ja-en',
  'ja-en-ko',
  'ja-en-ru',
  'ko',
  'ru',
  'en',
  'ja'
]);

const LANG_MODE_SET = new Set(LANG_MODES);

const DEFAULT_SITE_RULES = Object.freeze({
  soop: { langMode: 'ja-ko', template: '' },
  vk: { langMode: 'ja-ru', template: '' }
});

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TITLE_LEN = 200;
const MAX_TEMPLATE_LEN = 160;

const JP_RE = /[\u3040-\u30ff\u3400-\u9fff]/;
const LATIN_RE = /[A-Za-z]/;
const NON_EN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/;

function cleanStr(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function normalizeSiteId(id) {
  if (typeof id !== 'string') return '';
  const s = id.replace(/^site-/, '').trim().toLowerCase();
  return KNOWN_SITES.indexOf(s) !== -1 ? s : '';
}

function normalizeRule(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const langMode = typeof src.langMode === 'string' && LANG_MODE_SET.has(src.langMode)
    ? src.langMode
    : 'inherit';
  const template = cleanStr(src.template, MAX_TEMPLATE_LEN);
  return { langMode, template };
}

function defaultRulesMap() {
  const out = {};
  for (const site of KNOWN_SITES) {
    const def = DEFAULT_SITE_RULES[site];
    out[site] = def ? { langMode: def.langMode, template: def.template } : { langMode: 'inherit', template: '' };
  }
  return out;
}

function normalizeRulesMap(input) {
  const base = defaultRulesMap();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const source = input.sites && typeof input.sites === 'object' && !Array.isArray(input.sites)
    ? input.sites
    : input;
  for (const rawKey of Object.keys(source)) {
    const site = normalizeSiteId(rawKey);
    if (!site) continue;
    base[site] = normalizeRule(source[rawKey]);
  }
  return base;
}

function readJsonFile(file) {
  try {
    if (!file) return null;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch (_) {
    return null;
  }
}

function createSiteRulesStore(options) {
  const opts = options || {};
  const dir = typeof opts.dir === 'string' && opts.dir ? opts.dir : '';
  const file = dir ? path.join(dir, 'site-rules.json') : '';

  function load() {
    const saved = readJsonFile(file);
    if (!saved) return defaultRulesMap();
    return normalizeRulesMap(saved);
  }

  function save(rulesInput) {
    const normalized = normalizeRulesMap(rulesInput);
    if (!file) return { ok: true, sites: normalized };
    const body = { version: 1, sites: normalized };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (typeof opts.writeJson === 'function') {
        opts.writeJson(file, body);
      } else {
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, file);
      }
      return { ok: true, sites: normalized };
    } catch (_) {
      return { ok: false, error: 'not-saved' };
    }
  }

  function reset() {
    return save(defaultRulesMap());
  }

  return {
    get: () => ({ ok: true, sites: load(), langModes: LANG_MODES.slice() }),
    save,
    reset
  };
}

/**
 * 入力題名を日本語パート・英語パート・翻訳元テキストへ分解する。
 * 例: "まったり落書き : Relaxed Doodling" -> { ja: "まったり落書き", en: "Relaxed Doodling", source: "まったり落書き" }
 */
function parseSourceTitle(rawTitle) {
  const raw = cleanStr(rawTitle, MAX_TITLE_LEN);
  if (!raw) return { raw: '', ja: '', en: '', source: '' };

  const sepIdx = raw.lastIndexOf(' : ');
  if (sepIdx > 0) {
    const left = raw.slice(0, sepIdx).trim();
    const right = raw.slice(sepIdx + 3).trim();
    if (left && right && JP_RE.test(left) && LATIN_RE.test(right) && !NON_EN_RE.test(right)) {
      return { raw, ja: left, en: right, source: left };
    }
  }

  if (JP_RE.test(raw)) {
    return { raw, ja: raw, en: '', source: raw };
  }

  return {
    raw,
    ja: '',
    en: LATIN_RE.test(raw) && !NON_EN_RE.test(raw) ? raw : '',
    source: raw
  };
}

function neededLanguagesFor(rules, siteIds, parsed) {
  const map = rules || {};
  const need = new Set();
  const list = Array.isArray(siteIds) ? siteIds : KNOWN_SITES;

  for (const rawId of list) {
    const site = normalizeSiteId(rawId);
    if (!site) continue;
    const rule = normalizeRule(map[site]);
    const mode = rule.langMode;
    const tpl = rule.template;

    if (mode === 'ja-ko' || mode === 'ja-en-ko' || mode === 'ko' || tpl.indexOf('{ko}') !== -1) {
      need.add('ko');
    }
    if (mode === 'ja-ru' || mode === 'ja-en-ru' || mode === 'ru' || tpl.indexOf('{ru}') !== -1) {
      need.add('ru');
    }
    if ((mode === 'ja-en' || mode === 'ja-en-ko' || mode === 'ja-en-ru' || mode === 'en' || tpl.indexOf('{en}') !== -1) && !parsed.en) {
      need.add('en');
    }
  }

  return Array.from(need).sort();
}

function joinParts(parts) {
  const out = [];
  for (const p of parts) {
    const s = typeof p === 'string' ? p.trim() : '';
    if (s && out.indexOf(s) === -1) out.push(s);
  }
  return out.join(' : ');
}

function formatForMode(mode, parsed, translations) {
  const tr = translations || {};
  const ja = parsed.ja;
  const en = parsed.en || tr.en || '';
  const ko = tr.ko || '';
  const ru = tr.ru || '';
  const base = ja || parsed.source || parsed.raw;

  switch (mode) {
    case 'ja':
      return base || parsed.raw;
    case 'en':
      return en || parsed.raw;
    case 'ko':
      return ko || parsed.raw;
    case 'ru':
      return ru || parsed.raw;
    case 'ja-en':
      return en ? joinParts([base, en]) : parsed.raw;
    case 'ja-ko':
      return ko ? joinParts([base, ko]) : parsed.raw;
    case 'ja-ru':
      return ru ? joinParts([base, ru]) : parsed.raw;
    case 'ja-en-ko':
      return (en || ko) ? joinParts([base, en, ko]) : parsed.raw;
    case 'ja-en-ru':
      return (en || ru) ? joinParts([base, en, ru]) : parsed.raw;
    case 'inherit':
    default:
      return parsed.raw;
  }
}

function applyTemplate(template, baseTitle, parsed, translations) {
  if (!template) return baseTitle;
  const tr = translations || {};
  const values = {
    '{title}': baseTitle,
    '{raw}': parsed.raw,
    '{ja}': parsed.ja || parsed.source || parsed.raw,
    '{en}': parsed.en || tr.en || '',
    '{ko}': tr.ko || '',
    '{ru}': tr.ru || ''
  };
  let out = template;
  for (const token of Object.keys(values)) {
    out = out.split(token).join(values[token]);
  }
  out = out.replace(/\s{2,}/g, ' ').replace(/\s+[:|]\s*$/g, '').replace(/^[:|]\s+/g, '').trim();
  return out || baseTitle;
}

function formatSiteTitle(ruleInput, parsed, translations) {
  if (!parsed || !parsed.raw) return '';
  const rule = normalizeRule(ruleInput);
  const baseTitle = formatForMode(rule.langMode, parsed, translations);
  const formatted = applyTemplate(rule.template, baseTitle, parsed, translations);
  const clipped = cleanStr(formatted, MAX_TITLE_LEN);
  return clipped || parsed.raw;
}

async function resolveTitlesForSites(rawTitle, siteIds, options) {
  const opts = options || {};
  const parsed = parseSourceTitle(rawTitle);
  const out = {};
  const list = Array.isArray(siteIds) ? siteIds : KNOWN_SITES;
  if (!parsed.raw) {
    return { ok: true, baseTitle: '', titles: out, translations: {} };
  }

  const rules = normalizeRulesMap(opts.rules);
  const langs = neededLanguagesFor(rules, list, parsed);
  let translations = {};
  let translateError = '';

  if (langs.length > 0 && opts.translator && typeof opts.translator.translateTitle === 'function') {
    try {
      const res = await opts.translator.translateTitle(parsed.source || parsed.raw, langs);
      if (res && res.translations && typeof res.translations === 'object') {
        translations = res.translations;
      }
      if (res && res.ok === false && res.error) {
        translateError = String(res.error);
      }
    } catch (err) {
      translateError = (err && err.message) || 'translate-failed';
    }
  }

  for (const rawId of list) {
    const site = normalizeSiteId(rawId);
    if (!site) continue;
    out[site] = formatSiteTitle(rules[site], parsed, translations);
  }

  return {
    ok: true,
    baseTitle: parsed.raw,
    parsed,
    translations,
    translateError,
    titles: out
  };
}

module.exports = {
  KNOWN_SITES,
  LANG_MODES,
  DEFAULT_SITE_RULES,
  normalizeSiteId,
  normalizeRule,
  normalizeRulesMap,
  defaultRulesMap,
  createSiteRulesStore,
  parseSourceTitle,
  neededLanguagesFor,
  formatSiteTitle,
  resolveTitlesForSites
};
