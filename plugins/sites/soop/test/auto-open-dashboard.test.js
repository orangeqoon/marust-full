'use strict';

// SOOP 認証切れ／未設定（soop-save 未同期・unauthorized）時の外部ブラウザ自動起動とクールダウン試験
const assert = require('assert');
const { createSiteSoop } = require('../site');
const { createFanout } = require('../../../bulk-title/lib/fanout');

function ctxWith(mode, secretsMap, openedUrls) {
  return {
    id: 'site-soop',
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
  'cookies.soop-main': { PdboxTicket: 'c' },
  'capture.soop-main.soop-save': { url: 'https://api-broadcast.sooplive.com/broad/setting', method: 'POST', body: { title: 'old' } }
};

(async () => {
  // 1. live で unauthorized になると 1 回だけ https://dashboard.sooplive.com/ を開く（2回目はクールダウン）
  {
    let clock = 1000000;
    const opened = [];
    const site = createSiteSoop({
      now: () => new Date(clock),
      fetch: async () => ({ status: 401, async text() { return ''; } })
    });
    site.load(ctxWith('live', VALID_SECRETS, opened));

    const r1 = await site.updateMetadata({ title: 'T1' }, {});
    assert.deepStrictEqual(r1, { ok: false, error: 'unauthorized' });
    assert.deepStrictEqual(opened, ['https://dashboard.sooplive.com/']);

    clock += 30000;
    const r2 = await site.updateMetadata({ title: 'T2' }, {});
    assert.deepStrictEqual(r2, { ok: false, error: 'unauthorized' });
    assert.strictEqual(opened.length, 1);

    // auth.updated（site: soop）でガードリセット
    site.onEvent('auth.updated', { site: 'soop' });
    const r3 = await site.updateMetadata({ title: 'T3' }, {});
    assert.deepStrictEqual(r3, { ok: false, error: 'unauthorized' });
    assert.strictEqual(opened.length, 2);
  }

  // 2. bulk-title の considerConfigured が Cookie 欠如の not-configured でスキップした時も plugin.dataChanged(site.notConfigured) 経由で 1 回開く
  {
    const published = [];
    const opened = [];
    const site = createSiteSoop({});
    site.load(ctxWith('live', {}, opened));

    const peers = {
      list: () => [{ id: 'site-soop', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'], fanout: null }],
      run: async (_id, method) => {
        if (method === 'isConfigured') return { result: 'ok', value: await site.isConfigured(), elapsedMs: 0 };
        if (method === 'loginNeeds') return { result: 'ok', value: await site.loginNeeds(), elapsedMs: 0 };
        return { result: 'error', message: 'unexpected' };
      }
    };
    const fan = createFanout({
      peers,
      bus: {
        publish: (name, payload) => {
          published.push([name, payload]);
          site.onEvent(name, payload, { source: 'bulk-title' });
          return 1;
        }
      }
    });
    const rows = await fan.fanout({ title: 'T1', category: '' });
    assert.strictEqual(rows[0].message, 'not-configured');
    assert.strictEqual(rows[0].need, 'cookies');
    assert.ok(published.some(([n, p]) => n === 'plugin.dataChanged' && p.topic === 'site.notConfigured' && p.site === 'soop'));
    assert.deepStrictEqual(opened, ['https://dashboard.sooplive.com/']);

    // shadow / dryRun では開かない
    const openedDry = [];
    const drySite = createSiteSoop({});
    drySite.load(ctxWith('live', {}, openedDry));
    await drySite.updateMetadata({ title: 'T1' }, { dryRun: true });
    assert.strictEqual(openedDry.length, 0);
  }

  // 3. Cookie のみで GET /broad/pc/external-device/settings が 401 のとき unauthorized で https://dashboard.sooplive.com/ を開く
  {
    const opened = [];
    const calls = [];
    const site = createSiteSoop({
      now: () => new Date(1000000),
      fetch: async (url) => {
        calls.push(String(url));
        return { status: 401, async text() { return ''; } };
      }
    });
    site.load(ctxWith('live', { 'cookies.soop-main': { PdboxTicket: 'c' } }, opened));

    const res = await site.updateMetadata({ title: 'T1' }, {});
    assert.deepStrictEqual(res, { ok: false, error: 'unauthorized' });
    assert.deepStrictEqual(calls, ['https://api-broadcast.sooplive.com/broad/pc/external-device/settings']);
    assert.deepStrictEqual(opened, ['https://dashboard.sooplive.com/']);
  }

  console.log('soop auto-open-dashboard: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
