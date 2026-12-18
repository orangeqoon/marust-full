'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  stripSpaces,
  normalizePhrase,
  codePointLength,
} = require('../lib/normalizer');
const { findBestMatch, createDeduper } = require('../lib/matcher');

describe('lib/normalizer', () => {
  it('stripSpaces removes all whitespace characters', () => {
    assert.equal(stripSpaces('キッチン カメラ\t　付けて\n'), 'キッチンカメラ付けて');
    assert.equal(stripSpaces('  Music  Bee  '), 'MusicBee');
    assert.equal(stripSpaces(''), '');
    assert.equal(stripSpaces(null), '');
    assert.equal(stripSpaces(undefined), '');
  });

  it('codePointLength counts Unicode code points including surrogate pairs', () => {
    assert.equal(codePointLength('🎦a'), 2);
    assert.equal('🎦a'.length, 3);
    assert.equal(codePointLength('キッチンカメラ'), 7);
    assert.equal(codePointLength(''), 0);
    assert.equal(codePointLength(null), 0);
  });

  it('normalizePhrase handles Japanese variants, katakana-to-hiragana, NFKC, symbols, spaces, and particle を', () => {
    const expectedKitchen = 'きっちんかめら付けて';
    assert.equal(normalizePhrase('キッチンカメラ付けて'), expectedKitchen);
    assert.equal(normalizePhrase('キッチンカメラつけて'), expectedKitchen);
    assert.equal(normalizePhrase('キッチンカメラを付けて'), expectedKitchen);
    assert.equal(normalizePhrase('キッチン カメラ 点けて'), expectedKitchen);
    assert.equal(normalizePhrase('キッチン　カメラ　点けて'), expectedKitchen);

    // Big ツ in キツチン maps to つ (distinct from っ), while ツケテ maps to 付けて
    assert.equal(normalizePhrase('キツチンカメラツケテ'), 'きつちんかめら付けて');

    assert.equal(normalizePhrase('けして。'), '消して');
    assert.equal(normalizePhrase('MusicBee再生'), 'musicbee再生');
    assert.equal(normalizePhrase('ＭｕｓｉｃＢｅｅを　さいせい！'), 'musicbee再生');
    assert.equal(normalizePhrase('さいせい'), '再生');
    assert.equal(normalizePhrase('とめて'), '止めて');
    assert.equal(normalizePhrase('ていし'), '停止');
    assert.equal(normalizePhrase('きどう'), '起動');
    assert.equal(normalizePhrase('しゅうりょう'), '終了');
    assert.equal(normalizePhrase('とじて'), '閉じて');
    assert.equal(normalizePhrase('かえて'), '変えて');
    assert.equal(normalizePhrase('替えて'), '変えて');
    assert.equal(normalizePhrase('換えて'), '変えて');
    assert.equal(normalizePhrase('「テスト」,\n\t！'), 'てすと');
  });
});

