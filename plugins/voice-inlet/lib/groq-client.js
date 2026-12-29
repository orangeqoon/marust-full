'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

function resolveApiKey() {
  if (process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim()) {
    return process.env.GROQ_API_KEY.trim();
  }

  const parseEnvFile = (envPath) => {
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
    return '';
  };

  // リポジトリルートを遡って探す（ハードコード絶対パスは使用しない）
  let dir = __dirname;
  for (let i = 0; i < 12; i++) {
    const envFile = path.join(dir, '.env');
    const val = parseEnvFile(envFile);
    if (val) return val;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // fallback: process.cwd()/.env
  const cwdEnv = path.join(process.cwd(), '.env');
  const cwdVal = parseEnvFile(cwdEnv);
  if (cwdVal) return cwdVal;

  return '';
}

const ALLOWED_INTENTS = new Set([
  'set_timer',
  'stop_timer',
  'start_timer',
  'reset_timer',
  'set_title',
  'none'
]);

const DEFAULT_MODEL_POOL = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'allam-2-7b'
];

function parseResetMs(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return 15 * 60 * 1000;
  let totalMs = 0;
  const h = headerValue.match(/(\d+(?:\.\d+)?)h/);
  const m = headerValue.match(/(\d+(?:\.\d+)?)m(?!s)/);
  const s = headerValue.match(/(\d+(?:\.\d+)?)s/);
  if (h) totalMs += Number(h[1]) * 3600 * 1000;
  if (m) totalMs += Number(m[1]) * 60 * 1000;
  if (s) totalMs += Number(s[1]) * 1000;
  return totalMs > 0 ? Math.min(totalMs, 24 * 3600 * 1000) : 15 * 60 * 1000;
}

