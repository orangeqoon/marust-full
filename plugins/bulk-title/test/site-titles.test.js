'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const plugin = require('..');
const { createFanout } = require('../lib/fanout');
const { createTitleTranslator } = require('../lib/title-translator');
const {
  KNOWN_SITES,
  createSiteRulesStore,
  parseSourceTitle,
  neededLanguagesFor,
  resolveTitlesForSites
} = require('../lib/site-titles');

test('parseSourceTitle: 日英タイトル・日本語のみ・英語のみ・時刻入りを正しく判別する', () => {
  assert.deepStrictEqual(
    parseSourceTitle('まったり落書き : Relaxed Doodling'),
    { raw: 'まったり落書き : Relaxed Doodling', ja: 'まったり落書き', en: 'Relaxed Doodling', source: 'まったり落書き' }
  );
  assert.deepStrictEqual(
    parseSourceTitle('1000万画のストーリーボードを作る : Creating a 10-Million-Frame Storyboard'),
    {
      raw: '1000万画のストーリーボードを作る : Creating a 10-Million-Frame Storyboard',
      ja: '1000万画のストーリーボードを作る',
      en: 'Creating a 10-Million-Frame Storyboard',
      source: '1000万画のストーリーボードを作る'
    }
  );
  assert.deepStrictEqual(
    parseSourceTitle('まったり落書き'),
    { raw: 'まったり落書き', ja: 'まったり落書き', en: '', source: 'まったり落書き' }
  );
  assert.deepStrictEqual(
    parseSourceTitle('Live Coding'),
    { raw: 'Live Coding', ja: '', en: 'Live Coding', source: 'Live Coding' }
  );
  assert.deepStrictEqual(
    parseSourceTitle('12:30 お昼雑談'),
    { raw: '12:30 お昼雑談', ja: '12:30 お昼雑談', en: '', source: '12:30 お昼雑談' }
  );
});

test('createSiteRulesStore: 既定値(SOOP=ja-ko, VK=ja-ru)の保存・読込・サニタイズ・初期化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-rules-'));
  try {
    const store = createSiteRulesStore({ dir });
    const initial = store.get();
    assert.strictEqual(initial.ok, true);
    assert.strictEqual(initial.sites.soop.langMode, 'ja-ko');
    assert.strictEqual(initial.sites.vk.langMode, 'ja-ru');
    assert.strictEqual(initial.sites.youtube.langMode, 'inherit');

    const saved = store.save({
      soop: { langMode: 'ja-en-ko', template: '[KR] {title}\u0007' },
      vk: { langMode: 'bad-mode', template: '{ja} | {ru}' },
      youtube: { langMode: 'ja-en', template: '' }
    });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.sites.soop.langMode, 'ja-en-ko');
    assert.strictEqual(saved.sites.soop.template, '[KR] {title}');
    assert.strictEqual(saved.sites.vk.langMode, 'inherit');
    assert.strictEqual(saved.sites.vk.template, '{ja} | {ru}');
    assert.strictEqual(saved.sites.youtube.langMode, 'ja-en');

    const reloaded = createSiteRulesStore({ dir }).get();
    assert.deepStrictEqual(reloaded.sites, saved.sites);

    const reset = store.reset();
    assert.strictEqual(reset.ok, true);
    assert.strictEqual(reset.sites.soop.langMode, 'ja-ko');
    assert.strictEqual(reset.sites.soop.template, '');
    assert.strictEqual(reset.sites.vk.langMode, 'ja-ru');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveTitlesForSites: 1回の翻訳でSOOP=日:韓・VK=日:露・他サイト=日:英を組み立てる', async () => {
  const translatorCalls = [];
  const mockTranslator = {
    translateTitle: async (source, langs) => {
      translatorCalls.push({ source, langs });
      return {
        ok: true,
        translations: {
          en: 'Work Stream',
          ko: '느긋한 낙서',
          ru: 'Спокойные наброски'
        }
      };
    }
  };

  const rules = createSiteRulesStore({}).get().sites;
  const parsed = parseSourceTitle('まったり落書き : Relaxed Doodling');
  assert.deepStrictEqual(neededLanguagesFor(rules, ['youtube', 'soop', 'vk'], parsed), ['ko', 'ru']);

  const res = await resolveTitlesForSites('まったり落書き : Relaxed Doodling', KNOWN_SITES, {
    rules,
    translator: mockTranslator
  });

  assert.strictEqual(translatorCalls.length, 1);
  assert.deepStrictEqual(translatorCalls[0], { source: 'まったり落書き', langs: ['ko', 'ru'] });
  assert.strictEqual(res.titles.youtube, 'まったり落書き : Relaxed Doodling');
  assert.strictEqual(res.titles.twitch, 'まったり落書き : Relaxed Doodling');
  assert.strictEqual(res.titles.soop, 'まったり落書き : 느긋한 낙서');
  assert.strictEqual(res.titles.vk, 'まったり落書き : Спокойные наброски');

  // 英語なしの手動入力 + ja-en / ja-en-ko / テンプレートの検証
  const customRules = Object.assign({}, rules, {
    twitch: { langMode: 'ja-en', template: '' },
    soop: { langMode: 'ja-en-ko', template: '[LIVE] {title}' },
    vk: { langMode: 'ru', template: '{ja} // {ru}' }
  });
  const manualRes = await resolveTitlesForSites('作業配信', ['youtube', 'twitch', 'soop', 'vk'], {
    rules: customRules,
    translator: mockTranslator
  });
  assert.strictEqual(manualRes.titles.youtube, '作業配信');
  assert.strictEqual(manualRes.titles.twitch, '作業配信 : Work Stream');
  assert.strictEqual(manualRes.titles.soop, '[LIVE] 作業配信 : Work Stream : 느긋한 낙서');
  assert.strictEqual(manualRes.titles.vk, '作業配信 // Спокойные наброски');
});

