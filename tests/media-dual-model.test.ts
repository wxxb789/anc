/**
 * Goal 0021: one S3-compatible pipeline for build publishing, `anc media upload`,
 * read-only preflight checks, and reversible `anc media pull` archiving.
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { parseConfig } from '../scripts/load-config.ts';
import { storageObjectUrl, type MediaCheckResult } from '../scripts/media-client.ts';
import { rewriteMediaReferences, scanMediaReferences } from '../scripts/media-pull.ts';
import { BuildFailure } from '../scripts/write-report.ts';
import { PNG_SCREENSHOT, SVG } from './support/media.ts';
import { EXIF_MARKER, XMP_MARKER, taggedFixture } from './support/metadata.ts';
import { R2Fake } from './support/r2-fake.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BINARY = join(ROOT, 'bin', 'anc.mjs');
const PRELOAD = join(ROOT, 'tests', 'support', 'network-trace.mjs');
const BUCKET = 'my-images';
const ACCESS_KEY_ID = 'AKIDEXAMPLE';
const SECRET_ACCESS_KEY = 'not-a-real-secret-value';
const CONFIG = `title: Notes
media:
  provider: s3
  region: us-east-1
  addressing: path
  bucket: ${BUCKET}
  endpoint: https://r2.invalid
  public_base_url: https://media.invalid
  access_key_id_env: MEDIA_ACCESS_KEY_ID
  secret_access_key_env: MEDIA_SECRET_ACCESS_KEY
`;
const R2_CONFIG = CONFIG.replace('provider: s3\n  region: us-east-1\n', 'provider: r2\n');
const HASH = 'ab'.repeat(32);

async function scratch<T>(prefix: string, body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function put(root: string, relativePath: string, body: string | Uint8Array): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function mediaEnvironment(origin: string, trace: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    MEDIA_ACCESS_KEY_ID: ACCESS_KEY_ID,
    MEDIA_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY,
    ANC_FAKE_ORIGIN: origin,
    ANC_NETWORK_TRACE: trace,
    ...overrides,
  };
}

async function cli(
  cwd: string,
  args: string[],
  environment: Record<string, string> = {},
): Promise<{ status: number | null; output: string }> {
  const child = spawn(process.execPath, ['--import', PRELOAD, BINARY, ...args], {
    cwd,
    env: { ...process.env, ...environment },
  });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
  const [status] = (await once(child, 'exit')) as [number | null];
  return { status, output: Buffer.concat(chunks).toString('utf8') };
}

function traceLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

async function withFake(body: (fake: R2Fake) => Promise<void>): Promise<void> {
  const fake = new R2Fake({ bucket: BUCKET, accessKeyId: ACCESS_KEY_ID });
  await fake.start();
  try {
    await body(fake);
  } finally {
    await fake.close();
  }
}

function maliciousSvg(): Buffer {
  return readFileSync(join(ROOT, 'tests', 'fixtures', 'svg', 'hostile', 'script.svg'));
}

test('media config defaults r2 to auto, requires an s3 region, and builds both URL layouts', () => {
  const r2 = parseConfig(R2_CONFIG).media;
  assert.deepEqual(r2, {
    provider: 'r2',
    region: 'auto',
    addressing: 'path',
    bucket: BUCKET,
    endpoint: 'https://r2.invalid',
    publicBaseUrl: 'https://media.invalid',
    accessKeyIdEnv: 'MEDIA_ACCESS_KEY_ID',
    secretAccessKeyEnv: 'MEDIA_SECRET_ACCESS_KEY',
  });
  const s3 = parseConfig(CONFIG).media!;
  assert.equal(s3.provider, 's3');
  assert.equal(s3.region, 'us-east-1');
  assert.equal(storageObjectUrl(s3, '/_assets/abc-photo.webp'), 'https://r2.invalid/my-images/_assets/abc-photo.webp');
  assert.equal(
    storageObjectUrl({ ...s3, addressing: 'virtual' }, '/_assets/abc-photo.webp'),
    'https://my-images.r2.invalid/_assets/abc-photo.webp',
  );
  assert.equal(
    storageObjectUrl({ ...s3, addressing: 'virtual' }, '', '?list-type=2&max-keys=1'),
    'https://my-images.r2.invalid?list-type=2&max-keys=1',
  );

  const tagged = `${R2_CONFIG}  region: ! us-east-1\n`;
  try {
    parseConfig(tagged);
    assert.fail('the loader accepted an eaten "!" tag on media.region');
  } catch (error) {
    assert.ok(error instanceof BuildFailure);
    const line = tagged.split('\n').indexOf('  region: ! us-east-1') + 1;
    assert.ok(error.message.includes(`media (line ${line}): the value carries a "!" tag`), error.message);
    assert.ok(!error.message.includes('us-east-1'), 'the public refusal leaked the authored value');
  }

  const invalidRegion = `${R2_CONFIG}  region: US_EAST\n`;
  try {
    parseConfig(invalidRegion);
    assert.fail('the loader accepted an invalid media.region');
  } catch (error) {
    assert.ok(error instanceof BuildFailure);
    assert.ok(error.message.includes('must be a lowercase region slug'), error.message);
    assert.ok(!error.message.includes('US_EAST'), 'the public refusal leaked the authored region');
  }
});

test('media references are rewritten outside fenced blocks, code spans, and third-party URLs', () => {
  const origin = 'https://media.example.org';
  const text = [
    '# Mixed',
    '',
    '> ```md',
    `> ![Quoted](${origin}/_assets/${HASH}-quoted.webp)`,
    '> ```',
    '',
    '![Local](./photo.png "Local Caption")',
    '',
    `![Remote](${origin}/_assets/${HASH}-pic.webp "Remote Caption")`,
    '',
    `[ref-id]: ${origin}/_assets/${HASH}-pic.webp "Reference Caption"`,
    '',
    `Inline \`${origin}/_assets/${HASH}-code.webp\` stays.`,
    '',
    '```md',
    `![Fenced](${origin}/_assets/${HASH}-fenced.webp)`,
    '```',
    '',
    `Third party ![other](https://cdn.example.test/_assets/${HASH}-other.webp)`,
    '',
  ].join('\n');

  const references = scanMediaReferences(text, origin);
  assert.equal(references.length, 2);
  const rewritten = rewriteMediaReferences(text, origin, () => `_assets/${HASH}-pic.webp`);
  assert.equal(rewritten.references, 2);
  assert.ok(!rewritten.text.includes(`${origin}/_assets/${HASH}-pic.webp`));
  assert.ok(rewritten.text.includes(`${origin}/_assets/${HASH}-quoted.webp`), 'a blockquoted fenced block was rewritten');
  assert.ok(rewritten.text.includes(`${origin}/_assets/${HASH}-code.webp`), 'an inline code span was rewritten');
  assert.ok(rewritten.text.includes(`${origin}/_assets/${HASH}-fenced.webp`), 'a fenced block was rewritten');
  assert.ok(rewritten.text.includes(`https://cdn.example.test/_assets/${HASH}-other.webp`));
  assert.ok(rewritten.text.includes('![Local](./photo.png "Local Caption")'));
  assert.ok(rewritten.text.includes('[ref-id]: _assets/'));
});

test('anc media upload runs the shared pipeline and emits URL, Markdown, and JSON output', async () => {
  await scratch('media-upload-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, 'photo.jpg', await taggedFixture('jpeg'));
    put(root, 'diagram.png', await taggedFixture('png'));
    put(root, 'vector.svg', SVG);
    const trace = join(root, 'upload.trace');

    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, trace);
      const run = await cli(root, ['media', 'upload', 'photo.jpg', 'diagram.png', 'vector.svg', '--json'], env);
      assert.equal(run.status, 0, run.output);
      const payload = JSON.parse(run.output) as {
        items: {
          url: string;
          path: string;
          sha256: string;
          bytes: number;
          mime: string;
          width: number | null;
          height: number | null;
          status: 'uploaded' | 'reused';
        }[];
      };
      assert.equal(payload.items.length, 3);
      for (const item of payload.items) {
        assert.match(item.url, /^https:\/\/media\.invalid\/_assets\/[0-9a-f]{64}-[\w.-]+\.webp$/);
        assert.equal(item.status, 'uploaded');
        assert.equal(item.mime, 'image/webp');
        const stored = fake.objects.get(item.path);
        assert.ok(stored !== undefined, `nothing was stored at ${item.path}`);
        assert.equal(createHash('sha256').update(stored.bytes).digest('hex'), item.sha256);
        assert.equal(stored.bytes.length, item.bytes);
        assert.equal(stored.contentType, item.mime);
      }
      const photo = payload.items[0]!;
      const photoBytes = Buffer.from(fake.objects.get(photo.path)!.bytes);
      assert.ok(!photoBytes.includes(EXIF_MARKER), 'EXIF/GPS metadata survived the upload');
      assert.ok(!photoBytes.includes(XMP_MARKER), 'XMP metadata survived the upload');
      assert.ok(!run.output.includes(ACCESS_KEY_ID) && !run.output.includes(SECRET_ACCESS_KEY));
      assert.ok(!run.output.includes(root), 'the JSON output leaked a host path');

      const repeated = await cli(root, ['media', 'upload', 'photo.jpg', 'diagram.png', 'vector.svg', '--json'], env);
      assert.equal(repeated.status, 0, repeated.output);
      const repeatedPayload = JSON.parse(repeated.output) as { items: { status: string }[] };
      assert.deepEqual(
        repeatedPayload.items.map((item) => item.status),
        ['reused', 'reused', 'reused'],
      );

      fake.putAction = () => ({ kind: 'status', status: 409 });
      const conflict = await cli(root, ['media', 'upload', 'photo.jpg', '--json'], env);
      assert.equal(conflict.status, 0, conflict.output);
      assert.equal((JSON.parse(conflict.output) as { items: { status: string }[] }).items[0]!.status, 'reused');

      const correctPhoto = fake.objects.get(photo.path)!;
      fake.objects.set(photo.path, {
        bytes: Buffer.from('different bytes'),
        contentType: 'image/webp',
        cacheControl: '',
      });
      fake.putAction = () => ({ kind: 'status', status: 412 });
      const mismatch = await cli(root, ['media', 'upload', 'photo.jpg', '--json'], env);
      assert.equal(mismatch.status, 1, mismatch.output);
      assert.ok(mismatch.output.includes('holds different bytes'), mismatch.output);
      assert.ok(!mismatch.output.includes('https://media.invalid/_assets/'), 'a failed upload printed a URL');

      fake.objects.set(photo.path, correctPhoto);
      fake.putAction = () => ({ kind: 'store' });
      const plain = await cli(root, ['media', 'upload', 'photo.jpg'], env);
      assert.equal(plain.status, 0, plain.output);
      assert.equal(plain.output.trim(), `https://media.invalid${photo.path}`);

      const markdown = await cli(root, ['media', 'upload', 'photo.jpg', '--markdown'], env);
      assert.equal(markdown.status, 0, markdown.output);
      assert.equal(markdown.output.trim(), `![photo](https://media.invalid${photo.path})`);
    });
  });
});

test('anc media upload refuses unsafe, truncated, unsupported, and over-budget inputs before the network', async () => {
  await scratch('media-refuse-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, 'photo.jpg', await taggedFixture('jpeg'));
    put(root, 'truncated.png', PNG_SCREENSHOT.subarray(0, PNG_SCREENSHOT.length - 20));
    put(root, 'hostile.svg', maliciousSvg());
    put(root, 'prose.txt', 'not an image\n');
    symlinkSync(join(root, 'photo.jpg'), join(root, 'link.jpg'));
    mkdirSync(join(root, 'directory.jpg'));

    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, join(root, 'refuse.trace'));
      for (const [name, expected] of [
        ['truncated.png', 'corrupt'],
        ['hostile.svg', 'svg-script'],
        ['prose.txt', 'unsupported'],
        ['directory.jpg', 'not a regular file'],
        ['link.jpg', 'not a regular file'],
      ] as const) {
        const run = await cli(root, ['media', 'upload', name], env);
        assert.equal(run.status, 1, `${name} was accepted:\n${run.output}`);
        assert.ok(run.output.includes(expected), `${name} failed without ${expected}:\n${run.output}`);
        assert.ok(!run.output.includes(root), `${name} leaked a host path`);
      }
      assert.equal(fake.requests.length, 0, 'a refused input reached the network');

      const missing = await cli(root, ['media', 'upload', 'photo.jpg'], {
        MEDIA_ACCESS_KEY_ID: '',
        MEDIA_SECRET_ACCESS_KEY: '',
        ANC_FAKE_ORIGIN: fake.base,
      });
      assert.equal(missing.status, 1, missing.output);
      assert.ok(missing.output.includes('media credentials missing'), missing.output);
      assert.equal(fake.requests.length, 0, 'a credential refusal reached the network');
    });
  });
});

test('anc media upload fails when the public readback serves different bytes', async () => {
  await scratch('media-readback-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, 'photo.jpg', await taggedFixture('jpeg'));
    await withFake(async (fake) => {
      fake.publicAction = () => ({ kind: 'wrong-bytes', bytes: Buffer.from('not the uploaded image') });
      const run = await cli(root, ['media', 'upload', 'photo.jpg'], mediaEnvironment(fake.base, join(root, 'readback.trace')));
      assert.equal(run.status, 1, run.output);
      assert.ok(run.output.includes('served bytes that do not match its content address'), run.output);
      assert.ok(!run.output.includes('https://media.invalid/_assets/'), 'the failed upload printed a URL');
    });
  });
});

test('anc media check re-encodes a listed key whose name needed percent-encoding', async () => {
  await scratch('media-check-encoded-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, '图 表.png', PNG_SCREENSHOT);
    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, join(root, 'encoded.trace'));
      const upload = await cli(root, ['media', 'upload', '图 表.png', '--markdown'], env);
      assert.equal(upload.status, 0, upload.output);
      const markdown = upload.output.trim();
      assert.match(markdown, /^!\[图 表\]\(https:\/\/media\.invalid\/_assets\/[0-9a-f]{64}-%E5%9B%BE%20%E8%A1%A8\.webp\)$/);

      const url = markdown.slice(markdown.indexOf('https://'), -1);
      const encodedName = url.slice(url.indexOf('/_assets/') + '/_assets/'.length);
      const fileName = `${/^[0-9a-f]{64}/.exec(encodedName)![0]}-图 表.webp`;
      const [key] = [...fake.objects.keys()];
      assert.equal(key, `/_assets/${fileName}`);

      const publicPaths: string[] = [];
      fake.publicAction = (objectPath) => {
        publicPaths.push(objectPath);
        return { kind: 'normal' };
      };
      const checked = await cli(root, ['media', 'check', '--json'], env);
      assert.equal(checked.status, 0, checked.output);
      const status = JSON.parse(checked.output) as MediaCheckResult;
      assert.equal(status.ok, true);
      assert.equal(status.existingAssetsChecked, 1);
      assert.deepEqual(
        publicPaths.filter((path) => path.startsWith('/_assets/')),
        [key],
        'the check did not read the listed object back through its canonical encoded path',
      );

      put(root, 'encoded.md', `# Encoded\n\n![Hosted](${url})\n`);
      const pulled = await cli(root, ['media', 'pull', '--json'], env);
      assert.equal(pulled.status, 0, pulled.output);
      assert.deepEqual(readdirSync(join(root, '_assets')), [fileName]);
      const rewritten = readFileSync(join(root, 'encoded.md'), 'utf8');
      assert.ok(rewritten.includes(`![Hosted](_assets/${encodedName})`), rewritten);
    });
  });
});

test('anc media check proves credentials and verifies an existing public asset', async () => {
  await scratch('media-check-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, 'photo.jpg', await taggedFixture('jpeg'));
    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, join(root, 'check.trace'));
      const upload = await cli(root, ['media', 'upload', 'photo.jpg', '--json'], env);
      assert.equal(upload.status, 0, upload.output);

      const checked = await cli(root, ['media', 'check', '--json'], env);
      assert.equal(checked.status, 0, checked.output);
      assert.deepEqual(JSON.parse(checked.output) as MediaCheckResult, {
        ok: true,
        provider: 's3',
        region: 'us-east-1',
        addressing: 'path',
        bucket: BUCKET,
        endpointReachable: true,
        credentialsValid: true,
        publicBaseUrl: 'https://media.invalid',
        existingAssetsChecked: 1,
      });
      assert.ok(!checked.output.includes(ACCESS_KEY_ID) && !checked.output.includes(SECRET_ACCESS_KEY));

      const rejected = await cli(root, ['media', 'check', '--json'], {
        ...env,
        MEDIA_ACCESS_KEY_ID: 'WRONGKEY',
      });
      assert.equal(rejected.status, 1, rejected.output);
      const rejectedStatus = JSON.parse(rejected.output) as MediaCheckResult;
      assert.equal(rejectedStatus.ok, false);
      assert.equal(rejectedStatus.credentialsValid, false);
      assert.equal(rejectedStatus.endpointReachable, true);
      assert.equal(rejectedStatus.existingAssetsChecked, 0);

      fake.listAction = () => ({ kind: 'status', status: 404 });
      const missingBucket = await cli(root, ['media', 'check', '--json'], env);
      assert.equal(missingBucket.status, 1, missingBucket.output);
      assert.ok(missingBucket.output.includes('bucket was not found'), missingBucket.output);

      fake.listAction = () => ({ kind: 'redirect', location: 'https://elsewhere.invalid/' });
      const redirect = await cli(root, ['media', 'check', '--json'], env);
      assert.equal(redirect.status, 1, redirect.output);
      assert.ok(redirect.output.includes('answered with a redirect'), redirect.output);

      fake.listAction = () => ({ kind: 'body', body: '<html>not a bucket</html>', contentType: 'text/html' });
      const wrongEndpoint = await cli(root, ['media', 'check', '--json'], env);
      assert.equal(wrongEndpoint.status, 1, wrongEndpoint.output);
      assert.ok(wrongEndpoint.output.includes('did not return a bucket listing'), wrongEndpoint.output);
    });
  });
});

test('anc media commands refuse a repository without a media table', async () => {
  await scratch('media-missing-config-', async (root) => {
    put(root, 'publish.config.yaml', 'title: Notes\n');
    const run = await cli(root, ['media', 'check']);
    assert.equal(run.status, 1, run.output);
    assert.ok(run.output.includes('requires a `media:` table'), run.output);
    assert.ok(!run.output.includes(root), 'the refusal leaked a host path');
  });
});

test('anc media check accepts an empty bucket and refuses missing credentials', async () => {
  await scratch('media-check-empty-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, join(root, 'empty.trace'));
      const checked = await cli(root, ['media', 'check', '--json'], env);
      assert.equal(checked.status, 0, checked.output);
      const status = JSON.parse(checked.output) as MediaCheckResult;
      assert.equal(status.ok, true);
      assert.equal(status.existingAssetsChecked, 0);

      const before = fake.requests.length;
      const missing = await cli(root, ['media', 'check', '--json'], {
        MEDIA_ACCESS_KEY_ID: '',
        MEDIA_SECRET_ACCESS_KEY: '',
        ANC_FAKE_ORIGIN: fake.base,
      });
      assert.equal(missing.status, 1, missing.output);
      assert.ok(missing.output.includes('media credentials missing'), missing.output);
      assert.equal(fake.requests.length, before, 'the credential refusal made an extra request');
    });
  });
});

test('anc media pull archives, verifies, rewrites, dry-runs, and round-trips offline', async () => {
  await scratch('media-pull-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, 'photo.jpg', await taggedFixture('jpeg'));
    put(root, 'local.png', PNG_SCREENSHOT);
    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, join(root, 'pull.trace'));
      const upload = await cli(root, ['media', 'upload', 'photo.jpg', '--json'], env);
      assert.equal(upload.status, 0, upload.output);
      const item = (JSON.parse(upload.output) as { items: { url: string; path: string }[] }).items[0]!;

      const original = [
        '# Longevity',
        '',
        '![Local](./local.png "Local Caption")',
        '',
        `![Hosted](${item.url} "Hosted Caption")`,
        '',
        `[ref-id]: ${item.url} "Reference Caption"`,
        '',
        `Third party ![other](https://cdn.example.test/_assets/${HASH}-other.webp)`,
        '',
        '```md',
        `![Fenced](${item.url})`,
        '```',
        '',
        `Inline \`${item.url}\` stays.`,
        '',
      ].join('\n');
      put(root, 'longevity.md', original);

      const dry = await cli(root, ['media', 'pull', '--dry-run', '--json'], env);
      assert.equal(dry.status, 0, dry.output);
      assert.deepEqual(JSON.parse(dry.output), {
        filesScanned: 1,
        filesRewritten: 1,
        assetsPulled: 1,
        assetsReused: 0,
        referencesRewritten: 2,
        dryRun: true,
      });
      assert.ok(!existsSync(join(root, '_assets')), 'a dry run wrote an asset');
      assert.equal(readFileSync(join(root, 'longevity.md'), 'utf8'), original, 'a dry run rewrote the note');

      const pulled = await cli(root, ['media', 'pull', '--json'], env);
      assert.equal(pulled.status, 0, pulled.output);
      assert.deepEqual(JSON.parse(pulled.output), {
        filesScanned: 1,
        filesRewritten: 1,
        assetsPulled: 1,
        assetsReused: 0,
        referencesRewritten: 2,
        dryRun: false,
      });
      const assets = readdirSync(join(root, '_assets'));
      assert.equal(assets.length, 1);
      const assetName = assets[0]!;
      const bytes = readFileSync(join(root, '_assets', assetName));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), assetName.slice(0, 64));
      const rewritten = readFileSync(join(root, 'longevity.md'), 'utf8');
      assert.ok(rewritten.includes(`![Hosted](_assets/${assetName} "Hosted Caption")`), rewritten);
      assert.ok(rewritten.includes(`[ref-id]: _assets/${assetName} "Reference Caption"`), rewritten);
      assert.ok(rewritten.includes(`![Fenced](${item.url})`), 'pull rewrote a fenced code block');
      assert.ok(rewritten.includes(`Inline \`${item.url}\` stays.`), 'pull rewrote an inline code span');
      assert.ok(rewritten.includes(`https://cdn.example.test/_assets/${HASH}-other.webp`), 'pull rewrote a third-party URL');
      assert.ok(!pulled.output.includes(root), 'the pull JSON leaked a host path');

      put(root, 'longevity.md', original);
      const reused = await cli(root, ['media', 'pull', '--json'], env);
      assert.equal(reused.status, 0, reused.output);
      assert.equal((JSON.parse(reused.output) as { assetsReused: number }).assetsReused, 1);

      const offline = join(root, 'offline.trace');
      const build = await cli(root, ['build', '--content', '.', '--out', 'dist'], {
        ANC_NETWORK_TRACE: offline,
      });
      assert.equal(build.status, 0, build.output);
      assert.deepEqual(traceLines(offline).filter((line) => line.startsWith('fetch:')), []);
      assert.deepEqual(traceLines(offline).filter((line) => line === 'module:aws4fetch'), []);
      const html = readFileSync(join(root, 'dist', 'notes', 'longevity', 'index.html'), 'utf8');
      assert.ok(html.includes('src="/_assets/'), 'the offline build did not publish the pulled asset locally');
      assert.ok(html.includes(`cdn.example.test/_assets/${HASH}-other.webp`), 'the third-party URL was lost');
    });
  });
});

test('anc media pull refuses tampered bytes and redirects without rewriting Markdown', async () => {
  await scratch('media-pull-refuse-', async (root) => {
    put(root, 'publish.config.yaml', CONFIG);
    put(root, 'photo.jpg', await taggedFixture('jpeg'));
    await withFake(async (fake) => {
      const env = mediaEnvironment(fake.base, join(root, 'refuse.trace'));
      const upload = await cli(root, ['media', 'upload', 'photo.jpg', '--json'], env);
      assert.equal(upload.status, 0, upload.output);
      const item = (JSON.parse(upload.output) as { items: { url: string }[] }).items[0]!;
      const note = `# Note\n\n![Hosted](${item.url} "Caption")\n`;
      put(root, 'note.md', note);

      fake.publicAction = () => ({ kind: 'wrong-bytes', bytes: Buffer.from('tampered bytes') });
      const tampered = await cli(root, ['media', 'pull', '--json'], env);
      assert.equal(tampered.status, 1, tampered.output);
      assert.ok(tampered.output.includes('does not hash to the digest its URL names'), tampered.output);
      assert.equal(readFileSync(join(root, 'note.md'), 'utf8'), note);
      assert.ok(!existsSync(join(root, '_assets')));

      fake.publicAction = () => ({ kind: 'redirect', location: 'https://elsewhere.invalid/' });
      const redirected = await cli(root, ['media', 'pull', '--json'], env);
      assert.equal(redirected.status, 1, redirected.output);
      assert.ok(redirected.output.includes('answered with a redirect'), redirected.output);
      assert.equal(readFileSync(join(root, 'note.md'), 'utf8'), note);

      const escaped = await cli(root, ['media', 'pull', '--assets-dir', '../outside'], env);
      assert.equal(escaped.status, 1, escaped.output);
      assert.ok(escaped.output.includes('must stay inside the content directory'), escaped.output);
      assert.ok(!existsSync(join(root, '..', 'outside')), 'an escaping assets directory wrote outside the content root');

      // A symbolic assets directory is a destination the later offline build
      // never walks, so the pull would claim success and leave every rewritten
      // reference pointing at a file the build cannot publish.
      fake.publicAction = () => ({ kind: 'normal' });
      const outside = mkdtempSync(join(tmpdir(), 'media-pull-outside-'));
      symlinkSync(outside, join(root, '_assets'), 'dir');
      try {
        const linked = await cli(root, ['media', 'pull', '--json'], env);
        assert.equal(linked.status, 1, linked.output);
        assert.ok(linked.output.includes('must be a real directory'), linked.output);
        assert.deepEqual(readdirSync(outside), [], 'a symbolic assets directory received the asset');
        assert.equal(readFileSync(join(root, 'note.md'), 'utf8'), note);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});
