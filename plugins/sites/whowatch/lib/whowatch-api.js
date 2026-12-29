'use strict';

/**
 * ふわっち（Whowatch）内部 API クライアント。
 * 通信先は https://api.whowatch.tv/lives のみ。リダイレクトは追わない。
 * Cookie / X-WHOWATCH-DEVICE-ID の値はログ・エラー・UI・返却値へ一切出さない。
 */

const API_ORIGIN = 'https://api.whowatch.tv';
const PUBLISH_URL = API_ORIGIN + '/lives';
const REQUEST_TIMEOUT_MS = 15000;
const MAX_BODY = 512 * 1024;
const MAX_SECRET = 64 * 1024;
const MAX_TITLE_LEN = 30;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const JP_RE = /[\u3040-\u30ff\u3400-\u9fff]/;
const LATIN_RE = /[A-Za-z]/;
const NON_EN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/;

const DEFAULT_SLOT_CONFIG = Object.freeze({
  liveType: 'MOVIE',
  gameTitleId: 0,
  gameTitleName: '',
  gameIsMiscellaneous: false,
  title: 'ラクガキ',
  categoryId: 156,
  tags: '雑談,顔出し',
  telop: '',
  publishServerId: 116,
  liveStyle: 4,
  automaticExtension: true,
  notifyFollower: true,
  thumbnailType: 'SELECT',
  mute: false,
  autoRestart: false,
  autoStartOnObs: true,
  autoSwitchGameMode: true
});

const NON_GAME_CATEGORIES = new Set([
  'just chatting', 'chatting', 'talk', '雑談',
  'art', 'drawing', 'illustration', 'お絵描き', 'おえかき', 'イラスト', 'ラクガキ', 'らくがき',
  'co-working & study', 'coworking & study', 'study', 'work', 'working', '作業', '作業配信', '勉強',
  "i'm only sleeping", 'im only sleeping', 'sleeping', 'sleep', '睡眠', '寝る', '寝配信',
  'music', '音楽', 'radio', 'ラジオ',
  'software and game development', 'programming', 'coding', 'development', '開発', 'プログラミング',
  'irl', 'outside', '外配信', 'cooking', '料理', '食事', '飯', 'その他', 'other'
]);

function normCatText(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[\s　\-_:：/\\]+/g, '').trim();
}

function classifyWhowatchCategory(rawCategory, gameTitles) {
  const raw = typeof rawCategory === 'string' ? rawCategory.replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim() : '';
  if (!raw) return { liveType: 'MOVIE', gameTitleId: 0, gameTitleName: '', gameIsMiscellaneous: false, matchedBy: 'empty' };
  const lower = raw.toLowerCase().trim();
  if (NON_GAME_CATEGORIES.has(lower)) {
    return { liveType: 'MOVIE', gameTitleId: 0, gameTitleName: '', gameIsMiscellaneous: false, matchedBy: 'non-game' };
  }
  const needle = normCatText(raw);
  const items = Array.isArray(gameTitles) ? gameTitles : [];
  let hit = items.find((g) => g && !g.isMiscellaneous && (normCatText(g.title) === needle || (g.kana && normCatText(g.kana) === needle)));
  if (!hit && needle.length >= 3) {
    hit = items.find((g) => g && !g.isMiscellaneous && (
      normCatText(g.title).includes(needle)
      || (normCatText(g.title).length >= 3 && needle.includes(normCatText(g.title)))
      || (g.kana && normCatText(g.kana).includes(needle))
    ));
  }
  if (hit && hit.id > 0) {
    return {
      liveType: 'GAME',
      gameTitleId: Number(hit.id),
      gameTitleName: hit.title || raw,
      gameIsMiscellaneous: hit.isMiscellaneous === true,
      matchedBy: 'catalog'
    };
  }
  const misc = items.find((g) => g && g.isMiscellaneous === true && g.id > 0);
  if (misc) {
    return {
      liveType: 'GAME',
      gameTitleId: Number(misc.id),
      gameTitleName: clip(raw, 100),
      gameIsMiscellaneous: true,
      matchedBy: 'misc'
    };
  }
  return {
    liveType: 'GAME',
    gameTitleId: 0,
    gameTitleName: clip(raw, 100),
    gameIsMiscellaneous: true,
    matchedBy: 'misc-unresolved'
  };
}

