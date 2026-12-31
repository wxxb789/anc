/**
 * The preview's marker checks, each of which had only ever been asserted in the
 * direction that cannot fail.
 *
 * `anc preview` refuses a directory unless it carries exactly one regular
 * `data/site.<sha256>.sqlite` whose bytes start with the SQLite header, hash to
 * the digest in their own name, and carry ANC's `application_id` and
 * `user_version`. `tests/preview-server.test.ts` plants a valid marker and
 * proves the guard accepts it; before this file nothing planted an invalid one,
 * so deleting the header check, the digest comparison, or either format
 * comparison left the whole suite green.
 *
 * **Measured, one mutation at a time:** replacing the header condition with
 * `false` reds the invalid-bytes gate alone, whose fixture then refuses as
 * `preview-snapshot-digest`; inverting the digest comparison reds all four,
 * because every gate here asserts acceptance first on an unmutated marker;
 * dropping the `application_id` comparison reds the foreign-application-id
 * gate alone; and dropping the `user_version` comparison reds the
 * foreign-user-version gate alone. The single-gate reds are the evidence that
 * each fixture reaches the branch it names; the digest mutation's four reds are
 * its own control working.
 *
 * Later gates extend the same guard in both directions: a directory holding
 * two digest-named candidates is refused as a count — the count reaches
 * `detail`, and the message a log inherits names no digest and no host directory
 * — and the empty corpus, which `validateArtifact` admits as
 * `{ version: 1, entries: [] }`, is accepted once the build's own
 * `buildSnapshotFromEntries` and `copySnapshotToOutput` have put it at
 * `data/site.<sha256>.sqlite`.
 *
 * No server is started here. `resolveArtifactDirectory` is the guard the binary
 * calls before `startPreview` opens a socket, so the refusals are measured
 * without a Vite preview's cold start; `tests/preview-server.test.ts` keeps the
 * served-directory half.
 *
 * The `preview-snapshot-unreadable` branch is reached with a planted file
 * through its read failure, not its open failure: `node:sqlite` opens a file
 * whose first 16 bytes are the SQLite magic and whose remainder is garbage, so
 * the constructor succeeds and the failure surfaces at the `PRAGMA` prepare,
 * where `scripts/preview-site.ts` now names it `preview-snapshot-unreadable`.
 * A gate that cannot make its branch fire would be the very shape this file
 * exists to remove.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { DatabaseSync } from '../src/lib/sqlite.ts';
import {
  SNAPSHOT_APPLICATION_ID,
  SNAPSHOT_FILE_PATTERN,
  SNAPSHOT_USER_VERSION,
  snapshotFileName,
} from '../src/lib/snapshot.ts';
import { resolveArtifactDirectory } from '../scripts/preview-site.ts';
import { ROOT } from './support/cli.ts';
import { markBuiltSite } from './support/preview-marker.ts';
import { useScratch } from './support/scratch.ts';
import { mutateSnapshotMarker, snapshotPath } from './support/snapshot.ts';

const temporary = useScratch('anc-preview-marker-');

/** A directory carrying a real marker and an entry page, and nothing else. */
const markerDirectory = (): string => markBuiltSite(temporary()).directory;

/** The error `resolveArtifactDirectory` refused with, or `undefined` if it accepted. */
function refusal(directory: string): (Error & { code?: string; detail?: string }) | undefined {
  try {
    resolveArtifactDirectory(directory, ROOT);
    return undefined;
  } catch (error) {
    assert.ok(error instanceof Error, 'the refusal was not an Error');
    return error as Error & { code?: string; detail?: string };
  }
}

/** Accept the unmutated marker first, so a refusal is about the mutation. */
function acceptedMarker(): string {
  const directory = markerDirectory();
  assert.equal(resolveArtifactDirectory(directory, ROOT), directory, 'the fixture was refused before it was mutated');
  return directory;
}

/** A digest-shaped name that differs from the marker's own. */
function foreignName(marker: string): string {
  const match = SNAPSHOT_FILE_PATTERN.exec(basename(marker));
  assert.ok(match, 'the marker is not named site.<digest>.sqlite');
  const digest = match[1]!;
  return snapshotFileName(`${digest[0] === '0' ? '1' : '0'}${digest.slice(1)}`);
}

function setPragma(directory: string, pragma: string, value: number): void {
  mutateSnapshotMarker(directory, (path) => {
    const database = new DatabaseSync(path);
    try {
      database.exec(`PRAGMA ${pragma} = ${value}`);
    } finally {
      database.close();
    }
  });
}

