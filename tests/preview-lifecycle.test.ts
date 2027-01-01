/**
 * Shared-lifecycle evidence for the lazy preview Worker
 * (`docs/core-design/build-and-runtime.md`, "Lazy Worker lifecycle"): one Worker
 * and initialization per document, a dismissed preview whose late reply cannot
 * attach elsewhere, release on `pagehide`, and a page bound to its own snapshot
 * across a redeploy. Each race is confirmed planted before it is judged.
 */

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { beforeAll, test } from 'vitest';
import type { Page } from 'playwright';

import { focusByTab, sqliteAssetRequests, workerScriptPath } from './support/browser-site.ts';
import { runAncAsync } from './support/cli.ts';
import {
  dismiss,
  holdPreview,
  hoverPreview,
  noteLink,
  PANEL,
  panelShown,
  previewCorpus,
  previewLog,
  releaseHeld,
  usePreviewSite,
  waitForLog,
} from './support/preview-site.ts';
import { useScratch, writeTree } from './support/scratch.ts';
import { snapshotPath } from './support/snapshot.ts';

const site = usePreviewSite();

// The redeploy is built in a copy of the workspace the shared build ran in, so
// whatever that build left beside its output is there for the second one to
// pick up, and a binding carried over cannot go unnoticed.
const scratch = useScratch('anc-redeploy-', 'all');
let redeployed = '';
beforeAll(async () => {
  const workspace = scratch();
  // `site`'s own hook registered first, so its build is finished. Checked: an
  // empty path would copy the working directory instead of the cache entry.
  assert.notEqual(site.dist, '', 'the shared preview build has not run yet');
  cpSync(dirname(site.dist), workspace, { recursive: true });
  writeTree(join(workspace, 'notes'), previewCorpus('Alpha Two'));
  const result = await runAncAsync(workspace, ['build', '--content', 'notes', '--out', 'dist2']);
  assert.equal(result.status, 0, result.output);
  redeployed = join(workspace, 'dist2');
}, 600_000);

/** Hover the alpha link on an open gamma page with its request held inside the page. */
async function holdAlpha(page: Page): Promise<void> {
  await holdPreview(page, 'alpha');
  await noteLink(page, 'alpha').hover();
  await waitForLog(page, 'held', 1);
}

const pagehide = (page: Page): Promise<boolean> =>
  page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));

test.concurrent('concurrent intent initializes one Worker and one snapshot download', async () => {
  await site.withPage(async ({ page, open }) => {
    const requests = sqliteAssetRequests(page);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    await page.route('**/data/site.*', async (route) => {
      entered.resolve();
      await release.promise;
      await route.continue();
    });
    const count = (pattern: RegExp): number => requests.filter((url) => pattern.test(url)).length;

    try {
      await open('alpha');
      await noteLink(page, 'beta').hover();
      await entered.promise;
      // A second intent while the download is held must queue on the same Worker.
      await noteLink(page, 'gamma').hover();
      await waitForLog(page, 'posted', 2);
      assert.equal(await page.locator(PANEL).isHidden(), true, 'a panel appeared, so the hold was not real');

      release.resolve();
      await panelShown(page);
      assert.match((await page.locator(PANEL).textContent()) ?? '', /Gamma/);
      assert.equal(count(/\/data\/site\./), 1, 'a second snapshot download started');
      assert.equal(count(/\/wasm\/.*\.wasm$/), 1, 'the WASM binary was downloaded more than once');
      assert.equal(count(/\/wasm\/.*\.js$/), 1, 'the WASM module was imported more than once');
      assert.equal(count(/\/_astro\/snapshot-worker-/), 1, 'the Worker chunk was fetched more than once');
      assert.equal(page.workers().filter((worker) => worker.url().includes('snapshot-worker-')).length, 1);
    } finally {
      release.resolve();
    }
  });
});

