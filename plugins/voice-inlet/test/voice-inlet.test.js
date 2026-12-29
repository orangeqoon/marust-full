'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');

const manifestPath = path.join(__dirname, '..', 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const plugin = require('..');
const { createVoiceServer } = require('../lib/server');
const { createGroqClient } = require('../lib/groq-client');
const { createIntentRouter, matchRegex, parseKanjiOrDigits, extractTitle } = require('../lib/intent-router');
const { setSourceVisibilityAllScenes } = require('../lib/obs-source-client');

const TEST_PORT = 18797;

function postJson(port, pathStr, payload) {
  return new Promise((resolve, reject) => {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathStr,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ statusCode: res.statusCode, body, json });
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('manifest.json: 正当なメタデータ定義 (v1.2.0)', () => {
  assert.strictEqual(manifest.manifestVersion, 2);
  assert.strictEqual(manifest.id, 'voice-inlet');
  assert.strictEqual(manifest.name, '音声認識の受け口');
  assert.strictEqual(manifest.version, '1.2.0');
  assert.strictEqual(manifest.category, 'connect');
  assert.strictEqual(manifest.tier, 'standard');
  assert.strictEqual(manifest.runtime, 'inproc');
  assert.strictEqual(manifest.coreApi, 2);
  assert.strictEqual(manifest.kind, 'integration');
  assert.strictEqual(manifest.defaultMode, 'live');
  assert.strictEqual(manifest.audience, 'public');
  assert.strictEqual(manifest.stability, 'stable');
  assert.deepStrictEqual(manifest.provides, []);
  assert.deepStrictEqual(manifest.api, {
    namespaces: ['voice'],
    calls: ['hub.fanoutReserved']
  });
  assert.deepStrictEqual(manifest.actions, {
    getStatus: 'read',
    getRecent: 'read',
    parse: 'read',
    submit: 'write'
  });
  assert.ok(manifest.needs.includes('events.emit'));
  assert.ok(manifest.needs.includes('api.register'));
  assert.ok(manifest.needs.includes('logger'));
  assert.ok(manifest.api.calls.includes('hub.fanoutReserved'));
});

test('manifest.actions と plugin.actions が一致する', () => {
  const instance = plugin.createVoiceInlet();
  assert.deepStrictEqual(
    Object.keys(manifest.actions).sort(),
    Object.keys(instance.actions).sort()
  );
});

test('intent-router: 漢数字・全角数字のパース', () => {
  assert.strictEqual(parseKanjiOrDigits('15'), 15);
  assert.strictEqual(parseKanjiOrDigits('３０'), 30);
  assert.strictEqual(parseKanjiOrDigits('一'), 1);
  assert.strictEqual(parseKanjiOrDigits('五'), 5);
  assert.strictEqual(parseKanjiOrDigits('十'), 10);
  assert.strictEqual(parseKanjiOrDigits('十五'), 15);
  assert.strictEqual(parseKanjiOrDigits('二十'), 20);
  assert.strictEqual(parseKanjiOrDigits('二十五'), 25);
  assert.strictEqual(parseKanjiOrDigits('三十'), 30);
  assert.strictEqual(parseKanjiOrDigits('百'), 100);
  assert.strictEqual(parseKanjiOrDigits('百五'), 105);
  assert.strictEqual(parseKanjiOrDigits('百二十'), 120);
  assert.ok(Number.isNaN(parseKanjiOrDigits('無効')));
});

test('intent-router: 正規表現による即時意図解釈 (0ms)', () => {
  // 1. タイマーセット（分指定・時間指定・順不同）
  const t1 = matchRegex('タイマー15分セットして');
  assert.ok(t1);
  assert.strictEqual(t1.intent, 'set_timer');
  assert.strictEqual(t1.params.minutes, 15);
  assert.strictEqual(t1.matchedBy, 'regex');

  const t2 = matchRegex('時計を三十分にして');
  assert.ok(t2);
  assert.strictEqual(t2.intent, 'set_timer');
  assert.strictEqual(t2.params.minutes, 30);

  const t3 = matchRegex('時間二十五分');
  assert.ok(t3);
  assert.strictEqual(t3.intent, 'set_timer');
  assert.strictEqual(t3.params.minutes, 25);

  const t4 = matchRegex('10分タイマー');
  assert.ok(t4);
  assert.strictEqual(t4.intent, 'set_timer');
  assert.strictEqual(t4.params.minutes, 10);

  const t5 = matchRegex('10分タイマーお願い');
  assert.ok(t5);
  assert.strictEqual(t5.intent, 'set_timer');
  assert.strictEqual(t5.params.minutes, 10);

  const t6 = matchRegex('5分測って');
  assert.ok(t6);
  assert.strictEqual(t6.intent, 'set_timer');
  assert.strictEqual(t6.params.minutes, 5);

  const t7 = matchRegex('タイマー1時間');
  assert.ok(t7);
  assert.strictEqual(t7.intent, 'set_timer');
  assert.strictEqual(t7.params.minutes, 60);

  const t8 = matchRegex('1時間タイマー');
  assert.ok(t8);
  assert.strictEqual(t8.intent, 'set_timer');
  assert.strictEqual(t8.params.minutes, 60);

  const t9 = matchRegex('タイマー2時間');
  assert.ok(t9);
  assert.strictEqual(t9.intent, 'set_timer');
  assert.strictEqual(t9.params.minutes, 120);

  const t10 = matchRegex('タイマー一時間');
  assert.ok(t10);
  assert.strictEqual(t10.intent, 'set_timer');
  assert.strictEqual(t10.params.minutes, 60);

  // 2. タイマー停止（「タイマー停止」「タイマーストップ」のみ）
  const s1 = matchRegex('タイマー停止');
  assert.ok(s1);
  assert.strictEqual(s1.intent, 'stop_timer');

  const s2 = matchRegex('タイマーストップ');
  assert.ok(s2);
  assert.strictEqual(s2.intent, 'stop_timer');

  // 雑談の「時間ストップ」「タイマーが止まっちゃう」には反応しない
  assert.strictEqual(matchRegex('時間ストップ'), null);
  assert.strictEqual(matchRegex('タイマーが勝手に止まっちゃう'), null);

  // 3. タイマー再開（「タイマー再開」のみ -> resume_timer）
  const rs1 = matchRegex('タイマー再開');
  assert.ok(rs1);
  assert.strictEqual(rs1.intent, 'resume_timer');

  // 4. タイマースタート（「タイマースタート」「タイマー開始」のみ）
  const st1 = matchRegex('タイマースタート');
  assert.ok(st1);
  assert.strictEqual(st1.intent, 'start_timer');

  // 5. タイマーリセット（「タイマーリセット」のみ）
  const r1 = matchRegex('タイマーリセット');
  assert.ok(r1);
  assert.strictEqual(r1.intent, 'reset_timer');

  // 5. 合言葉「タイトル変えて」（0ms 正規表現）
  const tit1 = matchRegex('タイトル変えて 作業配信');
  assert.ok(tit1);
  assert.strictEqual(tit1.intent, 'set_title');
  assert.strictEqual(tit1.params.title, '作業配信');
  assert.strictEqual(tit1.matchedBy, 'regex');

  const tit2 = matchRegex('配信タイトル変えて「深夜の雑談枠」');
  assert.ok(tit2);
  assert.strictEqual(tit2.intent, 'set_title');
  assert.strictEqual(tit2.params.title, '深夜の雑談枠');

  const tit3 = matchRegex('じゃあ、タイトル変えて、まったり落書き配信');
  assert.ok(tit3);
  assert.strictEqual(tit3.intent, 'set_title');
  assert.strictEqual(tit3.params.title, 'まったり落書き配信');

  // 6. 合言葉なしの雑談・従来文言ではタイトル変更しない（誤爆防止）
  assert.strictEqual(matchRegex('こんにちは世界'), null);
  assert.strictEqual(matchRegex('今日のゲーム配信'), null);
  assert.strictEqual(matchRegex('このタイトルのアニメ面白いよね'), null);
  assert.strictEqual(matchRegex('今日の配信タイトル決まってない'), null);
  assert.strictEqual(matchRegex('タイトルのフォント変えたい'), null);
  assert.strictEqual(matchRegex('前の配信タイトル何だっけ'), null);
  assert.strictEqual(matchRegex('タイトル画面に戻る'), null);
  assert.strictEqual(matchRegex('タイトルを雑談枠にして'), null);
});

test('intent-router: 合言葉「タイトル変えて」「タイマー設定」の1発話・2発話・雑談遮断', async () => {
  let fakeNow = 1000;
  const mockGroq = {
    isAvailable: () => true,
    extractIntent: async () => ({ intent: 'set_title', params: { title: '誤爆タイトル' } })
  };
  const router = createIntentRouter({
    groqClient: mockGroq,
    now: () => fakeNow,
    awaitingTitleTtlMs: 15000
  });

  // 合言葉なしの雑談は Groq が set_title を返しても遮断
  const casual = await router.route('今日はまったり落書き配信にするか');
  assert.strictEqual(casual.intent, 'none');

  // 1発話で「タイトル変えて 〇〇」
  const oneShotTitle = await router.route('タイトル変えて まったり落書き配信');
  assert.strictEqual(oneShotTitle.intent, 'set_title');
  assert.strictEqual(oneShotTitle.params.title, 'まったり落書き配信');

  // 2発話で「タイトル変えて」→「深夜のお絵描き枠」
  const waitTitle = await router.route('じゃあ、タイトル変えて。');
  assert.strictEqual(waitTitle.intent, 'awaiting_title');
  fakeNow += 2000;
  const followTitle = await router.route('深夜のお絵描き枠');
  assert.strictEqual(followTitle.intent, 'set_title');
  assert.strictEqual(followTitle.params.title, '深夜のお絵描き枠');

  // 1発話で「タイマー、3時間」 / 「タイマー設定 3時間で開始」
  const oneShotTimer = await router.route('タイマー、3時間');
  assert.strictEqual(oneShotTimer.intent, 'set_timer');
  assert.strictEqual(oneShotTimer.params.minutes, 180);
  assert.strictEqual(oneShotTimer.params.autoStart, true);

  // Groq による日英混在タイトル正規化（「落書きドゥードゥリング」→「落書き Doodling」）
  const normRouter = createIntentRouter({
    groqClient: {
      isAvailable: () => true,
      normalizeTitle: async (raw) => ({ ok: true, title: raw.replace('ドゥードゥリング', ' Doodling') })
    }
  });
  const normTitle = await normRouter.route('タイトル変更 落書きドゥードゥリング');
  assert.strictEqual(normTitle.intent, 'set_title');
  assert.strictEqual(normTitle.params.title, '落書き Doodling');
  assert.strictEqual(normTitle.matchedBy, 'wake_word+groq');

  // 1発話で「カテゴリー変更、アート」
  const oneShotCat = await router.route('カテゴリー変更、アート');
  assert.strictEqual(oneShotCat.intent, 'set_category');
  assert.strictEqual(oneShotCat.params.rawCategory, 'アート');

  // 2発話で「カテゴリー変更」→「雑談」
  const waitCat = await router.route('カテゴリー変更');
  assert.strictEqual(waitCat.intent, 'awaiting_category');
  fakeNow += 2000;
  const followCat = await router.route('雑談');
  assert.strictEqual(followCat.intent, 'set_category');
  assert.strictEqual(followCat.params.rawCategory, '雑談');

  // 2発話で「タイマー」→「15分」
  const waitTimer = await router.route('タイマー');
  assert.strictEqual(waitTimer.intent, 'awaiting_timer');
  fakeNow += 2000;
  const followTimer = await router.route('15分');
  assert.strictEqual(followTimer.intent, 'set_timer');
  assert.strictEqual(followTimer.params.minutes, 15);
  assert.strictEqual(followTimer.params.autoStart, true);

  // 雑談「タイマーが変わらなかった」では待機状態にならない
  const casualTimer = await router.route('タイマーが変わらなかった');
  assert.notStrictEqual(casualTimer.intent, 'awaiting_timer');
});

test('groq-client: モックによる意図抽出・エラー耐性', async () => {
  // 正常応答モック
  const mockSuccessRequest = (options, cb) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.setEncoding = () => {};
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      setImmediate(() => {
        cb(res);
        const reply = {
          choices: [{
            message: {
              content: JSON.stringify({
                intent: 'set_title',
                params: { title: '深夜の雑談枠' }
              })
            }
          }]
        };
        res.emit('data', Buffer.from(JSON.stringify(reply)));
        res.emit('end');
      });
    };
    req.setTimeout = () => {};
    req.destroy = () => {};
    return req;
  };

  const client = createGroqClient({
    apiKey: 'test-mock-key',
    httpsRequest: mockSuccessRequest
  });

  assert.strictEqual(client.isAvailable(), true);
  const resSuccess = await client.extractIntent('配信タイトルを深夜の雑談枠にして');
  assert.strictEqual(resSuccess.intent, 'set_title');
  assert.strictEqual(resSuccess.params.title, '深夜の雑談枠');

  // タイムアウトモック
  const mockTimeoutRequest = (options, cb) => {
    const req = new EventEmitter();
    let timeoutHandler = null;
    req.write = () => {};
    req.end = () => {
      if (timeoutHandler) setImmediate(timeoutHandler);
    };
    req.setTimeout = (ms, fn) => { timeoutHandler = fn; };
    req.destroy = () => { req.emit('error', new Error('timeout')); };
    return req;
  };

  const timeoutClient = createGroqClient({
    apiKey: 'test-mock-key',
    httpsRequest: mockTimeoutRequest
  });

  const resTimeout = await timeoutClient.extractIntent('何か言ってみた');
  assert.strictEqual(resTimeout.intent, 'none');
  assert.ok(resTimeout.error);

  // 500 エラーモック
  const mock500Request = (options, cb) => {
    const res = new EventEmitter();
    res.statusCode = 500;
    res.setEncoding = () => {};
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      setImmediate(() => {
        cb(res);
        res.emit('data', Buffer.from('internal server error'));
        res.emit('end');
      });
    };
    req.setTimeout = () => {};
    req.destroy = () => {};
    return req;
  };

  const client500 = createGroqClient({
    apiKey: 'test-mock-key',
    httpsRequest: mock500Request
  });
  const res500 = await client500.extractIntent('テスト');
  assert.strictEqual(res500.intent, 'none');
  assert.strictEqual(res500.error, 'http-500');
});

