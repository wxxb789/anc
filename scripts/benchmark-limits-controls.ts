/**
 * Browser overload controls for Goal 0008 (`scripts/benchmark-limits.ts`).
 *
 * Each control pushes one configured finite policy past its bound in a real
 * browser, asserts bounded failure and static fallback preservation, restores
 * normal delivery, and proves a fresh retry succeeds.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from 'playwright';

import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../src/lib/snapshot-queries.ts';
import { GLOBAL_NODE_LIMIT, LOCAL_NODE_LIMIT } from '../src/lib/graph-selection.ts';
import { WORKER_LIMITS } from '../src/lib/worker-protocol.ts';
import {
  DEADLINE_MARGIN_MS,
  PACED_BODY_CHUNK_BYTES,
  PACED_BODY_DELAY_MS,
  articleChars,
  askWorker,
  assertPacedBodyBound,
  clientCall,
  createBodyDelivery,
  elapsedFromIntent,
  exportedDispatch,
  hoverLink,
  observeBodyDelivery,
  patchWorkerWasm,
  probeOf,
  readWorkerWasm,
  releaseHeld,
  setDropTypes,
  setHold,
  staticFallbackRecord,
  waitForBodyDelivery,
  type BodyDelivery,
  type Harness,
} from './benchmark-limits-harness.ts';

/** The exact set of browser controls required for a successful limits run. */
export const REQUIRED_CONTROL_IDS = [
  'snapshot-byte-cap',
  'wasm-byte-cap',
  'startup-deadline',
  'query-deadline',
  'page-size-clamp',
  'rendering-policy',
  'pending-bound',
] as const;

export interface ControlRecord {
  id: string;
  name: string;
  status: 'pass' | 'fail' | 'not-implemented';
  observations: Record<string, unknown>;
  failure?: string;
}

export interface ControlOutcome {
  observations: Record<string, unknown>;
  notImplemented?: string;
}

export async function runControl(
  id: string,
  name: string,
  body: () => Promise<ControlOutcome>,
): Promise<ControlRecord> {
  try {
    const outcome = await body();
    if (outcome.notImplemented !== undefined) {
      return { id, name, status: 'not-implemented', observations: outcome.observations, failure: outcome.notImplemented };
    }
    return { id, name, status: 'pass', observations: outcome.observations };
  } catch (error) {
    return {
      id,
      name,
      status: 'fail',
      observations: (error as { observations?: Record<string, unknown> }).observations ?? {},
      failure: error instanceof Error ? error.message : String(error),
    };
  }
}

function withObservations(error: unknown, observations: Record<string, unknown>): never {
  (error as { observations?: Record<string, unknown> }).observations = observations;
  throw error;
}

function pacedOverLimitBody(capBytes: number, fill: number): {
  bodyBytes: number;
  fill: number;
  delivery: BodyDelivery;
} {
  const extra = Math.max(PACED_BODY_CHUNK_BYTES * 32, Math.ceil(capBytes / 8));
  const bodyBytes = capBytes + extra;
  return { bodyBytes, fill, delivery: createBodyDelivery(bodyBytes) };
}

