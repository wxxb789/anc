/**
 * The shared snapshot schema contract, over the row-reader seam.
 *
 * The browser Worker and the build reader must agree on what a valid snapshot
 * is. These gates first accept a snapshot the producer actually wrote, then
 * mutate one declaration in each direction the contract names, so the check is
 * proven to read the schema rather than the header alone. Mutations run in
 * memory: every asserted PRAGMA behaves the same there.
 */

import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { SNAPSHOT_SCHEMA_SQL } from '../src/lib/snapshot.ts';
import { assertSnapshotRows, type SnapshotRowReader } from '../src/lib/snapshot-contract.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import { withScratchSync } from './support/scratch.ts';
import { fixtureArtifact } from './support/snapshot-fixtures.ts';

function reader(database: DatabaseSync): SnapshotRowReader {
  return (sql) => database.prepare(sql).all() as Record<string, unknown>[];
}

test('a snapshot the producer wrote is accepted', () => {
  withScratchSync('anc-contract-', (directory) => {
    const written = writeSnapshot(fixtureArtifact(), join(directory, 'site.sqlite'));
    const database = new DatabaseSync(written.path, { readOnly: true });
    try {
      assert.doesNotThrow(() => assertSnapshotRows(reader(database)));
      assert.deepEqual(
        database.prepare('PRAGMA integrity_check').all().map((row) => ({ ...row })),
        [{ integrity_check: 'ok' }],
      );
      assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      database.close();
    }
  });
});

/** Statements run after the normative schema. */
const after = (sql: string): string => `${SNAPSHOT_SCHEMA_SQL}\n;${sql}`;

/**
 * The normative DDL with exactly one textual replacement, proven to have landed
 * exactly once: a mutation that does not apply, or applies to the wrong table,
 * would let the control pass without testing anything.
 */
function replaced(from: string, to: string): string {
  const mutated = SNAPSHOT_SCHEMA_SQL.replace(from, to);
  assert.notEqual(mutated, SNAPSHOT_SCHEMA_SQL, `the schema mutation did not apply: ${from}`);
  assert.equal(mutated.indexOf(from), -1, `the schema mutation matched more than once: ${from}`);
  return mutated;
}

const extraIndex = (name: string, on: string): [string, () => string, RegExp] => [
  `the extra explicit index ${name}`,
  () => after(`CREATE INDEX ${name} ON ${on}`),
  new RegExp(`explicit indexes are \\[edges_by_target, ${name}\\], expected \\[edges_by_target\\]`),
];

const REJECTED: readonly [string, () => string, RegExp][] = [
  ['a wrong application id', () => after('PRAGMA application_id = 1'), /application_id/],
  ['a wrong user version', () => after('PRAGMA user_version = 99'), /user_version/],
  ['an extra table', () => after('CREATE TABLE extra (x TEXT)'), /tables are/],
  ['a missing index', () => after('DROP INDEX edges_by_target'), /edges_by_target/],
  ['an added column', () => after('ALTER TABLE nodes ADD COLUMN extra TEXT'), /table nodes has columns/],
  ['a view', () => after('CREATE VIEW leak AS SELECT slug FROM nodes'), /unexpected schema objects/],
  extraIndex('node_tags_by_node', 'node_tags(node_id, tag_id)'),
  extraIndex('nodes_title', 'nodes(title)'),
  // `sqliteX` is not a reserved name: only a literal `sqlite_` prefix filter
  // keeps the exact-index comparison from hiding it.
  extraIndex('sqliteX', 'node_tags(node_id)'),
  [
    // The same forbidden reverse index spelled as a constraint: SQLite backs it
    // with a `sqlite_autoindex_` the name filter hides.
    'an implicit unique index',
    () =>
      replaced(
        '    PRIMARY KEY (tag_id, node_id)\n) WITHOUT ROWID, STRICT;',
        '    PRIMARY KEY (tag_id, node_id),\n    UNIQUE (node_id, tag_id)\n) WITHOUT ROWID, STRICT;',
      ),
    /table node_tags has implicit unique indexes on \[\(node_id,tag_id\)\], expected \[\]/,
  ],
  [
    'a changed column type',
    () => replaced('id       INTEGER PRIMARY KEY', 'id       TEXT PRIMARY KEY'),
    /table nodes column 1 .*type=TEXT.*type=INTEGER/,
  ],
  [
    'a removed NOT NULL',
    () => replaced('slug     TEXT NOT NULL UNIQUE', 'slug     TEXT UNIQUE'),
    /table nodes column 2 .*notnull=0 .*notnull=1/,
  ],
  [
    'a dropped foreign key',
    () => replaced('source_id INTEGER NOT NULL REFERENCES nodes(id)', 'source_id INTEGER NOT NULL'),
    /table edges has foreign keys \[target_id -> nodes\.id\], expected \[source_id -> nodes\.id, target_id -> nodes\.id\]/,
  ],
  [
    'a table that is not STRICT',
    () => replaced('    language TEXT NOT NULL\n) STRICT;', '    language TEXT NOT NULL\n);'),
    /table nodes is not STRICT, expected STRICT/,
  ],
  [
    'a rowid table declared WITHOUT ROWID',
    () =>
      replaced(
        '    CHECK (source_id <> target_id)\n) WITHOUT ROWID, STRICT;',
        '    CHECK (source_id <> target_id)\n) STRICT;',
      ),
    /table edges is a rowid table, expected WITHOUT ROWID/,
  ],
  [
    'a removed self-edge CHECK',
    () =>
      replaced(
        '    PRIMARY KEY (source_id, target_id),\n    CHECK (source_id <> target_id)\n',
        '    PRIMARY KEY (source_id, target_id)\n',
      ),
    /table edges is missing the CHECK \(source_id <> target_id\) constraint/,
  ],
  [
    'edges_by_target over the wrong columns',
    () => replaced('ON edges(target_id, source_id)', 'ON edges(source_id, target_id)'),
    /index edges_by_target is on \[source_id, target_id\], expected \[target_id, source_id\]/,
  ],
  [
    'a unique edges_by_target',
    () => replaced('CREATE INDEX edges_by_target', 'CREATE UNIQUE INDEX edges_by_target'),
    /index edges_by_target is unique, expected not unique/,
  ],
  [
    'a partial edges_by_target',
    () => replaced('ON edges(target_id, source_id);', 'ON edges(target_id, source_id) WHERE target_id > 0;'),
    /index edges_by_target is partial, expected full/,
  ],
];

test.each(REJECTED)('%s is rejected', (_name, ddl, refusal) => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(ddl());
    assert.throws(() => assertSnapshotRows(reader(database)), refusal);
  } finally {
    database.close();
  }
});
