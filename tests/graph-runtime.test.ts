/**
 * Interactive graph exploration in a real browser: local neighbourhood hub
 * workflow, global ranking & tag filters, empty/unknown-center states, render
 * instrumentation, mixed-language redraws, blocked-asset recovery, the stale
 * reply guard, and the loading announcement.
 *
 * The Worker deadline, teardown, and rebuild are gated against a fake Worker in
 * `tests/snapshot-client.test.ts`.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Page } from 'playwright';

import { translate } from '../src/lib/translations.ts';
import {
  CORPUS_SIZE,
  CORPUS_SLUGS,
  GARDEN_DRAWN,
  GARDEN_EDGE_COUNT,
  GLOBAL_DRAWN,
  GLOBAL_OMITTED,
  HUB_LOCAL_DRAWN,
  HUB_LOCAL_EDGES,
  HUB_NEIGHBOURS,
  HUB_REPLY_CENTERS,
  HUB_STATIC,
  HUB_TABLE,
  PEER01_DRAWN,
  PEER01_FIGURE_LANGS,
  PEER01_LOCAL_EDGES,
  PEER01_TABLE_LANGS,
  RECENTER_SEQUENCE,
  TEAM_DRAWN,
  TEAM_EDGE_COUNT,
  ZH_NOTE_DRAWN,
  ZH_NOTE_FIGURE_LANGS,
  ZH_NOTE_TABLE_LANGS,
  ZH_NOTE_TITLE,
  peerTitle,
} from './fixtures/graph-runtime-corpus.ts';
import {
  collectPageErrors,
  countWorkerTerminations,
  sqliteAssetRequests,
  tabTo,
  workerTerminations,
} from './support/browser-site.ts';
import {
  GARDEN_LABEL,
  anchorLanguages,
  assertLiveFrameTransition,
  assetCounts,
  drawnSlugs,
  figureFrame,
  filled,
  graphReplies,
  holdNextWorkerRequest,
  liveTableRows,
  parsedEdges,
  readHeldRequest,
  recordWorkerActivity,
  releaseHeldRequest,
  useGraphSite,
  waitForAnswer,
  waitForCenter,
  waitForReplyCount,
  waitForStatus,
  workerCreations,
  type LiveTableRow,
} from './support/graph-runtime.ts';

const harness = useGraphSite();

/** Choose a tag no note carries, which the chooser does not offer on its own. */
async function selectEmptyTag(page: Page): Promise<void> {
  await page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>('[data-graph-tag]')!;
    select.append(new Option('empty-tag', 'empty-tag'));
    select.value = 'empty-tag';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitForStatus(page, translate('en').graphExplorerEmptyFilter);
  const region = page.locator('[data-graph-region="site-graph"]');
  assert.equal(await region.locator('.graph-nodes a.graph-node').count(), 0);
  assert.equal(await region.locator('.graph-table tbody tr').count(), 0);
  assert.equal(await page.locator('.graph-edges line').count(), 0);
}

