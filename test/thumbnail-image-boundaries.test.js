'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { validateInput, MAX_INPUT_BYTES } = require('../plugins/thumbnail/lib/validation');
const { createThumbnail } = require('../plugins/thumbnail/lib/image');
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-boundaries-'));
  try {
    const input = path.join(dir, 'large.png');
    const output = path.join(dir, 'cover.jpg');
    await sharp(crypto.randomBytes(1200 * 900 * 3), { raw: { width: 1200, height: 900, channels: 3 } }).png().toFile(input);
    const original = fs.readFileSync(input);
    assert(original.length > 2 * 1024 * 1024);
    assert.strictEqual((await validateInput(input)).ok, true);
    const result = await createThumbnail(input, output);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.width, 1280);
    assert.strictEqual(result.height, 720);
    assert(result.bytes <= 2 * 1024 * 1024);
    assert.deepStrictEqual(fs.readFileSync(input), original);
    const huge = path.join(dir, 'oversize.png');
    fs.writeFileSync(huge, Buffer.alloc(MAX_INPUT_BYTES + 1));
    assert.strictEqual((await validateInput(huge)).error, 'file-too-large');
    const rotated = path.join(dir, 'rotated.jpg');
    await sharp({ create: { width: 100, height: 200, channels: 3, background: 'red' } }).jpeg().withMetadata({ orientation: 6 }).toFile(rotated);
    assert.strictEqual((await createThumbnail(rotated, output)).ok, true);
    assert.strictEqual((await sharp(output).metadata()).orientation, undefined);
    console.log('[marust] thumbnail image boundaries passed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
