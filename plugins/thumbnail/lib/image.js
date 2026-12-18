'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { MAX_BYTES, validateInput } = require('./validation');

async function createThumbnail(inputPath, outputPath, options) {
  const opts = options || {};
  const width = Number.isInteger(opts.width) && opts.width > 0 ? opts.width : 1280;
  const height = Number.isInteger(opts.height) && opts.height > 0 ? opts.height : 720;
  const position = typeof opts.position === 'string' && opts.position ? opts.position : 'centre';
  const format = opts.format === 'png' ? 'png' : 'jpeg';
  const checked = await validateInput(inputPath, opts);
  if (!checked.ok) return checked;
  const target = typeof outputPath === 'string' ? outputPath.trim() : '';
  if (!target) return { ok: false, error: 'output-required' };
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  if (format === 'png') {
    await sharp(checked.file)
      .rotate()
      .resize({ width, height, fit: 'cover', position })
      .png({ compressionLevel: 9 })
      .toFile(target);
    const bytes = (await fs.promises.stat(target)).size;
    if (bytes <= MAX_BYTES) {
      return { ok: true, file: target, width, height, bytes, fit: 'cover', position, format: 'png' };
    }
    try { await fs.promises.unlink(target); } catch (_) {}
    return { ok: false, error: 'output-too-large' };
  }
  let quality = Number.isFinite(opts.quality) ? opts.quality : 85;
  let bytes = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sharp(checked.file)
      .rotate()
      .resize({ width, height, fit: 'cover', position })
      .jpeg({ quality: Math.max(40, Math.min(quality, 95)), mozjpeg: true })
      .toFile(target);
    bytes = (await fs.promises.stat(target)).size;
    if (bytes <= MAX_BYTES) {
      return { ok: true, file: target, width, height, bytes, fit: 'cover', position };
    }
    quality -= 10;
  }
  try { await fs.promises.unlink(target); } catch (_) {}
  return { ok: false, error: 'output-too-large' };
}

module.exports = { createThumbnail, validateInput };
