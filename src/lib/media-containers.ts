/**
 * Binary raster header inspection and structural container completeness checks
 * for PNG, JPEG, GIF, WebP, and AVIF.
 *
 * Operates purely on already-authorized bytes (never paths or network).
 * Header dimension reading fails open (`undefined` omits `width`/`height`);
 * container completeness fails closed (throws so truncated files are refused
 * before a pixel decoder sees them).
 */

/** A raster format this build can publish. */
export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'avif';

/** Intrinsic pixel size declared by a raster header. */
export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

/** Decoder facts cross-checked by the structural completeness gate. */
export interface ContainerExpectation {
  /** Page count reported by libvips; cross-checked against GIF image descriptors. */
  readonly pages?: number;
}

type ExifOrientation = number | 'malformed' | undefined;

interface PngChunk {
  readonly type: string;
  readonly dataStart: number;
  readonly dataEnd: number;
  readonly next: number;
}

interface IsoBox {
  readonly type: string;
  readonly payload: number;
  readonly end: number;
}

interface AvifExtent {
  readonly method: number;
  readonly offset: number;
  readonly length: number;
}

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function matchesAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function u24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function u32le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function crc32Of(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Whether a value is a positive whole pixel count (shared with `schema.ts`). */
export function isPositiveDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function positiveDimensions(width: number, height: number): ImageDimensions | undefined {
  return isPositiveDimension(width) && isPositiveDimension(height) ? { width, height } : undefined;
}

function failIncomplete(what: string): never {
  throw new Error(`incomplete ${what} container`);
}

/* ------------------------------------------------------------------------- *
 * Format signature detection
 * ------------------------------------------------------------------------- */

/** Identify raster format by magic signature bytes, never by filename extension. */
export function sniffImageFormat(bytes: Uint8Array): ImageFormat | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && matchesAt(bytes, 1, 'PNG')) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (matchesAt(bytes, 0, 'GIF87a') || matchesAt(bytes, 0, 'GIF89a')) return 'gif';
  if (matchesAt(bytes, 0, 'RIFF') && matchesAt(bytes, 8, 'WEBP')) return 'webp';

  if (bytes.length >= 16 && matchesAt(bytes, 4, 'ftyp')) {
    const size = u32be(bytes, 0);
    if (size >= 16 && size <= 256 && size <= bytes.length) {
      for (let offset = 8; offset + 4 <= size; offset += 4) {
        if (matchesAt(bytes, offset, 'avif') || matchesAt(bytes, offset, 'avis')) return 'avif';
      }
    }
  }

  return undefined;
}

/** Cheap UTF-8 head signature selecting Goal 0012's SVG policy path (not a validator). */
export function looksLikeSvg(bytes: Uint8Array): boolean {
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 1024));
  return /<(?:[A-Za-z_][\w.-]*:)?svg(?=[\s/>])/i.test(head);
}

/* ------------------------------------------------------------------------- *
 * Shared container helpers (EXIF, PNG chunks, ISO BMFF)
 * ------------------------------------------------------------------------- */

function exifOrientation(bytes: Uint8Array, start: number, end: number): ExifOrientation {
  if (start + 8 > end) return 'malformed';
  const littleEndian = matchesAt(bytes, start, 'II');
  if (!littleEndian && !matchesAt(bytes, start, 'MM')) return 'malformed';
  const read16 = (offset: number) => (littleEndian ? u16le(bytes, offset) : u16be(bytes, offset));
  const read32 = (offset: number) => (littleEndian ? u32le(bytes, offset) : u32be(bytes, offset));
  if (read16(start + 2) !== 42) return 'malformed';
  const ifdOffset = read32(start + 4);
  if (ifdOffset < 8 || start + ifdOffset + 2 > end) return 'malformed';
  const entryCount = read16(start + ifdOffset);
  const entriesStart = start + ifdOffset + 2;
  if (entriesStart + entryCount * 12 > end) return 'malformed';
  for (let index = 0; index < entryCount; index += 1) {
    const entry = entriesStart + index * 12;
    if (read16(entry) !== 0x0112) continue;
    const type = read16(entry + 2);
    const count = read32(entry + 4);
    if (type !== 3 || count !== 1) return 'malformed';
    return read16(entry + 8);
  }
  return undefined;
}

