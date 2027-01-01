/**
 * Row-aware secret scanning over the public snapshot.
 *
 * A credential can live in a SQLite value that no raw or gzip byte read spells:
 * a BLOB stored as gzip, or a value split across an overflow-page boundary. The
 * pinned Gitleaks must see the reconstructed text, so these gates plant each
 * shape and assert the scan fails for the right reason without printing the
 * secret, the digest, or a host path.
 *
 * **Every fixture here is scanner-only.** They carry table and value shapes the
 * accepted snapshot never emits — a 9,000-byte body, a BLOB table — and exist
 * solely to prove the instrument reconstructs values the file's bytes do not
 * spell. They are labelled here rather than in each test so the boundary is one
 * sentence a reviewer can check against the shipped schema.
 *
 * Requires the pinned Gitleaks on `PATH`, as `tests/secret-scan.test.ts` does.
 */

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { DatabaseSync } from '../src/lib/sqlite.ts';
import { scanSecrets } from '../scripts/scan-secrets.ts';
import { expectBuildFailure } from './support/cli.ts';
import { PAT_A, PAT_B } from './support/privacy-secrets.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const scratch = useScratch('anc-secret-db-');

/** A scratch output carrying one digest-named snapshot and an entry page. */
function scratchWithSnapshot(build: (database: DatabaseSync, path: string) => void): {
  directory: string;
  data: string;
  file: string;
  digest: string;
} {
  const directory = scratch();
  writeTree(directory, { 'index.html': '<h1>built</h1>\n', 'data/.keep': '' });
  const data = join(directory, 'data');
  const plain = join(data, '.keep');
  const database = new DatabaseSync(plain);
  build(database, plain);
  database.close();
  const digest = createHash('sha256').update(readFileSync(plain)).digest('hex');
  const file = join(data, `site.${digest}.sqlite`);
  renameSync(plain, file);
  return { directory, data, file, digest };
}

/**
 * **Mutation watched fail:** deleting the `.rows` write in `projection()`
 * (`scripts/scan-secrets.ts`) leaves the raw copy as the only member; neither
 * credential is in it by construction.
 */
test('credentials no byte read can spell are found through the row projection, and never printed', () => {
  const total = 9_000;
  const { directory, file, digest } = scratchWithSnapshot((database, path) => {
    // Secure delete zeroes a rejected candidate, so the sweep reuses one file.
    database.exec('PRAGMA page_size=4096');
    database.exec('PRAGMA journal_mode=OFF');
    database.exec('PRAGMA synchronous=OFF');
    database.exec('PRAGMA secure_delete=ON');
    database.exec('CREATE TABLE bodies(markdown BLOB)');
    database.prepare('INSERT INTO bodies VALUES (?)').run(gzipSync(Buffer.from(`note body ${PAT_B} end`)));
    database.exec('CREATE TABLE notes(markdown TEXT)');

    // A value split across an overflow-page pointer, found by measurement: a row
    // is kept only when no byte of the file spells the credential. A boundary
    // splits it for every offset in a window `length - 1` wide, so that stride
    // cannot skip the window, and each skipped probe saves a write transaction.
    const insert = database.prepare('INSERT INTO notes VALUES (?)');
    let accepted = false;
    for (let at = 100; at < total - PAT_A.length - 100 && !accepted; at += PAT_A.length - 1) {
      insert.run(' '.repeat(at) + PAT_A + ' '.repeat(total - at - PAT_A.length));
      accepted = !readFileSync(path).includes(PAT_A);
      if (!accepted) database.exec('DELETE FROM notes');
    }
    assert.ok(accepted, 'no fixed-length row split the credential, so this fixture carries no case');
  });

  const reader = new DatabaseSync(file, { readOnly: true });
  const stored = reader.prepare('SELECT count(*) AS found FROM notes WHERE markdown LIKE ?').get(`%${PAT_A}%`);
  reader.close();
  assert.equal((stored as { found: number }).found, 1, 'the fixture kept no row carrying the credential');
  const raw = readFileSync(file);
  for (const secret of [PAT_A, PAT_B]) assert.ok(!raw.includes(secret), 'the fixture is not row-only');

  const error = expectBuildFailure(() => scanSecrets(directory));
  assert.equal(error.code, 'secret-scan-findings');
  assert.match(error.message, /secret scan found 2 findings/);
  assert.match(error.detail, /the site snapshot \(data\/\), reconstructed rows/);
  for (const hidden of [PAT_A, PAT_B, digest]) {
    assert.ok(!(error.message + error.detail).includes(hidden), 'the scan printed a secret or the digest');
  }
});

/**
 * The accepted artifact is rollback-journal only. A refusal that repaired or
 * reopened the file would pass a code assertion while changing the artifact.
 */
test.each([
  {
    name: 'an unreadable',
    spoil: () => Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.from('garbage-not-a-database')]),
    detail: /./,
  },
  {
    name: 'a WAL-declaring',
    // The header's read and write format bytes, as `database-residue.test.ts` flips them.
    spoil: (bytes: Buffer) => bytes.fill(2, 18, 20),
    detail: /rollback-journal/,
  },
])('$name snapshot fails closed without touching the artifact', ({ spoil, detail }) => {
  const { directory, data, file } = scratchWithSnapshot((database) => {
    database.exec('CREATE TABLE notes(markdown TEXT)');
    database.prepare('INSERT INTO notes VALUES (?)').run('plain value');
  });
  writeFileSync(file, spoil(readFileSync(file)));
  const before = readdirSync(data).sort();
  const size = statSync(file).size;

  const error = expectBuildFailure(() => scanSecrets(directory));
  assert.equal(error.code, 'secret-scan-input-unreadable');
  assert.match(error.detail, detail);
  assert.deepEqual(readdirSync(data).sort(), before, 'the scan created a sidecar');
  assert.equal(statSync(file).size, size, 'the scan modified the artifact');
  assert.ok(!(error.message + error.detail).includes(directory), 'the scan printed a host path');
});