function clip(value, max) {
  return Array.from(value == null ? '' : String(value)).slice(0, max).join('');
}

/**
 * ふわっち向けにタイトルを上限文字数以内へ収める。
 * 「日本語 : English」形式の場合、日本語先頭は維持し英語の末尾を削る。
 * 英語が残らない場合は区切り文字ごと外して日本語のみ返す。
 */
function fitWhowatchTitle(rawValue, maxLenInput) {
  const maxLen = Number.isInteger(maxLenInput) && maxLenInput > 0 ? maxLenInput : MAX_TITLE_LEN;
  const cleaned = String(rawValue == null ? '' : rawValue).replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return '';
  const allChars = Array.from(cleaned);
  if (allChars.length <= maxLen) return cleaned;

  const sep = ' : ';
  const sepIdx = cleaned.lastIndexOf(sep);
  if (sepIdx > 0) {
    const left = cleaned.slice(0, sepIdx).trim();
    const right = cleaned.slice(sepIdx + sep.length).trim();
    if (left && right && JP_RE.test(left) && LATIN_RE.test(right) && !NON_EN_RE.test(right)) {
      const leftChars = Array.from(left);
      if (leftChars.length >= maxLen) return leftChars.slice(0, maxLen).join('').trim();
      const avail = maxLen - leftChars.length - sep.length;
      if (avail <= 0) return left;
      const rightChars = Array.from(right);
      if (rightChars.length <= avail) return left + sep + right;
      let trimmedEn = rightChars.slice(0, avail).join('');
      const lastSpace = trimmedEn.lastIndexOf(' ');
      if (lastSpace >= Math.floor(avail * 0.5)) {
        trimmedEn = trimmedEn.slice(0, lastSpace);
      }
      trimmedEn = trimmedEn.replace(/[\s,.;:\-_/]+$/g, '').trim();
      return trimmedEn ? (left + sep + trimmedEn) : left;
    }
  }
  return allChars.slice(0, maxLen).join('').trim();
}

function toInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function normalizeSlotConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const title = typeof src.title === 'string' && src.title.trim() ? fitWhowatchTitle(src.title.trim(), MAX_TITLE_LEN) : DEFAULT_SLOT_CONFIG.title;
  const tags = typeof src.tags === 'string' ? clip(src.tags.replace(/[\r\n]/g, '').trim(), 200) : DEFAULT_SLOT_CONFIG.tags;
  const telop = typeof src.telop === 'string' ? clip(src.telop.replace(/[\r\n]/g, '').trim(), 100) : '';
  const thumbnailType = typeof src.thumbnailType === 'string' && /^[A-Z_]{1,24}$/.test(src.thumbnailType.trim())
    ? src.thumbnailType.trim()
    : DEFAULT_SLOT_CONFIG.thumbnailType;
  const liveType = src.liveType === 'GAME' ? 'GAME' : 'MOVIE';
  const gameTitleId = toInt(src.gameTitleId, 0, 0, 999999999);
  const gameTitleName = typeof src.gameTitleName === 'string' ? clip(src.gameTitleName.replace(/[\r\n]/g, '').trim(), 100) : '';
  const gameIsMiscellaneous = src.gameIsMiscellaneous === true;
  return {
    liveType,
    gameTitleId,
    gameTitleName,
    gameIsMiscellaneous,
    title,
    categoryId: toInt(src.categoryId, DEFAULT_SLOT_CONFIG.categoryId, 1, 999999),
    tags,
    telop,
    publishServerId: toInt(src.publishServerId, DEFAULT_SLOT_CONFIG.publishServerId, 1, 999999),
    liveStyle: toInt(src.liveStyle, DEFAULT_SLOT_CONFIG.liveStyle, 0, 99),
    automaticExtension: typeof src.automaticExtension === 'boolean' ? src.automaticExtension : DEFAULT_SLOT_CONFIG.automaticExtension,
    notifyFollower: typeof src.notifyFollower === 'boolean' ? src.notifyFollower : DEFAULT_SLOT_CONFIG.notifyFollower,
    thumbnailType,
    mute: src.mute === true,
    autoRestart: src.autoRestart === true,
    autoStartOnObs: typeof src.autoStartOnObs === 'boolean' ? src.autoStartOnObs : DEFAULT_SLOT_CONFIG.autoStartOnObs,
    autoSwitchGameMode: typeof src.autoSwitchGameMode === 'boolean' ? src.autoSwitchGameMode : DEFAULT_SLOT_CONFIG.autoSwitchGameMode
  };
}

