/**
 * Goal 0013 through the shipped binary: opt-in only, ordered, and reversible.
 *
 * These gates spawn `bin/anc.mjs` because the properties are about the command a
 * stranger runs: an ordinary build with credentials exported and a `media:`
 * table present makes no request and loads no signer, and a failed publication
 * leaves the previous `dist/` in place. `tests/support/network-trace.mjs` records
 * every `fetch` and `aws4fetch` resolution and maps the documentation hosts to
 * the protocol fake. Retry, reuse, and new-digest behaviour are the publisher's
 * and the producer's (`media-r2`, `media-pipeline`).
 *
 * Every test builds its own copy of one reviewed repository, so they run
 * concurrently.
 */

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { prepareLocalMedia } from '../scripts/media-preparation.ts';
import { NETWORK_TRACE_PRELOAD, runAncAsync, spawnAnc } from './support/cli.ts';
import { treeDigest } from './support/fs-tree.ts';
import { templateRepo } from './support/git.ts';
import { PNG_SCREENSHOT, PNG_SECOND, PNG_THIRD, PNG_UNICODE } from './support/media.ts';
import { ACCESS_KEY_ID, CREDENTIAL_ENV, SECRET_ACCESS_KEY, mediaYaml, sha256, traceLines, withFake } from './support/media-r2.ts';
import { useScratch, writeText } from './support/scratch.ts';

const EXTERNAL = `https://cdn.example.test/_assets/${'ab'.repeat(32)}-pic.webp`;
const EXCLUDE = 'exclude:\n  - "drafts/**"\n  - "private/**"\n';
const PROSE = 'This published note has enough prose for the search index.';

const ALPHA = `# Alpha\n\n${PROSE}\n\n![Local](./one.png "Local Caption")\n\n![Remote](${EXTERNAL} "Remote Caption")\n`;

const reviewedRepo = templateRepo(
  {
    'publish.config.yaml': mediaYaml('r2', EXCLUDE),
    'alpha.md': ALPHA,
    'beta.md': `# Beta\n\n${PROSE}\n\n![Two](two.png)\n`,
    // Withheld by frontmatter and by pattern: neither image may reach the bucket.
    'held.md': '---\npublish: false\n---\n\n# Held\n\n![Secret](secret.png)\n',
    'drafts/roadmap.md': '# Roadmap\n\n![Draft](../draft.png)\n',
    'private/hush.png': PNG_UNICODE,
    'one.png': PNG_SCREENSHOT,
    'two.png': PNG_SECOND,
    'secret.png': PNG_THIRD,
    'draft.png': PNG_UNICODE,
  },
  { reviewed: true },
);

const scratch = useScratch('r2-build-', 'all');
const repository = (): string => reviewedRepo(join(scratch(), 'repo'));

// Deliberately no ASTRO_TELEMETRY_DISABLED: the binary itself must disable
// Astro's telemetry, and the network trace is the evidence.
const cli = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  runAncAsync(cwd, args, {
    env: { ...CREDENTIAL_ENV, ANC_NETWORK_TRACE: join(cwd, '..', 'network.trace'), ...env },
    preload: NETWORK_TRACE_PRELOAD,
  });
const trace = (root: string): string[] => traceLines(join(root, '..', 'network.trace'));
const publish = (root: string, provider: 'r2' | 's3', env: NodeJS.ProcessEnv) =>
  cli(root, ['build', '--release', '--media', provider], env);
const noteHtml = (root: string, slug = 'alpha'): string =>
  readFileSync(join(root, 'dist', 'notes', slug, 'index.html'), 'utf8');

/** A stand-in for the last good output: a promotion would replace the whole directory. */
function previousOutput(root: string): () => void {
  writeText(root, 'dist/index.html', 'previous good output\n');
  const before = treeDigest(join(root, 'dist'));
  return () => assert.deepEqual(treeDigest(join(root, 'dist')), before, 'the failed run replaced the previous output');
}

const publishedPath = async (bytes: Uint8Array, name: string): Promise<string> => {
  const result = await prepareLocalMedia(Buffer.from(bytes), name);
  return result.ok ? result.media.url : assert.fail(result.reason);
};

