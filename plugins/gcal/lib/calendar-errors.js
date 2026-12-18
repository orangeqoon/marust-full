'use strict';

// 外部の文章やIDをエラーとして返さず、既知の理由だけを固定コードへ変換する。
const REASONS = new Map([
  ['insufficientPermissions', 'calendar-scope'],
  ['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'calendar-scope'],
  ['accessNotConfigured', 'calendar-api-disabled'],
  ['SERVICE_DISABLED', 'calendar-api-disabled'],
  ['forbidden', 'calendar-forbidden'],
  ['forbiddenForNonOrganizer', 'calendar-forbidden'],
  ['rateLimitExceeded', 'calendar-rate-limit'],
  ['userRateLimitExceeded', 'calendar-rate-limit'],
  ['quotaExceeded', 'calendar-rate-limit'],
  ['dailyLimitExceeded', 'calendar-rate-limit']
]);

// The UI receives only a fixed, short hint. Never echo Google's body, message,
// request id, or an unrecognised code into a user-facing answer.
const HINTS = Object.freeze({
  'calendar-scope': 'カレンダーの書込許可が不足しています。Google と結び直してください。',
  'calendar-api-disabled': 'Google Cloud で Calendar API を有効にしてください。',
  'calendar-forbidden': 'この予定への書込権限がありません。記録先の権限を確認してください。',
  'calendar-rate-limit': 'Google の利用制限中です。時間を置いて自動で再送します。',
  'http-403': 'Google が記録を拒否しました（403）。権限や利用制限を確認してください。',
  'http-401': 'Google にログインし直してください（401）。'
});

function calendarErrorHint(code) {
  if (code === 'needs-missing') return 'カレンダープラグインの依存宣言が不足しています。プラグインを更新してください。再ログインでは直りません。';
  if (typeof code !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(code)) return '';
  return HINTS[code] || 'Google カレンダーへの記録に失敗しました。再送を試してください。';
}

function reasonCode(body) {
  const error = body && body.error;
  if (!error || typeof error !== 'object') return '';
  const rows = [].concat(Array.isArray(error.errors) ? error.errors.slice(0, 8) : [],
    Array.isArray(error.details) ? error.details.slice(0, 8) : []);
  for (const row of rows) {
    const code = row && REASONS.get(row.reason);
    if (code) return code;
  }
  return '';
}

function withCalendarErrors(fetchImpl) {
  return async function calendarFetch(url, init) {
    const response = await fetchImpl(url, init);
    if (!/^https:\/\/www\.googleapis\.com\/calendar\/v3\//.test(String(url)) ||
        !response || (response.status !== 403 && response.status !== 429)) return response;
    let code = '';
    try { code = reasonCode(await response.json()); } catch (_) { /* 不明なら元のHTTPコードを保つ */ }
    if (!code) return response;
    const error = new Error(code);
    error.code = code;
    throw error;
  };
}

module.exports = { reasonCode, withCalendarErrors, calendarErrorHint, HINTS };