test.concurrent('a dismissed preview delivered late cannot open or replace the focused one', async () => {
  await site.withPage(async ({ page, open }) => {
    await open('gamma');
    await holdAlpha(page);
    await dismiss(page);

    assert.ok(await focusByTab(page, '/notes/beta/'), 'tabbing never reached the beta link');
    await panelShown(page);
    const answered = (await previewLog(page)).replies.length;

    await releaseHeld(page);
    await waitForLog(page, 'replies', answered + 1);
    assert.equal(await page.locator(PANEL).isVisible(), true, 'the late reply closed the focused preview');
    assert.match((await page.locator(PANEL).textContent()) ?? '', /Beta Note/);
    const { shown, releasedAt } = await previewLog(page);
    assert.ok(shown.length > 0 && releasedAt > shown[0]!.at, 'the late-reply race was not actually run');
    for (const entry of shown) assert.match(entry.text, /Beta Note/, 'another panel became visible');
  });
});

test.concurrent('pagehide terminates the Worker and a later intent reinitializes', async () => {
  await site.withPage(async ({ page, open }) => {
    await open('alpha');
    await hoverPreview(page, 'beta');
    await page.keyboard.press('Escape');
    await panelShown(page, false);
    // Leave the link, or the next hover raises no `pointerover`.
    await page.mouse.move(0, 0);

    await pagehide(page);
    await waitForLog(page, 'terminations', 1);
    assert.match(await hoverPreview(page, 'beta'), /Beta Note/);
    assert.equal((await previewLog(page)).terminations, 1);
  });
});

test.concurrent('pagehide while a preview is held settles it without ever showing a panel', async () => {
  await site.withPage(async ({ page, open }) => {
    await open('gamma');
    await holdAlpha(page);
    await pagehide(page);
    await waitForLog(page, 'terminations', 1);

    await releaseHeld(page);
    await page.waitForTimeout(300);
    assert.equal(await page.locator(PANEL).isHidden(), true);
    assert.deepEqual((await previewLog(page)).shown, [], 'the panel became visible after teardown');
  });
});

/**
 * A static snapshot change is a new build at the same origin. The open page
 * keeps asking for its own digest, and a page loaded from the new build previews
 * from the new one.
 */
test.concurrent('a redeploy leaves each page bound to its own snapshot', async () => {
  const original = site.dist;
  const [digestA, digestB] = [basename(snapshotPath(original)), basename(snapshotPath(redeployed))];
  assert.notEqual(digestB, digestA, 'both builds have one digest, so the replacement changes nothing');

  await site.withPage(async ({ page, server, open }) => {
    server.serve(original);
    const requests = sqliteAssetRequests(page);
    const everyRequest: string[] = [];
    page.on('request', (request) => everyRequest.push(request.url()));
    await open('gamma');

    // A returning reader still has the immutable, content-hashed Worker chunk
    // cached; without this it 404s after the redeploy and no DB is ever asked for.
    const chunk = workerScriptPath(original);
    assert.equal(await page.evaluate(async (url) => (await fetch(url)).status, chunk), 200);

    server.serve(redeployed);
    assert.equal((await fetch(`${server.origin}/data/${digestA}`)).status, 404);
    assert.equal((await fetch(`${server.origin}/data/${digestB}`)).status, 200);

    await noteLink(page, 'beta').hover();
    await waitForLog(page, 'replies', 1);
    assert.equal((await previewLog(page)).replies[0]!.ok, false);
    assert.equal(await page.locator(PANEL).isHidden(), true);
    assert.deepEqual((await previewLog(page)).shown, []);
    assert.equal(await noteLink(page, 'beta').getAttribute('href'), '/notes/beta/');
    assert.match((await page.locator('article').textContent()) ?? '', /Gamma links to/);
    const databases = requests.filter((url) => url.includes('/data/site.'));
    assert.deepEqual(databases.map((url) => basename(url)), [digestA], 'the page did not keep its own binding');
    assert.ok(!everyRequest.some((url) => url.includes(digestB)), 'a request named the replacement snapshot');

    // A fresh document from the new build binds, fetches, and shows the new data.
    requests.length = 0;
    await open('gamma');
    assert.match(await hoverPreview(page, 'alpha'), /Alpha Two/);
    assert.deepEqual(
      requests.filter((url) => url.includes('/data/site.')).map((url) => basename(url)),
      [digestB],
    );
  });
});