test.concurrent('an ordinary build and its preview stay offline with the media table and credentials present', async () => {
  const root = repository();
  const build = await cli(root, ['build']);
  assert.equal(build.status, 0, build.output);
  assert.ok(noteHtml(root).includes('src="/_assets/'), 'the ordinary build did not stay same-origin');
  assert.deepEqual(trace(root), [], 'an ordinary build reached the network or loaded the signer');

  const preview = spawnAnc(root, ['preview', '--dist', 'dist', '--port', '0'], {
    preload: NETWORK_TRACE_PRELOAD,
    env: { ...CREDENTIAL_ENV, ANC_NETWORK_TRACE: join(root, '..', 'network.trace') },
  });
  try {
    let announced = '';
    preview.stdout.setEncoding('utf8');
    // The child's own line ends the wait; the signal only bounds a silent child.
    const signal = AbortSignal.timeout(30_000);
    let port: string | undefined;
    while (port === undefined) {
      assert.equal(preview.exitCode, null, `preview exited before announcing: ${announced}`);
      const [chunk] = (await once(preview.stdout, 'data', { signal })) as [string];
      announced += chunk;
      port = /^preview: http:\/\/localhost:(\d+)\/\r?$/m.exec(announced)?.[1];
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/notes/alpha/`)).status, 200);
  } finally {
    if (preview.exitCode === null && preview.signalCode === null) {
      preview.kill('SIGINT');
      await once(preview, 'exit');
    }
  }
  assert.deepEqual(trace(root), [], 'preview reached the network or loaded the signer');
});

test.concurrent('a release without --media stays offline and same-origin', async () => {
  const root = repository();
  const release = await cli(root, ['build', '--release']);
  assert.equal(release.status, 0, release.output);
  assert.ok(noteHtml(root).includes('src="/_assets/'), 'a release build without --media changed delivery');
  assert.deepEqual(trace(root), [], 'a release build without --media reached the network');
});

test.concurrent('argument, provider and excluded-asset refusals happen before any request', async () => {
  const root = repository();
  await withFake(async (fake) => {
    const env = { ANC_FAKE_ORIGIN: fake.base };

    const unreleased = await cli(root, ['build', '--media', 'r2'], env);
    assert.equal(unreleased.status, 1);
    assert.ok(unreleased.output.includes('only available with --release'), unreleased.output);
    assert.ok(!unreleased.output.includes('report:'), 'an argument refusal pointed at a report it never opened');

    const mismatch = await publish(root, 's3', env);
    assert.equal(mismatch.status, 1, mismatch.output);
    assert.ok(mismatch.output.includes('does not match media.provider r2'), mismatch.output);

    const intact = previousOutput(root);
    writeText(root, 'alpha.md', `${ALPHA}\n![Hush](private/hush.png)\n`);
    const excluded = await publish(root, 'r2', env);
    assert.equal(excluded.status, 1, excluded.output);
    assert.match(excluded.output, /1 excluded/, excluded.output);
    intact();

    assert.equal(fake.requests.length, 0, 'a refused build reached the network');
  });
});

test.concurrent('missing credentials fail after the local gates and preserve the previous output', async () => {
  const root = repository();
  const intact = previousOutput(root);
  await withFake(async (fake) => {
    const missing = await publish(root, 'r2', {
      ANC_FAKE_ORIGIN: fake.base,
      MEDIA_ACCESS_KEY_ID: undefined,
      MEDIA_SECRET_ACCESS_KEY: undefined,
    });
    assert.equal(missing.status, 1, missing.output);
    assert.equal(fake.requests.length, 0);
  });
  intact();
  const report = JSON.parse(
    readFileSync(join(root, '.git', 'publish-report', 'content-report.json'), 'utf8'),
  ) as { failure: { code: string } | null };
  assert.equal(report.failure?.code, 'media-credentials-missing');
});

test.concurrent('a failing upload in the middle of a set fails the run and leaves the previous output', async () => {
  const root = repository();
  const intact = previousOutput(root);
  const onePath = await publishedPath(PNG_SCREENSHOT, 'one.png');
  const twoPath = await publishedPath(PNG_SECOND, 'two.png');
  await withFake(async (fake) => {
    fake.putAction = (path) => (path === twoPath ? { kind: 'status', status: 500 } : { kind: 'store' });
    const failed = await publish(root, 'r2', { ANC_FAKE_ORIGIN: fake.base });
    assert.equal(failed.status, 1, failed.output);
    assert.ok(!failed.output.includes('site written'), 'a failed run reported a written site');
    assert.ok(!failed.output.includes(SECRET_ACCESS_KEY) && !failed.output.includes(ACCESS_KEY_ID));
    assert.ok(fake.objects.has(onePath), 'the good upload did not remain as a harmless orphan');
    assert.ok(!fake.objects.has(twoPath), 'the failing object was stored after all');
  });
  intact();
});

test.concurrent('an opted-in s3 release uploads only referenced images and emits absolute HTTPS URLs', async () => {
  const root = repository();
  writeText(root, 'publish.config.yaml', mediaYaml('s3', EXCLUDE));
  const paths = [await publishedPath(PNG_SCREENSHOT, 'one.png'), await publishedPath(PNG_SECOND, 'two.png')];
  await withFake(async (fake) => {
    const run = await publish(root, 's3', { ANC_FAKE_ORIGIN: fake.base });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /^media: 2 referenced, 2 uploaded, 0 already present, 2 verified\r?$/m);

    // One object and one upload body per referenced image: a withheld or
    // external image would make either set larger.
    assert.deepEqual([...fake.objects.keys()].sort(), [...paths].sort());
    assert.deepEqual(
      [...fake.putBodies].sort(),
      paths.map((path) => sha256(readFileSync(join(root, 'dist', path)))).sort(),
    );

    const html = noteHtml(root);
    assert.ok(html.includes(`src="https://media.invalid${paths[0]}"`), html);
    assert.ok(!html.includes('src="/_assets/'), 'the opted-in HTML kept a same-origin image path');
    assert.match(html, /<figure class="image-figure"><img [^>]*alt="Local"[^>]*\/><figcaption>Local Caption<\/figcaption>/);
    assert.ok(html.includes(`<img src="${EXTERNAL}" alt="Remote"`), 'the external image lost its absolute URL');
    assert.match(html, /<figcaption>Remote Caption<\/figcaption>/);
    assert.match(readFileSync(join(root, 'dist', '_headers'), 'utf8'), /img-src 'self' data: https:/);

    const lines = trace(root);
    for (const expected of ['module:aws4fetch', 'fetch:PUT:https://r2.invalid/', 'fetch:GET:https://media.invalid/_assets/']) {
      assert.ok(lines.some((line) => line.startsWith(expected)), `not recorded: ${expected} in ${lines.join(', ')}`);
    }
  });
});
