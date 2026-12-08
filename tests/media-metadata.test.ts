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
import { assertCompleteContainer } from '../src/lib/media.ts';
import { stripContainerMetadata } from '../src/lib/media-metadata.ts';
import {
  EXIF_MARKER,
  XMP_MARKER,
  orientedAnimatedWebp,
  orientedSixteenBitPng,
  taggedFixture,
  taggedLargerCandidateJpeg,
  taggedPassthroughPng,
} from './support/metadata.ts';
import { GIF_ANIMATED, JPEG } from './support/media.ts';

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


/**
 * A JPEG may carry metadata segments after its first scan.
 *
 * The first SOS does not make everything to EOI entropy-coded data: progressive
 * files have more scans, and any file may place an APPn/COM segment between one
 * scan and the next. Returning at the first SOS was measured to publish an
 * injected APP13 unchanged.
 */
test('a JPEG metadata segment after a scan is removed, not copied through', () => {
  const source = Buffer.from(JPEG);
  const payload = Buffer.concat([Buffer.from('Photoshop 3.0\0', 'latin1'), Buffer.from(XMP_MARKER)]);
  const segment = Buffer.alloc(4);
  segment[0] = 0xff;
  segment[1] = 0xed;
  segment.writeUInt16BE(payload.length + 2, 2);
  const injected = Buffer.concat([source.subarray(0, source.length - 2), segment, payload, source.subarray(source.length - 2)]);

  assert.ok(injected.includes(Buffer.from(XMP_MARKER)), 'the fixture did not plant the marker');
  assert.doesNotThrow(() => assertCompleteContainer('jpeg', injected), 'the fixture is not a complete JPEG');

  const stripped = stripContainerMetadata(injected, 'jpeg');
  assert.ok(stripped !== undefined, 'the stripper refused a valid JPEG');
  assert.ok(!stripped.bytes.includes(Buffer.from(XMP_MARKER)), 'an APP13 after SOS survived the strip');
  assert.doesNotThrow(() => assertCompleteContainer('jpeg', stripped.bytes));
});

/**
 * Rewrite a version-0 AVIF's `iloc` to version 1 with method 0.
 *
 * Version 1/2 entries carry a construction-method field *and* the
 * data_reference_index; a parser that consumes only one of them misreads every
 * following field. The rewrite inserts the method field and shifts the absolute
 * extents by the four bytes the meta box grows.
 */
function versionedAvif(bytes: Buffer): Buffer {
  interface Box {
    type: string;
    start: number;
    size: number;
    payload: number;
    end: number;
  }
  const boxes = (start: number, end: number): Box[] => {
    const found: Box[] = [];
    let offset = start;
    while (offset + 8 <= end) {
      let size = bytes.readUInt32BE(offset);
      const type = bytes.toString('latin1', offset + 4, offset + 8);
      let header = 8;
      if (size === 1) {
        size = Number(bytes.readBigUInt64BE(offset + 8));
        header = 16;
      }
      found.push({ type, start: offset, size, payload: offset + header, end: offset + size });
      offset += size;
    }
    assert.equal(offset, end, 'the AVIF fixture has a malformed box sequence');
    return found;
  };

  const top = boxes(0, bytes.length);
  const meta = top.find((box) => box.type === 'meta');
  assert.ok(meta, 'the AVIF fixture has no meta box');
  const children = boxes(meta.payload + 4, meta.end);
  const iloc = children.find((box) => box.type === 'iloc');
  assert.ok(iloc, 'the AVIF fixture has no iloc box');
  assert.equal(bytes[iloc.payload], 0, 'the fixture iloc is not version 0');
  const offsetSize = bytes[iloc.payload + 4]! >>> 4;
  const lengthSize = bytes[iloc.payload + 4]! & 0x0f;
  const baseSize = bytes[iloc.payload + 5]! >>> 4;
  assert.equal(offsetSize, 4);
  assert.equal(lengthSize, 4);
  assert.equal(baseSize, 4);
  const count = bytes.readUInt16BE(iloc.payload + 6);
  assert.ok(count > 1, 'the fixture has no metadata item');

  const entries: Buffer[] = [];
  let cursor = iloc.payload + 8;
  for (let index = 0; index < count; index += 1) {
    const id = bytes.subarray(cursor, cursor + 2);
    cursor += 2;
    const dataReference = bytes.subarray(cursor, cursor + 2);
    cursor += 2;
    const base = bytes.subarray(cursor, cursor + 4);
    cursor += 4;
    const extentCount = bytes.readUInt16BE(cursor);
    cursor += 2;
    const extents: Buffer[] = [];
    for (let extent = 0; extent < extentCount; extent += 1) {
      const raw = Buffer.from(bytes.subarray(cursor, cursor + 8));
      raw.writeUInt32BE(raw.readUInt32BE(0) + 4, 0);
      extents.push(raw);
      cursor += 8;
    }
    const extentCountBytes = Buffer.alloc(2);
    extentCountBytes.writeUInt16BE(extentCount, 0);
    const extentBlock = Buffer.concat([extentCountBytes, ...extents]);
    entries.push(Buffer.concat([Buffer.from(id), Buffer.from([0, 0]), Buffer.from(dataReference), Buffer.from(base), extentBlock]));
  }
  assert.equal(cursor, iloc.end, 'the fixture iloc did not parse to its box end');

  const newIlocPayload = Buffer.concat([
    Buffer.from([1, 0, 0, 0]),
    bytes.subarray(iloc.payload + 4, iloc.payload + 8),
    ...entries,
  ]);
  const newIloc = Buffer.alloc(8 + newIlocPayload.length);
  newIloc.writeUInt32BE(newIloc.length, 0);
  newIloc.write('iloc', 4, 'latin1');
  newIlocPayload.copy(newIloc, 8);

  const newChildren = children.map((child) =>
    child.type === 'iloc' ? newIloc : bytes.subarray(child.start, child.end),
  );
  const newMetaPayload = Buffer.concat([bytes.subarray(meta.payload, meta.payload + 4), ...newChildren]);
  const newMeta = Buffer.alloc(8 + newMetaPayload.length);
  newMeta.writeUInt32BE(newMeta.length, 0);
  newMeta.write('meta', 4, 'latin1');
  newMetaPayload.copy(newMeta, 8);
  return Buffer.concat([bytes.subarray(0, meta.start), newMeta, bytes.subarray(meta.end)]);
}

