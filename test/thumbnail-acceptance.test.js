'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { createThumbnail } = require('../plugins/thumbnail');
const reply = (status, value) => ({ status, text: async () => JSON.stringify(value) });
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-acceptance-'));
  let plugin;
  let nicoFails = false;
  const requests = [];
  const methods = {};
  const ctx = {
    dataDir: dir, mode: () => 'live',
    api: { register(name, handler, schema) { methods[name] = { handler, schema }; } },
    secrets: { get: async (name) => ({ ok: true, value: JSON.stringify(name === 'youtube.oauth'
      ? { client_id: 'fixture-client', client_secret: 'fixture-secret', refresh_token: 'fixture-refresh' }
      : { user_session: 'fixture-session' }) }), set: async () => ({ ok: true }) }
  };
  const options = { fetch: async (url, init) => {
    requests.push({ url, method: init.method });
    if (url.includes('oauth2.googleapis.com/token')) return reply(200, { access_token: 'fixture-access', expires_in: 3600 });
    if (url.includes('/thumbnails/set')) return reply(200, {});
    if (url.endsWith('/programs/thumbnails')) return reply(nicoFails ? 403 : 200, { data: { '640x360': 'https://example.invalid/fixture.jpg' } });
    if (/\/programs\/lv123456$/.test(url) && init.method === 'PATCH') return reply(200, {});
    throw new Error('unexpected fake request');
  } };
  const preferences = (immediate) => ({ version: 2, sites: ['youtube', 'niconico'], immediate, clipboardEnabled: false,
    targets: { youtube: { video: 'explicit', videoId: 'video-good' }, niconico: { video: 'explicit', videoId: 'lv123456' } } });
  async function settled(id) {
    for (let i = 0; i < 200; i++) {
      const job = (await plugin.status()).jobs.find((row) => row.id === id);
      if (job && !['pending', 'processing'].includes(job.state)) return job;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('job did not settle');
  }
  try {
    const red = path.join(dir, 'red.png'); const blue = path.join(dir, 'blue.png'); const yellow = path.join(dir, 'yellow.png');
    for (const [file, color] of [[red, 'red'], [blue, 'blue'], [yellow, 'yellow']]) await sharp({ create: { width: 320, height: 240, channels: 3, background: color } }).png().toFile(file);
    plugin = createThumbnail(options); plugin.load(ctx); plugin.start();
    assert.strictEqual(plugin.preferences(preferences(false)).ok, true);
    const pending = await plugin.captureReady({ file: red });
    assert.strictEqual(pending.ok, true); assert(pending.jobId);
    assert.strictEqual(pending.state, 'pending');
    assert.strictEqual(requests.length, 0, 'accepting pending must not send');
    assert.notStrictEqual(pending.file, red, 'accepted image must be a managed copy');
    assert.strictEqual(methods['thumbnail.applyFile'].schema.params.file.required, false);
    const sent = await methods['thumbnail.applyFile'].handler({ jobId: pending.jobId, sites: ['youtube', 'niconico'] });
    assert.strictEqual(sent.ok, true, 'pending job must support explicit first send');
    assert.strictEqual((await settled(pending.jobId)).state, 'succeeded');
    assert.strictEqual(plugin.preferences(preferences(true)).ok, true);
    nicoFails = true;
    const automatic = await plugin.captureReady({ file: blue });
    assert.strictEqual((await settled(automatic.jobId)).state, 'partial', 'immediate must work without UI');
    const youtubeCount = () => requests.filter((row) => row.url.includes('/thumbnails/set')).length;
    const beforeRetry = youtubeCount(); nicoFails = false;
    const retried = await plugin.applyFile({ jobId: automatic.jobId, sites: ['youtube', 'niconico'] });
    assert.strictEqual(retried.ok, true, JSON.stringify(retried));
    assert.strictEqual(youtubeCount(), beforeRetry, 'retry must not resend successful sites');
    plugin.preferences(preferences(false));
    const held = await plugin.captureReady({ file: yellow });
    plugin.destroy(); plugin = createThumbnail(options); plugin.load(ctx);
    const restored = await plugin.status();
    assert.strictEqual(restored.settings.version, 3);
    assert(restored.jobs.some((job) => job.id === held.jobId && job.state === 'pending'));
    assert(fs.existsSync(restored.pendingFile));
    console.log('[marust] thumbnail acceptance passed');
  } finally { if (plugin) plugin.destroy(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
