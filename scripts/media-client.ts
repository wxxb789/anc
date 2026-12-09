/**
 * The shared S3-compatible request core: SigV4 signing, object URL construction,
 * conditional uploads, bounded reads, public readback verification, and the
 * read-only preflight check used by `anc media upload`, `anc media check`, and
 * `anc build --release --media <r2|s3>`.
 *
 * `aws4fetch` is imported only inside {@link createSigner}, so planning and pull
 * paths never load the signer.
 */

import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { formatForExtension, imageMimeType, parseAssetUrl } from '../src/lib/media.ts';
import type { MediaConfig } from './load-config.ts';
import { BuildFailure } from './write-report.ts';

export interface MediaCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface MediaPublishLimits {
  readonly concurrency: number;
  readonly attempts: number;
  readonly requestTimeoutMs: number;
  readonly retryDelayMs: number;
  readonly maxObjectBytes: number;
}

export const MEDIA_PUBLISH_LIMITS: MediaPublishLimits = Object.freeze({
  concurrency: 4,
  attempts: 3,
  requestTimeoutMs: 30_000,
  retryDelayMs: 250,
  maxObjectBytes: 32 * 1024 * 1024,
});

/** The bytes and public identity of one object. */
export interface StorageObject {
  readonly path: string;
  readonly publicUrl: string;
  readonly digest: string;
  readonly mime: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface PublishedObject {
  readonly object: StorageObject;
  readonly status: 'uploaded' | 'reused';
}

export interface MediaCheckResult {
  readonly ok: boolean;
  readonly provider: MediaConfig['provider'];
  readonly region: string;
  readonly addressing: MediaConfig['addressing'];
  readonly bucket: string;
  readonly endpointReachable: boolean;
  readonly credentialsValid: boolean;
  readonly publicBaseUrl: string;
  readonly existingAssetsChecked: number;
}

export interface Signer {
  sign(input: string, init: RequestInit): Promise<Request>;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const LISTING_MAX_BYTES = 1024 * 1024;

/** Read the two credentials named by the configuration. */
export function resolveMediaCredentials(
  config: MediaConfig,
  environment: NodeJS.ProcessEnv = process.env,
): MediaCredentials {
  const accessKeyId = environment[config.accessKeyIdEnv];
  const secretAccessKey = environment[config.secretAccessKeyEnv];
  const missing: string[] = [];
  if (typeof accessKeyId !== 'string' || accessKeyId === '') missing.push('media.access_key_id_env');
  if (typeof secretAccessKey !== 'string' || secretAccessKey === '') missing.push('media.secret_access_key_env');
  if (missing.length > 0) {
    throw new BuildFailure(
      'media-credentials-missing',
      `media credentials missing: ${missing.join(' and ')} ${
        missing.length === 1 ? 'names an environment variable that is' : 'name environment variables that are'
      } unset or empty`,
      `unset: ${[config.accessKeyIdEnv, config.secretAccessKeyEnv].filter((name) => !environment[name]).join(', ')}`,
    );
  }
  return { accessKeyId: accessKeyId as string, secretAccessKey: secretAccessKey as string };
}

/** Build the signed storage URL for one object path (`/…`) or the bucket root (`''`). */
export function storageObjectUrl(config: MediaConfig, objectPath: string, query = ''): string {
  if (objectPath !== '' && !objectPath.startsWith('/')) {
    throw new Error(`a storage object path must be root-absolute, got ${JSON.stringify(objectPath)}`);
  }
  const endpoint = new URL(config.endpoint);
  if (config.addressing === 'virtual') {
    return `${endpoint.protocol}//${config.bucket}.${endpoint.host}${objectPath}${query}`;
  }
  return `${endpoint.protocol}//${endpoint.host}/${config.bucket}${objectPath}${query}`;
}

/** Build the public readback URL for one canonical asset path. */
export function publicObjectUrl(config: MediaConfig, objectPath: string): string {
  return `${config.publicBaseUrl}${objectPath}`;
}

/** Create the SigV4 signer for this bucket's region and service. */
export async function createSigner(config: MediaConfig, credentials: MediaCredentials): Promise<Signer> {
  const { AwsClient } = await import('aws4fetch');
  return new AwsClient({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    service: 's3',
    region: config.region,
  });
}

/** Release a response body without reading it. */
export async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body already closed or errored has nothing left to release.
  }
}

