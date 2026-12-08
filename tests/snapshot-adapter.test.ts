/**
 * The Worker's prepared-statement adapter over the pinned WASM driver.
 *
 * `createSnapshotDb` is the boundary every named operation runs through, so it
 * must return exactly what `selectObjects` returns while reusing one prepared
 * handle per fixed statement. The first gate drives both adapters over the same
 * imported snapshot and compares every operation's answer; the second pins the
 * cache's shape (a fixed statement prepares once, a dynamic `IN (?, …)` string
 * is never cached); the third pins the no-`prepare` fallback the import tests'
 * fake depends on; the fourth pins that a failed reset never replaces the step
 * error it follows.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { beforeAll, test } from 'vitest';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

import { validateArtifact } from '../src/lib/schema.ts';
import { tagFacets } from '../src/lib/routes.ts';
import { SNAPSHOT_QUERIES } from '../src/lib/snapshot-queries.ts';
import {
  edgePage,
  globalGraph,
  localGraph,
  preview,
  tagPage,
  type SnapshotDb,
} from '../src/lib/snapshot-operations.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import type { SqliteDb } from '../src/scripts/snapshot-worker.ts';

type WorkerModule = typeof import('../src/scripts/snapshot-worker.ts');
type Sqlite3 = Parameters<WorkerModule['importSnapshot']>[0];

let workerModule: WorkerModule;
let sqlite3: Sqlite3;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'self', {
    configurable: true,
    value: { addEventListener() {}, postMessage() {} },
  });
  workerModule = await import('../src/scripts/snapshot-worker.ts');
  sqlite3 = (await sqlite3InitModule()) as unknown as Sqlite3;
});

const artifact = validateArtifact(
  JSON.parse(readFileSync(new URL('./fixtures/valid-corpus.json', import.meta.url), 'utf8')),
  'tests/fixtures/valid-corpus.json',
);

function withImportedSnapshot<T>(run: (db: SqliteDb) => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'anc-adapter-'));
  const path = join(directory, 'site.sqlite');
  try {
    writeSnapshot(artifact, path);
    const database = workerModule.importSnapshot(sqlite3, new Uint8Array(readFileSync(path)));
    try {
      return run(database);
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The pre-adapter path: prepare-per-call through the driver's object rows. */
function objectRows(database: SqliteDb): SnapshotDb {
  return {
    select: (sql, params) => database.selectObjects(sql, params ? [...params] : undefined),
  };
}

test('the prepared adapter returns the same answers as object rows', () => {
  withImportedSnapshot((database) => {
    const cached = workerModule.createSnapshotDb(database);
    const reference = objectRows(database);
    const slugs = artifact.entries.map((entry) => entry.slug).sort();
    assert.ok(slugs.length > 5, 'the fixture corpus is too small to page');

    for (const slug of slugs) {
      assert.deepEqual(preview(cached, slug), preview(reference, slug), `preview differed for ${slug}`);
      assert.deepEqual(localGraph(cached, slug), localGraph(reference, slug), `localGraph differed for ${slug}`);
      for (const direction of ['outgoing', 'backlinks'] as const) {
        const first = edgePage(reference, direction, slug, null, 2);
        assert.deepEqual(edgePage(cached, direction, slug, null, 2), first);
        if (first.page.nextCursor !== null) {
          assert.deepEqual(
            edgePage(cached, direction, slug, first.page.nextCursor, 2),
            edgePage(reference, direction, slug, first.page.nextCursor, 2),
            `${direction} continuation differed for ${slug}`,
          );
        }
        assert.deepEqual(
          edgePage(cached, direction, slug, 'zzzz-past-the-end', 2),
          edgePage(reference, direction, slug, 'zzzz-past-the-end', 2),
          `${direction} past-the-end cursor differed for ${slug}`,
        );
      }
    }

    const tagKeys = tagFacets(artifact.entries).map((facet) => facet.key);
    assert.ok(tagKeys.length > 0, 'the fixture corpus carries no tags');
    for (const key of tagKeys) {
      const first = tagPage(reference, key, null, 2);
      assert.deepEqual(tagPage(cached, key, null, 2), first, `first tag page differed for ${key}`);
      if (first.known && first.nextCursor !== null) {
        assert.deepEqual(
          tagPage(cached, key, first.nextCursor, 2),
          tagPage(reference, key, first.nextCursor, 2),
          `tag continuation differed for ${key}`,
        );
      }
    }

    assert.deepEqual(globalGraph(cached), globalGraph(reference), 'the global graph differed');
    for (const key of tagKeys) {
      assert.deepEqual(globalGraph(cached, key), globalGraph(reference, key), `the tag graph differed for ${key}`);
    }
  });
}, 120_000);