function createGroqClient(options) {
  const opts = options || {};
  const apiKey = (opts.apiKey != null ? opts.apiKey : resolveApiKey()).trim();
  const initialModel = opts.model || DEFAULT_MODEL_POOL[0];
  const rawPool = Array.isArray(opts.models) && opts.models.length
    ? opts.models
    : [initialModel, ...DEFAULT_MODEL_POOL];
  const modelPool = Array.from(new Set(rawPool.filter((m) => typeof m === 'string' && m.trim())));
  let activeModel = modelPool[0];
  const modelCooldowns = new Map();
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 2500;
  const httpRequest = typeof opts.httpsRequest === 'function' ? opts.httpsRequest : https.request;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};

  function isAvailable() {
    return Boolean(apiKey);
  }

  function candidateModels() {
    const now = nowFn();
    const available = [];
    for (const m of modelPool) {
      const until = modelCooldowns.get(m) || 0;
      if (until <= now) available.push(m);
    }
    if (available.length === 0) return [activeModel];
    // Start with activeModel if it is still available
    const idx = available.indexOf(activeModel);
    if (idx > 0) {
      return [activeModel, ...available.slice(0, idx), ...available.slice(idx + 1)];
    }
    return available;
  }

  function postChatOnce(targetModel, messages, maxTokens) {
    const payload = JSON.stringify({
      model: targetModel,
      messages,
      response_format: { type: 'json_object' },
      temperature: 0.0,
      max_tokens: maxTokens || 100
    });

    return new Promise((resolve) => {
      let resolved = false;
      const safeResolve = (res) => {
        if (resolved) return;
        resolved = true;
        resolve(res);
      };

      try {
        const req = httpRequest({
          hostname: 'api.groq.com',
          path: '/openai/v1/chat/completions',
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        }, (res) => {
          res.setEncoding('utf8');
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              const resetHeader = res.headers && (res.headers['x-ratelimit-reset-requests'] || res.headers['retry-after']);
              safeResolve({
                ok: false,
                statusCode: res.statusCode,
                resetMs: parseResetMs(typeof resetHeader === 'string' ? resetHeader : ''),
                error: `http-${res.statusCode}`
              });
              return;
            }
            try {
              const parsed = JSON.parse(body);
              let content = parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.content;
              if (!content) {
                safeResolve({ ok: false, error: 'empty-response' });
                return;
              }
              content = String(content).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
              const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
              if (fenced && fenced[1]) content = fenced[1].trim();
              safeResolve({ ok: true, model: targetModel, data: JSON.parse(content) });
            } catch (_) {
              safeResolve({ ok: false, error: 'parse-failed' });
            }
          });
        });

        req.on('error', (err) => {
          safeResolve({ ok: false, error: (err && err.message) || 'network-error' });
        });

        req.setTimeout(timeoutMs, () => {
          req.destroy();
          safeResolve({ ok: false, error: 'timeout' });
        });

        req.write(payload);
        req.end();
      } catch (err) {
        safeResolve({ ok: false, error: (err && err.message) || 'request-failed' });
      }
    });
  }

  async function postChatJson(messages, maxTokens) {
    const candidates = candidateModels();
    let lastRes = { ok: false, error: 'no-models' };
    for (let i = 0; i < candidates.length; i += 1) {
      const targetModel = candidates[i];
      const res = await postChatOnce(targetModel, messages, maxTokens);
      if (res.ok) {
        activeModel = targetModel;
        return res;
      }
      lastRes = res;
      if (res.statusCode === 429 || res.statusCode === 404) {
        const cooldownMs = res.resetMs || 15 * 60 * 1000;
        modelCooldowns.set(targetModel, nowFn() + cooldownMs);
        const nextModel = candidates[i + 1] || null;
        if (nextModel) {
          activeModel = nextModel;
          logger('warn', `Groq ${res.error} on ${targetModel} -> モデル自動切替: ${nextModel}`);
        } else {
          logger('warn', `Groq ${res.error} on ${targetModel} (代替モデル枯渇)`);
        }
        continue;
      }
      return res;
    }
    return lastRes;
  }

  async function extractIntent(text) {
    if (!isAvailable()) {
      return { intent: 'none', params: {}, error: 'api-key-missing' };
    }
    if (!text || typeof text !== 'string' || !text.trim()) {
      return { intent: 'none', params: {}, error: 'empty-text' };
    }

    const res = await postChatJson([
      {
        role: 'system',
        content: 'You are a voice command intent extractor for a live streaming control system. Analyze the user speech and extract intent in JSON. Allowed intents: \'set_timer\' (with \'minutes\' integer), \'stop_timer\', \'start_timer\', \'reset_timer\', \'set_title\' (with \'title\' string), or \'none\'. Return strictly JSON with format {"intent": string, "params": object}.'
      },
      {
        role: 'user',
        content: text
      }
    ], 100);

    if (!res.ok) {
      return { intent: 'none', params: {}, error: res.error };
    }

    const intentObj = res.data || {};
    let intent = typeof intentObj.intent === 'string' ? intentObj.intent.trim() : 'none';
    if (!ALLOWED_INTENTS.has(intent)) {
      intent = 'none';
    }

    let params = intentObj.params && typeof intentObj.params === 'object' ? intentObj.params : {};

    if (intent === 'set_timer') {
      const minutes = parseInt(params.minutes, 10);
      if (Number.isFinite(minutes) && minutes > 0) {
        params = { minutes };
      } else {
        intent = 'none';
        params = {};
      }
    } else if (intent === 'set_title') {
      const title = typeof params.title === 'string' ? params.title.trim() : '';
      if (title) {
        params = { title };
      } else {
        intent = 'none';
        params = {};
      }
    }

    return { intent, params };
  }

  async function normalizeTitle(rawTitle) {
    const fallback = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!fallback) {
      return { ok: false, title: '', error: 'empty-title' };
    }
    if (!isAvailable()) {
      return { ok: false, title: fallback, error: 'api-key-missing' };
    }

    const res = await postChatJson([
      {
        role: 'system',
        content: [
          'You format live stream titles transcribed from speech recognition into bilingual "Japanese : English" format.',
          'If the input contains Japanese, keep the Japanese part natural and append a concise, natural English translation separated by " : " (e.g. "まったり落書き" -> "まったり落書き : Relaxed Doodling", "部屋掃除" -> "部屋掃除 : Tidying Up Room", "落書きドゥードゥリング" -> "落書き : Doodling").',
          'If the input is already pure English (no Japanese), just fix English spelling/capitalization without adding Japanese.',
          'Return strictly JSON: {"title": string}.'
        ].join(' ')
      },
      {
        role: 'user',
        content: fallback
      }
    ], 160);

    if (!res.ok || !res.data || typeof res.data.title !== 'string') {
      return { ok: false, title: fallback, error: res.error || 'invalid-response' };
    }

    const normalized = res.data.title.trim();
    if (!normalized || normalized.length > 160) {
      return { ok: false, title: fallback, error: 'invalid-title' };
    }

    return { ok: true, title: normalized };
  }

  async function judgeAndNormalizeTitle(rawCandidate, fullUtterance) {
    const fallback = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
    if (!fallback) {
      return { ok: false, isTitle: false, title: '', error: 'empty-title' };
    }
    if (!isAvailable()) {
      return { ok: false, isTitle: true, title: fallback, error: 'api-key-missing' };
    }

    const res = await postChatJson([
      {
        role: 'system',
        content: [
          'You judge whether a voice utterance after a stream-title wake word is actually setting a new live stream title, vs casual conversation, a complaint, or a question about the title feature.',
          'The streamer primarily does drawing, illustration, manga, art practice, chatting, gaming, and coding streams.',
          'Examples that are NOT a title (return {"isTitle":false,"title":""}): "上手くいかないな", "どうなってるの", "変わってないんだけど", "失敗したかな", "確認して".',
          'IMPORTANT — Speech-recognition error correction: Chrome STT often produces absurd homophones or split words. If the candidate looks unnatural or nonsensical as a live stream title, fix obvious phonetic/homophone errors into natural Japanese using stream context before translating (e.g. "への練習" -> "絵の練習", "賃貸 練習の絵" -> "人体練習の絵").',
          'If the phrase is still clearly garbled noise that cannot be safely understood as a stream title, return {"isTitle":false,"title":""}.',
          'If the title already makes sense in Japanese, keep it natural without over-editing.',
          'For valid titles containing Japanese, append a concise, natural English translation separated by " : " (e.g. "絵の練習" -> "絵の練習 : Drawing Practice", "人体練習の絵" -> "人体練習の絵 : Anatomy Practice Drawing", "漫画 考える" -> "漫画 考える : Thinking of Manga Ideas", "落書きドゥードリング" -> "落書き : Doodling", "ライブコーディング" -> "Live Coding").',
          'If the title is pure English or katakana English, output clean English.',
          'Return strictly JSON: {"isTitle": boolean, "title": string}.'
        ].join(' ')
      },
      {
        role: 'user',
        content: JSON.stringify({ candidate: fallback, utterance: String(fullUtterance || fallback) })
      }
    ], 160);

    if (!res.ok || !res.data || typeof res.data.isTitle !== 'boolean') {
      return { ok: false, isTitle: true, title: fallback, error: res.error || 'invalid-response' };
    }

    if (!res.data.isTitle) {
      return { ok: true, isTitle: false, title: '' };
    }

    const normalized = typeof res.data.title === 'string' ? res.data.title.trim() : '';
    if (!normalized || normalized.length > 100) {
      return { ok: true, isTitle: true, title: fallback };
    }
    return { ok: true, isTitle: true, title: normalized };
  }

