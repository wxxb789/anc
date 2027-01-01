/** A real snapshot of a synthetic corpus, read through the runtime's adapter shape. */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateArtifact, type ContentEntry } from '../../src/lib/schema.ts';
import type { SnapshotDb } from '../../src/lib/snapshot-operations.ts';
import { DatabaseSync } from '../../src/lib/sqlite.ts';
import { writeSnapshot } from '../../scripts/write-snapshot.ts';
import { removeScratch } from './scratch.ts';

export function adapter(database: DatabaseSync): SnapshotDb {
  return {
    select: (sql, params) =>
      database.prepare(sql).all(...((params ?? []) as never[])) as Record<string, unknown>[],
  };
}

export interface SyntheticSnapshot {
  path: string;
  database: DatabaseSync;
  db: SnapshotDb;
  close(): void;
}

/** Validate, write, and open read-only; the caller owns `close()`. */
export function openSyntheticSnapshot(entries: readonly ContentEntry[]): SyntheticSnapshot {
  const artifact = validateArtifact({ version: 1, entries: [...entries] }, 'synthetic corpus');
  const directory = mkdtempSync(join(tmpdir(), 'anc-snapshot-'));
  const path = join(directory, 'site.sqlite');
  writeSnapshot(artifact, path);
  const database = new DatabaseSync(path, { readOnly: true });
  return {
    path,
    database,
    db: adapter(database),
    close() {
      database.close();
      removeScratch(directory);
    },
  };
}

export async function withSyntheticSnapshot<T>(
  entries: readonly ContentEntry[],
  body: (snapshot: SyntheticSnapshot) => T | Promise<T>,
): Promise<T> {
  const snapshot = openSyntheticSnapshot(entries);
  try {
    return await body(snapshot);
  } finally {
    snapshot.close();
  }
}
