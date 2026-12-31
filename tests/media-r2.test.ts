/**
 * Goal 0013: the opt-in R2 publisher and its configuration, over a real socket.
 *
 * The failure directions are the subject. A media publisher's bad outcome is
 * not "an error was thrown"; it is an object overwritten after a concurrent
 * writer won, a claimed digest accepted on the strength of a size or MIME
 * header, a token printed, or a site promoted with links the CDN does not
 * serve. Each case below makes the local protocol fake misbehave in the way the
 * goal names and asserts the publisher's answer.
 *
 * No cloud account is involved: `tests/support/r2-fake.ts` speaks HEAD, PUT and
 * GET over a real `node:http` server. The in-process tests below call the
 * publisher directly, which is why their endpoint is HTTP; production refuses a
 * non-HTTPS endpoint at configuration time, and `tests/media-r2-build.test.ts`
 * exercises the HTTPS-valid CLI path through the same fake.
 */

import { createHash } from 'node:crypto';
import { writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';

import { parseConfig } from '../scripts/load-config.ts';
import { storageObjectUrl } from '../scripts/media-client.ts';
import {
  MEDIA_PUBLISH_LIMITS,
  publishMedia,
  resolveMediaCredentials,
  type MediaPublishLimits,
  type MediaPublishResult,
} from '../scripts/publish-media.ts';
import { BuildFailure } from '../scripts/write-report.ts';
import { assetFileName, assetUrlFor } from '../src/lib/media.ts';
import { MEDIA_BASE_URL_VARIABLE, mediaDeliveryOrigin } from '../src/lib/media-delivery.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import { expectBuildFailure, refusalOf } from './support/cli.ts';
import { JPEG, PNG_SCREENSHOT } from './support/media.ts';
import {
  ACCESS_KEY_ID,
  BUCKET,
  FAST,
  SECRET_ACCESS_KEY,
  fakeConfig,
  sha256,
  withFake,
} from './support/media-r2.ts';
import type { R2Fake, StoredObject } from './support/r2-fake.ts';
import { useScratch } from './support/scratch.ts';

const scratch = useScratch('r2-publisher-');
const r2Config = (origin: string) =>
  fakeConfig(origin, { provider: 'r2', region: 'auto', accessKeyIdEnv: 'R2_ACCESS_KEY_ID', secretAccessKeyEnv: 'R2_SECRET_ACCESS_KEY' });
const stagedName = (bytes: Uint8Array, sourceName = 'screenshot.png'): string => `${sha256(bytes)}-${sourceName}`;

/** Stage one asset exactly as `writeArtifact` does, and return its public URL. */
function stage(directory: string, bytes: Uint8Array = PNG_SCREENSHOT, sourceName = 'screenshot.png', format: 'png' | 'jpeg' = 'png'): string {
  const name = assetFileName(sourceName, format);
  writeFileSync(join(directory, `${sha256(bytes)}-${name}`), bytes);
  return assetUrlFor(sha256(bytes), name);
}

function publish(origin: string, assetDirectory: string, assets: readonly string[], limits: MediaPublishLimits = FAST): Promise<MediaPublishResult> {
  return publishMedia(
    {
      assets: assets.map((url) => ({ url })),
      assetDirectory,
      config: r2Config(origin),
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
    },
    limits,
  );
}

interface Scene {
  readonly fake: R2Fake;
  readonly origin: string;
  readonly directory: string;
  /** The staged screenshot. */
  readonly png: string;
}

async function scene(body: (scene: Scene) => Promise<void>): Promise<void> {
  const directory = scratch();
  const png = stage(directory);
  await withFake((fake, origin) => body({ fake, origin, directory, png }));
}

const stored = (overrides: Partial<StoredObject> = {}): StoredObject => ({
  bytes: Buffer.from(PNG_SCREENSHOT),
  contentType: 'image/png',
  cacheControl: 'public, max-age=31536000, immutable',
  ...overrides,
});

const assertStored = (fake: R2Fake, key: string, bytes: Uint8Array): void =>
  assert.deepEqual(Buffer.from(fake.objects.get(key)!.bytes), Buffer.from(bytes), 'the stored object differs');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const VALID_MEDIA = `media:
  provider: r2
  bucket: my-images
  endpoint: https://account.r2.cloudflarestorage.com
  public_base_url: https://media.example.org
  access_key_id_env: R2_ACCESS_KEY_ID
  secret_access_key_env: R2_SECRET_ACCESS_KEY
`;

test('the media table is one validated shape, normalizes both origins, and builds both URL layouts', () => {
  assert.deepEqual(parseConfig(VALID_MEDIA).media, {
    provider: 'r2',
    region: 'auto',
    addressing: 'path',
    bucket: 'my-images',
    endpoint: 'https://account.r2.cloudflarestorage.com',
    publicBaseUrl: 'https://media.example.org',
    accessKeyIdEnv: 'R2_ACCESS_KEY_ID',
    secretAccessKeyEnv: 'R2_SECRET_ACCESS_KEY',
  });
  assert.equal(parseConfig('title: Notes\n').media, undefined, 'an absent media table is not an empty one');

  const s3 = parseConfig(`${VALID_MEDIA.replace('provider: r2', 'provider: s3')}  region: us-east-1\n`).media!;
  assert.deepEqual([s3.provider, s3.region], ['s3', 'us-east-1']);
  const virtual = { ...s3, addressing: 'virtual' as const };
  const endpoint = 'account.r2.cloudflarestorage.com';
  assert.equal(storageObjectUrl(s3, '/_assets/a.webp'), `https://${endpoint}/my-images/_assets/a.webp`);
  assert.equal(storageObjectUrl(virtual, '/_assets/a.webp'), `https://my-images.${endpoint}/_assets/a.webp`);
  assert.equal(storageObjectUrl(virtual, '', '?list-type=2&max-keys=1'), `https://my-images.${endpoint}/?list-type=2&max-keys=1`);
});

test('the loader refuses every malformed media table the goal names', () => {
  const rows: { name: string; text: string; expected: string; withheld?: string }[] = [
    {
      name: 'unknown provider',
      text: VALID_MEDIA.replace('provider: r2', 'provider: gcs'),
      expected: 'must be one of r2, s3',
    },
    {
      name: 's3 without a region',
      text: VALID_MEDIA.replace('provider: r2', 'provider: s3'),
      expected: 'media.region: is required when provider is "s3"',
    },
    {
      name: 'invalid region',
      text: `${VALID_MEDIA}  region: US_EAST\n`,
      expected: 'must be a lowercase region slug',
      withheld: 'US_EAST',
    },
    {
      name: 'an eaten tag on the region',
      text: `${VALID_MEDIA}  region: ! us-east-1\n`,
      expected: 'media (line 8): the value carries a "!" tag',
      withheld: 'us-east-1',
    },
    {
      name: 'invalid addressing',
      text: `${VALID_MEDIA}  addressing: host\n`,
      expected: 'must be one of path, virtual',
    },
    {
      name: 'virtual addressing over an IPv4 endpoint',
      text: `${VALID_MEDIA}  addressing: virtual\n`.replace(
        'https://account.r2.cloudflarestorage.com',
        'https://127.0.0.1:9000',
      ),
      expected: '"virtual" needs a DNS-name endpoint',
    },
    {
      name: 'virtual addressing over an IPv6 endpoint',
      text: `${VALID_MEDIA}  addressing: virtual\n`.replace(
        'https://account.r2.cloudflarestorage.com',
        'https://[::1]:9000',
      ),
      expected: '"virtual" needs a DNS-name endpoint',
    },
    {
      name: 'missing bucket',
      text: VALID_MEDIA.replace('  bucket: my-images\n', ''),
      expected: 'media.bucket: is required',
    },
    {
      name: 'missing endpoint',
      text: VALID_MEDIA.replace('  endpoint: https://account.r2.cloudflarestorage.com\n', ''),
      expected: 'media.endpoint: is required',
    },
    {
      name: 'missing public base',
      text: VALID_MEDIA.replace('  public_base_url: https://media.example.org\n', ''),
      expected: 'media.public_base_url: is required',
    },
    {
      name: 'plain HTTP endpoint',
      text: VALID_MEDIA.replace('https://account.r2.cloudflarestorage.com', 'http://account.example.org'),
      expected: 'must use the https scheme',
    },
    {
      name: 'r2.dev public base',
      text: VALID_MEDIA.replace('https://media.example.org', 'https://bucket.r2.dev'),
      expected: 'must not use r2.dev',
    },
    {
      name: 'credentials in the endpoint',
      text: VALID_MEDIA.replace(
        'https://account.r2.cloudflarestorage.com',
        'https://user:secret@account.r2.cloudflarestorage.com',
      ),
      expected: 'must not carry a username or password',
    },
    {
      name: 'a path on the public base',
      text: VALID_MEDIA.replace('https://media.example.org', 'https://media.example.org/images'),
      expected: 'bare origin with no path',
    },
    {
      name: 'a query on the endpoint',
      text: VALID_MEDIA.replace(
        'https://account.r2.cloudflarestorage.com',
        'https://account.r2.cloudflarestorage.com/?x=1',
      ),
      expected: 'bare origin with no path',
    },
    {
      name: 'uppercase bucket',
      text: VALID_MEDIA.replace('bucket: my-images', 'bucket: My-Images'),
      expected: 'lowercase letters',
    },
    {
      name: 'bucket too short',
      text: VALID_MEDIA.replace('bucket: my-images', 'bucket: ab'),
      expected: '3–63',
    },
    {
      name: 'unknown nested key',
      // The line, never the user-authored key: this table's keys are not
      // literals of the loader, and the refusal is printed on a public stream.
      text: `${VALID_MEDIA}  location: auto\n`,
      expected: 'media (line 8): unknown key is not allowed',
    },
    {
      name: 'wrong value type',
      text: VALID_MEDIA.replace('bucket: my-images', 'bucket: 12'),
      expected: 'must be a string',
    },
    {
      name: 'bad environment name',
      text: VALID_MEDIA.replace('R2_ACCESS_KEY_ID', 'R2-KEY'),
      expected: 'environment variable name',
    },
    {
      name: 'the same environment variable twice',
      text: VALID_MEDIA.replace('R2_SECRET_ACCESS_KEY', 'R2_ACCESS_KEY_ID'),
      expected: 'must name a different environment variable',
    },
    {
      name: 'an eaten YAML tag',
      text: VALID_MEDIA.replace('bucket: my-images', 'bucket: ! my-images'),
      expected: 'carries a "!" tag',
    },
  ];

  for (const row of rows) {
    const { message } = expectBuildFailure(() => parseConfig(row.text), `${row.name}: accepted`);
    assert.ok(message.includes(row.expected), `${row.name}: refusal did not say ${JSON.stringify(row.expected)}:\n${message}`);
    if (row.withheld !== undefined) assert.ok(!message.includes(row.withheld), `${row.name}: the authored value leaked`);
  }

  // The same IP endpoint is the local MinIO case, and path style is the layout
  // that works there: only the virtual layout is refused.
  const local = parseConfig(
    VALID_MEDIA.replace('https://account.r2.cloudflarestorage.com', 'https://127.0.0.1:9000'),
  );
  assert.equal(local.media?.addressing, 'path');
  assert.equal(local.media?.endpoint, 'https://127.0.0.1:9000');
});

test('an unknown or tagged media key reaches the private report, never the public message', () => {
  const key = '/home/alice/secret-token-abcdef';
  const quoted = JSON.stringify(key);
  // The public list of known keys is this loader's own text, not the user's.
  // A four-character run the key shares with it is safe by construction.
  const schemaKeys = 'provider, bucket, endpoint, public_base_url, access_key_id_env, secret_access_key_env';

  const refusal = (text: string): BuildFailure =>
    expectBuildFailure(() => parseConfig(text), 'the loader accepted a media key it must refuse');

  const assertNoKeyText = (message: string): void => {
    for (let index = 0; index + 4 <= key.length; index += 1) {
      const piece = key.slice(index, index + 4);
      if (schemaKeys.includes(piece)) continue;
      assert.ok(!message.includes(piece), `the public message leaked ${JSON.stringify(piece)}`);
    }
    assert.ok(!message.includes('alice'));
    assert.ok(!message.includes('secret-token'));
    assert.ok(!message.includes('/home'));
  };

  const unknownText = `${VALID_MEDIA}  ${quoted}: 1\n`;
  const unknown = refusal(unknownText);
  const unknownLine = unknownText.split('\n').indexOf(`  ${quoted}: 1`) + 1;
  assert.ok(
    unknown.message.includes(`media (line ${unknownLine}): unknown key is not allowed`),
    unknown.message,
  );
  assertNoKeyText(unknown.message);
  assert.ok(unknown.detail.includes(`unknown media key ${quoted}`), 'the private report lost the raw key');

  const taggedText = `${VALID_MEDIA}  ${quoted}: ! x\n`;
  const tagged = refusal(taggedText);
  const taggedLine = taggedText.split('\n').indexOf(`  ${quoted}: ! x`) + 1;
  assert.ok(
    tagged.message.includes(`media (line ${taggedLine}): the value carries a "!" tag`),
    tagged.message,
  );
  assertNoKeyText(tagged.message);
  assert.ok(
    tagged.detail.includes(`media.${key} carried an eaten "!" tag`),
    'the private report lost the raw tagged key',
  );

  const nearMissText = `${VALID_MEDIA}  bucketname: my-images\n`;
  const nearMiss = refusal(nearMissText);
  assert.ok(nearMiss.message.includes('Did you mean "bucket"?'), nearMiss.message);
  assert.ok(!nearMiss.message.includes('bucketname'), nearMiss.message);
  assert.ok(nearMiss.detail.includes('unknown media key "bucketname"'), nearMiss.detail);
});

test('a missing credential variable is named by key, and no value is printed', () => {
  const config = r2Config('https://account.r2.cloudflarestorage.com');
  const failure = expectBuildFailure(() => resolveMediaCredentials(config, { R2_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY }));
  assert.equal(failure.code, 'media-credentials-missing');
  assert.ok(failure.message.includes('media.access_key_id_env'));
  assert.ok(!failure.message.includes(SECRET_ACCESS_KEY) && !failure.detail.includes(SECRET_ACCESS_KEY));
  assert.deepEqual(
    resolveMediaCredentials(config, { R2_ACCESS_KEY_ID: ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY }),
    { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
  );
});

// ---------------------------------------------------------------------------
// The ordinary upload path
// ---------------------------------------------------------------------------

test('publishes declared assets conditionally with immutable metadata and verifies them publicly', () =>
  scene(async ({ fake, origin, directory, png }) => {
    const jpeg = stage(directory, JPEG, 'photo.jpg', 'jpeg');
    const result = await publish(origin, directory, [png, jpeg]);
    assert.deepEqual(result, {
      referenced: 2,
      uploaded: 2,
      reused: 0,
      verified: 2,
      bytesUploaded: PNG_SCREENSHOT.length + JPEG.length,
    });

    const puts = fake.requests.filter((request) => request.method === 'PUT');
    assert.equal(puts.length, 2);
    for (const put of puts) {
      assert.equal(put.ifNoneMatch, '*');
      assert.equal(put.cacheControl, 'public, max-age=31536000, immutable');
      assert.ok(['image/png', 'image/jpeg'].includes(put.contentType ?? ''));
      // The fake refuses a wrong checksum; the value proves it covers the stored bytes.
      const key = decodeURIComponent(new URL(put.path, origin).pathname).slice(`/${BUCKET}`.length);
      assert.equal(put.contentMd5, createHash('md5').update(fake.objects.get(key)!.bytes).digest('base64'));
    }
    assert.deepEqual([...fake.objects.keys()].sort(), [png, jpeg].sort(), 'not the canonical asset paths');
    assertStored(fake, png, PNG_SCREENSHOT);
    assertStored(fake, jpeg, JPEG);

    // Every object is read back through the public route.
    const publicGets = fake.requests.filter((request) => request.method === 'GET' && !request.path.startsWith(`/${BUCKET}/`));
    assert.equal(publicGets.length, 2);
  }));

test('a second publication reuses every existing object without uploading bytes', () =>
  scene(async ({ fake, origin, directory, png }) => {
    assert.equal((await publish(origin, directory, [png])).uploaded, 1);
    const second = await publish(origin, directory, [png]);
    assert.deepEqual(second, { referenced: 1, uploaded: 0, reused: 1, verified: 1, bytesUploaded: 0 });
    assert.equal(fake.putsFor(png), 2, 'the second run did not issue a conditional PUT');
    assert.equal(fake.objects.size, 1);
  }));

test('a 412 from a concurrent writer verifies the winner and never overwrites it', () =>
  scene(async ({ fake, origin, directory, png }) => {
    fake.objects.set(png, stored());
    const result = await publish(origin, directory, [png]);
    assert.deepEqual([result.reused, result.uploaded, fake.putsFor(png)], [1, 0, 1]);
    assertStored(fake, png, PNG_SCREENSHOT);
  }));

const lastByteChanged = Buffer.from(PNG_SCREENSHOT);
lastByteChanged[lastByteChanged.length - 1]! ^= 0xff;

test.for([
  ['another image', { bytes: Buffer.from(JPEG) }, /bytes/],
  ['the wrong MIME type', { contentType: 'text/html' }, /image\/png/],
  ['a truncated body', { bytes: Buffer.from(PNG_SCREENSHOT.subarray(0, 32)) }, /32/],
  ['one substituted byte', { bytes: lastByteChanged }, /found/],
] as const)('an existing object holding %s behind the claimed digest is refused, never replaced', ([, object, detail]) =>
  scene(async ({ fake, origin, directory, png }) => {
    const existing = stored(object);
    fake.objects.set(png, existing);
    const failure = await refusalOf(publish(origin, directory, [png]));
    assert.equal(failure.code, 'media-object-mismatch');
    assert.match(failure.detail, detail);
    assertStored(fake, png, existing.bytes);
  }));

const OVERSIZED = 40 * 1024 * 1024;
const oversizedStream = () =>
  ({ kind: 'stream', body: Buffer.alloc(OVERSIZED, 0x41), chunkBytes: 64 * 1024, contentType: 'image/png' }) as const;

test.for([
  ['existing object', 'media-object-mismatch', /exceeds the validated image size budget/],
  ['public body', 'media-public-mismatch', /served a body larger than the validated image size budget/],
] as const)('an oversized %s with no content-length is cancelled before it is buffered', ([source, code, message]) =>
  scene(async ({ fake, origin, directory, png }) => {
    const existing = source === 'existing object';
    if (existing) {
      fake.objects.set(png, stored());
      fake.s3GetAction = oversizedStream;
    } else {
      fake.publicAction = oversizedStream;
    }
    const failure = await refusalOf(publish(origin, directory, [png]));
    assert.equal(failure.code, code);
    assert.match(failure.message, message);
    const written = fake.streamedBytes.get(existing ? `/${BUCKET}${png}` : png) ?? 0;
    assert.ok(written < OVERSIZED / 2, `the server wrote ${written} bytes; the client did not cancel`);
    assert.ok(written > FAST.maxObjectBytes, `the server wrote ${written} bytes, never reaching the budget`);
  }));

// ---------------------------------------------------------------------------
// Ambiguous completion, partial uploads, timeouts and status codes
// ---------------------------------------------------------------------------

test.for([
  // [first PUT, request timeout, reused (the retry took the 412 path)]
  ['store-then-drop', 1_000, 1],
  ['drop', 1_000, 0],
  ['store-then-hang', 80, 1],
  ['hang', 80, 0],
  ['partial', 1_000, 0],
] as const)('a first PUT answered by %s is retried conditionally and verified', ([kind, requestTimeoutMs, reused]) =>
  scene(async ({ fake, origin, directory, png }) => {
    fake.putAction = (_path, attempt) => (attempt === 1 ? { kind } : { kind: 'store' });
    const result = await publish(origin, directory, [png], { ...FAST, requestTimeoutMs });
    assert.deepEqual([result.reused, result.uploaded, fake.putsFor(png)], [reused, 1 - reused, 2]);
    assertStored(fake, png, PNG_SCREENSHOT);
  }));

test.for([
  ['partial', 1_000],
  ['hang', 60],
] as const)('a persistently %s upload fails after the bounded retry budget with no object', ([kind, requestTimeoutMs]) =>
  scene(async ({ fake, origin, directory, png }) => {
    fake.putAction = () => ({ kind });
    const failure = await refusalOf(publish(origin, directory, [png], { ...FAST, attempts: 2, requestTimeoutMs }));
    assert.equal(failure.code, 'media-object-upload-failed');
    assert.equal(fake.objects.size, 0);
  }));

test.for([
  [401, 'media-credentials-rejected'],
  [403, 'media-credentials-rejected'],
  [404, 'media-bucket-not-found'],
] as const)('a storage endpoint answering %i fails closed without an upload', ([status, code]) =>
  scene(async ({ fake, origin, directory, png }) => {
    fake.rejectStatus = status;
    const failure = await refusalOf(publish(origin, directory, [png]));
    assert.equal(failure.code, code);
    assert.ok(!failure.message.includes(SECRET_ACCESS_KEY) && !failure.detail.includes(SECRET_ACCESS_KEY));
    assert.equal(fake.objects.size, 0);
  }));

test('an unreachable endpoint fails after the bounded retry budget', async () => {
  const directory = scratch();
  // Port 1 is never a test server.
  const failure = await refusalOf(
    publish('http://127.0.0.1:1', directory, [stage(directory)], { ...FAST, attempts: 2, requestTimeoutMs: 200 }),
  );
  assert.equal(failure.code, 'media-object-upload-failed');
});

test('a redirect to another host is refused and receives no signed request', () =>
  scene(async ({ fake, origin, directory, png }) => {
    let stolen = 0;
    const evil = createServer((_request, response) => {
      stolen += 1;
      response.end();
    });
    await new Promise<void>((resolve) => evil.listen(0, '127.0.0.1', () => resolve()));
    const address = evil.address();
    assert.ok(address !== null && typeof address !== 'string');
    try {
      fake.putAction = () => ({ kind: 'redirect', location: `http://127.0.0.1:${address.port}/steal` });
      const failure = await refusalOf(publish(origin, directory, [png]));
      assert.equal(failure.code, 'media-endpoint-redirect');
      assert.equal(stolen, 0, 'a signed request reached the redirect target');
    } finally {
      await new Promise<void>((resolve) => evil.close(() => resolve()));
    }
  }));

// ---------------------------------------------------------------------------
// Public custom-domain verification
// ---------------------------------------------------------------------------

test.for([
  ['404', { kind: 'not-found' }, 'media-public-unreachable', /cached negative/],
  ['a redirect', { kind: 'redirect', location: 'https://elsewhere.invalid/image.png' }, 'media-public-unreachable', /./],
  ['other bytes', { kind: 'wrong-bytes', bytes: Buffer.from(JPEG) }, 'media-public-mismatch', /./],
  ['a shorter body', { kind: 'wrong-bytes', bytes: Buffer.from(PNG_SCREENSHOT.subarray(0, 40)) }, 'media-public-mismatch', /./],
  ['the wrong MIME type', { kind: 'wrong-type', contentType: 'text/html' }, 'media-public-type', /./],
] as const)('a public route serving %s after a successful upload fails the run', ([, action, code, message]) =>
  scene(async ({ fake, origin, directory, png }) => {
    fake.publicAction = () => action;
    const failure = await refusalOf(publish(origin, directory, [png]));
    assert.equal(failure.code, code);
    assert.match(failure.message, message);
    assertStored(fake, png, PNG_SCREENSHOT);
  }));

test('a streamed public body at the budget is accepted and one byte more is refused', () =>
  scene(async ({ fake, origin, directory, png }) => {
    const budget = PNG_SCREENSHOT.length;
    const serve = (body: Buffer): void => {
      fake.publicAction = () => ({ kind: 'stream', body, chunkBytes: 1024, contentType: 'image/png' });
    };
    serve(Buffer.from(PNG_SCREENSHOT));
    const result = await publish(origin, directory, [png], { ...FAST, maxObjectBytes: budget });
    assert.equal(result.verified, 1, 'a body exactly at the budget was refused');

    serve(Buffer.concat([Buffer.from(PNG_SCREENSHOT), Buffer.from([0])]));
    const failure = await refusalOf(publish(origin, directory, [png], { ...FAST, maxObjectBytes: budget }));
    assert.equal(failure.code, 'media-public-mismatch');
    assert.match(failure.detail, new RegExp(`read ${budget + 1} bytes`), failure.detail);
  }));

// ---------------------------------------------------------------------------
// The private candidate is validated before the network
// ---------------------------------------------------------------------------

test.for([
  ['digest mismatch', 'media-asset-staged', (path: string) => writeFileSync(path, PNG_SCREENSHOT.subarray(1)), FAST],
  ['missing file', 'media-asset-staged', (path: string) => rmSync(path), FAST],
  ['oversized object', 'media-asset-too-large', () => {}, { ...FAST, maxObjectBytes: 16 }],
] as const)('a staged %s never reaches the network', ([, code, damage, limits]) =>
  scene(async ({ fake, origin, directory, png }) => {
    damage(join(directory, stagedName(PNG_SCREENSHOT)));
    const failure = await refusalOf(publish(origin, directory, [png], limits));
    assert.equal(failure.code, code);
    assert.equal(fake.requests.length, 0, 'a defective staged asset reached the network');
  }));

test('a repeated asset URL is deduplicated to one conditional write', () =>
  scene(async ({ fake, origin, directory, png }) => {
    const result = await publish(origin, directory, [png, png, png]);
    assert.deepEqual([result.referenced, result.uploaded, fake.putsFor(png)], [1, 1, 1]);
    assert.equal(fake.requests.filter((request) => request.method === 'PUT').length, 1);
  }));

test('an empty declared set makes no request, loads no signer, and returns zero counts', () =>
  scene(async ({ fake, origin, directory }) => {
    let signerLoaded = false;
    vi.resetModules();
    vi.doMock('aws4fetch', () => {
      signerLoaded = true;
      return { AwsClient: class {} };
    });
    try {
      const fresh = await import('../scripts/publish-media.ts');
      const credentials = { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY };
      const result = await fresh.publishMedia({ assets: [], assetDirectory: directory, config: r2Config(origin), credentials }, FAST);
      assert.deepEqual(result, { referenced: 0, uploaded: 0, reused: 0, verified: 0, bytesUploaded: 0 });
    } finally {
      vi.doUnmock('aws4fetch');
    }
    assert.equal(signerLoaded, false, 'an empty asset set loaded the signer');
    assert.equal(fake.requests.length, 0);
  }));

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Run with the delivery-origin variable set or removed, restoring it afterwards. */
async function withDeliveryOrigin(value: string | undefined, body: () => Promise<void>): Promise<void> {
  vi.stubEnv(MEDIA_BASE_URL_VARIABLE, value);
  try {
    await body();
  } finally {
    vi.unstubAllEnvs();
  }
}

test('an opted-in render emits absolute HTTPS asset URLs and keeps layout facts', () =>
  withDeliveryOrigin('https://media.example.org', async () => {
    assert.equal(mediaDeliveryOrigin(), 'https://media.example.org');
    const asset = assetUrlFor('a'.repeat(64), 'screenshot.png');
    const { html } = await renderMarkdown(`![A picture](${asset})\n`, {
      publishedAssets: new Set([asset]),
      assetDimensions: new Map([[asset, { width: 480, height: 120 }]]),
    });
    assert.ok(html.includes(`src="https://media.example.org${asset}"`), html);
    assert.ok(html.includes('width="480" height="120"'), 'layout facts were lost in the rewrite');
    assert.ok(html.includes('loading="eager"'));
  }));

test('without the opt-in the same render keeps the same-origin path', () =>
  withDeliveryOrigin(undefined, async () => {
    assert.equal(mediaDeliveryOrigin(), undefined);
    const asset = assetUrlFor('b'.repeat(64), 'screenshot.png');
    const { html } = await renderMarkdown(`![A picture](${asset})\n`, { publishedAssets: new Set([asset]) });
    assert.ok(html.includes(`src="${asset}"`), html);
    assert.ok(!html.includes('https://media.example.org'));
  }));

test('a malformed delivery origin fails closed, and remote images are never rewritten', async () => {
  for (const value of ['http://media.example.org', 'https://user:pass@media.example.org', 'https://media.example.org/prefix', 'not a url']) {
    await withDeliveryOrigin(value, async () => assert.throws(() => mediaDeliveryOrigin(), Error, value));
  }
  await withDeliveryOrigin('https://media.example.org', async () => {
    const { html } = await renderMarkdown('![Remote](https://elsewhere.invalid/a.png)\n', { publishedAssets: new Set() });
    assert.ok(html.includes('src="https://elsewhere.invalid/a.png"'), html);
  });
});

// Keep the default limits visible in this file: a test that silently inherited a
// different budget would not be testing the shipped one.
test('the shipped publisher budget is finite and bounded', () => {
  assert.equal(MEDIA_PUBLISH_LIMITS.maxObjectBytes, 32 * 1024 * 1024);
  assert.ok(MEDIA_PUBLISH_LIMITS.concurrency > 0 && MEDIA_PUBLISH_LIMITS.concurrency <= 8);
  assert.ok(MEDIA_PUBLISH_LIMITS.attempts > 0 && MEDIA_PUBLISH_LIMITS.attempts <= 5);
  assert.ok(MEDIA_PUBLISH_LIMITS.requestTimeoutMs > 0);
});
