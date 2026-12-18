'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeVoiceText,
  parseNumericToken,
  parseBrightnessCommand,
} = require('../lib/parser');

describe('voice-display-brightness parser', () => {
  it('normalizes full-width characters, spaces, and punctuation', () => {
    assert.equal(
      normalizeVoiceText('　「ディスプレイ明るさ変更　９０％。」　'),
      'ディスプレイ明るさ変更 90%',
    );
  });

  it('parses Arabic digits and Japanese kanji numerals including zero', () => {
    assert.equal(parseNumericToken('0'), 0);
    assert.equal(parseNumericToken('90'), 90);
    assert.equal(parseNumericToken('100'), 100);
    assert.equal(parseNumericToken('〇'), 0);
    assert.equal(parseNumericToken('零'), 0);
    assert.equal(parseNumericToken('十'), 10);
    assert.equal(parseNumericToken('三十'), 30);
    assert.equal(parseNumericToken('九十五'), 95);
    assert.equal(parseNumericToken('百'), 100);
    assert.equal(Number.isNaN(parseNumericToken('')), true);
    assert.equal(Number.isNaN(parseNumericToken('十百')), true);
  });

  it('matches deterministic display brightness commands with expected variants', () => {
    const cases = [
      ['ディスプレイ明るさ変更 90%', 90],
      ['ディスプレイ明るさ変更　９０％', 90],
      ['画面の明るさを50パーセントにして', 50],
      ['モニター明度 30', 30],
      ['モニタの輝度 75%', 75],
      ['ディスプレーあかるさ設定 40パー', 40],
      ['ディスプレイの明るさ九十%', 90],
      ['画面明るさ0%', 0],
      ['画面の明るさ零パーセント', 0],
      ['ディスプレイの明るさ百%', 100],
      ['えっと、ディスプレイ明るさ変更 80% お願い', 80],
      ['スクリーン明るさ変更：65％', 65],
    ];

    for (const [text, expected] of cases) {
      const res = parseBrightnessCommand(text);
      assert.equal(res.matched, true, `Expected match for "${text}", got ${JSON.stringify(res)}`);
      assert.equal(res.reason, 'matched');
      assert.equal(res.percent, expected, `Unexpected percent for "${text}"`);
    }
  });

  it('rejects out-of-range numbers explicitly', () => {
    const res = parseBrightnessCommand('ディスプレイ明るさ変更 150%');
    assert.equal(res.matched, false);
    assert.equal(res.reason, 'out-of-range');
    assert.equal(res.rawPercent, 150);
  });

  it('prevents false triggers on casual speech and unrelated phrases', () => {
    const nonMatches = [
      '',
      '   ',
      '明日の降水確率は90%です',
      '明るさ 90%',
      '90%',
      'ディスプレイが暗い',
      'ディスプレイを50%にして',
      'ディスプレイ明るさ変更 -10%',
      'ディスプレイ明るさ変更 50.5%',
      'ディスプレイ明るくして',
      '音量変更 50%',
    ];

    for (const text of nonMatches) {
      const res = parseBrightnessCommand(text);
      assert.equal(res.matched, false, `Expected no-match for "${text}", got ${JSON.stringify(res)}`);
    }
  });
});
