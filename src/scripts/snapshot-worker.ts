/**
 * The lazy, read-only snapshot Worker.
 *
 * Owns the snapshot download, digest verification, WASM initialization,
 * read-only import, schema validation, and query execution. The main thread
 * never learns the database URL and never sends SQL: the binding is compiled
 * into this module, and requests are one of the named operations.
 *
 * Lifecycle (`docs/core-design/build-and-runtime.md`): one init promise per
 * document/snapshot; a failure clears it so a later explicit intent can retry;
 * every failure falls back to the already-rendered static page.
 */

import '../lib/build-bindings.ts';
import { assertSnapshotRows } from '../lib/snapshot-contract.ts';
import { edgePage, globalGraph, localGraph, preview, tagPage, type SnapshotDb } from '../lib/snapshot-operations.ts';
import { SNAPSHOT_QUERIES } from '../lib/snapshot-queries.ts';
import {
  isSnapshotMessage,
  requestPageSize,
  WORKER_LIMITS,
  type LoadPhases,
  type SnapshotErrorCode,
  type SnapshotMessage,
  type SnapshotReply,
  type SnapshotResult,
} from '../lib/worker-protocol.ts';

/**
 * The instant this module begins evaluating, before any load work.
 *
 * `load`'s `totalMs` is measured from here, so a measured reply reports the
 * Worker's whole cold path rather than only the piece after `load` is called.
 * That matters for goal 0008: the module's own evaluation and the shared
 * initialization promise both precede the first reply, and a number that began
 * at the fetch would silently omit them.
 */
const moduleStarted = performance.now();

/** Minimal Worker global, avoiding a webworker/DOM lib declaration clash. */
const scope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown): void;
};

const SQLITE_MAGIC = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];

/** A typed failure the reply maps back to a small error code. */
function fault(code: SnapshotErrorCode): never {
  const error = new Error(code) as Error & { code: SnapshotErrorCode };
  error.code = code;
  throw error;
}

function codeOf(error: unknown): SnapshotErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? (code as SnapshotErrorCode) : 'sql';
}

/**
 * Fetch with a running decoded-byte cap, cancelled before the cap is exceeded.
 *
 * The optional `signal` lets `load` abort the sibling download when the other
 * one fails, so a failed initialization cannot leave a response draining toward
 * its cap behind the failure. Exported for
 * `tests/snapshot-fetch-bounded.test.ts`, which drives it against a server whose
 * `Content-Length` disagrees with the body; `load` is the only production
 * caller.
 */
export async function fetchBounded(url: string, limit: number, signal?: AbortSignal): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'same-origin', redirect: 'error', signal });
  } catch {
    return fault('fetch');
  }
  if (!response.ok) {
    // Release the connection rather than leaving the body undrained behind the
    // failure the caller is about to see.
    if (response.body !== null) await response.body.cancel().catch(() => {});
    fault('fetch');
  }

  const reader = response.body?.getReader();
  if (reader === undefined) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > limit) fault('integrity');
    return buffer;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      fault('integrity');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface Sqlite3 {
  oo1: { DB: new () => SqliteDb };
  wasm: {
    allocFromTypedArray(source: Uint8Array): number;
    /** The Emscripten heap, exposed beside `config.memory` by this build. */
    memory?: WebAssembly.Memory;
  };
  /**
   * The pinned package types `config.memory` as the module's
   * `WebAssembly.Memory`. Optional here because `importSnapshot`'s Node tests
   * drive it with a minimal fake that has no `config`.
   */
  config?: { memory?: WebAssembly.Memory };
  capi: {
    sqlite3_deserialize(
      pointer: number,
      schema: string,
      data: number,
      size: number,
      buffer: number,
      flags: number,
    ): number;
    SQLITE_DESERIALIZE_READONLY: number;
    SQLITE_DESERIALIZE_FREEONCLOSE: number;
  };
}

/**
 * The WASM linear memory's capacity, or `null` when it is not reachable.
 *
 * The pinned package types `sqlite3.config.memory` as a `WebAssembly.Memory`
 * (the Emscripten heap, the same object as the untyped `wasm.memory`), so the
 * size is its `buffer.byteLength`: capacity after import, not bytes in use and
 * not the decoded DB size. A build that stops exposing either location yields
 * `null` — the phase field is documented as unknown — rather than a fabricated
 * number, and the `instanceof` keeps a foreign stand-in from being read as one.
 */
