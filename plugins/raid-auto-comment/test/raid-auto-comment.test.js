'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStore, formatRaidMessage } = require('../lib/store');
const { createEventSubClient } = require('../lib/eventsub');
const { fetchRaiderProfile, generateGroqShoutout } = require('../lib/ai');
const { createPlugin } = require('../index');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'raid-auto-comment-'));
}

test('formatRaidMessage replaces placeholders and enforces 200-char limit', () => {
  const msg = formatRaidMessage(
    '{name} raided my channel! Please check their channel: {url} ({viewers})',
    { name: 'Alice', login: 'alice_tv', viewers: 25 },
  );
  assert.equal(msg, 'Alice raided my channel! Please check their channel: https://www.twitch.tv/alice_tv (25)');

  const longMsg = formatRaidMessage('x'.repeat(250), { name: 'Bob', login: 'bob' });
  assert.equal(longMsg.length, 200);
  assert.ok(longMsg.endsWith('…'));
});

test('store persists and sanitizes settings', () => {
  const dir = makeTempDir();
  const store = createStore({ dataDir: dir });
  const initial = store.load();
  assert.equal(initial.enabled, true);
  assert.equal(initial.minViewers, 1);

  const saved = store.save({ enabled: false, minViewers: 5, cooldownSec: 30, template: 'Hi {name}! {url}' });
  assert.equal(saved.ok, true);
  const reloaded = store.load();
  assert.equal(reloaded.enabled, false);
  assert.equal(reloaded.minViewers, 5);
  assert.equal(reloaded.cooldownSec, 30);
  assert.equal(reloaded.template, 'Hi {name}! {url}');
});

test('EventSub client subscribes on welcome and emits on channel.raid notification', async () => {
  const fetchCalls = [];
  const raids = [];
  const offlines = [];
  let createdWs = null;

  class MockWebSocket {
    constructor(url) {
      this.url = url;
      createdWs = this;
    }
    close() {}
  }

  const client = createEventSubClient({
    WebSocket: MockWebSocket,
    fetch: async (url, init) => {
      fetchCalls.push({ url, method: init.method, body: init.body });
      return {
        ok: true,
        status: 202,
        text: async () => JSON.stringify({ data: [{ id: 'sub-1' }] }),
      };
    },
    onRaid: (raid) => raids.push(raid),
    onStreamOffline: (ev) => offlines.push(ev),
  });

  const secrets = {
    get: async () => ({
      ok: true,
      value: JSON.stringify({
        client_id: 'cid-1',
        access_token: 'tok-1',
        broadcaster_id: '999',
      }),
    }),
  };

  const res = await client.start(secrets);
  assert.equal(res.ok, true);
  assert.ok(createdWs);

  await client._handleMessage(JSON.stringify({
    metadata: { message_type: 'session_welcome' },
    payload: { session: { id: 'sess-123' } },
  }));

  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].url, 'https://api.twitch.tv/helix/eventsub/subscriptions');
  const subBody = JSON.parse(fetchCalls[0].body);
  assert.equal(subBody.type, 'channel.raid');
  assert.equal(subBody.condition.to_broadcaster_user_id, '999');
  assert.equal(subBody.transport.session_id, 'sess-123');
  const offSubBody = JSON.parse(fetchCalls[1].body);
  assert.equal(offSubBody.type, 'stream.offline');
  assert.equal(offSubBody.condition.broadcaster_user_id, '999');
  assert.equal(client.getStatus().state, 'connected');

  await client._handleMessage(JSON.stringify({
    metadata: { message_type: 'notification', subscription_type: 'stream.offline', message_id: 'off-1' },
    payload: { event: { broadcaster_user_id: '999' } },
  }));
  assert.equal(offlines.length, 1);
  assert.equal(offlines[0].messageId, 'off-1');
  assert.equal(offlines[0].broadcasterId, '999');

  await client._handleMessage(JSON.stringify({
    metadata: { message_type: 'notification', subscription_type: 'channel.raid', message_id: 'msg-1' },
    payload: {
      event: {
        from_broadcaster_user_id: '111',
        from_broadcaster_user_login: 'raider_one',
        from_broadcaster_user_name: 'RaiderOne',
        viewers: 42,
      },
    },
  }));

  assert.equal(raids.length, 1);
  assert.deepEqual(raids[0], {
    messageId: 'msg-1',
    fromId: '111',
    fromLogin: 'raider_one',
    fromName: 'RaiderOne',
    url: 'https://www.twitch.tv/raider_one',
    viewers: 42,
  });

  client.stop();
});

