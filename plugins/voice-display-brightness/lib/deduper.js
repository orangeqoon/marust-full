'use strict';

function toFiniteNonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/**
 * Create an utterance deduplicator and cooldown tracker for brightness commands.
 * @param {{ dedupeSec?: number, maxUtteranceAgeSec?: number, maxIdHistory?: number, now?: () => number }} [opts]
 */
function createDeduper(opts = {}) {
  let dedupeSec = toFiniteNonNegative(opts.dedupeSec, 1.5);
  let maxUtteranceAgeSec = toFiniteNonNegative(opts.maxUtteranceAgeSec, 30);
  const maxIdHistory =
    typeof opts.maxIdHistory === 'number' &&
    Number.isFinite(opts.maxIdHistory) &&
    opts.maxIdHistory >= 1
      ? Math.floor(opts.maxIdHistory)
      : 500;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  const idSet = new Set();
  const idQueue = [];
  let lastMatchedExecMs = null;

  function isExpired(receivedAt) {
    if (receivedAt == null || receivedAt === '' || maxUtteranceAgeSec <= 0) {
      return false;
    }
    const parsedMs =
      typeof receivedAt === 'number' ? receivedAt : Date.parse(String(receivedAt));
    if (!Number.isFinite(parsedMs)) {
      return false;
    }
    return now() - parsedMs > maxUtteranceAgeSec * 1000;
  }

  function isDuplicateId(utteranceId) {
    if (utteranceId == null || utteranceId === '') {
      return false;
    }
    return idSet.has(String(utteranceId));
  }

  function rememberId(utteranceId) {
    if (utteranceId == null || utteranceId === '') {
      return;
    }
    const id = String(utteranceId);
    if (idSet.has(id)) {
      return;
    }
    idSet.add(id);
    idQueue.push(id);
    while (idQueue.length > maxIdHistory) {
      const oldest = idQueue.shift();
      idSet.delete(oldest);
    }
  }

  function checkUtterance(utterance, matched = false) {
    const item = utterance && typeof utterance === 'object' ? utterance : {};
    if (isExpired(item.receivedAt)) {
      return { ok: false, reason: 'expired' };
    }
    if (isDuplicateId(item.utteranceId)) {
      return { ok: false, reason: 'duplicate-id' };
    }
    if (matched && dedupeSec > 0 && lastMatchedExecMs !== null) {
      if (now() - lastMatchedExecMs < dedupeSec * 1000) {
        return { ok: false, reason: 'cooldown' };
      }
    }
    return { ok: true };
  }

  function remember(utterance, matched = false) {
    const item = utterance && typeof utterance === 'object' ? utterance : {};
    rememberId(item.utteranceId);
    if (matched) {
      lastMatchedExecMs = now();
    }
  }

  function setOptions(next = {}) {
    if (next.dedupeSec !== undefined) {
      dedupeSec = toFiniteNonNegative(next.dedupeSec, dedupeSec);
    }
    if (next.maxUtteranceAgeSec !== undefined) {
      maxUtteranceAgeSec = toFiniteNonNegative(
        next.maxUtteranceAgeSec,
        maxUtteranceAgeSec,
      );
    }
  }

  return {
    checkUtterance,
    remember,
    setOptions,
  };
}

module.exports = {
  createDeduper,
};
