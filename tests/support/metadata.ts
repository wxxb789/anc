/**
 * Synthetic camera metadata for Goal 0014's strip gates.
 *
 * The fixtures are generated rather than committed because the property under
 * test is a *marker surviving in a container*, and a marker whose location in
 * the bytes nobody can see is not reviewable. Each helper embeds the same two
 * strings in the format's own metadata channel and asserts nothing about the
 * outcome; the tests own the positive control (the marker is present before the
 * strip) and the measurement (it is absent after).
 */

import { crc32 } from 'node:zlib';
import sharp from 'sharp';

/** A GPS-shaped string planted in EXIF. */
export const EXIF_MARKER = 'ANCGPS-51.5N-0.12E';

/** An author-shaped string planted in XMP/text metadata. */
export const XMP_MARKER = 'ANCXMP-author-camera-model';

/** Insert one JPEG APP1 segment directly after SOI. */
function insertJpegApp1(bytes: Buffer, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = 0xe1;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([bytes.subarray(0, 2), header, payload, bytes.subarray(2)]);
}

/** Insert one PNG chunk after IHDR. */
function insertPngChunk(bytes: Buffer, type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])) >>> 0, 0);
  const chunk = Buffer.concat([length, typeBytes, data, crc]);
  const afterIhdr = 8 + 25;
  return Buffer.concat([bytes.subarray(0, afterIhdr), chunk, bytes.subarray(afterIhdr)]);
}

/** Encode a small opaque raster in the target container. */
async function baseImage(format: 'jpeg' | 'png' | 'webp' | 'avif'): Promise<Buffer> {
  const source = sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } });
  switch (format) {
    case 'jpeg':
      return source.jpeg({ quality: 92 }).toBuffer();
    case 'png':
      return source.png().toBuffer();
    case 'webp':
      return source.webp({ quality: 92 }).toBuffer();
    case 'avif':
      return source.avif({ quality: 70 }).toBuffer();
  }
}

/**
 * A container carrying EXIF and, where the format has a text channel, XMP.
 *
 * AVIF is the exception on XMP: sharp's libheif writer ignores the `xmp`
 * option, so the fixture plants EXIF only. The strip gate still exercises the
 * item-removal path that XMP items share, and the other three formats carry the
 * XMP marker through their own metadata channel.
 */
export async function taggedFixture(format: 'jpeg' | 'png' | 'webp' | 'avif'): Promise<Buffer> {
  const base = await baseImage(format);
  const tagged = await sharp(base)
    .withMetadata({ exif: { IFD0: { Copyright: EXIF_MARKER } } })
    [format]()
    .toBuffer();
  switch (format) {
    case 'jpeg':
      return insertJpegApp1(
        tagged,
        Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(XMP_MARKER)]),
      );
    case 'png':
      return insertPngChunk(tagged, 'tEXt', Buffer.concat([Buffer.from('Description\0'), Buffer.from(XMP_MARKER)]));
    case 'webp':
      // sharp's libwebp writer discards `xmp`, so this format proves the EXIF
      // channel only. JPEG and PNG carry the XMP marker.
      return tagged;
    case 'avif':
      return tagged;
  }
}

/**
 * A JPEG whose WebP candidate is larger than the source, carrying metadata.
 *
 * A structured 64×64 pattern is a real image whose q10 JPEG is much smaller
 * than the WebP candidate (measured 1,276 vs 2,180 bytes). The metadata is
 * added in the same pass, so the source still loses the comparison; the row is
 * asserted before returning.
 */
export async function taggedLargerCandidateJpeg(): Promise<Buffer> {
  const raw = Buffer.alloc(64 * 64 * 3);
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 37 + 11) & 0xff;
  const tagged = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } })
    .withMetadata({ exif: { IFD0: { Copyright: EXIF_MARKER } } })
    .jpeg({ quality: 10, chromaSubsampling: '4:2:0' })
    .toBuffer();
  const candidate = await sharp(tagged).autoOrient().webp({ quality: 80, effort: 4 }).toBuffer();
  if (candidate.length < tagged.length) {
    throw new Error('the tagged JPEG no longer has a larger WebP candidate');
  }
  return insertJpegApp1(
    tagged,
    Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(XMP_MARKER)]),
  );
}

