/** Git history is the source of note creation and update dates. */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { discover } from '../scripts/markdown-to-artifact.ts';
import { collectGitDates } from '../scripts/git-dates.ts';

/** Any object id; the parser only requires the shape git prints. */
const SHA = 'a'.repeat(40);

function git(cwd: string, args: readonly string[], date?: string): string {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    },
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

function commit(cwd: string, message: string, date: string): void {
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '--quiet', '-m', message], date);
}

test('full history supplies first and last commit dates in one repository or subdirectory', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'producer-git-dates-'));
  const source = join(workspace, 'source');
  const clone = join(workspace, 'shallow');
  try {
    mkdirSync(join(source, 'notes'), { recursive: true });
    git(source, ['init', '--quiet']);
    git(source, ['config', 'user.name', 'Fixture']);
    git(source, ['config', 'user.email', 'fixture@example.invalid']);

    writeFileSync(join(source, 'notes', 'a.md'), '# A\n\nFirst.\n', 'utf8');
    writeFileSync(join(source, 'notes', '日-b.md'), '# B\n', 'utf8');
    writeFileSync(join(source, 'private.md'), '---\npublish: false\n---\n\n# Private\n', 'utf8');
    commit(source, 'first', '2024-01-02T03:04:05Z');
    writeFileSync(join(source, 'notes', 'a.md'), '# A\n\nUpdated.\n', 'utf8');
    commit(source, 'second', '2024-03-04T05:06:07Z');
    writeFileSync(join(source, 'untracked.md'), '# Untracked\n', 'utf8');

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

    git(workspace, ['clone', '--quiet', '--depth=1', pathToFileURL(source).href, clone]);
    const shallow = await discover(clone);
    const shallowEntry = shallow.entries.find((entry) => entry.slug === 'notes-a');
    assert.equal(shallowEntry?.created, undefined, 'a shallow clone asserted a false creation date');
    assert.equal(shallowEntry?.updated, '2024-03-04T05:06:07Z');
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a committer offset is normalised to UTC rather than published', async () => {
  // `%cI` spells the committer's local offset, which says where they were when
  // they committed. The instant survives; the location does not.
  const directory = mkdtempSync(join(tmpdir(), 'producer-git-offset-'));
  try {
    git(directory, ['init', '--quiet']);
    git(directory, ['config', 'user.name', 'Fixture']);
    git(directory, ['config', 'user.email', 'fixture@example.invalid']);
    writeFileSync(join(directory, 'note.md'), '# Note\n', 'utf8');
    commit(directory, 'first', '2024-01-02T11:04:05+08:00');
    const [entry] = (await discover(directory)).entries;
    assert.equal(entry?.created, '2024-01-02T03:04:05Z');
    assert.equal(entry?.updated, '2024-01-02T03:04:05Z');
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a directory outside git remains honestly undated', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'producer-no-git-dates-'));
  try {
    writeFileSync(join(directory, 'note.md'), '# Note\n', 'utf8');
    const found = await discover(directory);
    assert.equal(found.entries[0]?.created, undefined);
    assert.equal(found.entries[0]?.updated, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The history scan no longer has a byte ceiling.
 *
 * The producer used to collect `git log` through a 64 MiB `spawnSync` buffer.
 * A repository past that size made the child fail, and the caller published the
 * failure as "no dates": every note silently lost `created` and `updated`, with
 * no count and no error. This drives the parser the production scan feeds —
 * `collectGitDates` — with a stream larger than that old ceiling, split at
 * offsets that do not align with record boundaries, and asserts the dates the
 * old path returned an empty map for.
 *
 * A synthetic stream rather than a real 64 MiB repository: the ceiling is gone
 * from the production path (`spawn` has no buffer), and the parser is where the
 * records are folded. The real spawn path stays covered by the repository tests
 * above.
 */
test('a history larger than the old fixed buffer still yields every date', async () => {
  const record = (date: string): string => `\x1e${SHA}\x1f${date}\x1f\0notes/a.md\0`;
  const newest = '2026-01-02T03:04:05Z';
  const oldest = '2020-01-02T03:04:05Z';
  const recordBytes = Buffer.byteLength(record(oldest), 'utf8');
  const totalBytes = 70 * 1024 * 1024;
  const count = Math.ceil(totalBytes / recordBytes);

  async function* history(): AsyncIterable<string> {
    // One newest record, then enough repeats to cross 64 MiB. Chunks are cut at
    // a size that is not a multiple of the record length, so a record straddles
    // most chunk boundaries and the carry path executes.
    let emitted = 0;
    const chunkSize = 65_537;
    let pooled = record(newest);
    for (let index = 0; index < count; index += 1) {
      pooled += record(oldest);
      while (pooled.length >= chunkSize) {
        emitted += chunkSize;
        yield pooled.slice(0, chunkSize);
        pooled = pooled.slice(chunkSize);
      }
    }
    if (pooled !== '') yield pooled;
    assert.ok(emitted > 64 * 1024 * 1024, `the stream emitted only ${emitted} bytes`);
  }

  const dates = await collectGitDates(history(), ['notes/a.md']);
  assert.equal(dates.size, 1, 'the large history produced no dates at all');
  assert.equal(dates.get('notes/a.md')?.updated, newest);
  assert.equal(dates.get('notes/a.md')?.created, oldest);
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