test('fixed statements prepare once; dynamic SQL is never cached', () => {
  withImportedSnapshot((database) => {
    const prepared: string[] = [];
    let objectCalls = 0;
    const prepare = database.prepare?.bind(database);
    assert.ok(prepare !== undefined, 'the WASM driver exposes no prepared statements');
    const counted = {
      pointer: database.pointer,
      exec: (sql: string) => database.exec(sql),
      selectValue: (sql: string) => database.selectValue(sql),
      selectObjects: (sql: string, params?: unknown[]) => {
        objectCalls += 1;
        return database.selectObjects(sql, params);
      },
      prepare: (sql: string) => {
        prepared.push(sql);
        return prepare(sql);
      },
      close: () => database.close(),
    };
    const db = workerModule.createSnapshotDb(counted);

    const tagKey = tagFacets(artifact.entries)[0]!.key;
    for (let call = 0; call < 3; call += 1) {
      tagPage(db, tagKey, call === 0 ? null : 'a', 2);
      db.select(SNAPSHOT_QUERIES.previewNode, ['a-slug-that-does-not-exist']);
    }
    assert.equal(
      prepared.filter((sql) => sql === SNAPSHOT_QUERIES.byTagAfter).length,
      1,
      'the tag continuation statement was prepared more than once',
    );
    assert.equal(
      prepared.filter((sql) => sql === SNAPSHOT_QUERIES.previewNode).length,
      1,
      'the preview statement was prepared more than once',
    );

    // The graph selection builds `IN (?, …)` from the drawn ids; its text is
    // request-shaped and must not enter the cache.
    const graph = localGraph(db, artifact.entries[0]!.slug);
    assert.notEqual(graph, null);
    assert.ok(objectCalls > 0, 'the dynamic induced-edge statement did not fall back to object rows');
    assert.ok(
      prepared.every((sql) => new Set<string>(Object.values(SNAPSHOT_QUERIES)).has(sql)),
      'an unfixed statement entered the prepared-statement cache',
    );
  });
}, 120_000);

test('a driver without prepare falls back to object rows', () => {
  const calls: string[] = [];
  const db = workerModule.createSnapshotDb({
    pointer: 0,
    exec: () => {},
    selectValue: () => 1,
    selectObjects: (sql) => {
      calls.push(sql);
      return [{ slug: 'x' }];
    },
    close: () => {},
  });
  assert.deepEqual(db.select(SNAPSHOT_QUERIES.previewNode, ['x']), [{ slug: 'x' }]);
  assert.equal(calls.length, 1, 'the fallback did not run the statement through selectObjects');
});

test('a failed reset never masks the step error it follows', () => {
  const events: string[] = [];
  const db = workerModule.createSnapshotDb({
    pointer: 0,
    exec: () => {},
    selectValue: () => 1,
    selectObjects: () => [],
    prepare: () => ({
      bind: () => {},
      step: () => {
        events.push('step');
        throw new Error('step failed');
      },
      get: () => [],
      getColumnNames: () => ['slug'],
      reset: () => {
        events.push('reset');
        throw new Error('reset failed');
      },
    }),
    close: () => {},
  });
  assert.throws(
    () => db.select(SNAPSHOT_QUERIES.previewNode, ['x']),
    /step failed/,
    'the reset error replaced the step error',
  );
  assert.deepEqual(events, ['step', 'reset'], 'the failed statement was not reset');
});
