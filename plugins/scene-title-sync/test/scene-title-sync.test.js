'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const plugin = require('..');
const { authHash } = require('../lib/obs-scene-client');
const { entryFor, normalizeEntry, saveMapping, loadMapping } = require('../lib/mapping');
const { suggestTitles } = require('../lib/suggest');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-title-sync-'));
  const mapFile = path.join(dir, 'scene-titles.json');
  fs.writeFileSync(mapFile, JSON.stringify({
    '運動': { title: 'リングフィットアドベンチャー', category: 'Ring Fit Adventure' },
    '英語漬け': { title: 'Learning English', category: 'Co-working & Study' },
    'only-title': { title: '題名だけ' },
    '顔面': { category: 'Just Chatting' },
    '顔面 2': { category: 'Just Chatting' }
  }, null, 2), 'utf8');

  // mapping: category-only / title-only
  const loadedMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  const ganmen = entryFor(loadedMap, '顔面');
  assert.ok(ganmen);
  assert.strictEqual(ganmen.hasTitle, false);
  assert.strictEqual(ganmen.hasCategory, true);
  assert.strictEqual(ganmen.category, 'Just Chatting');
  assert.strictEqual(ganmen.title, '');
  const onlyTitle = entryFor(loadedMap, 'only-title');
  assert.ok(onlyTitle);
  assert.strictEqual(onlyTitle.hasTitle, true);
  assert.strictEqual(onlyTitle.hasCategory, false);

  const calls = [];
  let mode = 'live';
  let secretValue = JSON.stringify({ host: '127.0.0.1', port: 4455, password: 'x' });
  let favState = {
    ok: true,
    titles: ['月報を書く Monthly Report', 'Learning English'],
    categories: ['Just Chatting', 'Art'],
    state: {
      title: '月報を書く Monthly Report',
      category: 'Just Chatting',
      lastTitle: '月報を書く Monthly Report',
      lastCategory: 'Just Chatting'
    }
  };
  const ctx = {
    mode: () => mode,
    dataDir: dir,
    api: {
      call: async (method, params) => {
        calls.push({ method: method, params: params });
        if (method === 'favorites.get') return favState;
        return { ok: true };
      }
    },
    secrets: {
      get: async (name) => {
        assert.strictEqual(name, 'obs.websocket');
        return { ok: true, value: secretValue };
      }
    }
  };

  process.env.MARUST_SCENE_TITLES = mapFile;
  plugin.load(ctx);

  await plugin._onSceneChanged({ sceneName: '運動' });
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0], {
    method: 'hub.fanoutReserved',
    params: { title: 'リングフィットアドベンチャー', category: 'Ring Fit Adventure' }
  });
  assert.strictEqual(plugin._last().sent, true);
  assert.strictEqual(plugin._last().reason, 'sent');

  await plugin._onSceneChanged({ sceneName: '運動' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(plugin._last().reason, 'dedupe');

  plugin._resetDedupe();
  await plugin._onSceneChanged({ sceneName: '英語漬け' });
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[1].params, {
    title: 'Learning English',
    category: 'Co-working & Study'
  });

  // category-only: keep current title from favorites.get state
  plugin._resetDedupe();
  const beforeGanmen = calls.length;
  await plugin._onSceneChanged({ sceneName: '顔面' });
  assert.strictEqual(calls.length, beforeGanmen + 2); // favorites.get + fanoutReserved
  const ganmenCalls = calls.slice(beforeGanmen);
  assert.strictEqual(ganmenCalls[0].method, 'favorites.get');
  assert.strictEqual(ganmenCalls[1].method, 'hub.fanoutReserved');
  assert.deepStrictEqual(ganmenCalls[1].params, {
    title: '月報を書く Monthly Report',
    category: 'Just Chatting'
  });
  assert.strictEqual(plugin._last().reason, 'sent');

  // category-only with no hub title → send category only (fanoutReserved accepts missing title)
  plugin._resetDedupe();
  favState = { ok: true, titles: [], categories: [], state: { title: '', category: '', lastTitle: '', lastCategory: '' } };
  const beforeEmpty = calls.length;
  await plugin._onSceneChanged({ sceneName: '顔面 2' });
  const emptyFanout = calls.slice(beforeEmpty).filter((c) => c.method === 'hub.fanoutReserved').pop();
  assert.ok(emptyFanout);
  assert.deepStrictEqual(emptyFanout.params, { category: 'Just Chatting' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(emptyFanout.params, 'title'), false);

  // title-only: keep current category when available
  plugin._resetDedupe();
  favState = {
    ok: true,
    titles: [],
    categories: [],
    state: { title: '', category: 'Art', lastTitle: '', lastCategory: 'Art' }
  };
  const beforeOnly = calls.length;
  await plugin._onSceneChanged({ sceneName: 'only-title' });
  const onlyFanout = calls.slice(beforeOnly).filter((c) => c.method === 'hub.fanoutReserved').pop();
  assert.deepStrictEqual(onlyFanout.params, { title: '題名だけ', category: 'Art' });

  plugin._resetDedupe();
  mode = 'legacy';
  await plugin._onSceneChanged({ sceneName: '運動' });
  assert.strictEqual(plugin._last().reason, 'off');

  mode = 'live';
  // tick uses secrets + injectable fetch (no real OBS)
  plugin._resetDedupe();
  favState = { ok: true, titles: [], categories: [], state: {} };
  plugin._setFetch(async () => ({ ok: true, sceneName: '運動' }));
  const beforeTick = calls.length;
  await plugin._tick();
  assert.ok(calls.slice(beforeTick).some((c) => c.method === 'hub.fanoutReserved'));

  secretValue = '';
  plugin._setFetch(async () => ({ ok: true, sceneName: '運動' }));
  await plugin._tick();
  assert.strictEqual(plugin._last().reason, 'no-secret');

  // auth hash shape
  const h = authHash('pass', 'salt', 'chal');
  assert.strictEqual(typeof h, 'string');
  assert.ok(h.length > 10);

  // suggest fuzzy
  const sug = suggestTitles('learn', ['Learning English', 'リングフィット', 'Art'], 5);
  assert.ok(sug.indexOf('Learning English') !== -1);

  // saveMapping merge: category-only entry, preserve other keys, omit empty title key
  const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-title-save-'));
  const saveFile = path.join(saveDir, 'scene-titles.json');
  fs.writeFileSync(saveFile, JSON.stringify({
    keep: { title: '残す', category: 'Keep' },
    '顔面': { title: '消す題名', category: 'Old' }
  }, null, 2), 'utf8');
  process.env.MARUST_SCENE_TITLES = saveFile;
  const saved = saveMapping(saveDir, {
    '顔面': { category: 'Just Chatting' },
    'new-scene': { title: '新規' }
  }, { file: saveFile });
  assert.strictEqual(saved.ok, true);
  const after = JSON.parse(fs.readFileSync(saveFile, 'utf8'));
  assert.deepStrictEqual(after.keep, { title: '残す', category: 'Keep' });
  assert.deepStrictEqual(after['顔面'], { category: 'Just Chatting' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(after['顔面'], 'title'), false);
  assert.deepStrictEqual(after['new-scene'], { title: '新規' });

  // normalizeEntry rejects empty
  assert.strictEqual(normalizeEntry({ title: '', category: '' }), null);

  delete process.env.MARUST_SCENE_TITLES;
  plugin.destroy();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(saveDir, { recursive: true, force: true }); } catch (_) {}
  console.log('ok scene-title-sync');
}

main().catch((err) => { console.error(err); process.exit(1); });