test.concurrent('hub: static 12 of 17, exact live edges, keyboard open/reset/re-centre, and one shared Worker with previews', async () => {
  await harness.withPage(async (page) => {
    await countWorkerTerminations(page);
    await recordWorkerActivity(page);
    const requests = sqliteAssetRequests(page);
    const errors = collectPageErrors(page);
    await page.addInitScript(() => {
      (window as unknown as { __quietRenderEvents: unknown[] }).__quietRenderEvents = [];
      document.addEventListener('graph-render', (event) => {
        (window as unknown as { __quietRenderEvents: unknown[] }).__quietRenderEvents.push(
          (event as CustomEvent<{ scope: string; ms: number }>).detail,
        );
      });
    });
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    await page.waitForTimeout(300);

    const region = page.locator('[data-graph-region="note-graph"]');
    assert.deepEqual(requests, [], 'ordinary reading requested SQLite assets');
    assert.equal(await region.locator('.graph-nodes a.graph-node').count(), HUB_STATIC.figureNodes);
    assert.equal(await region.locator('.graph-table tbody tr').count(), HUB_STATIC.tableRows);
    assert.equal(await region.locator('[data-graph-figure-label]').isVisible(), true);

    const bound = ((await region.locator('.graph-bound span').textContent()) ?? '').trim();
    assert.equal(bound, translate('en').graphBoundedLocal(HUB_STATIC.shown, HUB_STATIC.total));
    assert.match(bound, /\b12 of 17\b/);

    const outgoing = await page
      .locator('aside[aria-labelledby="outgoing-title"] .relations-list a')
      .evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute('href')));
    assert.equal(outgoing.length, HUB_STATIC.outgoingLinks);
    assert.deepEqual([...outgoing].sort(), HUB_NEIGHBOURS.map((slug) => `/notes/${slug}/`).sort());
    for (const omitted of HUB_NEIGHBOURS.slice(12)) {
      assert.ok(outgoing.includes(`/notes/${omitted}/`), `outgoing list omits ${omitted}`);
    }

    const staticFrame = await figureFrame(page);

    // Keyboard activation
    assert.equal(await tabTo(page, '[data-graph-activate]'), true);
    await page.keyboard.press('Enter');
    await waitForStatus(
      page,
      filled(translate('en').graphExplorerStatusLocal, { shown: HUB_STATIC.shown, total: HUB_STATIC.total }),
    );

    assert.deepEqual(await drawnSlugs(page), [...HUB_LOCAL_DRAWN]);
    assert.equal(await region.locator('.graph-table tbody tr').count(), HUB_STATIC.tableRows);
    assert.equal(await region.locator('[data-graph-figure-label]').isVisible(), false);
    assert.equal(await region.locator('.graph-bound span').isVisible(), false);
    const liveName = await page.locator('svg.graph-svg').getAttribute('aria-label');
    assert.ok(liveName && !/\d/.test(liveName));

    // Re-center button labels and live table cells
    const recenterTemplate = await page.locator('[data-graph-controls]').getAttribute('data-graph-recenter-label');
    assert.ok(recenterTemplate);
    assert.equal(
      await region.locator('[data-graph-recenter="peer-01"]').getAttribute('aria-label'),
      filled(recenterTemplate, { title: peerTitle('peer-01') }),
    );
    assert.equal(await region.locator('button[data-graph-recenter]').count(), HUB_STATIC.tableRows);

    const rows = await liveTableRows(page);
    assert.equal(rows.length, HUB_TABLE.rows);
    const rowFor = (slug: string): LiveTableRow => {
      const row = rows.find((c) => c.note === `/notes/${slug}/`);
      assert.ok(row !== undefined, `missing table row for ${slug}`);
      return row;
    };
    assert.equal(rowFor('hub').relation, translate('en').graphSubjectRelation);
    assert.equal(rowFor('hub').degree, String(HUB_TABLE.hub.degree));
    assert.equal(rowFor('peer-01').relation, translate('en').graphOutgoingRelation);
    assert.equal(rowFor('peer-01').degree, String(HUB_TABLE['peer-01'].degree));
    assert.deepEqual(
      rowFor('peer-01').joined.map((h) => h.replace(/^\/notes\/|\/$/g, '')),
      [...HUB_TABLE['peer-01'].joined],
    );

    assert.equal(
      await page.locator('.graph-nodes a[href="/notes/peer-05/"]').getAttribute('aria-label'),
      filled(translate('en').graphExplorerNodeLabelOne, {
        title: peerTitle('peer-05'),
        relation: translate('en').graphOutgoingRelation,
        degree: 1,
      }),
    );

    const edges = await parsedEdges(page);
    assert.deepEqual(
      edges.map(({ from, to, mutual, incoming }) => ({ from, to, mutual, incoming })),
      [...HUB_LOCAL_EDGES],
    );
    for (const edge of edges) {
      assert.equal(edge.markerEnd, true);
      assert.equal(edge.markerStart, edge.mutual);
    }
    assert.ok(edges.some((e) => e.from === 'peer-03' && e.to === 'peer-01'));
    assert.ok(!edges.some((e) => e.from === 'hub' && e.to === 'peer-13'));

    const peerLabel = await page.locator('.graph-nodes a[href="/notes/peer-01/"]').getAttribute('aria-label');
    assert.ok(peerLabel?.includes('Peer 01') && peerLabel.includes(translate('en').graphOutgoingRelation));
    const subjectLabel = await page.locator('.graph-nodes a[href="/notes/hub/"]').getAttribute('aria-label');
    assert.ok(subjectLabel?.includes(translate('en').graphSubjectRelation));

    // Keyboard reset
    assert.equal(await tabTo(page, '[data-graph-reset-control]'), true);
    await page.keyboard.press('Space');
    await waitForReplyCount(page, 'localGraph', 2);
    assert.deepEqual(await drawnSlugs(page), [...HUB_LOCAL_DRAWN]);
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusLocal, { shown: HUB_STATIC.shown, total: HUB_STATIC.total }),
    );

    // Keyboard & click re-centering sequence
    await page.locator('.graph-table').evaluate((details: HTMLDetailsElement) => {
      details.open = true;
    });
    const observed = [await drawnSlugs(page)];
    let frameChecked = false;
    for (const [index, step] of RECENTER_SEQUENCE.slice(1).entries()) {
      if (index === 0) {
        assert.equal(await tabTo(page, `[data-graph-recenter="${step.center}"]`), true);
        await page.keyboard.press('Space');
      } else {
        await page.locator(`[data-graph-recenter="${step.center}"]`).first().click();
      }
      await waitForCenter(page, step.center!);
      if (index === 0) {
        assert.equal(
          await page.evaluate(() => document.activeElement?.getAttribute('data-graph-recenter')),
          step.center,
        );
      }
      if (!frameChecked && step.center === 'peer-02') {
        frameChecked = true;
        await assertLiveFrameTransition(page, staticFrame);
      }
      observed.push(await drawnSlugs(page));
      if (step.center === 'peer-01') {
        assert.deepEqual(await parsedEdges(page), [...PEER01_LOCAL_EDGES]);
      }
    }

    assert.deepEqual(observed, RECENTER_SEQUENCE.map((step) => [...step.drawn]));
    for (const drawn of observed) assert.ok(drawn.length <= 13);

    const replies = (await graphReplies(page)).filter((r) => r.ok && r.result?.type === 'localGraph');
    assert.deepEqual(replies.map((r) => r.result?.graph?.center?.slug), [...HUB_REPLY_CENTERS]);

    // Hover preview shares the same Worker
    await page.locator('aside[aria-labelledby="outgoing-title"] .relations-list a[href="/notes/peer-02/"]').first().hover();
    await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 15_000 });
    assert.ok(((await page.locator('#link-preview').textContent()) ?? '').includes('Peer 02'));

    assert.deepEqual(assetCounts(requests), { db: 1, wasm: 1, glue: 1, worker: 1 });
    assert.equal(await workerTerminations(page), 0);
    assert.equal(await workerCreations(page), 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { __quietRenderEvents: unknown[] }).__quietRenderEvents),
      [],
    );
    const unmeasured = await graphReplies(page);
    assert.ok(unmeasured.length > 0);
    for (const reply of unmeasured) {
      assert.equal('sqlMs' in reply, false);
      assert.equal('phases' in reply, false);
    }
  });
}, 120_000);

