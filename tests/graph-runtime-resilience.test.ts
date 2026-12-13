/**
 * Interactive graph runtime resilience & failure controls: blocked WASM/snapshot
 * recovery, hung-Worker deadline termination, stale-reply sequence guards,
 * isolated-note omission, and cold-load loading announcement.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { translate } from '../src/lib/translations.ts';
import {
  GLOBAL_DRAWN,
  HUB_LOCAL_DRAWN,
  HUB_STATIC,
  RECENTER_SEQUENCE,
  TEAM_DRAWN,
} from './fixtures/graph-runtime-corpus.ts';
import { collectPageErrors, countWorkerTerminations, workerTerminations } from './support/browser-site.ts';
import {
  GARDEN_LABEL,
  drawnSlugs,
  filled,
  graphReplies,
  holdNextWorkerRequest,
  readHeldRequest,
  recordWorkerActivity,
  releaseHeldRequest,
  useGraphSite,
  waitForAnswer,
  waitForCenter,
  waitForReplyCount,
  waitForStatus,
  workerCreations,
} from './support/graph-runtime.ts';

const harness = useGraphSite();

test('a blocked wasm download keeps the static page and recovers when it is served again', async () => {
  await harness.withPage(async (page) => {
    const errors = collectPageErrors(page);
    await page.route('**/*.wasm', (route) => route.abort());
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });

    const region = page.locator('[data-graph-region="note-graph"]');
    const staticNodes = await region.locator('.graph-nodes a.graph-node').count();
    const staticRows = await region.locator('.graph-table tbody tr').count();
    const staticOutgoing = await page.locator('aside[aria-labelledby="outgoing-title"] .relations-list a').count();

    await page.locator('[data-graph-activate]').click();
    await waitForStatus(page, translate('en').graphExplorerFailed);
    assert.equal(await region.locator('.graph-nodes a.graph-node').count(), staticNodes);
    assert.equal(await region.locator('.graph-table tbody tr').count(), staticRows);
    assert.equal(await region.locator('.graph-nodes a[href="/notes/peer-01/"]').count(), 1);
    assert.equal(await page.locator('aside[aria-labelledby="outgoing-title"] .relations-list a').count(), staticOutgoing);

    await page.unroute('**/*.wasm');
    await page.locator('[data-graph-activate]').click();
    await waitForStatus(page, filled(translate('en').graphExplorerStatusLocal, { shown: 12, total: 17 }), 30_000);
    assert.deepEqual(await drawnSlugs(page), [...HUB_LOCAL_DRAWN]);
    assert.deepEqual(errors, []);
  });
}, 120_000);

test('a Worker that stops replying is terminated at its deadline and the next intent creates a new one', async () => {
  await harness.withPage(async (page) => {
    await countWorkerTerminations(page);
    await recordWorkerActivity(page);
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    await page.locator('[data-graph-activate]').click();
    await waitForAnswer(page);
    assert.equal((await drawnSlugs(page)).length, HUB_STATIC.figureNodes);

    await page.evaluate(() => {
      const original = Worker.prototype.postMessage;
      (window as unknown as { __restorePostMessage: () => void }).__restorePostMessage = () => {
        Worker.prototype.postMessage = original;
      };
      Worker.prototype.postMessage = () => {};
    });

    await page.locator('[data-graph-activate]').click();
    await page.waitForFunction(() => (window as unknown as { __terminateCount: number }).__terminateCount >= 1, undefined, {
      timeout: 20_000,
    });
    await waitForStatus(page, translate('en').graphExplorerFailed);
    assert.equal(await workerTerminations(page), 1);
    assert.equal(await page.locator('[data-graph-region="note-graph"] .graph-nodes a.graph-node').count(), HUB_STATIC.figureNodes);
    assert.equal(await page.locator('[data-graph-region="note-graph"] .graph-table tbody tr').count(), HUB_STATIC.tableRows);

    await page.evaluate(() => (window as unknown as { __restorePostMessage: () => void }).__restorePostMessage());
    await page.locator('[data-graph-activate]').click();
    await waitForStatus(
      page,
      filled(translate('en').graphExplorerStatusLocal, { shown: HUB_STATIC.shown, total: HUB_STATIC.total }),
      30_000,
    );
    assert.deepEqual(await drawnSlugs(page), [...HUB_LOCAL_DRAWN]);
    assert.ok((await workerCreations(page)) >= 2);
  });
}, 120_000);

