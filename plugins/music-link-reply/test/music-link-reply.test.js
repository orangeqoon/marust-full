'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPlugin } = require('../index');
const { matchCommand, formatReplyMessage, TEXT_MAX } = require('../lib/matcher');
const { createMusicResolver } = require('../lib/nowplaying');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mlr-test-'));
}

function createHarness({ mode = 'live', sinkModes = { twitch: 'live', youtube: 'live' }, nowStart = 1700000000000 } = {}) {
  const dir = makeTempDir();
  const npDir = path.join(dir, 'nowplaying');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(npDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  let nowMs = nowStart;
  let currentMode = mode;
  const peerCalls = [];
  const published = [];

  const links = {
    version: 1,
    generatedAt: '2026-11-29T18:00:00+09:00',
    stats: { total_mp3: 2, status_resolved: 2 },
    byFileName: {
      'Intoku - Kioto.mp3': {
        source: 'soundcloud',
        status: 'resolved',
        url: 'https://soundcloud.com/intoku/kioto',
        title: 'Kioto',
        artist: 'Intoku',
        album: 'Favorite tracks',
      },
      '01 Javorova.mp3': {
        source: 'khinsider',
        status: 'resolved',
        url: 'https://downloads.khinsider.com/game-soundtracks/album/botanicula-ost/01%20Javorova.mp3',
        title: 'Javorova',
        artist: 'DVA',
        album: 'Botanicula Soundtrack',
      },
    },
    byArtistTitle: {
      'intoku||kioto': ['Intoku - Kioto.mp3'],
      'dva||javorova': ['01 Javorova.mp3'],
    },
  };
  fs.writeFileSync(path.join(npDir, 'music_links.json'), JSON.stringify(links), 'utf8');

  function writeMb(payload) {
    fs.writeFileSync(path.join(npDir, 'mb_nowplaying.js'), `window.__MB_NOW_PLAYING__ = ${JSON.stringify(payload)};`, 'utf8');
  }
  function writeMm5(payload) {
    fs.writeFileSync(path.join(npDir, 'mm5_nowplaying.js'), `window.__MM5_NOW_PLAYING__ = ${JSON.stringify(payload)};`, 'utf8');
  }

  const resolver = createMusicResolver({ nowplayingDir: npDir, now: () => nowMs });
  const plugin = createPlugin({ resolver, now: () => nowMs });

  const ctx = {
    id: 'music-link-reply',
    dataDir,
    mode: () => currentMode,
    logger: () => {},
    bus: {
      publish(topic, payload) {
        published.push({ topic, payload });
      },
    },
    peers: {
      list() {
        return Object.entries(sinkModes).map(([site, m]) => ({
          id: `sink-${site}`,
          mode: m,
          provides: ['chat.sink@1'],
        }));
      },
      async run(id, method, args) {
        peerCalls.push({ id, method, args });
        const dryRun = Boolean(args && args[1] && args[1].dryRun);
        return { id, result: 'ok', value: { ok: true, dryRun } };
      },
    },
  };

  plugin.load(ctx);
  plugin.start();

  return {
    plugin,
    ctx,
    peerCalls,
    published,
    writeMb,
    writeMm5,
    setNow(v) { nowMs = v; },
    advance(ms) { nowMs += ms; },
    setMode(m) { currentMode = m; },
    cleanup() {
      plugin.stop();
      plugin.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('music-link-reply matcher', () => {
  it('matches commands case-insensitively including fullwidth !', () => {
    assert.deepEqual(matchCommand('!bgm', ['!bgm', '!曲']), { matched: true, command: '!bgm' });
    assert.deepEqual(matchCommand('！ＢＧＭ please', ['!bgm']), { matched: true, command: '!bgm' });
    assert.deepEqual(matchCommand('!曲', ['!bgm', '!曲']), { matched: true, command: '!曲' });
    assert.deepEqual(matchCommand('今のbgmは何ですか', ['!bgm']), { matched: false, command: '' });
  });

  it('truncates/falls back cleanly within 200 chars', () => {
    const longTitle = 'A'.repeat(180);
    const url = 'https://soundcloud.com/artist/track';
    const res = formatReplyMessage({ template: '♪ {title} - {artist} {url}', title: longTitle, artist: 'Art', url });
    assert.equal(res.ok, true);
    assert.ok(res.text.length <= TEXT_MAX);
    assert.equal(res.text, url);
  });
});

describe('music-link-reply plugin', () => {
  it('broadcasts to all active non-legacy sites by default with title, artist, url and command hint', async () => {
    const h = createHarness({ sinkModes: { twitch: 'live', youtube: 'live', fc2: 'legacy' } });
    try {
      h.writeMb({
        state: 'playing',
        title: 'Kioto',
        artist: 'Intoku',
        album: 'Favorite tracks',
        fileName: 'Intoku - Kioto.mp3',
        updatedAt: 1700000000000,
      });

      const res = await h.plugin.onEvent('chat.message', {
        id: 'm1',
        site: 'twitch',
        name: 'viewer1',
        text: '!bgm',
      });
      assert.equal(res.ok, true);
      assert.equal(res.outcome, 'sent');
      assert.equal(h.peerCalls.length, 2);
      assert.deepEqual(h.peerCalls.map((c) => c.id).sort(), ['sink-twitch', 'sink-youtube']);
      assert.match(h.peerCalls[0].args[0].text, /Kioto/);
      assert.match(h.peerCalls[0].args[0].text, /Intoku/);
      assert.match(h.peerCalls[0].args[0].text, /https:\/\/soundcloud\.com\/intoku\/kioto/);
      assert.match(h.peerCalls[0].args[0].text, /!bgm/);

      // Global cooldown blocks another site within 15s when replyScope === 'all'
      h.advance(5000);
      const r2 = await h.plugin.onEvent('chat.message', { id: 'm2', site: 'youtube', name: 'u2', text: '!曲' });
      assert.equal(r2.skipped, 'cooldown');
    } finally {
      h.cleanup();
    }
  });

  it('supports origin-only mode with per-site cooldown and artist+title fallback', async () => {
    const h = createHarness();
    try {
      h.plugin.actions.saveSettings({ replyScope: 'origin' });
      h.writeMm5({
        state: 'playing',
        title: 'Javorova',
        artist: 'DVA',
        album: 'Botanicula Soundtrack',
        updatedAt: 1700000000000,
      });

      const r1 = await h.plugin.onEvent('chat.message', { id: 'm1', site: 'youtube', name: 'u1', text: '!曲' });
      assert.equal(r1.ok, true);
      assert.equal(h.peerCalls.length, 1);
      assert.equal(h.peerCalls[0].id, 'sink-youtube');
      assert.match(h.peerCalls[0].args[0].text, /botanicula-ost\/01%20Javorova\.mp3/);

      // Within 15s cooldown on youtube -> skipped
      h.advance(5000);
      const r2 = await h.plugin.onEvent('chat.message', { id: 'm2', site: 'youtube', name: 'u2', text: '!bgm' });
      assert.equal(r2.skipped, 'cooldown');

      // Different site (twitch) is NOT blocked by youtube's cooldown in origin mode
      const r3 = await h.plugin.onEvent('chat.message', { id: 'm3', site: 'twitch', name: 'u3', text: '!bgm' });
      assert.equal(r3.ok, true);
      assert.equal(h.peerCalls.length, 2);
      assert.equal(h.peerCalls[1].id, 'sink-twitch');
    } finally {
      h.cleanup();
    }
  });

  it('respects shadow mode with dryRun=true and ignores legacy mode', async () => {
    const h = createHarness({ mode: 'shadow' });
    try {
      h.writeMb({ state: 'playing', title: 'Kioto', artist: 'Intoku', fileName: 'Intoku - Kioto.mp3', updatedAt: 1700000000000 });
      const r1 = await h.plugin.onEvent('chat.message', { id: 'm1', site: 'twitch', name: 'u1', text: '!song' });
      assert.equal(r1.outcome, 'dry-run');
      assert.equal(h.peerCalls[0].args[1].dryRun, true);

      h.setMode('legacy');
      h.advance(20000);
      const r2 = await h.plugin.onEvent('chat.message', { id: 'm2', site: 'twitch', name: 'u2', text: '!song' });
      assert.equal(r2.skipped, 'mode-legacy');
    } finally {
      h.cleanup();
    }
  });
});
