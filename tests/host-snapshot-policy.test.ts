/**
 * Which URLs of a real build the shipped cache policy makes immutable (goal
 * 0007, row "Host snapshot policy").
 *
 * `public/_headers` is the only place the cache policy is written down, and
 * `tests/deployment.test.ts` reads it as a document. This applies its rules to
 * the paths a real build emits: only content-addressed URLs are immutable, and
 * everything else, the digest-named snapshot included, names no `Cache-Control`
 * and so keeps the host's revalidating default. Served headers under a real
 * browser are gated by `tests/csp-meta.test.ts` and
 * `tests/preview-integrity.test.ts`.
 */

import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { beforeAll, test } from 'vitest';

import { headersFor, workerScriptPath } from './support/browser-site.ts';
import { snapshotPath } from './support/snapshot.ts';
import { unicodeSite } from './support/snapshot-corpus.ts';
import { filesUnder } from './support/fs-tree.ts';

const IMMUTABLE = 'public, max-age=31536000, immutable';

let dist: string;
let files: string[];

beforeAll(async () => {
  dist = await unicodeSite();
  files = filesUnder(dist);
}, 180_000);

/** Every emitted path matching `pattern`; an empty set would make its policy claim vacuous. */
function emitted(pattern: RegExp): string[] {
  const matched = files.filter((file) => pattern.test(file)).map((file) => `/${file}`);
  assert.ok(matched.length > 0, `the build emitted nothing matching ${pattern}`);
  return matched;
}

test.each([
  ['the Worker chunk', () => [workerScriptPath(dist)]],
  ['the digest-named WASM binary', () => emitted(/^wasm\/sqlite3\.[0-9a-f]{64}\.wasm$/)],
  ['content-addressed images', () => emitted(/^_assets\/[0-9a-f]{64}-/)],
])('%s is cached immutably', (_name, paths) => {
  for (const path of paths()) assert.equal(headersFor(path)['Cache-Control'], IMMUTABLE, path);
});

test.each([
  // The route as a reader requests it, not the file behind it.
  ['HTML routes', () => ['/', '/notes/日记-今天/']],
  // Stable-named and rewritten every build: immutable would break search after a republish.
  ['stable-named Pagefind metadata', () => emitted(/^pagefind\/(?:pagefind-entry\.json|wasm\..+\.pagefind)$/)],
  [
    'stable-named WASM members',
    () => [...emitted(/^wasm\/sqlite3-worker1\.mjs$/), ...emitted(/^wasm\/sqlite3-opfs-async-proxy\.js$/)],
  ],
  // A page that predates a redeploy must be told its snapshot is gone.
  ['the digest-named snapshot', () => [`/data/${basename(snapshotPath(dist))}`]],
])('%s keep the revalidating default', (_name, paths) => {
  for (const path of paths()) assert.equal(headersFor(path)['Cache-Control'], undefined, path);
});

test('no rule overrides the content type the host infers for the runtime assets', () => {
  // `nosniff` refuses a mistyped Worker or WASM binary, leaving only the static fallback.
  const paths = [workerScriptPath(dist), ...emitted(/^wasm\//), `/data/${basename(snapshotPath(dist))}`];
  for (const path of paths) assert.equal(headersFor(path)['Content-Type'], undefined, path);
});