const MARKER_MUTATIONS: readonly { name: string; code: string; mutate(directory: string): void }[] = [
  {
    name: 'its bytes are not SQLite',
    code: 'preview-snapshot-invalid',
    // 128 bytes, so the header comparison is reached rather than the length guard.
    mutate: (directory) => writeFileSync(snapshotPath(directory), 'x'.repeat(128)),
  },
  {
    name: 'its bytes do not hash to the digest in its name',
    code: 'preview-snapshot-digest',
    mutate: (directory) => {
      const marker = snapshotPath(directory);
      renameSync(marker, join(directory, ...foreignName(marker).split('/')));
    },
  },
  {
    name: "application_id is not ANC's",
    code: 'preview-snapshot-format',
    mutate: (directory) => setPragma(directory, 'application_id', SNAPSHOT_APPLICATION_ID + 1),
  },
  {
    name: "user_version is not the reader's",
    code: 'preview-snapshot-format',
    mutate: (directory) => setPragma(directory, 'user_version', SNAPSHOT_USER_VERSION + 1),
  },
  {
    name: 'it opens but its pages cannot be read',
    code: 'preview-snapshot-unreadable',
    // A valid 16-byte header and garbage, named by the digest of exactly those
    // bytes; `node:sqlite` opens lazily, so the refusal comes from the read.
    mutate: (directory) => {
      rmSync(snapshotPath(directory));
      const bytes = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(112, 0x41)]);
      const marker = join(directory, ...snapshotFileName(createHash('sha256').update(bytes).digest('hex')).split('/'));
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, bytes);
    },
  },
  {
    name: 'its header declares WAL',
    code: 'preview-snapshot-format',
    mutate: (directory) => {
      mutateSnapshotMarker(directory, (path) => {
        const bytes = readFileSync(path);
        bytes[18] = 2;
        bytes[19] = 2;
        writeFileSync(path, bytes);
      });
    },
  },
];

test.for(MARKER_MUTATIONS)('the marker is refused when $name', ({ code, mutate }) => {
  const directory = acceptedMarker();
  mutate(directory);
  assert.equal(refusal(directory)?.code, code);
});

test('a journal sidecar is refused before the driver can generate one', () => {
  const directory = acceptedMarker();
  const data = join(directory, 'data');
  // Measured before this check existed: opening read-only made SQLite attempt
  // recovery and create a `-shm` file inside the served directory.
  writeFileSync(`${snapshotPath(directory)}-wal`, 'journal bytes', 'utf8');
  const members = readdirSync(data).sort();
  assert.equal(refusal(directory)?.code, 'preview-snapshot-format', 'a WAL sidecar was accepted');
  assert.deepEqual(readdirSync(data).sort(), members, 'recognition changed the files beside the snapshot');
});

test('a directory holding two snapshot candidates is refused as a count', () => {
  const directory = acceptedMarker();
  const marker = snapshotPath(directory);
  copyFileSync(marker, join(directory, ...foreignName(marker).split('/')));

  const refused = refusal(directory);
  assert.ok(refused !== undefined, 'a directory with two snapshot candidates was accepted');
  assert.equal(refused.code, 'preview-directory-not-an-artifact');
  assert.equal(
    refused.message,
    'not a built site: the directory named by --dist does not carry exactly one ' +
      'data/site.<sha256>.sqlite snapshot, so it was not produced by this tool. ' +
      'Refusing to serve it — a directory of notes served on a port publishes every ' +
      'file in it. Name the build output directory instead; the default is `dist`.',
    'the refusal was not the count message this branch declares',
  );
  // The count goes to `detail`, which nothing prints.
  assert.ok(refused.detail?.endsWith('2 snapshot candidate(s)'), `the count did not reach the detail: ${refused.detail}`);
  assert.doesNotMatch(refused.message, /[0-9a-f]{64}/, 'the refusal put a digest on the stream');
  assert.ok(!refused.message.includes(directory), 'the refusal put the served directory on the stream');
});

/**
 * `preview()` pointed at a plain directory served `/.env` and `/private/salary.md`
 * at 200, so a directory this tool did not build is refused before a socket opens.
 * `--dist` may also name a withheld directory, and the message reaches a log: the
 * path belongs on `detail` only.
 */
test('a directory of notes, or a missing one, is refused without naming it', () => {
  const notes = temporary();
  mkdirSync(join(notes, 'private'));
  writeFileSync(join(notes, '.env'), 'SECRET=zzq\n', 'utf8');
  writeFileSync(join(notes, 'private', 'salary.md'), '# private\n', 'utf8');
  const absent = join(notes, 'zzqwithheldname');
  assert.ok(!existsSync(absent) && !existsSync(join(notes, 'data')), 'the fixture is not the case under test');

  for (const [directory, code] of [
    [notes, 'preview-directory-not-an-artifact'],
    [absent, 'preview-directory-not-found'],
  ] as const) {
    const thrown = refusal(directory);
    assert.equal(thrown?.code, code);
    assert.doesNotMatch(thrown.message, /zzqwithheldname/, 'the refusal echoed the directory the user named');
    assert.doesNotMatch(thrown.message, /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/, 'the refusal put a host path on the stream');
    assert.ok(thrown.detail?.includes(directory), 'the path reached neither the stream nor the detail');
  }

  // The same directory is accepted once it carries the marker.
  markBuiltSite(notes);
  assert.equal(resolveArtifactDirectory(notes, ROOT), notes, 'a marked directory was still refused');
});

/** `{ version: 1, entries: [] }` is an accepted corpus, so its snapshot must preview. */
test('an empty corpus produces a snapshot the preview accepts', () => {
  const { directory, nodes } = markBuiltSite(temporary(), []);
  assert.equal(nodes, 0, 'the empty corpus produced a snapshot with nodes in it');
  assert.equal(resolveArtifactDirectory(directory, ROOT), directory, 'the empty-corpus artifact was refused');
});