test('a version-1 AVIF iloc with a metadata item is parsed and stripped', async () => {
  const source = versionedAvif(await taggedFixture('avif'));
  assert.ok(source.includes(Buffer.from(EXIF_MARKER)), 'the versioned fixture lost its marker');
  assert.doesNotThrow(() => assertCompleteContainer('avif', source));

  const stripped = stripContainerMetadata(source, 'avif');
  assert.ok(stripped !== undefined, 'a valid version-1 iloc AVIF was refused');
  assert.ok(!stripped.bytes.includes(Buffer.from(EXIF_MARKER)), 'the EXIF item survived the v1 iloc strip');
  assert.doesNotThrow(() => assertCompleteContainer('avif', stripped.bytes));
  const metadata = await sharp(stripped.bytes).metadata();
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.width, 64);
  assert.equal(metadata.height, 48);
});

test('an indexed PNG keeps its tRNS transparency through the strip', async () => {
  const source = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } })
    .png({ palette: true, colours: 2 })
    .toBuffer();
  assert.ok(source.includes(Buffer.from('tRNS')), 'the fixture has no tRNS chunk');
  const stripped = stripContainerMetadata(source, 'png');
  assert.ok(stripped !== undefined);
  assert.ok(stripped.bytes.includes(Buffer.from('tRNS')), 'the strip deleted the transparency chunk');
  const before = await sharp(source).ensureAlpha().raw().toBuffer();
  const after = await sharp(stripped.bytes).ensureAlpha().raw().toBuffer();
  assert.deepEqual(after, before, 'transparency values changed');
});

test('a JPEG keeps its Adobe APP14 colour transform and drops APP13/COM', () => {
  const source = Buffer.from(JPEG);
  const adobePayload = Buffer.concat([Buffer.from('Adobe', 'latin1'), Buffer.alloc(7)]);
  const app14 = Buffer.alloc(4);
  app14[0] = 0xff;
  app14[1] = 0xee;
  app14.writeUInt16BE(adobePayload.length + 2, 2);
  const iptcPayload = Buffer.concat([Buffer.from('Photoshop 3.0\0', 'latin1'), Buffer.from(XMP_MARKER)]);
  const app13 = Buffer.alloc(4);
  app13[0] = 0xff;
  app13[1] = 0xed;
  app13.writeUInt16BE(iptcPayload.length + 2, 2);
  const comPayload = Buffer.from(XMP_MARKER);
  const com = Buffer.alloc(4);
  com[0] = 0xff;
  com[1] = 0xfe;
  com.writeUInt16BE(comPayload.length + 2, 2);
  const injected = Buffer.concat([
    source.subarray(0, source.length - 2),
    app14,
    adobePayload,
    app13,
    iptcPayload,
    com,
    comPayload,
    source.subarray(source.length - 2),
  ]);
  assert.doesNotThrow(() => assertCompleteContainer('jpeg', injected));
  const stripped = stripContainerMetadata(injected, 'jpeg');
  assert.ok(stripped !== undefined);
  assert.ok(!stripped.bytes.includes(Buffer.from(XMP_MARKER)), 'APP13 or COM survived');
  assert.ok(stripped.bytes.includes(Buffer.from('Adobe')), 'the APP14 Adobe colour marker was removed');
});

