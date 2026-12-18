'use strict';

const KANJI_DIGITS = Object.freeze({
  '〇': 0,
  '零': 0,
  '一': 1,
  '壱': 1,
  '二': 2,
  '弐': 2,
  '三': 3,
  '参': 3,
  '四': 4,
  '五': 5,
  '六': 6,
  '七': 7,
  '八': 8,
  '九': 9,
});

const TARGET_PATTERN = '(?:ディスプレイ|ディスプレー|画面|がめん|モニター|モニタ|スクリーン)';
const ATTR_PATTERN = '(?:明るさ|あかるさ|明度|めいど|輝度|きど)';
const ACTION_PATTERN = '(?:変更|へんこう|設定|せってい|調整|ちょうせい|チェンジ)';
const FILLER_PREFIX = '(?:じゃあ|じゃ|えっと|えーと|あの|ねえ|ねぇ)';
const SUFFIX_PATTERN = '(?:に|へ|にして|にする|にしてください|に変えて|に変えてください|(?:を)?お願い(?:します)?|おねがい(?:します)?|で)';

const BRIGHTNESS_REGEX = new RegExp(
  `^(?:${FILLER_PREFIX}[\\s、,]*)?` +
    `(${TARGET_PATTERN}\\s*(?:の)?\\s*${ATTR_PATTERN})` +
    `(?:\\s*(?:を|は)?\\s*${ACTION_PATTERN})?` +
    `(?:\\s*(?:を|に|へ|は|：|:))?\\s*` +
    `([0-9〇零一壱二弐三参四五六七八九十百]+)` +
    `\\s*(?:%|パーセント|パー)?` +
    `(?:\\s*${SUFFIX_PATTERN})?$`,
);

/**
 * Convert full-width ASCII variants and full-width spaces to half-width and trim punctuation.
 * @param {string} raw
 * @returns {string}
 */
function normalizeVoiceText(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  const halfWidth = raw
    .replace(/\u3000/g, ' ')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));

  return halfWidth
    .replace(/^[「『"'\s、。.,!?:：]+/, '')
    .replace(/[」』"'\s、。.,!?]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse Arabic digits or Japanese kanji numerals (0..999).
 * Returns NaN when the token is empty or malformed.
 * @param {string} token
 * @returns {number}
 */
function parseNumericToken(token) {
  if (typeof token !== 'string') {
    return NaN;
  }
  const trimmed = token.trim();
  if (!trimmed) {
    return NaN;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }

  // Reject mixed digit + kanji except simple cases handled cleanly
  let total = 0;
  let current = 0;
  let hasDigit = false;
  let sawHundred = false;
  let sawTen = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (Object.prototype.hasOwnProperty.call(KANJI_DIGITS, ch)) {
      if (hasDigit && current !== 0) {
        return NaN;
      }
      current = KANJI_DIGITS[ch];
      hasDigit = true;
    } else if (ch === '十') {
      if (sawTen) {
        return NaN;
      }
      sawTen = true;
      total += (current === 0 && !hasDigit ? 1 : current) * 10;
      current = 0;
      hasDigit = false;
    } else if (ch === '百') {
      if (sawHundred || sawTen) {
        return NaN;
      }
      sawHundred = true;
      total += (current === 0 && !hasDigit ? 1 : current) * 100;
      current = 0;
      hasDigit = false;
    } else {
      return NaN;
    }
  }

  if (hasDigit) {
    total += current;
  }
  return total;
}

/**
 * Deterministically parse a voice utterance for display brightness commands.
 * @param {string} text
 * @returns {{
 *   matched: boolean,
 *   reason: 'matched'|'empty'|'no-match'|'invalid-number'|'out-of-range',
 *   normalizedText: string,
 *   phrase: string|null,
 *   percent: number|null,
 *   rawPercent: number|null
 * }}
 */
function parseBrightnessCommand(text) {
  const normalizedText = normalizeVoiceText(text);
  if (!normalizedText) {
    return {
      matched: false,
      reason: 'empty',
      normalizedText: '',
      phrase: null,
      percent: null,
      rawPercent: null,
    };
  }

  const m = BRIGHTNESS_REGEX.exec(normalizedText);
  if (!m) {
    return {
      matched: false,
      reason: 'no-match',
      normalizedText,
      phrase: null,
      percent: null,
      rawPercent: null,
    };
  }

  const phrase = m[1].replace(/\s+/g, '');
  const numeric = parseNumericToken(m[2]);
  if (!Number.isInteger(numeric)) {
    return {
      matched: false,
      reason: 'invalid-number',
      normalizedText,
      phrase,
      percent: null,
      rawPercent: null,
    };
  }

  if (numeric < 0 || numeric > 100) {
    return {
      matched: false,
      reason: 'out-of-range',
      normalizedText,
      phrase,
      percent: null,
      rawPercent: numeric,
    };
  }

  return {
    matched: true,
    reason: 'matched',
    normalizedText,
    phrase,
    percent: numeric,
    rawPercent: numeric,
  };
}

module.exports = {
  normalizeVoiceText,
  parseNumericToken,
  parseBrightnessCommand,
};
