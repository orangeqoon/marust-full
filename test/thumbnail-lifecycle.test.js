'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { createThumbnail } = require('../plugins/thumbnail');
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-lifecycle-'));
  const file = path.join(dir, 'image.png');
  await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).png().toFile(file);
  const response = (status, data) => ({ status, text: async () => JSON.stringify(data) });
  const context = () => ({ dataDir: dir, mode: () => 'live', secrets: { get: async name => ({ ok: true, value: JSON.stringify(name === 'youtube.oauth' ? { client_id: 'fixture', client_secret: 'fixture', refresh_token: 'fixture' } : { user_session: 'fixture' }) }) } });
  let unblock; let reached;
  const entered = new Promise(resolve => { reached = resolve; });
  let nico = 0;
  const plugin = createThumbnail({ fetch: async url => {
    if (url.includes('/token')) return response(200, { access_token: 'fixture', expires_in: 3600 });
    if (url.includes('/thumbnails/set')) { reached(); await new Promise(resolve => { unblock = resolve; }); return response(200, {}); }
    nico++; return response(403, {});
  } });
  try {
    plugin.load(context()); plugin.start();
    const run = plugin.setBatch({ sites: ['youtube', 'niconico'], targets: { youtube: { video: 'explicit', videoId: 'video-good' }, niconico: { video: 'explicit', videoId: 'lv123456' } }, file });
    await entered; plugin.destroy(); unblock();
    const result = await run;
    assert.strictEqual(result.ok, false);
    assert.strictEqual(nico, 0, 'destroy must prevent the next site request');
    const ambiguous = createThumbnail({ fetch: async url => url.includes('/token') ? response(200, { access_token: 'fixture' }) : response(200, { items: [{ id: 'video-one' }, { id: 'video-two' }] }) });
    ambiguous.load(context());
    assert.strictEqual((await ambiguous.set({ site: 'youtube', video: 'live', file })).error, 'ambiguous-broadcast');
    ambiguous.destroy();
    console.log('[marust] thumbnail lifecycle passed');
  } finally { plugin.destroy(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
