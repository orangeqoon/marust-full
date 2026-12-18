'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const { createThumbnail } = require('../plugins/thumbnail');
const { validateInput, createThumbnail: createImageThumbnail } = require('../plugins/thumbnail/lib/image');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'thumbnail', 'manifest.json'), 'utf8'));

function response(status, body) {
  return {
    status,
    async text() { return body == null ? '' : JSON.stringify(body); }
  };
}

function ctxFor(secret, mode, fetch, niconicoSession) {
  return {
    mode: () => mode || 'live',
    secrets: {
      async get(name) {
        if (name === 'youtube.oauth') return { ok: true, value: JSON.stringify(secret) };
        if (name === 'cookies.niconico-main' && niconicoSession) return { ok: true, value: JSON.stringify({ user_session: niconicoSession }) };
        return { ok: false };
      },
      async set() { return { ok: true }; }
    },
    logger() {},
    fetch
  };
}

async function main() {
  assert.strictEqual(manifest.id, 'thumbnail');
  assert.deepStrictEqual(manifest.for, ['youtube', 'niconico', 'fc2', 'twitcasting', 'vk']);
  assert.deepStrictEqual(manifest.ui, {});
  assert.strictEqual(manifest.panels[0].menu.in, 'tools');
  assert.strictEqual(manifest.panels[0].menu.key, 'thumbnail');
  assert.strictEqual(manifest.manifestVersion, 2);
  assert.strictEqual(manifest.kind, 'ui');
  assert.strictEqual(manifest.coreApi, 2);
  assert.deepStrictEqual(manifest.secrets, ['youtube.oauth', 'cookies.niconico-main', 'cookies.fc2-main', 'fc2.config', 'capture.fc2-main.page', 'capture.fc2-main.fc2-http', 'cookies.twitcasting-main', 'twitcasting.config', 'capture.twitcasting-main.page', 'cookies.vk-main', 'vk.config']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-'));
  const image = path.join(dir, 'thumb.png');
  await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 120, g: 80, b: 40 } } }).png().toFile(image);
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/token')) return response(200, { access_token: 'access-1', expires_in: 3600 });
    if (url.includes('/liveBroadcasts')) return response(200, { items: [{ id: 'video-1', snippet: { title: '配信' } }] });
    if (url.includes('/thumbnails/set')) return response(200, { kind: 'youtube#thumbnailSetResponse' });
    return response(404, {});
  };
  const plugin = createThumbnail({ fetch });
  plugin.load(ctxFor({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }, 'live', fetch));
  const registered = [];
  plugin.registerApi({ register(name) { registered.push(name); } });
  assert.deepStrictEqual(registered, ['thumbnail.set', 'thumbnail.setBatch', 'thumbnail.applyFile', 'thumbnail.check', 'thumbnail.preview', 'thumbnail.status', 'thumbnail.contextMenuStatus', 'thumbnail.contextMenuSetEnabled', 'thumbnail.contextMenuRepair', 'thumbnail.preferences', 'thumbnail.importImage', 'thumbnail.importBegin', 'thumbnail.importChunk', 'thumbnail.importCommit', 'thumbnail.captureReady', 'thumbnail.clearPending']);

  const ok = await plugin.set({ site: 'youtube', video: 'live', file: image });
  assert.deepStrictEqual(ok, { ok: true, site: 'youtube', videoId: 'video-1' });
  assert.strictEqual(calls.filter((x) => x.url.includes('/thumbnails/set')).length, 1);
  const upload = calls.find((x) => x.url.includes('/thumbnails/set'));
  const broadcastCall = calls.find((x) => x.url.includes('/liveBroadcasts'));
  assert.match(broadcastCall.url, /broadcastStatus=active/);
  assert.doesNotMatch(broadcastCall.url, /mine=true/);
  assert.strictEqual(upload.init.method, 'POST');
  assert.ok(upload.init.body, 'multipart body is required');
  const uploadedMedia = upload.init.body.get('media');
  assert.strictEqual(uploadedMedia.type, 'image/jpeg');

  const dry = createThumbnail({ fetch });
  dry.load(ctxFor({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }, 'shadow', fetch));
  const dryOne = await dry.set({ site: 'youtube', video: 'live', file: image });
  assert.strictEqual(dryOne.ok, true);
  assert.strictEqual(dryOne.dryRun, true);
  assert.strictEqual(dryOne.results[0].site, 'youtube');
  const dryBatch = await dry.setBatch({ sites: ['youtube', 'niconico'], video: 'live', file: image });
  assert.strictEqual(dryBatch.ok, true);
  assert.strictEqual(dryBatch.dryRun, true);
  assert.deepStrictEqual(dryBatch.results.map((row) => row.site), ['youtube', 'niconico']);

  const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-settings-'));
  const settingsPlugin = createThumbnail({ fetch });
  const settingsCtx = ctxFor({}, 'shadow', fetch);
  settingsCtx.dataDir = settingsDir;
  settingsPlugin.load(settingsCtx);
  const saved = settingsPlugin.preferences({ sites: ['youtube', 'niconico'], immediate: true, video: 'explicit', videoId: 'lv123456' });
  assert.deepStrictEqual(saved.settings, {
    version: 3,
    sites: ['youtube', 'niconico'],
    immediate: true,
    clipboardEnabled: false,
    contextMenuEnabled: false,
    targets: {
      youtube: { video: 'live', videoId: '' },
      niconico: { video: 'explicit', videoId: 'lv123456' },
      fc2: { video: 'live', videoId: '' },
      twitcasting: { video: 'live', videoId: '' },
      vk: { video: 'live', videoId: '' }
    }
  });
  settingsPlugin.destroy();
  const reloaded = createThumbnail({ fetch });
  reloaded.load(settingsCtx);
  assert.deepStrictEqual((await reloaded.status()).settings, saved.settings);
  assert.deepStrictEqual(await reloaded.preferences({ sites: saved.settings.sites, immediate: false, targets: saved.settings.targets }), { ok: true, settings: Object.assign({}, saved.settings, { immediate: false }) });
  const captured = await reloaded.captureReady({ file: image, requestId: 'settings-fixture' });
  assert.strictEqual(captured.ok, true);
  assert.ok(captured.jobId);
  assert.strictEqual(captured.state, 'pending');
  assert.ok(captured.file && captured.file !== image && fs.existsSync(captured.file));
  assert.strictEqual((await reloaded.status()).jobs[0].state, 'pending');
  assert.deepStrictEqual(reloaded.clearPending({ file: captured.file }), { ok: true });
  reloaded.destroy();
  fs.rmSync(settingsDir, { recursive: true, force: true });

  const bad = await plugin.set({ site: 'twitch', video: 'live', file: image });
  assert.deepStrictEqual(bad, { ok: false, error: 'unsupported-site', results: [] });
  const missing = await plugin.set({ site: 'youtube', video: 'live', file: path.join(dir, 'missing.png') });
  assert.deepStrictEqual(missing, { ok: false, site: 'youtube', error: 'file-not-found' });

  const noLive = createThumbnail({ fetch: async (url) => {
    if (url.includes('/token')) return response(200, { access_token: 'access-2', expires_in: 3600 });
    if (url.includes('/liveBroadcasts')) return response(200, { items: [] });
    return response(404, {});
  } });
  noLive.load(ctxFor({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }, 'live'));
  assert.deepStrictEqual(await noLive.set({ site: 'youtube', video: 'live', file: image }), { ok: false, site: 'youtube', error: 'no-live-broadcast' });

  const nicoCalls = [];
  const nicoFetch = async (url, init) => {
    nicoCalls.push({ url, init });
    if (url.endsWith('/programs/latest')) return response(200, { data: { id: 'lv123456' } });
    if (url.endsWith('/programs/thumbnails')) return response(200, { data: { '640x360': 'https://nicovideo.cdn.nimg.jp/thumb.jpg' } });
    if (url.endsWith('/programs/lv123456')) return response(200, { data: {} });
    return response(404, {});
  };
  const nico = createThumbnail({ fetch: nicoFetch });
  nico.load(ctxFor({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }, 'live', nicoFetch, 'session-fixture'));
  assert.deepStrictEqual(await nico.set({ site: 'niconico', video: 'live', file: image }), { ok: true, site: 'niconico', videoId: 'lv123456' });
  const nicoUpload = nicoCalls.find((x) => x.url.endsWith('/programs/thumbnails'));
  assert.strictEqual(nicoUpload.init.method, 'POST');
  assert.strictEqual(nicoUpload.init.headers['X-niconico-session'], 'session-fixture');
  assert.strictEqual(nicoUpload.init.headers.Cookie, 'user_session=session-fixture');
  assert.ok(JSON.parse(nicoUpload.init.body).data.length > 100, 'base64 image is required');
  const nicoPatch = nicoCalls.find((x) => x.url.endsWith('/programs/lv123456'));
  assert.strictEqual(nicoPatch.init.method, 'PATCH');
  assert.strictEqual(JSON.parse(nicoPatch.init.body).useHugeThumbnail, true);

  const nicoBadId = createThumbnail({ fetch: nicoFetch });
  nicoBadId.load(ctxFor({}, 'live', nicoFetch, 'session-fixture'));
  assert.deepStrictEqual(await nicoBadId.set({ site: 'niconico', video: 'bad-id', file: image }), { ok: false, site: 'niconico', error: 'invalid-target' });

  const fc2Calls = [];
  const fc2Fetch = async (url, init) => {
    fc2Calls.push({ url, init });
    if (url === 'https://live.fc2.com/12345678/') {
      return { status: 200, async text() { return "<script>var opts = { loginToken: 'abcdef0123456789abcdef0123456789' };</script>"; } };
    }
    if (url === 'https://live.fc2.com/thumbuploader.php') {
      return response(200, { status: 1 });
    }
    return response(404, {});
  };
  const fc2Ctx = {
    mode: () => 'live',
    dataDir: dir,
    secrets: {
      async get(name) {
        if (name === 'cookies.fc2-main') return { ok: true, value: JSON.stringify({ cookies: { PHPSESSID: 'sess-fc2' } }) };
        if (name === 'fc2.config') return { ok: true, value: JSON.stringify({ channel_id: '12345678' }) };
        return { ok: false };
      },
      async set() { return { ok: true }; }
    },
    logger() {},
    fetch: fc2Fetch
  };
  const fc2Plugin = createThumbnail({ fetch: fc2Fetch });
  fc2Plugin.load(fc2Ctx);
  const fc2Status = await fc2Plugin.status();
  assert.strictEqual(fc2Status.configured, true);
  assert.strictEqual(fc2Status.credentials.fc2, true);
  assert.deepStrictEqual(await fc2Plugin.set({ site: 'fc2', file: image }), { ok: true, site: 'fc2', videoId: '12345678' });
  assert.strictEqual(fc2Calls.length, 2);
  assert.strictEqual(fc2Calls[0].url, 'https://live.fc2.com/12345678/');
  assert.strictEqual(fc2Calls[0].init.headers.Cookie, 'PHPSESSID=sess-fc2');
  assert.strictEqual(fc2Calls[1].url, 'https://live.fc2.com/thumbuploader.php');
  assert.strictEqual(fc2Calls[1].init.headers['X-Requested-With'], 'XMLHttpRequest');
  assert.strictEqual(fc2Calls[1].init.body instanceof FormData, true);
  assert.strictEqual(fc2Calls[1].init.body.get('streamid'), '12345678');
  assert.strictEqual(fc2Calls[1].init.body.get('token'), 'abcdef0123456789abcdef0123456789');
  assert.strictEqual(fc2Calls[1].init.body.get('image').type, 'image/png');
  assert.deepStrictEqual(await fc2Plugin.set({ site: 'fc2', video: 'not-numeric', file: image }), { ok: false, site: 'fc2', error: 'invalid-target' });

  const fc2UnauthPlugin = createThumbnail({
    fetch: async (url) => {
      if (url === 'https://live.fc2.com/12345678/') {
        return { status: 200, async text() { return "<script>loginToken: 'abcdef0123456789abcdef0123456789'</script>"; } };
      }
      return response(200, { status: 0, msg: ['ログインしてください'] });
    }
  });
  fc2UnauthPlugin.load(fc2Ctx);
  assert.deepStrictEqual(await fc2UnauthPlugin.set({ site: 'fc2', file: image }), { ok: false, site: 'fc2', error: 'unauthorized' });

  const tcCalls = [];
  const tcFetch = async (url, init) => {
    tcCalls.push({ url, init });
    if (url === 'https://apiv2.twitcasting.tv/verify_credentials') {
      return response(200, { user: { id: 'u1', is_live: true, last_movie_id: '987654321' } });
    }
    if (url === 'https://frontendapi.twitcasting.tv/movies/987654321/thumbnail') {
      return response(200, { small_thumbnail: 'https://twitcasting.tv/thumb.jpg' });
    }
    return response(404, {});
  };
  const tcCtx = {
    mode: () => 'live',
    dataDir: dir,
    secrets: {
      async get(name) {
        if (name === 'cookies.twitcasting-main') return { ok: true, value: JSON.stringify({ cookies: { tc_id: 'u1' } }) };
        if (name === 'twitcasting.config') return { ok: true, value: JSON.stringify({ access_token: 'tc-oauth-1' }) };
        if (name === 'capture.twitcasting-main.page') return { ok: true, value: JSON.stringify({ csrf_token: 'tc-csrf-1' }) };
        return { ok: false };
      },
      async set() { return { ok: true }; }
    },
    logger() {},
    fetch: tcFetch
  };
  const tcPlugin = createThumbnail({ fetch: tcFetch });
  tcPlugin.load(tcCtx);
  const tcStatus = await tcPlugin.status();
  assert.strictEqual(tcStatus.credentials.twitcasting, true);
  assert.deepStrictEqual(await tcPlugin.set({ site: 'twitcasting', file: image }), { ok: true, site: 'twitcasting', videoId: '987654321' });
  assert.strictEqual(tcCalls.length, 2);
  assert.strictEqual(tcCalls[0].url, 'https://apiv2.twitcasting.tv/verify_credentials');
  assert.strictEqual(tcCalls[0].init.headers.Authorization, 'Bearer tc-oauth-1');
  assert.strictEqual(tcCalls[1].url, 'https://frontendapi.twitcasting.tv/movies/987654321/thumbnail');
  assert.strictEqual(tcCalls[1].init.headers['X-CSRF-TOKEN'], 'tc-csrf-1');
  assert.strictEqual(tcCalls[1].init.headers.Cookie, 'tc_id=u1');
  assert.strictEqual(tcCalls[1].init.body instanceof FormData, true);
  assert.strictEqual(tcCalls[1].init.body.get('cs_session_id'), 'tc-csrf-1');
  assert.strictEqual(tcCalls[1].init.body.get('file').type, 'image/jpeg');
  assert.deepStrictEqual(await tcPlugin.set({ site: 'twitcasting', video: 'bad-id', file: image }), { ok: false, site: 'twitcasting', error: 'invalid-target' });

  const tcOfflinePlugin = createThumbnail({
    fetch: async (url) => url.includes('verify_credentials')
      ? response(200, { user: { id: 'u1', is_live: false, last_movie_id: '987654321' } })
      : response(401, {})
  });
  tcOfflinePlugin.load(tcCtx);
  assert.deepStrictEqual(await tcOfflinePlugin.set({ site: 'twitcasting', file: image }), { ok: false, site: 'twitcasting', error: 'no-live-program' });
  assert.deepStrictEqual(await tcOfflinePlugin.set({ site: 'twitcasting', video: '11223344', file: image }), { ok: false, site: 'twitcasting', error: 'unauthorized' });

  const vkCalls = [];
  const vkFetch = async (url, init) => {
    vkCalls.push({ url, init });
    if (url === 'https://api.live.vkvideo.ru/v1/user/current') {
      return response(200, { data: { blogUrl: 'channel39916189' } });
    }
    if (url === 'https://api.live.vkvideo.ru/v8/channel/channel39916189/streams') {
      return response(200, { data: { streams: [{ slotId: 0 }] } });
    }
    if (url === 'https://api.live.vkvideo.ru/v1/media_data/image/?container_type=channel_stream_slot_cover_image') {
      return response(200, { data: { id: 'img-vk-1' } });
    }
    if (url === 'https://api.live.vkvideo.ru/v1/channel/channel39916189/manage/stream') {
      return response(200, { data: { stream: { title_data: '{"blocks":[]}', category: { id: 10 }, subscription_level_id: 0 } } });
    }
    if (url === 'https://api.live.vkvideo.ru/v8/channel/channel39916189/manage/stream/slot/0') {
      return response(200, { data: { id: 0 } });
    }
    return response(404, {});
  };
  const vkCtx = {
    mode: () => 'live',
    dataDir: dir,
    secrets: {
      async get(name) {
        if (name === 'cookies.vk-main') {
          return { ok: true, value: JSON.stringify({ cookies: { auth: encodeURIComponent(JSON.stringify({ accessToken: 'vk-tok-1' })) } }) };
        }
        return { ok: false };
      },
      async set() { return { ok: true }; }
    },
    logger() {},
    fetch: vkFetch
  };
  const vkPlugin = createThumbnail({ fetch: vkFetch });
  vkPlugin.load(vkCtx);
  const vkStatus = await vkPlugin.status();
  assert.strictEqual(vkStatus.credentials.vk, true);
  assert.deepStrictEqual(await vkPlugin.set({ site: 'vk', file: image }), { ok: true, site: 'vk', videoId: '0' });
  assert.strictEqual(vkCalls[2].url, 'https://api.live.vkvideo.ru/v1/media_data/image/?container_type=channel_stream_slot_cover_image');
  assert.strictEqual(vkCalls[2].init.headers['Content-Type'], 'image/jpeg');
  assert.strictEqual(Buffer.isBuffer(vkCalls[2].init.body), true);
  assert.strictEqual(vkCalls[4].url, 'https://api.live.vkvideo.ru/v8/channel/channel39916189/manage/stream/slot/0');
  assert.strictEqual(vkCalls[4].init.method, 'PUT');
  const vkBody = JSON.parse(vkCalls[4].init.body);
  assert.strictEqual(vkBody.slot.coverImageId, 'img-vk-1');
  assert.strictEqual(vkBody.slot.useStreamPreviewMode, false);
  assert.strictEqual(vkBody.stream.categoryId, '10');
  assert.deepStrictEqual(await vkPlugin.set({ site: 'vk', video: 'bad-slot', file: image }), { ok: false, site: 'vk', error: 'invalid-target' });

  const timeoutPlugin = createThumbnail({ timeoutMs: 10, fetch: (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }) });
  timeoutPlugin.load(ctxFor({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' }, 'live'));
  assert.deepStrictEqual(await timeoutPlugin.set({ site: 'youtube', video: 'video-timeout', file: image }), { ok: false, site: 'youtube', error: 'timeout' });

  assert.strictEqual(typeof validateInput, 'function');
  assert.strictEqual(typeof createImageThumbnail, 'function');

  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marust-thumbnail-image-'));
  const source = path.join(imageDir, 'source.png');
  const output = path.join(imageDir, 'output.jpg');
  await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 12, g: 34, b: 56 } } }).png().toFile(source);
  const checked = await validateInput(source);
  assert.strictEqual(checked.ok, true);
  const converted = await createImageThumbnail(source, output);
  assert.strictEqual(converted.ok, true);
  assert.strictEqual(converted.width, 1280);
  assert.strictEqual(converted.height, 720);
  const metadata = await sharp(output).metadata();
  assert.strictEqual(metadata.format, 'jpeg');
  assert.strictEqual(metadata.width, 1280);
  assert.strictEqual(metadata.height, 720);
  assert.strictEqual(fs.statSync(source).size > 0, true);
  const pluginCheck = await plugin.check({ file: source });
  assert.strictEqual(pluginCheck.ok, true);
  assert.strictEqual(pluginCheck.width, 1920);
  const pluginPreview = await plugin.preview({ file: source });
  assert.strictEqual(pluginPreview.ok, true);
  assert.strictEqual(pluginPreview.width, 1280);
  assert.strictEqual(pluginPreview.height, 720);
  const portrait = path.join(imageDir, 'portrait.png');
  const portraitOutput = path.join(imageDir, 'portrait-output.jpg');
  await sharp({ create: { width: 720, height: 1280, channels: 3, background: { r: 90, g: 110, b: 140 } } }).png().toFile(portrait);
  const portraitResult = await createImageThumbnail(portrait, portraitOutput, { width: 1280, height: 720, fit: 'cover', position: 'centre' });
  assert.deepStrictEqual({ width: portraitResult.width, height: portraitResult.height, fit: portraitResult.fit, position: portraitResult.position }, { width: 1280, height: 720, fit: 'cover', position: 'centre' });
  const portraitMetadata = await sharp(portraitOutput).metadata();
  assert.deepStrictEqual({ width: portraitMetadata.width, height: portraitMetadata.height }, { width: 1280, height: 720 });
  fs.rmSync(imageDir, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('[marust] thumbnail tests passed');
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
