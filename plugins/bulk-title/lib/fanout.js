'use strict';

/**
 * 題名とカテゴリを各サイトへ送る（V2 で host/layer1/orchestrator.js の fanout から移した）。
 * 行・message の言葉は移す前と同じ: live-not-confirmed / superseded-by-v2 / needs-title / needs-title-or-category /
 * not-configured / not-configured-timeout / no-fanout / legacy-mode / plugin-stuck / superseded。
 * サイトの中身は ctx.peers 経由でしか呼べない。モードの扱い（legacy は呼ばない・shadow は dryRun）と順番待ちは本体が守る。
 * 本物の送信の確認の門（hubFanoutDecision）は本体の hub.fanout にある。ここは渡された allowedLiveIds を見るだけ。
 */

const { normalizeSiteId, resolveTitlesForSites } = require('./site-titles');

const CODE_RE = /^[a-z0-9-]{1,40}$/;

function skip(id, message) {
  return { id: id, result: 'skip', elapsedMs: 0, message: message };
}

function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function createFanout(options) {
  const opts = options || {};
  const peers = opts.peers;
  const bus = opts.bus || null;
  const logger = typeof opts.logger === 'function' ? opts.logger : function () {};
  // ctx.audit（形は核が決める: fields。記録への追記: append）。無ければ記録しない
  const audit = opts.audit && typeof opts.audit.append === 'function' && opts.audit.fields ? opts.audit : null;
  const siteRules = opts.siteRules || null;
  const translator = opts.translator || null;
  const onSiteTitles = typeof opts.onSiteTitles === 'function' ? opts.onSiteTitles : null;

  function currentSiteRules() {
    if (!siteRules) return null;
    if (typeof siteRules.get === 'function') {
      const got = siteRules.get();
      return got && got.sites ? got.sites : got;
    }
    return siteRules;
  }

  // L9b: ログイン切れ（unauthorized / login-expired / refresh-failed / refresh-unavailable）を site.trouble で知らせる。同じサイトは直る（送れる）まで 1 回だけ。
  // 切れたサイトだけ飛ばす（ほかのサイトへは送る）。shadow・dryRun は実際に送っていないので出さない
  const LOGIN_ERROR_CODES = new Set(['unauthorized', 'login-expired', 'refresh-failed', 'refresh-unavailable']);
  const troubled = new Set();
  function reportTrouble(id, row, mode, dryRun) {
    if (!bus || typeof bus.publish !== 'function' || mode !== 'live' || dryRun) return;
    const site = String(id).replace(/^site-/, '');
    if (row.result === 'ok') { troubled.delete(site); return; }
    if (row.result !== 'error' || !LOGIN_ERROR_CODES.has(row.message)) return;
    if (troubled.has(site)) return;
    troubled.add(site);
    try {
      bus.publish('site.trouble', { site: site, job: 'title', kind: 'login-expired', code: 'login-expired', at: new Date().toISOString() });
    } catch (_) { /* 通知が落ちても行は返す */ }
  }

  function withMode(row, mode) {
    return Object.assign({}, row, { mode: mode });
  }

  // ran（peers.run の答え）を行にする。value は出さない
  function rowOf(id, ran) {
    return {
      id: id,
      result: ran && ran.result != null ? ran.result : 'error',
      elapsedMs: ran && ran.elapsedMs != null ? ran.elapsedMs : 0,
      message: ran && ran.message != null ? ran.message : ''
    };
  }

  // updateMetadata は { ok:false, error } を返してきたら失敗として扱う
  function metadataRow(id, ran) {
    const row = rowOf(id, ran);
    const value = ran && ran.value;
    if (row.result === 'ok' && value && value.dryRun === true) { row.message = 'dry-run'; return row; }
    if (row.result === 'ok' && value && value.verified === false) { row.result = 'unverified'; row.message = CODE_RE.test(value.reason || '') ? value.reason : 'not-verified'; return row; }
    if (row.result === 'ok' && value && typeof value === 'object' && !Array.isArray(value) && value.ok === false) {
      const code = value.error;
      row.result = 'error';
      row.message = typeof code === 'string' && CODE_RE.test(code) ? code : 'failed';
    }
    return row;
  }

  // isConfigured。送れる状態なら null、だめなら skip の行
  async function considerConfigured(id, gate) {
    if (!gate.ok) return skip(id, gate.message);
    const checked = await peers.run(id, 'isConfigured', []);
    if (checked && checked.result === 'timeout') return skip(id, 'not-configured-timeout');
    if (!checked || checked.result !== 'ok' || !checked.value) {
      const row = skip(id, 'not-configured');
      // 足りない物（N1）。サイトが loginNeeds を持つときだけ、種類の言葉（need / how）を付ける。message は変えない
      const needs = await askNeeds(id);
      if (needs) { row.need = needs.need; row.how = needs.how; }
      return row;
    }
    return null;
  }

  // loginNeeds の答えから need / how を取る。timeout・未対応・形が違うときは null（付けない）
  async function askNeeds(id) {
    let ran;
    try { ran = await peers.run(id, 'loginNeeds', []); } catch (_) { return null; }
    const v = ran && ran.result === 'ok' ? ran.value : null;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    if (typeof v.need !== 'string' || !CODE_RE.test(v.need)) return null;
    if (typeof v.how !== 'string' || !CODE_RE.test(v.how)) return null;
    return { need: v.need, how: v.how };
  }

  function writeAudit(record) {
    if (!audit) return;
    const ok = audit.append(record);
    if (!ok) logger('warn', 'shadow log was not written');
  }

  async function fanout(intent) {
    const list = peers.list();
    const byId = {};
    list.forEach(function (row) { byId[row.id] = row; });
    const title = intent && intent.title != null ? String(intent.title) : '';
    const category = intent && intent.category != null ? String(intent.category) : '';
    const source = (intent && intent.source) || 'timer-ui';

    function supersededByV2(id) {
      if (!id || id.indexOf('site-') === 0) return false;
      const v2 = byId['site-' + id];
      return !!v2 && v2.mode !== 'legacy';
    }

    const results = new Array(list.length);
    const active = [];

    await Promise.all(list.map(async function (rec, idx) {
      const id = rec.id;
      const mode = rec.mode;
      const fan = rec.fanout;
      if (supersededByV2(id)) {
        results[idx] = withMode(skip(id, 'superseded-by-v2'), mode);
        return;
      }
      if (mode === 'legacy') {
        results[idx] = withMode(skip(id, 'legacy-mode'), mode);
        return;
      }
      if (mode === 'live' && intent && Array.isArray(intent.allowedLiveIds) && intent.allowedLiveIds.indexOf(id) === -1) {
        results[idx] = withMode(skip(id, 'live-not-confirmed'), mode);
        return;
      }
      const dryRun = mode === 'shadow' ? true : !!(intent && intent.dryRun);
      const meta = { source: source, dryRun: dryRun, mode: mode };
      const isV2Site = rec.manifestVersion === 2 && rec.provides.indexOf('stream.site@1') !== -1;
      if (isV2Site) {
        const denied = await considerConfigured(id, { ok: true });
        if (denied) {
          if (bus && typeof bus.publish === 'function' && mode === 'live' && !dryRun && denied.result === 'skip' && denied.message === 'not-configured') {
            try {
              bus.publish('plugin.dataChanged', {
                topic: 'site.notConfigured',
                site: String(id).replace(/^site-/, ''),
                need: denied.need || '',
                how: denied.how || ''
              });
            } catch (_) { /* 通知が落ちても行は返す */ }
          }
          results[idx] = withMode(denied, mode);
          return;
        }
        active.push({ idx, id, mode, dryRun, meta, isV2Site: true, method: 'updateMetadata' });
        return;
      }
      if (!fan) {
        results[idx] = withMode(skip(id, 'no-fanout'), mode);
        return;
      }
      let gate = { ok: true };
      if (fan.requires === 'title' && !hasText(title)) gate = { ok: false, message: 'needs-title' };
      if (fan.requires === 'title-or-category' && !hasText(title) && !hasText(category)) {
        gate = { ok: false, message: 'needs-title-or-category' };
      }
      const denied = await considerConfigured(id, gate);
      if (denied) {
        results[idx] = withMode(denied, mode);
        return;
      }
      active.push({ idx, id, mode, dryRun, meta, isV2Site: false, method: fan.method });
    }));

    let resolvedTitles = {};
    const rulesNow = currentSiteRules();
    if (hasText(title) && active.length > 0 && (rulesNow || translator)) {
      const targetSites = active.map((entry) => normalizeSiteId(entry.id)).filter(Boolean);
      if (targetSites.length > 0) {
        const resolved = await resolveTitlesForSites(title, targetSites, {
          rules: rulesNow || {},
          translator: translator
        });
        resolvedTitles = resolved.titles || {};
        if (resolved.translateError) {
          logger('warn', 'site-title translate fallback: ' + resolved.translateError);
        }
      }
    }

    const sentTitles = {};
    await Promise.all(active.map(async function (entry) {
      const siteKey = normalizeSiteId(entry.id);
      const siteTitle = (siteKey && resolvedTitles[siteKey]) ? resolvedTitles[siteKey] : title;
      if (siteKey && hasText(siteTitle)) sentTitles[siteKey] = siteTitle;

      if (entry.isV2Site) {
        const ran = await peers.run(entry.id, 'updateMetadata', [{ title: siteTitle, category: category }, entry.meta], { queue: 'fanout' });
        const done = metadataRow(entry.id, ran);
        reportTrouble(entry.id, done, entry.mode, entry.dryRun);
        results[entry.idx] = withMode(done, entry.mode);
        return;
      }
      let args;
      if (entry.method === 'updateStream') args = [siteTitle || '', category || '', entry.meta];
      else if (entry.method === 'updateTitle') args = [siteTitle, entry.meta];
      else args = [category, entry.meta];
      const ran = await peers.run(entry.id, entry.method, args, { queue: 'fanout' });
      const done = rowOf(entry.id, ran);
      if (entry.dryRun && done.result === 'ok') done.message = 'dry-run';
      results[entry.idx] = withMode(done, entry.mode);
    }));

    if (onSiteTitles) {
      try { onSiteTitles(sentTitles); } catch (_) { /* ignore */ }
    }

    const rows = results;
    if (audit) writeAudit({
      ts: audit.fields.localIso(),
      kind: 'fanout',
      source: source,
      title: audit.fields.clipField(title),
      category: audit.fields.clipField(category),
      sites: audit.fields.summarizeSites(rows)
    });
    if (bus && typeof bus.publish === 'function') {
      const metaPayload = {};
      if (hasText(title)) metaPayload.title = title;
      if (hasText(category)) metaPayload.category = category;
      if (Object.keys(metaPayload).length > 0) {
        try { bus.publish('stream.metadata.changed', metaPayload); } catch (_) { /* 通知が落ちても行は返す */ }
      }
    }
    return rows;
  }

  return { fanout: fanout };
}

module.exports = { createFanout };
