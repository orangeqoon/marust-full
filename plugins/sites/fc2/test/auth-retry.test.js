'use strict';

// FC2 認証切れ後の auth.updated 受信による自動リトライ（1回限り・TTL・再起動抑止）の試験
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

function makeFetchSequence(seq) {
  let i = 0;
  return async () => {
    const step = seq[Math.min(i, seq.length - 1)];
    i += 1;
    return step();
  };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 15));
}

(async () => {
  // 1. unauthorized で保留 → auth.updated で自動リトライ成功（1回だけ・ブラウザは初回のみ）
  {
    let clock = 1000000;
    const opened = [];
    const calls = [];
    const site = createSiteFc2({
      now: () => new Date(clock),
      fetch: async (url, init) => {
        calls.push({ url, method: init && init.method, body: init && init.body });
        if (calls.length === 1) {
          return { status: 403, async text() { return ''; } };
        }
        if (url.includes('channelEdit.php') && init.body && init.body.includes('mode=get')) {
          return { status: 200, async text() { return JSON.stringify({ status: 1, data: { title: 'OLD' } }); } };
        }
        if (init.method === 'GET') {
          return { status: 200, async text() { return "loginToken: '0123456789abcdef0123456789abcdef'"; } };
        }
        return { status: 200, async text() { return JSON.stringify({ status: 1 }); } };
      }
    });
    site.load(ctxWith('live', VALID_SECRETS, opened));

    const r1 = await site.updateMetadata({ title: 'Recovered Title' }, {});
    assert.deepStrictEqual(r1, { ok: false, error: 'unauthorized' });
    assert.strictEqual(opened.length, 1);

    clock += 60 * 1000;
    site.onEvent('auth.updated', { site: 'fc2' });
    await flush();

    const status = await site.getStatus({});
    assert.strictEqual(status.result, 'ok');
    assert.strictEqual(status.title, 'Recovered Title');
    assert.strictEqual(opened.length, 1);

    // 2回目の auth.updated では二重送信しない
    const beforeCount = calls.length;
    site.onEvent('auth.updated', { site: 'fc2' });
    await flush();
    assert.strictEqual(calls.length, beforeCount);
  }

  // 2. TTL 超過後は自動リトライしない
  {
    let clock = 1000000;
    const opened = [];
    let fetchCount = 0;
    const site = createSiteFc2({
      now: () => new Date(clock),
      fetch: async () => {
        fetchCount += 1;
        return { status: 403, async text() { return ''; } };
      }
    });
    site.load(ctxWith('live', VALID_SECRETS, opened));

    await site.updateMetadata({ title: 'Old Title' }, {});
    assert.strictEqual(fetchCount, 1);

    clock += 31 * 60 * 1000;
    site.onEvent('auth.updated', { site: 'fc2' });
    await flush();
    assert.strictEqual(fetchCount, 1);
  }

  // 3. 自動リトライが再び unauthorized でも外部ブラウザを再起動しない
  {
    let clock = 1000000;
    const opened = [];
    let fetchCount = 0;
    const site = createSiteFc2({
      now: () => new Date(clock),
      fetch: makeFetchSequence([
        () => { fetchCount += 1; return { status: 403, async text() { return ''; } }; }
      ])
    });
    site.load(ctxWith('live', VALID_SECRETS, opened));

    await site.updateMetadata({ title: 'Still Failing' }, {});
    assert.strictEqual(opened.length, 1);
    assert.strictEqual(fetchCount, 1);

    site.onEvent('auth.updated', { site: 'fc2' });
    await flush();
    assert.strictEqual(fetchCount, 2);
    assert.strictEqual(opened.length, 1);
  }

  console.log('fc2 auth-retry: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