test('intent-router: 正規表現と Groq のハイブリッド判定', async () => {
  let groqCalled = false;
  const mockGroq = {
    isAvailable: () => true,
    extractIntent: async (text) => {
      groqCalled = true;
      if (text.includes('タイマー')) {
        return { intent: 'set_timer', params: { minutes: 20 } };
      }
      return {
        intent: 'set_title',
        params: { title: '作業配信' }
      };
    }
  };

  const router = createIntentRouter({ groqClient: mockGroq });

  // 1. 正規表現・合言葉でマッチする場合は Groq を呼ばない (タイマー、タイトル即時)
  const r1 = await router.route('タイマー10分');
  assert.strictEqual(r1.intent, 'set_timer');
  assert.strictEqual(r1.matchedBy, 'regex');
  assert.strictEqual(groqCalled, false);

  const rTitle = await router.route('タイトル変えて 作業配信');
  assert.strictEqual(rTitle.intent, 'set_title');
  assert.strictEqual(rTitle.matchedBy, 'wake_word');
  assert.strictEqual(rTitle.params.title, '作業配信');
  assert.strictEqual(groqCalled, false);

  // 2. 合言葉なしの雑談は Groq を呼ばず誤爆防止で遮断（タイトル・タイマー共通）
  const r2 = await router.route('今夜はまったり作業枠でいこうと思う');
  assert.strictEqual(groqCalled, false);
  assert.strictEqual(r2.intent, 'none');

  const r3 = await router.route('あとでタイマーお願い');
  assert.strictEqual(groqCalled, false);
  assert.strictEqual(r3.intent, 'none');
});

