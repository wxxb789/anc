/**
 * Failure and retry evidence for the lazy snapshot preview.
 *
 * `docs/core-design/build-and-runtime.md`, "Failure, accessibility, and
 * security": each failure path, blocked separately, rejects the waiting request,
 * clears the failed initialization, keeps the static page and its links, shows
 * no panel, and lets a later explicit intent succeed. A deadline terminates an
 * unresponsive Worker, with no automatic retry.
 *
 * A real Chromium against a real build under the shipped CSP; a missing browser
 * is a failure, not a skip. The decoded-byte caps are
 * `tests/preview-integrity.test.ts` and `tests/snapshot-fetch-bounded.test.ts`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import type { Page } from 'playwright';

import { WORKER_LIMITS } from '../src/lib/worker-protocol.ts';
import {
  assertStaticFallback,
  dismiss,
  holdPreview,
  hoverPreview,
  noteLink,
  previewLog,
  SNAPSHOT_ROUTE,
  usePreviewSite,
  waitForLog,
  type Override,
} from './support/preview-site.ts';
import { snapshotPath } from './support/snapshot.ts';

const site = usePreviewSite();

/** The built snapshot with its last byte flipped: same length, another digest. */
function poisonedSnapshot(dist: string): Buffer {
  const bytes = readFileSync(snapshotPath(dist));
  bytes[bytes.length - 1] ^= 0xff;
  return bytes;
}

interface Fault {
  name: string;
  /** A request pattern aborted in the browser... */
  abort?: string;
  /** ...or bytes the server answers with instead. */
  override?: (dist: string) => Override;
  /** The Worker's verdict; a chunk that never loads yields a termination and no reply. */
  code?: string;
}

const FAULTS: readonly Fault[] = [
  { name: 'a blocked snapshot download', abort: '**/data/site.*', code: 'fetch' },
  { name: 'a blocked WASM download', abort: '**/wasm/**', code: 'fetch' },
  { name: 'a Worker chunk that never loads', abort: '**/_astro/snapshot-worker-*.js' },
  {
    name: 'snapshot bytes with the wrong digest',
    override: (dist) => ({ pattern: SNAPSHOT_ROUTE, body: poisonedSnapshot(dist) }),
    code: 'integrity',
  },
];

test.concurrent.for<Fault>(FAULTS)(
  '$name leaves static reading intact and a later intent previews',
  { timeout: 120_000 },
  async (fault) => {
    await site.withPage(async ({ page, server, open }) => {
      let delivered = 0;
      if (fault.abort !== undefined) {
        await page.route(fault.abort, (route) => {
          delivered += 1;
          return route.abort();
        });
      }
      if (fault.override !== undefined) server.override(fault.override(site.dist));
      await open('alpha');
      await noteLink(page, 'beta').hover();

      if (fault.code === undefined) {
        await waitForLog(page, 'terminations', 1);
      } else {
        await waitForLog(page, 'replies', 1);
        const [reply] = (await previewLog(page)).replies;
        assert.deepEqual({ ok: reply!.ok, code: reply!.code }, { ok: false, code: fault.code });
      }
      if (fault.abort !== undefined) assert.ok(delivered > 0, 'the abort never matched, so this case is vacuous');
      await assertStaticFallback(page, 'beta', fault.name);
      assert.deepEqual((await previewLog(page)).shown, [], 'the panel flickered visible during the failure');

      // Same document: the failure cached nothing, so the next intent previews.
      if (fault.abort !== undefined) await page.unroute(fault.abort);
      server.override(undefined);
      await page.mouse.move(0, 0);
      assert.match(await hoverPreview(page, 'beta'), /Beta Note.*Beta excerpt paragraph/s);
      // The positive control for the stale-description check above.
      assert.equal(await noteLink(page, 'beta').getAttribute('aria-describedby'), 'link-preview');
    });
  },
);

/** A failed preview never replaces the link: following it is a real navigation. */
test.concurrent('after a failed preview the anchor still navigates', async () => {
  await site.withPage(async ({ page, open }) => {
    await page.route('**/wasm/**', (route) => route.abort());
    await open('alpha');
    await noteLink(page, 'beta').hover();
    await waitForLog(page, 'replies', 1);
    const navigation = page.waitForRequest((request) => request.isNavigationRequest());
    await noteLink(page, 'beta').click();
    assert.equal(new URL((await navigation).url()).pathname, '/notes/beta/');
    await page.waitForURL('**/notes/beta/', { timeout: 30_000 });
    assert.match((await page.locator('h1').first().textContent()) ?? '', /Beta Note/);
  });
});

test.concurrent('a request the Worker never answers hits its deadline and a later intent starts a live Worker', async () => {
  await site.withPage(async ({ page, open }) => {
    // The deadline timer is on the main thread, so a fake clock reaches it.
    await page.clock.install();
    await open('alpha');

    // One successful hover first, so the request deadline governs, not the startup one.
    await hoverPreview(page, 'beta');
    await dismiss(page);

    await holdPreview(page, 'beta');
    await noteLink(page, 'beta').hover();
    await waitForLog(page, 'held', 1);
    await page.clock.fastForward(WORKER_LIMITS.requestDeadlineMs - 1_000);
    assert.equal((await previewLog(page)).terminations, 0, 'the Worker was stopped before its deadline');
    await page.clock.fastForward(1_001);
    await waitForLog(page, 'terminations', 1);
    await page.clock.fastForward(WORKER_LIMITS.requestDeadlineMs);
    await assertDeadlineOutcome(page);

    await holdPreview(page, undefined);
    await page.mouse.move(0, 0);
    assert.match(await hoverPreview(page, 'beta'), /Beta Note/);
    assert.equal((await previewLog(page)).terminations, 1, 'recovery needed a termination');
  });
});

async function assertDeadlineOutcome(page: Page): Promise<void> {
  await assertStaticFallback(page, 'beta', 'deadline');
  const log = await previewLog(page);
  assert.equal(log.terminations, 1, 'the deadline did not terminate the Worker exactly once');
  assert.deepEqual(log.posted, ['beta', 'beta'], 'something retried without an explicit intent');
}