/** The media type of a `Content-Type` header, without parameters. */
export function mediaType(header: string | null): string | undefined {
  if (header === null) return undefined;
  const type = header.split(';', 1)[0]?.trim().toLowerCase();
  return type === undefined || type === '' ? undefined : type;
}

export interface BoundedRead {
  readonly digest: string;
  readonly bytes: number;
  readonly body?: Buffer;
}

async function readBounded(
  response: Response,
  limit: number,
  overBudget: (bytes: number) => BuildFailure,
  retain: boolean,
): Promise<BoundedRead> {
  if (response.body === null) {
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > limit) throw overBudget(body.length);
    return {
      digest: createHash('sha256').update(body).digest('hex'),
      bytes: body.length,
      ...(retain ? { body } : {}),
    };
  }

  const reader = response.body.getReader();
  const hash = createHash('sha256');
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw overBudget(total);
      }
      hash.update(value);
      if (retain) chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return {
    digest: hash.digest('hex'),
    bytes: total,
    ...(retain ? { body: Buffer.concat(chunks, total) } : {}),
  };
}

/** Hash and count a response body without retaining the bytes. */
export function readBoundedBody(
  response: Response,
  limit: number,
  overBudget: (bytes: number) => BuildFailure,
): Promise<BoundedRead> {
  return readBounded(response, limit, overBudget, false);
}

/** Hash, count, and retain a response body within the budget. */
export async function readBoundedBytes(
  response: Response,
  limit: number,
  overBudget: (bytes: number) => BuildFailure,
): Promise<{ readonly digest: string; readonly bytes: number; readonly body: Buffer }> {
  const read = await readBounded(response, limit, overBudget, true);
  return { digest: read.digest, bytes: read.bytes, body: read.body! };
}

/** Read a small non-object response, such as an S3 bucket listing. */
export async function readBoundedText(
  response: Response,
  limit: number,
  overBudget: (bytes: number) => BuildFailure,
): Promise<string> {
  const read = await readBounded(response, limit, overBudget, true);
  return read.body!.toString('utf8');
}

/** Send one signed request with `redirect: 'manual'`. */
export async function signedFetch(
  signer: Signer,
  config: MediaConfig,
  objectPath: string,
  init: RequestInit,
  limits: MediaPublishLimits,
  query = '',
): Promise<Response> {
  const signed = await signer.sign(storageObjectUrl(config, objectPath, query), init);
  return fetch(signed, {
    redirect: 'manual',
    signal: AbortSignal.timeout(limits.requestTimeoutMs),
  });
}

function uploadFailure(status: number, path: string): BuildFailure | undefined {
  if (status === 401 || status === 403) {
    return new BuildFailure(
      'media-credentials-rejected',
      'media credentials were rejected by the storage endpoint',
      `${path}: status ${status}`,
    );
  }
  if (status === 404) {
    return new BuildFailure(
      'media-bucket-not-found',
      'the configured media bucket was not found at the storage endpoint',
      `${path}: status ${status}`,
    );
  }
  if (status >= 300 && status < 400) {
    return new BuildFailure(
      'media-endpoint-redirect',
      'the storage endpoint answered with a redirect, which is refused so signed headers cannot be forwarded',
      `${path}: status ${status}`,
    );
  }
  if (RETRYABLE_STATUS.has(status)) return undefined;
  return new BuildFailure(
    'media-object-upload-failed',
    'a media object could not be uploaded',
    `${path}: status ${status}`,
  );
}

