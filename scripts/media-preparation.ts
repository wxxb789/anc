/**
 * The shared local-media preparation pipeline for the build and `anc media upload`.
 *
 * Native codecs are imported only when an image actually reaches this module, so
 * a site with no local image still never loads `sharp`.
 */

import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  assetFileName,
  assetUrlFor,
  imageMimeType,
  looksLikeSvg,
  sniffImageFormat,
  type ImageDimensions,
  type ImageFormat,
  type MediaFailureReason,
} from '../src/lib/media.ts';
import type { MediaLimits, PrepareResult, PreparedImage } from '../src/lib/media-codec.ts';
import type { SvgRenderLimits } from '../src/lib/svg-render.ts';

/** The source-byte budget shared with `MEDIA_LIMITS.maxSourceBytes`. */
export const MEDIA_SOURCE_BYTE_LIMIT = 32 * 1024 * 1024;

/** One prepared local image and its canonical public identity. */
export interface PreparedLocalMedia {
  readonly bytes: Buffer;
  readonly format: ImageFormat;
  readonly digest: string;
  readonly url: string;
  readonly mime: string;
  readonly dimensions?: ImageDimensions;
  readonly displayDimensions?: ImageDimensions;
}

export type LocalMediaResult =
  | { readonly ok: true; readonly media: PreparedLocalMedia }
  | { readonly ok: false; readonly reason: MediaFailureReason; readonly detail?: string };

export interface LocalMediaOptions {
  readonly limits?: MediaLimits;
  readonly svgLimits?: SvgRenderLimits;
}

/**
 * Validate, strip metadata, encode, and content-address one local image.
 *
 * @param bytes The exact bytes the caller authorized; never re-read from a path.
 * @param sourceName The source basename used only for the decorative URL suffix.
 */
export async function prepareLocalMedia(
  bytes: Buffer,
  sourceName: string,
  options: LocalMediaOptions = {},
): Promise<LocalMediaResult> {
  if (bytes.length > MEDIA_SOURCE_BYTE_LIMIT) return { ok: false, reason: 'too-large' };

  const format = sniffImageFormat(bytes);
  const svg = format === undefined && looksLikeSvg(bytes);

  let prepared: PrepareResult;
  if (svg) {
    const { prepareSvg } = await import('../src/lib/svg-render.ts');
    prepared = await prepareSvg(bytes, options.svgLimits);
  } else if (format !== undefined) {
    const { prepareImage } = await import('../src/lib/media-codec.ts');
    prepared = await prepareImage(bytes, format, options.limits);
  } else {
    return { ok: false, reason: 'unsupported' };
  }

  if (!prepared.ok) {
    return {
      ok: false,
      reason: prepared.reason,
      ...(prepared.detail === undefined ? {} : { detail: prepared.detail }),
    };
  }
  return { ok: true, media: identityOf(prepared.image, sourceName) };
}

/** Attach the content-addressed URL to prepared bytes. */
function identityOf(image: PreparedImage, sourceName: string): PreparedLocalMedia {
  const digest = createHash('sha256').update(image.bytes).digest('hex');
  return {
    bytes: image.bytes,
    format: image.format,
    digest,
    url: assetUrlFor(digest, assetFileName(basename(sourceName), image.format)),
    mime: imageMimeType(image.format),
    ...(image.dimensions === undefined ? {} : { dimensions: image.dimensions }),
    ...(image.displayDimensions === undefined ? {} : { displayDimensions: image.displayDimensions }),
  };
}
