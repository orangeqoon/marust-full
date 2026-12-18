'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_PIXELS = 40000000;
// 入力画像は小さくても受け付け、出力時にサイト別サイズへ拡大する。
const MIN_WIDTH = 1;
const MIN_HEIGHT = 1;
const TYPES = Object.freeze({ jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png' });

async function validateInput(filePath, options) {
  const opts = options || {};
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_INPUT_BYTES;
  const target = typeof filePath === 'string' ? filePath.trim() : '';
  if (!target) return { ok: false, error: 'file-required' };
  let stat;
  try { stat = await fs.promises.stat(target); } catch (_) { return { ok: false, error: 'file-not-found' }; }
  if (!stat.isFile()) return { ok: false, error: 'file-not-found' };
  if (stat.size < 1 || stat.size > maxBytes) return { ok: false, error: 'file-too-large' };
  const ext = path.extname(target).slice(1).toLowerCase();
  if (!TYPES[ext]) return { ok: false, error: 'unsupported-image' };
  let metadata;
  try { metadata = await sharp(target).metadata(); } catch (_) { return { ok: false, error: 'invalid-image' }; }
  const minWidth = Number.isFinite(opts.minWidth) ? opts.minWidth : MIN_WIDTH;
  const minHeight = Number.isFinite(opts.minHeight) ? opts.minHeight : MIN_HEIGHT;
  if (!metadata.width || !metadata.height || metadata.width < minWidth || metadata.height < minHeight) {
    return { ok: false, error: 'image-too-small' };
  }
  if (metadata.width * metadata.height > MAX_PIXELS) return { ok: false, error: 'image-too-large' };
  const mime = metadata.format === 'jpeg' ? TYPES.jpeg : (metadata.format === 'png' ? TYPES.png : '');
  if (!mime) return { ok: false, error: 'unsupported-image' };
  return { ok: true, file: target, type: mime, bytes: stat.size, width: metadata.width, height: metadata.height };
}

module.exports = { MAX_BYTES, MAX_INPUT_BYTES, MAX_PIXELS, MIN_WIDTH, MIN_HEIGHT, validateInput };
