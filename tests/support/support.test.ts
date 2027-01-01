import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { test } from 'vitest';

import { contentEntry, withBacklinks } from './entry.ts';
import { carries, filesUnder, readPublishedText, treeDigest } from './fs-tree.ts';
import { git, initRepo, templateRepo } from './git.ts';
import { useScratch, writeTree } from './scratch.ts';
import { withSyntheticSnapshot } from './snapshot-db.ts';

const scratch = useScratch('support-test-');

test('tree helpers list posix paths, inflate gzip, and refuse what they cannot inflate', () => {
  const root = scratch();
  writeTree(root, { 'z.txt': 'plain', '.d/e/f.gz': gzipSync('hidden needle') });
  assert.deepEqual(filesUnder(root), ['.d/e/f.gz', 'z.txt']);
  assert.deepEqual(treeDigest(root).files.map((file) => file.path), filesUnder(root));
  assert.ok(carries(join(root, '.d/e/f.gz'), 'needle'));
  assert.ok(!carries(join(root, 'z.txt'), 'needle'));
  writeFileSync(join(root, 'broken.pf_fragment'), 'not gzip');
  assert.throws(() => readPublishedText(join(root, 'broken.pf_fragment')), /could not be inflated/);
});

test('a template repository is committed, clean, and independent per copy', () => {
  const copy = templateRepo({ 'a.md': '# A\n' }, { origin: 'https://example.invalid/r.git' });
  const first = copy(join(scratch(), 'repo'));
  writeFileSync(join(first, 'a.md'), 'changed');
  const second = copy(join(scratch(), 'repo'));
  assert.equal(git(second, 'status', '--porcelain'), '');
  assert.equal(git(second, 'log', '--format=%an %aI'), 'Fixture 2020-01-01T00:00:00Z\n');
});

test('an initialised repository is empty, independent, and never reset', () => {
  const [first, second] = [scratch(), scratch()];
  initRepo(first);
  writeTree(first, { 'a.md': '# A\n' });
  git(first, 'add', 'a.md');
  initRepo(second);
  assert.equal(git(second, 'status', '--porcelain'), '');
  assert.equal(git(second, 'symbolic-ref', 'HEAD'), 'refs/heads/main\n');
  assert.throws(() => initRepo(first), /EEXIST/);
  assert.equal(git(first, 'ls-files'), 'a.md\n');
});

test('a synthetic corpus is queryable through the adapter', async () => {
  const entries = withBacklinks([contentEntry('a', { outgoing: ['b'] }), contentEntry('b')]);
  assert.deepEqual(entries[1]!.backlinks, ['a']);
  await withSyntheticSnapshot(entries, ({ db }) => {
    assert.deepEqual(db.select('SELECT slug FROM nodes ORDER BY id').map((row) => row['slug']), ['a', 'b']);
  });
});

/** Two concurrent tests on one each-scoped scratch: the one that finishes first removes only its own. */
const concurrentScratch = useScratch('support-concurrent-');
const released = Promise.withResolvers<void>();
let slowDirectory = '';

// Order matters: the imported hook, called by the earlier test, would bind to the later one.
test.concurrent('a concurrent test keeps its scratch until it finishes', async ({ onTestFinished }) => {
  slowDirectory = concurrentScratch(onTestFinished);
  // Outlast the sibling, whose cleanup would otherwise remove this directory.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(existsSync(slowDirectory), 'a sibling removed this test\'s scratch');
  released.resolve();
});

test.concurrent('a concurrent test that finishes first leaves its sibling\'s scratch in place', async ({ onTestFinished }) => {
  assert.ok(existsSync(concurrentScratch(onTestFinished)));
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test('an each-scoped scratch is removed once its test finishes', { timeout: 5_000 }, async () => {
  await released.promise;
  assert.ok(slowDirectory !== '' && !existsSync(slowDirectory));
});
