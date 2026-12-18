'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPlugin } = require('..');
const { formatHostMessage, MAX_COMMENT_LENGTH } = require('../lib/store');
const { extractHostEvent } = require('../lib/realtime');
const { extractSocialLinksFromUser, fetchKickRaiderProfile, generateHostShoutout } = require('../lib/ai');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kick-raid-test-'));
}

test('formatHostMessage substitutes placeholders and caps at 200 chars', () => {
  const shortMsg = formatHostMessage('{name}さん({viewers}人) {url}', {
    fromLogin: 'pedroide',
    fromName: 'pedroide',
    viewers: 25,
  });
  assert.equal(shortMsg, 'pedroideさん(25人) https://kick.com/pedroide');

  const longTpl = 'A'.repeat(250) + ' {url}';
  const capped = formatHostMessage(longTpl, { fromLogin: 'pedroide', fromName: 'pedroide', viewers: 5 });
  assert.equal(capped.length, MAX_COMMENT_LENGTH);
  assert.ok(capped.endsWith('…'));
});

test('extractHostEvent parses StreamHostEvent and ignores ChatMessageEvent', () => {
  const chat = extractHostEvent({
    event: 'App\\Events\\ChatMessageEvent',
    data: JSON.stringify({ content: 'hello' }),
  });
  assert.equal(chat, null);

  const host = extractHostEvent({
    event: 'App\\Events\\StreamHostEvent',
    data: JSON.stringify({
      chatroom_id: 3569292,
      number_viewers: 42,
      host_vanity_url: 'Pedroide',
      optional_message: 'Merry Christmas!',
    }),
  });
  assert.equal(host.fromLogin, 'pedroide');
  assert.equal(host.viewers, 42);
  assert.equal(host.optionalMessage, 'Merry Christmas!');
});

test('extractSocialLinksFromUser collects user socials and bio URLs', () => {
  const links = extractSocialLinksFromUser(
    { twitter: '@alice', youtube: 'alicech' },
    'Check out https://alice.example.com/art for more!'
  );
  assert.deepEqual(links, [
    'https://x.com/alice',
    'https://youtube.com/alicech',
    'https://alice.example.com/art',
  ]);
});

test('handleIncomingHost posts to sink-kick, dedupes, and respects minViewers & cooldown', async () => {
  const dir = makeTempDir();
  const sent = [];
  const ctx = {
    dataDir: dir,
    secrets: { get: async () => ({ ok: false }) },
    peers: {
      run: async (peer, method, args) => {
        sent.push({ peer, method, args });
        return { result: 'ok', value: { ok: true } };
      },
    },
    events: { emit: () => {} },
    logger: { info: () => {}, warn: () => {} },
  };

  const plugin = createPlugin({ autoConnect: false });
  plugin.load(ctx);
  plugin.start();
  await plugin.actions.saveSettings({ useAi: false, minViewers: 5, cooldownSec: 60 });

  const tooSmall = await plugin.handleIncomingHost({ id: 'h1', fromLogin: 'small', fromName: 'small', viewers: 2 });
  assert.equal(tooSmall.skipped, 'min-viewers');
  assert.equal(sent.length, 0);

  const okRes = await plugin.handleIncomingHost({ id: 'h2', fromLogin: 'big', fromName: 'BigStreamer', viewers: 15 });
  assert.equal(okRes.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].peer, 'sink-kick');
  assert.equal(sent[0].method, 'sendComment');
  assert.equal(sent[0].args[0].site, 'kick');
  assert.ok(sent[0].args[0].text.includes('https://kick.com/big'));
  assert.equal(sent[0].args[1].dryRun, false);

  const dup = await plugin.handleIncomingHost({ id: 'h2', fromLogin: 'big', fromName: 'BigStreamer', viewers: 15 });
  assert.equal(dup.skipped, 'duplicate');

  const cool = await plugin.handleIncomingHost({ id: 'h3', fromLogin: 'other', fromName: 'Other', viewers: 20 });
  assert.equal(cool.skipped, 'cooldown');

  plugin.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fetchKickRaiderProfile and generateHostShoutout produce <= 200 char shoutout with URL', async () => {
  const profile = await fetchKickRaiderProfile({
    fromLogin: 'orangeqoon',
    fetchChannelV2: async () => ({
      livestream: { session_title: 'Drawing manga', categories: [{ name: 'Art' }] },
      user: { bio: 'I make manga. https://www.orangeqoon.com/', twitter: 'orangeqoon' },
    }),
  });
  assert.equal(profile.gameName, 'Art');
  assert.equal(profile.streamTitle, 'Drawing manga');
  assert.ok(profile.socialLinks.includes('https://x.com/orangeqoon'));
  assert.ok(profile.socialLinks.includes('https://www.orangeqoon.com/'));

  const text = await generateHostShoutout({
    host: { fromLogin: 'orangeqoon', fromName: 'orangeqoon', viewers: 12 },
    profile,
    apiKey: 'fake-key',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '<think>ok</think>orangeqoonさん12人ホストありがとう！Art配信も素敵です！ https://kick.com/orangeqoon' } }],
      }),
    }),
  });
  assert.ok(text.includes('https://kick.com/orangeqoon'));
  assert.ok(!text.includes('<think>'));
  assert.ok(text.length <= 200);
});