test('server: 正常 POST /voice とバリデーション・ポート解放耐性', async () => {
  const received = [];
  const server = createVoiceServer({
    port: TEST_PORT,
    onUtterance: (d) => received.push(d)
  });

  await server.start();
  assert.strictEqual(server.isListening(), true);

  try {
    const res1 = await postJson(TEST_PORT, '/voice', {
      text: 'こんにちは世界',
      source: 'neo',
      utteranceId: 'u-123',
      receivedAt: '2026-11-15T12:00:00Z'
    });
    assert.strictEqual(res1.statusCode, 200);
    assert.deepStrictEqual(res1.json, { ok: true });
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].text, 'こんにちは世界');
    assert.strictEqual(received[0].source, 'neo');
    assert.strictEqual(received[0].utteranceId, 'u-123');

    const res2 = await postJson(TEST_PORT, '/voice', { text: '   ' });
    assert.strictEqual(res2.statusCode, 400);

    const res3 = await postJson(TEST_PORT, '/voice', { text: 'a'.repeat(501) });
    assert.strictEqual(res3.statusCode, 400);

    const res4 = await postJson(TEST_PORT, '/voice', '{invalid json');
    assert.strictEqual(res4.statusCode, 400);

    const res5 = await postJson(TEST_PORT, '/other', { text: 'test' });
    assert.strictEqual(res5.statusCode, 404);
  } finally {
    await server.stop();
    assert.strictEqual(server.isListening(), false);
  }

  const server2 = createVoiceServer({ port: TEST_PORT });
  await server2.start();
  assert.strictEqual(server2.isListening(), true);
  await server2.stop();
  assert.strictEqual(server2.isListening(), false);
});