test.concurrent('the global graph ranks 60 of 65, filters team and garden exactly, depicts an empty filter, and resets', async () => {
  await harness.withPage(async (page) => {
    await page.goto(`${harness.site.origin}/graph/`, { waitUntil: 'load' });
    const staticFrame = await figureFrame(page);
    const region = page.locator('[data-graph-region="site-graph"]');
    await page.locator('[data-graph-activate]').click();
    await waitForAnswer(page);

    const unfiltered = await drawnSlugs(page);
    assert.deepEqual(unfiltered, [...GLOBAL_DRAWN]);
    assert.equal(unfiltered[0], 'hub');
    assert.equal(await region.locator('button[data-graph-recenter]').count(), 0);
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusGlobal, { shown: GLOBAL_DRAWN.length, total: CORPUS_SIZE }),
    );

    const drawnSet = new Set(unfiltered);
    assert.deepEqual(CORPUS_SLUGS.filter((s) => !drawnSet.has(s)).sort(), [...GLOBAL_OMITTED].sort());

    await page.selectOption('[data-graph-tag]', 'team');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.graph-nodes a.graph-node').length === 3 &&
        document.querySelector('.graph-nodes a.graph-node')?.getAttribute('href') === '/notes/peer-01/',
    );
    assert.deepEqual(await drawnSlugs(page), [...TEAM_DRAWN]);
    assert.equal(await page.locator('.graph-edges line').count(), TEAM_EDGE_COUNT);
    assert.equal(await region.locator('.graph-table tbody tr').count(), TEAM_DRAWN.length);
    assert.ok(!(await drawnSlugs(page)).includes('hub'));
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusFiltered, { tag: 'team', shown: 3, total: 3 }),
    );

    await page.selectOption('[data-graph-tag]', 'garden');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.graph-nodes a.graph-node').length === 3 &&
        document.querySelector('.graph-nodes a.graph-node')?.getAttribute('href') === '/notes/island/',
    );
    const garden = await drawnSlugs(page);
    assert.deepEqual(garden, [...GARDEN_DRAWN]);
    assert.equal(garden[0], 'island');
    assert.notEqual(garden[0], unfiltered[0]);
    assert.equal(await page.locator('.graph-edges line').count(), GARDEN_EDGE_COUNT);
    assert.equal(await region.locator('.graph-table tbody tr').count(), GARDEN_DRAWN.length);
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusFiltered, { tag: GARDEN_LABEL, shown: 3, total: 3 }),
    );
    await assertLiveFrameTransition(page, staticFrame);

    // Empty filter after a live drawing
    await selectEmptyTag(page);

    await page.locator('[data-graph-reset-control]').click();
    await waitForCenter(page, 'hub');
    assert.deepEqual(await drawnSlugs(page), [...GLOBAL_DRAWN]);
    assert.equal(
      (await page.locator('[data-graph-status]').textContent()) ?? '',
      filled(translate('en').graphExplorerStatusGlobal, { shown: GLOBAL_DRAWN.length, total: CORPUS_SIZE }),
    );
  });
}, 120_000);

