'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStreamKeyVault } = require('../host/layer1/stream-key-vault');
const engineNs = require('../host/layer1/api/ns/engine');
const destNs = require('../host/layer1/api/ns/destination');
const obsNs = require('../host/layer1/api/ns/obs');

function makeSecrets() {
  const map = new Map();
  return {
    set: (k, v) => { map.set(k, v); return { ok: true }; },
    coreReader: () => ({
      get: (k) => (map.has(k) ? { ok: true, value: map.get(k) } : { ok: false, error: 'not-found' })
    })
  };
}

test('stream-key-vault saves, masks tail, links, and restores keys without exposing plaintext', async (t) => {
  const secrets = makeSecrets(t);
  const kv = createStreamKeyVault(secrets);

  const saved = kv.save({ targetId: '2977938964', server: 'rtmp://a.rtmp.youtube.com/live2', key: 'abcd-1234-wxyz' });
  assert.equal(saved.ok, true);
  assert.equal(saved.keyTail, 'wxyz');

  const metaBefore = kv.getMeta({ targetId: '2977938964' });
  assert.deepEqual(metaBefore, { inVault: true, keyTail: 'wxyz' });
  assert.equal(JSON.stringify(metaBefore).includes('abcd-1234'), false);

  const linked = kv.linkTargetToDestination({ destinationId: 'youtube-main', targetId: '2977938964' });
  assert.equal(linked.ok, true);
  assert.deepEqual(kv.getMeta({ destinationId: 'youtube-main' }), { inVault: true, keyTail: 'wxyz' });

  let applied = null;
  const restored = kv.restoreToEngine({
    destinationId: 'youtube-main',
    targetId: '2977938964',
    engineImpl: {
      setKey: (id, settings) => { applied = { id, settings }; return { ok: true }; }
    }
  });
  assert.equal(restored.ok, true);
  assert.deepEqual(applied, {
    id: '2977938964',
    settings: { key: 'abcd-1234-wxyz', server: 'rtmp://a.rtmp.youtube.com/live2' }
  });
});

test('engine & destination namespaces persist keys in vault and sync enabled on link', async (t) => {
  const secrets = makeSecrets(t);
  const destinations = [
    { id: 'obs-main', site: 'twitch', enabled: true, engine: { id: 'obs-local', targetId: 'main' } },
    { id: 'youtube-main', site: 'youtube', enabled: false, engine: null, actual: {} }
  ];
  const targets = [
    { id: 'main', main: true, site: 'twitch', state: 'stopped', enabled: true },
    { id: '2977938964', name: 'YouTube', site: 'youtube', state: 'stopped', enabled: true, keyTail: null }
  ];
  const store = {
    snapshot: () => ({ destinations }),
    putDestination: (patch) => {
      const row = destinations.find((d) => d.id === patch.id);
      if (row) Object.assign(row, patch);
      return { ok: true, destination: row };
    }
  };
  const engImpl = {
    listTargets: () => targets,
    create: async (p) => ({ ok: true, id: '999888', name: p.name }),
    setKey: async () => ({ ok: true }),
    setEnabled: async (id, flag) => {
      const found = targets.find((x) => x.id === id);
      if (found) found.enabled = flag;
      return { ok: true };
    },
    linkDestination: (p) => {
      const row = destinations.find((d) => d.id === p.destinationId);
      if (row) row.engine = { id: 'obs-local', targetId: p.targetId };
      return { ok: true, destination: row };
    }
  };
  const registry = { get: (id) => (id === 'obs-local' ? engImpl : null) };
  const S = {
    engine: () => engImpl,
    registry,
    src: { secrets, store },
    destinationRows: () => destinations,
    publicDestination: (d) => d
  };

  const engApi = engineNs.runs(S);
  const destApi = destNs.runs(S);

  const created = await engApi['engine.create']({ protocol: 'RTMP', name: 'Kick', server: 'rtmps://kick.example/app', key: 'live_secret_9876' });
  assert.equal(created.ok, true);

  const listedBefore = engApi['engine.listTargets']();
  assert.equal(listedBefore.find((x) => x.id === '2977938964').keyTail, null);

  await engApi['engine.setKey']({ id: '2977938964', server: 'rtmp://a.rtmp.youtube.com/live2', key: 'yt-stream-4321' });
  engApi['engine.link']({ destinationId: 'youtube-main', targetId: '2977938964', site: 'youtube', accountId: 'main' });

  // enabled が OBS ターゲットと同期されること
  assert.equal(destinations.find((d) => d.id === 'youtube-main').enabled, true);

  // listTargets で末尾 4 文字と keyInVault が補完されること
  const ytTarget = engApi['engine.listTargets']().find((x) => x.id === '2977938964');
  assert.equal(ytTarget.keyTail, '4321');
  assert.equal(ytTarget.keyInVault, true);

  // destination.restoreKey で金庫から書き戻せること
  const restored = await destApi['destination.restoreKey']({ id: 'youtube-main' });
  assert.equal(restored.ok, true);
});

test('obs.diagnose detects duplicate-main-site and multitrack-conflict and obs.repair fixes them when offline', async () => {
  const targets = [
    { id: 'main', main: true, site: 'twitch', state: 'stopped', enabled: true },
    { id: '2268470169', name: 'Twitch', site: 'twitch', state: 'stopped', enabled: true }
  ];
  const rows = [
    { id: 'obs-main', site: 'twitch', enabled: true },
    { id: 'twitch-main', site: 'twitch', enabled: true }
  ];
  let multitrack = 'true';
  const eng = {
    listTargets: () => targets,
    setEnabled: async (id, flag) => {
      const f = targets.find((t) => t.id === id);
      if (f) f.enabled = flag;
      return { ok: true };
    }
  };
  const obsConnection = {
    call: async (method, args) => {
      if (method === 'GetProfileParameter') return { parameterValue: multitrack };
      if (method === 'SetProfileParameter' && args.parameterName === 'EnableMultitrackVideo') {
        multitrack = args.parameterValue;
        return {};
      }
      return {};
    }
  };
  const api = obsNs.runs({
    obsControlOn: () => true,
    setObsControl: () => ({ ok: true }),
    src: { obsConnection },
    engine: () => eng,
    destinationRows: () => rows
  });

  const diag1 = await api['obs.diagnose']();
  assert.equal(diag1.ok, true);
  assert.deepEqual(diag1.issues.map((x) => x.id).sort(), ['duplicate-main-site', 'multitrack-conflict']);

  const rep1 = await api['obs.repair']({ issue: 'duplicate-main-site' });
  assert.equal(rep1.ok, true);
  assert.equal(targets[1].enabled, false);

  const rep2 = await api['obs.repair']({ issue: 'multitrack-conflict' });
  assert.equal(rep2.ok, true);
  assert.equal(multitrack, 'false');

  const diag2 = await api['obs.diagnose']();
  assert.deepEqual(diag2.issues, []);
});