function unwrapSecretText(raw) {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof raw.value === 'string') return raw.value;
  return '';
}

function parseCookieHeader(rawCookie) {
  const text = unwrapSecretText(rawCookie).trim();
  if (!text || text.length > MAX_SECRET) return '';
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      const bag = obj && obj.cookies && typeof obj.cookies === 'object' && !Array.isArray(obj.cookies)
        ? obj.cookies
        : obj;
      if (bag && typeof bag === 'object' && !Array.isArray(bag)) {
        const pairs = [];
        for (const key of Object.keys(bag)) {
          const val = bag[key];
          if (typeof val === 'string' && /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]{1,128}$/.test(key) && !/[\r\n;\u0000]/.test(val)) {
            pairs.push(key + '=' + val);
          }
        }
        return pairs.join('; ');
      }
    } catch (_) {
      return '';
    }
  }
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) {
        const pairs = [];
        for (const c of arr) {
          if (c && typeof c.name === 'string' && typeof c.value === 'string' && !/[\r\n;\u0000]/.test(c.value)) {
            pairs.push(c.name + '=' + c.value);
          }
        }
        return pairs.join('; ');
      }
    } catch (_) {
      return '';
    }
  }
  return /[\r\n\u0000]/.test(text) ? '' : text;
}

function extractDeviceId(rawCapture) {
  const text = unwrapSecretText(rawCapture).trim();
  if (!text || text.length > MAX_SECRET) return '';
  try {
    const obj = JSON.parse(text);
    const headers = obj && obj.headers && typeof obj.headers === 'object' ? obj.headers : null;
    if (!headers) return '';
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === 'x-whowatch-device-id') {
        const val = String(headers[key] || '').trim();
        if (val && val !== '***REDACTED***' && /^[a-zA-Z0-9_-]{4,128}$/.test(val)) return val;
      }
    }
  } catch (_) {
    return '';
  }
  return '';
}

function buildPublishForm(configInput) {
  const cfg = normalizeSlotConfig(configInput);
  const params = new URLSearchParams();
  params.set('client', '13');
  params.set('live_type', cfg.liveType);
  if (cfg.liveType === 'GAME' && cfg.gameTitleId > 0) {
    params.set('game_title_id', String(cfg.gameTitleId));
    if (cfg.gameIsMiscellaneous && cfg.gameTitleName) {
      params.set('game_title_name', cfg.gameTitleName);
    }
  }
  params.set('category_id', String(cfg.categoryId));
  params.set('title', cfg.title);
  params.set('telop', cfg.telop);
  params.set('tags', cfg.tags);
  params.set('share_twitter', '0');
  params.set('share_message', '');
  params.set('share_facebook', '0');
  params.set('notify_follower', cfg.notifyFollower ? '1' : '0');
  params.set('automatic_extension', cfg.automaticExtension ? '1' : '0');
  params.set('live_guideline_accepted', 'true');
  params.set('publish_server_id', String(cfg.publishServerId));
  params.set('mute', cfg.mute ? '1' : '0');
  params.set('live_styles[0]', String(cfg.liveStyle));
  params.set('thumbnail_type', cfg.thumbnailType);
  return params.toString();
}

function allowedPublishUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.origin === API_ORIGIN && parsed.pathname === '/lives';
  } catch (_) {
    return false;
  }
}

