/**
 * Publication of an already-qualified artifact's images to an S3-compatible
 * bucket (Cloudflare R2, AWS S3, OSS, COS, B2, MinIO, Garage).
 *
 * Only `anc build --release --media <r2|s3>` reaches this module. Ordinary
 * builds import neither this file nor `aws4fetch`.
 */

import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatForExtension, imageMimeType, parseAssetUrl } from '../src/lib/media.ts';
import type { MediaConfig } from './load-config.ts';
import {
  MEDIA_PUBLISH_LIMITS,
  publishObjects,
  resolveMediaCredentials,
  type MediaCredentials,
  type MediaPublishLimits,
  type StorageObject,
} from './media-client.ts';
import { BuildFailure } from './write-report.ts';

export { MEDIA_PUBLISH_LIMITS, resolveMediaCredentials, type MediaCredentials, type MediaPublishLimits };

export interface PublishableAsset {
  readonly url: string;
}

export interface MediaPublishInput {
  readonly assets: readonly PublishableAsset[];
  readonly assetDirectory: string;
  readonly config: MediaConfig;
  readonly credentials: MediaCredentials;
}

export interface MediaPublishResult {
  readonly referenced: number;
  readonly uploaded: number;
  readonly reused: number;
  readonly verified: number;
  readonly bytesUploaded: number;
}

async function planObjects(
  input: MediaPublishInput,
  limits: MediaPublishLimits,
): Promise<StorageObject[]> {
  const planned: StorageObject[] = [];
  const seen = new Set<string>();
  for (const asset of [...input.assets].sort((left, right) => (left.url < right.url ? -1 : left.url > right.url ? 1 : 0))) {
    if (seen.has(asset.url)) continue;
    seen.add(asset.url);
    const parsed = parseAssetUrl(asset.url);
    if (parsed === undefined) {
      throw new BuildFailure(
        'media-asset-url',
        'a declared image asset is not a canonical /_assets/<sha256>-<name> path',
        `artifact asset URL was ${JSON.stringify(asset.url)}`,
      );
    }
    const format = formatForExtension(parsed.fileName.slice(parsed.fileName.lastIndexOf('.')));
    if (format === undefined) {
      throw new BuildFailure(
        'media-asset-url',
        'a declared image asset has an extension no published image format names',
        `artifact asset URL was ${JSON.stringify(asset.url)}`,
      );
    }

    const staged = join(input.assetDirectory, `${parsed.digest}-${parsed.fileName}`);
    let info;
    try {
      info = await lstat(staged);
    } catch {
      throw new BuildFailure(
        'media-asset-staged',
        'a declared image asset is missing from the private staging directory',
        `absent staged file for ${asset.url}`,
      );
    }
    if (!info.isFile()) {
      throw new BuildFailure(
        'media-asset-staged',
        'a declared image asset is not a regular file in the private staging directory',
        `not a regular file: staged entry for ${asset.url}`,
      );
    }

    const bytes = (await readFile(staged)) as Buffer<ArrayBuffer>;
    if (bytes.length === 0) {
      throw new BuildFailure(
        'media-asset-staged',
        'a declared image asset is empty in the private staging directory',
        `empty staged file for ${asset.url}`,
      );
    }
    if (bytes.length > limits.maxObjectBytes) {
      throw new BuildFailure(
        'media-asset-too-large',
        'a declared image asset exceeds the validated image size budget',
        `${asset.url}: ${bytes.length} bytes, budget ${limits.maxObjectBytes}`,
      );
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== parsed.digest) {
      throw new BuildFailure(
        'media-asset-staged',
        'a declared image asset does not hash to the digest its content address names',
        `${asset.url}: expected ${parsed.digest}, found ${digest}`,
      );
    }

    planned.push({
      path: asset.url,
      publicUrl: `${input.config.publicBaseUrl}${asset.url}`,
      digest,
      mime: imageMimeType(format),
      bytes,
    });
  }
  return planned;
}

/** Publish every declared asset and verify what the public domain serves. */
export async function publishMedia(
  input: MediaPublishInput,
  limits: MediaPublishLimits = MEDIA_PUBLISH_LIMITS,
): Promise<MediaPublishResult> {
  const objects = await planObjects(input, limits);
  if (objects.length === 0) {
    return { referenced: 0, uploaded: 0, reused: 0, verified: 0, bytesUploaded: 0 };
  }

  const published = await publishObjects(input.config, input.credentials, objects, limits);
  let uploaded = 0;
  let reused = 0;
  let bytesUploaded = 0;
  for (const result of published) {
    if (result.status === 'uploaded') {
      uploaded += 1;
      bytesUploaded += result.object.bytes.length;
    } else {
      reused += 1;
    }
  }
  return {
    referenced: objects.length,
    uploaded,
    reused,
    verified: objects.length,
    bytesUploaded,
  };
}