test('plugin: ライフサイクル、API 登録、voice.command 発行、voice.parse', async () => {
  const publishedEvents = [];
  const registeredApis = {};

  const mockCtx = {
    logger: () => {},
    events: {
      NAMES: {
        PLUGIN_DATA_CHANGED: 'plugin.dataChanged'
      }
    },
    bus: {
      publish: (name, payload) => {
        publishedEvents.push({ name, payload });
        return 1;
      }
    },
    api: {
      register: (name, handler, meta) => {
        registeredApis[name] = { handler, meta };
      }
    }
  };

  const mockGroq = {
    isAvailable: () => true,
    getModel: () => 'qwen/qwen3.8-27b',
    extractIntent: async (text) => {
      if (text.includes('テスト')) {
        return { intent: 'set_title', params: { title: 'テストタイトル' } };
      }
      return { intent: 'none', params: {} };
    }
  };

  const instance = plugin.createVoiceInlet();
  instance.load(mockCtx, { port: TEST_PORT, groqClient: mockGroq });

  assert.ok(registeredApis['voice.recent']);
  assert.ok(registeredApis['voice.status']);
  assert.ok(registeredApis['voice.submit']);
  assert.ok(registeredApis['voice.parse']);

  await instance.start();
  assert.strictEqual(instance.health().running, true);

  try {
    // 1. voice.status 確認
    const status0 = registeredApis['voice.status'].handler();
    assert.strictEqual(status0.ok, true);
    assert.strictEqual(status0.count, 0);
    assert.strictEqual(status0.groqAvailable, true);
    assert.strictEqual(status0.groqModel, 'qwen/qwen3.8-27b');
    assert.strictEqual(status0.recentCommandsCount, 0);

    // 2. voice.parse API 確認（正規表現タイトル・タイマー、Groqフォールバック）
    const parseRes1 = await registeredApis['voice.parse'].handler({ text: 'タイマー15分セット' });
    assert.strictEqual(parseRes1.ok, true);
    assert.strictEqual(parseRes1.result.intent, 'set_timer');
    assert.strictEqual(parseRes1.result.matchedBy, 'regex');
    assert.strictEqual(parseRes1.result.params.minutes, 15);

    const parseResTitleRegex = await registeredApis['voice.parse'].handler({ text: 'タイトル変えて テスト' });
    assert.strictEqual(parseResTitleRegex.ok, true);
    assert.strictEqual(parseResTitleRegex.result.intent, 'set_title');
    assert.strictEqual(parseResTitleRegex.result.matchedBy, 'wake_word');
    assert.strictEqual(parseResTitleRegex.result.params.title, 'テスト');

    const parseRes2 = await registeredApis['voice.parse'].handler({ text: '今夜はテスト配信でいこう' });
    assert.strictEqual(parseRes2.ok, true);
    assert.strictEqual(parseRes2.result.intent, 'none');

    // 2.5 voice.submit API & plugin.actions.submit 確認
    const submitApiRes = registeredApis['voice.submit'].handler({ text: 'API手動送信' });
    assert.strictEqual(submitApiRes.ok, true);

    const actionSubmitRes = instance.actions.submit({ text: 'アクション手動送信' });
    assert.strictEqual(actionSubmitRes.ok, true);

    // 3. HTTP 経由でタイマー音声送信 -> voice.command 発行確認
    const res = await postJson(TEST_PORT, '/voice', {
      text: 'タイマー五分',
      source: 'neo-test'
    });
    assert.strictEqual(res.statusCode, 200);

    // イベント発行を少し待機（非同期意図解釈）
    await new Promise(r => setTimeout(r, 50));

    // voice.utterance と voice.command のイベントが発行されていること
    const commandEvent = publishedEvents.find(e => e.payload && e.payload.topic === 'voice.command' && e.payload.intent === 'set_timer');
    assert.ok(commandEvent, 'voice.command event should be published');
    assert.strictEqual(commandEvent.payload.intent, 'set_timer');
    assert.strictEqual(commandEvent.payload.params.minutes, 5);
    assert.strictEqual(commandEvent.payload.matchedBy, 'regex');

    // 4. action parse 確認
    const actionParseRes = await instance.actions.parse({ text: 'タイマーストップ' });
    assert.strictEqual(actionParseRes.ok, true);
    assert.strictEqual(actionParseRes.result.intent, 'stop_timer');

    // 5. voice.recent で commands が含まれること
    const recent = registeredApis['voice.recent'].handler();
    assert.strictEqual(recent.ok, true);
    assert.ok(recent.utterances.length >= 3);
    assert.ok(recent.commands.length >= 1);
    assert.strictEqual(recent.commands[0].intent, 'set_timer');

  } finally {
    await instance.destroy();
    assert.strictEqual(instance.health().running, false);
  }
});

