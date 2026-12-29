'use strict';

const KANJI_DIGITS = {
  '〇': 0, '零': 0,
  '一': 1, '壱': 1,
  '二': 2, '弐': 2,
  '三': 3, '参': 3,
  '四': 4,
  '五': 5,
  '六': 6,
  '七': 7,
  '八': 8,
  '九': 9
};

function parseKanjiOrDigits(str) {
  if (!str || typeof str !== 'string') return NaN;

  // 全角数字を半角に変換
  let s = str.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).trim();

  // 単純な半角数字列
  if (/^\d+$/.test(s)) {
    return parseInt(s, 10);
  }

  // 漢数字パース
  let total = 0;
  let current = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (KANJI_DIGITS[ch] !== undefined) {
      current = KANJI_DIGITS[ch];
    } else if (ch === '十') {
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
    } else if (ch === '百') {
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
    } else if (/\d/.test(ch)) {
      current = parseInt(ch, 10);
    }
  }
  total += current;
  return total > 0 ? total : NaN;
}

// 合言葉「タイトル変えて」「タイトル変更」（音声認識ゆれ・前置ノイズ許容、区切りなしも試行的に許可）
const REGEX_WAKE_TITLE_SPLIT = /(?:配信)?タイトル\s*(?:を|は)?\s*(?:変えて|かえて|替えて|変更)(?:\s*(?:して|ください|お願い(?:します)?))?(?:(?:[。．、,\s：:]*|(?=[「『"]))(.*))?$/;
// 合言葉「タイマー」（「タイマー設定」も許容、前置ノイズ許容）
const REGEX_WAKE_TIMER_SPLIT = /(?:^|[\s、。．,]|.+?)(?:じゃあ|じゃ|えっと|えーと|あの)?[\s、]*タイマー(?:設定)?(?:[。．、,\s：:]+(.*))?$/;
// 合言葉「カテゴリー変更」「カテゴリ変更」（前置ノイズ許容）
const REGEX_WAKE_CATEGORY_SPLIT = /(?:配信)?カテゴリ[ー]?\s*(?:を|は)?\s*(?:変更|変えて|かえて|替えて)(?:\s*(?:して|ください|お願い(?:します)?))?(?:(?:[。．、,\s：:]+|(?=[「『"]))(.*))?$/;
const REGEX_WAKE_CANCEL = /^(?:キャンセル|取り消し|やめて|やっぱりやめる)[。．！!]?$/;
const REGEX_SHORT_FILLER = /^(?:えー+|あー+|うー+|んー*|えっと|えーと|あの+|はい|うん)[。．！!、,\s]*$/;
const DEFAULT_AWAITING_TTL_MS = 15000;

function isNearMissCommand(text) {
  if (!text || typeof text !== 'string') return false;
  if (/^(?:あとで|後で)/.test(text)) return false;
  if (/タイマー/.test(text) && /(?:[0-9０-９一二三四五六七八九十百半]|時間|分|止|停止|ストップ|開始|スタート|再開|リセット|セット|計測|測)/.test(text)) {
    return true;
  }
  if (/(?:配信)?タイトル/.test(text) && /(?:変え|かえ|替え|変更)/.test(text) && !/フォント|画面|前|決まって/.test(text)) {
    return true;
  }
  return false;
}
function cleanTitleText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let title = raw.trim();
  title = title.replace(/^[「『"'\s、。：:]+|[」』"'\s。．]+$/g, '');
  return title.trim();
}

function parseTitleWakePhrase(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  const m = trimmed.match(REGEX_WAKE_TITLE_SPLIT);
  if (!m) return null;

  const rest = cleanTitleText(m[1] || '');
  if (rest && rest.length <= 100) {
    return { matched: true, title: rest };
  }
  return { matched: true, title: null };
}

function extractTitle(text) {
  const parsed = parseTitleWakePhrase(text);
  return parsed && parsed.title ? parsed.title : null;
}

function parseTimerDurationFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const hMatch = text.match(/([0-9０-９一二三四五六七八九十百]+)\s*時間(?:\s*(?:(半)|([0-9０-９一二三四五六七八九十百]+)\s*分))?/);
  if (hMatch && hMatch[1]) {
    const hours = parseKanjiOrDigits(hMatch[1]);
    const mins = hMatch[2] ? 30 : (hMatch[3] ? parseKanjiOrDigits(hMatch[3]) : 0);
    if (Number.isFinite(hours) && hours > 0) {
      return hours * 60 + (Number.isFinite(mins) ? mins : 0);
    }
  }
  const mMatch = text.match(/([0-9０-９一二三四五六七八九十百]+)\s*分/);
  if (mMatch && mMatch[1]) {
    const minutes = parseKanjiOrDigits(mMatch[1]);
    if (Number.isFinite(minutes) && minutes > 0) {
      return minutes;
    }
  }
  return null;
}

function parseTimerWakePhrase(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  const m = trimmed.match(REGEX_WAKE_TIMER_SPLIT);
  if (!m) return null;
  const rest = (m[1] || '').trim();
  if (!rest) {
    return { matched: true, minutes: null, autoStart: true };
  }
  const minutes = parseTimerDurationFromText(rest);
  if (Number.isFinite(minutes) && minutes > 0) {
    return { matched: true, minutes, autoStart: true };
  }
  return null;
}

function parseCategoryWakePhrase(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  const m = trimmed.match(REGEX_WAKE_CATEGORY_SPLIT);
  if (!m) return null;
  const rest = cleanTitleText(m[1] || '');
  if (rest && rest.length <= 100) {
    return { matched: true, category: rest };
  }
  return { matched: true, category: null };
}

// タイマー設定正規表現
// 1. 時間指定: タイマー1時間 / 1時間タイマー / タイマー1時間半
const REGEX_TIMER_HOURS_1 = /(?:タイマー|時間|時計).*?([0-9０-９一二三四五六七八九十百]+)\s*時間(?:\s*(?:(半)|([0-9０-９一二三四五六七八九十百]+)\s*分))?/;
const REGEX_TIMER_HOURS_2 = /([0-9０-９一二三四五六七八九十百]+)\s*時間(?:\s*(?:(半)|([0-9０-９一二三四五六七八九十百]+)\s*分))?\s*(?:タイマー|セット|計測|測って)/;

// 2. 分指定: タイマー10分 / 10分タイマー / 5分測って
const REGEX_TIMER_MINS_1 = /(?:タイマー|時間|時計).*?([0-9０-９一二三四五六七八九十百]+)\s*分/;
const REGEX_TIMER_MINS_2 = /([0-9０-９一二三四五六七八九十百]+)\s*分\s*(?:タイマー|セット|計測|測って)/;

const REGEX_TIMER_STOP = /タイマー\s*(?:を|は)?\s*(?:停止|ストップ|一時停止|止めて|とめて)(?:\s*(?:して|ください|お願い(?:します)?))?[。．！!\s]*$/;
const REGEX_TIMER_RESUME = /タイマー\s*(?:を|は)?\s*(?:再開|ポーズ解除)(?:\s*(?:して|ください|お願い(?:します)?))?[。．！!\s]*$/;
const REGEX_TIMER_START = /タイマー\s*(?:を|は)?\s*(?:スタート|開始)(?:\s*(?:して|ください|お願い(?:します)?))?[。．！!\s]*$/;
const REGEX_TIMER_RESET = /タイマー\s*(?:を|は)?\s*(?:リセット|最初から)(?:\s*(?:して|ください|お願い(?:します)?))?[。．！!\s]*$/;

function matchRegex(text) {
  if (!text || typeof text !== 'string') return null;

  // 1. 明示的タイトル変更 (0ms 即時)
  const title = extractTitle(text);
  if (title) {
    return {
      intent: 'set_title',
      params: { title },
      matchedBy: 'regex',
      confidence: 1.0
    };
  }

  // 2. タイマー時間指定（タイマー1時間, 1時間タイマー, タイマー1時間半）
  const matchH1 = text.match(REGEX_TIMER_HOURS_1);
  if (matchH1 && matchH1[1]) {
    const hours = parseKanjiOrDigits(matchH1[1]);
    const mins = matchH1[2] ? 30 : (matchH1[3] ? parseKanjiOrDigits(matchH1[3]) : 0);
    if (Number.isFinite(hours) && hours > 0) {
      const minutes = hours * 60 + (Number.isFinite(mins) ? mins : 0);
      return {
        intent: 'set_timer',
        params: { minutes },
        matchedBy: 'regex',
        confidence: 1.0
      };
    }
  }

  const matchH2 = text.match(REGEX_TIMER_HOURS_2);
  if (matchH2 && matchH2[1]) {
    const hours = parseKanjiOrDigits(matchH2[1]);
    const mins = matchH2[2] ? 30 : (matchH2[3] ? parseKanjiOrDigits(matchH2[3]) : 0);
    if (Number.isFinite(hours) && hours > 0) {
      const minutes = hours * 60 + (Number.isFinite(mins) ? mins : 0);
      return {
        intent: 'set_timer',
        params: { minutes },
        matchedBy: 'regex',
        confidence: 1.0
      };
    }
  }

  // 3. タイマー分指定（タイマー15分セット, 10分タイマー）
  const matchM1 = text.match(REGEX_TIMER_MINS_1);
  if (matchM1 && matchM1[1]) {
    const minutes = parseKanjiOrDigits(matchM1[1]);
    if (Number.isFinite(minutes) && minutes > 0) {
      return {
        intent: 'set_timer',
        params: { minutes },
        matchedBy: 'regex',
        confidence: 1.0
      };
    }
  }

  const matchM2 = text.match(REGEX_TIMER_MINS_2);
  if (matchM2 && matchM2[1]) {
    const minutes = parseKanjiOrDigits(matchM2[1]);
    if (Number.isFinite(minutes) && minutes > 0) {
      return {
        intent: 'set_timer',
        params: { minutes },
        matchedBy: 'regex',
        confidence: 1.0
      };
    }
  }

  // 4. タイマー停止（「タイマー停止」「タイマーストップ」「タイマー一時停止」のみ）
  if (REGEX_TIMER_STOP.test(text)) {
    return {
      intent: 'stop_timer',
      params: {},
      matchedBy: 'regex',
      confidence: 1.0
    };
  }

  // 5. タイマー再開（「タイマー再開」「タイマーポーズ解除」のみ、ポーズ解除で続きから）
  if (REGEX_TIMER_RESUME.test(text)) {
    return {
      intent: 'resume_timer',
      params: {},
      matchedBy: 'regex',
      confidence: 1.0
    };
  }

  // 6. タイマースタート（「タイマー開始」「タイマースタート」のみ）
  if (REGEX_TIMER_START.test(text)) {
    return {
      intent: 'start_timer',
      params: {},
      matchedBy: 'regex',
      confidence: 1.0
    };
  }

  // 7. タイマーリセット（「タイマーリセット」のみ）
  if (REGEX_TIMER_RESET.test(text)) {
    return {
      intent: 'reset_timer',
      params: {},
      matchedBy: 'regex',
      confidence: 1.0
    };
  }

  return null;
}

function createIntentRouter(options) {
  const opts = options || {};
  const groqClient = opts.groqClient || null;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};
  const awaitingTtlMs = Number.isFinite(opts.awaitingTitleTtlMs) && opts.awaitingTitleTtlMs > 0
    ? opts.awaitingTitleTtlMs
    : DEFAULT_AWAITING_TTL_MS;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  let awaitingTitleUntil = 0;
  let awaitingTitleRetries = 0;
  let awaitingTimerUntil = 0;
  let awaitingCategoryUntil = 0;

  async function finalizeTitle(rawTitle, baseMatchedBy, fullUtterance) {
    if (groqClient && typeof groqClient.isAvailable === 'function' && groqClient.isAvailable()) {
      if (typeof groqClient.judgeAndNormalizeTitle === 'function') {
        try {
          const judged = await groqClient.judgeAndNormalizeTitle(rawTitle, fullUtterance || rawTitle);
          if (judged && judged.ok && judged.isTitle === false) {
            return {
              intent: 'none',
              params: {},
              matchedBy: `${baseMatchedBy}+groq_reject`,
              confidence: 0.9
            };
          }
          if (judged && judged.ok && judged.title) {
            return {
              intent: 'set_title',
              params: { title: judged.title },
              matchedBy: `${baseMatchedBy}+groq`,
              confidence: 1.0
            };
          }
        } catch (err) {
          logger('warn', `Groq judgeAndNormalizeTitle error: ${err && err.message}`);
        }
      } else if (typeof groqClient.normalizeTitle === 'function') {
        try {
          const norm = await groqClient.normalizeTitle(rawTitle);
          if (norm && norm.ok && norm.title) {
            return {
              intent: 'set_title',
              params: { title: norm.title },
              matchedBy: `${baseMatchedBy}+groq`,
              confidence: 1.0
            };
          }
        } catch (err) {
          logger('warn', `Groq normalizeTitle error: ${err && err.message}`);
        }
      }
    }
    return {
      intent: 'set_title',
      params: { title: rawTitle },
      matchedBy: baseMatchedBy,
      confidence: 1.0
    };
  }

  async function route(text) {
    if (!text || typeof text !== 'string') {
      return { intent: 'none', params: {}, matchedBy: 'none', confidence: 0.0 };
    }

    const now = nowFn();
    const trimmed = text.trim();

    // 0. 合言葉「タイトル変えて」「タイトル変更」判定（1発話・2発話どちらも対応）
    const wakeTitle = parseTitleWakePhrase(trimmed);
    if (wakeTitle) {
      awaitingTimerUntil = 0;
      if (wakeTitle.title) {
        awaitingTitleUntil = 0;
        awaitingTitleRetries = 0;
        return finalizeTitle(wakeTitle.title, 'wake_word', trimmed);
      }
      awaitingTitleUntil = now + awaitingTtlMs;
      awaitingTitleRetries = 0;
      return {
        intent: 'awaiting_title',
        params: {},
        matchedBy: 'wake_word',
        confidence: 1.0
      };
    }

    // 0.2. 合言葉「タイマー」判定（1発話・2発話どちらも対応）
    // ※「1時間半タイマー」「10分タイマー」のように時間指定が前にある場合は matchRegex を優先する
    const wakeTimer = parseTimerWakePhrase(trimmed);
    if (wakeTimer) {
      if (Number.isFinite(wakeTimer.minutes) && wakeTimer.minutes > 0) {
        awaitingTitleUntil = 0;
        awaitingTimerUntil = 0;
        return {
          intent: 'set_timer',
          params: { minutes: wakeTimer.minutes, autoStart: true },
          matchedBy: 'wake_word',
          confidence: 1.0
        };
      }
      const directTimerMatch = matchRegex(trimmed);
      if (directTimerMatch) {
        awaitingTitleUntil = 0;
        awaitingTimerUntil = 0;
        return directTimerMatch;
      }
      awaitingTitleUntil = 0;
      awaitingTimerUntil = now + awaitingTtlMs;
      return {
        intent: 'awaiting_timer',
        params: {},
        matchedBy: 'wake_word',
        confidence: 1.0
      };
    }

    // 0.3. 合言葉「カテゴリー変更」判定（1発話・2発話どちらも対応）
    const wakeCategory = parseCategoryWakePhrase(trimmed);
    if (wakeCategory) {
      awaitingTitleUntil = 0;
      awaitingTimerUntil = 0;
      if (wakeCategory.category) {
        awaitingCategoryUntil = 0;
        return {
          intent: 'set_category',
          params: { rawCategory: wakeCategory.category },
          matchedBy: 'wake_word',
          confidence: 1.0
        };
      }
      awaitingCategoryUntil = now + awaitingTtlMs;
      return {
        intent: 'awaiting_category',
        params: {},
        matchedBy: 'wake_word',
        confidence: 1.0
      };
    }

    // 0.5. 直前の「タイトル変えて」「タイトル変更」に続く発話をタイトルとして受け取る
    if (awaitingTitleUntil > 0 && now <= awaitingTitleUntil) {
      if (REGEX_SHORT_FILLER.test(trimmed)) {
        return { intent: 'none', params: {}, matchedBy: 'awaiting_filler', confidence: 0.0 };
      }
      awaitingTitleUntil = 0;
      if (REGEX_WAKE_CANCEL.test(trimmed)) {
        return { intent: 'none', params: {}, matchedBy: 'wake_cancel', confidence: 1.0 };
      }
      const nextTitle = cleanTitleText(trimmed);
      if (nextTitle && nextTitle.length <= 100) {
        const res = await finalizeTitle(nextTitle, 'wake_word_followup', trimmed);
        if (res.matchedBy === 'wake_word_followup+groq_reject' && awaitingTitleRetries < 1) {
          awaitingTitleRetries += 1;
          awaitingTitleUntil = now + awaitingTtlMs;
        } else {
          awaitingTitleRetries = 0;
        }
        return res;
      }
      awaitingTitleRetries = 0;
    } else if (awaitingTitleUntil > 0 && now > awaitingTitleUntil) {
      awaitingTitleUntil = 0;
      awaitingTitleRetries = 0;
    }

    // 0.6. 直前の「タイマー設定」に続く発話から時間を取得して開始
    if (awaitingTimerUntil > 0 && now <= awaitingTimerUntil) {
      if (REGEX_SHORT_FILLER.test(trimmed)) {
        return { intent: 'none', params: {}, matchedBy: 'awaiting_filler', confidence: 0.0 };
      }
      awaitingTimerUntil = 0;
      if (REGEX_WAKE_CANCEL.test(trimmed)) {
        return { intent: 'none', params: {}, matchedBy: 'wake_cancel', confidence: 1.0 };
      }
      const nextMinutes = parseTimerDurationFromText(trimmed);
      if (Number.isFinite(nextMinutes) && nextMinutes > 0) {
        return {
          intent: 'set_timer',
          params: { minutes: nextMinutes, autoStart: true },
          matchedBy: 'wake_word_followup',
          confidence: 1.0
        };
      }
    } else if (awaitingTimerUntil > 0 && now > awaitingTimerUntil) {
      awaitingTimerUntil = 0;
    }

    // 0.7. 直前の「カテゴリー変更」に続く発話をカテゴリーとして受け取る
    if (awaitingCategoryUntil > 0 && now <= awaitingCategoryUntil) {
      if (REGEX_SHORT_FILLER.test(trimmed)) {
        return { intent: 'none', params: {}, matchedBy: 'awaiting_filler', confidence: 0.0 };
      }
      awaitingCategoryUntil = 0;
      if (REGEX_WAKE_CANCEL.test(trimmed)) {
        return { intent: 'none', params: {}, matchedBy: 'wake_cancel', confidence: 1.0 };
      }
      const nextCat = cleanTitleText(trimmed);
      if (nextCat && nextCat.length <= 100) {
        return {
          intent: 'set_category',
          params: { rawCategory: nextCat },
          matchedBy: 'wake_word_followup',
          confidence: 1.0
        };
      }
    } else if (awaitingCategoryUntil > 0 && now > awaitingCategoryUntil) {
      awaitingCategoryUntil = 0;
    }

    // 第1段: 正規表現 (0ms 即時)
    const regexMatch = matchRegex(trimmed);
    if (regexMatch) {
      return regexMatch;
    }

    // 第2段: ニアミス発話（コマンド語を含むが正規表現を外れた場合）のみ Groq フォールバック
    if (
      isNearMissCommand(trimmed) &&
      groqClient &&
      typeof groqClient.isAvailable === 'function' &&
      groqClient.isAvailable() &&
      typeof groqClient.extractIntent === 'function'
    ) {
      try {
        const extracted = await groqClient.extractIntent(trimmed);
        if (extracted && extracted.intent && extracted.intent !== 'none') {
          return {
            intent: extracted.intent,
            params: extracted.params || {},
            matchedBy: 'groq_fallback',
            confidence: 0.85
          };
        }
      } catch (err) {
        logger('warn', `Groq extractIntent fallback error: ${err && err.message}`);
      }
    }

    // 合言葉・厳格コマンド・ニアミス以外は雑談誤爆防止のためすべて none とする
    return {
      intent: 'none',
      params: {},
      matchedBy: 'none',
      confidence: 0.0
    };
  }

  return {
    route,
    matchRegex,
    extractTitle,
    parseTitleWakePhrase,
    parseTimerWakePhrase,
    parseTimerDurationFromText,
    parseKanjiOrDigits
  };
}

module.exports = {
  createIntentRouter,
  matchRegex,
  extractTitle,
  parseTitleWakePhrase,
  parseTimerWakePhrase,
  parseTimerDurationFromText,
  parseKanjiOrDigits
};
