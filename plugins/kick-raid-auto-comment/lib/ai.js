'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fetchKickChannelV2 } = require('./realtime');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const KICK_CHANNELS_URL = 'https://api.kick.com/public/v1/channels';
const DEFAULT_MODEL = 'qwen/qwen3.8-27b';
const MAX_COMMENT_LENGTH = 200;
const REQUEST_TIMEOUT_MS = 8000;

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

function extractSocialLinksFromUser(user, bioText) {
  const links = [];
  const push = (val) => {
    if (typeof val === 'string' && val.trim() && !links.includes(val.trim())) {
      links.push(val.trim());
    }
  };
  if (user && typeof user === 'object') {
    if (user.twitter) push(`https://x.com/${String(user.twitter).replace(/^@/, '')}`);
    if (user.youtube) push(String(user.youtube).startsWith('http') ? user.youtube : `https://youtube.com/${String(user.youtube).replace(/^@/, '')}`);
    if (user.instagram) push(`https://instagram.com/${String(user.instagram).replace(/^@/, '')}`);
    if (user.tiktok) push(`https://tiktok.com/@${String(user.tiktok).replace(/^@/, '')}`);
    if (user.discord) push(String(user.discord).startsWith('http') ? user.discord : `https://discord.gg/${user.discord}`);
  }
  if (typeof bioText === 'string') {
    const matches = bioText.match(/https?:\/\/[^\s<>"')]+/gi) || [];
    for (const m of matches) {
      push(m.replace(/[.,;!?]+$/, ''));
      if (links.length >= 4) break;
    }
  }
  return links.slice(0, 4);
}

async function fetchKickRaiderProfile({
  fromLogin,
  secrets,
  fetchImpl = globalThis.fetch,
  fetchChannelV2 = fetchKickChannelV2,
}) {
  const slug = typeof fromLogin === 'string' ? fromLogin.trim().toLowerCase() : '';
  if (!slug) return { gameName: '', streamTitle: '', bio: '', socialLinks: [] };

  const v2 = await fetchChannelV2(slug);
  if (v2) {
    const liveCats = v2.livestream && Array.isArray(v2.livestream.categories) ? v2.livestream.categories : [];
    const recentCats = Array.isArray(v2.recent_categories) ? v2.recent_categories : [];
    const cat = liveCats[0] || recentCats[0] || null;
    const gameName = cat && typeof cat.name === 'string' ? cleanText(cat.name, 80) : '';
    const streamTitle = v2.livestream && typeof v2.livestream.session_title === 'string'
      ? cleanText(v2.livestream.session_title, 140)
      : '';
    const rawBio = v2.user && typeof v2.user.bio === 'string' ? v2.user.bio : '';
    const bio = cleanText(rawBio, 240);
    const socialLinks = extractSocialLinksFromUser(v2.user, rawBio);
    return { gameName, streamTitle, bio, socialLinks };
  }

  // Fallback to official Kick Public API if available
  if (secrets && typeof secrets.get === 'function') {
    try {
      const got = await secrets.get('kick.oauth');
      const raw = typeof got === 'string' ? got : (got && got.ok === true && typeof got.value === 'string' ? got.value : '');
      const oauth = raw ? JSON.parse(raw) : null;
      if (oauth && oauth.access_token) {
        const res = await fetchImpl(`${KICK_CHANNELS_URL}?slug=${encodeURIComponent(slug)}`, {
          headers: { Authorization: `Bearer ${oauth.access_token}`, Accept: 'application/json' },
        });
        if (res.ok) {
          const json = await res.json();
          const row = json && Array.isArray(json.data) ? json.data[0] : null;
          if (row) {
            const rawBio = typeof row.channel_description === 'string' ? row.channel_description : '';
            return {
              gameName: row.category && typeof row.category.name === 'string' ? cleanText(row.category.name, 80) : '',
              streamTitle: typeof row.stream_title === 'string' ? cleanText(row.stream_title, 140) : '',
              bio: cleanText(rawBio, 240),
              socialLinks: extractSocialLinksFromUser(null, rawBio),
            };
          }
        }
      }
    } catch (_) {}
  }

  return { gameName: '', streamTitle: '', bio: '', socialLinks: [] };
}

async function generateHostShoutout({
  host,
  profile,
  apiKey = resolveGroqApiKey(),
  model = DEFAULT_MODEL,
  fetchImpl = globalThis.fetch,
}) {
  if (!apiKey || typeof fetchImpl !== 'function') return '';
  const name = (host && (host.fromName || host.fromLogin)) || '配信者';
  const login = (host && host.fromLogin) || '';
  const viewers = host && Number.isFinite(Number(host.viewers)) ? Math.max(0, Math.floor(Number(host.viewers))) : 0;
  const channelUrl = login ? `https://kick.com/${login}` : 'https://kick.com/';
  const gameName = profile && profile.gameName ? profile.gameName : '';
  const streamTitle = profile && profile.streamTitle ? profile.streamTitle : '';
  const bio = profile && profile.bio ? profile.bio : '';
  const socialLinks = profile && Array.isArray(profile.socialLinks) ? profile.socialLinks : [];

  const facts = [
    `配信者名: ${name}`,
    `KickチャンネルURL: ${channelUrl}`,
    `連れてきた視聴者数: ${viewers}人`,
    gameName ? `直近のゲーム・カテゴリ: ${gameName}` : '直近のゲーム・カテゴリ: 不明',
    streamTitle ? `配信タイトル: ${streamTitle}` : '',
    bio ? `自己紹介(プロフィール): ${bio}` : '',
    socialLinks.length ? `SNS・Webリンク: ${socialLinks.join(' , ')}` : '',
  ].filter(Boolean).join('\n');

  const systemPrompt = [
    'You are a friendly, energetic Kick stream co-host.',
    'Write ONE short, warm shoutout message in natural English to welcome a streamer who just hosted/raided the channel.',
    'Requirements:',
    '1. Output ONLY the chat message text (no quotes, no prefix, no explanation, no thinking tags).',
    '2. Keep it strictly under 180 characters (hard max 200 characters).',
    '3. Include their Kick channel URL verbatim once.',
    '4. Mention their recent game/category if known.',
    '5. Highlight one detail from their bio or social/website links if available (still under 200 chars).',
    '6. Vary your phrasing every time so it sounds fresh and genuine, never robotic.',
  ].join('\n');

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    const res = await fetchImpl(GROQ_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.9,
        max_tokens: 220,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: facts },
        ],
      }),
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) return '';
    const json = await res.json();
    const rawText = json && json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : '';
    let text = String(rawText || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/^["「『]|["」』]$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    if (!text.includes(channelUrl)) {
      text = `${text} ${channelUrl}`.trim();
    }
    if (text.length > MAX_COMMENT_LENGTH) {
      text = `${text.slice(0, MAX_COMMENT_LENGTH - 1)}…`;
    }
    return text;
  } catch (_) {
    return '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  resolveGroqApiKey,
  extractSocialLinksFromUser,
  fetchKickRaiderProfile,
  generateHostShoutout,
};