test('groq-client: 429 回数制限時に次モデルへ自動切替し継続動作する', async () => {
  const { EventEmitter } = require('events');
  const calledModels = [];
  const fakeReq = (reqOpts, cb) => {
    const emitter = new EventEmitter();
    let reqBody = '';
    emitter.write = (c) => { reqBody += c; };
    emitter.setTimeout = () => {};
    emitter.destroy = () => {};
    emitter.end = () => {
      const parsed = JSON.parse(reqBody);
      calledModels.push(parsed.model);
      const res = new EventEmitter();
      res.setEncoding = () => {};
      if (parsed.model === 'qwen/qwen3.8-27b') {
        res.statusCode = 429;
        res.headers = { 'x-ratelimit-reset-requests': '10m' };
        cb(res);
        res.emit('end');
        return;
      }
      res.statusCode = 200;
      res.headers = {};
      cb(res);
      res.emit('data', JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ isTitle: true, title: '落書き Doodling' }) } }]
      }));
      res.emit('end');
    };
    return emitter;
  };

  const client = createGroqClient({ apiKey: 'dummy', httpsRequest: fakeReq });
  const r1 = await client.judgeAndNormalizeTitle('落書きドゥードリング', 'タイトル変更 落書きドゥードリング');
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.isTitle, true);
  assert.strictEqual(r1.title, '落書き Doodling');
  assert.strictEqual(client.getModel(), 'openai/gpt-oss-20b');

  // 2回目は既に切り替わった openai/gpt-oss-20b を直接使う
  const r2 = await client.judgeAndNormalizeTitle('テスト', 'タイトル変更 テスト');
  assert.strictEqual(r2.ok, true);
  assert.deepStrictEqual(calledModels, ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-20b']);
});

