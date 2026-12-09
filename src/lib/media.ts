/**
 * Producer-owned media contract: canonical raster formats, content-addressed
 * asset URLs, raw-HTML `<img src>` classification, two-tier reference
 * resolution, and publication outcome types.
 *
 * Binary header/container inspection lives in `media-containers.ts` and is
 * re-exported here so existing callers keep one stable media interface.
 */

import type { SvgRefusalReason } from './svg-refusal.ts';
import type { ImageFormat } from './media-containers.ts';

export {
  assertCompleteContainer,
  imageDimensions,
  isAnimatedPng,
  isPositiveDimension,
  looksLikeSvg,
  pngCanUseLosslessWebp,
  sniffImageFormat,
  type ContainerExpectation,
  type ImageDimensions,
  type ImageFormat,
} from './media-containers.ts';

interface ImageFormatInfo {
  readonly extension: string;
  readonly mime: string;
}

const IMAGE_FORMATS: Readonly<Record<ImageFormat, ImageFormatInfo>> = {
  png: { extension: '.png', mime: 'image/png' },
  jpeg: { extension: '.jpg', mime: 'image/jpeg' },
  gif: { extension: '.gif', mime: 'image/gif' },
  webp: { extension: '.webp', mime: 'image/webp' },
  avif: { extension: '.avif', mime: 'image/avif' },
};

/** Canonical published extension for `format`, dot included. */
export function imageExtension(format: ImageFormat): string {
  return IMAGE_FORMATS[format].extension;
}

/** MIME type served for `format`. */
export function imageMimeType(format: ImageFormat): string {
  return IMAGE_FORMATS[format].mime;
}

/** Format named by a canonical published extension, or `undefined`. */
export function formatForExtension(extension: string): ImageFormat | undefined {
  const wanted = extension.toLowerCase();
  for (const [format, info] of Object.entries(IMAGE_FORMATS)) {
    if (info.extension === wanted) return format as ImageFormat;
  }
  return undefined;
}

/** Public directory every emitted image lands in. */
export const ASSET_DIRECTORY = '_assets';

/** Prefix of every published asset URL. */
export const ASSET_URL_PREFIX = `/${ASSET_DIRECTORY}/`;

/** Maximum UTF-8 byte length of the decorative filename suffix in `/_assets/<sha256>-<name>`. */
export const ASSET_NAME_MAX_BYTES = 120;

/** Canonical lowercase SHA-256 hex digest pattern shared with `schema.ts`. */
export const ASSET_DIGEST = /^[0-9a-f]{64}$/;

const ASSET_URL = /^\/_assets\/([0-9a-f]{64})-(.+)$/;
const HAS_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function truncateBytes(text: string, budget: number): string {
  let used = 0;
  let result = '';
  for (const character of text) {
    const size = byteLength(character);
    if (used + size > budget) break;
    used += size;
    result += character;
  }
  return result;
}

/** Deterministic, UTF-8 byte-bounded asset filename derived from a source basename and emitted format. */
export function assetFileName(sourceName: string, format: ImageFormat): string {
  const extension = imageExtension(format);
  const dot = sourceName.lastIndexOf('.');
  const rawStem = dot > 0 ? sourceName.slice(0, dot) : sourceName;
  const cleaned = rawStem
    .replace(/[\p{Cc}\p{Cf}]+/gu, '')
    .replace(/[\\/]+/gu, '_')
    .trim();
  const stem = cleaned === '' || /^\.+$/.test(cleaned) ? 'image' : cleaned;
  const budget = Math.max(1, ASSET_NAME_MAX_BYTES - byteLength(extension));
  return `${truncateBytes(stem, budget)}${extension}`;
}

