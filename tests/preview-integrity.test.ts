/**
 * Read-only and validation, driven against the *built* Worker chunk in real
 * Chromium under the shipped CSP, with the built snapshot and digest-named WASM.
 * A mock rejection is insufficient evidence for this row.
 *
 * - A named `preview` returns exactly the row the same database holds.
 * - Data over its cap is refused by the reader, before any digest or WebAssembly
 *   entry point runs, whether the body is unsized or lies about its length, and
 *   the next request loads.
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
import { SNAPSHOT_ROUTE, usePreviewSite, WASM_ROUTE, type PreviewContext } from './support/preview-site.ts';
import { snapshotNotes, snapshotPath } from './support/snapshot.ts';

const site = usePreviewSite();

type ProbeWindow = Window & { __probe: Worker };

interface Reply {
  id: number;
  ok: boolean;
  code?: string;
  result?: { type: string; preview: unknown };
}

/** What the Worker did while loading, counted from inside it. */
interface Probe {
  wasm: number;
  digest: number;
  /** The `Content-Length` of every response the Worker received. */
  declared: (string | null)[];
}

type ProbeScope = typeof globalThis & { __probed: Probe };

/** Start the built chunk the way the client does, with its loading steps counted. */
async function startWorker(page: Page): Promise<PlaywrightWorker> {
  const started = page.waitForEvent('worker');
  const script = workerScriptPath(site.dist);
  await page.evaluate((path) => {
    (window as unknown as ProbeWindow).__probe = new Worker(path, { type: 'module' });
  }, script);
  const worker = await started;
  assert.equal(new URL(worker.url()).pathname, script, 'the started Worker is not the built chunk');
  await worker.evaluate(() => {
    const probed: Probe = { wasm: 0, digest: 0, declared: [] };
    (self as unknown as ProbeScope).__probed = probed;
    const count = (target: object, name: string, key: 'wasm' | 'digest'): void => {
      const methods = target as Record<string, (...args: unknown[]) => unknown>;
      const original = methods[name]!;
      methods[name] = (...args) => {
        probed[key] += 1;
        return original.apply(target, args);
      };
    };
    for (const name of ['instantiate', 'compile', 'instantiateStreaming']) count(WebAssembly, name, 'wasm');
    count(crypto.subtle, 'digest', 'digest');
    const fetched = self.fetch.bind(self);
    self.fetch = async (...args) => {
      const response = await fetched(...args);
      probed.declared.push(response.headers.get('content-length'));
      return response;
    };
  });
  return worker;
}

const probed = (worker: PlaywrightWorker): Promise<Probe> =>
  worker.evaluate(() => (self as unknown as ProbeScope).__probed);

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
    // The positive control for the zero counts below: the counters see a real load.
    const counted = await probed(worker);
    assert.ok(counted.wasm > 0, 'the WebAssembly counter saw nothing on a successful load');
    assert.ok(counted.digest > 0, 'the digest counter saw nothing on a successful load');

    const paths = requests.map((url) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, server.origin);
      return parsed.pathname;
    });
    assert.ok(paths.includes(`/data/${basename(snapshotPath(site.dist))}`), `no digest-named snapshot: ${paths}`);
    assert.ok(paths.some((path) => /^\/wasm\/sqlite3\.[0-9a-f]{64}\.wasm$/.test(path)), `no digest-named WASM: ${paths}`);
  });
});

/** Answer with `body` until the returned restore runs. */
type Inject = (context: PreviewContext, body: Buffer) => Promise<() => Promise<void>>;

/** Chunked and never ended, so only a reader that stops at its own cap ever answers. */
const unending =
  (pattern: RegExp): Inject =>
  async ({ server }, body) => {
    server.override({ pattern, body, unending: true });
    return async () => server.override(undefined);
  };

/**
 * A `Content-Length` far below the body it heads. Over a real socket the header
 * frames the response and truncates it (`tests/snapshot-fetch-bounded.test.ts`),
 * but a response fulfilled inside Chromium arrives whole under the false claim,
 * so here a reader that trusts the header is admitted past its cap.
 */
const understated =
  (glob: string, declared: string): Inject =>
  async ({ page }, body) => {
    await page.route(glob, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Length': declared, 'Content-Type': 'application/octet-stream' },
        body,
      }),
    );
    return () => page.unroute(glob);
  };

interface Oversized {
  name: string;
  cap: number;
  inject: Inject;
  /** The false length the Worker must have been shown, or the row is vacuous. */
  declared?: string;
}

const OVERSIZED: readonly Oversized[] = [
  { name: 'unsized snapshot', cap: WORKER_LIMITS.maxSnapshotBytes, inject: unending(SNAPSHOT_ROUTE) },
  { name: 'unsized WASM', cap: WORKER_LIMITS.maxWasmBytes, inject: unending(WASM_ROUTE) },
  {
    name: 'under-declared snapshot',
    cap: WORKER_LIMITS.maxSnapshotBytes,
    inject: understated('**/data/site.*', '64'),
    declared: '64',
  },
];

test.concurrent.for<Oversized>(OVERSIZED)(
  'oversized $name data is refused before any digest or WebAssembly call, and a later request loads',
  async (row) => {
    await site.withPage(async (context) => {
      const { page, open } = context;
      const restore = await row.inject(context, Buffer.alloc(row.cap + 4096, 0x57));
      await open('alpha');
      const worker = await startWorker(page);
      const reply = await ask(page, { id: 1, type: 'preview', slug: 'beta' });
      assert.deepEqual({ ok: reply.ok, code: reply.code }, { ok: false, code: 'integrity' });
      const { wasm, digest, declared } = await probed(worker);
      if (row.declared !== undefined) {
        assert.ok(declared.includes(row.declared), `the Worker never saw the false length: ${declared}`);
      }
      // The digest check would also answer `integrity`, after reading everything:
      // only a count of zero says the running cap is what refused the body.
      assert.equal(digest, 0, 'oversized data was read to the end and left for the digest to refuse');
      assert.equal(wasm, 0, 'oversized data reached WebAssembly despite the decoded-byte cap');

      await restore();
      const retried = await ask(page, { id: 2, type: 'preview', slug: 'beta' });
      assert.equal(retried.ok, true, `the refused load poisoned the retry: ${JSON.stringify(retried)}`);
    });
  },
);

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