/**
 * A 16-bit PNG: the policy row that publishes the source container unchanged.
 *
 * Lossless WebP is 8-bit, so no candidate is attempted. That is a passthrough
 * row for the same reason a losing candidate is, and it is the shape that can
 * carry metadata while remaining the file the build actually publishes — an
 * 8-bit PNG with metadata grows past its WebP candidate, so it would exercise
 * the transcode path instead.
 */
export async function taggedPassthroughPng(): Promise<Buffer> {
  const raw = Buffer.alloc(16 * 16 * 3 * 2);
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 37 + 11) & 0xff;
  const base = await sharp(raw, { raw: { width: 16, height: 16, channels: 3 } })
    .toColourspace('rgb16')
    .png()
    .toBuffer();
  const withExif = insertPngChunk(base, 'tEXt', Buffer.concat([Buffer.from('GPS\0'), Buffer.from(EXIF_MARKER)]));
  return insertPngChunk(withExif, 'tEXt', Buffer.concat([Buffer.from('Description\0'), Buffer.from(XMP_MARKER)]));
}

/** An animated WebP carrying the given EXIF orientation. */
export async function orientedAnimatedWebp(orientation: number): Promise<Buffer> {
  const frames: Buffer[] = [];
  for (let index = 0; index < 3; index += 1) {
    frames.push(
      await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: index * 80, g: 0, b: 0 } },
      })
        .png()
        .toBuffer(),
    );
  }
  // The encoder writes the metadata chunk in the order libwebp accepts; hand-
  // assembling the RIFF here was measured to produce a file sharp refuses, so
  // the fixture uses the encoder's own output and changes the one EXIF value.
  const animated = await sharp(frames, { join: { animated: true } })
    .withMetadata({ exif: { IFD0: { Copyright: EXIF_MARKER } } })
    .webp()
    .toBuffer();
  const output = Buffer.from(animated);
  let offset = 12;
  let exifStart = -1;
  let exifSize = 0;
  while (offset + 8 <= output.length) {
    const size = output.readUInt32LE(offset + 4);
    if (output.toString('latin1', offset, offset + 4) === 'EXIF') {
      exifStart = offset + 8;
      exifSize = size;
      break;
    }
    offset += 8 + size + (size & 1);
  }
  if (exifStart === -1) throw new Error('the encoder emitted no EXIF chunk');
  const tiff = output.toString('latin1', exifStart, exifStart + 6) === 'Exif\0\0' ? exifStart + 6 : exifStart;
  const little = output.toString('latin1', tiff, tiff + 2) === 'II';
  const readU16 = (at: number) => (little ? output.readUInt16LE(at) : output.readUInt16BE(at));
  const readU32 = (at: number) => (little ? output.readUInt32LE(at) : output.readUInt32BE(at));
  const ifd = tiff + readU32(tiff + 4);
  const entries = readU16(ifd);
  let patched = false;
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > exifStart + exifSize) break;
    if (readU16(entry) !== 0x0112) continue;
    if (little) output.writeUInt16LE(orientation, entry + 8);
    else output.writeUInt16BE(orientation, entry + 8);
    patched = true;
    break;
  }
  if (!patched) throw new Error('the encoder wrote no Orientation tag to patch');
  return output;
}

/** A TIFF block whose IFD0 carries the given orientation. */
function tiffOrientation(orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22);
  return tiff;
}

/** A 16-bit PNG with an `eXIf` orientation and a text marker. */
export async function orientedSixteenBitPng(orientation: number, alpha = false): Promise<Buffer> {
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc(16 * 8 * channels * 2);
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 37 + 11) & 0xff;
  const base = await sharp(raw, { raw: { width: 16, height: 8, channels } })
    .toColourspace('rgb16')
    .png()
    .toBuffer();
  const withExif = insertPngChunk(base, 'eXIf', tiffOrientation(orientation));
  return insertPngChunk(withExif, 'tEXt', Buffer.concat([Buffer.from('GPS\0'), Buffer.from(EXIF_MARKER)]));
}
