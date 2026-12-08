/**
 * Per-build media authorization, deduplicated image/SVG preparation, failure
 * reporting, and sibling-directory asset staging.
 *
 * Enforces the publication boundary before reading bytes: excluded or escaping
 * files never open, and native codecs (`sharp`, `svg-render`) are dynamically
 * imported only when an authorized local reference reaches this boundary.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  assetFileName,
  assetUrlFor,
  looksLikeSvg,
  parseAssetUrl,
  resolveImageTarget,
  sniffImageFormat,
  type ImageDimensions,
  type ImageOutcome,
  type ImagePublisher,
  type MediaFailureReason,
} from '../src/lib/media.ts';
import type { PrepareResult } from '../src/lib/media-codec.ts';
import { BuildFailure, bySourceThenLine } from './write-report.ts';
import type { MediaFailureRow } from './resolve-links.ts';

/** Authorization verdict for one non-Markdown file enumerated during discovery. */
export type MediaVerdict = 'available' | 'excluded' | 'escaping';

/** One non-Markdown file recorded by discovery, keyed by NFC-normalised path. */
export interface MediaEntry {
  readonly path: string;
  readonly verdict: MediaVerdict;
}

/** One content-addressed image asset queued for staging beside the artifact. */
export interface AssetEmission {
  readonly url: string;
  readonly path: string;
  readonly digest: string;
  readonly sourceDigest: string;
  readonly bytes: Buffer;
  readonly dimensions?: ImageDimensions;
  readonly displayDimensions?: ImageDimensions;
}

/** Minimal discovery slice required by media publishing and staging. */
export interface MediaDiscoveryContext {
  readonly assetRoot: string;
  readonly media: ReadonlyMap<string, MediaEntry>;
}

/** Public reason labels in summary order; `Record` keeps every reason accounted for. */
const MEDIA_REASON_LABELS: Readonly<Record<MediaFailureReason, string>> = {
  missing: 'missing',
  excluded: 'excluded',
  outside: 'outside the content root',
  unsupported: 'unsupported file type',
  'html-form': 'unsupported HTML image form',
  corrupt: 'corrupt or undecodable',
  'too-large': 'over the size limit',
  timeout: 'exceeded the processing deadline',
  'encode-failed': 'encoder failure',
  'svg-invalid': 'malformed SVG',
  'svg-doctype': 'SVG doctype or entity declaration',
  'svg-xinclude': 'SVG XInclude',
  'svg-script': 'active SVG content',
  'svg-foreign': 'SVG foreign content',
  'svg-unsafe': 'unsupported SVG construct',
  'svg-animation': 'SVG animation',
  'svg-external': 'external SVG reference',
  'svg-data': 'embedded SVG data asset',
  'svg-css': 'unsafe SVG CSS',
  'svg-render': 'SVG rasterizer failure',
  'svg-workload': 'SVG over the work budget',
  'svg-font': 'SVG text with no host font coverage',
  'svg-empty': 'SVG with no visible content',
};

/**
 * Create a per-build image publisher with 3-tier deduplication (by resolved
 * path, by source SHA-256, and by emitted SHA-256).
 */
