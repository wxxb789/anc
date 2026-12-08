/**
 * Container-level metadata removal for published raster bytes.
 *
 * Goal 0014's privacy rule: an image that keeps its original container must not
 * keep the camera's EXIF, GPS, XMP, or IPTC payloads. Re-encoding everything
 * would satisfy that by accident while changing pixels and inflating
 * already-compressed files; parsing the four containers lets the build remove
 * exactly the metadata chunks and leave the bitstream untouched.
 *
 * | Container | Removed | Kept |
 * | --- | --- | --- |
 * | JPEG | `APP1` (Exif/XMP), `APP13` (IPTC), `COM`, every unknown `APPn` | `APP0` (JFIF), `APP2` ICC, `APP14` (Adobe), all image segments |
 * | PNG | `eXIf`, `tEXt`, `zTXt`, `iTXt`, `tIME`, unknown ancillary chunks | `iCCP` and the colour chunks, `acTL`/`fcTL`/`fdAT`, every critical chunk |
 * | WebP | `EXIF`, `XMP ` chunks; the VP8X flags that advertise them | `ICCP`, `ANIM`/`ANMF`, the image bitstreams |
 * | AVIF | `Exif`/XMP items, their `iloc` extents and `iref` edges | `colr`, `irot`/`imir`, the primary item and every coded frame |
 *
 * **No re-encode happens here.** A container rewrite cannot change a pixel, so
 * orientation that lives only in EXIF is handled by the caller (`media-codec`)
 * — it re-encodes an oriented still so the displayed pixels survive metadata
 * removal, and refuses an oriented animation rather than silently transposing
 * it. AVIF's orientation is `irot`/`imir`, which is kept for exactly that
 * reason: it is a transform property, not metadata about the camera.
 *
 * Every parser **fails closed**: `undefined` means the bytes did not have the
 * structure this module knows how to rewrite, and the caller must refuse to
 * publish rather than fall back to the source bytes. The structural
 * completeness gate in `media.ts` has already accepted the container; this is a
 * second, narrower walk whose purpose is removal, not validation.
 */

import type { ImageFormat } from './media.ts';

/** The bytes to publish after metadata removal. */
export interface StrippedContainer {
  readonly bytes: Buffer;
  /** Whether a metadata structure was actually removed. */
  readonly changed: boolean;
}

/**
 * Whether a WebP bitstream is the lossless `VP8L` form.
 *
 * Used by the orientation re-encode: a lossless diagram must not be silently
 * turned into a lossy one just because it carried an orientation tag.
 */
export function isLosslessWebp(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF') return false;
  if (bytes.toString('latin1', 8, 12) !== 'WEBP') return false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (type === 'VP8L') return true;
    if (type === 'VP8 ') return false;
    offset += 8 + size + (size & 1);
  }
  return false;
}

/**
 * Remove camera/location metadata from one already-authorized container.
 *
 * @returns the rewritten bytes, or `undefined` when the container cannot be
 *   parsed safely. Returning the input unchanged is never a fallback.
 */
