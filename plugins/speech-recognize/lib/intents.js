'use strict';

/**
 * 声で言われた文（音声認識の結果）を、丸ストの操作の「提案」に直す（決まりだけで解く。外へは通信しない）。
 * ここは表と文字の処理だけ。API は呼ばない。実行もしない。
 *
 * kind:
 *   write   … 書き込み（題名・カテゴリ・タイマー）。プラグインは実行しない。保留の提案になり、
 *             使う人がパネルで「確定」したときだけ next（CLI / API の名前と引数）を返す。
 *   read    … 読むだけ。プラグインは自分の状態で答え、丸ストの状態は next を返すだけ。
 *   local   … このプラグインの中だけのこと（聞き取りを止める・保留を取り消す）。その場で行う。
 *   refused … 配信の開始・停止・全部止める・緊急停止。声では扱わない（聞き違いが危ないため）。
 *   panel   … 「確定」「はい」など。声では確定しない（周りの声で確定しないため）。パネルのボタンで行う。
 *   help    … できること。
 */

const TEXT_MAX = 500;
const VALUE_MAX = 120;
const TIMER_MAX_MIN = 24 * 60;

function normalize(text) {
  let s = typeof text === 'string' ? text : '';
  try { s = s.normalize('NFKC'); } catch (_) { /* 古い環境はそのまま */ }
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > TEXT_MAX ? s.slice(0, TEXT_MAX) : s;
}

/** 「〇〇にして」「〇〇で、」などの言い回しを落として値だけにする。かぎ括弧があれば中身を優先する。 */
function cleanValue(value) {
  let v = String(value || '').trim();
  const q = /[「『"“]([^」』"”]{1,200})[」』"”]/u.exec(v);
  if (q) return q[1].trim().slice(0, VALUE_MAX);
  v = v.replace(/[、,，。．.!！?？\s]+$/u, '');
  v = v.replace(/(?:に|へ)?\s*(?:して|変えて|かえて|変更して|変更|設定して|セットして|する)?\s*(?:ください|下さい|くれ|ちょうだい|お願い(?:します)?)?\s*$/u, '').trim();
  v = v.replace(/(?:に|へ|で|と)$/u, '').trim();
  v = v.replace(/[、,，。．.!！?？\s]+$/u, '').trim();
  v = v.replace(/^[「『"'“]+/u, '').replace(/[」』"'”]+$/u, '').trim();
  return v.slice(0, VALUE_MAX);
}

const KEY_RE = /(タイトル|題名|カテゴリー?|ジャンル)/gu;

/** 「タイトルを〇〇に、カテゴリを△△に」を区切って { title?, category? } にする。 */
function titleAndCategory(s) {
  const marks = [];
  let m;
  KEY_RE.lastIndex = 0;
  while ((m = KEY_RE.exec(s)) !== null) marks.push({ at: m.index, end: m.index + m[0].length, key: /タイトル|題名/u.test(m[0]) ? 'title' : 'category' });
  const out = {};
  for (let i = 0; i < marks.length; i += 1) {
    const seg = s.slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].at : s.length);
    const body = seg.replace(/^\s*(?:を|は|が|:|：)?\s*/u, '');
    const v = cleanValue(body);
    if (v && !out[marks[i].key]) out[marks[i].key] = v;
  }
  return out;
}