function pngChunkAt(bytes: Uint8Array, offset: number): PngChunk | undefined {
  if (offset + 8 > bytes.length) return undefined;
  const length = u32be(bytes, offset);
  const type = fourcc(bytes, offset + 4);
  const dataStart = offset + 8;
  const dataEnd = dataStart + length;
  return { type, dataStart, dataEnd, next: dataEnd + 4 };
}

function isoBoxAt(bytes: Uint8Array, offset: number, end: number): IsoBox | undefined {
  if (offset + 8 > end) return undefined;
  let size = u32be(bytes, offset);
  const type = fourcc(bytes, offset + 4);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return undefined;
    size = u32be(bytes, offset + 8) * 2 ** 32 + u32be(bytes, offset + 12);
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < header || !Number.isSafeInteger(size) || offset + size > end) return undefined;
  return { type, payload: offset + header, end: offset + size };
}

function isoBoxes(bytes: Uint8Array, start: number, end: number): IsoBox[] | undefined {
  const boxes: IsoBox[] = [];
  let offset = start;
  while (offset < end) {
    const box = isoBoxAt(bytes, offset, end);
    if (box === undefined) return undefined;
    boxes.push(box);
    offset = box.end;
  }
  return boxes;
}

function avifMetaChildren(bytes: Uint8Array, meta: IsoBox): IsoBox[] | undefined {
  if (meta.payload + 4 > meta.end || bytes[meta.payload] !== 0) return undefined;
  if (bytes[meta.payload + 1] !== 0 || bytes[meta.payload + 2] !== 0 || bytes[meta.payload + 3] !== 0) {
    return undefined;
  }
  return isoBoxes(bytes, meta.payload + 4, meta.end);
}

function avifPrimaryItemFromChildren(bytes: Uint8Array, children: readonly IsoBox[]): number | undefined {
  const pitms = children.filter((box) => box.type === 'pitm');
  if (pitms.length !== 1) return undefined;
  const pitm = pitms[0]!;
  if (pitm.payload + 4 > pitm.end) return undefined;
  if (bytes[pitm.payload + 1] !== 0 || bytes[pitm.payload + 2] !== 0 || bytes[pitm.payload + 3] !== 0) {
    return undefined;
  }
  const version = bytes[pitm.payload]!;
  let primaryItem: number;
  if (version === 0) {
    if (pitm.payload + 6 !== pitm.end) return undefined;
    primaryItem = u16be(bytes, pitm.payload + 4);
  } else if (version === 1) {
    if (pitm.payload + 8 !== pitm.end) return undefined;
    primaryItem = u32be(bytes, pitm.payload + 4);
  } else {
    return undefined;
  }
  return primaryItem === 0 ? undefined : primaryItem;
}

/* ------------------------------------------------------------------------- *
 * Intrinsic dimensions & PNG feature probes
 * ------------------------------------------------------------------------- */

function pngDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 33 || !matchesAt(bytes, 12, 'IHDR')) return undefined;
  if (u32be(bytes, 8) !== 13) return undefined;
  const dimensions = positiveDimensions(u32be(bytes, 16), u32be(bytes, 20));
  if (dimensions === undefined) return undefined;

  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const chunk = pngChunkAt(bytes, offset);
    if (chunk === undefined) break;
    if (chunk.dataEnd > bytes.length) {
      return chunk.type === 'eXIf' ? undefined : dimensions;
    }
    if (chunk.type === 'eXIf') {
      const tiffStart = matchesAt(bytes, chunk.dataStart, 'Exif\0\0') ? chunk.dataStart + 6 : chunk.dataStart;
      const orientation = exifOrientation(bytes, tiffStart, chunk.dataEnd);
      // Non-1 or unreadable EXIF orientation may rotate/mirror the displayed image; omit dimensions rather than reserving a transposed box.
      if (orientation === 'malformed' || (orientation !== undefined && orientation !== 1)) return undefined;
    }
    if (chunk.type === 'IEND') break;
    offset = chunk.next;
  }
  return dimensions;
}