function wasmMemorySize(sqlite3: Sqlite3): number | null {
  const memory = sqlite3.config?.memory ?? sqlite3.wasm.memory;
  return memory instanceof WebAssembly.Memory ? memory.buffer.byteLength : null;
}

/**
 * Load the pinned runtime from its same-origin entry.
 *
 * The URL is read from a variable so Vite leaves the import for the browser
 * (`@vite-ignore`): bundling the package inlined its Emscripten glue into this
 * chunk and made the residue scan read the library's strings as ANC findings.
 */
async function initSqlite(bytes: Uint8Array, wasmUrl: string): Promise<Sqlite3> {
  const moduleUrl: string = __ANC_WASM_MODULE_URL__;
  const module = (await import(/* @vite-ignore */ moduleUrl)) as { default: unknown };
  const init = module.default as (options: {
    wasmBinary?: ArrayBuffer;
    locateFile?: (file: string) => string;
  }) => Promise<Sqlite3>;
  return init({ wasmBinary: bytes.buffer as ArrayBuffer, locateFile: () => wasmUrl });
}

export interface SqliteDb {
  pointer: number;
  exec(sql: string): unknown;
  selectObjects(sql: string, params?: unknown[]): Record<string, unknown>[];
  selectValue(sql: string, params?: unknown[]): unknown;
  /**
   * The `oo1` prepared-statement surface, absent on the import tests' fake.
   * Optional so the adapter can fall back rather than assume the driver.
   */
  prepare?(sql: string): SqliteStatement;
  close(): void;
}

/** A prepared `oo1` statement, in the array row mode {@link createSnapshotDb} uses. */
interface SqliteStatement {
  bind(params: readonly unknown[]): unknown;
  step(): boolean;
  get(target: unknown[]): unknown[];
  getColumnNames(): string[];
  reset(alsoClearBinds?: boolean): unknown;
}

/**
 * Deserialize the snapshot bytes and validate the imported schema.
 *
 * Exported for `tests/snapshot-worker-init.test.ts`, which drives it with a
 * fake `sqlite3` and counts open handles; `load` is the only production caller.
 *
 * The `oo1.DB` handle owns a FREEONCLOSE copy of the bytes — up to
 * `WORKER_LIMITS.maxSnapshotBytes` — and `database()` clears a failed loading
 * promise so a later intent retries here, so every failure after the handle
 * exists closes it before rethrowing. Without the close each retry would hold
 * another handle and another copy; `docs/core-design/build-and-runtime.md`
 * requires the release on failing initialization.
 */
export function importSnapshot(sqlite3: Sqlite3, databaseBytes: Uint8Array): SqliteDb {
  const database = new sqlite3.oo1.DB();
  try {
    const pointer = sqlite3.wasm.allocFromTypedArray(databaseBytes);
    const result = sqlite3.capi.sqlite3_deserialize(
      database.pointer,
      'main',
      pointer,
      databaseBytes.byteLength,
      databaseBytes.byteLength,
      sqlite3.capi.SQLITE_DESERIALIZE_READONLY | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE,
    );
    // On failure with FREEONCLOSE, SQLite has already freed the buffer, so only
    // the handle is left for the close below.
    if (result !== 0) fault('format');

    database.exec('PRAGMA query_only = ON');
    if (database.selectValue('PRAGMA query_only') !== 1) fault('format');
    // `query_only` forbids database writes, not connection settings, and the
    // global ranking's own ORDER BY temp B-tree belongs in WASM memory rather
    // than the VFS.
    database.exec('PRAGMA temp_store = MEMORY');
    // A deserialize sizes its page list from the buffer length, so a file whose
    // last page is partial still imports — and `PRAGMA integrity_check` calls it
    // `ok`. The producer's snapshot is exactly its pages; any other byte length
    // is truncated or padded, and the import refuses it. The page size comes
    // from the file's own header (offset 16, big-endian; 1 means 65536) rather
    // than `PRAGMA page_size`, which on the pinned WASM build reports the
    // connection's compiled-in default for a freshly deserialized database.
    // This is the second line: `load` already fails truncated data on the
    // digest before import.
    const headerPageSize = (databaseBytes[16]! << 8) | databaseBytes[17]!;
    const pageSize = headerPageSize === 1 ? 65536 : headerPageSize;
    let pageCount: number;
    try {
      pageCount = Number(database.selectValue('PRAGMA page_count'));
    } catch {
      // A buffer too corrupt to answer `page_count` is refused as a format
      // fault rather than escaping as a raw driver error.
      fault('format');
    }
    if (!Number.isInteger(pageCount) || pageSize * pageCount !== databaseBytes.byteLength) fault('format');
    try {
      assertSnapshotRows((sql) => database.selectObjects(sql));
    } catch {
      fault('schema');
    }
    return database;
  } catch (error) {
    // Best effort: a close error must not replace the failure being diagnosed.
    try {
      database.close();
    } catch {
      // The original error is the diagnosis.
    }
    throw error;
  }
}