test.concurrent('a first-load empty filter depicts emptiness, not the unfiltered baseline', async () => {
  await harness.withPage(async (page) => {
    await page.goto(`${harness.site.origin}/graph/`, { waitUntil: 'load' });
    const region = page.locator('[data-graph-region="site-graph"]');
    assert.ok((await region.locator('.graph-nodes a.graph-node').count()) > 0);

    await selectEmptyTag(page);
    assert.equal(await region.locator('[data-graph-figure-label]').isVisible(), false);
    assert.equal(await region.locator('.graph-bound span').isVisible(), false);
    const emptyName = await page.locator('svg.graph-svg').getAttribute('aria-label');
    assert.ok(emptyName && !/\d/.test(emptyName));
  });
}, 120_000);

test.concurrent("an unknown center is a no-match, not a failure, and keeps the stale page's baseline", async () => {
  await harness.withPage(async (page) => {
    await recordWorkerActivity(page);
    await page.route('**/notes/hub/', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/data-graph-center="[^"]*"/, 'data-graph-center="ghost-note"');
      await route.fulfill({ response, body });
    });
    await page.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    const region = page.locator('[data-graph-region="note-graph"]');
    const staticNodes = await region.locator('.graph-nodes a.graph-node').count();
    assert.ok(staticNodes > 0);

    await page.locator('[data-graph-activate]').click();
    await waitForStatus(page, translate('en').graphExplorerUnknownCenter);
    assert.notEqual(await page.locator('[data-graph-status]').textContent(), translate('en').graphExplorerFailed);
    assert.equal(await region.locator('.graph-nodes a.graph-node').count(), staticNodes);
    assert.equal(await region.locator('.graph-table tbody tr').count(), HUB_STATIC.tableRows);
    assert.equal(await region.locator('[data-graph-figure-label]').isVisible(), true);

    const replies = (await graphReplies(page)).filter((r) => r.ok && r.result?.type === 'localGraph');
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.result!.graph, null);
  });
}, 120_000);