/** Structural `acTL` detection for APNG (sharp does not report APNG `pages`). */
export function isAnimatedPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8 || bytes[0] !== 0x89 || !matchesAt(bytes, 1, 'PNG')) return false;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const chunk = pngChunkAt(bytes, offset);
    if (chunk === undefined || chunk.dataEnd > bytes.length) return false;
    if (chunk.type === 'acTL') return true;
    if (chunk.type === 'IDAT' || chunk.type === 'IEND') return false;
    offset = chunk.next;
  }
  return false;
}

/** Whether an 8-bit PNG's colour model is preserved faithfully by lossless WebP. */
export function pngCanUseLosslessWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 26 || bytes[0] !== 0x89 || !matchesAt(bytes, 1, 'PNG')) return false;
  if (u32be(bytes, 8) !== 13 || !matchesAt(bytes, 12, 'IHDR')) return false;
  if (bytes[24] !== 8) return false;
  return [0, 2, 3, 4, 6].includes(bytes[25]!);
}

function jpegDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  let offset = 2;
  let dimensions: ImageDimensions | undefined;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xda) return dimensions;
    if (offset + 2 > bytes.length) return undefined;
    const length = u16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) return undefined;
    const payloadStart = offset + 2;
    const payloadEnd = offset + length;
    if (marker === 0xe1 && payloadStart + 6 <= payloadEnd && matchesAt(bytes, payloadStart, 'Exif\0\0')) {
      const orientation = exifOrientation(bytes, payloadStart + 6, payloadEnd);
      // Omit dimensions when EXIF orientation != 1 or malformed (displayed pixels may be transposed).
      if (orientation === 'malformed' || (orientation !== undefined && orientation !== 1)) return undefined;
    }
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame && dimensions === undefined) {
      if (length < 7) return undefined;
      if (bytes[offset + 2] === 0) return undefined;
      dimensions = positiveDimensions(u16be(bytes, offset + 5), u16be(bytes, offset + 3));
      if (dimensions === undefined) return undefined;
    }
    offset += length;
  }
  return dimensions;
}

function gifDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 10) return undefined;
  return positiveDimensions(u16le(bytes, 6), u16le(bytes, 8));
}

function webpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 20) return undefined;
  let offset = 12;
  let dimensions: ImageDimensions | undefined;
  while (offset + 8 <= bytes.length) {
    const type = fourcc(bytes, offset);
    const size = u32le(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) return undefined;
    if (type === 'EXIF') {
      const tiffStart = matchesAt(bytes, dataStart, 'Exif\0\0') ? dataStart + 6 : dataStart;
      const orientation = exifOrientation(bytes, tiffStart, dataEnd);
      // Omit dimensions when EXIF orientation != 1 or malformed.
      if (orientation === 'malformed' || (orientation !== undefined && orientation !== 1)) return undefined;
    } else if (dimensions === undefined && type === 'VP8X') {
      if (size < 10) return undefined;
      dimensions = positiveDimensions(u24le(bytes, dataStart + 4) + 1, u24le(bytes, dataStart + 7) + 1);
      if (dimensions === undefined) return undefined;
    } else if (dimensions === undefined && type === 'VP8L') {
      if (size < 5 || bytes[dataStart] !== 0x2f) return undefined;
      const packed = u32le(bytes, dataStart + 1);
      dimensions = positiveDimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
      if (dimensions === undefined) return undefined;
    } else if (dimensions === undefined && type === 'VP8 ') {
      if (size < 10 || !matchesAt(bytes, dataStart + 3, '\x9d\x01\x2a')) return undefined;
      dimensions = positiveDimensions(u16le(bytes, dataStart + 6) & 0x3fff, u16le(bytes, dataStart + 8) & 0x3fff);
      if (dimensions === undefined) return undefined;
    }
    offset = dataEnd + (size & 1);
  }
  return dimensions;
}

function avifDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  // Resolve `ispe` via `pitm` -> `ipma` -> `ipco` (never the first `ispe`, which may belong to a thumbnail); veto if `irot`/`imir` applies.
  const top = isoBoxes(bytes, 0, bytes.length);
  if (top === undefined) return undefined;
  const metaBoxes = top.filter((box) => box.type === 'meta');
  if (metaBoxes.length !== 1) return undefined;
  const metaChildren = avifMetaChildren(bytes, metaBoxes[0]!);
  if (metaChildren === undefined) return undefined;

  const primaryItem = avifPrimaryItemFromChildren(bytes, metaChildren);
  if (primaryItem === undefined) return undefined;

  const iprps = metaChildren.filter((box) => box.type === 'iprp');
  if (iprps.length !== 1) return undefined;
  const iprpChildren = isoBoxes(bytes, iprps[0]!.payload, iprps[0]!.end);
  if (iprpChildren === undefined) return undefined;

  const ipcos = iprpChildren.filter((box) => box.type === 'ipco');
  const ipmas = iprpChildren.filter((box) => box.type === 'ipma');
  if (ipcos.length !== 1 || ipmas.length !== 1) return undefined;
  const properties = isoBoxes(bytes, ipcos[0]!.payload, ipcos[0]!.end);
  if (properties === undefined) return undefined;

  const ipma = ipmas[0]!;
  if (ipma.payload + 4 > ipma.end) return undefined;
  const ipmaVersion = bytes[ipma.payload]!;
  const ipmaFlags =
    (bytes[ipma.payload + 1]! << 16) |
    (bytes[ipma.payload + 2]! << 8) |
    bytes[ipma.payload + 3]!;
  if (ipmaVersion > 1 || (ipmaFlags & ~1) !== 0) return undefined;
  let offset = ipma.payload + 4;
  if (offset + 4 > ipma.end) return undefined;
  const entryCount = u32be(bytes, offset);
  offset += 4;
  const itemIdWidth = ipmaVersion === 0 ? 2 : 4;
  const associationWidth = (ipmaFlags & 1) === 0 ? 1 : 2;
  let primaryAssociations: number[] | undefined;
  let primarySeen = false;
  const indices: number[] = [];

  for (let entry = 0; entry < entryCount; entry += 1) {
    if (offset + itemIdWidth > ipma.end) return undefined;
    const itemId = itemIdWidth === 2 ? u16be(bytes, offset) : u32be(bytes, offset);
    offset += itemIdWidth;
    if (offset + 1 > ipma.end) return undefined;
    const associationCount = bytes[offset]!;
    offset += 1;
    if (offset + associationCount * associationWidth > ipma.end) return undefined;

    const associations: number[] = [];
    for (let association = 0; association < associationCount; association += 1) {
      const raw = associationWidth === 2 ? u16be(bytes, offset) : bytes[offset]!;
      offset += associationWidth;
      const index = associationWidth === 2 ? raw & 0x7fff : raw & 0x7f;
      associations.push(index);
      indices.push(index);
    }

    if (itemId === primaryItem) {
      if (primarySeen) return undefined;
      primarySeen = true;
      primaryAssociations = associations;
    }
  }

  if (offset !== ipma.end || primaryAssociations === undefined) return undefined;
  if (indices.some((index) => index > properties.length)) return undefined;

  let ispe: IsoBox | undefined;
  let transformed = false;
  for (const index of primaryAssociations) {
    if (index === 0) continue;
    const property = properties[index - 1]!;
    if (property.type === 'irot' || property.type === 'imir') {
      transformed = true;
    } else if (property.type === 'ispe') {
      if (ispe !== undefined) return undefined;
      ispe = property;
    }
  }

  if (transformed || ispe === undefined) return undefined;
  if (ispe.payload + 12 > ispe.end || bytes[ispe.payload] !== 0) return undefined;
  return positiveDimensions(u32be(bytes, ispe.payload + 4), u32be(bytes, ispe.payload + 8));
}

