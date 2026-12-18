'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { createThumbnail } = require('../plugins/thumbnail');

function response(status, body) {
  return {
    status,
    async text() { return body == null ? '' : JSON.stringify(body); }
  };
}

function context(dir, fetch) {
  return {
    dataDir: dir,
    mode: () => 'live',
    secrets: {
      async get(name) {
        if (name === 'youtube.oauth') {
          return { ok: true, value: JSON.stringify({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }) };
        }
        if (name === 'cookies.niconico-main') {
          return { ok: true, value: JSON.stringify({ user_session: 'session-share-flow' }) };
        }
        return { ok: false };
      },
      async set() { return { ok: true }; }
    },
    fetch,
    logger() {}
  };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-share-flow-'));
  const image = path.join(root, 'share.png');
  await sharp({ create: { width: 1280, height: 720, channels: 3, background: { r: 30, g: 100, b: 210 } } }).png().toFile(image);

  let niconicoFails = true;
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/token')) return response(200, { access_token: 'access-share-flow', expires_in: 3600 });
    if (url.includes('/thumbnails/set')) return response(200, { ok: true });
    if (url.endsWith('/programs/thumbnails')) {
      if (niconicoFails) return response(403, {});
      return response(200, { data: { '640x360': 'https://cdn.example/thumb.jpg' } });
    }
    if (url.endsWith('/programs/lv123456')) return response(200, { data: {} });
    return response(404, {});
  };

  const dataDir = path.join(root, 'state');
  const plugin = createThumbnail({ fetch });
  plugin.load(context(dataDir, fetch));
  const preferences = plugin.preferences({
    sites: ['youtube', 'niconico'],
    immediate: false,
    clipboardEnabled: false,
    targets: {
      youtube: { video: 'explicit', videoId: 'youtube-target-1' },
      niconico: { video: 'explicit', videoId: 'lv123456' }
    }
  });
  assert.strictEqual(preferences.ok, true);
  assert.strictEqual(preferences.settings.version, 3);

  const accepted = await plugin.captureReady({ file: image, source: 'share', requestId: 'request-share-1' });
  assert.strictEqual(accepted.ok, true);
  assert.strictEqual(accepted.state, 'pending');

  const first = await plugin.applyFile({ jobId: accepted.jobId, sites: ['youtube', 'niconico'] });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.state, 'partial');
  assert.deepStrictEqual(first.results.map((row) => [row.site, row.ok]), [
    ['youtube', true],
    ['niconico', false]
  ]);

  const statusAfterPartial = await plugin.status();
  assert.strictEqual(statusAfterPartial.jobs[0].state, 'partial');
  assert.strictEqual(statusAfterPartial.jobs[0].results.find((row) => row.site === 'youtube').ok, true);
  const youtubeUploadsBeforeRetry = calls.filter((row) => row.url.includes('/thumbnails/set')).length;
  const nicoUploadsBeforeRetry = calls.filter((row) => row.url.endsWith('/programs/thumbnails')).length;
  assert.strictEqual(youtubeUploadsBeforeRetry, 1);
  assert.strictEqual(nicoUploadsBeforeRetry, 1);

  assert.deepStrictEqual(await plugin.applyFile({ jobId: accepted.jobId, sites: ['youtube'] }), {
    ok: false,
    error: 'no-failed-sites',
    jobId: accepted.jobId,
    state: 'partial'
  });

  niconicoFails = false;
  const retry = await plugin.applyFile({ jobId: accepted.jobId });
  assert.strictEqual(retry.ok, true);
  assert.strictEqual(retry.state, 'succeeded');
  assert.strictEqual(calls.filter((row) => row.url.includes('/thumbnails/set')).length, youtubeUploadsBeforeRetry);
  assert.strictEqual(calls.filter((row) => row.url.endsWith('/programs/thumbnails')).length, nicoUploadsBeforeRetry + 1);
  assert.strictEqual(calls.filter((row) => row.url.endsWith('/programs/lv123456')).length, 1);

  const final = (await plugin.status()).jobs[0];
  assert.strictEqual(final.state, 'succeeded');
  assert.deepStrictEqual(final.results.map((row) => [row.site, row.ok]), [
    ['youtube', true],
    ['niconico', true]
  ]);

  const mismatch = await plugin.setBatch({ sites: ['youtube'], video: 'lv123456', file: image });
  assert.deepStrictEqual(mismatch, { ok: false, site: 'youtube', error: 'invalid-target' });
  assert.strictEqual(calls.filter((row) => row.url.includes('/thumbnails/set')).length, youtubeUploadsBeforeRetry);

  const noCredentials = createThumbnail({
    fetch: async (url) => {
      if (url.includes('/token')) return response(200, { access_token: 'access-no-nico', expires_in: 3600 });
      return response(404, {});
    }
  });
  noCredentials.load({
    dataDir: path.join(root, 'no-credentials'),
    mode: () => 'live',
    secrets: { async get(name) { return name === 'youtube.oauth' ? { ok: true, value: JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r' }) } : { ok: false }; } }
  });
  const noNico = await noCredentials.set({ site: 'niconico', video: 'lv123456', file: image });
  assert.deepStrictEqual(noNico, { ok: false, site: 'niconico', error: 'no-credentials' });

  fs.rmSync(root, { recursive: true, force: true });
  console.log('[marust] thumbnail share flow tests passed');
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});

