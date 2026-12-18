'use strict';

const fs = require('node:fs');
const path = require('node:path');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const HELIX_CHANNELS_URL = 'https://api.twitch.tv/helix/channels';
const HELIX_USERS_URL = 'https://api.twitch.tv/helix/users';
const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_GQL_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const DEFAULT_MODEL = 'qwen/qwen3.8-27b';
const MAX_COMMENT_LENGTH = 200;
const REQUEST_TIMEOUT_MS = 8000;

/**
 * Resolve GROQ_API_KEY from process.env or nearest .env walking up parent directories.
 */
function resolveGroqApiKey() {
  if (process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim()) {
    return process.env.GROQ_API_KEY.trim();
  }
  let dir = __dirname;
  for (let i = 0; i < 12; i += 1) {
    const envPath = path.join(dir, '.env');
    try {
      if (fs.existsSync(envPath)) {
        const text = fs.readFileSync(envPath, 'utf8');
        const match = text.match(/^\s*GROQ_API_KEY\s*=\s*(.+)$/m);
        if (match && match[1]) {
          const val = match[1].trim().replace(/^['"]|['"]$/g, '');
          if (val) return val;
        }
      }
    } catch (_) {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '';
}

function cleanText(value, maxLen = 300) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * Fetch raider's last game, stream title, and bio from Twitch Helix.
 */
async function fetchRaiderProfile({ fromId, fromLogin, secrets, fetchImpl = globalThis.fetch }) {
  if (!secrets || typeof secrets.get !== 'function' || (!fromId && !fromLogin)) {
    return { gameName: '', streamTitle: '', bio: '' };
  }
  let oauth = null;
  try {
    const got = await secrets.get('twitch.oauth');
    const raw = typeof got === 'string' ? got : (got && got.ok === true && typeof got.value === 'string' ? got.value : '');
    if (raw) oauth = JSON.parse(raw);
  } catch (_) {}
  if (!oauth || !oauth.client_id || !oauth.access_token) {
    return { gameName: '', streamTitle: '', bio: '' };
  }

  const headers = {
    'Client-Id': String(oauth.client_id),
    Authorization: `Bearer ${oauth.access_token}`,
  };

  let gameName = '';
  let streamTitle = '';
  let bio = '';
  let socialLinks = [];

  const fetchWithTimeout = async (url) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchImpl(url, { method: 'GET', headers, signal: controller ? controller.signal : undefined });
      if (!res.ok) return null;
      return await res.json();
    } catch (_) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const userQuery = fromId
    ? `${HELIX_USERS_URL}?id=${encodeURIComponent(fromId)}`
    : `${HELIX_USERS_URL}?login=${encodeURIComponent(fromLogin)}`;
  const userData = await fetchWithTimeout(userQuery);
  const userRow = userData && Array.isArray(userData.data) ? userData.data[0] : null;
  const resolvedId = fromId || (userRow && userRow.id ? String(userRow.id) : '');
  if (userRow && typeof userRow.description === 'string') {
    bio = cleanText(userRow.description, 240);
  }

  if (resolvedId) {
    const chanData = await fetchWithTimeout(`${HELIX_CHANNELS_URL}?broadcaster_id=${encodeURIComponent(resolvedId)}`);
    const chanRow = chanData && Array.isArray(chanData.data) ? chanData.data[0] : null;
    if (chanRow) {
      gameName = cleanText(chanRow.game_name || '', 80);
      streamTitle = cleanText(chanRow.title || '', 120);
    }
  }

  const loginClean = cleanText(fromLogin || (userRow && userRow.login) || '', 40).toLowerCase();
  if (/^[a-z0-9_]{1,25}$/.test(loginClean)) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const gqlRes = await fetchImpl(TWITCH_GQL_URL, {
        method: 'POST',
        headers: {
          'Client-Id': TWITCH_GQL_CLIENT_ID,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: `query{user(login:"${loginClean}"){channel{socialMedias{title url}}}}`,
        }),
        signal: controller ? controller.signal : undefined,
      });
      if (gqlRes && gqlRes.ok) {
        const gqlData = await gqlRes.json();
        const rawList = gqlData && gqlData.data && gqlData.data.user && gqlData.data.user.channel
          ? gqlData.data.user.channel.socialMedias
          : null;
        if (Array.isArray(rawList)) {
          socialLinks = rawList
            .filter((item) => item && typeof item.url === 'string' && /^https?:\/\//i.test(item.url.trim()))
            .slice(0, 2)
            .map((item) => ({
              title: cleanText(item.title || 'SNS', 30),
              url: item.url.trim().slice(0, 120),
            }));
        }
      }
    } catch (_) {
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { gameName, streamTitle, bio, socialLinks };
}

/**
 * Generate a unique Twitch raid shoutout using Groq (<= 200 chars, includes channel URL).
 */
async function generateGroqShoutout({
  name,
  login,
  url,
  viewers,
  gameName,
  streamTitle,
  bio,
  socialLinks,
  apiKey,
  model = DEFAULT_MODEL,
  fetchImpl = globalThis.fetch,
}) {
  const key = apiKey || resolveGroqApiKey();
  if (!key) return { ok: false, error: 'no-groq-key', text: '' };

  const snsText = Array.isArray(socialLinks) && socialLinks.length
    ? socialLinks.map((s) => `${s.title}: ${s.url}`).join(', ')
    : '';

  const details = [
    `Streamer name: ${name || login}`,
    `Channel URL: ${url}`,
    `Viewers: ${viewers}`,
    gameName ? `Last played game/category: ${gameName}` : '',
    streamTitle ? `Last stream title: ${streamTitle}` : '',
    bio ? `Profile bio: ${bio}` : '',
    snsText ? `SNS / Website links: ${snsText}` : '',
  ].filter(Boolean).join('\n');

  const systemPrompt = [
    'You write a short, friendly, natural English Twitch chat shoutout when another streamer raids the channel.',
    'Rules:',
    '- Output ONLY the single chat message text (no quotes, no markdown, no explanation).',
    '- Must include the exact Channel URL.',
    '- Include one of their SNS/Website URLs if provided and space allows.',
    '- Keep it under 190 characters total so it fits Twitch chat.',
    '- Mention their last played game or bio naturally if provided.',
  ].join('\n');

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetchImpl(GROQ_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.85,
        max_tokens: 90,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: details },
        ],
      }),
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) return { ok: false, error: `groq-http-${res.status}`, text: '' };
    const data = await res.json();
    const raw = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
    let text = cleanText(raw, MAX_COMMENT_LENGTH).replace(/^["']|["']$/g, '').trim();
    if (!text) return { ok: false, error: 'empty-ai-reply', text: '' };
    if (url && !text.includes(url)) {
      const suffix = ` ${url}`;
      text = `${text.slice(0, MAX_COMMENT_LENGTH - suffix.length).trim()}${suffix}`;
    }
    if (text.length > MAX_COMMENT_LENGTH) {
      text = `${text.slice(0, MAX_COMMENT_LENGTH - 1)}…`;
    }
    return { ok: true, error: '', text };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'groq-failed', text: '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_MODEL,
  resolveGroqApiKey,
  fetchRaiderProfile,
  generateGroqShoutout,
};