interface LoadedSnapshot {
  db: SnapshotDb;
  /**
   * The measurement-only decomposition of this load, computed once and shared
   * with every measured reply. `null` members are documented unknowns, not
   * zeroes.
   */
  phases: LoadPhases;
}

/**
 * The `SnapshotDb` named operations run through.
 *
 * Fixed statements are prepared once and read in array row mode, so a page
 * request no longer re-prepares its SQL or builds an object-shaped row inside
 * the driver. The cache is the whitelist of `SNAPSHOT_QUERIES` texts: the
 * dynamic `IN (?, …)` statement the graph selection builds is not cacheable and
 * falls back to `selectObjects`, which keeps the cache O(1) in statements. A
 * driver without `prepare` (the import tests' fake) falls back entirely.
 */
export function createSnapshotDb(database: SqliteDb): SnapshotDb {
  const objectRows = (sql: string, params?: readonly unknown[]): Record<string, unknown>[] =>
    database.selectObjects(sql, params ? [...params] : undefined);
  // Binding is not optional: the driver's prepare reads the handle from `this`.
  const prepare = database.prepare?.bind(database);
  if (prepare === undefined) return { select: objectRows };

  const fixed = new Set<string>(Object.values(SNAPSHOT_QUERIES));
  const cache = new Map<string, { statement: SqliteStatement; columns: string[]; row: unknown[] }>();
  return {
    select(sql, params) {
      if (!fixed.has(sql)) return objectRows(sql, params);
      let cached = cache.get(sql);
      if (cached === undefined) {
        const statement = prepare(sql);
        cached = { statement, columns: statement.getColumnNames(), row: [] };
        cache.set(sql, cached);
      }
      const { statement, columns, row } = cached;
      // The pinned driver throws the failed `step()`'s own status from
      // `reset(true)`; the reset still clears bindings and leaves the handle
      // reusable, so it must not replace the step failure being diagnosed.
      const rows: Record<string, unknown>[] = [];
      let failed = false;
      let failure: unknown;
      try {
        if (params !== undefined && params.length > 0) statement.bind(params);
        while (statement.step()) {
          statement.get(row);
          const record: Record<string, unknown> = {};
          for (let column = 0; column < columns.length; column += 1) {
            record[columns[column]!] = row[column];
          }
          rows.push(record);
        }
      } catch (error) {
        failed = true;
        failure = error;
      } finally {
        try {
          statement.reset(true);
        } catch (resetError) {
          if (!failed) {
            failed = true;
            failure = resetError;
          }
        }
      }
      if (failed) throw failure;
      return rows;
    },
  };
}