test('resolveTitlesForSites: 翻訳失敗時も例外を投げず元タイトルへ安全フォールバックする', async () => {
  const brokenTranslator = {
    translateTitle: async () => ({ ok: false, translations: {}, error: 'timeout' })
  };
  const rules = createSiteRulesStore({}).get().sites;
  const res = await resolveTitlesForSites('まったり落書き : Relaxed Doodling', ['youtube', 'soop', 'vk'], {
    rules,
    translator: brokenTranslator
  });
  assert.strictEqual(res.translateError, 'timeout');
  assert.strictEqual(res.titles.youtube, 'まったり落書き : Relaxed Doodling');
  assert.strictEqual(res.titles.soop, 'まったり落書き : Relaxed Doodling');
  assert.strictEqual(res.titles.vk, 'まったり落書き : Relaxed Doodling');
});

test('createTitleTranslator: モックHTTPSでキャッシュと429モデル自動切替が動作する', async () => {
  const calledModels = [];
  let nowMs = 10000;
  const mockReq = (opts, cb) => {
    const emitter = new EventEmitter();
    let reqBody = '';
    emitter.write = (c) => { reqBody += c; };
    emitter.setTimeout = () => {};
    emitter.destroy = () => {};
    emitter.end = () => {
      const body = JSON.parse(reqBody);
      calledModels.push(body.model);
      const res = new EventEmitter();
      res.setEncoding = () => {};
      if (body.model === 'qwen/qwen3.8-27b') {
        res.statusCode = 429;
        res.headers = { 'retry-after': '5m' };
        cb(res);
        res.emit('end');
        return;
      }
      res.statusCode = 200;
      res.headers = {};
      cb(res);
      res.emit('data', JSON.stringify({
        choices: [{
          message: {
            content: '<think>reasoning</think>\n```json\n{"ko":"테스트 방송","ru":"Тестовый стрим"}\n```'
          }
        }]
      }));
      res.emit('end');
    };
    return emitter;
  };

  const translator = createTitleTranslator({
    apiKey: 'dummy-key',
    httpsRequest: mockReq,
    now: () => nowMs
  });

  const first = await translator.translateTitle('テスト配信', ['ko', 'ru']);
  assert.strictEqual(first.ok, true);
  assert.deepStrictEqual(first.translations, { ko: '테스트 방송', ru: 'Тестовый стрим' });
  assert.deepStrictEqual(calledModels, ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b']);

  // キャッシュヒットで再通信しない
  const second = await translator.translateTitle('テスト配信', ['ru', 'ko']);
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.cached, true);
  assert.strictEqual(calledModels.length, 2);
});