test('intent-router: AI判定でタイトル変更か雑談/愚痴かを区別する', async () => {
  const mockGroq = {
    isAvailable: () => true,
    judgeAndNormalizeTitle: async (cand) => {
      if (cand.includes('上手くいかない')) return { ok: true, isTitle: false, title: '' };
      return { ok: true, isTitle: true, title: '落書き Doodling' };
    }
  };
  const router = createIntentRouter({ groqClient: mockGroq });

  const rejected = await router.route('タイトル変更、上手くいかないな');
  assert.strictEqual(rejected.intent, 'none');
  assert.strictEqual(rejected.matchedBy, 'wake_word+groq_reject');

  const accepted = await router.route('タイトル変更 落書きドゥードリング');
  assert.strictEqual(accepted.intent, 'set_title');
  assert.strictEqual(accepted.params.title, '落書き Doodling');
  assert.strictEqual(accepted.matchedBy, 'wake_word+groq');
});

test('intent-router: 区切りなしタイトル変更と groq_reject 時の入力待ち1回延長', async () => {
  // 1. 区切りなし「タイトル変更絵の練習」
  const noSep = matchRegex('タイトル変更絵の練習');
  assert.ok(noSep);
  assert.strictEqual(noSep.intent, 'set_title');
  assert.strictEqual(noSep.params.title, '絵の練習');

  // 2. awaiting_title -> groq_reject で1回だけ待ち延長し、次の発話で成功
  let fakeNow = 1000;
  const mockGroq = {
    isAvailable: () => true,
    judgeAndNormalizeTitle: async (cand) => {
      if (cand === 'への練習' || cand === 'えっとノイズ') {
        return { ok: true, isTitle: false, title: '' };
      }
      return { ok: true, isTitle: true, title: cand };
    }
  };
  const router = createIntentRouter({
    groqClient: mockGroq,
    now: () => fakeNow,
    awaitingTitleTtlMs: 15000
  });

  const w1 = await router.route('タイトル変更');
  assert.strictEqual(w1.intent, 'awaiting_title');
  fakeNow += 2000;
  const rej1 = await router.route('への練習');
  assert.strictEqual(rej1.intent, 'none');
  assert.strictEqual(rej1.matchedBy, 'wake_word_followup+groq_reject');
  fakeNow += 2000;
  const ok1 = await router.route('絵の練習');
  assert.strictEqual(ok1.intent, 'set_title');
  assert.strictEqual(ok1.params.title, '絵の練習');

  // 3. 連続2回目の groq_reject では待ちを閉じる
  const w2 = await router.route('タイトル変更');
  assert.strictEqual(w2.intent, 'awaiting_title');
  fakeNow += 1000;
  await router.route('への練習'); // 1回目: 延長
  fakeNow += 1000;
  await router.route('えっとノイズ'); // 2回目: 閉じる
  fakeNow += 1000;
  const afterClose = await router.route('絵の練習');
  assert.strictEqual(afterClose.intent, 'none');
});

