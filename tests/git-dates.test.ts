/** Git history is the source of note creation and update dates. */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { discover } from '../scripts/markdown-to-artifact.ts';
import { collectGitDates } from '../scripts/git-dates.ts';
import { commitAll, git, initRepo } from './support/git.ts';
import { useScratch, writeText } from './support/scratch.ts';

const scratch = useScratch('producer-git-');

/** Any object id; the parser only requires the shape git prints. */
const SHA = 'a'.repeat(40);

test('full history supplies first and last commit dates in one repository or subdirectory', async () => {
  const workspace = scratch();
  const source = join(workspace, 'source');
  const clone = join(workspace, 'shallow');
  initRepo(source);

  writeText(source, 'notes/a.md', '# A\n\nFirst.\n');
  writeText(source, 'notes/日-b.md', '# B\n');
  writeText(source, 'private.md', '---\npublish: false\n---\n\n# Private\n');
  // `%cI` spells the committer's local offset, which says where they were: the
  // instant is published, normalised to UTC, and the offset is not.
  commitAll(source, 'first', '2024-01-02T11:04:05+08:00');
  writeText(source, 'notes/a.md', '# A\n\nUpdated.\n');
  commitAll(source, 'second', '2024-03-04T00:06:07-05:00');
  writeText(source, 'untracked.md', '# Untracked\n');

  const full = await discover(source);
  const tracked = full.entries.find((entry) => entry.slug === 'notes-a');
  const nonAscii = full.entries.find((entry) => entry.slug === 'notes-日-b');
  const untracked = full.entries.find((entry) => entry.slug === 'untracked');
  assert.equal(tracked?.created, '2024-01-02T03:04:05Z');
  assert.equal(tracked?.updated, '2024-03-04T05:06:07Z');
  assert.equal(nonAscii?.created, '2024-01-02T03:04:05Z');
  assert.equal(nonAscii?.updated, '2024-01-02T03:04:05Z');
  assert.equal(untracked?.created, undefined);
  assert.equal(untracked?.updated, undefined);
  assert.ok(!full.entries.some((entry) => entry.slug === 'private'));
  assert.ok(full.dropped.some((row) => row.path === 'private.md' && row.reason === 'excluded-by-frontmatter'));

  const nested = await discover(join(source, 'notes'));
  const nestedTracked = nested.entries.find((entry) => entry.slug === 'a');
  const nestedNonAscii = nested.entries.find((entry) => entry.slug === '日-b');
  assert.equal(nestedTracked?.created, '2024-01-02T03:04:05Z');
  assert.equal(nestedTracked?.updated, '2024-03-04T05:06:07Z');
  assert.equal(nestedNonAscii?.created, '2024-01-02T03:04:05Z');

  git(workspace, 'clone', '--quiet', '--depth=1', pathToFileURL(source).href, clone);
  const shallow = await discover(clone);
  const shallowEntry = shallow.entries.find((entry) => entry.slug === 'notes-a');
  assert.equal(shallowEntry?.created, undefined, 'a shallow clone asserted a false creation date');
  assert.equal(shallowEntry?.updated, '2024-03-04T05:06:07Z');
});

test('a directory outside git remains honestly undated', async () => {
  const directory = scratch();
  writeText(directory, 'note.md', '# Note\n');
  const found = await discover(directory);
  assert.equal(found.entries[0]?.created, undefined);
  assert.equal(found.entries[0]?.updated, undefined);
});

test('the stream parser carries a record split across chunks', async () => {
  // The last two records are legal POSIX filenames that begin with the header
  // sentinel: one looks like a bare timestamp, one looks like a full header but
  // lacks the terminator. Both must be read as paths, not as commit headers.
  const chunks = [
    `\x1e${SHA.slice(0, 20)}`,
    `${SHA.slice(20)}\x1f2024-01-02T03:04:0`,
    '5+00:00\x1f\0notes/',
    'a.md\0notes/b.md\0',
    '\x1e2024-01-02T03:04:05Z\0',
    '\x1e2024-01-02T03:04:05+00:00\0',
  ];
  const dates = await collectGitDates(
    (async function* () {
      yield* chunks;
    })(),
    ['notes/a.md', 'notes/b.md', '\x1e2024-01-02T03:04:05Z', '\x1e2024-01-02T03:04:05+00:00'],
  );
  assert.deepEqual(dates.get('notes/a.md'), {
    updated: '2024-01-02T03:04:05Z',
    created: '2024-01-02T03:04:05Z',
  });
  assert.deepEqual(dates.get('notes/b.md'), {
    updated: '2024-01-02T03:04:05Z',
    created: '2024-01-02T03:04:05Z',
  });
  for (const path of ['\x1e2024-01-02T03:04:05Z', '\x1e2024-01-02T03:04:05+00:00']) {
    assert.deepEqual(
      dates.get(path),
      { updated: '2024-01-02T03:04:05Z', created: '2024-01-02T03:04:05Z' },
      `${JSON.stringify(path)} was mistaken for a commit header`,
    );
  }
});