describe('lib/matcher findBestMatch', () => {
  const sampleCommands = [
    {
      id: 'cmd-ivcam-start',
      enabled: true,
      phrases: ['キッチンカメラ付けて', 'キッチンカメラつけて'],
    },
    {
      id: 'cmd-ivcam-stop',
      enabled: true,
      phrases: ['キッチンカメラ消して'],
    },
    {
      id: 'cmd-musicbee-play',
      enabled: true,
      phrases: ['MusicBee再生', 'ミュージックビー再生', 'ミュージックB再生'],
    },
    {
      id: 'cmd-disabled',
      enabled: false,
      phrases: ['キッチンカメラ全開'],
    },
  ];

  it('matches direct and normalized phrases', () => {
    const m1 = findBestMatch('キッチンカメラ付けてください', sampleCommands);
    assert.ok(m1);
    assert.equal(m1.command.id, 'cmd-ivcam-start');
    assert.equal(m1.phrase, 'キッチンカメラ付けて');
    assert.equal(m1.matchedBy, 'direct');

    const m2 = findBestMatch('ミュージック B 再生', sampleCommands);
    assert.ok(m2);
    assert.equal(m2.command.id, 'cmd-musicbee-play');
    assert.equal(m2.phrase, 'ミュージックB再生');
    assert.equal(m2.matchedBy, 'direct');

    const m3 = findBestMatch('キッチン　カメラ　点けて！', sampleCommands);
    assert.ok(m3);
    assert.equal(m3.command.id, 'cmd-ivcam-start');
    assert.equal(m3.matchedBy, 'normalized');

    const m4 = findBestMatch('ＭｕｓｉｃＢｅｅをさいせい', sampleCommands);
    assert.ok(m4);
    assert.equal(m4.command.id, 'cmd-musicbee-play');
    assert.equal(m4.phrase, 'MusicBee再生');
    assert.equal(m4.matchedBy, 'normalized');
  });

  it('returns null for fragments, disabled commands, and empty inputs', () => {
    assert.equal(findBestMatch('キッチンカメラ', sampleCommands), null);
    assert.equal(findBestMatch('再生', sampleCommands), null);
    assert.equal(findBestMatch('カメラ付けて', sampleCommands), null);
    assert.equal(findBestMatch('顔面にして', sampleCommands), null);
    assert.equal(findBestMatch('キッチンカメラ全開', sampleCommands), null);
    assert.equal(findBestMatch('', sampleCommands), null);
    assert.equal(findBestMatch('キッチンカメラ付けて', []), null);
    assert.equal(
      findBestMatch('何か', [{ id: 'empty', enabled: true, phrases: ['   ', '。'] }]),
      null
    );
  });

  it('RF1: uses codePointLength so surrogate pairs do not inflate length and picks first on tie', () => {
    const emojiCommands = [
      { id: 'short-2', enabled: true, phrases: ['ab'] },
      { id: 'emoji-3', enabled: true, phrases: ['🎦ab'] },
    ];
    const longer = findBestMatch('🎦ab', emojiCommands);
    assert.ok(longer);
    assert.equal(longer.command.id, 'emoji-3');
    assert.equal(longer.length, 3);

    // 'ab' (2) vs '🎦a' (2 code points, 3 UTF-16 code units): tie goes to registration order ('ascii-2')
    const tieEmojiCommands = [
      { id: 'ascii-2', enabled: true, phrases: ['ab'] },
      { id: 'emoji-2', enabled: true, phrases: ['🎦a'] },
    ];
    const tied = findBestMatch('🎦ab', tieEmojiCommands);
    assert.ok(tied);
    assert.equal(tied.command.id, 'ascii-2');
    assert.equal(tied.length, 2);

    // Same-length collision in one utterance -> single command, registration order first
    const single = findBestMatch('キッチンカメラ付けてキッチンカメラ消して', sampleCommands);
    assert.ok(single);
    assert.equal(single.command.id, 'cmd-ivcam-start');
  });
});

describe('lib/matcher createDeduper (RF2)', () => {
  it('expires utterances older than maxUtteranceAgeSec but ignores future or invalid dates', () => {
    let nowMs = 1_700_000_000_000;
    const deduper = createDeduper({
      dedupeSec: 3.0,
      maxUtteranceAgeSec: 30,
      now: () => nowMs,
    });

    const expiredAt = new Date(nowMs - 31_000).toISOString();
    assert.equal(deduper.isExpired(expiredAt), true);
    assert.deepEqual(
      deduper.checkUtterance({ text: 'test', utteranceId: 'u-exp', receivedAt: expiredAt }, 'cmd-1'),
      { ok: false, reason: 'expired' }
    );

    const freshAt = new Date(nowMs - 29_000).toISOString();
    assert.equal(deduper.isExpired(freshAt), false);
    assert.deepEqual(
      deduper.checkUtterance({ text: 'test', utteranceId: 'u-fresh', receivedAt: freshAt }, 'cmd-1'),
      { ok: true }
    );

    const futureAt = new Date(nowMs + 1_000).toISOString();
    assert.equal(deduper.isExpired(futureAt), false);
    assert.deepEqual(
      deduper.checkUtterance({ text: 'test', utteranceId: 'u-future', receivedAt: futureAt }, 'cmd-1'),
      { ok: true }
    );

    assert.equal(deduper.isExpired('not-a-date'), false);
    assert.equal(deduper.isExpired(''), false);
    assert.equal(deduper.isExpired(undefined), false);
    assert.deepEqual(
      deduper.checkUtterance({ text: 'test', utteranceId: 'u-bad', receivedAt: 'not-a-date' }, 'cmd-1'),
      { ok: true }
    );
  });

  it('tracks duplicate utteranceIds with 500-entry eviction, enforces cooldown, and only records on remember()', () => {
    let nowMs = 1_700_000_000_000;
    const deduper = createDeduper({
      dedupeSec: 3.0,
      maxUtteranceAgeSec: 30,
      now: () => nowMs,
    });

    const first = { text: 'キッチンカメラ付けて', utteranceId: 'id-1' };
    // Calling checkUtterance before remember() must not consume history or start cooldown
    assert.deepEqual(deduper.checkUtterance(first, 'cmd-ivcam-start'), { ok: true });
    assert.equal(deduper.isDuplicateId('id-1'), false);
    assert.deepEqual(deduper.checkUtterance(first, 'cmd-ivcam-start'), { ok: true });

    deduper.remember(first, 'cmd-ivcam-start');
    assert.equal(deduper.isDuplicateId('id-1'), true);
    assert.deepEqual(deduper.checkUtterance(first, 'cmd-other'), {
      ok: false,
      reason: 'duplicate-id',
    });

    // Cooldown: within 2.9s same commandId -> cooldown; different commandId -> ok
    nowMs += 2900;
    assert.deepEqual(
      deduper.checkUtterance({ text: 'キッチンカメラ付けて', utteranceId: 'id-2' }, 'cmd-ivcam-start'),
      { ok: false, reason: 'cooldown' }
    );
    assert.deepEqual(
      deduper.checkUtterance({ text: 'キッチンカメラ消して', utteranceId: 'id-2' }, 'cmd-ivcam-stop'),
      { ok: true }
    );

    // After 3.1s total -> ok
    nowMs += 200;
    assert.deepEqual(
      deduper.checkUtterance({ text: 'キッチンカメラ付けて', utteranceId: 'id-2' }, 'cmd-ivcam-start'),
      { ok: true }
    );

    // LRU/FIFO eviction at 501st ID (default maxIdHistory = 500)
    deduper.reset();
    for (let i = 1; i <= 500; i += 1) {
      deduper.rememberId(`h-${i}`);
    }
    assert.equal(deduper.isDuplicateId('h-1'), true);
    deduper.rememberId('h-501');
    assert.equal(deduper.isDuplicateId('h-1'), false);
    assert.equal(deduper.isDuplicateId('h-2'), true);
    assert.equal(deduper.isDuplicateId('h-501'), true);

    // setOptions and reset
    deduper.remember({ utteranceId: 'opt-1' }, 'cmd-opt');
    deduper.setOptions({ dedupeSec: 5.0, maxUtteranceAgeSec: 10 });
    nowMs += 3100;
    assert.deepEqual(
      deduper.checkUtterance({ text: 'x', utteranceId: 'opt-2' }, 'cmd-opt'),
      { ok: false, reason: 'cooldown' }
    );
    deduper.reset();
    assert.equal(deduper.isDuplicateId('opt-1'), false);
    assert.deepEqual(
      deduper.checkUtterance({ text: 'x', utteranceId: 'opt-2' }, 'cmd-opt'),
      { ok: true }
    );
  });
});