async function publishLive(options) {
  const opts = options || {};
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch-unavailable' };

  const cookieHeader = parseCookieHeader(opts.cookie);
  if (!cookieHeader) return { ok: false, error: 'not-configured' };

  const deviceId = extractDeviceId(opts.capture) || (typeof opts.deviceId === 'string' ? opts.deviceId.trim() : '');
  if (!deviceId) return { ok: false, error: 'missing-device-id' };

  if (!allowedPublishUrl(PUBLISH_URL)) return { ok: false, error: 'bad-url' };

  const cfg = normalizeSlotConfig(opts.config);
  if (cfg.liveType === 'GAME' && !(cfg.gameTitleId > 0)) {
    return { ok: false, error: 'game-title-required' };
  }

  const body = buildPublishForm(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetchFn(PUBLISH_URL, {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        'Accept': 'application/json, text/plain, */*',
        'X-WHOWATCH-DEVICE-ID': deviceId,
        'Cookie': cookieHeader,
        'Origin': 'https://whowatch.tv',
        'Referer': 'https://whowatch.tv/publish',
        'User-Agent': UA
      },
      body
    });
    const status = Number(resp && resp.status) || 0;
    if (status === 401 || status === 403) return { ok: false, status, error: 'unauthorized' };
    if (status < 200 || status >= 300) return { ok: false, status, error: 'http-' + status };

    let text = '';
    if (resp && typeof resp.text === 'function') {
      text = (await resp.text()).slice(0, MAX_BODY);
    }
    let liveId = '';
    let liveUrl = '';
    try {
      const json = JSON.parse(text);
      const errCode = json && (json.error_code || json.error);
      if (errCode) {
        return { ok: false, status, error: String(errCode) };
      }
      const id = json && (
        json.id
        || json.live_id
        || (json.live && json.live.id)
        || (json.data && (json.data.id || (json.data.live && json.data.live.id)))
      );
      if (id != null && /^\d{1,20}$/.test(String(id))) {
        liveId = String(id);
        liveUrl = 'https://whowatch.tv/viewer/' + liveId;
      }
    } catch (_) {
      // non-JSON 200 is still treated as success with empty liveId
    }
    return { ok: true, status, liveId, liveUrl };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || String(err.message || '').includes('abort'));
    return { ok: false, error: isAbort ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

function validLiveId(value) {
  const id = String(value == null ? '' : value).trim();
  return /^\d{1,20}$/.test(id) ? id : '';
}

function extractLiveId(input) {
  const text = String(input == null ? '' : input).trim();
  if (!text) return '';
  const direct = validLiveId(text);
  if (direct) return direct;
  const m = text.match(/\/(?:viewer|lives)\/(\d{1,20})(?:[/?#]|$)/i);
  return m ? m[1] : '';
}

function extractUserPath(input) {
  const text = String(input == null ? '' : input).trim();
  if (!text) return '';
  let candidate = text;
  const m = text.match(/\/profile\/([^/?#]+)/i);
  if (m) candidate = decodeURIComponent(m[1]);
  return /^(?:w:[A-Za-z0-9_.-]{1,64}|\d{1,20})$/.test(candidate) ? candidate : '';
}

async function fetchActiveLiveId(options) {
  const opts = options || {};
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch-unavailable' };
  const userPath = extractUserPath(opts.userPath);
  if (!userPath) return { ok: false, error: 'invalid-user-path' };

  const url = API_ORIGIN + '/users/' + encodeURIComponent(userPath) + '/profile';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': UA
      }
    });
    const status = Number(resp && resp.status) || 0;
    if (status < 200 || status >= 300) return { ok: false, status, error: 'http-' + status };
    const text = resp && typeof resp.text === 'function' ? (await resp.text()).slice(0, MAX_BODY) : '';
    const json = JSON.parse(text);
    const id = json && json.live && json.live.id != null ? validLiveId(json.live.id) : '';
    if (!id) return { ok: false, status, error: 'not-live', userPath };
    return {
      ok: true,
      status,
      userPath,
      liveId: id,
      liveUrl: 'https://whowatch.tv/viewer/' + id,
      title: typeof json.live.title === 'string' ? json.live.title : ''
    };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || String(err.message || '').includes('abort'));
    return { ok: false, error: isAbort ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

function baseHeaders(cookieHeader, deviceId, contentType) {
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'X-WHOWATCH-DEVICE-ID': deviceId,
    'Cookie': cookieHeader,
    'Origin': 'https://whowatch.tv',
    'Referer': 'https://whowatch.tv/publish',
    'User-Agent': UA
  };
  if (contentType) headers['Content-Type'] = contentType;
  return headers;
}

async function postLiveEndpoint(options, subPath, body, contentType) {
  const opts = options || {};
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch-unavailable' };

  const liveId = validLiveId(opts.liveId);
  if (!liveId) return { ok: false, error: 'invalid-live-id' };

  const cookieHeader = parseCookieHeader(opts.cookie);
  if (!cookieHeader) return { ok: false, error: 'not-configured' };

  const deviceId = extractDeviceId(opts.capture) || (typeof opts.deviceId === 'string' ? opts.deviceId.trim() : '');
  if (!deviceId) return { ok: false, error: 'missing-device-id' };

  const url = API_ORIGIN + '/lives/' + liveId + (subPath || '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetchFn(url, {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: baseHeaders(cookieHeader, deviceId, contentType),
      body
    });
    const status = Number(resp && resp.status) || 0;
    if (status === 401 || status === 403) return { ok: false, status, error: 'unauthorized' };
    if (status < 200 || status >= 300) return { ok: false, status, error: 'http-' + status };
    let text = '';
    if (resp && typeof resp.text === 'function') {
      text = (await resp.text()).slice(0, MAX_BODY);
    }
    try {
      const json = JSON.parse(text);
      const errCode = json && (json.error_code || json.error);
      if (errCode) return { ok: false, status, error: String(errCode) };
    } catch (_) {}
    return { ok: true, status, liveId };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || String(err.message || '').includes('abort'));
    return { ok: false, error: isAbort ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGameTitles(options) {
  const opts = options || {};
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch-unavailable' };
  const url = API_ORIGIN + '/game_titles';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const cookieHeader = parseCookieHeader(opts.cookie);
  const deviceId = extractDeviceId(opts.capture) || (typeof opts.deviceId === 'string' ? opts.deviceId.trim() : '');
  const headers = (cookieHeader && deviceId)
    ? baseHeaders(cookieHeader, deviceId)
    : { 'Accept': 'application/json', 'User-Agent': UA };
  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers
    });
    const status = Number(resp && resp.status) || 0;
    if (status === 401 || status === 403) return { ok: false, status, error: 'unauthorized' };
    if (status < 200 || status >= 300) return { ok: false, status, error: 'http-' + status };
    const text = resp && typeof resp.text === 'function' ? (await resp.text()).slice(0, MAX_BODY) : '';
    const json = JSON.parse(text);
    if (json && (json.error_code || json.error)) {
      return { ok: false, status, error: String(json.error_code || json.error) };
    }
    if (!Array.isArray(json)) return { ok: false, status, error: 'invalid-response' };
    const items = json
      .filter((g) => g && Number.isInteger(Number(g.id)) && Number(g.id) > 0 && typeof g.title === 'string')
      .map((g) => ({
        id: Number(g.id),
        title: clip(g.title, 120),
        kana: typeof g.kana === 'string' ? clip(g.kana, 120) : '',
        gameCompanyName: typeof g.game_company_name === 'string' ? clip(g.game_company_name, 120) : '',
        enabledMonetization: g.enabled_monetization === true,
        isMiscellaneous: g.is_miscellaneous === true
      }));
    return { ok: true, status, items };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || String(err.message || '').includes('abort'));
    return { ok: false, error: isAbort ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

async function updateLive(options) {
  const opts = options || {};
  const maxLen = Number.isInteger(opts.maxTitleLen) && opts.maxTitleLen > 0 ? opts.maxTitleLen : MAX_TITLE_LEN;
  const params = new URLSearchParams();
  if (typeof opts.title === 'string' && opts.title.trim()) {
    params.set('title', fitWhowatchTitle(opts.title.trim(), maxLen));
  }
  if (typeof opts.telop === 'string') {
    params.set('telop', clip(opts.telop.replace(/[\r\n]/g, '').trim(), 100));
  }
  const gameTitleId = toInt(opts.gameTitleId, 0, 0, 999999999);
  if (gameTitleId > 0) {
    params.set('game_title_id', String(gameTitleId));
    if (opts.gameIsMiscellaneous === true && typeof opts.gameTitleName === 'string' && opts.gameTitleName.trim()) {
      params.set('game_title_name', clip(opts.gameTitleName.replace(/[\r\n]/g, '').trim(), 100));
    }
  }
  if (!Array.from(params.keys()).length) {
    return { ok: false, error: 'needs-title-or-telop' };
  }
  return postLiveEndpoint(opts, '', params.toString(), 'application/x-www-form-urlencoded;charset=utf-8');
}

async function uploadSnapshot(options) {
  const opts = options || {};
  const buf = opts.imageBuffer;
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) {
    return { ok: false, error: 'invalid-image' };
  }
  const form = new FormData();
  const blob = new Blob([buf], { type: 'image/jpeg' });
  form.append('image', blob, 'image.jpg');
  return postLiveEndpoint(opts, '/snapshot', form, '');
}

async function endPublish(options) {
  const opts = options || {};
  const params = new URLSearchParams();
  if (typeof opts.mark === 'string' && opts.mark.trim()) {
    params.set('mark', clip(opts.mark.trim(), 40));
  }
  return postLiveEndpoint(opts, '/end_publish', params.toString(), 'application/x-www-form-urlencoded;charset=utf-8');
}

async function fetchLiveUpdatedAt(options) {
  const opts = options || {};
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  if (typeof fetchFn !== 'function') return 0;
  const liveId = validLiveId(opts.liveId);
  if (!liveId) return 0;
  // getLiveWithoutComment と同じく未来時刻を渡してコメント一覧を省略し updated_at だけ取得する
  const futureMs = new Date(2100, 1).getTime();
  const url = API_ORIGIN + '/lives/' + liveId + '?last_updated_at=' + encodeURIComponent(String(futureMs));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const cookieHeader = parseCookieHeader(opts.cookie);
  const deviceId = extractDeviceId(opts.capture) || (typeof opts.deviceId === 'string' ? opts.deviceId.trim() : '');
  const headers = (cookieHeader && deviceId)
    ? baseHeaders(cookieHeader, deviceId)
    : { 'Accept': 'application/json', 'User-Agent': UA };
  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers
    });
    const status = Number(resp && resp.status) || 0;
    if (status < 200 || status >= 300) return 0;
    const text = resp && typeof resp.text === 'function' ? (await resp.text()).slice(0, MAX_BODY) : '';
    const json = JSON.parse(text);
    const updatedAt = Number(json && json.updated_at);
    return Number.isFinite(updatedAt) && updatedAt >= 0 ? updatedAt : 0;
  } catch (_) {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

async function sendComment(options) {
  const opts = options || {};
  const msg = typeof opts.message === 'string' ? clip(opts.message.replace(/[\r\n]/g, ' ').trim(), 200) : '';
  if (!msg) return { ok: false, error: 'empty-message' };
  let lastUpdatedAt = 0;
  if (opts.lastUpdatedAt != null && Number.isFinite(Number(opts.lastUpdatedAt)) && Number(opts.lastUpdatedAt) >= 0) {
    lastUpdatedAt = Number(opts.lastUpdatedAt);
  } else {
    lastUpdatedAt = await fetchLiveUpdatedAt(opts);
  }
  const params = new URLSearchParams();
  params.set('message', msg);
  params.set('last_updated_at', String(lastUpdatedAt));
  return postLiveEndpoint(opts, '/comments', params.toString(), 'application/x-www-form-urlencoded;charset=utf-8');
}

module.exports = {
  API_ORIGIN,
  PUBLISH_URL,
  MAX_TITLE_LEN,
  DEFAULT_SLOT_CONFIG,
  classifyWhowatchCategory,
  fitWhowatchTitle,
  normalizeSlotConfig,
  parseCookieHeader,
  extractDeviceId,
  buildPublishForm,
  validLiveId,
  extractLiveId,
  extractUserPath,
  fetchActiveLiveId,
  fetchLiveUpdatedAt,
  fetchGameTitles,
  publishLive,
  updateLive,
  uploadSnapshot,
  endPublish,
  sendComment
};
