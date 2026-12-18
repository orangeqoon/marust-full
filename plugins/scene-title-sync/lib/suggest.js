'use strict';

/**
 * お気に入り題名・カテゴリのあいまい候補。
 * 大文字小文字・空白を無視した部分一致。先頭一致を優先。
 */

function norm(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/\s+/g, '');
}

function scoreMatch(query, candidate) {
  const q = norm(query);
  const c = norm(candidate);
  if (!q) return 1;
  if (!c) return 0;
  if (c === q) return 100;
  if (c.indexOf(q) === 0) return 80 - Math.min(20, c.length - q.length);
  const idx = c.indexOf(q);
  if (idx !== -1) return 50 - Math.min(20, idx);
  // 文字が順に含まれる（ゆるい）
  let qi = 0;
  for (let i = 0; i < c.length && qi < q.length; i += 1) {
    if (c.charAt(i) === q.charAt(qi)) qi += 1;
  }
  if (qi === q.length) return 20;
  return 0;
}

/**
 * @param {string} query
 * @param {string[]} pool
 * @param {number} [limit]
 * @returns {string[]}
 */
function suggestTitles(query, pool, limit) {
  const max = Number.isFinite(limit) ? Math.max(1, Math.min(50, limit)) : 12;
  const list = Array.isArray(pool) ? pool : [];
  const scored = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = typeof list[i] === 'string' ? list[i] : '';
    if (!item) continue;
    const score = scoreMatch(query, item);
    if (score <= 0) continue;
    scored.push({ item: item, score: score, i: i });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.i - b.i));
  const out = [];
  const seen = Object.create(null);
  for (let j = 0; j < scored.length && out.length < max; j += 1) {
    const v = scored[j].item;
    if (seen[v]) continue;
    seen[v] = true;
    out.push(v);
  }
  return out;
}

module.exports = { suggestTitles, scoreMatch, norm };