export function stripContainerMetadata(bytes: Buffer, format: ImageFormat): StrippedContainer | undefined {
  switch (format) {
    case 'jpeg':
      return stripJpeg(bytes);
    case 'png':
      return stripPng(bytes);
    case 'webp':
      return stripWebp(bytes);
    case 'avif':
      return stripAvif(bytes);
    case 'gif':
      return stripGif(bytes);
  }
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

/** Whether a JPEG APP2 segment is an ICC profile, the one APP2 kept. */
function isIccProfile(payload: Buffer): boolean {
  return payload.length >= 14 && payload.toString('latin1', 0, 12) === 'ICC_PROFILE\0';
}

/** Whether an APP14 payload is the Adobe colour-transform marker. */
function isAdobeMarker(payload: Buffer): boolean {
  return payload.length >= 12 && payload.toString('latin1', 0, 5) === 'Adobe';
}

/** Whether a marker is an application segment or a comment. */
function isMetadataMarker(marker: number): boolean {
  return (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
}

function stripJpeg(bytes: Buffer): StrippedContainer | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const parts: Buffer[] = [bytes.subarray(0, 2)];
  let changed = false;
  let offset = 2;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    let markerOffset = offset + 1;
    while (markerOffset < bytes.length && bytes[markerOffset] === 0xff) markerOffset += 1;
    if (markerOffset >= bytes.length) return undefined;
    const marker = bytes[markerOffset]!;

    // Standalone markers: TEM and RSTn. A second SOI mid-stream is not a
    // container this walker understands.
    if (marker === 0xd8) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(offset, markerOffset + 1));
      offset = markerOffset + 1;
      continue;
    }
    // EOI must be the final marker; trailing bytes are not copied through.
    if (marker === 0xd9) {
      if (markerOffset + 1 !== bytes.length) return undefined;
      parts.push(bytes.subarray(offset));
      return { bytes: Buffer.concat(parts), changed };
    }
    if (markerOffset + 3 > bytes.length) return undefined;
    const length = bytes.readUInt16BE(markerOffset + 1);
    if (length < 2 || markerOffset + 1 + length > bytes.length) return undefined;
    const segmentEnd = markerOffset + 1 + length;
    const segment = bytes.subarray(offset, segmentEnd);

    // Start of scan: copy the scan header, then walk entropy-coded data to the
    // next real marker. A JPEG may carry additional APPn/COM segments between
    // scans (progressive files) or after the last scan before EOI; treating the
    // first SOS as "everything to EOI is entropy data" would let those through.
    if (marker === 0xda) {
      parts.push(segment);
      offset = segmentEnd;
      const scanStart = offset;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) next += 1;
        if (next >= bytes.length) return undefined;
        const following = bytes[next]!;
        // `FF00` is a stuffed data byte; `FFD0`–`FFD7` are restart markers.
        if (following === 0x00 || (following >= 0xd0 && following <= 0xd7)) {
          offset = next + 1;
          continue;
        }
        parts.push(bytes.subarray(scanStart, offset));
        break;
      }
      if (offset >= bytes.length) return undefined;
      continue;
    }

    if (isMetadataMarker(marker)) {
      const payload = bytes.subarray(markerOffset + 3, segmentEnd);
      const keep =
        (marker === 0xe2 && isIccProfile(payload)) || (marker === 0xee && isAdobeMarker(payload));
      if (!keep) changed = true;
      if (keep) parts.push(segment);
    } else {
      parts.push(segment);
    }
    offset = segmentEnd;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

/** Ancillary PNG chunks that carry display semantics rather than author data. */
const PNG_KEEP_ANCILLARY: Readonly<Record<string, true>> = {
  iCCP: true,
  sRGB: true,
  gAMA: true,
  cHRM: true,
  sBIT: true,
  pHYs: true,
  bKGD: true,
  tRNS: true,
  cICP: true,
  mDCv: true,
  cLLi: true,
  acTL: true,
  fcTL: true,
  fdAT: true,
  oFFs: true,
};

function stripPng(bytes: Buffer): StrippedContainer | undefined {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(signature)) return undefined;
  const parts: Buffer[] = [bytes.subarray(0, 8)];
  let changed = false;
  let offset = 8;
  let ended = false;

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return undefined;
    const end = offset + 12 + length;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset, end);
    const ancillary = (bytes[offset + 4]! & 0x20) !== 0;
    const keep = !ancillary || PNG_KEEP_ANCILLARY[type] === true;
    if (keep) parts.push(chunk);
    else changed = true;
    offset = end;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended || offset !== bytes.length) return undefined;
  return { bytes: Buffer.concat(parts), changed };
}

// ---------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------