/** Read one object from the storage API and prove its bytes against the digest. */
export async function verifyStoredObject(
  signer: Signer,
  config: MediaConfig,
  object: StorageObject,
  limits: MediaPublishLimits,
): Promise<void> {
  for (let attempt = 1; attempt <= limits.attempts; attempt += 1) {
    let response: Response;
    try {
      response = await signedFetch(signer, config, object.path, { method: 'GET' }, limits);
    } catch (error) {
      if (attempt === limits.attempts) {
        throw new BuildFailure(
          'media-object-missing',
          'a media object could not be read back from the storage endpoint',
          `${object.path}: ${String((error as Error).message ?? error)}`,
        );
      }
      await delay(limits.retryDelayMs * attempt);
      continue;
    }

    if (response.status === 200) {
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) > limits.maxObjectBytes) {
        await discard(response);
        throw new BuildFailure(
          'media-object-mismatch',
          'a media object already present at its content address exceeds the validated image size budget',
          `${object.path}: content-length ${declared}`,
        );
      }
      const body = await readBoundedBody(
        response,
        limits.maxObjectBytes,
        (bytes) =>
          new BuildFailure(
            'media-object-mismatch',
            'a media object already present at its content address exceeds the validated image size budget',
            `${object.path}: read ${bytes} bytes`,
          ),
      );
      if (body.digest !== object.digest || body.bytes !== object.bytes.length) {
        throw new BuildFailure(
          'media-object-mismatch',
          'a media object already present at its content address holds different bytes',
          `${object.path}: expected ${object.digest}/${object.bytes.length} bytes, ` +
            `found ${body.digest}/${body.bytes} bytes`,
        );
      }
      const storedType = mediaType(response.headers.get('content-type'));
      if (storedType !== object.mime) {
        throw new BuildFailure(
          'media-object-mismatch',
          'a media object already present at its content address has the wrong content type',
          `${object.path}: expected ${object.mime}, found ${storedType ?? 'none'}`,
        );
      }
      return;
    }

    if (response.status === 401 || response.status === 403) {
      await discard(response);
      throw new BuildFailure(
        'media-credentials-rejected',
        'media credentials were rejected by the storage endpoint',
        `${object.path}: status ${response.status}`,
      );
    }
    if (response.status === 404) {
      await discard(response);
      throw new BuildFailure(
        'media-object-missing',
        'a media object could not be read back at its content address',
        `${object.path}: status 404 — a negative read is not proof that an ambiguous PUT will not commit`,
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new BuildFailure(
        'media-endpoint-redirect',
        'the storage endpoint answered with a redirect, which is refused so signed headers cannot be forwarded',
        `${object.path}: status ${response.status}`,
      );
    }
    if (!RETRYABLE_STATUS.has(response.status) || attempt === limits.attempts) {
      await discard(response);
      throw new BuildFailure(
        'media-object-missing',
        'a media object could not be read back from the storage endpoint',
        `${object.path}: status ${response.status}`,
      );
    }
    await discard(response);
    await delay(limits.retryDelayMs * attempt);
  }
}

/** Make one object available with create-once semantics. */
export async function ensureObject(
  signer: Signer,
  config: MediaConfig,
  object: StorageObject,
  limits: MediaPublishLimits,
): Promise<'uploaded' | 'reused'> {
  const headers = {
    'If-None-Match': '*',
    'Content-Type': object.mime,
    'Cache-Control': IMMUTABLE_CACHE,
    'Content-MD5': createHash('md5').update(object.bytes).digest('base64'),
  };

  for (let attempt = 1; attempt <= limits.attempts; attempt += 1) {
    let response: Response;
    try {
      response = await signedFetch(
        signer,
        config,
        object.path,
        { method: 'PUT', headers, body: object.bytes },
        limits,
      );
    } catch (error) {
      if (attempt === limits.attempts) {
        throw new BuildFailure(
          'media-object-upload-failed',
          'a media object could not be uploaded after bounded retries',
          `${object.path}: ${String((error as Error).message ?? error)}`,
        );
      }
      await delay(limits.retryDelayMs * attempt);
      continue;
    }

    if (response.status === 200 || response.status === 201 || response.status === 204) {
      await discard(response);
      return 'uploaded';
    }
    if (response.status === 412 || response.status === 409) {
      await discard(response);
      await verifyStoredObject(signer, config, object, limits);
      return 'reused';
    }

    const known = uploadFailure(response.status, object.path);
    if (known !== undefined) {
      await discard(response);
      throw known;
    }
    await discard(response);
    if (attempt < limits.attempts) await delay(limits.retryDelayMs * attempt);
  }

  throw new BuildFailure(
    'media-object-upload-failed',
    'a media object could not be uploaded after bounded retries',
    `${object.path}: retry budget exhausted`,
  );
}