describe('lib/matcher Stage 3 head-drop and 4-layer safety guards', () => {
  const kitchenCommands = [
    {
      id: 'cmd-ivcam-start',
      enabled: true,
      phrases: ['キッチンカメラ付けて', 'キッチンカメラオン'],
    },
    {
      id: 'cmd-ivcam-stop',
      enabled: true,
      phrases: ['キッチンカメラ消して', 'キッチンカメラオフ'],
    },
  ];

  it('matches dropped head (1-2 chars) and dropped sokuon variants', () => {
    const m1 = findBestMatch('ちんカメラ消して', kitchenCommands);
    assert.ok(m1);
    assert.equal(m1.command.id, 'cmd-ivcam-stop');
    assert.equal(m1.matchedBy, 'head-drop');

    const m2 = findBestMatch('チンカメラ消して', kitchenCommands);
    assert.ok(m2);
    assert.equal(m2.command.id, 'cmd-ivcam-stop');
    assert.equal(m2.matchedBy, 'head-drop');

    const m3 = findBestMatch('きちん カメラ消して', kitchenCommands);
    assert.ok(m3);
    assert.equal(m3.command.id, 'cmd-ivcam-stop');
    assert.equal(m3.matchedBy, 'head-drop');
  });

  it('blocks excessive head drop, long chatter, conflict, and ambiguity', () => {
    // 4-char head drop exceeds maxHeadDrop=2
    assert.equal(findBestMatch('カメラつけて', kitchenCommands), null);

    // Guard 4: utterance length > tail + 2
    assert.equal(
      findBestMatch('今日はちんカメラ消してと言ってみた', kitchenCommands),
      null
    );

    // Guard 2: conflict with another registered command
    const withShortCam = [
      ...kitchenCommands,
      { id: 'cmd-cam-on', enabled: true, phrases: ['カメラつけて'] },
    ];
    const directCam = findBestMatch('カメラつけて', withShortCam);
    assert.ok(directCam);
    assert.equal(directCam.command.id, 'cmd-cam-on');
    assert.equal(directCam.matchedBy, 'direct');

    // Guard 3: ambiguity across two distinct commands (shared 7-char tail "てすとこまんど")
    const ambiguousCmds = [
      { id: 'cmd-a', enabled: true, phrases: ['あテストコマンド'] },
      { id: 'cmd-b', enabled: true, phrases: ['いテストコマンド'] },
    ];
    assert.equal(findBestMatch('テストコマンド', ambiguousCmds), null);
  });
});