/** Controls 1 & 2 — decoded snapshot-byte and WASM-byte caps with paced streaming proof. */
export async function controlDecodedByteCap(harness: Harness, asset: 'snapshot' | 'wasm'): Promise<ControlOutcome> {
  const observations: Record<string, unknown> = {};
  const isWasm = asset === 'wasm';
  const path = harness.paths[asset];
  const capBytes = isWasm ? WORKER_LIMITS.maxWasmBytes : WORKER_LIMITS.maxSnapshotBytes;
  const contentType = isWasm ? 'application/wasm' : 'application/octet-stream';
  const fill = isWasm ? 0x57 : 0x41;
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    const currentPath = harness.notePath(harness.hubSlug);
    await page.goto(harness.origin + currentPath, { waitUntil: 'load' });
    const href = await harness.pickLink(page, currentPath);
    const baseline = await articleChars(page);

    const body = pacedOverLimitBody(capBytes, fill);
    const hitsBefore = harness.site.hits.get(path) ?? 0;
    harness.site.routes.set(path, {
      kind: 'paced-body',
      contentType,
      bodyBytes: body.bodyBytes,
      fill: body.fill,
      pace: { chunkBytes: PACED_BODY_CHUNK_BYTES, delayMs: PACED_BODY_DELAY_MS },
      delivery: body.delivery,
    });

    await setHold(page, true);
    const workerCreated = page.waitForEvent('worker', { timeout: 30_000 });
    await hoverLink(page, href);
    const worker = await workerCreated;
    await patchWorkerWasm(worker);
    await releaseHeld(page);
    await page.waitForFunction(
      () => ((window as unknown as { __limits?: { replies: unknown[] } }).__limits?.replies.length ?? 0) > 0,
      undefined,
      { timeout: 120_000 },
    );
    await waitForBodyDelivery(body.delivery);

    const firstProbe = await probeOf(page);
    const first = firstProbe.replies[0]!;
    const workerWasm = await readWorkerWasm(worker);
    const fallback = await staticFallbackRecord(page, href, baseline);
    const afterFailure = isWasm ? firstProbe : await probeOf(page);
    const deliveryEvidence = observeBodyDelivery(body.delivery);

    observations['capBytes'] = capBytes;
    observations['bodyBytes'] = body.bodyBytes;
    observations['routeHits'] = (harness.site.hits.get(path) ?? 0) - hitsBefore;
    observations['firstReply'] = first;
    observations['workerWasm'] = workerWasm;
    observations['delivery'] = deliveryEvidence;
    if (!isWasm) {
      observations['pageWasm'] = {
        calls: afterFailure.pageWasmCalls,
        patched: afterFailure.pageWasmPatched,
      };
    }
    observations['staticFallback'] = fallback;

    const assetLabel = isWasm ? 'WASM' : 'snapshot';
    assert.equal(first.ok, false, `an oversized ${assetLabel} produced a successful reply: ${JSON.stringify(first)}`);
    assert.equal(
      first.code,
      'integrity',
      isWasm
        ? `the WASM cap failed with the wrong verdict: ${JSON.stringify(first)}`
        : `the cap failed with the wrong verdict: ${JSON.stringify(first)}`,
    );
    assert.ok(
      (observations['routeHits'] as number) >= 1,
      isWasm
        ? 'the synthetic WASM was never requested, so this case is vacuous'
        : 'the synthetic body was never requested, so this case is vacuous',
    );
    assertPacedBodyBound(deliveryEvidence, capBytes);
    assert.equal(workerWasm.patched, true, 'the Worker WASM patch did not install, so a zero counter proves nothing');
    assert.equal(
      workerWasm.calls,
      0,
      isWasm
        ? 'the oversized WASM was instantiated despite the decoded-byte cap'
        : 'the oversized snapshot reached WebAssembly despite the decoded-byte cap',
    );
    if (!isWasm) {
      assert.equal(afterFailure.pageWasmCalls, 0, 'the page itself instantiated WebAssembly');
      assert.equal(afterFailure.pageWasmPatched, true, 'the page WASM patch did not install');
    }

    harness.site.routes.delete(path);
    await hoverLink(page, href);
    await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 20_000 });
    const retryText = (await page.locator('#link-preview').textContent()) ?? '';
    const afterRetry = await probeOf(page);
    observations['retry'] = {
      panelTextLength: retryText.length,
      lastReply: afterRetry.replies.at(-1),
      workers: afterRetry.workers,
      terminations: afterRetry.terminations,
    };
    assert.ok(retryText.length > 0, `the restored ${assetLabel} produced an empty preview`);
    assert.equal(afterRetry.replies.at(-1)?.ok, true, 'the retry did not settle with a successful reply');
    return { observations };
  } catch (error) {
    return withObservations(error, observations);
  } finally {
    harness.site.routes.delete(path);
    await context.close();
  }
}

