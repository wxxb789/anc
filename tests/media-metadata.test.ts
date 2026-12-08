/**
 * Goal 0014: a published raster keeps its container and loses its metadata.
 *
 * Every source here carries a real metadata structure produced by an encoder,
 * not a marker pasted into an unrelated byte range: EXIF through sharp's own
 * writer, XMP through the container's text channel. The positive control — the
 * source contains the marker before the strip — is asserted in every row, so a
 * fixture that drifted cannot make the absence assertion pass vacuously.
 *
 * The passthrough rows are the point. A JPEG whose WebP candidate loses and a
 * PNG whose lossless candidate loses are exactly the files that used to publish
 * their source bytes unchanged, EXIF and all.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import sharp from 'sharp';

import { prepareImage } from '../src/lib/media-codec.ts';
import {
  EXIF_MARKER,
  XMP_MARKER,
  orientedAnimatedWebp,
  taggedFixture,
  taggedLargerCandidateJpeg,
  taggedPassthroughPng,
} from './support/metadata.ts';

test('every passthrough container publishes without EXIF or XMP markers', async () => {
  const rows = [
    { format: 'jpeg' as const, source: await taggedLargerCandidateJpeg(), width: 64, height: 64 },
    { format: 'png' as const, source: await taggedPassthroughPng(), width: 16, height: 16 },
    { format: 'webp' as const, source: await taggedFixture('webp'), width: 64, height: 48 },
    { format: 'avif' as const, source: await taggedFixture('avif'), width: 64, height: 48 },
  ];

  for (const row of rows) {
    assert.ok(row.source.includes(Buffer.from(EXIF_MARKER)), `${row.format}: the fixture has no EXIF marker`);
    if (row.format === 'jpeg' || row.format === 'png') {
      assert.ok(row.source.includes(Buffer.from(XMP_MARKER)), `${row.format}: the fixture has no XMP marker`);
    }

    const result = await prepareImage(row.source, row.format);
    assert.ok(result.ok, `${row.format}: a valid image was refused (${result.ok ? '' : result.reason})`);
    const image = result.image;
    assert.equal(image.transcoded, false, `${row.format}: the passthrough row transcoded`);
    assert.equal(image.format, row.format, `${row.format}: the container changed`);
    assert.deepEqual(image.dimensions, { width: row.width, height: row.height }, `${row.format}: dimensions changed`);

    assert.ok(
      !image.bytes.includes(Buffer.from(EXIF_MARKER)),
      `${row.format}: the published bytes still contain the EXIF marker`,
    );
    if (row.format === 'jpeg' || row.format === 'png') {
      assert.ok(
        !image.bytes.includes(Buffer.from(XMP_MARKER)),
        `${row.format}: the published bytes still contain the XMP marker`,
      );
    }

    const metadata = await sharp(image.bytes).metadata();
    assert.equal(metadata.exif, undefined, `${row.format}: sharp still reads an EXIF block`);
    assert.equal(metadata.xmp, undefined, `${row.format}: sharp still reads an XMP block`);
    assert.equal(metadata.orientation, undefined, `${row.format}: a rotation tag survived the strip`);
    assert.equal(metadata.width, row.width, `${row.format}: the emitted width changed`);
    assert.equal(metadata.height, row.height, `${row.format}: the emitted height changed`);
  }
});

test('an oriented animated WebP is refused rather than transposed or unrotated', async () => {
  const source = await orientedAnimatedWebp(6);
  assert.ok((await sharp(source, { animated: true }).metadata()).pages! > 1, 'the fixture is no longer animated');
  assert.ok(source.includes(Buffer.from('Exif')), 'the fixture carries no EXIF chunk');

  const result = await prepareImage(source, 'webp');
  assert.equal(result.ok, false, 'an oriented animation was published');
  assert.equal(result.ok ? undefined : result.reason, 'corrupt');
});

test('an unoriented animated WebP keeps every frame and timing while its EXIF is removed', async () => {
  const source = await orientedAnimatedWebp(1);
  const before = await sharp(source, { animated: true }).metadata();
  assert.ok((before.pages ?? 1) > 1, 'the fixture is no longer animated');

  const result = await prepareImage(source, 'webp');
  assert.ok(result.ok, 'a valid animation was refused');
  const image = result.image;
  assert.ok(image.bytes.includes(Buffer.from('Exif')) === false, 'the EXIF chunk survived');
  const after = await sharp(image.bytes, { animated: true }).metadata();
  assert.equal(after.pages, before.pages, 'the frame count changed');
  assert.deepEqual(after.delay, before.delay, 'frame timing changed');
  assert.equal(after.loop, before.loop, 'the loop count changed');
});

