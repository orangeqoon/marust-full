'use strict';

/**
 * ストリームキーを暗号化金庫（vault）へ保持・参照・復元する Layer 1 ヘルパー（ADR 0006 準拠）。
 * - 秘密の値（key / server）は金庫にのみ保存し、公開応答には末尾 4 文字（keyTail）と有無だけを返す。
 * - 復元時（restoreToEngine）のみメモリ上で読み出して配信エンジンへ渡す。
 */

const PREFIX_DEST = 'streamkey.dest.';
const PREFIX_TARGET = 'streamkey.target.';
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function cleanId(value) {
  const s = value == null ? '' : String(value).trim();
  return SAFE_ID.test(s) ? s : '';
}

function tailOf(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return '';
  return s.length <= 4 ? s : s.slice(-4);
}

function parseEntry(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const key = typeof parsed.key === 'string' ? parsed.key.trim() : '';
    const server = typeof parsed.server === 'string' ? parsed.server.trim() : '';
    if (!key) return null;
    return { key: key, server: server, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '' };
  } catch (_) {
    return null;
  }
}

function createStreamKeyVault(secrets) {
  function canUse() {
    return !!(secrets && typeof secrets.set === 'function' && typeof secrets.coreReader === 'function');
  }

  function readRaw(secretName) {
    if (!canUse() || !secretName) return null;
    try {
      const reader = secrets.coreReader('stream-key-vault', function () { return true; });
      const res = reader.get(secretName);
      if (res && res.ok === true && typeof res.value === 'string') {
        return parseEntry(res.value);
      }
    } catch (_) {}
    return null;
  }

  function resolveEntry(opts) {
    const o = opts || {};
    const did = cleanId(o.destinationId);
    const tid = cleanId(o.targetId);
    if (did) {
      const byDest = readRaw(PREFIX_DEST + did);
      if (byDest) return byDest;
    }
    if (tid) {
      const byTarget = readRaw(PREFIX_TARGET + tid);
      if (byTarget) return byTarget;
    }
    return null;
  }

  function save(opts) {
    if (!secrets || typeof secrets.set !== 'function') return { ok: false, error: 'unavailable' };
    const o = opts || {};
    const key = typeof o.key === 'string' ? o.key.trim() : '';
    const server = typeof o.server === 'string' ? o.server.trim() : '';
    if (!key) return { ok: false, error: 'key-empty' };
    const did = cleanId(o.destinationId);
    const tid = cleanId(o.targetId);
    if (!did && !tid) return { ok: false, error: 'bad-id' };

    const existing = resolveEntry({ destinationId: did, targetId: tid });
    const payload = JSON.stringify({
      server: server || (existing && existing.server) || '',
      key: key,
      updatedAt: new Date().toISOString()
    });
    try {
      if (did) secrets.set(PREFIX_DEST + did, payload);
      if (tid) secrets.set(PREFIX_TARGET + tid, payload);
      return { ok: true, keyTail: tailOf(key) };
    } catch (_) {
      return { ok: false, error: 'vault-failed' };
    }
  }

  function linkTargetToDestination(opts) {
    const o = opts || {};
    const did = cleanId(o.destinationId);
    const tid = cleanId(o.targetId);
    if (!did || !tid) return { ok: false };
    const existingDest = readRaw(PREFIX_DEST + did);
    if (existingDest) return { ok: true, copied: false };
    const fromTarget = readRaw(PREFIX_TARGET + tid);
    if (!fromTarget) return { ok: false };
    return save({ destinationId: did, targetId: tid, server: fromTarget.server, key: fromTarget.key });
  }

  function getMeta(opts) {
    const entry = resolveEntry(opts);
    if (!entry) return { inVault: false, keyTail: null };
    return { inVault: true, keyTail: tailOf(entry.key) };
  }

  function restoreToEngine(opts) {
    const o = opts || {};
    const impl = o.engineImpl;
    const tid = cleanId(o.targetId);
    if (!impl || typeof impl.setKey !== 'function' || !tid) return { ok: false, error: 'no-engine' };
    const entry = resolveEntry({ destinationId: o.destinationId, targetId: tid });
    if (!entry) return { ok: false, error: 'no-key-in-vault' };
    const settings = { key: entry.key };
    if (entry.server) settings.server = entry.server;
    return impl.setKey(tid, settings, { restartIfActive: false });
  }

  return {
    save: save,
    linkTargetToDestination: linkTargetToDestination,
    getMeta: getMeta,
    restoreToEngine: restoreToEngine,
    tailOf: tailOf
  };
}

module.exports = { createStreamKeyVault, PREFIX_DEST, PREFIX_TARGET, tailOf };