/** Read intrinsic pixel dimensions from the container header (`undefined` on malformed/transformed headers). */
export function imageDimensions(bytes: Uint8Array, format: ImageFormat): ImageDimensions | undefined {
  switch (format) {
    case 'png':
      return pngDimensions(bytes);
    case 'jpeg':
      return jpegDimensions(bytes);
    case 'gif':
      return gifDimensions(bytes);
    case 'webp':
      return webpDimensions(bytes);
    case 'avif':
      return avifDimensions(bytes);
  }
}

/* ------------------------------------------------------------------------- *
 * Structural container completeness gate
 * ------------------------------------------------------------------------- */

function pngComplete(bytes: Uint8Array): void {
  if (bytes.length < 8 || bytes[0] !== 0x89 || !matchesAt(bytes, 1, 'PNG')) failIncomplete('PNG');
  let offset = 8;
  let first = true;
  while (offset < bytes.length) {
    const chunk = pngChunkAt(bytes, offset);
    if (chunk === undefined || chunk.dataEnd > bytes.length || chunk.next > bytes.length) {
      failIncomplete('PNG chunk');
    }
    if (first && (chunk.type !== 'IHDR' || chunk.dataEnd - chunk.dataStart !== 13)) {
      failIncomplete('PNG header');
    }
    first = false;
    if (crc32Of(bytes, offset + 4, chunk.dataEnd) !== u32be(bytes, chunk.dataEnd)) {
      failIncomplete('PNG chunk CRC');
    }
    if (chunk.type === 'IEND') {
      if (chunk.dataEnd !== chunk.dataStart) failIncomplete('PNG IEND');
      if (chunk.next !== bytes.length) failIncomplete('PNG trailing');
      return;
    }
    offset = chunk.next;
  }
  failIncomplete('PNG without IEND');
}

function gifComplete(bytes: Uint8Array, expectedPages: number | undefined): void {
  if (bytes.length < 13) failIncomplete('GIF header');
  if (!matchesAt(bytes, 0, 'GIF87a') && !matchesAt(bytes, 0, 'GIF89a')) failIncomplete('GIF signature');
  const packed = bytes[10]!;
  let offset = 13;
  if ((packed & 0x80) !== 0) offset += 3 * (1 << ((packed & 0x07) + 1));
  if (offset > bytes.length) failIncomplete('GIF colour table');

  let descriptors = 0;
  while (offset < bytes.length) {
    const block = bytes[offset++]!;
    if (block === 0x3b) {
      // Tolerate zero-padding after the trailer; refuse non-zero trailing bytes and cross-check descriptor count against libvips pages.
      for (let index = offset; index < bytes.length; index += 1) {
        if (bytes[index] !== 0) failIncomplete('GIF after trailer');
      }
      if (descriptors === 0) failIncomplete('GIF without image');
      if (expectedPages !== undefined && descriptors !== expectedPages) {
        failIncomplete('GIF frame stream');
      }
      return;
    }
    if (block === 0x00) continue;
    if (block === 0x21) {
      if (offset >= bytes.length) failIncomplete('GIF extension');
      offset += 1;
      while (true) {
        if (offset >= bytes.length) failIncomplete('GIF extension data');
        const length = bytes[offset++]!;
        if (length === 0) break;
        if (offset + length > bytes.length) failIncomplete('GIF extension data');
        offset += length;
      }
      continue;
    }
    if (block !== 0x2c) failIncomplete('GIF block');
    if (offset + 9 > bytes.length) failIncomplete('GIF image descriptor');
    const localPacked = bytes[offset + 8]!;
    offset += 9;
    if ((localPacked & 0x80) !== 0) offset += 3 * (1 << ((localPacked & 0x07) + 1));
    if (offset > bytes.length) failIncomplete('GIF local colour table');
    if (offset >= bytes.length) failIncomplete('GIF image data');
    offset += 1;
    while (true) {
      if (offset >= bytes.length) failIncomplete('GIF image data');
      const length = bytes[offset++]!;
      if (length === 0) break;
      if (offset + length > bytes.length) failIncomplete('GIF image data');
      offset += length;
    }
    descriptors += 1;
  }
  failIncomplete('GIF without trailer');
}