/** Control 3 — startup deadline: stall snapshot head until termination, then retry cleanly. */
export async function controlStartupDeadline(harness: Harness): Promise<ControlOutcome> {
  const observations: Record<string, unknown> = {};
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    const currentPath = harness.notePath(harness.hubSlug);
    await page.goto(harness.origin + currentPath, { waitUntil: 'load' });
    const href = await harness.pickLink(page, currentPath);
    const baseline = await articleChars(page);

    harness.site.routes.set(harness.paths.snapshot, { kind: 'stall' });
    await hoverLink(page, href);
    await page.waitForFunction(
      () => ((window as unknown as { __limits?: { terminations: number } }).__limits?.terminations ?? 0) >= 1,
      undefined,
      { timeout: WORKER_LIMITS.startupDeadlineMs + DEADLINE_MARGIN_MS + 15_000 },
    );
    const whileStalled = await probeOf(page);
    const startupIntent = whileStalled.intents.findLast((intent) => intent.type === 'preview');
    const startupTermination = whileStalled.terminationTimes.at(-1);
    const elapsedMs = elapsedFromIntent(startupIntent?.at, startupTermination);
    const fallback = await staticFallbackRecord(page, href, baseline);

    observations['deadlineMs'] = WORKER_LIMITS.startupDeadlineMs;
    observations['elapsedMs'] = elapsedMs;
    observations['whileStalled'] = {
      workers: whileStalled.workers,
      terminations: whileStalled.terminations,
      replies: whileStalled.replies.length,
      sent: whileStalled.sent,
      intents: whileStalled.intents,
      terminationTimes: whileStalled.terminationTimes,
    };
    observations['staticFallback'] = fallback;

    assert.ok(elapsedMs >= WORKER_LIMITS.startupDeadlineMs, `the Worker was terminated before its startup deadline: ${elapsedMs}ms`);
    assert.ok(
      elapsedMs < WORKER_LIMITS.startupDeadlineMs + DEADLINE_MARGIN_MS + 15_000,
      `the startup deadline was not bounded in any useful sense: ${elapsedMs}ms`,
    );
    assert.equal(whileStalled.terminations, 1, 'the stalled Worker was not terminated exactly once');
    assert.equal(whileStalled.replies.length, 0, 'the stalled Worker answered, so the stall never happened');
    assert.equal(whileStalled.workers, 1, 'a second Worker was constructed without an explicit intent');

    harness.site.routes.delete(harness.paths.snapshot);
    await hoverLink(page, href);
    await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 20_000 });
    const retryText = (await page.locator('#link-preview').textContent()) ?? '';
    const afterRetry = await probeOf(page);
    observations['retry'] = {
      panelTextLength: retryText.length,
      lastReply: afterRetry.replies.at(-1),
      workers: afterRetry.workers,
      terminations: afterRetry.terminations,
    };
    assert.ok(retryText.length > 0, 'a later intent after the startup deadline produced an empty preview');
    assert.equal(afterRetry.replies.at(-1)?.ok, true, 'the retry after a startup deadline did not settle successfully');
    assert.equal(afterRetry.workers, 2, 'the retry reused the terminated Worker instead of constructing a fresh one');
    assert.equal(afterRetry.terminations, 1, 'the recovery terminated a Worker, so cleanup was not settled');
    return { observations };
  } catch (error) {
    return withObservations(error, observations);
  } finally {
    harness.site.routes.delete(harness.paths.snapshot);
    await context.close();
  }
}

/** Control 4 — query deadline: drop one post-readiness preview, verify bounded termination and recovery. */
export async function controlQueryDeadline(harness: Harness): Promise<ControlOutcome> {
  const observations: Record<string, unknown> = {};
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    const currentPath = harness.notePath(harness.hubSlug);
    await page.goto(harness.origin + currentPath, { waitUntil: 'load' });
    const href = await harness.pickLink(page, currentPath);

    await hoverLink(page, href);
    await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 20_000 });
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    const warm = await probeOf(page);
    assert.equal(warm.replies.at(-1)?.ok, true, 'the warm preview did not settle successfully');
    assert.equal(warm.workers, 1, 'the warm preview did not use exactly one Worker');

    const baseline = await articleChars(page);
    await setDropTypes(page, ['preview']);
    await hoverLink(page, href);
    await page.waitForFunction(
      () => ((window as unknown as { __limits?: { dropped: number } }).__limits?.dropped ?? 0) >= 1,
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(await page.locator('#link-preview').isHidden(), true, 'the dropped request showed a panel before its deadline');
    await page.waitForFunction(
      () => ((window as unknown as { __limits?: { terminations: number } }).__limits?.terminations ?? 0) >= 1,
      undefined,
      { timeout: WORKER_LIMITS.requestDeadlineMs + DEADLINE_MARGIN_MS + 15_000 },
    );
    const blocked = await probeOf(page);
    const queryIntent = blocked.intents.findLast((intent) => intent.type === 'preview' && intent.dropped === true);
    const queryTermination = blocked.terminationTimes.at(-1);
    const elapsedMs = elapsedFromIntent(queryIntent?.at, queryTermination);
    const fallback = await staticFallbackRecord(page, href, baseline);

    observations['deadlineMs'] = WORKER_LIMITS.requestDeadlineMs;
    observations['elapsedMs'] = elapsedMs;
    observations['blocked'] = {
      dropped: blocked.dropped,
      workers: blocked.workers,
      terminations: blocked.terminations,
      replies: blocked.replies.length,
      sent: blocked.sent,
      intents: blocked.intents,
      terminationTimes: blocked.terminationTimes,
    };
    observations['staticFallback'] = fallback;

    assert.ok(elapsedMs >= WORKER_LIMITS.requestDeadlineMs, `the request was terminated before its deadline: ${elapsedMs}ms`);
    assert.ok(
      elapsedMs < WORKER_LIMITS.requestDeadlineMs + DEADLINE_MARGIN_MS + 15_000,
      `the request deadline was not bounded in any useful sense: ${elapsedMs}ms`,
    );
    assert.equal(blocked.dropped, 1, 'a second preview was dispatched without an explicit intent, so something retried automatically');
    assert.equal(blocked.terminations, 1, 'the request deadline did not terminate the unresponsive Worker exactly once');
    assert.equal(blocked.replies.length, warm.replies.length, 'a reply arrived for a request the Worker never saw');

    await setDropTypes(page, null);
    await hoverLink(page, href);
    await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 20_000 });
    const retryText = (await page.locator('#link-preview').textContent()) ?? '';
    const afterRetry = await probeOf(page);
    observations['retry'] = {
      panelTextLength: retryText.length,
      lastReply: afterRetry.replies.at(-1),
      workers: afterRetry.workers,
      terminations: afterRetry.terminations,
      dropped: afterRetry.dropped,
    };
    assert.ok(retryText.length > 0, 'a later intent after the request deadline produced an empty preview');
    assert.equal(afterRetry.replies.at(-1)?.ok, true, 'the retry after a request deadline did not settle successfully');
    assert.equal(afterRetry.workers, 2, 'the retry reused the terminated Worker instead of constructing a fresh one');
    assert.equal(afterRetry.dropped, 1, 'the recovery dispatched an extra request');
    return { observations };
  } catch (error) {
    return withObservations(error, observations);
  } finally {
    await context.close();
  }
}