test('intent-router: AntiGravity OBS ソース操作は voice-obs-control へ統合されたため voice-inlet では二重実行しない', () => {
  for (const phrase of ['アンチグラビティつけて', 'アンチグラビティ消して', 'AntiGravityつけて']) {
    assert.strictEqual(matchRegex(phrase), null);
  }
});

test('obs-source-client: 全シーンおよびグループ内の「AntiGravity」ソースを一括表示/非表示にできる（大小文字・別名ゆれ対応）', async () => {
  const sentSetCalls = [];

  class MockWebSocket {
    constructor() {
      this.readyState = 1;
      this.listeners = new Map();
      setImmediate(() => {
        this.emit('message', {
          data: JSON.stringify({
            op: 0,
            d: { authentication: { salt: 'salt1', challenge: 'chal1' } }
          })
        });
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    close() {
      this.readyState = 3;
      this.emit('close', {});
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.op === 1) {
        assert.ok(msg.d.authentication);
        setImmediate(() => this.emit('message', { data: JSON.stringify({ op: 2, d: {} }) }));
        return;
      }
      if (msg.op === 6) {
        const { requestType, requestId, requestData } = msg.d;
        let responseData = {};
        if (requestType === 'GetSceneList') {
          responseData = {
            scenes: [
              { sceneName: 'Blender 環境' },
              { sceneName: '顔面' },
              { sceneName: '待機' }
            ]
          };
        } else if (requestType === 'GetSceneItemList') {
          if (requestData.sceneName === 'Blender 環境') {
            responseData = {
              sceneItems: [
                { sourceName: '🎦映像　Blender', sceneItemId: 27, isGroup: true }
              ]
            };
          } else if (requestData.sceneName === '顔面') {
            responseData = {
              sceneItems: [
                { sourceName: '🎦映像　Blender', sceneItemId: 52, isGroup: true }
              ]
            };
          } else {
            responseData = { sceneItems: [] };
          }
        } else if (requestType === 'GetGroupSceneItemList') {
          if (requestData.sceneName === '🎦映像　Blender') {
            responseData = {
              sceneItems: [
                { sourceName: 'AntiGravity', sceneItemId: 31 }
              ]
            };
          } else {
            responseData = { sceneItems: [] };
          }
        } else if (requestType === 'SetSceneItemEnabled') {
          sentSetCalls.push(requestData);
        }
        setImmediate(() => {
          this.emit('message', {
            data: JSON.stringify({
              op: 7,
              d: { requestId, requestStatus: { result: true }, responseData }
            })
          });
        });
      }
    }
  }

  const res = await setSourceVisibilityAllScenes(
    { host: 'localhost', port: 4455, password: 'secret' },
    'AntiGravity',
    true,
    { WebSocket: MockWebSocket }
  );

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.totalScenes, 3);
  assert.strictEqual(res.updatedCount, 1);
  assert.deepStrictEqual(sentSetCalls, [
    { sceneName: '🎦映像　Blender', sceneItemId: 31, sceneItemEnabled: true }
  ]);
});

test('plugin: 「アンチグラビティつけて」「アンチグラビティ消して」でも voice-inlet 側は obsSourceClient を二重呼び出ししない', async () => {
  const obsCalls = [];
  const published = [];
  const instance = plugin.createVoiceInlet();

  instance.load({
    logger: () => {},
    events: { NAMES: { PLUGIN_DATA_CHANGED: 'plugin.dataChanged' } },
    bus: {
      publish: (name, payload) => published.push({ name, payload })
    },
    secrets: {
      get: async () => ({ ok: true, value: JSON.stringify({ host: '127.0.0.1', port: 4455, password: 'pw' }) })
    },
    api: { register: () => {} }
  }, {
    port: 0,
    obsSourceClient: {
      setSourceVisibilityAllScenes: async (cfg, sourceName, visible) => {
        obsCalls.push({ cfg, sourceName, visible });
        return { ok: true, sourceName, visible, totalScenes: 2, updatedCount: 2, updatedItems: [] };
      }
    }
  });

  try {
    const r1 = instance.actions.submit({ text: 'アンチグラビティつけて' });
    assert.strictEqual(r1.ok, true);
    await new Promise((r) => setTimeout(r, 30));

    assert.strictEqual(obsCalls.length, 0);
    const obsResults = published.filter((p) => p.payload && p.payload.topic === 'voice.obsSourceResult');
    assert.strictEqual(obsResults.length, 0);
  } finally {
    await instance.destroy();
  }
});

test('plugin: isInterim=true は voice.utterance へ流すが履歴・タイトル変更・Groq は動かさない', async () => {
  const published = [];
  let groqCalled = 0;
  const instance = plugin.createVoiceInlet();

  instance.load({
    logger: () => {},
    events: { NAMES: { PLUGIN_DATA_CHANGED: 'plugin.dataChanged' } },
    bus: { publish: (name, payload) => published.push({ name, payload }) },
    api: { register: () => {} }
  }, {
    port: 0,
    groqClient: {
      isAvailable: () => true,
      judgeAndNormalizeTitle: async () => {
        groqCalled += 1;
        return { ok: true };
      }
    }
  });

  try {
    const r = instance.actions.submit({ text: 'タイトル変えて 雑談', isInterim: true });
    assert.strictEqual(r.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.strictEqual(groqCalled, 0);
    assert.strictEqual(instance.actions.getStatus().count, 0);
    const utterances = published.filter((p) => p.payload && p.payload.topic === 'voice.utterance');
    assert.strictEqual(utterances.length, 1);
    assert.strictEqual(utterances[0].payload.isInterim, true);
  } finally {
    await instance.destroy();
  }
});

test('intent-router: 前置ノイズ許容・フィラー維持・ニアミス Groq フォールバック', async () => {
  let fakeNow = 1000;
  const groqCalls = [];
  const router = createIntentRouter({
    now: () => fakeNow,
    awaitingTitleTtlMs: 15000,
    groqClient: {
      isAvailable: () => true,
      extractIntent: async (text) => {
        groqCalls.push(text);
        if (text.includes('止める')) {
          return { intent: 'stop_timer', params: {} };
        }
        return { intent: 'none', params: {} };
      }
    }
  });

  // 1. 前置ノイズ付きタイトル変更・半時間タイマー・丁寧語・止めて
  const prefixedTitle = await router.route('英語にタイトル変更 部屋 掃除 12日目');
  assert.strictEqual(prefixedTitle.intent, 'set_title');
  assert.strictEqual(prefixedTitle.params.title, '部屋 掃除 12日目');

  const politeTitle = await router.route('タイトル変更して 作業配信');
  assert.strictEqual(politeTitle.intent, 'set_title');
  assert.strictEqual(politeTitle.params.title, '作業配信');

  const halfHourTimer = await router.route('1時間半タイマー');
  assert.strictEqual(halfHourTimer.intent, 'set_timer');
  assert.strictEqual(halfHourTimer.params.minutes, 90);

  const tenMinTimer = await router.route('10分タイマー');
  assert.strictEqual(tenMinTimer.intent, 'set_timer');
  assert.strictEqual(tenMinTimer.params.minutes, 10);

  const stopTimer = await router.route('タイマーを止めて');
  assert.strictEqual(stopTimer.intent, 'stop_timer');

  // 2. 2発話待機中に短いフィラー（「えー」「はい」）が入っても待機を維持する
  const wait = await router.route('タイトル変更');
  assert.strictEqual(wait.intent, 'awaiting_title');
  fakeNow += 1000;
  const filler = await router.route('えー');
  assert.strictEqual(filler.intent, 'none');
  assert.strictEqual(filler.matchedBy, 'awaiting_filler');
  fakeNow += 1000;
  const actualTitle = await router.route('深夜の作業配信');
  assert.strictEqual(actualTitle.intent, 'set_title');
  assert.strictEqual(actualTitle.params.title, '深夜の作業配信');

  // 3. ニアミス発話は Groq フォールバックし、雑談は呼ばない
  const nearMiss = await router.route('タイマーを止める');
  assert.strictEqual(nearMiss.intent, 'stop_timer');
  assert.strictEqual(nearMiss.matchedBy, 'groq_fallback');
  assert.deepStrictEqual(groqCalls, ['タイマーを止める']);

  const casual = await router.route('あとでタイマーお願い');
  assert.strictEqual(casual.intent, 'none');
  assert.strictEqual(groqCalls.length, 1);
});