function jpegComplete(bytes: Uint8Array): void {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) failIncomplete('JPEG header');
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) failIncomplete('JPEG marker');
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) failIncomplete('JPEG marker');
    const marker = bytes[offset++]!;
    if (marker === 0xd9) {
      if (offset !== bytes.length) failIncomplete('JPEG trailing');
      return;
    }
    if (marker === 0x00 || marker === 0xd8) failIncomplete('JPEG marker');
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) failIncomplete('JPEG segment');
    const length = u16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) failIncomplete('JPEG segment');
    if (marker === 0xda) {
      offset += length;
      let nextSegment = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let after = offset + 1;
        while (after < bytes.length && bytes[after] === 0xff) after += 1;
        if (after >= bytes.length) failIncomplete('JPEG scan');
        const next = bytes[after]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          offset = after + 1;
          continue;
        }
        if (next === 0xd9) {
          if (after + 1 !== bytes.length) failIncomplete('JPEG trailing');
          return;
        }
        // Resume at the 0xFF prefix for progressive multi-scan JPEGs.
        offset = after - 1;
        nextSegment = true;
        break;
      }
      if (!nextSegment) failIncomplete('JPEG without EOI');
      continue;
    }
    offset += length;
  }
  failIncomplete('JPEG without EOI');
}

function webpComplete(bytes: Uint8Array): void {
  if (bytes.length < 12 || !matchesAt(bytes, 0, 'RIFF') || !matchesAt(bytes, 8, 'WEBP')) {
    failIncomplete('WebP header');
  }
  if (u32le(bytes, 4) + 8 !== bytes.length) failIncomplete('WebP RIFF size');
  let offset = 12;
  let image = false;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) failIncomplete('WebP chunk');
    const type = fourcc(bytes, offset);
    const size = u32le(bytes, offset + 4);
    const dataEnd = offset + 8 + size;
    const next = dataEnd + (size & 1);
    if (dataEnd > bytes.length || next > bytes.length) failIncomplete('WebP chunk');
    if (type === 'VP8 ' || type === 'VP8L' || type === 'VP8X') image = true;
    offset = next;
  }
  if (offset !== bytes.length || !image) failIncomplete('WebP image chunk');
}

function avifPrimaryExtents(bytes: Uint8Array, metaChildren: readonly IsoBox[], primary: number): AvifExtent[] | undefined {
  const ilocs = metaChildren.filter((box) => box.type === 'iloc');
  if (ilocs.length !== 1) return undefined;
  const iloc = ilocs[0]!;
  if (iloc.payload + 6 > iloc.end) return undefined;
  const version = bytes[iloc.payload]!;
  if (version > 2) return undefined;
  const offsetSize = bytes[iloc.payload + 4]! >>> 4;
  const lengthSize = bytes[iloc.payload + 4]! & 0x0f;
  const baseSize = bytes[iloc.payload + 5]! >>> 4;
  const indexSize = version === 0 ? 0 : bytes[iloc.payload + 5]! & 0x0f;
  if (offsetSize > 8 || lengthSize > 8 || baseSize > 8 || indexSize > 8) return undefined;

  let cursor = iloc.payload + 6;
  const take = (width: number): number | undefined => {
    if (width === 0) return 0;
    if (cursor + width > iloc.end) return undefined;
    let value = 0;
    for (let index = 0; index < width; index += 1) value = value * 256 + bytes[cursor++]!;
    return Number.isSafeInteger(value) ? value : undefined;
  };
  const countWidth = version === 2 ? 4 : 2;
  if (cursor + countWidth > iloc.end) return undefined;
  const itemCount = countWidth === 2 ? u16be(bytes, cursor) : u32be(bytes, cursor);
  cursor += countWidth;
  const itemIdWidth = version === 2 ? 4 : 2;
  const found: AvifExtent[] = [];

  for (let item = 0; item < itemCount; item += 1) {
    if (cursor + itemIdWidth > iloc.end) return undefined;
    const itemId = itemIdWidth === 2 ? u16be(bytes, cursor) : u32be(bytes, cursor);
    cursor += itemIdWidth;
    let method = 0;
    if (version !== 0) {
      if (cursor + 2 > iloc.end) return undefined;
      method = u16be(bytes, cursor) & 0x0f;
      cursor += 2;
    }
    if (cursor + 2 > iloc.end) return undefined;
    const dataReferenceIndex = u16be(bytes, cursor);
    cursor += 2;
    if (itemId === primary && dataReferenceIndex !== 0) return undefined;
    const base = take(baseSize);
    if (base === undefined || cursor + 2 > iloc.end) return undefined;
    const extentCount = u16be(bytes, cursor);
    cursor += 2;
    for (let extent = 0; extent < extentCount; extent += 1) {
      if (version !== 0 && indexSize > 0) {
        if (cursor + indexSize > iloc.end) return undefined;
        cursor += indexSize;
      }
      const relative = take(offsetSize);
      const length = take(lengthSize);
      if (relative === undefined || length === undefined) return undefined;
      if (!Number.isSafeInteger(base + relative)) return undefined;
      if (itemId === primary) found.push({ method, offset: base + relative, length });
    }
  }
  if (cursor !== iloc.end) return undefined;
  return found;
}