test.concurrent('the armed render instrument reports the live drawing with its scope', async () => {
  await harness.withPage(async (armed) => {
    await recordWorkerActivity(armed);
    await armed.addInitScript(() => {
      (window as unknown as { __snapshotMeasurement?: boolean }).__snapshotMeasurement = true;
      (window as unknown as { __graphRenderEvents: { scope: string; ms: number }[] }).__graphRenderEvents = [];
      document.addEventListener('graph-render', (event) => {
        (window as unknown as { __graphRenderEvents: { scope: string; ms: number }[] }).__graphRenderEvents.push(
          (event as CustomEvent<{ scope: string; ms: number }>).detail,
        );
      });
    });
    await armed.goto(`${harness.site.origin}/notes/hub/`, { waitUntil: 'load' });
    await armed.locator('[data-graph-activate]').click();
    await waitForStatus(
      armed,
      filled(translate('en').graphExplorerStatusLocal, { shown: HUB_STATIC.shown, total: HUB_STATIC.total }),
    );

    const events = await armed.evaluate(
      () => (window as unknown as { __graphRenderEvents: { scope: string; ms: number }[] }).__graphRenderEvents,
    );
    assert.equal(events.length, 1);
    assert.equal(events[0]!.scope, 'local');
    assert.ok(Number.isFinite(events[0]!.ms) && events[0]!.ms > 0);

    const measured = (await graphReplies(armed)).filter((r) => r.ok && r.result?.type === 'localGraph');
    assert.equal(measured.length, 1);
    const reply = measured[0]!;
    assert.ok(typeof reply.operationMs === 'number' && Number.isFinite(reply.operationMs) && reply.operationMs > 0);
    assert.ok(typeof reply.sqlMs === 'number' && Number.isFinite(reply.sqlMs) && reply.sqlMs >= 0);
    assert.ok(reply.sqlMs <= reply.operationMs);

    const phases = reply.phases;
    assert.ok(phases !== undefined);
    for (const field of ['totalMs', 'fetchMs', 'digestMs', 'wasmInitMs', 'importMs'] as const) {
      assert.ok(typeof phases[field] === 'number' && Number.isFinite(phases[field]) && phases[field] >= 0);
    }
    assert.ok(phases.totalMs >= Math.max(phases.fetchMs, phases.digestMs, phases.wasmInitMs, phases.importMs));
    assert.ok(typeof phases.wasmMemoryBytes === 'number' && phases.wasmMemoryBytes > 0 && Number.isInteger(phases.wasmMemoryBytes));
  });
}, 120_000);

test.concurrent('a live redraw preserves the static lang attributes of both pages', async () => {
  const cases = [
    {
      url: '/notes/peer-01/',
      expected: {
        drawn: PEER01_DRAWN,
        figure: PEER01_FIGURE_LANGS,
        table: PEER01_TABLE_LANGS,
        status: filled(translate('en').graphExplorerStatusLocal, { shown: 4, total: 4 }),
      },
    },
    {
      url: '/notes/zh-note/',
      expected: {
        drawn: ZH_NOTE_DRAWN,
        figure: ZH_NOTE_FIGURE_LANGS,
        table: ZH_NOTE_TABLE_LANGS,
        status: filled(translate('zh-CN').graphExplorerStatusLocal, { shown: 2, total: 2 }),
      },
    },
  ] as const;

  for (const { url, expected } of cases) {
    await harness.withPage(async (page) => {
      await page.goto(`${harness.site.origin}${url}`, { waitUntil: 'load' });
      const figureScope = '[data-graph-region="note-graph"] .graph-nodes';
      const tableScope = '[data-graph-region="note-graph"] .graph-table tbody';

      assert.deepEqual(await anchorLanguages(page, figureScope), [...expected.figure]);
      assert.deepEqual(await anchorLanguages(page, tableScope), [...expected.table]);

      await page.locator('[data-graph-activate]').click();
      await waitForAnswer(page);
      assert.deepEqual(await drawnSlugs(page), [...expected.drawn]);
      assert.deepEqual(await anchorLanguages(page, figureScope), [...expected.figure]);
      assert.deepEqual(await anchorLanguages(page, tableScope), [...expected.table]);

      const zhAnchor = page.locator(`${figureScope} a[href="/notes/zh-note/"]`);
      assert.equal(await zhAnchor.count(), 1);
      assert.equal(await zhAnchor.textContent(), ZH_NOTE_TITLE);
      const zhLabel = await zhAnchor.getAttribute('aria-label');
      assert.ok(zhLabel !== null && zhLabel.includes(ZH_NOTE_TITLE));
      assert.equal((await page.locator('[data-graph-status]').textContent()) ?? '', expected.status);
    });
  }
}, 180_000);

test.concurrent('a blocked wasm download keeps the static page and recovers when it is served again', async () => {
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

test.concurrent('a released stale filter reply cannot overwrite the newer filter', async () => {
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

test.concurrent('a note with no neighbourhood offers no explorer that would draw nothing', async () => {
  await harness.withPage(async (page) => {
    await page.goto(`${harness.site.origin}/notes/island/`, { waitUntil: 'load' });
    assert.equal(await page.locator('.graph-region .empty-state').isVisible(), true);
    assert.equal(await page.locator('.graph-region [data-graph-controls]').count(), 0);
    assert.equal(await page.locator('.graph-region [data-graph-status]').count(), 0);
  });
}, 120_000);

test.concurrent('a cold load announces the loading state in the polite status region', async () => {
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
