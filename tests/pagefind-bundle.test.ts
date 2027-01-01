/**
 * The Pagefind bundle must be complete before the build judges it.
 *
 * `scripts/run-pagefind.ts` documents the measured reason. `writeFiles`
 * resolved before its writes were on disk: the manifest was the first member a
 * gate caught (the poll that grew from that covered one member of many), a
 * partial content-addressed member then failed the secret scanner with `could
 * not inflate one output member`, and two builds of one corpus hashed
 * differently because a tree was read mid-write. The indexer child is closed
 * after indexing, so a member still landing can be abandoned forever.
 *
 * The producer now writes the indexer's authored `getFiles()` bundle itself and
 * reports success only after every member is closed. These tests prove the
 * writer covers nested members byte-for-byte, repairs a partial member, and
 * that the real `indexWithPagefind` path leaves a complete, decodable bundle —
 * a guard that only ever saw complete bundles would measure nothing.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { test } from 'vitest';
import { indexWithPagefind, writePagefindBundle } from '../scripts/run-pagefind.ts';
import { isGzip } from '../scripts/snapshot-rows.ts';
import { filesUnder } from './support/fs-tree.ts';
import { useScratch } from './support/scratch.ts';

const scratch = useScratch('pagefind-bundle-');

test('the authored bundle reaches every member, nested paths included, and replaces a partial one', () => {
  const bundle = join(scratch(), 'pagefind');
  const files = [
    { path: 'pagefind-entry.json', content: Buffer.from('{"version":"probe"}') },
    { path: 'index/en_probe.pf_index', content: Buffer.from([0x1f, 0x8b, 0x08, 0x00]) },
    { path: 'fragment/en_probe.pf_fragment', content: Buffer.from('fragment bytes') },
  ];
  // A member an interrupted writer left behind: starts like a gzip stream and is not one.
  mkdirSync(join(bundle, 'index'), { recursive: true });
  writeFileSync(join(bundle, 'index', 'en_probe.pf_index'), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]));
  writePagefindBundle(bundle, files);

  assert.deepEqual(
    filesUnder(bundle),
    files.map((file) => file.path).sort(),
    'the bundle does not hold exactly the authored members',
  );
  for (const file of files) {
    assert.deepEqual(readFileSync(join(bundle, file.path)), file.content, `${file.path} was not written byte-for-byte`);
  }
});

test('indexWithPagefind leaves a complete, decodable bundle', async () => {
  const root = scratch();
  writeFileSync(
    join(root, 'index.html'),
    '<html><head><title>Bundle page</title></head><body><h1>Bundle page</h1><p>Indexed body text.</p></body></html>',
    'utf8',
  );

  const pages = await indexWithPagefind(root);
  assert.equal(pages, 1, 'the indexer did not count the one page');

  const bundle = join(root, 'pagefind');
  const members = filesUnder(bundle).map((member) => join(bundle, member));
  assert.ok(members.length >= 4, `the bundle holds only ${members.length} members, which is not a Pagefind bundle`);

  const manifest = JSON.parse(readFileSync(join(bundle, 'pagefind-entry.json'), 'utf8')) as {
    languages?: Record<string, unknown>;
  };
  assert.ok(Object.keys(manifest.languages ?? {}).length > 0, 'the manifest does not describe any indexed language');

  const gzipMembers = members.flatMap((path) => {
    const bytes = readFileSync(path);
    return isGzip(bytes) ? [bytes] : [];
  });
  assert.ok(gzipMembers.length > 0, 'no gzip member was written, so the decode check would be vacuous');
  for (const bytes of gzipMembers) gunzipSync(bytes);
});