test('a released stale filter reply cannot overwrite the newer filter', async () => {
  await harness.withPage(async (page) => {
    await recordWorkerActivity(page);
    await page.goto(`${harness.site.origin}/graph/`, { waitUntil: 'load' });
    await page.locator('[data-graph-activate]').click();
    await waitForAnswer(page);
    assert.equal((await drawnSlugs(page)).length, GLOBAL_DRAWN.length);

    await holdNextWorkerRequest(page, 'globalGraph');
    await page.selectOption('[data-graph-tag]', 'team');
    const held = await readHeldRequest(page);
    assert.equal(held.armed, false);
    assert.equal(held.message?.type, 'globalGraph');
    assert.equal(held.message?.tagKey, 'team');

    await page.selectOption('[data-graph-tag]', 'garden');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.graph-nodes a.graph-node').length === 3 &&
        document.querySelector('.graph-nodes a.graph-node')?.getAttribute('href') === '/notes/island/',
    );
    const gardenDrawn = await drawnSlugs(page);

    await releaseHeldRequest(page);
    assert.equal((await readHeldRequest(page)).released, true);
    await waitForReplyCount(page, 'globalGraph', 3);

    const replies = (await graphReplies(page)).filter((r) => r.ok && r.result?.type === 'globalGraph');
    assert.deepEqual(replies.at(-1)?.result?.graph?.nodes?.map((n) => n.slug), [...TEAM_DRAWN]);
    assert.deepEqual(await drawnSlugs(page), gardenDrawn);
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusFiltered, { tag: GARDEN_LABEL, shown: 3, total: 3 }),
    );
  });
}, 120_000);

test('a released stale center reply cannot overwrite the newer center', async () => {
  await harness.withPage(async (page) => {
    await recordWorkerActivity(page);
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    await page.locator('[data-graph-activate]').click();
    await waitForStatus(
      page,
      filled(translate('en').graphExplorerStatusLocal, { shown: HUB_STATIC.shown, total: HUB_STATIC.total }),
    );
    assert.deepEqual(await drawnSlugs(page), [...HUB_LOCAL_DRAWN]);

    await holdNextWorkerRequest(page, 'localGraph');
    await page.locator('.graph-table').evaluate((details: HTMLDetailsElement) => {
      details.open = true;
    });
    await page.locator('[data-graph-recenter="peer-02"]').first().click();
    const held = await readHeldRequest(page);
    assert.equal(held.armed, false);
    assert.equal(held.message?.type, 'localGraph');
    assert.equal(held.message?.slug, 'peer-02');

    const peer03 = RECENTER_SEQUENCE[3]!;
    assert.equal(peer03.center, 'peer-03');
    await page.locator('[data-graph-recenter="peer-03"]').first().click();
    await waitForCenter(page, peer03.center!);
    const drawn = await drawnSlugs(page);
    assert.deepEqual(drawn, [...peer03.drawn]);

    await releaseHeldRequest(page);
    await waitForReplyCount(page, 'localGraph', 3);

    const replies = (await graphReplies(page)).filter((r) => r.ok && r.result?.type === 'localGraph');
    assert.deepEqual(replies.map((r) => r.result?.graph?.center?.slug), ['hub', 'peer-03', 'peer-02']);
    assert.deepEqual(await drawnSlugs(page), drawn);
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusLocal, { shown: 3, total: 3 }),
    );
  });
}, 120_000);

test('a note with no neighbourhood offers no explorer that would draw nothing', async () => {
  await harness.withPage(async (page) => {
    await page.goto(`${harness.site.origin}/notes/island/`, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.graph-region .empty-state').isVisible(), true);
    assert.equal(await page.locator('.graph-region [data-graph-controls]').count(), 0);
    assert.equal(await page.locator('.graph-region [data-graph-status]').count(), 0);
  });
}, 120_000);

test('a blocked snapshot leaves the static figure, table, and links intact', async () => {
  await harness.withPage(async (page) => {
    await page.route('**/data/site.*', (route) => route.abort());
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    const staticNodes = await page.locator('.graph-region .graph-nodes a.graph-node').count();
    const staticRows = await page.locator('.graph-region .graph-table tbody tr').count();
    await page.locator('[data-graph-activate]').click();
    await waitForStatus(page, translate('en').graphExplorerFailed);
    assert.equal(await page.locator('.graph-region .graph-nodes a.graph-node').count(), staticNodes);
    assert.equal(await page.locator('.graph-region .graph-table tbody tr').count(), staticRows);
    assert.equal(await page.locator('.graph-region .graph-nodes a[href="/notes/peer-01/"]').count(), 1);
  });
}, 120_000);

test('a cold load announces the loading state in the polite status region', async () => {
  await harness.withPage(async (page) => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    await page.route('**/data/site.*', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    const status = page.locator('[data-graph-status]');
    assert.equal(await status.getAttribute('role'), 'status');
    assert.equal(await status.getAttribute('aria-live'), 'polite');
    assert.equal((await status.textContent()) ?? '', '');

    await page.locator('[data-graph-activate]').click();
    const loading = translate('en').graphExplorerLoading;
    assert.ok(loading !== '');
    await waitForStatus(page, loading, 10_000);
    release();
    await waitForStatus(
      page,
      filled(translate('en').graphExplorerStatusLocal, { shown: HUB_STATIC.shown, total: HUB_STATIC.total }),
      30_000,
    );
  });
}, 120_000);