/** Fetch a public URL and prove its bytes and media type within the budget. */
export async function verifyPublicContent(
  publicUrl: string,
  digest: string,
  size: number | undefined,
  mime: string | undefined,
  limits: MediaPublishLimits,
): Promise<void> {
  for (let attempt = 1; attempt <= limits.attempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(publicUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(limits.requestTimeoutMs),
      });
    } catch (error) {
      if (attempt === limits.attempts) {
        throw new BuildFailure(
          'media-public-unreachable',
          'a published media URL could not be fetched from the public custom domain',
          `${publicUrl}: ${String((error as Error).message ?? error)}`,
        );
      }
      await delay(limits.retryDelayMs * attempt);
      continue;
    }

    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new BuildFailure(
        'media-public-unreachable',
        'the public media URL answered with a redirect, which is refused',
        `${publicUrl}: status ${response.status}`,
      );
    }
    if (response.status === 404) {
      await discard(response);
      throw new BuildFailure(
        'media-public-unreachable',
        'the public media URL returned 404 after the object was uploaded — a cached negative response stays until the cache TTL expires or is purged',
        `${publicUrl}: status 404`,
      );
    }
    if (RETRYABLE_STATUS.has(response.status) && attempt < limits.attempts) {
      await discard(response);
      await delay(limits.retryDelayMs * attempt);
      continue;
    }
    if (response.status !== 200) {
      await discard(response);
      throw new BuildFailure(
        'media-public-unreachable',
        'the public media URL did not return a successful response',
        `${publicUrl}: status ${response.status}`,
      );
    }

    const declared = response.headers.get('content-length');
    if (declared !== null && Number(declared) > limits.maxObjectBytes) {
      await discard(response);
      throw new BuildFailure(
        'media-public-mismatch',
        'the public media URL served a body larger than the validated image size budget',
        `${publicUrl}: content-length ${declared}`,
      );
    }
    const body = await readBoundedBody(
      response,
      limits.maxObjectBytes,
      (bytes) =>
        new BuildFailure(
          'media-public-mismatch',
          'the public media URL served a body larger than the validated image size budget',
          `${publicUrl}: read ${bytes} bytes`,
        ),
    );
    if (body.digest !== digest || (size !== undefined && body.bytes !== size)) {
      throw new BuildFailure(
        'media-public-mismatch',
        'the public media URL served bytes that do not match its content address',
        `${publicUrl}: expected ${digest}${size === undefined ? '' : `/${size} bytes`}, ` +
          `found ${body.digest}/${body.bytes} bytes`,
      );
    }
    if (mime !== undefined) {
      const servedType = mediaType(response.headers.get('content-type'));
      if (servedType !== mime) {
        throw new BuildFailure(
          'media-public-type',
          'the public media URL served an unexpected content type',
          `${publicUrl}: expected ${mime}, found ${servedType ?? 'none'}`,
        );
      }
    }
    return;
  }
}

/** Prove what a reader receives at one repeated public URL. */
export function verifyPublicObject(object: StorageObject, limits: MediaPublishLimits): Promise<void> {
  return verifyPublicContent(object.publicUrl, object.digest, object.bytes.length, object.mime, limits);
}

/** Run `worker` over `items` with bounded concurrency and stop scheduling after the first failure. */
export async function forEachLimited<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: unknown;
  let failureSeen = false;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (!failureSeen && next < items.length) {
      const item = items[next]!;
      next += 1;
      try {
        await worker(item);
      } catch (error) {
        if (!failureSeen) {
          failed = error;
          failureSeen = true;
        }
      }
    }
  });
  await Promise.all(runners);
  if (failureSeen) throw failed;
}

/** Upload or reuse every object, then verify every public URL. */
export async function publishObjects(
  config: MediaConfig,
  credentials: MediaCredentials,
  objects: readonly StorageObject[],
  limits: MediaPublishLimits = MEDIA_PUBLISH_LIMITS,
): Promise<PublishedObject[]> {
  if (objects.length === 0) return [];
  const signer = await createSigner(config, credentials);
  const statuses = new Map<string, 'uploaded' | 'reused'>();
  await forEachLimited(objects, limits.concurrency, async (object) => {
    statuses.set(object.path, await ensureObject(signer, config, object, limits));
  });
  await forEachLimited(objects, limits.concurrency, (object) => verifyPublicObject(object, limits));
  return objects.map((object) => ({ object, status: statuses.get(object.path)! }));
}

function decodeXmlText(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, (whole, decimal, hex, named) => {
    if (typeof decimal === 'string') return String.fromCodePoint(Number(decimal));
    if (typeof hex === 'string') return String.fromCodePoint(Number.parseInt(hex, 16));
    switch (named) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return whole;
    }
  });
}

function firstListedKey(xml: string): string | undefined {
  const match = /<Key>([\s\S]*?)<\/Key>/.exec(xml);
  return match === null ? undefined : decodeXmlText(match[1]!);
}

/**
 * Read-only connectivity, credential, and public-domain check.
 *
 * The signed listing proves endpoint, bucket, and signature without writing.
 * When the bucket already holds an `_assets/` object, its public URL is fetched
 * and hashed; an empty bucket reports `existingAssetsChecked: 0`.
 */
