'use strict';

// FC2 認証切れ・未設定時の外部ブラウザ自動起動と連打防止（クールダウン・復旧後リセット）の試験
const assert = require('assert');
const { createSiteFc2 } = require('../site');

function ctxWith(mode, secretsMap, openedUrls) {
  return {
    id: 'site-fc2',
    mode: () => mode,
    logger() {},
    secrets: {
      async get(name) {
        if (!Object.prototype.hasOwnProperty.call(secretsMap, name)) {
          return { ok: false, error: 'unavailable' };
        }
        const v = secretsMap[name];
        return { ok: true, value: typeof v === 'string' ? v : JSON.stringify(v) };
      }
    },
    external: {
      open(url) {
        openedUrls.push(url);
        return Promise.resolve();
      }
    }
  };
}

const VALID_SECRETS = {
  'cookies.fc2-main': { cookies: { PHPSESSID: 'c' } },
  'fc2.config': { channel_id: '555' }
};

(async () => {
  // 1. live で unauthorized になると 1 回だけ https://live.fc2.com/ を開く（2回目はクールダウンで開かない）
  {
    let clock = 1000000;
    const opened = [];
    const site = createSiteFc2({
      now: () => new Date(clock),
      fetch: async () => ({ status: 403, async text() { return ''; } })
    });
    site.load(ctxWith('live', VALID_SECRETS, opened));

    const r1 = await site.updateMetadata({ title: 'T1' }, {});
    assert.deepStrictEqual(r1, { ok: false, error: 'unauthorized' });
    assert.deepStrictEqual(opened, ['https://live.fc2.com/']);

    // 同じ障害中は連打しない
    clock += 30000;
    const r2 = await site.updateMetadata({ title: 'T2' }, {});
    assert.deepStrictEqual(r2, { ok: false, error: 'unauthorized' });
    assert.strictEqual(opened.length, 1);

    // auth.updated（site: fc2）後はガードがリセットされ、再失効時に開ける
    site.onEvent('auth.updated', { site: 'fc2' });
    const r3 = await site.updateMetadata({ title: 'T3' }, {});
    assert.deepStrictEqual(r3, { ok: false, error: 'unauthorized' });
    assert.strictEqual(opened.length, 2);
  }

  // 2. shadow / dryRun / legacy では外部ブラウザを開かない
  {
    const opened = [];
    const site = createSiteFc2({
      fetch: async () => ({ status: 403, async text() { return ''; } })
    });
    site.load(ctxWith('shadow', {}, opened));
    await site.updateMetadata({ title: 'T1' }, {});
    assert.strictEqual(opened.length, 0);

    site.load(ctxWith('live', {}, opened));
    await site.updateMetadata({ title: 'T1' }, { dryRun: true });
    assert.strictEqual(opened.length, 0);

    // live + not-configured（dryRun でない）なら 1 回開く
    const r = await site.updateMetadata({ title: 'T1' }, {});
    assert.deepStrictEqual(r, { ok: false, error: 'not-configured' });
    assert.deepStrictEqual(opened, ['https://live.fc2.com/']);
  }

  // 3. openLogin アクションは明示呼び出しで開く
  {
    const opened = [];
    const site = createSiteFc2({});
    site.load(ctxWith('live', VALID_SECRETS, opened));
    const res = await site.actions.openLogin({});
    assert.deepStrictEqual(res, { ok: true });
    assert.deepStrictEqual(opened, ['https://live.fc2.com/']);
  }

  console.log('fc2 auto-open-login: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