test('bulk-title プラグイン統合: fanout でサイト別タイトルを送信し title-state と actions が連動する', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-plugin-'));
  const sentToSites = {};
  const published = [];
  const registered = {};

  try {
    const ctx = {
      dataDir: dir,
      logger: () => {},
      audit: null,
      bus: {
        publish: (name, payload) => {
          published.push({ name, payload });
          return published.length;
        }
      },
      api: {
        register: (name, handler) => {
          registered[name] = handler;
        }
      },
      peers: {
        list: () => [
          { id: 'site-youtube', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'] },
          { id: 'site-soop', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'] },
          { id: 'site-vk', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'] },
          { id: 'site-kick', mode: 'legacy', manifestVersion: 2, provides: ['stream.site@1'] }
        ],
        run: async (id, method, args) => {
          if (method === 'isConfigured') return { result: 'ok', value: true, elapsedMs: 1 };
          if (method === 'updateMetadata') {
            sentToSites[id] = args[0];
            return { result: 'ok', value: { ok: true, verified: true }, elapsedMs: 5 };
          }
          return { result: 'error', message: 'unknown', elapsedMs: 0 };
        }
      }
    };

    const mockTranslator = {
      isAvailable: () => true,
      translateTitle: async (source, langs) => {
        assert.strictEqual(source, '落書き配信');
        assert.deepStrictEqual(langs, ['ko', 'ru']);
        return {
          ok: true,
          translations: { ko: '낙서 방송', ru: 'Стрим с набросками' }
        };
      }
    };

    plugin.load(ctx, { translator: mockTranslator });

    const rules0 = plugin.actions.getSiteRules();
    assert.strictEqual(rules0.ok, true);
    assert.strictEqual(rules0.sites.soop.langMode, 'ja-ko');
    assert.strictEqual(rules0.sites.vk.langMode, 'ja-ru');

    const rows = await plugin.fanout({
      title: '落書き配信 : Doodling Stream',
      category: 'Art',
      source: 'hub-ui'
    });

    assert.strictEqual(rows.length, 4);
    assert.strictEqual(sentToSites['site-youtube'].title, '落書き配信 : Doodling Stream');
    assert.strictEqual(sentToSites['site-soop'].title, '落書き配信 : 낙서 방송');
    assert.strictEqual(sentToSites['site-vk'].title, '落書き配信 : Стрим с набросками');
    assert.strictEqual(sentToSites['site-kick'], undefined);

    // stream.metadata.changed は基準タイトルを保つ
    const metaEv = published.find((e) => e.name === 'stream.metadata.changed');
    assert.ok(metaEv);
    assert.strictEqual(metaEv.payload.title, '落書き配信 : Doodling Stream');

    // favorites.get().state.siteTitles にサイト別送信題名が記録される
    const favState = registered['favorites.get']({}).state;
    assert.strictEqual(favState.lastTitle, '落書き配信 : Doodling Stream');
    assert.strictEqual(favState.siteTitles.soop, '落書き配信 : 낙서 방송');
    assert.strictEqual(favState.siteTitles.vk, '落書き配信 : Стрим с набросками');

    // actions.previewSiteTitles と saveSiteRules の動作確認
    const saved = plugin.actions.saveSiteRules({
      sites: Object.assign({}, rules0.sites, {
        soop: { langMode: 'ja-en-ko', template: '[SOOP] {title}' }
      })
    });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.sites.soop.langMode, 'ja-en-ko');

    const preview = await plugin.actions.previewSiteTitles({
      title: '落書き配信 : Doodling Stream',
      translate: true
    });
    assert.strictEqual(preview.ok, true);
    assert.strictEqual(preview.titles.soop, '[SOOP] 落書き配信 : Doodling Stream : 낙서 방송');
    assert.strictEqual(preview.titles.vk, '落書き配信 : Стрим с набросками');
  } finally {
    plugin.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createFanout: translator 無指定の既存呼び出し互換を維持する', async () => {
  const sent = [];
  const peers = {
    list: () => [{ id: 'site-soop', mode: 'live', manifestVersion: 2, provides: ['stream.site@1'] }],
    run: async (id, method, args) => {
      if (method === 'isConfigured') return { result: 'ok', value: true, elapsedMs: 0 };
      sent.push(args[0].title);
      return { result: 'ok', value: { ok: true }, elapsedMs: 0 };
    }
  };
  const fan = createFanout({ peers });
  const rows = await fan.fanout({ title: 'テスト', category: '' });
  assert.strictEqual(rows[0].result, 'ok');
  assert.deepStrictEqual(sent, ['テスト']);
});