const KANJI_DIGIT = { '〇': 0, '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };

/** 「20」「二十」「百二十」「半」を数にする。読めなければ NaN。 */
function toNumber(word) {
  const w = String(word || '');
  if (/^\d+$/.test(w)) return parseInt(w, 10);
  if (w === '半') return 0.5;
  if (!/^[〇零一二三四五六七八九十百]+$/u.test(w)) return NaN;
  let total = 0;
  let cur = 0;
  for (const ch of w) {
    if (ch === '百') { total += (cur || 1) * 100; cur = 0; } else if (ch === '十') { total += (cur || 1) * 10; cur = 0; } else cur = cur * 10 + KANJI_DIGIT[ch];
  }
  return total + cur;
}

/** 「20分」「1時間」「1時間半」「二十分」を分にする。無ければ 0。 */
function minutesIn(s) {
  const NUM = '(\\d+|[〇零一二三四五六七八九十百]+)';
  let minutes = 0;
  const h = new RegExp(NUM + '\\s*時間(半)?', 'u').exec(s);
  if (h) minutes += toNumber(h[1]) * 60 + (h[2] ? 30 : 0);
  const mm = new RegExp(NUM + '\\s*分', 'u').exec(s);
  if (mm) minutes += toNumber(mm[1]);
  return Number.isFinite(minutes) ? minutes : 0;
}

function proposal(type, method, params, label) {
  return { method: method, params: params, label: label, type: type };
}

/**
 * 表。上から順に見る（危ないものを先に。題名に「配信停止」と入っていても、扱わない側へ倒す）。
 */
const RULES = Object.freeze([
  {
    id: 'refusedBroadcast', kind: 'refused',
    test: /緊急停止|非常停止|emergency|(?:全部|すべて|全て|ぜんぶ)\s*(?:の配信)?\s*(?:を)?\s*(?:止め|とめ|停止|ストップ|終了)|配信\s*(?:を)?\s*(?:開始|始め|はじめ|スタート|止め|とめ|停止|終了|やめ|ストップ|終わ)|go\s*live|(?:start|stop|end)\s+(?:the\s+)?(?:stream|broadcast)/iu,
    note: '配信の開始・停止・全部止める・緊急停止は、声では扱いません（聞き違いが危ないため）。画面かキーで行ってください'
  },
  {
    id: 'timerStop', kind: 'write',
    test: /タイマー\s*(?:を)?\s*(?:止め|とめ|停止|ストップ|終了|やめ)/u,
    unless: /タイトル|題名|カテゴリ|ジャンル/u,
    build: function () { return { proposal: proposal('timerStop', 'plugin.timer.stop', {}, 'タイマーを止める') }; }
  },
  {
    id: 'timer', kind: 'write',
    test: /タイマー|timer/iu,
    unless: /タイトル|題名|カテゴリ|ジャンル/u,
    build: function (s) {
      const min = minutesIn(s);
      if (!(min > 0)) return { error: 'no-minutes' };
      if (min > TIMER_MAX_MIN) return { error: 'minutes-too-long' };
      const seconds = Math.round(min * 60);
      return { proposal: proposal('timer', 'plugin.timer.startPreset', { seconds: seconds }, 'タイマー ' + (seconds % 60 ? seconds + ' 秒' : (seconds / 60) + ' 分') + ' を始める') };
    }
  },
  {
    id: 'titleCategory', kind: 'write',
    test: /タイトル|題名|カテゴリ|ジャンル/u,
    build: function (s) {
      const tc = titleAndCategory(s);
      if (!tc.title && !tc.category) return { error: 'no-value' };
      const params = {};
      const parts = [];
      if (tc.title) { params.title = tc.title; parts.push('題名「' + tc.title + '」'); }
      if (tc.category) { params.category = tc.category; parts.push('カテゴリ「' + tc.category + '」'); }
      const type = tc.title && tc.category ? 'titleCategory' : (tc.title ? 'title' : 'category');
      return { proposal: proposal(type, 'hub.fanout', params, parts.join('・') + ' を送る') };
    }
  },
  {
    id: 'listenStop', kind: 'local',
    test: /^(?:止めて|とめて|ストップ|やめて|停止|聞かないで|もういい)[。.!！]?$|(?:音声認識|聞き取り|認識|聞くの|マイク)\s*(?:を)?\s*(?:止め|とめ|やめ|停止|オフ|ストップ)/u
  },
  {
    id: 'cancelLast', kind: 'local',
    test: /^(?:キャンセル|取り消し|取消|とりけし|やっぱりやめ)/u
  },
  {
    id: 'confirmByVoice', kind: 'panel',
    test: /^(?:確定|決定|はい|オッケー|OK|お願いします|送って|実行)[。.!！]?$/iu,
    note: '声では確定しません（周りの声で確定しないため）。丸ストのパネルの「確定」ボタンを押してください'
  },
  {
    id: 'status', kind: 'read',
    test: /ステータス|状態|状況|どうなって/u,
    build: function () { return { next: proposal('status', 'broadcast.status', {}, '配信の状態を読む') }; }
  },
  {
    id: 'help', kind: 'help',
    test: /ヘルプ|何ができ|なにができ|使い方|できること/u
  }
]);

/** 戻り: { ok, intent, kind, proposal?, next?, note?, error? } */
function parse(text) {
  const s = normalize(text);
  if (!s) return { ok: false, intent: 'empty', kind: 'none', error: 'empty-text' };
  for (const r of RULES) {
    if (!r.test.test(s)) continue;
    if (r.unless && r.unless.test(s)) continue;
    const built = typeof r.build === 'function' ? r.build(s) : {};
    if (built.error) return { ok: false, intent: r.id, kind: r.kind, error: built.error };
    const out = { ok: true, intent: r.id, kind: r.kind };
    if (built.proposal) out.proposal = built.proposal;
    if (built.next) out.next = built.next;
    if (r.note) out.note = r.note;
    return out;
  }
  return { ok: false, intent: 'unknown', kind: 'none', error: 'no-intent' };
}

function cliArgsFor(method, params) {
  return ['call', String(method || ''), JSON.stringify(params || {})];
}

function examples() {
  return [
    { say: 'タイトルを「雑談」にして', does: '題名を送る提案（パネルで確定）' },
    { say: 'カテゴリをJust Chattingに', does: 'カテゴリを送る提案（パネルで確定）' },
    { say: 'タイトルを風呂、カテゴリをジャストチャッティングに', does: '題名とカテゴリをまとめて提案' },
    { say: 'タイマー20分', does: '20 分のタイマーの提案（パネルで確定）' },
    { say: 'タイマー止めて', does: 'タイマーを止める提案（パネルで確定）' },
    { say: '止めて / 聞き取りを止めて', does: '聞き取りを止める（その場で）' },
    { say: 'キャンセル', does: 'いちばん新しい提案を取り消す（その場で）' },
    { say: '状態は？', does: '音声認識の状態を答える' }
  ];
}

module.exports = { parse, normalize, cleanValue, titleAndCategory, minutesIn, toNumber, cliArgsFor, examples, RULES };
