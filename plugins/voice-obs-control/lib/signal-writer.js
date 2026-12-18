'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_CHANNELS = new Set(['grokmic']);
const ALLOWED_PAYLOADS = new Set(['mute', 'unmute']);

function resolveDefaultDataDir() {
  return path.resolve(__dirname, '..', '..', '..', '..', '..', 'state', 'data');
}

function writeSignalCommand(dataDir, channel, payload, fsx = fs) {
  const ch = typeof channel === 'string' ? channel.trim() : '';
  if (!ALLOWED_CHANNELS.has(ch)) {
    return { ok: false, error: 'disallowed-channel', channel: ch };
  }
  const cleanPayload = typeof payload === 'string' ? payload.trim().toLowerCase() : '';
  if (!ALLOWED_PAYLOADS.has(cleanPayload)) {
    return { ok: false, error: 'invalid-payload', payload: cleanPayload };
  }
  const baseDir = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : resolveDefaultDataDir();
  const dir = path.join(baseDir, ch);
  const filePath = path.join(dir, 'command.txt');
  const tmpPath = `${filePath}.tmp`;

  try {
    fsx.mkdirSync(dir, { recursive: true });
    fsx.writeFileSync(tmpPath, `${cleanPayload}\n`, 'utf8');
    fsx.renameSync(tmpPath, filePath);
    return { ok: true, channel: ch, payload: cleanPayload, path: filePath };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'write-failed', path: filePath };
  }
}

module.exports = {
  ALLOWED_CHANNELS,
  ALLOWED_PAYLOADS,
  resolveDefaultDataDir,
  writeSignalCommand,
};