const CATEGORY_JA_ALIASES = {
  '雑談': 'Just Chatting',
  'アート': 'Art',
  'お絵描き': 'Art',
  '落書き': 'Art',
  'イラスト': 'Art',
  'リングフィット': 'Ring Fit Adventure',
  'リングフィットアドベンチャー': 'Ring Fit Adventure',
  '睡眠': "I'm Only Sleeping",
  '寝る': "I'm Only Sleeping",
  '開発': 'Software and Game Development',
  'プログラミング': 'Software and Game Development',
  'ゲーム開発': 'Software and Game Development',
  '作業': 'Co-working & Study',
  '勉強': 'Co-working & Study'
};

  async function resolveCategory(rawCategory, favorites) {
    const fallback = typeof rawCategory === 'string' ? rawCategory.trim() : '';
    if (!fallback) {
      return { ok: false, category: '', matchedFrom: 'none', error: 'empty-category' };
    }
    const favList = Array.isArray(favorites) ? favorites.filter(c => typeof c === 'string' && c.trim()) : [];
    const exact = favList.find(c => c.toLowerCase() === fallback.toLowerCase());
    if (exact) {
      return { ok: true, category: exact, matchedFrom: 'favorites' };
    }
    const alias = CATEGORY_JA_ALIASES[fallback];
    if (alias) {
      const favAlias = favList.find(c => c.toLowerCase() === alias.toLowerCase());
      if (favAlias) {
        return { ok: true, category: favAlias, matchedFrom: 'favorites' };
      }
    }
    if (!isAvailable()) {
      return { ok: false, category: fallback, matchedFrom: 'fallback', error: 'api-key-missing' };
    }

    const res = await postChatJson([
      {
        role: 'system',
        content: 'You match a spoken live stream category (in Japanese or English) to the closest category. First check the provided "favorites" list: if any favorite matches by meaning, translation, or abbreviation (e.g. "アート" -> "Art", "雑談" -> "Just Chatting", "リングフィット" -> "Ring Fit Adventure", "勉強" -> "Co-working & Study"), return that exact string from "favorites" with matchedFrom="favorites". Only if NONE of the favorites fit, return the closest standard Twitch/streaming category name (e.g. "マイクラ" -> "Minecraft") with matchedFrom="fallback". Return strictly JSON: {"category": string, "matchedFrom": "favorites" | "fallback"}.'
      },
      {
        role: 'user',
        content: JSON.stringify({ spoken: fallback, favorites: favList })
      }
    ], 100);

    if (!res.ok || !res.data || typeof res.data.category !== 'string') {
      return { ok: false, category: fallback, matchedFrom: 'fallback', error: res.error || 'invalid-response' };
    }

    const category = res.data.category.trim();
    if (!category || category.length > 200) {
      return { ok: false, category: fallback, matchedFrom: 'fallback', error: 'invalid-category' };
    }

    const matchedFrom = res.data.matchedFrom === 'favorites' && favList.includes(category)
      ? 'favorites'
      : 'fallback';
    return { ok: true, category, matchedFrom };
  }

  return {
    isAvailable,
    extractIntent,
    normalizeTitle,
    judgeAndNormalizeTitle,
    resolveCategory,
    getModel: () => activeModel,
    getModels: () => modelPool.slice()
  };
}

module.exports = {
  createGroqClient,
  resolveApiKey,
  DEFAULT_MODEL_POOL
};
