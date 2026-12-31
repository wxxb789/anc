/**
 * The Worker's snapshot import releases its handle on every failure path.
 *
 * `importSnapshot` deserializes the snapshot into WASM memory with
 * `SQLITE_DESERIALIZE_FREEONCLOSE`, so the `oo1.DB` handle owns a copy of the
 * bytes — up to `WORKER_LIMITS.maxSnapshotBytes` (64 MiB) — for as long as it
 * is open. The Worker's lifecycle clears a failed loading promise so a later
 * explicit intent retries and previews retry on pointerover, so a failure that
 * leaves the handle open accumulates one handle and one copy per attempt. The
 * fix under test closes the handle before rethrowing.
 *
 * The gate drives `importSnapshot` with a fake `sqlite3` that counts open and
 * closed handles: a leak is then a specific red assertion, not an inference
 * from WASM heap size. The real WASM acceptance and rejection behavior is
 * covered by `tests/snapshot-wasm.test.ts`; this file is the handle accounting
 * around it.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';

import { SNAPSHOT_SCHEMA_SQL } from '../src/lib/snapshot.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { loadSnapshotWorker } from './support/snapshot-fixtures.ts';

type ImportSnapshot = Awaited<ReturnType<typeof loadSnapshotWorker>>['importSnapshot'];

let importSnapshot: ImportSnapshot;
/** An empty database carrying the normative schema, so the fake's rows cannot drift from it. */
const schema = new DatabaseSync(':memory:');
schema.exec(SNAPSHOT_SCHEMA_SQL);
afterAll(() => schema.close());

beforeAll(async () => {
  ({ importSnapshot } = await loadSnapshotWorker());
});

/** Which failure the fake driver should produce; mutable so a retry can succeed. */
interface FailureModes {
  /** `sqlite3_deserialize`'s return value; `0` is success. */
  deserialize?: number;
  /** `PRAGMA query_only`'s value; `1` is the accepted state. */
  queryOnly?: number;
  /** `PRAGMA page_count`'s value; one page by default. */
  pageCount?: number;
  schema?: 'fail';
  closeThrows?: boolean;
}

/**
 * The `sqlite3` surface `importSnapshot` uses, over a live-handle counter.
 *
 * `DB` is a real constructor so the `new` in the Worker keeps working, and
 * `close` decrements the live count. The `failure` object is returned by
 * reference so one fake can fail an attempt and then accept the retry.
 */
function fakeSqlite(failure: FailureModes = {}) {
  const live = new Set<object>();
  let opened = 0;
  let closed = 0;
  const executed: string[] = [];

  class Db {
    pointer = 0;
    constructor() {
      opened += 1;
      live.add(this);
    }
    exec(sql: string): void {
      executed.push(sql);
    }
    selectObjects(sql: string): Record<string, unknown>[] {
      if (failure.schema === 'fail') throw new Error('schema probe failed');
      return schema.prepare(sql).all() as Record<string, unknown>[];
    }
    selectValue(sql: string): unknown {
      // `importSnapshot` reads the page count as well as `query_only`; the
      // fake's BYTES carries a 512-byte header page, so one page is the
      // accepted accounting.
      if (sql === 'PRAGMA page_count') return failure.pageCount ?? 1;
      return failure.queryOnly ?? 1;
    }
    close(): void {
      if (failure.closeThrows === true) throw new Error('close failed');
      closed += 1;
      live.delete(this);
    }
  }

  return {
    sqlite3: {
      oo1: { DB: Db },
      wasm: { allocFromTypedArray: () => 0 },
      capi: {
        sqlite3_deserialize: () => failure.deserialize ?? 0,
        SQLITE_DESERIALIZE_READONLY: 1,
        SQLITE_DESERIALIZE_FREEONCLOSE: 2,
      },
    },
    failure,
    executed,
    get openCount() {
      return opened;
    },
    get closeCount() {
      return closed;
    },
    get liveCount() {
      return live.size;
    },
  };
}

/**
 * One SQLite header page's worth of bytes: 512 bytes with the header's
 * big-endian page-size field set to 512 (offset 16 becomes `0x02 0x00`). The
 * import's truncation check reads that field, so an all-zero buffer would be a
 * header the product correctly refuses.
 */
const BYTES = new Uint8Array(512);
BYTES[16] = 0x02;

test.each([
  ['deserialize', { deserialize: 1 }, 'format'],
  ['schema', { schema: 'fail' }, 'schema'],
] as const)('a %s failure closes the handle', (_name, failure, code) => {
  const fake = fakeSqlite(failure);

  assert.throws(() => importSnapshot(fake.sqlite3, BYTES), { code });

  assert.equal(fake.openCount, 1, 'the import never opened a database');
  assert.equal(fake.closeCount, 1, 'the failed import left its DB handle open');
  assert.equal(fake.liveCount, 0, 'a handle survived the failed import');
});

test('a close failure does not mask the import failure', () => {
  const fake = fakeSqlite({ queryOnly: 0, closeThrows: true });

  assert.throws(() => importSnapshot(fake.sqlite3, BYTES), { code: 'format' });
});

test('a successful retry after a failed import holds exactly one handle', () => {
  const fake = fakeSqlite({ queryOnly: 0 });

  assert.throws(() => importSnapshot(fake.sqlite3, BYTES), { code: 'format' });
  assert.equal(fake.liveCount, 0, 'the failed attempt left its handle open');

  fake.failure.queryOnly = 1;
  const database = importSnapshot(fake.sqlite3, BYTES);

  assert.equal(fake.openCount, 2, 'the retry did not open a fresh database');
  assert.equal(fake.closeCount, 1, 'the failed attempt was not the handle that closed');
  assert.equal(fake.liveCount, 1, 'the retry holds more than the one open database');

  database.close();
  assert.equal(fake.liveCount, 0, 'the successful import could not be closed');
});

/**
 * One 65536-byte page: the header's page-size field holds the format's sentinel
 * `1` at offset 16, big-endian, which means 64 KiB rather than one byte.
 */
const BIG_PAGE = new Uint8Array(65536);
BIG_PAGE[16] = 0x00;
BIG_PAGE[17] = 0x01;

test('the page-size header sentinel 1 reads as 65536 bytes', () => {
  const fake = fakeSqlite({ pageCount: 1 });

  const database = importSnapshot(fake.sqlite3, BIG_PAGE);

  assert.equal(fake.liveCount, 1, 'the import refused a valid 65536-byte page');
  database.close();
  assert.equal(fake.liveCount, 0, 'the valid import could not be closed');
});

test('the import keeps ranking temp B-trees in memory', () => {
  // `query_only` guards the database, not this connection setting; the global
  // ranking's own ORDER BY still builds a temp B-tree and the Worker must not
  // push it through the VFS. Order matters: the memory setting is applied after
  // the read-only guard it must not weaken.
  const fake = fakeSqlite();

  const database = importSnapshot(fake.sqlite3, BYTES);
  database.close();

  assert.deepEqual(fake.executed, ['PRAGMA query_only = ON', 'PRAGMA temp_store = MEMORY']);
});