interface PageAnswer {
  notes: unknown[];
  nextCursor: unknown;
  transport: string;
}

/** A full page plus a continuation is the proof that membership exceeds the cap. */
export function assertSaturatedPage(
  page: { notes: readonly unknown[]; nextCursor: unknown },
  maxPageSize: number = MAX_PAGE_SIZE,
): void {
  assert.equal(page.notes.length, maxPageSize, `the page did not saturate the ${maxPageSize}-note limit`);
  assert.ok(
    typeof page.nextCursor === 'string' && page.nextCursor.length > 0,
    `the page did not saturate the ${maxPageSize}-note limit: no continuation was returned`,
  );
}

/** Read the finalized DB's exact published membership for every tag. */
export function readTagMemberCounts(snapshotFile: string): Map<string, number> {
  const db = new DatabaseSync(snapshotFile, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT t.key AS tagKey, COUNT(*) AS members
         FROM tags AS t
         JOIN node_tags AS nt ON nt.tag_id = t.id
         GROUP BY t.id, t.key
         ORDER BY t.key`,
      )
      .all() as unknown as { tagKey: string; members: number }[];
    return new Map(rows.map((row) => [row.tagKey, Number(row.members)]));
  } finally {
    db.close();
  }
}

async function tagRequest(
  harness: Harness,
  page: Page,
  tagKey: string,
  cursor: string | null,
  pageSize: number,
): Promise<PageAnswer> {
  const exportName = harness.client === null ? undefined : exportedDispatch(harness.client.source, 'byTag');
  if (harness.client !== null && exportName !== undefined) {
    const reply = await clientCall(page, harness.client.url, exportName, [tagKey, cursor, pageSize]);
    if (typeof reply['error'] === 'string') {
      throw new Error(`byTag through the built client rejected: ${reply['error']}`);
    }
    const result = reply['result'] as { page: { notes: unknown[]; nextCursor: unknown } };
    return { notes: result.page.notes, nextCursor: result.page.nextCursor, transport: 'client-export' };
  }
  const reply = await askWorker(page, harness.paths.worker, {
    id: 1,
    type: 'byTag',
    tagKey,
    cursor,
    pageSize,
  });
  assert.equal(reply['ok'], true, `byTag direct reply was not ok: ${JSON.stringify(reply)}`);
  const result = reply['result'] as { page: { notes: unknown[]; nextCursor: unknown } };
  return { notes: result.page.notes, nextCursor: result.page.nextCursor, transport: 'direct-worker' };
}

/** Control 5 — page-size clamp over a saturated tag with full continuation enumeration. */
export async function controlPageSizeClamp(harness: Harness): Promise<ControlOutcome> {
  const observations: Record<string, unknown> = {};
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    await page.goto(harness.origin + '/graph/', { waitUntil: 'load' });
    const tags = await page.$$eval(
      '[data-graph-region="site-graph"] [data-graph-tag] option',
      (options) => options.map((option) => (option as HTMLOptionElement).value).filter((value) => value !== ''),
    );
    observations['candidateTags'] = tags.length;

    const saturatedTag =
      [...tags].sort().find((tagKey) => (harness.tagMemberCounts.get(tagKey) ?? 0) > MAX_PAGE_SIZE) ?? null;

    if (saturatedTag !== null) {
      const expectedMembers = harness.tagMemberCounts.get(saturatedTag);
      assert.ok(expectedMembers !== undefined, `the finalized DB has no membership count for tag ${saturatedTag}`);
      assert.ok(
        expectedMembers > MAX_PAGE_SIZE,
        `the finalized DB says tag ${saturatedTag} has only ${expectedMembers} members`,
      );
      const first = await tagRequest(harness, page, saturatedTag, null, MAX_PAGE_SIZE);
      assertSaturatedPage(first, MAX_PAGE_SIZE);
      observations['transport'] = first.transport;
      const large = await tagRequest(harness, page, saturatedTag, null, 10_000);
      const atMax = await tagRequest(harness, page, saturatedTag, null, MAX_PAGE_SIZE);
      const overMax = await tagRequest(harness, page, saturatedTag, null, MAX_PAGE_SIZE + 1);
      const atDefault = await tagRequest(harness, page, saturatedTag, null, 0);
      const pages = [large];
      const seenCursors = new Set<string>();
      let cursor = typeof large.nextCursor === 'string' ? large.nextCursor : null;
      while (cursor !== null) {
        assert.ok(!seenCursors.has(cursor), `the saturated tag repeated cursor ${cursor}`);
        seenCursors.add(cursor);
        const next = await tagRequest(harness, page, saturatedTag, cursor, 10_000);
        pages.push(next);
        cursor = typeof next.nextCursor === 'string' ? next.nextCursor : null;
      }
      const next = pages[1];
      assert.ok(next !== undefined, 'the saturated tag returned no continuation page');

      observations['mode'] = 'tag-saturated';
      observations['saturated'] = true;
      observations['requestedPageSize'] = 10_000;
      observations['maxPageSize'] = MAX_PAGE_SIZE;
      observations['defaultPageSize'] = DEFAULT_PAGE_SIZE;
      observations['returnedNotes'] = large.notes.length;
      observations['nextCursor'] = large.nextCursor;
      observations['clampedEqualsMax'] = JSON.stringify(large) === JSON.stringify(atMax);
      observations['clampedEqualsOverMax'] = JSON.stringify(large) === JSON.stringify(overMax);
      observations['defaultReturnedNotes'] = atDefault.notes.length;
      observations['defaultApplied'] = atDefault.notes.length === DEFAULT_PAGE_SIZE;
      observations['pagesEnumerated'] = pages.reduce((total, current) => total + current.notes.length, 0);
      observations['expectedTagMembers'] = expectedMembers;

      assert.equal(large.notes.length, MAX_PAGE_SIZE, 'the saturating tag did not return a full clamped page');
      assert.ok(large.nextCursor !== null, 'the saturating tag returned no continuation');
      assert.equal(observations['clampedEqualsMax'], true, 'pageSize 10000 and MAX_PAGE_SIZE selected different pages');
      assert.equal(observations['clampedEqualsOverMax'], true, 'pageSize 10000 and MAX_PAGE_SIZE + 1 selected different pages');
      assert.equal(atDefault.notes.length, DEFAULT_PAGE_SIZE, 'pageSize 0 did not resolve to the default page size');
      assert.equal(
        observations['pagesEnumerated'],
        expectedMembers,
        'paging the clamped result did not enumerate every member of the saturated tag',
      );
      return { observations };
    }

    observations['mode'] = 'tag-not-saturated';
    observations['saturated'] = false;
    observations['maxPageSize'] = MAX_PAGE_SIZE;
    return {
      observations,
      notImplemented:
        `no deterministic metadata tag exceeded the ${MAX_PAGE_SIZE}-note page-size limit; refusing an unsaturated pagination pass`,
    };
  } catch (error) {
    return withObservations(error, observations);
  } finally {
    await context.close();
  }
}

interface GraphAnswer {
  nodes: { slug: string }[];
  omitted: number;
  transport: string;
}

async function graphRequest(
  page: Page,
  harness: Harness,
  operation: 'localGraph' | 'globalGraph',
  slug?: string,
): Promise<GraphAnswer> {
  const exportName = harness.client === null ? undefined : exportedDispatch(harness.client.source, operation);
  if (harness.client !== null && exportName !== undefined) {
    const reply = await clientCall(
      page,
      harness.client.url,
      exportName,
      operation === 'localGraph' ? [slug] : [null],
    );
    if (typeof reply['error'] === 'string') {
      throw new Error(`${operation} through the built client rejected: ${reply['error']}`);
    }
    const result = reply['result'] as { graph: { nodes?: unknown; omitted?: unknown } | null };
    const graph = result.graph;
    assert.ok(graph !== null && graph !== undefined, `${operation} returned no graph`);
    return {
      nodes: (graph.nodes ?? []) as { slug: string }[],
      omitted: Number(graph.omitted ?? 0),
      transport: 'client-export',
    };
  }
  const message: Record<string, unknown> =
    operation === 'localGraph' ? { id: 1, type: operation, slug } : { id: 1, type: operation };
  const reply = await askWorker(page, harness.paths.worker, message);
  assert.equal(reply['ok'], true, `${operation} direct reply was not ok: ${JSON.stringify(reply)}`);
  const result = reply['result'] as { graph: { nodes?: unknown; omitted?: unknown } | null };
  assert.ok(result.graph !== null && result.graph !== undefined, `${operation} returned no graph`);
  return {
    nodes: (result.graph.nodes ?? []) as { slug: string }[],
    omitted: Number(result.graph.omitted ?? 0),
    transport: 'direct-worker',
  };
}

async function armRenderInstrument(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __snapshotMeasurement: boolean }).__snapshotMeasurement = true;
    const renders: { scope: string; ms: number }[] = [];
    (window as unknown as { __graphRenders: { scope: string; ms: number }[] }).__graphRenders = renders;
    document.addEventListener('graph-render', (event) => {
      const detail = (event as CustomEvent<{ scope: string; ms: number }>).detail;
      renders.push({ scope: detail.scope, ms: detail.ms });
    });
  });
}

interface RenderObservation {
  scope: string;
  ms: number;
  drawnNodes: number;
  status: string;
}

async function measureRender(page: Page, region: string, expectedScope: string): Promise<RenderObservation> {
  const activate = page.locator(`[data-graph-region="${region}"] [data-graph-activate]`);
  assert.equal(await activate.count(), 1, `the ${region} region exposed no graph activate control`);
  await activate.click();
  await page.waitForFunction(
    () => ((window as unknown as { __graphRenders?: unknown[] }).__graphRenders?.length ?? 0) > 0,
    undefined,
    { timeout: 30_000 },
  );
  const measured = await page.evaluate((selector) => {
    const state = window as unknown as {
      __graphRenders: { scope: string; ms: number }[];
    };
    return {
      render: state.__graphRenders.at(-1)!,
      drawnNodes: document.querySelectorAll(`${selector} .graph-nodes > a`).length,
      status: document.querySelector(`${selector} [data-graph-status]`)?.textContent ?? '',
    };
  }, `[data-graph-region="${region}"]`);
  assert.equal(measured.render.scope, expectedScope, `the ${region} render event named a different scope`);
  assert.ok(
    Number.isFinite(measured.render.ms) && measured.render.ms >= 0 && measured.render.ms < 60_000,
    `the ${region} render span was not a finite bounded duration: ${measured.render.ms}`,
  );
  assert.ok(measured.drawnNodes > 0, `the ${region} live drawing contained no nodes`);
  return {
    scope: measured.render.scope,
    ms: measured.render.ms,
    drawnNodes: measured.drawnNodes,
    status: measured.status,
  };
}

/** Control 6 — rendering policy: local/global selection caps reconciled against static DOM and live SVG draws. */
export async function controlRenderingPolicy(harness: Harness): Promise<ControlOutcome> {
  const observations: Record<string, unknown> = {};
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    await page.goto(harness.origin + harness.notePath(harness.hubSlug), { waitUntil: 'load' });

    const local = await graphRequest(page, harness, 'localGraph', harness.hubSlug);
    const global = await graphRequest(page, harness, 'globalGraph');
    const publishedCount = harness.publishedSlugs.size;

    const unionSize = await page.evaluate(() => {
      const hrefs = new Set<string>();
      for (const aside of document.querySelectorAll('aside[aria-labelledby$="-title"]')) {
        const id = aside.getAttribute('aria-labelledby') ?? '';
        if (!id.startsWith('outgoing') && !id.startsWith('backlinks')) continue;
        for (const anchor of aside.querySelectorAll('a[href^="/notes/"]')) {
          hrefs.add(anchor.getAttribute('href')!);
        }
      }
      return hrefs.size;
    });

    const localTotal = local.nodes.length + local.omitted;
    const globalTotal = global.nodes.length + global.omitted;
    observations['local'] = {
      transport: local.transport,
      shown: local.nodes.length,
      omitted: local.omitted,
      total: localTotal,
      staticListUnion: unionSize,
      limit: LOCAL_NODE_LIMIT,
    };
    observations['global'] = {
      transport: global.transport,
      shown: global.nodes.length,
      omitted: global.omitted,
      total: globalTotal,
      publishedNotes: publishedCount,
      limit: GLOBAL_NODE_LIMIT,
    };

    assert.ok(localTotal > LOCAL_NODE_LIMIT, 'the deterministic limits corpus did not exceed the local graph limit');
    assert.equal(
      local.nodes.length,
      LOCAL_NODE_LIMIT,
      `a saturated local graph drew ${local.nodes.length} neighbours instead of ${LOCAL_NODE_LIMIT}`,
    );
    assert.equal(
      local.omitted,
      localTotal - LOCAL_NODE_LIMIT,
      `the local graph omitted ${local.omitted} of ${localTotal - LOCAL_NODE_LIMIT} neighbours`,
    );
    assert.equal(localTotal, unionSize, 'the local graph total did not match the published outgoing/backlink union');
    assert.equal(
      global.nodes.length,
      Math.min(GLOBAL_NODE_LIMIT, publishedCount),
      'the global graph drew the wrong number of nodes',
    );
    assert.equal(global.omitted, globalTotal - global.nodes.length, 'the global graph omitted count did not reconcile');
    assert.equal(globalTotal, publishedCount, 'the global graph total did not match the published note count');

    const globalPage = await harness.newPage(context);
    await armRenderInstrument(globalPage);
    await globalPage.goto(harness.origin + '/graph/', { waitUntil: 'load' });
    const globalRender = await measureRender(globalPage, 'site-graph', 'global');
    assert.equal(
      globalRender.drawnNodes,
      global.nodes.length,
      `the live global drawing contained ${globalRender.drawnNodes} nodes instead of ${global.nodes.length}`,
    );
    const globalStatus = /(\d+) of (\d+) published notes drawn/.exec(globalRender.status);
    assert.ok(globalStatus !== null, `the global status did not state its counts: ${JSON.stringify(globalRender.status)}`);
    assert.equal(Number(globalStatus[2]), publishedCount, 'the live global status stated a different total');
    assert.equal(Number(globalStatus[1]), global.nodes.length, 'the live global status disagreed with the query reply');

    const localPage = await harness.newPage(context);
    await armRenderInstrument(localPage);
    await localPage.goto(harness.origin + harness.notePath(harness.hubSlug), { waitUntil: 'load' });
    const localRender = await measureRender(localPage, 'note-graph', 'local');
    assert.equal(
      localRender.drawnNodes,
      local.nodes.length + 1,
      `the live local drawing contained ${localRender.drawnNodes} nodes including its center instead of ${local.nodes.length + 1}`,
    );
    const localStatus = /(\d+) of (\d+) neighbouring notes drawn/.exec(localRender.status);
    assert.ok(localStatus !== null, `the local status did not state its counts: ${JSON.stringify(localRender.status)}`);
    assert.equal(Number(localStatus[1]), local.nodes.length, 'the live local status disagreed with the query reply');
    assert.equal(Number(localStatus[2]), localTotal, 'the live local status stated a different total');
    assert.equal(Number(localStatus[1]), LOCAL_NODE_LIMIT, 'the local status did not show the saturated limit');

    observations['globalRender'] = globalRender;
    observations['localRender'] = localRender;
    observations['reconciliation'] = {
      localTotalEqualsStaticUnion: localTotal === unionSize,
      globalTotalEqualsPublishedRoutes: globalTotal === publishedCount,
    };
    return { observations };
  } catch (error) {
    return withObservations(error, observations);
  } finally {
    await context.close();
  }
}

/** Control 7 — pending request bound: saturate shared client queue, verify UI cross-check, release, retry. */
export async function controlPendingBound(harness: Harness): Promise<ControlOutcome> {
  const observations: Record<string, unknown> = {};
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    const currentPath = harness.notePath(harness.hubSlug);
    await page.goto(harness.origin + currentPath, { waitUntil: 'load' });
    const href = await harness.pickLink(page, currentPath);

    if (harness.client === null) {
      observations['reason'] = 'no unique built client chunk carried both `busy` and `maxPendingRequests`';
      return { observations, notImplemented: observations['reason'] as string };
    }
    const exportName = exportedDispatch(harness.client.source, 'globalGraph');
    if (exportName === undefined) {
      observations['reason'] = 'the built client chunk exposed no globalGraph dispatch export';
      return { observations, notImplemented: observations['reason'] as string };
    }

    await setHold(page, true);
    const heldSettlement = page.evaluate(
      async ({ url, name, bound }) => {
        const module = (await import(url)) as Record<string, unknown>;
        const fn = module[name] as (...inner: unknown[]) => Promise<unknown>;
        const promises: Promise<unknown>[] = [];
        for (let index = 0; index < bound; index += 1) promises.push(fn.call(module, null));
        const results = await Promise.allSettled(promises);
        return results.map((result) =>
          result.status === 'fulfilled'
            ? { status: result.status }
            : { status: result.status, reason: String(result.reason) },
        );
      },
      { url: harness.client.url, name: exportName, bound: WORKER_LIMITS.maxPendingRequests },
    );
    await page.waitForFunction(
      (bound) => ((window as unknown as { __limits: { admitted: number } }).__limits.admitted ?? 0) >= bound,
      WORKER_LIMITS.maxPendingRequests,
      { timeout: 30_000 },
    );
    const rejected = await page.evaluate(
      async ({ url, name }) => {
        const module = (await import(url)) as Record<string, unknown>;
        const fn = module[name] as (...inner: unknown[]) => Promise<unknown>;
        let code: string | null = null;
        try {
          await fn.call(module, null);
        } catch (error) {
          code = (error as { code?: string }).code ?? 'unknown';
        }
        return code;
      },
      { url: harness.client.url, name: exportName },
    );

    const atBound = await probeOf(page);
    observations['maxPendingRequests'] = WORKER_LIMITS.maxPendingRequests;
    observations['clientExport'] = exportName;
    observations['rejectedCode'] = rejected;
    observations['atBound'] = {
      admitted: atBound.admitted,
      sent: atBound.sent,
      workers: atBound.workers,
      held: atBound.held,
    };

    assert.equal(rejected, 'busy', `the request past the pending bound rejected with ${JSON.stringify(rejected)}`);
    assert.equal(atBound.workers, 1, 'the bounded requests did not share one Worker');
    assert.equal(
      atBound.admitted,
      WORKER_LIMITS.maxPendingRequests,
      `the bound admitted ${atBound.admitted} requests, not ${WORKER_LIMITS.maxPendingRequests}`,
    );
    assert.equal(atBound.sent, 0, 'a held request reached the Worker, so the hold instrument was not in effect');

    await hoverLink(page, href);
    await page.waitForTimeout(600);
    const afterHover = await probeOf(page);
    const panelHidden = await page.locator('#link-preview').isHidden();
    observations['uiCrossCheck'] = {
      panelHidden,
      admitted: afterHover.admitted,
      sent: afterHover.sent,
      workers: afterHover.workers,
    };
    assert.equal(panelHidden, true, 'a preview succeeded while the pending bound was full');
    assert.equal(afterHover.admitted, WORKER_LIMITS.maxPendingRequests, 'the UI request dispatched past the full pending bound');
    assert.equal(afterHover.workers, 1, 'the UI request constructed a second Worker instead of sharing the client module');

    await releaseHeld(page);
    const settled = await heldSettlement;
    const released = await probeOf(page);
    const settledFulfilled = settled.filter((result) => result.status === 'fulfilled').length;
    observations['released'] = {
      sent: released.sent,
      held: released.held,
      settled: settled.length,
      fulfilled: settledFulfilled,
      rejected: settled.length - settledFulfilled,
    };
    assert.equal(released.sent, WORKER_LIMITS.maxPendingRequests, 'the held requests were not released to the Worker');
    assert.equal(released.held, 0, 'released requests remained in the page hold queue');
    assert.equal(settled.length, WORKER_LIMITS.maxPendingRequests, 'not every held promise settled');
    assert.equal(
      settledFulfilled,
      WORKER_LIMITS.maxPendingRequests,
      'a released pending request did not settle successfully',
    );
    const retried = await page.evaluate(
      async ({ url, name }) => {
        const module = (await import(url)) as Record<string, unknown>;
        const fn = module[name] as (...inner: unknown[]) => Promise<unknown>;
        try {
          return { ok: true, result: await fn.call(module, null) };
        } catch (error) {
          const failure = error as { code?: string; message?: string };
          return { ok: false, error: failure.code ?? failure.message ?? 'unknown' };
        }
      },
      { url: harness.client.url, name: exportName },
    );
    const afterRetry = await probeOf(page);
    observations['retry'] = {
      ok: retried.ok,
      sent: afterRetry.sent,
      workers: afterRetry.workers,
      reply: afterRetry.replies.at(-1),
    };
    assert.equal(retried.ok, true, `the fresh operation after release failed: ${JSON.stringify(retried)}`);
    assert.equal(afterRetry.sent, WORKER_LIMITS.maxPendingRequests + 1, 'the fresh operation was not dispatched');
    assert.equal(afterRetry.workers, 1, 'the fresh operation constructed a second Worker');
    assert.equal(afterRetry.replies.at(-1)?.ok, true, 'the fresh operation did not settle successfully');
    return { observations };
  } catch (error) {
    return withObservations(error, observations);
  } finally {
    await context.close();
  }
}

/** Discover the workload's busiest node (first entry of unfiltered `globalGraph`). */
export async function discoverReadiness(
  harness: Harness,
): Promise<{ hubSlug: string; publishedNotes: number; globalShown: number; globalOmitted: number }> {
  const context = await harness.newContext();
  try {
    const page = await harness.newPage(context);
    const firstSlug = [...harness.publishedSlugs][0]!;
    await page.goto(harness.origin + harness.notePath(firstSlug), { waitUntil: 'load' });
    const reply = await askWorker(page, harness.paths.worker, { id: 1, type: 'globalGraph' });
    assert.equal(reply['ok'], true, 'the built Worker did not answer an unfiltered globalGraph');
    const result = reply['result'] as { graph: { nodes: { slug: string }[]; omitted: number } };
    assert.ok(result.graph.nodes.length > 0, 'the built snapshot answered globalGraph with no nodes');
    return {
      hubSlug: result.graph.nodes[0]!.slug,
      publishedNotes: harness.publishedSlugs.size,
      globalShown: result.graph.nodes.length,
      globalOmitted: result.graph.omitted,
    };
  } finally {
    await context.close();
  }
}