async function load(): Promise<LoadedSnapshot> {
  const snapshotBinding = __ANC_SNAPSHOT_BINDING__;
  const wasmBinding = __ANC_WASM_BINDING__;
  if (snapshotBinding === null || wasmBinding === null) fault('not-ready');

  // Neither download depends on the other, and both are on the cold path. One
  // controller bounds the pair: whichever fails first settles the `Promise.all`
  // and aborts the sibling, so a failed load cannot leave a response draining
  // toward its cap behind the failure.
  const controller = new AbortController();
  const fetchStarted = performance.now();
  const [databaseBytes, wasmBytes] = await Promise.all([
    fetchBounded(snapshotBinding.url, WORKER_LIMITS.maxSnapshotBytes, controller.signal),
    fetchBounded(wasmBinding.url, WORKER_LIMITS.maxWasmBytes, controller.signal),
  ]).finally(() => controller.abort());
  const fetchMs = performance.now() - fetchStarted;

  const digestStarted = performance.now();
  const [databaseDigest, wasmDigest] = await Promise.all([sha256(databaseBytes), sha256(wasmBytes)]);
  const digestMs = performance.now() - digestStarted;
  if (databaseDigest !== snapshotBinding.digest) fault('integrity');
  if (databaseBytes.length < 100) fault('header');
  for (const [index, byte] of SQLITE_MAGIC.entries()) {
    if (databaseBytes[index] !== byte) fault('header');
  }
  // Bytes 18/19 are the file-format write/read versions: 1 is rollback journal,
  // 2 is WAL, which cannot be deserialized as a standalone snapshot.
  if (databaseBytes[18] !== 1 || databaseBytes[19] !== 1) fault('format');
  if (wasmDigest !== wasmBinding.digest) fault('integrity');

  let sqlite3: Awaited<ReturnType<typeof initSqlite>>;
  const wasmInitStarted = performance.now();
  try {
    sqlite3 = await initSqlite(wasmBytes, wasmBinding.url);
  } catch {
    return fault('wasm');
  }
  const wasmInitMs = performance.now() - wasmInitStarted;

  // The schema validation inside `importSnapshot` is part of this phase: goal
  // 0008's startup decomposition is fetch/hash/init/import, and `totalMs` is
  // the whole module-to-ready span that also covers the header checks above.
  const importStarted = performance.now();
  const database = importSnapshot(sqlite3, databaseBytes);
  const importMs = performance.now() - importStarted;

  return {
    db: createSnapshotDb(database),
    phases: {
      totalMs: performance.now() - moduleStarted,
      fetchMs,
      digestMs,
      wasmInitMs,
      importMs,
      wasmMemoryBytes: wasmMemorySize(sqlite3),
    },
  };
}

let loading: Promise<LoadedSnapshot> | undefined;

/** One shared initialization promise; a failure clears it so intent can retry. */
function database(): Promise<LoadedSnapshot> {
  loading ??= load().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

function run(db: SnapshotDb, message: SnapshotMessage): SnapshotResult {
  switch (message.type) {
    case 'preview':
      return { type: 'preview', preview: preview(db, message.slug) };
    case 'outgoing':
      return { type: 'outgoing', ...edgePage(db, 'outgoing', message.slug, message.cursor, requestPageSize(message)) };
    case 'backlinks':
      return { type: 'backlinks', ...edgePage(db, 'backlinks', message.slug, message.cursor, requestPageSize(message)) };
    case 'byTag':
      return { type: 'byTag', page: tagPage(db, message.tagKey, message.cursor, requestPageSize(message)) };
    case 'localGraph':
      return { type: 'localGraph', graph: localGraph(db, message.slug) };
    case 'globalGraph':
      return { type: 'globalGraph', graph: globalGraph(db, message.tagKey ?? undefined) };
  }
}

function reply(message: SnapshotReply): void {
  scope.postMessage(message);
}

async function handle(value: unknown): Promise<void> {
  if (!isSnapshotMessage(value)) {
    const id = (value as { id?: unknown } | null)?.id;
    if (typeof id === 'number') reply({ id, ok: false, code: 'bad-request' });
    return;
  }
  try {
    const loaded = await database();
    // The measured request gets a wrapping adapter that sums every `select`
    // span; an unmeasured request runs against the same adapter as before, so
    // its reply shape and behavior are unchanged. The wrapper never changes
    // what is executed or returned: `select` delegates straight through.
    let sqlMs = 0;
    const db: SnapshotDb =
      value.measure === true
        ? {
            select(sql, params) {
              const selectStarted = performance.now();
              try {
                return loaded.db.select(sql, params);
              } finally {
                sqlMs += performance.now() - selectStarted;
              }
            },
          }
        : loaded.db;
    // The measurement goal needs the operation's SQL/Worker time separated from
    // main-thread dispatch and rendering time, so a successful reply carries the
    // span around `run()` alone: the shared initialization promise is awaited
    // first so a cold start's download, hashing, WASM init, import, and schema
    // validation can never land in a reply's duration. The span still covers
    // the operation's selection and induced-edge work beside its queries; that
    // is the worker-side half goal 0005 records for goal 0008. A request that
    // asked to measure additionally gets `sqlMs`, the subset of that span spent
    // inside `select` calls, and `phases`, the decomposition of the cold start
    // that preceded it.
    const started = performance.now();
    const result = run(db, value);
    const operationMs = performance.now() - started;
    if (value.measure === true) {
      reply({ id: value.id, ok: true, result, operationMs, sqlMs, phases: loaded.phases });
    } else {
      reply({ id: value.id, ok: true, result, operationMs });
    }
  } catch (error) {
    reply({ id: value.id, ok: false, code: codeOf(error) });
  }
}

scope.addEventListener('message', (event) => {
  void handle(event.data);
});
