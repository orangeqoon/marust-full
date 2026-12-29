'use strict';

/**
 * Marust プラグイン用 KV 永続化ヘルパー。
 * 本番の Marust (needs: ["storage"]) は ctx.dataDir を渡すため JSON ファイルへ保存する。
 * 単体テスト等で ctx.storage.{get,set} のみ渡された場合のみ互換フォールバックする。
 */

const fs = require('fs');
const path = require('path');

function createKvStore(getCtx, fileName = 'state.json') {
  function dataFile() {
    const ctx = getCtx();
    const dir = ctx && typeof ctx.dataDir === 'string' ? ctx.dataDir : '';
    return dir ? path.join(dir, fileName) : '';
  }

  function readAll(file) {
    try {
      if (!file || !fs.existsSync(file)) return {};
      const text = String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(text);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function writeAll(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }

  async function get(key) {
    const file = dataFile();
    if (file) {
      const data = readAll(file);
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
    }
    const ctx = getCtx();
    if (ctx && ctx.storage && typeof ctx.storage.get === 'function') {
      return ctx.storage.get(key);
    }
    return undefined;
  }

  async function set(key, value) {
    const file = dataFile();
    if (file) {
      const data = readAll(file);
      data[key] = value;
      writeAll(file, data);
      return true;
    }
    const ctx = getCtx();
    if (ctx && ctx.storage && typeof ctx.storage.set === 'function') {
      await ctx.storage.set(key, value);
      return true;
    }
    return false;
  }

  return { get, set };
}

module.exports = { createKvStore };