function stripWebp(bytes: Buffer): StrippedContainer | undefined {
  if (bytes.length < 12) return undefined;
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') {
    return undefined;
  }
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return undefined;

  const chunks: Buffer[] = [];
  let changed = false;
  let hasImage = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size & 1);
    if (end > bytes.length) return undefined;
    if (type === 'VP8 ' || type === 'VP8L' || type === 'ANMF') hasImage = true;
    let chunk = bytes.subarray(offset, end);
    if (type === 'EXIF' || type === 'XMP ') {
      changed = true;
    } else if (type === 'VP8X') {
      if (size !== 10) return undefined;
      // Clear the EXIF (0x08) and XMP (0x04) flags alongside the chunks. A
      // VP8X whose only reason to exist was metadata advertises nothing once
      // those bits are clear; drop it rather than emit a zero-flag extended
      // header beside a plain VP8/VP8L bitstream.
      const copy = Buffer.from(chunk);
      copy[8] = copy[8]! & ~0x0c;
      if (copy[8] !== chunk[8]) {
        changed = true;
        if (copy[8] === 0) {
          offset = end;
          continue;
        }
      }
      chunk = copy;
      chunks.push(chunk);
    } else {
      chunks.push(chunk);
    }
    offset = end;
  }
  // libwebp pads the file itself to an even length beyond the chunk padding;
  // those trailing zero bytes are not a chunk. Preserve them rather than
  // refusing a container the decoder accepts.
  if (!hasImage) return undefined;
  const tail = bytes.subarray(offset);
  if (tail.some((byte) => byte !== 0)) return undefined;

  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks, tail]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return { bytes: Buffer.concat([header, body]), changed };
}

// ---------------------------------------------------------------------------
// GIF
// ---------------------------------------------------------------------------

function stripGif(bytes: Buffer): StrippedContainer | undefined {
  if (bytes.length < 13 || bytes.toString('latin1', 0, 3) !== 'GIF') return undefined;
  const parts: Buffer[] = [bytes.subarray(0, 13)];
  let changed = false;
  let offset = 13;
  const flags = bytes[10]!;
  if (flags & 0x80) {
    const tableSize = 3 * 2 ** ((flags & 0x07) + 1);
    if (offset + tableSize > bytes.length) return undefined;
    parts.push(bytes.subarray(offset, offset + tableSize));
    offset += tableSize;
  }

  const blockEnd = (start: number): number | undefined => {
    let cursor = start;
    while (cursor < bytes.length) {
      const size = bytes[cursor]!;
      cursor += 1 + size;
      if (size === 0) return cursor;
    }
    return undefined;
  };

  while (offset < bytes.length) {
    const introducer = bytes[offset]!;
    if (introducer === 0x3b) {
      // `gifComplete` accepts zero padding after the trailer; keep the trailer
      // and drop the padding, and still reject any other trailing byte.
      if (bytes.subarray(offset + 1).some((byte) => byte !== 0)) return undefined;
      parts.push(bytes.subarray(offset, offset + 1));
      offset = bytes.length;
      break;
    }
    if (introducer === 0x00) {
      // Inter-block padding, accepted by `gifComplete` and legal in the wild.
      parts.push(bytes.subarray(offset, offset + 1));
      offset += 1;
      continue;
    }
    if (introducer === 0x21) {
      if (offset + 2 > bytes.length) return undefined;
      const label = bytes[offset + 1]!;
      const end = blockEnd(offset + 2);
      if (end === undefined) return undefined;
      const isComment = label === 0xfe;
      const isXmp =
        label === 0xff &&
        bytes.length >= offset + 14 &&
        bytes[offset + 2] === 0x0b &&
        bytes.toString('latin1', offset + 3, offset + 14) === 'XMP DataXMP';
      if (isComment || isXmp) changed = true;
      else parts.push(bytes.subarray(offset, end));
      offset = end;
      continue;
    }
    if (introducer === 0x2c) {
      if (offset + 10 > bytes.length) return undefined;
      const imageFlags = bytes[offset + 9]!;
      // 10-byte descriptor, the optional local colour table, then one byte of
      // LZW minimum code size before the data sub-blocks.
      let end = offset + 11;
      if (imageFlags & 0x80) end += 3 * 2 ** ((imageFlags & 0x07) + 1);
      const dataEnd = blockEnd(end);
      if (dataEnd === undefined) return undefined;
      end = dataEnd;
      // `blockEnd` returns after the zero-length terminator; LZW data is one or
      // more sub-blocks, all of which it consumed.
      if (end > bytes.length) return undefined;
      parts.push(bytes.subarray(offset, end));
      offset = end;
      continue;
    }
    return undefined;
  }
  if (offset !== bytes.length) return undefined;
  return { bytes: Buffer.concat(parts), changed };
}