test('plugin sends Twitch auto-comment on raid and enforces dedupe, minViewers, and cooldown', async () => {
  const dir = makeTempDir();
  let nowMs = 100000;
  const sent = [];

  const plugin = createPlugin({
    now: () => nowMs,
    fetch: async () => { throw new Error('offline-test'); },
    eventSub: {
      start: async () => ({ ok: true }),
      stop: () => {},
      getStatus: () => ({ state: 'connected', lastError: '' }),
    },
  });

  plugin.load({
    id: 'raid-auto-comment',
    dataDir: dir,
    mode: () => 'live',
    logger: () => {},
    bus: { publish: () => {} },
    secrets: { get: async () => null },
    peers: {
      run: async (peerId, method, args) => {
        sent.push({ peerId, method, args });
        return { result: 'ok', value: { ok: true, dryRun: Boolean(args[1] && args[1].dryRun) } };
      },
    },
  });
  plugin.start();

  // First raid -> sent
  const r1 = await plugin._handleIncomingRaid({
    messageId: 'm1',
    fromLogin: 'cool_streamer',
    fromName: 'CoolStreamer',
    viewers: 15,
  });
  assert.equal(r1.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].peerId, 'sink-twitch');
  assert.equal(sent[0].method, 'sendComment');
  assert.equal(
    sent[0].args[0].text,
    'CoolStreamer raided my channel! Please check their channel: https://www.twitch.tv/cool_streamer',
  );

  // Duplicate messageId -> skipped
  const rDup = await plugin._handleIncomingRaid({
    messageId: 'm1',
    fromLogin: 'cool_streamer',
    fromName: 'CoolStreamer',
    viewers: 15,
  });
  assert.equal(rDup.skipped, 'duplicate-id');
  assert.equal(sent.length, 1);

  // Same raider within cooldown -> skipped
  nowMs += 3000;
  const rCool = await plugin._handleIncomingRaid({
    messageId: 'm2',
    fromLogin: 'cool_streamer',
    fromName: 'CoolStreamer',
    viewers: 15,
  });
  assert.equal(rCool.skipped, 'cooldown');
  assert.equal(sent.length, 1);

  // 0 viewers when minViewers=1 -> skipped
  const rMin = await plugin._handleIncomingRaid({
    messageId: 'm3',
    fromLogin: 'zero_viewer',
    fromName: 'ZeroViewer',
    viewers: 0,
  });
  assert.equal(rMin.skipped, 'min-viewers');
  assert.equal(sent.length, 1);

  // Test dry-run action
  const testRes = await plugin.actions.testRaidComment({ login: 'test_user', viewers: 7, dryRun: true });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.dryRun, true);
  assert.equal(sent.length, 2);

  plugin.destroy();
});

test('fetchRaiderProfile and generateGroqShoutout include game, bio, and channel URL', async () => {
  const fetchMock = async (url) => {
    if (url.includes('/helix/users')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ id: '222', description: 'Follow me on X @alice_tv!' }],
        }),
      };
    }
    if (url.includes('/helix/channels')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ game_name: 'Minecraft', title: 'Building a castle!' }],
        }),
      };
    }
    if (url.includes('gql.twitch.tv')) {
      return {
        ok: true,
        json: async () => ({
          data: {
            user: {
              channel: {
                socialMedias: [
                  { title: 'X', url: 'https://x.com/alice_tv' },
                ],
              },
            },
          },
        }),
      };
    }
    if (url.includes('api.groq.com')) {
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: 'Welcome Alice! Check out their Minecraft stream & X @alice_tv!',
            },
          }],
        }),
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const profile = await fetchRaiderProfile({
    fromId: '222',
    fromLogin: 'alice_tv',
    secrets: { get: async () => ({ ok: true, value: JSON.stringify({ client_id: 'cid', access_token: 'tok' }) }) },
    fetchImpl: fetchMock,
  });
  assert.equal(profile.gameName, 'Minecraft');
  assert.equal(profile.bio, 'Follow me on X @alice_tv!');
  assert.deepEqual(profile.socialLinks, [{ title: 'X', url: 'https://x.com/alice_tv' }]);

  const ai = await generateGroqShoutout({
    name: 'Alice',
    login: 'alice_tv',
    url: 'https://www.twitch.tv/alice_tv',
    viewers: 20,
    gameName: profile.gameName,
    streamTitle: profile.streamTitle,
    bio: profile.bio,
    socialLinks: profile.socialLinks,
    apiKey: 'gsk_test',
    fetchImpl: fetchMock,
  });
  assert.equal(ai.ok, true);
  assert.ok(ai.text.includes('https://www.twitch.tv/alice_tv'));
  assert.ok(ai.text.length <= 200);
});
