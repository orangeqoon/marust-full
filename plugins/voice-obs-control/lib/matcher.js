'use strict';

const {
  stripSpaces,
  normalizePhrase,
  stripSokuon,
  codePointLength,
} = require('./normalizer');

function sliceCodePoints(text, start) {
  return [...text].slice(start).join('');
}

function toPositiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function findMatchWithTransform(text, commands, transform, matchedBy) {
  const haystack = transform(text);
  if (!haystack) {
    return null;
  }

  let best = null;
  for (const command of commands) {
    if (!command || command.enabled === false || !Array.isArray(command.phrases)) {
      continue;
    }
    for (const phrase of command.phrases) {
      if (typeof phrase !== 'string') {
        continue;
      }
      const needle = transform(phrase);
      if (!needle) {
        continue;
      }
      const length = codePointLength(needle);
      if (best && length <= best.length) {
        continue;
      }
      if (haystack.includes(needle)) {
        best = { command, phrase, matchedBy, length };
      }
    }
  }
  return best;
}

function collectPhraseIndex(commands) {
  const index = [];
  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i];
    if (!command || command.enabled === false || !Array.isArray(command.phrases)) {
      continue;
    }
    const cmdKey = command.id || `__idx_${i}`;
    for (const phrase of command.phrases) {
      if (typeof phrase !== 'string') {
        continue;
      }
      const norm = normalizePhrase(phrase);
      if (!norm) {
        continue;
      }
      index.push({
        cmdKey,
        norm,
        noSokuon: stripSokuon(phrase),
      });
    }
  }
  return index;
}

function conflictsWithOtherCommand(tail, selfCmdKey, phraseIndex) {
  for (const entry of phraseIndex) {
    if (entry.cmdKey === selfCmdKey) {
      continue;
    }
    if (
      tail === entry.norm ||
      entry.norm.includes(tail) ||
      (entry.noSokuon && (tail === entry.noSokuon || entry.noSokuon.includes(tail)))
    ) {
      return true;
    }
  }
  return false;
}

function buildHeadDropCandidates(phrase, maxHeadDrop) {
  const candidates = [];
  const seen = new Set();
  const norm = normalizePhrase(phrase);
  const noSokuon = stripSokuon(phrase);

  if (norm) {
    const normLen = codePointLength(norm);
    for (let drop = 1; drop <= maxHeadDrop && drop < normLen; drop += 1) {
      const tail = sliceCodePoints(norm, drop);
      if (tail && !seen.has(tail)) {
        seen.add(tail);
        candidates.push({ tail, drop });
      }
    }
  }
  if (noSokuon) {
    const noSokLen = codePointLength(noSokuon);
    for (let drop = 0; drop <= maxHeadDrop && drop < noSokLen; drop += 1) {
      const tail = sliceCodePoints(noSokuon, drop);
      if (tail && !seen.has(tail)) {
        seen.add(tail);
        candidates.push({ tail, drop });
      }
    }
  }
  return candidates;
}

function findHeadDropMatch(text, commands, options = {}) {
  if (options.headDropEnabled === false) {
    return null;
  }
  const maxHeadDrop = toPositiveInt(options.maxHeadDrop, 2);
  const minRemainingLen = toPositiveInt(options.minRemainingLen, 6);
  const maxExtraChars = toPositiveInt(options.maxExtraChars, 2);

  const haystackNorm = normalizePhrase(text);
  const haystackNoSok = stripSokuon(text);
  if (!haystackNorm) {
    return null;
  }
  const hayNormLen = codePointLength(haystackNorm);
  const hayNoSokLen = codePointLength(haystackNoSok);

  const phraseIndex = collectPhraseIndex(commands);
  const bestByCommand = new Map();

  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i];
    if (!command || command.enabled === false || !Array.isArray(command.phrases)) {
      continue;
    }
    const cmdKey = command.id || `__idx_${i}`;
    for (const phrase of command.phrases) {
      if (typeof phrase !== 'string') {
        continue;
      }
      const candidates = buildHeadDropCandidates(phrase, maxHeadDrop);
      for (const { tail, drop } of candidates) {
        const tailLen = codePointLength(tail);
        if (tailLen < minRemainingLen) {
          continue;
        }
        const matchedNorm =
          haystackNorm.includes(tail) && hayNormLen <= tailLen + maxExtraChars;
        const matchedNoSok =
          haystackNoSok.includes(tail) && hayNoSokLen <= tailLen + maxExtraChars;
        if (!matchedNorm && !matchedNoSok) {
          continue;
        }
        if (conflictsWithOtherCommand(tail, cmdKey, phraseIndex)) {
          continue;
        }
        const prev = bestByCommand.get(cmdKey);
        if (!prev || tailLen > prev.length || (tailLen === prev.length && drop < prev.drop)) {
          bestByCommand.set(cmdKey, {
            command,
            phrase,
            matchedBy: 'head-drop',
            length: tailLen,
            drop,
          });
        }
      }
    }
  }

  if (bestByCommand.size !== 1) {
    return null;
  }
  const only = bestByCommand.values().next().value;
  return {
    command: only.command,
    phrase: only.phrase,
    matchedBy: only.matchedBy,
    length: only.length,
  };
}

function findBestMatch(text, commands, options = {}) {
  if (!Array.isArray(commands) || commands.length === 0) {
    return null;
  }
  const baseMatch =
    findMatchWithTransform(text, commands, stripSpaces, 'direct') ||
    findMatchWithTransform(text, commands, normalizePhrase, 'normalized');

  if (options.interimOnly) {
    if (!baseMatch || baseMatch.length < 4) {
      return null;
    }
    const hayLen = codePointLength(normalizePhrase(text));
    return hayLen <= baseMatch.length + 1 ? baseMatch : null;
  }

  const headDropMatch = findHeadDropMatch(text, commands, options);
  if (headDropMatch && (!baseMatch || headDropMatch.length > baseMatch.length)) {
    return headDropMatch;
  }
  return baseMatch;
}

module.exports = {
  findBestMatch,
};