// ---------------------------------------------------------------------------
// AVIF / ISO BMFF
// ---------------------------------------------------------------------------

interface IsoBox {
  readonly type: string;
  readonly start: number;
  readonly size: number;
  readonly header: number;
  readonly payload: number;
  readonly end: number;
}

function u16be(bytes: Buffer, offset: number): number {
  return bytes.readUInt16BE(offset);
}

function u32be(bytes: Buffer, offset: number): number {
  return bytes.readUInt32BE(offset);
}

function isoBoxes(bytes: Buffer, start: number, end: number): IsoBox[] | undefined {
  const boxes: IsoBox[] = [];
  let offset = start;
  while (offset < end) {
    if (offset + 8 > end) return undefined;
    let size = u32be(bytes, offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return undefined;
      size = Number(bytes.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return undefined;
    boxes.push({ type, start: offset, size, header, payload: offset + header, end: offset + size });
    offset += size;
  }
  if (offset !== end) return undefined;
  return boxes;
}

/** A box header plus payload, with the 64-bit escape only when required. */
function makeBox(type: string, payload: Buffer): Buffer {
  const size = 8 + payload.length;
  const header = Buffer.alloc(8);
  if (size > 0xffffffff) {
    throw new Error('box too large');
  }
  header.writeUInt32BE(size, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

/**
 * Whether an `ipma` property association names one of the removed items.
 *
 * Removing an item from `iinf`/`iloc` while leaving its `ipma` entry produces a
 * dangling item ID. The walker refuses that container instead of emitting one.
 */
function ipmaReferencesRemoved(
  bytes: Buffer,
  children: readonly IsoBox[],
  removed: ReadonlySet<number>,
): boolean | undefined {
  for (const box of children) {
    if (box.type !== 'ipma') continue;
    const { payload, end } = box;
    if (payload + 8 > end) return undefined;
    const version = bytes[payload]!;
    if (version > 1) return undefined;
    const idWidth = version >= 1 ? 4 : 2;
    const associationWidth = version >= 1 ? 2 : 1;
    const count = u32be(bytes, payload + 4);
    let cursor = payload + 8;
    for (let index = 0; index < count; index += 1) {
      if (cursor + idWidth + 1 > end) return undefined;
      const itemId = idWidth === 4 ? u32be(bytes, cursor) : u16be(bytes, cursor);
      cursor += idWidth;
      const associations = bytes[cursor]!;
      cursor += 1 + associations * associationWidth;
      if (cursor > end) return undefined;
      if (removed.has(itemId)) return true;
    }
    if (cursor !== end) return undefined;
  }
  return false;
}

/** One parsed `infe` item declaration. */
interface InfeEntry {
  readonly itemId: number;
  readonly raw: Buffer;
  readonly metadata: boolean;
}

/** One parsed `iloc` item location. */
interface IlocEntry {
  readonly itemId: number;
  readonly raw: Buffer;
  readonly method: number;
  readonly dataReference: number;
  readonly base: number;
  readonly extents: readonly { offset: number; length: number }[];
}

function parseInfe(bytes: Buffer, box: IsoBox): InfeEntry | undefined {
  const { payload, end } = box;
  const version = bytes[payload]!;
  if (version > 3) return undefined;
  const idWidth = version >= 3 ? 4 : 2;
  if (payload + 4 + idWidth + 2 > end) return undefined;
  const itemId = idWidth === 4 ? u32be(bytes, payload + 4) : u16be(bytes, payload + 4);
  // `item_protection_index` follows the item ID in every version.
  let cursor = payload + 4 + idWidth + 2;
  const readCString = (): string | undefined => {
    const zero = bytes.subarray(cursor, end).indexOf(0);
    if (zero === -1) return undefined;
    const value = bytes.toString('latin1', cursor, cursor + zero);
    cursor += zero + 1;
    return value;
  };

  if (version >= 2) {
    if (cursor + 4 > end) return undefined;
    const itemType = bytes.toString('latin1', cursor, cursor + 4);
    cursor += 4;
    const name = readCString();
    if (name === undefined) return undefined;
    // Only the declared type selects metadata: an image item may legitimately
    // carry any name (a primary item called `birdflight` contains `rdf`), so a
    // name is consulted only for a `mime` item. Some writers leave that name
    // empty and carry the content type as a following C-string; a few put the
    // MIME type in the name. Match every field of a `mime` item.
    const contentType = cursor < end ? readCString() : '';
    const trailing = bytes.toString('latin1', Math.min(cursor, end), end);
    return {
      itemId,
      raw: bytes.subarray(box.start, box.end),
      metadata:
        itemType === 'Exif' ||
        (itemType === 'mime' &&
          (/xmp|rdf/i.test(name) ||
            /xmp|rdf/i.test(contentType ?? '') ||
            /xmp|rdf/i.test(trailing))),
    };
  }

  // Version 0/1: item_name then content_type, both NUL-terminated.
  const name = readCString();
  const contentType = readCString();
  if (name === undefined || contentType === undefined) return undefined;
  return {
    itemId,
    raw: bytes.subarray(box.start, box.end),
    metadata:
      /exif|xmp|rdf/i.test(name) || /exif|xmp|rdf/i.test(contentType),
  };
}

/** Parse `iloc` into entries for one file. */
function readIloc(bytes: Buffer, box: IsoBox): IlocEntry[] | undefined {
  const { payload, end } = box;
  if (payload + 6 > end) return undefined;
  const version = bytes[payload]!;
  if (version > 2) return undefined;
  const offsetSize = bytes[payload + 4]! >>> 4;
  const lengthSize = bytes[payload + 4]! & 0x0f;
  const baseSize = bytes[payload + 5]! >>> 4;
  const indexSize = version === 0 ? 0 : bytes[payload + 5]! & 0x0f;
  if ([offsetSize, lengthSize, baseSize, indexSize].some((size) => size > 8)) return undefined;
  const idWidth = version < 2 ? 2 : 4;
  const countWidth = version < 2 ? 2 : 4;
  let cursor = payload + 6;
  if (cursor + countWidth > end) return undefined;
  const count = countWidth === 2 ? u16be(bytes, cursor) : u32be(bytes, cursor);
  cursor += countWidth;

  const entries: IlocEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = cursor;
    if (cursor + idWidth + 2 > end) return undefined;
    const itemId = idWidth === 2 ? u16be(bytes, cursor) : u32be(bytes, cursor);
    cursor += idWidth;
    let method = 0;
    if (version >= 1) {
      const raw = u16be(bytes, cursor);
      method = raw & 0x0f;
      cursor += 2;
    }
    // Every version carries data_reference_index, including v1/v2 where it
    // follows the reserved/construction_method field. Consuming only one of the
    // two misaligns every field that follows.
    if (cursor + 2 > end) return undefined;
    const dataReference = u16be(bytes, cursor);
    cursor += 2;
    if (cursor + baseSize + 2 > end) return undefined;
    let base = 0;
    for (let byte = 0; byte < baseSize; byte += 1) base = base * 256 + bytes[cursor + byte]!;
    cursor += baseSize;
    const extentCount = u16be(bytes, cursor);
    cursor += 2;
    const extents: { offset: number; length: number }[] = [];
    for (let extent = 0; extent < extentCount; extent += 1) {
      if (version >= 1 && indexSize > 0) {
        if (cursor + indexSize > end) return undefined;
        cursor += indexSize;
      }
      if (cursor + offsetSize + lengthSize > end) return undefined;
      let extentOffset = 0;
      for (let byte = 0; byte < offsetSize; byte += 1) {
        extentOffset = extentOffset * 256 + bytes[cursor + byte]!;
      }
      cursor += offsetSize;
      let length = 0;
      for (let byte = 0; byte < lengthSize; byte += 1) length = length * 256 + bytes[cursor + byte]!;
      cursor += lengthSize;
      if (!Number.isSafeInteger(base + extentOffset + length)) return undefined;
      extents.push({ offset: extentOffset, length });
    }
    entries.push({ itemId, raw: bytes.subarray(start, cursor), method, dataReference, base, extents });
  }
  if (cursor !== end) return undefined;
  return entries;
}

function readIref(bytes: Buffer, box: IsoBox, removed: ReadonlySet<number>): Buffer | undefined | false {
  const { payload, end } = box;
  if (payload + 4 > end) return undefined;
  const version = bytes[payload]!;
  const width = version === 0 ? 2 : 4;
  let cursor = payload + 4;
  const kept: Buffer[] = [];
  let changed = false;
  while (cursor < end) {
    if (cursor + 8 > end) return undefined;
    const size = u32be(bytes, cursor);
    if (size < 8 || cursor + size > end) return undefined;
    const entry = bytes.subarray(cursor, cursor + size);
    let position = cursor + 8;
    if (position + width > cursor + size) return undefined;
    const from = width === 2 ? u16be(bytes, position) : u32be(bytes, position);
    position += width;
    if (position + 2 > cursor + size) return undefined;
    const count = u16be(bytes, position);
    position += 2;
    const to: number[] = [];
    for (let index = 0; index < count; index += 1) {
      if (position + width > cursor + size) return undefined;
      to.push(width === 2 ? u16be(bytes, position) : u32be(bytes, position));
      position += width;
    }
    if (position !== cursor + size) return undefined;
    if (removed.has(from)) {
      changed = true;
      cursor += size;
      continue;
    }
    const remaining = to.filter((id) => !removed.has(id));
    if (remaining.length !== to.length) {
      changed = true;
      const rebuilt = Buffer.alloc(8 + width + 2 + remaining.length * width);
      rebuilt.writeUInt32BE(rebuilt.length, 0);
      bytes.copy(rebuilt, 4, cursor + 4, cursor + 8);
      let at = 8;
      if (width === 2) rebuilt.writeUInt16BE(from, at);
      else rebuilt.writeUInt32BE(from, at);
      at += width;
      rebuilt.writeUInt16BE(remaining.length, at);
      at += 2;
      for (const id of remaining) {
        if (width === 2) rebuilt.writeUInt16BE(id, at);
        else rebuilt.writeUInt32BE(id, at);
        at += width;
      }
      kept.push(rebuilt);
    } else {
      kept.push(entry);
    }
    cursor += size;
  }
  if (cursor !== end) return undefined;
  if (!changed) return Buffer.from(bytes.subarray(box.start, box.end));
  if (kept.length === 0) return false; // Drop the box entirely.
  return makeBox('iref', Buffer.concat([bytes.subarray(payload, payload + 4), ...kept]));
}

function stripAvif(bytes: Buffer): StrippedContainer | undefined {
  const top = isoBoxes(bytes, 0, bytes.length);
  if (top === undefined) return undefined;
  const metas = top.filter((box) => box.type === 'meta');
  const mdats = top.filter((box) => box.type === 'mdat');
  if (metas.length !== 1) return undefined;
  const meta = metas[0]!;
  if (meta.payload + 4 > meta.end || bytes[meta.payload] !== 0) return undefined;
  if (bytes[meta.payload + 1] !== 0 || bytes[meta.payload + 2] !== 0 || bytes[meta.payload + 3] !== 0) {
    return undefined;
  }
  const children = isoBoxes(bytes, meta.payload + 4, meta.end);
  if (children === undefined) return undefined;

  const iinfs = children.filter((box) => box.type === 'iinf');
  const ilocs = children.filter((box) => box.type === 'iloc');
  if (iinfs.length !== 1 || ilocs.length !== 1) return undefined;
  const iinf = iinfs[0]!;
  const iloc = ilocs[0]!;

  if (iinf.payload + 6 > iinf.end) return undefined;
  const iinfVersion = bytes[iinf.payload]!;
  const countWidth = iinfVersion === 0 ? 2 : 4;
  const countOffset = iinf.payload + 4;
  if (countOffset + countWidth > iinf.end) return undefined;
  const itemCount = countWidth === 2 ? u16be(bytes, countOffset) : u32be(bytes, countOffset);
  const infes = isoBoxes(bytes, countOffset + countWidth, iinf.end);
  if (infes === undefined || infes.length !== itemCount) return undefined;

  const removed = new Set<number>();
  const keptInfes: Buffer[] = [];
  for (const box of infes) {
    if (box.type !== 'infe') return undefined;
    const entry = parseInfe(bytes, box);
    if (entry === undefined) return undefined;
    if (entry.metadata) removed.add(entry.itemId);
    else keptInfes.push(entry.raw);
  }
  if (removed.size === 0) return { bytes, changed: false };

  const metaChildren = isoBoxes(bytes, meta.payload + 4, meta.end);
  if (metaChildren === undefined) return undefined;
  const pitms = metaChildren.filter((box) => box.type === 'pitm');
  if (pitms.length !== 1 || pitms[0]!.payload + 4 > pitms[0]!.end) return undefined;
  const pitm = pitms[0]!;
  const primary = bytes[pitm.payload]! === 0 ? u16be(bytes, pitm.payload + 4) : u32be(bytes, pitm.payload + 4);
  if (removed.has(primary)) return undefined;
  const ipma = ipmaReferencesRemoved(bytes, metaChildren, removed);
  if (ipma === undefined || ipma) return undefined;

  const newIinfCount = Buffer.alloc(countWidth);
  if (countWidth === 2) newIinfCount.writeUInt16BE(keptInfes.length, 0);
  else newIinfCount.writeUInt32BE(keptInfes.length, 0);
  const newIinf = makeBox(
    'iinf',
    Buffer.concat([bytes.subarray(iinf.payload, iinf.payload + 4), newIinfCount, ...keptInfes]),
  );

  const entries = readIloc(bytes, iloc);
  if (entries === undefined) return undefined;
  const keptIloc: Buffer[] = [];
  const idatChildren = children.filter((box) => box.type === 'idat');
  if (idatChildren.length > 1) return undefined;
  const idatStart = idatChildren[0]?.payload;
  const output = Buffer.from(bytes);
  const keptRanges: { method: number; start: number; end: number }[] = [];
  for (const entry of entries) {
    if (removed.has(entry.itemId) || entry.dataReference !== 0) continue;
    for (const extent of entry.extents) {
      if (extent.length === 0) continue;
      const absolute =
        entry.method === 0
          ? entry.base + extent.offset
          : entry.method === 1 && idatStart !== undefined
            ? idatStart + entry.base + extent.offset
            : undefined;
      if (absolute === undefined) return undefined;
      keptRanges.push({ method: entry.method, start: absolute, end: absolute + extent.length });
    }
  }
  let zeroed = true;
  for (const entry of entries) {
    if (!removed.has(entry.itemId)) {
      keptIloc.push(entry.raw);
      continue;
    }
    if (entry.dataReference !== 0) return undefined;
    for (const extent of entry.extents) {
      if (extent.length === 0) continue;
      const absolute =
        entry.method === 0
          ? entry.base + extent.offset
          : entry.method === 1 && idatStart !== undefined
            ? idatStart + entry.base + extent.offset
            : undefined;
      const inside =
        absolute !== undefined &&
        (entry.method === 0
          ? mdats.some((box) => absolute >= box.payload && absolute + extent.length <= box.end)
          : entry.method === 1 &&
            idatChildren[0] !== undefined &&
            absolute >= idatChildren[0].payload &&
            absolute + extent.length <= idatChildren[0].end);
      const overlapsKept = keptRanges.some(
        (range) => range.method === entry.method && absolute! < range.end && range.start < absolute! + extent.length,
      );
      if (!inside || overlapsKept) {
        zeroed = false;
        break;
      }
      output.fill(0, absolute!, absolute! + extent.length);
    }
    if (!zeroed) break;
  }
  if (!zeroed) return undefined;

  const ilocVersion = bytes[iloc.payload]!;
  const ilocCountWidth = ilocVersion < 2 ? 2 : 4;
  const newIlocCount = Buffer.alloc(ilocCountWidth);
  if (ilocCountWidth === 2) newIlocCount.writeUInt16BE(keptIloc.length, 0);
  else newIlocCount.writeUInt32BE(keptIloc.length, 0);
  const newIloc = makeBox(
    'iloc',
    Buffer.concat([bytes.subarray(iloc.payload, iloc.payload + 6), newIlocCount, ...keptIloc]),
  );

  const replaced: Buffer[] = [];
  for (const child of children) {
    if (child.type === 'iinf') replaced.push(newIinf);
    else if (child.type === 'iloc') replaced.push(newIloc);
    else if (child.type === 'iref') {
      const rebuilt = readIref(bytes, child, removed);
      if (rebuilt === undefined) return undefined;
      if (rebuilt !== false) replaced.push(rebuilt);
    } else {
      // `output` is a copy of the source with the metadata extents zeroed. A
      // method-1 item's bytes live in `meta/idat`, whose position inside the
      // rebuilt meta box can move when `iinf`/`iloc`/`iref` change size, so the
      // child is copied from the zeroed buffer rather than re-zeroed at an old
      // absolute offset afterwards.
      replaced.push(output.subarray(child.start, child.end));
    }
  }

  const newChildrenSize = replaced.reduce((total, child) => total + child.length, 0);
  const oldChildrenSize = children.reduce((total, child) => total + child.size, 0);
  const delta = newChildrenSize - oldChildrenSize;
  if (delta > 0) return undefined;
  const padding = -delta;
  if (padding > 0) {
    if (padding < 8) return undefined;
    replaced.push(makeBox('free', Buffer.alloc(padding - 8)));
  }

  const newMetaPayload = Buffer.concat([
    bytes.subarray(meta.payload, meta.payload + 4),
    ...replaced,
  ]);
  const newMeta = makeBox('meta', newMetaPayload);
  if (newMeta.length !== meta.size) return undefined;

  const result: Buffer[] = [];
  for (const box of top) {
    if (box.start === meta.start) result.push(newMeta);
    else result.push(bytes.subarray(box.start, box.end));
  }
  // Method-0 extents point into `mdat`, whose absolute offset is unchanged
  // because the meta box keeps its size; copy their zeroed bytes across.
  const rebuilt = Buffer.concat(result);
  if (rebuilt.length !== bytes.length) return undefined;
  for (const entry of entries) {
    if (!removed.has(entry.itemId)) continue;
    if (entry.dataReference !== 0) return undefined;
    for (const extent of entry.extents) {
      if (extent.length === 0) continue;
      if (entry.method !== 0) continue;
      const absolute = entry.base + extent.offset;
      if (absolute + extent.length > rebuilt.length) return undefined;
      output.copy(rebuilt, absolute, absolute, absolute + extent.length);
    }
  }
  return { bytes: rebuilt, changed: true };
}