export async function checkMedia(
  config: MediaConfig,
  credentials: MediaCredentials,
  limits: MediaPublishLimits = MEDIA_PUBLISH_LIMITS,
): Promise<MediaCheckResult> {
  const signer = await createSigner(config, credentials);
  const base = {
    provider: config.provider,
    region: config.region,
    addressing: config.addressing,
    bucket: config.bucket,
    publicBaseUrl: config.publicBaseUrl,
  };

  let response: Response;
  try {
    response = await signedFetch(
      signer,
      config,
      '',
      { method: 'GET' },
      limits,
      '?list-type=2&prefix=_assets%2F&max-keys=1',
    );
  } catch (error) {
    throw new BuildFailure(
      'media-endpoint-unreachable',
      'the storage endpoint could not be reached',
      String((error as Error).message ?? error),
    );
  }

  if (response.status >= 300 && response.status < 400) {
    await discard(response);
    throw new BuildFailure(
      'media-endpoint-redirect',
      'the storage endpoint answered with a redirect, which is refused so signed headers cannot be forwarded',
      `bucket listing: status ${response.status}`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    await discard(response);
    return {
      ...base,
      ok: false,
      endpointReachable: true,
      credentialsValid: false,
      existingAssetsChecked: 0,
    };
  }
  if (response.status === 404) {
    await discard(response);
    throw new BuildFailure(
      'media-bucket-not-found',
      'the configured media bucket was not found at the storage endpoint',
      `bucket listing: status 404`,
    );
  }
  if (response.status !== 200) {
    await discard(response);
    throw new BuildFailure(
      'media-endpoint-unreachable',
      'the storage endpoint did not answer a bucket listing successfully',
      `bucket listing: status ${response.status}`,
    );
  }

  const xml = await readBoundedText(
    response,
    LISTING_MAX_BYTES,
    (bytes) =>
      new BuildFailure(
        'media-endpoint-unreachable',
        'the storage endpoint returned an oversized bucket listing',
        `bucket listing: read ${bytes} bytes`,
      ),
  );
  if (!xml.includes('<ListBucketResult')) {
    throw new BuildFailure(
      'media-endpoint-unreachable',
      'the storage endpoint did not return a bucket listing',
      'the response body was not an S3 ListBucketResult document',
    );
  }

  let publicRoot: Response;
  try {
    publicRoot = await fetch(`${config.publicBaseUrl}/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(limits.requestTimeoutMs),
    });
  } catch (error) {
    throw new BuildFailure(
      'media-public-unreachable',
      'the public media base URL could not be reached',
      `${config.publicBaseUrl}: ${String((error as Error).message ?? error)}`,
    );
  }
  if (publicRoot.status >= 300 && publicRoot.status < 400) {
    await discard(publicRoot);
    throw new BuildFailure(
      'media-public-unreachable',
      'the public media base URL answered with a redirect, which is refused',
      `${config.publicBaseUrl}: status ${publicRoot.status}`,
    );
  }
  await discard(publicRoot);
  const key = firstListedKey(xml);
  if (key === undefined) {
    return {
      ...base,
      ok: true,
      endpointReachable: true,
      credentialsValid: true,
      existingAssetsChecked: 0,
    };
  }
  if (!key.startsWith('_assets/')) {
    throw new BuildFailure(
      'media-storage-listing',
      'the storage endpoint listed an object outside the published asset namespace',
      `listing key did not start with _assets/`,
    );
  }
  const parsed = parseAssetUrl(`/${key}`);
  if (parsed === undefined) {
    throw new BuildFailure(
      'media-storage-listing',
      'the storage endpoint listed an object that is not a canonical content-addressed asset',
      `listing key was not a canonical /_assets/<sha256>-<name> path`,
    );
  }
  const format = formatForExtension(parsed.fileName.slice(parsed.fileName.lastIndexOf('.')));
  if (format === undefined) {
    throw new BuildFailure(
      'media-storage-listing',
      'the storage endpoint listed an asset with an extension no published image format names',
      `listing key had no recognised image extension`,
    );
  }

  await verifyPublicContent(
    publicObjectUrl(config, `/_assets/${key.slice('_assets/'.length)}`),
    parsed.digest,
    undefined,
    imageMimeType(format),
    limits,
  );

  return {
    ...base,
    ok: true,
    endpointReachable: true,
    credentialsValid: true,
    existingAssetsChecked: 1,
  };
}
