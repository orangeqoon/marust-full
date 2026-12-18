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

function context(dir, mode, fetch) {
  return {
    dataDir: dir,
    mode: () => mode || 'live',
    secrets: {
      async get(name) {
        if (name === 'youtube.oauth') {
          return { ok: true, value: JSON.stringify({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }) };
        }
        return { ok: false };
      },
      async set() { return { ok: true }; }
    },
    fetch,
    logger() {}
  };
}

async function waitFor(check, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < (timeoutMs || 3000)) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-capture-'));
  const imageA = path.join(root, 'same-a.png');
  const imageB = path.join(root, 'same-b.png');
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/token')) return response(200, { access_token: 'access-capture', expires_in: 3600 });
    if (url.includes('/thumbnails/set')) return response(200, { ok: true });
    return response(404, {});
  };
  await sharp({ create: { width: 900, height: 500, channels: 4, background: { r: 240, g: 80, b: 30, alpha: 1 } } })
    .png({ compressionLevel: 0 })
    .toFile(imageA);
  await sharp({ create: { width: 900, height: 500, channels: 4, background: { r: 240, g: 80, b: 30, alpha: 1 } } })
    .png({ compressionLevel: 9 })
    .toFile(imageB);

  let clock = Date.now();
  const plugin = createThumbnail({ fetch, now: () => clock });
  plugin.load(context(root, 'live', fetch));
  const saved = plugin.preferences({
    sites: ['youtube'],
    immediate: false,
    clipboardEnabled: false,
    targets: {
      youtube: { video: 'explicit', videoId: 'video-one' },
      niconico: { video: 'live', videoId: '' }
    }
  });
  assert.strictEqual(saved.ok, true);
  assert.strictEqual(saved.settings.version, 3);
  assert.strictEqual(saved.settings.clipboardEnabled, false);

  const first = await plugin.captureReady({ file: imageA, requestId: 'share-a' });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.state, 'pending');
  assert.ok(first.jobId);
  assert.ok(first.file && first.file !== imageA && fs.existsSync(first.file));
  assert.ok(fs.existsSync(imageA), 'capture must not delete the original');

  const samePixels = await plugin.captureReady({ file: imageB, requestId: 'clipboard-a' });
  assert.deepStrictEqual(samePixels, first, 'canonical pixel hash should dedupe different PNG encodings');
  assert.strictEqual((await plugin.status()).jobs.length, 1);

  const preview = await plugin.preview({ file: imageA, site: 'youtube' });
  assert.strictEqual(preview.ok, true);
  assert.match(preview.previewDataUrl, /^data:image\/jpeg;base64,/);
  assert.ok(preview.previewDataUrl.length < 800 * 1024, 'display preview must be bounded');

  const reloaded = createThumbnail({ fetch, now: () => clock });
  reloaded.load(context(root, 'live', fetch));
  let status = await reloaded.status();
  assert.strictEqual(status.jobs.length, 1);
  assert.strictEqual(status.jobs[0].state, 'pending');
  assert.strictEqual(status.jobs[0].file, first.file);
  assert.strictEqual(calls.filter((row) => row.url.includes('/thumbnails/set')).length, 0);

  const changedTarget = reloaded.preferences({
    sites: ['youtube'],
    immediate: false,
    clipboardEnabled: false,
    targets: {
      youtube: { video: 'explicit', videoId: 'video-two' },
      niconico: { video: 'live', videoId: '' }
    }
  });
  assert.strictEqual(changedTarget.ok, true);

  const sent = await Promise.all([
    reloaded.applyFile({ jobId: first.jobId, sites: ['youtube'] }),
    reloaded.applyFile({ jobId: first.jobId, sites: ['youtube'] })
  ]);
  assert.strictEqual(sent[0].state, 'succeeded');
  assert.strictEqual(sent[1].state, 'succeeded');
  assert.strictEqual(calls.filter((row) => row.url.includes('/thumbnails/set')).length, 1);
  assert.ok(calls.some((row) => row.url.includes('videoId=video-two')), 'pending confirmation uses current saved target');
  status = await reloaded.status();
  assert.strictEqual(status.jobs[0].state, 'succeeded');
  assert.strictEqual(status.jobs[0].file, '');
  assert.strictEqual(fs.existsSync(imageA), true);
  assert.deepStrictEqual(await reloaded.applyFile({ jobId: first.jobId }), {
    ok: false,
    error: 'retry-failed-only',
    jobId: first.jobId,
    state: 'succeeded'
  });

  const immediateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-immediate-'));
  const immediate = createThumbnail({ fetch, now: () => clock });
  immediate.load(context(immediateDir, 'live', fetch));
  assert.strictEqual(immediate.preferences({
    sites: ['youtube'],
    immediate: true,
    targets: {
      youtube: { video: 'explicit', videoId: 'video-three' },
      niconico: { video: 'live', videoId: '' }
    }
  }).ok, true);
  clock += 6000;
  const accepted = await immediate.captureReady({ file: imageB, requestId: 'no-ui' });
  assert.strictEqual(accepted.ok, true);
  assert.strictEqual(accepted.state, 'pending');
  status = await waitFor(async () => {
    const current = await immediate.status();
    return current.jobs[0].state === 'succeeded' ? current : null;
  });
  assert.strictEqual(status.jobs[0].state, 'succeeded');
  assert.ok(calls.some((row) => row.url.includes('videoId=video-three')));

  const importPlugin = createThumbnail({ now: () => clock });
  importPlugin.load(context(path.join(root, 'imports-state'), 'live', fetch));
  const bytes = fs.readFileSync(imageA);
  const begin = importPlugin.importBegin({ name: '日本語 screenshot.png', bytes: bytes.length });
  assert.strictEqual(begin.ok, true);
  const encoded = bytes.toString('base64');
  const chunks = [];
  for (let offset = 0; offset < encoded.length; offset += 256 * 1024) chunks.push(encoded.slice(offset, offset + 256 * 1024));
  assert.strictEqual(importPlugin.importChunk({ importId: begin.importId, index: 1, data: chunks[0] }).error, 'chunk-order');
  chunks.forEach((data, index) => assert.strictEqual(importPlugin.importChunk({ importId: begin.importId, index, data }).ok, true));
  assert.strictEqual(importPlugin.importCommit({ importId: begin.importId }).ok, true);
  const committed = importPlugin.importCommit({ importId: begin.importId });
  assert.strictEqual(committed.error, 'import-not-found');

  const expired = importPlugin.importBegin({ name: 'expire.png', bytes: bytes.length });
  assert.strictEqual(expired.ok, true);
  clock += 5 * 60 * 1000 + 1;
  assert.strictEqual(importPlugin.importChunk({ importId: expired.importId, index: 0, data: bytes.toString('base64') }).error, 'import-not-found');

  const badSettingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-settings-corrupt-'));
  const settingsFile = path.join(badSettingsDir, 'thumbnail-settings.json');
  fs.writeFileSync(settingsFile, '{not-json', 'utf8');
  const corruptSettings = createThumbnail({ fetch, now: () => clock });
  corruptSettings.load(context(badSettingsDir, 'live', fetch));
  assert.strictEqual((await corruptSettings.status()).settingsError, 'settings-read-failed');
  assert.strictEqual(corruptSettings.preferences({ sites: ['youtube'], immediate: false }).error, 'settings-read-failed');
  assert.strictEqual(fs.readFileSync(settingsFile, 'utf8'), '{not-json');

  const badJobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-jobs-corrupt-'));
  const jobsFile = path.join(badJobsDir, 'thumbnail-jobs.json');
  fs.writeFileSync(jobsFile, '{not-json', 'utf8');
  const corruptJobs = createThumbnail({ fetch, now: () => clock });
  corruptJobs.load(context(badJobsDir, 'live', fetch));
  assert.strictEqual((await corruptJobs.status()).jobsError, 'jobs-read-failed');
  const rejected = await corruptJobs.captureReady({ file: imageA });
  assert.strictEqual(rejected.error, 'jobs-read-failed');
  assert.strictEqual(fs.readFileSync(jobsFile, 'utf8'), '{not-json');

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(immediateDir, { recursive: true, force: true });
  fs.rmSync(badSettingsDir, { recursive: true, force: true });
  fs.rmSync(badJobsDir, { recursive: true, force: true });
  console.log('[marust] thumbnail capture tests passed');
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});

