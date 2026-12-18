'use strict';

/**
 * タイトルの多言語翻訳クライアント（Groq OpenAI互換 API）。
 *  - .env（親ディレクトリを最大12階層遡及）または環境変数 GROQ_API_KEY を参照（絶対パス非使用）。
 *  - 1回の呼び出しで必要な複数言語（en / ko / ru）をまとめて JSON 取得する。
 *  - メモリキャッシュ・429/404 モデル自動切替・タイムアウト時の安全フォールバックを内蔵。
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const DEFAULT_MODEL_POOL = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'allam-2-7b'
];

const SUPPORTED_LANGS = new Set(['en', 'ko', 'ru']);
const CACHE_MAX = 64;
const CACHE_TTL_MS = 10 * 60 * 1000;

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
    } catch (_) { /* ignore */ }
    return '';
  };

  let dir = __dirname;
  for (let i = 0; i < 12; i += 1) {
    const val = parseEnvFile(path.join(dir, '.env'));
    if (val) return val;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return parseEnvFile(path.join(process.cwd(), '.env'));
}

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

function cleanTranslation(value) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  text = text.replace(/^[「『"']|[」』"']$/g, '').trim();
  if (!text) return '';
  return text.length > 140 ? text.slice(0, 140).trim() : text;
}

function createTitleTranslator(options) {
  const opts = options || {};
  const apiKey = (opts.apiKey != null ? String(opts.apiKey) : resolveApiKey()).trim();
  const initialModel = opts.model || DEFAULT_MODEL_POOL[0];
  const rawPool = Array.isArray(opts.models) && opts.models.length
    ? opts.models
    : [initialModel, ...DEFAULT_MODEL_POOL];
  const modelPool = Array.from(new Set(rawPool.filter((m) => typeof m === 'string' && m.trim())));
  let activeModel = modelPool[0] || DEFAULT_MODEL_POOL[0];
  const modelCooldowns = new Map();
  const cache = new Map();
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 3500;
  const httpRequest = typeof opts.httpsRequest === 'function' ? opts.httpsRequest : https.request;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};

  function isAvailable() {
    return Boolean(apiKey);
  }

  function candidateModels() {
    const now = nowFn();
    const available = [];
    for (const m of modelPool) {
      if ((modelCooldowns.get(m) || 0) <= now) available.push(m);
    }
    if (available.length === 0) return [activeModel];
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
      max_tokens: maxTokens || 220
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
            Authorization: 'Bearer ' + apiKey,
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
                error: 'http-' + res.statusCode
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
        modelCooldowns.set(targetModel, nowFn() + (res.resetMs || 15 * 60 * 1000));
        const nextModel = candidates[i + 1] || null;
        if (nextModel) {
          activeModel = nextModel;
          logger('warn', `Groq ${res.error} on ${targetModel} -> モデル自動切替: ${nextModel}`);
        }
        continue;
      }
      return res;
    }
    return lastRes;
  }

  function readCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowFn()) {
      cache.delete(key);
      return null;
    }
    // LRU 順を維持
    cache.delete(key);
    cache.set(key, entry);
    return Object.assign({}, entry.translations);
  }

  function writeCache(key, translations) {
    if (cache.size >= CACHE_MAX) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, {
      translations: Object.assign({}, translations),
      expiresAt: nowFn() + CACHE_TTL_MS
    });
  }

  async function translateTitle(sourceText, langs) {
    const text = typeof sourceText === 'string' ? sourceText.trim() : '';
    const wanted = Array.from(new Set(
      (Array.isArray(langs) ? langs : []).filter((code) => SUPPORTED_LANGS.has(code))
    )).sort();

    if (!text || wanted.length === 0) {
      return { ok: true, translations: {} };
    }

    const cacheKey = text + '\0' + wanted.join(',');
    const hit = readCache(cacheKey);
    if (hit) {
      return { ok: true, translations: hit, cached: true };
    }

    if (!isAvailable()) {
      return { ok: false, translations: {}, error: 'api-key-missing' };
    }

    const res = await postChatJson([
      {
        role: 'system',
        content: [
          'You translate a live stream title into the requested target languages for streaming platforms.',
          'Supported language codes: "en" (natural concise English), "ko" (natural concise Korean), "ru" (natural concise Russian).',
          'Keep the translation concise and natural as a livestream title. Do not add quotes or explanations.',
          'Return strictly a JSON object containing only the requested language keys.'
        ].join(' ')
      },
      {
        role: 'user',
        content: JSON.stringify({ title: text, targets: wanted })
      }
    ], 240);

    if (!res.ok || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      return { ok: false, translations: {}, error: res.error || 'invalid-response' };
    }

    const translations = {};
    for (const code of wanted) {
      const val = cleanTranslation(res.data[code]);
      if (val) translations[code] = val;
    }

    if (Object.keys(translations).length === 0) {
      return { ok: false, translations: {}, error: 'empty-translations' };
    }

    writeCache(cacheKey, translations);
    return { ok: true, translations };
  }

  return {
    isAvailable,
    translateTitle,
    getModel: () => activeModel,
    getModels: () => modelPool.slice()
  };
}

module.exports = {
  createTitleTranslator,
  resolveApiKey,
  DEFAULT_MODEL_POOL,
  SUPPORTED_LANGS
};
