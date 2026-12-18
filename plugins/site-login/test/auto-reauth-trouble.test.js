'use strict';

// YouTube 認証切れ（refresh-failed / refresh-unavailable / unauthorized）検知時の自動 OAuth ブラウザ起動とクールダウン試験
const assert = require('assert');
const { createFanout } = require('../../bulk-title/lib/fanout');
const siteLogin = require('../index');

(async () => {
  // 1. fanout.js: refresh-failed / refresh-unavailable も site.trouble(login-expired) を 1 回だけ発行し、ok でリセット
  {
    const published = [];
    const replies = [
      { ok: false, error: 'refresh-failed' },
      { ok: false, error: 'refresh-failed' },
      { ok: true },
      { ok: false, error: 'refresh-unavailable' }
    ];
    const peers = {
      list: () => [{ id: 'site-youtube', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'], fanout: null }],
      run: async (_id, method) => method === 'isConfigured'
        ? { result: 'ok', value: true, elapsedMs: 0 }
        : { result: 'ok', value: replies.shift(), elapsedMs: 0 }
    };
    const fan = createFanout({
      peers,
      bus: { publish: (name, payload) => { published.push([name, payload]); return 1; } }
    });
    await fan.fanout({ title: 'T1', category: '' });
    await fan.fanout({ title: 'T2', category: '' });
    const troubles1 = published.filter((p) => p[0] === 'site.trouble');
    assert.strictEqual(troubles1.length, 1);
    assert.deepStrictEqual([troubles1[0][1].site, troubles1[0][1].kind], ['youtube', 'login-expired']);

    await fan.fanout({ title: 'T3', category: '' }); // ok -> リセット
    await fan.fanout({ title: 'T4', category: '' }); // refresh-unavailable -> 再発行
    const troubles2 = published.filter((p) => p[0] === 'site.trouble');
    assert.strictEqual(troubles2.length, 2);
  }

  // 2. createAutoReauthTrigger: live + youtube + login-expired のみ起動、クールダウン、succeeded で解除、busy 非記録
  {
    let clock = 1000000;
    const started = [];
    let busy = false;
    const trig = siteLogin._createAutoReauthTrigger({ now: () => clock });
    const startJob = (site) => {
      if (busy) return { ok: false, error: 'busy' };
      started.push(site);
      return { ok: true, jobId: 'j-' + started.length, site, state: 'pending' };
    };

    // non-live / other site / other kind は無視
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'login-expired' }, false, startJob), false);
    assert.strictEqual(trig.onTrouble({ site: 'twitch', kind: 'login-expired' }, true, startJob), false);
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'failed' }, true, startJob), false);
    assert.strictEqual(started.length, 0);

    // busy のときはクールダウンを記録しない
    busy = true;
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'login-expired' }, true, startJob), false);
    busy = false;

    // 初回は起動
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'login-expired' }, true, startJob), true);
    assert.deepStrictEqual(started, ['youtube']);

    // クールダウン中（10分未満）は起動しない
    clock += 5 * 60 * 1000;
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'login-expired' }, true, startJob), false);
    assert.strictEqual(started.length, 1);

    // auth.reauthCompleted(succeeded) でクールダウン解除
    trig.onCompleted({ site: 'youtube', state: 'succeeded' });
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'login-expired' }, true, startJob), true);
    assert.strictEqual(started.length, 2);

    // 10分経過でも再起動可能
    clock += 10 * 60 * 1000 + 1;
    assert.strictEqual(trig.onTrouble({ site: 'youtube', kind: 'login-expired' }, true, startJob), true);
    assert.strictEqual(started.length, 3);
  }

  // 3. site-login 本体統合: load + onEvent('site.trouble') で auth.reauthStart 相当が走り external.open が呼ばれる
  {
    const opened = [];
    const logs = [];
    const ctx = {
      mode: () => 'live',
      logger: (level, msg) => logs.push([level, msg]),
      secrets: {
        get: async (name) => name === 'youtube.oauth'
          ? { ok: true, value: JSON.stringify({ client_id: 'cid', client_secret: 'csec', redirect_uri: 'http://127.0.0.1:45891/cb' }) }
          : { ok: false, error: 'not-found' },
        set: async () => ({ ok: true })
      },
      api: { register() {}, call: async () => ({ ok: true }) },
      peers: { run: async () => ({ result: 'ok', value: null }) },
      bus: { publish() { return 0; } },
      external: { open: async (url) => { opened.push(url); } }
    };
    siteLogin.load(ctx);
    siteLogin.start();
    siteLogin.onEvent('site.trouble', { site: 'youtube', job: 'title', kind: 'login-expired' });
    for (let i = 0; i < 40 && opened.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.strictEqual(opened.length, 1, 'Google OAuth URL が既定ブラウザ口へ渡る');
    assert.ok(opened[0].startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
    assert.ok(logs.some((l) => l[1] === 'auto-reauth: youtube'));
    siteLogin.destroy();
  }

  console.log('site-login auto-reauth-trouble: ok');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
