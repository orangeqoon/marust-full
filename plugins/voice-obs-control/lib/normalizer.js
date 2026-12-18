'use strict';

const KANJI_SYNONYMS = {
  点けて: '付けて',
  替えて: '変えて',
  換えて: '変えて',
};
const KANJI_SYNONYM_RE = /(点けて|替えて|換えて)/g;

const HIRAGANA_SYNONYMS = {
  つけて: '付けて',
  けして: '消して',
  とめて: '止めて',
  ていし: '停止',
  さいせい: '再生',
  かえて: '変えて',
  きどう: '起動',
  しゅうりょう: '終了',
  とじて: '閉じて',
};
const HIRAGANA_SYNONYM_RE =
  /(つけて|けして|とめて|ていし|さいせい|かえて|きどう|しゅうりょう|とじて)/g;

function toText(text) {
  return text == null ? '' : String(text);
}

function stripSpaces(text) {
  return toText(text).replace(/\s+/g, '');
}

function codePointLength(text) {
  return [...toText(text)].length;
}

function normalizePhrase(text) {
  return toText(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\p{C}]/gu, '')
    .replace(KANJI_SYNONYM_RE, (match) => KANJI_SYNONYMS[match])
    .replace(/[\u30A1-\u30F6]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0x60)
    )
    .replace(HIRAGANA_SYNONYM_RE, (match) => HIRAGANA_SYNONYMS[match])
    .replace(/を/g, '');
}

function stripSokuon(text) {
  return normalizePhrase(text).replace(/っ/g, '');
}

module.exports = {
  stripSpaces,
  normalizePhrase,
  stripSokuon,
  codePointLength,
};