export function createMediaPublisher(discovery: MediaDiscoveryContext): {
  publisher: ImagePublisher;
  assets: AssetEmission[];
} {
  const byPath = new Map<string, Promise<ImageOutcome>>();
  const bySource = new Map<string, Promise<PrepareResult>>();
  const byEmitted = new Map<string, string>();
  const assets: AssetEmission[] = [];

  const publishLocal = async (resolvedPath: string): Promise<ImageOutcome> => {
    const entry = discovery.media.get(resolvedPath.normalize('NFC'));
    if (entry === undefined) return { kind: 'failed', reason: 'missing' };
    if (entry.verdict === 'excluded') return { kind: 'failed', reason: 'excluded' };
    if (entry.verdict === 'escaping') return { kind: 'failed', reason: 'outside' };

    // Load native sharp codec only when an authorized local reference reaches this boundary.
    const { MEDIA_LIMITS, prepareImage } = await import('../src/lib/media-codec.ts');

    const absolute = join(discovery.assetRoot, entry.path);
    let size: number;
    try {
      size = (await stat(absolute)).size;
    } catch {
      return { kind: 'failed', reason: 'missing' };
    }
    if (size > MEDIA_LIMITS.maxSourceBytes) return { kind: 'failed', reason: 'too-large' };

    let bytes: Buffer;
    try {
      bytes = await readFile(absolute);
    } catch {
      return { kind: 'failed', reason: 'missing' };
    }

    const format = sniffImageFormat(bytes);
    const svg = format === undefined && looksLikeSvg(bytes);

    const sourceDigest = createHash('sha256').update(bytes).digest('hex');
    let prepared = bySource.get(sourceDigest);
    if (prepared === undefined) {
      if (svg) {
        prepared = import('../src/lib/svg-render.ts').then(({ prepareSvg }) => prepareSvg(bytes));
      } else if (format !== undefined) {
        prepared = prepareImage(bytes, format);
      } else {
        return { kind: 'failed', reason: 'unsupported' };
      }
      bySource.set(sourceDigest, prepared);
    }
    const result = await prepared;
    if (!result.ok) {
      return {
        kind: 'failed',
        reason: result.reason,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      };
    }

    const emitted = result.image;
    const digest = createHash('sha256').update(emitted.bytes).digest('hex');
    const existing = byEmitted.get(digest);
    if (existing !== undefined) return { kind: 'published', url: existing };

    const url = assetUrlFor(digest, assetFileName(basename(entry.path), emitted.format));
    byEmitted.set(digest, url);
    assets.push({
      url,
      path: entry.path,
      sourceDigest,
      digest,
      bytes: emitted.bytes,
      ...(emitted.dimensions === undefined ? {} : { dimensions: emitted.dimensions }),
      ...(emitted.displayDimensions === undefined ? {} : { displayDimensions: emitted.displayDimensions }),
    });
    return { kind: 'published', url };
  };

  const publisher: ImagePublisher = {
    publish(request) {
      const resolved = resolveImageTarget(
        request.target,
        request.notePath,
        (key) => discovery.media.get(key)?.path,
        request.isWikilink,
      );
      if (resolved.kind === 'external') return Promise.resolve({ kind: 'external' });
      if (resolved.kind !== 'local') return Promise.resolve({ kind: 'failed', reason: resolved.kind });

      const cached = byPath.get(resolved.path);
      if (cached !== undefined) return cached;
      const outcome = publishLocal(resolved.path);
      byPath.set(resolved.path, outcome);
      return outcome;
    },
  };

  return { publisher, assets };
}

/** Throw a disclosure-safe `BuildFailure` summarizing all unpublishable image references. */
export function failMediaReferences(failures: MediaFailureRow[]): never {
  failures.sort(bySourceThenLine);
  const counts = Object.entries(MEDIA_REASON_LABELS)
    .flatMap(([reason, label]) => {
      const count = failures.filter((row) => row.reason === reason).length;
      return count === 0 ? [] : [`${count} ${label}`];
    })
    .join(', ');
  throw new BuildFailure(
    'image-not-publishable',
    `${failures.length} image reference${failures.length === 1 ? '' : 's'} in published notes ` +
      `cannot be published (${counts}). An image must name a file this build may publish — PNG, JPEG, ` +
      'GIF, WebP, or AVIF, or a self-contained static SVG — inside the content root. The build stops ' +
      'rather than shipping a broken picture.',
    failures
      .map(
        (row) =>
          `${row.source}:${row.line} → ${row.link} (${row.reason}${row.detail === undefined ? '' : `: ${row.detail}`})`,
      )
      .join('\n'),
  );
}

/**
 * Stage emitted image bytes into `<artifact-dir>/assets/`, verifying both
 * source immutability and emitted content-address integrity.
 */
export async function stageAssets(
  discovery: MediaDiscoveryContext,
  destination: string,
  assets: readonly AssetEmission[],
): Promise<void> {
  const directory = join(dirname(destination), 'assets');
  await rm(directory, { recursive: true, force: true });
  if (assets.length === 0) return;
  await mkdir(directory, { recursive: true });
  for (const asset of assets) {
    const parsed = parseAssetUrl(asset.url);
    if (parsed === undefined) {
      throw new Error(`the producer built an asset URL this build cannot parse: ${asset.url}`);
    }
    const source = await readFile(join(discovery.assetRoot, ...asset.path.split('/')));
    const sourceDigest = createHash('sha256').update(source).digest('hex');
    if (sourceDigest !== asset.sourceDigest) {
      throw new BuildFailure(
        'asset-source-changed',
        'a referenced image changed while the build ran, so its content address would name the wrong bytes',
        `${asset.path}: expected ${asset.sourceDigest}, found ${sourceDigest}`,
      );
    }
    const digest = createHash('sha256').update(asset.bytes).digest('hex');
    if (digest !== asset.digest) {
      throw new BuildFailure(
        'asset-emitted-digest',
        'a published image does not hash to the digest its own content address names',
        `${asset.path}: expected ${asset.digest}, found ${digest}`,
      );
    }
    await writeFile(join(directory, `${parsed.digest}-${parsed.fileName}`), asset.bytes);
  }
}
