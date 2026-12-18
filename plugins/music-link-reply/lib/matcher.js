'use strict';

const TEXT_MAX = 200;

/**
 * Parse a chat message text against configured command triggers.
 * Matches only when the first whitespace-delimited token equals one of the commands.
 * @param {string} text
 * @param {string[]} commands
 * @returns {{ matched: boolean, command: string }}
 */
function matchCommand(text, commands) {
  const normalized = String(text || '').normalize('NFKC').trim();
  if (!normalized) return { matched: false, command: '' };
  const firstToken = normalized.split(/\s+/)[0].toLowerCase();
  if (!firstToken) return { matched: false, command: '' };

  const list = Array.isArray(commands) ? commands : [];
  for (const cmd of list) {
    const normCmd = String(cmd || '').normalize('NFKC').trim().toLowerCase();
    if (normCmd && firstToken === normCmd) {
      return { matched: true, command: normCmd };
    }
  }
  return { matched: false, command: '' };
}

function applyTemplate(template, vars) {
  let out = String(template || '')
    .replace(/\{title\}/g, vars.title || '')
    .replace(/\{artist\}/g, vars.artist || '')
    .replace(/\{album\}/g, vars.album || '')
    .replace(/\{url\}/g, vars.url || '')
    .replace(/\{source\}/g, vars.source || '');
  out = out.replace(/\s+-\s+(?=\s|$)/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return out;
}

/**
 * Format a chat reply within chat-send's 200-char limit.
 * Falls back gracefully to shorter forms if title+artist+url exceeds 200 chars.
 * @param {{ template: string, title?: string, artist?: string, album?: string, url?: string, source?: string }} opts
 * @returns {{ ok: boolean, text: string, reason?: string }}
 */
function formatReplyMessage(opts) {
  const title = String(opts.title || '').trim();
  const artist = String(opts.artist || '').trim();
  const album = String(opts.album || '').trim();
  const url = String(opts.url || '').trim();
  const source = String(opts.source || '').trim();

  if (!url && !title) {
    return { ok: false, text: '', reason: 'empty-track' };
  }

  const vars = { title, artist, album, url, source };
  const tpl = opts.template || '♪ {title} - {artist} {url} !bgm (で曲情報・Music Info)';
  const candidates = [
    applyTemplate(tpl, vars),
    url ? applyTemplate('♪ {title} {url} !bgm (で曲情報・Music Info)', vars) : '',
    url ? applyTemplate('♪ {title} - {artist} {url}', vars) : '',
    url ? applyTemplate('♪ {title} {url}', vars) : '',
    url || '',
  ].filter(Boolean);

  for (const cand of candidates) {
    if (cand.length <= TEXT_MAX) {
      return { ok: true, text: cand };
    }
  }

  if (url && url.length > TEXT_MAX) {
    return { ok: false, text: '', reason: 'url-too-long' };
  }
  return { ok: true, text: candidates[0].slice(0, TEXT_MAX) };
}

module.exports = {
  TEXT_MAX,
  matchCommand,
  formatReplyMessage,
};