/** Strict RFC 3986 percent-encoding (`encodeURIComponent` plus `!'()*`). */
function encodeAssetName(name: string): string {
  return encodeURIComponent(name).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function isAssetFileName(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false;
  if (/[\\/]/.test(name) || /[\p{Cc}\p{Cf}]/u.test(name)) return false;
  if (byteLength(name) > ASSET_NAME_MAX_BYTES) return false;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const format = formatForExtension(name.slice(dot));
  return format !== undefined && imageExtension(format) === name.slice(dot);
}

/** Canonical public asset URL `/_assets/<digest>-<encoded-name>`. */
export function assetUrlFor(digest: string, fileName: string): string {
  if (!ASSET_DIGEST.test(digest)) {
    throw new Error(`an asset digest must be 64 lowercase hex characters, got ${JSON.stringify(digest)}`);
  }
  if (!isAssetFileName(fileName)) {
    throw new Error(`not a publishable asset name: ${JSON.stringify(fileName)}`);
  }
  return `${ASSET_URL_PREFIX}${digest}-${encodeAssetName(fileName)}`;
}

/** Parse a canonical published asset URL into its digest and decoded on-disk filename. */
export function parseAssetUrl(url: string): { digest: string; fileName: string } | undefined {
  const match = ASSET_URL.exec(url);
  if (match === null) return undefined;
  const encoded = match[2]!;
  let fileName: string;
  try {
    fileName = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  if (!isAssetFileName(fileName) || encodeAssetName(fileName) !== encoded) return undefined;
  return { digest: match[1]!, fileName };
}

/** Whether `url` starts with `/_assets/`. */
export function isAssetUrl(url: string): boolean {
  return url.startsWith(ASSET_URL_PREFIX);
}

/** Canonical public identity of one decoded storage key (`_assets/<sha256>-<name>`). */
export interface StorageAsset {
  readonly digest: string;
  readonly fileName: string;
  readonly assetPath: string;
  readonly mime: string;
}

/**
 * Canonical public path for a storage key as a bucket listing reports it.
 *
 * A listing returns the key's decoded bytes, so a name that needed any
 * percent-encoding in the URL comes back raw. Re-encoding it here is what keeps
 * one spelling of a public asset address; `undefined` when the key names no
 * publishable asset.
 */
export function parseStorageAssetKey(key: string): StorageAsset | undefined {
  const prefix = `${ASSET_DIRECTORY}/`;
  if (!key.startsWith(prefix)) return undefined;
  const assetPath = `${ASSET_URL_PREFIX}${encodeAssetName(key.slice(prefix.length))}`;
  const parsed = parseAssetUrl(assetPath);
  if (parsed === undefined) return undefined;
  const format = formatForExtension(parsed.fileName.slice(parsed.fileName.lastIndexOf('.')));
  if (format === undefined) return undefined;
  return { ...parsed, assetPath, mime: imageMimeType(format) };
}

/* ------------------------------------------------------------------------- *
 * Raw image sources
 * ------------------------------------------------------------------------- */

const REFUSED_IMAGE_SCHEMES: Readonly<Record<string, true>> = {
  file: true,
  javascript: true,
  vbscript: true,
};

/** Shared classification of a raw `<img src>` across producer and renderer. */
export type ImageSourceClass = 'remote' | 'refused' | 'local';

/**
 * Classify one raw-HTML `<img src>` after stripping `<= U+0020` (matching
 * `sanitize-html`'s URL laundering so producer and renderer never disagree).
 */
export function classifyImageSource(source: string): ImageSourceClass {
  const cleaned = Array.from(source, (character) => (character <= ' ' ? '' : character)).join('');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(cleaned)?.[1]?.toLowerCase();
  const remote = scheme !== undefined || /^[/\\]{2}/.test(cleaned);
  if (!remote) return 'local';
  if (scheme !== undefined && REFUSED_IMAGE_SCHEMES[scheme] === true) return 'refused';
  return 'remote';
}

/* ------------------------------------------------------------------------- *
 * Resolution & publication outcomes
 * ------------------------------------------------------------------------- */

export type ImageTarget =
  | { readonly kind: 'external' }
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'outside' }
  | { readonly kind: 'missing' };

function dirname(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? '' : path.slice(0, cut);
}

function joinRelative(directory: string, reference: string): string | undefined {
  const parts = directory === '' ? [] : directory.split('/');
  for (const segment of reference.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length === 0 ? undefined : parts.join('/');
}

/**
 * Percent-decode each segment of a Markdown image destination exactly once
 * after fragment stripping; refuses any segment decoding to contain `/`.
 */
function decodeReferencePath(path: string): string | undefined {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      decoded = segment;
    }
    if (decoded.includes('/')) return undefined;
    segments.push(decoded);
  }
  return segments.join('/');
}

/**
 * Resolve one image reference against two tiers only: note-relative, then
 * content-root-relative (no basename fallback; explicit `./`/`../` never falls
 * through to the content root).
 */
export function resolveImageTarget(
  reference: string,
  notePath: string,
  locate: (path: string) => string | undefined,
  isWikilink: boolean,
): ImageTarget {
  const written = reference.trim();
  if (written === '') return { kind: 'missing' };

  const cut = written.indexOf('#');
  const authored = cut === -1 ? written : written.slice(0, cut);
  if (authored === '') return { kind: 'external' };

  if (HAS_SCHEME.test(authored) || authored.startsWith('//')) return { kind: 'external' };

  const path = isWikilink ? authored : decodeReferencePath(authored);
  if (path === undefined) return { kind: 'missing' };

  const located = (candidate: string): ImageTarget => {
    const found = locate(candidate.normalize('NFC'));
    return found === undefined ? { kind: 'missing' } : { kind: 'local', path: found };
  };

  if (path.startsWith('/')) {
    const root = joinRelative('', path.replace(/^\/+/, ''));
    return root === undefined ? { kind: 'outside' } : located(root);
  }

  const explicit = path.startsWith('./') || path.startsWith('../');
  const joined = joinRelative(dirname(notePath), path);
  if (joined !== undefined) {
    const near = located(joined);
    if (near.kind === 'local') return near;
  }
  if (explicit) {
    return joined === undefined ? { kind: 'outside' } : { kind: 'missing' };
  }

  const root = joinRelative('', path);
  return root === undefined ? { kind: 'outside' } : located(root);
}

/** Stable failure identifiers for media decode/encode/SVG refusals. */
export type MediaProcessingFailureReason =
  | 'corrupt'
  | 'too-large'
  | 'timeout'
  | 'encode-failed'
  | SvgRefusalReason;

/** Closed set of stable image publication failure identifiers. */
export type MediaFailureReason =
  | 'missing'
  | 'outside'
  | 'excluded'
  | 'unsupported'
  | 'html-form'
  | MediaProcessingFailureReason;

/** Outcome of publishing one image reference. */
export type ImageOutcome =
  | { readonly kind: 'external' }
  | { readonly kind: 'published'; readonly url: string }
  | {
      readonly kind: 'failed';
      readonly reason: MediaFailureReason;
      readonly detail?: string;
    };

/** Injected asset publication boundary used by link traversal. */
export interface ImagePublisher {
  publish(request: {
    readonly notePath: string;
    readonly target: string;
    readonly isWikilink: boolean;
  }): Promise<ImageOutcome>;
}
