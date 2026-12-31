/**
 * Read-only import of a real snapshot through the pinned SQLite WASM.
 *
 * The browser gate proves the Worker path; this proves the underlying property
 * directly: a deserialized snapshot rejects writes even with `PRAGMA
 * query_only` turned off, and the shared schema validator accepts it. The import
 * runs through the product's own `importSnapshot` rather than a test
 * reimplementation (`docs/gate-reading.md` case 4). Header constants are held by
 * `tests/snapshot-contract.test.ts`; the schema case here proves the import
 * calls that validator.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { beforeAll, test } from 'vitest';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

import { assertSnapshotRows } from '../src/lib/snapshot-contract.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { useScratch } from './support/scratch.ts';
import { fixtureArtifact, loadSnapshotWorker } from './support/snapshot-fixtures.ts';

type ImportSnapshot = Awaited<ReturnType<typeof loadSnapshotWorker>>['importSnapshot'];
type Sqlite3 = Parameters<ImportSnapshot>[0];

const scratch = useScratch('anc-wasm-', 'all');
let importSnapshot: ImportSnapshot;
let sqlite3: Sqlite3;
let path: string;
let bytes: Uint8Array;

beforeAll(async () => {
  ({ importSnapshot } = await loadSnapshotWorker());
  sqlite3 = (await sqlite3InitModule()) as unknown as Sqlite3;
  path = join(scratch(), 'site.sqlite');
  writeSnapshot(fixtureArtifact(), path);
  bytes = new Uint8Array(readFileSync(path));
});

/**
 * Count the database handles the real driver hands out and takes back: the
 * handle owns a copy of the bytes, so every failure path must close it.
 */
function countHandles(): { live(): number; restore(): void } {
  const realDb = sqlite3.oo1.DB;
  let live = 0;
  class CountedDb extends realDb {
    constructor() {
      super();
      live += 1;
    }
    close(): void {
      live -= 1;
      super.close();
    }
  }
  sqlite3.oo1.DB = CountedDb;
  return {
    live: () => live,
    restore: () => {
      sqlite3.oo1.DB = realDb;
    },
  };
}

test('a read-only snapshot rejects writes and satisfies the shared schema contract', () => {
  const database = importSnapshot(sqlite3, bytes);
  try {
    assert.doesNotThrow(() => assertSnapshotRows((sql) => database.selectObjects(sql)));
    // With the secondary guard off, the READONLY import flag must still reject a write.
    assert.equal(database.selectValue('PRAGMA query_only'), 1, 'the import did not enable query_only');
    database.exec('PRAGMA query_only = OFF');
    assert.equal(database.selectValue('PRAGMA query_only'), 0);
    assert.throws(
      () => database.exec("UPDATE nodes SET title = 'mutated'"),
      /READONLY|read-only|readonly/i,
      'a write succeeded against a read-only import',
    );
  } finally {
    database.close();
  }
});

test('a mutated schema fails the import', () => {
  // Application id and version still match; only the exact schema changed.
  const mutatedPath = join(scratch(), 'renamed.sqlite');
  writeSnapshot(fixtureArtifact(), mutatedPath);
  const mutable = new DatabaseSync(mutatedPath);
  mutable.exec('ALTER TABLE aliases RENAME TO aliases_x');
  mutable.close();
  assert.throws(() => importSnapshot(sqlite3, new Uint8Array(readFileSync(mutatedPath))), { code: 'schema' });
});

test('truncated or padded snapshot bytes fail closed and leave no database open', () => {
  const padded = new Uint8Array(bytes.length + 1);
  padded.set(bytes);
  const counted = countHandles();
  try {
    // SQLite tolerates a partial final page, so the import itself compares
    // `page_size * page_count` with the received byte length.
    for (const [label, invalid] of [
      ['a 128-byte prefix', bytes.slice(0, 128)],
      ['all but the last byte', bytes.slice(0, bytes.length - 1)],
      ['one padded byte', padded],
    ] as const) {
      assert.throws(() => importSnapshot(sqlite3, invalid), { code: 'format' }, `${label} was imported`);
      assert.equal(counted.live(), 0, `${label} left a database handle open`);
    }
    // A failed attempt did not poison the module for the next valid import.
    const database = importSnapshot(sqlite3, bytes);
    try {
      assertSnapshotRows((sql) => database.selectObjects(sql));
    } finally {
      database.close();
    }
    assert.equal(counted.live(), 0, 'the successful import could not be closed');
  } finally {
    counted.restore();
  }
});
