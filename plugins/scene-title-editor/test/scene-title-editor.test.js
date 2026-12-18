'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const plugin = require('..');
const { loadMapping, saveMapping, normalizeEntry } = require('../lib/mapping');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-title-editor-'));
  const mapFile = path.join(dir, 'scene-titles.json');
  const initial = {
    '運動': { title: 'リングフィットアドベンチャー', category: 'Ring Fit Adventure' },
    '顔面': { category: 'Just Chatting' },
    'only-title': { title: '題名だけ' }
  };
  fs.writeFileSync(mapFile, JSON.stringify(initial, null, 2) + '\n', 'utf8');
  process.env.MARUST_SCENE_TITLES = mapFile;

  const loaded = loadMapping(dir);
  assert.strictEqual(loaded.ok, true);
  assert.ok(normalizeEntry(loaded.map['顔面']).hasCategory);
  assert.ok(!normalizeEntry(loaded.map['顔面']).hasTitle);
  assert.ok(normalizeEntry(loaded.map['only-title']).hasTitle);

  const sleepTitle = "I'm only sleeping 寝る";
  const sleepCat = "I'm Only Sleeping";
  const saved = saveMapping(dir, [
    { scene: '運動', title: 'リングフィットアドベンチャー', category: 'Ring Fit Adventure' },
    { scene: '寝る', title: sleepTitle, category: sleepCat },
    { scene: '顔面', category: 'Just Chatting' }
  ], { file: mapFile });
  assert.strictEqual(saved.ok, true);
  assert.strictEqual(saved.map['only-title'], undefined);
  assert.deepStrictEqual(saved.map['顔面'], { category: 'Just Chatting' });
  assert.deepStrictEqual(saved.map['寝る'], { title: sleepTitle, category: sleepCat });

  const baks = fs.readdirSync(dir).filter((n) => n.indexOf('scene-titles.json.bak-') === 0);
  assert.ok(baks.length >= 1, 'timestamped bak');

  const dup = saveMapping(dir, [
    { scene: 'a', title: '1' },
    { scene: 'a', title: '2' }
  ], { file: mapFile });
  assert.strictEqual(dup.ok, false);
  assert.strictEqual(dup.error, 'duplicate-scene');

  const empty = saveMapping(dir, [{ scene: '', title: 'x' }], { file: mapFile });
  assert.strictEqual(empty.ok, false);
  assert.strictEqual(empty.error, 'empty-scene');
  assert.strictEqual(normalizeEntry({ title: '', category: '' }), null);

  const calls = [];
  const ctx = {
    mode: () => 'live',
    dataDir: dir,
    api: {
      call: async (method) => {
        calls.push(method);
        if (method === 'favorites.get') {
          return { ok: true, titles: ['Learning English'], categories: ['Art'] };
        }
        return { ok: true };
      }
    }
  };
  plugin.load(ctx);
  const ed = await plugin.actions.getEditor();
  assert.strictEqual(ed.ok, true);
  assert.ok(ed.map['運動']);
  assert.deepStrictEqual(ed.favorites.titles, ['Learning English']);
  assert.ok(calls.indexOf('favorites.get') !== -1);

  const saveRes = await plugin.actions.saveMapping({
    rows: [
      { scene: '英語漬け', title: 'Learning English', category: 'Co-working & Study' },
      { scene: '顔面 2', category: 'Just Chatting' }
    ],
    file: mapFile
  });
  assert.strictEqual(saveRes.ok, true);
  assert.deepStrictEqual(saveRes.map['顔面 2'], { category: 'Just Chatting' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(saveRes.map['顔面 2'], 'title'), false);

  const again = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  assert.deepStrictEqual(again, saveRes.map);

  plugin.destroy();
  delete process.env.MARUST_SCENE_TITLES;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  console.log('ok scene-title-editor');
}

main().catch((err) => { console.error(err); process.exit(1); });