test('a passthrough JPEG keeps its ICC profile', async () => {
  const source = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 0, g: 255, b: 0 } } })
    .withIccProfile('p3', { attach: true })
    .withMetadata({ exif: { IFD0: { Copyright: EXIF_MARKER } } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const icc = (await sharp(source).metadata()).icc;
  assert.ok(icc !== undefined && icc.length > 0, 'the fixture carries no ICC profile');
  const stripped = stripContainerMetadata(source, 'jpeg');
  assert.ok(stripped !== undefined);
  assert.deepEqual((await sharp(stripped.bytes).metadata()).icc, icc, 'the ICC profile changed or disappeared');
});

test('a GIF comment extension is removed without touching the frames', async () => {
  const source = Buffer.from(GIF_ANIMATED);
  const comment = Buffer.concat([
    Buffer.from([0x21, 0xfe, XMP_MARKER.length]),
    Buffer.from(XMP_MARKER),
    Buffer.from([0x00]),
  ]);
  const injected = Buffer.concat([source.subarray(0, source.length - 1), comment, source.subarray(source.length - 1)]);
  assert.ok(injected.includes(Buffer.from(XMP_MARKER)), 'the fixture did not carry the comment');
  const stripped = stripContainerMetadata(injected, 'gif');
  assert.ok(stripped !== undefined);
  assert.ok(!stripped.bytes.includes(Buffer.from(XMP_MARKER)), 'the comment survived');
  const before = await sharp(source, { animated: true }).metadata();
  const after = await sharp(stripped.bytes, { animated: true }).metadata();
  assert.equal(after.pages, before.pages);
  assert.deepEqual(after.delay, before.delay);

  const padded = Buffer.concat([injected, Buffer.alloc(8)]);
  const fromPadded = stripContainerMetadata(padded, 'gif');
  assert.ok(fromPadded !== undefined, 'zero padding after the GIF trailer was refused');
  assert.ok(!fromPadded.bytes.includes(Buffer.from(XMP_MARKER)));
});

test('an oriented 16-bit PNG is rotated upright and stays 16-bit', async () => {
  const source = await orientedSixteenBitPng(6);
  assert.equal((await sharp(source).metadata()).depth, 'ushort', 'the fixture is not 16-bit');
  const result = await prepareImage(source, 'png');
  assert.ok(result.ok, `an oriented 16-bit PNG was refused: ${result.ok ? '' : result.reason}`);
  assert.equal(result.image.format, 'png');
  const metadata = await sharp(result.image.bytes).metadata();
  assert.equal(metadata.depth, 'ushort', 'the re-encode reduced the image to 8-bit');
  assert.deepEqual(result.image.dimensions, { width: 8, height: 16 });
  assert.ok(!result.image.bytes.includes(Buffer.from(EXIF_MARKER)), 'the text marker survived');
});

test('an oriented 16-bit PNG with alpha keeps its alpha channel', async () => {
  const source = await orientedSixteenBitPng(6, true);
  const sourceMetadata = await sharp(source).metadata();
  assert.equal(sourceMetadata.depth, 'ushort', 'the fixture is not 16-bit');
  assert.equal(sourceMetadata.hasAlpha, true, 'the fixture has no alpha channel');
  const result = await prepareImage(source, 'png');
  assert.ok(result.ok, `an oriented 16-bit alpha PNG was refused: ${result.ok ? '' : result.reason}`);
  const metadata = await sharp(result.image.bytes).metadata();
  assert.equal(metadata.depth, 'ushort', 'the re-encode reduced the image to 8-bit');
  assert.equal(metadata.hasAlpha, true, 'the re-encode dropped the alpha channel');
});

test('a PNG eXIf chunk is read and removed, not only tEXt', async () => {
  const source = await taggedFixture('png');
  assert.ok(source.includes(Buffer.from('eXIf')), 'the fixture has no eXIf chunk');
  assert.ok(source.includes(Buffer.from(EXIF_MARKER)), 'the fixture has no EXIF marker');
  const stripped = stripContainerMetadata(source, 'png');
  assert.ok(stripped !== undefined);
  assert.ok(!stripped.bytes.includes(Buffer.from(EXIF_MARKER)), 'the eXIf content survived');
  assert.ok(!stripped.bytes.includes(Buffer.from('eXIf')), 'the eXIf chunk survived');
});

test('a container the walker cannot parse fails closed', () => {
  const truncated = Buffer.from(JPEG).subarray(0, 40);
  assert.equal(stripContainerMetadata(truncated, 'jpeg'), undefined);
  const bogus = Buffer.from('not a PNG at all');
  assert.equal(stripContainerMetadata(bogus, 'png'), undefined);
});
