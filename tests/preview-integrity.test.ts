/**
 * Read-only and validation, driven against the *built* Worker chunk in real
 * Chromium under the shipped CSP, with the built snapshot and digest-named WASM.
 * A mock rejection is insufficient evidence for this row.
 *
 * - A named `preview` returns exactly the row the same database holds.
 * - Data over its cap is refused mid-stream, before any WebAssembly entry point runs.
 * - Malformed operations get the small refusal and nothing else.
 *
 * The page-level fallback for the same failures is `tests/preview-failure.test.ts`.
 */

import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'vitest';
import type { Page, Worker as PlaywrightWorker } from 'playwright';

import { WORKER_LIMITS } from '../src/lib/worker-protocol.ts';
import { sqliteAssetRequests, workerScriptPath } from './support/browser-site.ts';
import { SNAPSHOT_ROUTE, usePreviewSite, WASM_ROUTE } from './support/preview-site.ts';
import { snapshotNotes, snapshotPath } from './support/snapshot.ts';

const site = usePreviewSite();

type ProbeWindow = Window & { __probe: Worker };

interface Reply {
  id: number;
  ok: boolean;
  code?: string;
  result?: { type: string; preview: unknown };
}

/** Start the built chunk the way the client does, with WebAssembly entry points counted. */
async function startWorker(page: Page): Promise<PlaywrightWorker> {
  const started = page.waitForEvent('worker');
  const script = workerScriptPath(site.dist);
  await page.evaluate((path) => {
    (window as unknown as ProbeWindow).__probe = new Worker(path, { type: 'module' });
  }, script);
  const worker = await started;
  assert.equal(new URL(worker.url()).pathname, script, 'the started Worker is not the built chunk');
  await worker.evaluate(() => {
    const scope = self as unknown as { __wasmCalls: number };
    scope.__wasmCalls = 0;
    const wasm = WebAssembly as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ['instantiate', 'compile', 'instantiateStreaming']) {
      const original = wasm[name]!;
      wasm[name] = (...args) => {
        scope.__wasmCalls += 1;
        return original.apply(wasm, args);
      };
    }
  });
  return worker;
}

const wasmCalls = (worker: PlaywrightWorker): Promise<number> =>
  worker.evaluate(() => (self as unknown as { __wasmCalls: number }).__wasmCalls);

/** Post one message and resolve with the reply carrying its id. */
function ask(page: Page, message: { id: number } & Record<string, unknown>): Promise<Reply> {
  return page.evaluate(
    (sent) =>
      new Promise<Reply>((resolve, reject) => {
        const worker = (window as unknown as ProbeWindow).__probe;
        const timer = setTimeout(() => reject(new Error(`no reply to ${JSON.stringify(sent)}`)), 30_000);
        worker.addEventListener('message', (event: MessageEvent) => {
          if ((event.data as Reply).id !== sent.id) return;
          clearTimeout(timer);
          resolve(event.data as Reply);
        });
        worker.postMessage(sent);
      }),
    message,
  );
}

function betaRow(): unknown {
  const beta = snapshotNotes(site.dist).find((note) => note.slug === 'beta');
  assert.ok(beta !== undefined && beta.aliases.length === 2, 'the build published no aliased beta note');
  return beta;
}

test.concurrent('the packaged runtime runs the real preview query against the built snapshot', async () => {
  await site.withPage(async ({ page, server, open }) => {
    const requests = sqliteAssetRequests(page);
    await open('alpha');
    const worker = await startWorker(page);

    const reply = await ask(page, { id: 1, type: 'preview', slug: 'beta' });
    assert.equal(reply.ok, true, `a valid preview failed: ${JSON.stringify(reply)}`);
    assert.equal(reply.result?.type, 'preview');
    assert.deepEqual(reply.result?.preview, betaRow(), 'the Worker preview differs from the database row');
    // The positive control for the zero counts below: the counter sees a real import.
    assert.ok((await wasmCalls(worker)) > 0, 'the WebAssembly counter saw nothing on a successful load');

    const paths = requests.map((url) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, server.origin);
      return parsed.pathname;
    });
    assert.ok(paths.includes(`/data/${basename(snapshotPath(site.dist))}`), `no digest-named snapshot: ${paths}`);
    assert.ok(paths.some((path) => /^\/wasm\/sqlite3\.[0-9a-f]{64}\.wasm$/.test(path)), `no digest-named WASM: ${paths}`);
  });
});

const OVERSIZED = [
  { name: 'snapshot', pattern: SNAPSHOT_ROUTE, cap: WORKER_LIMITS.maxSnapshotBytes },
  { name: 'WASM', pattern: WASM_ROUTE, cap: WORKER_LIMITS.maxWasmBytes },
];

test.concurrent.for(OVERSIZED)('oversized $name data rejects integrity before any WebAssembly call', async (row) => {
  await site.withPage(async ({ page, server, open }) => {
    server.override({ pattern: row.pattern, body: Buffer.alloc(row.cap + 4096, 0x57), unending: true });
    await open('alpha');
    const worker = await startWorker(page);
    const reply = await ask(page, { id: 1, type: 'preview', slug: 'beta' });
    assert.deepEqual({ ok: reply.ok, code: reply.code }, { ok: false, code: 'integrity' });
    assert.equal(await wasmCalls(worker), 0, 'oversized data reached WebAssembly despite the decoded-byte cap');
  });
});

/**
 * One request per refusal class: a missing argument, an operation the protocol
 * does not define, a wrong argument type (page size is an argument of paginated
 * operations only), and a path rather than a slug.
 */
const MALFORMED: readonly Record<string, unknown>[] = [
  { type: 'preview' },
  { type: 'sql', sql: 'SELECT * FROM nodes' },
  { type: 'backlinks', slug: 'beta', pageSize: 'all' },
  { type: 'preview', slug: '../../secret' },
];

test.concurrent('invalid operation arguments are refused without executing, and extras are ignored', async () => {
  await site.withPage(async ({ page, open }) => {
    await open('alpha');
    await startWorker(page);

    for (const [index, message] of MALFORMED.entries()) {
      const reply = await ask(page, { id: index + 1, ...message });
      assert.equal(reply.ok, false, `a malformed request was accepted: ${JSON.stringify(reply)}`);
      assert.deepEqual(Object.keys(reply).sort(), ['code', 'id', 'ok'], JSON.stringify(reply));
      for (const forbidden of ['SELECT', 'sql', '/etc/', snapshotPath(site.dist), '/data/']) {
        assert.ok(!JSON.stringify(reply).includes(forbidden), `the refusal leaked ${forbidden}`);
      }
    }

    // An extra field is ignored, never executed or echoed, and the connection survived the refusals.
    const accepted = await ask(page, { id: 9, type: 'preview', slug: 'beta', extra: 'DROP TABLE nodes' });
    assert.equal(accepted.ok, true, `extra keys broke a valid request: ${JSON.stringify(accepted)}`);
    assert.deepEqual(accepted.result?.preview, betaRow());
    assert.doesNotMatch(JSON.stringify(accepted), /DROP TABLE nodes|"extra"/);
  });
});