function avifComplete(bytes: Uint8Array): void {
  const top = isoBoxes(bytes, 0, bytes.length);
  if (top === undefined) failIncomplete('AVIF box stream');
  const metas = top.filter((box) => box.type === 'meta');
  if (metas.length !== 1) failIncomplete('AVIF meta box');
  const meta = metas[0]!;
  if (meta.payload + 4 > meta.end || bytes[meta.payload] !== 0) failIncomplete('AVIF meta header');
  if (bytes[meta.payload + 1] !== 0 || bytes[meta.payload + 2] !== 0 || bytes[meta.payload + 3] !== 0) {
    failIncomplete('AVIF meta header');
  }
  const metaChildren = isoBoxes(bytes, meta.payload + 4, meta.end);
  if (metaChildren === undefined) failIncomplete('AVIF meta children');
  const primary = avifPrimaryItemFromChildren(bytes, metaChildren);
  if (primary === undefined) failIncomplete('AVIF primary item');
  const mdats = top.filter((box) => box.type === 'mdat');
  const idats = metaChildren.filter((box) => box.type === 'idat');
  const extents = avifPrimaryExtents(bytes, metaChildren, primary);
  if (extents === undefined || extents.length === 0) failIncomplete('AVIF item location');
  for (const extent of extents) {
    if (extent.method !== 0 && extent.method !== 1) failIncomplete('AVIF item location method');
    const inside =
      extent.method === 0
        ? mdats.some(
            (mdat) =>
              extent.offset >= mdat.payload &&
              extent.offset + extent.length <= mdat.end &&
              Number.isSafeInteger(extent.offset + extent.length),
          )
        : idats.some((idat) => {
            const start = idat.payload + extent.offset;
            return (
              start >= idat.payload &&
              start + extent.length <= idat.end &&
              Number.isSafeInteger(start + extent.length)
            );
          });
    if (!inside) failIncomplete(extent.method === 0 ? 'AVIF mdat' : 'AVIF idat');
  }
}

/** Refuse a structurally incomplete raster container before decoding or encoding. */
export function assertCompleteContainer(
  format: ImageFormat,
  bytes: Uint8Array,
  expectation: ContainerExpectation = {},
): void {
  switch (format) {
    case 'png':
      pngComplete(bytes);
      return;
    case 'jpeg':
      jpegComplete(bytes);
      return;
    case 'gif':
      gifComplete(bytes, expectation.pages);
      return;
    case 'webp':
      webpComplete(bytes);
      return;
    case 'avif':
      avifComplete(bytes);
      return;
  }
}
