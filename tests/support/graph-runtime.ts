/**
 * Shared Playwright harness, DOM inspectors, and Worker interceptors for
 * interactive graph runtime tests over the 65-note oracle corpus.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll } from 'vitest';
import type { Browser, Page } from 'playwright';

import type { LoadPhases } from '../../src/lib/worker-protocol.ts';
import { CORPUS_SIZE, graphCorpus, type AnchorLanguage } from '../fixtures/graph-runtime-corpus.ts';
import {
  buildAndServe,
  removeWorkspace,
  WORKER_CHUNK_PATTERN,
  type RunningSite,
} from './browser-site.ts';

export const GARDEN_LABEL = 'Garden';

export interface GraphReply {
  id: number;
  ok: boolean;
  code?: string;
  operationMs?: number;
  sqlMs?: number;
  phases?: LoadPhases;
  result?: {
    type: string;
    graph?: {
      center?: { slug: string };
      nodes?: { slug: string }[];
    } | null;
  };
}

export interface ParsedEdge {
  from: string;
  to: string;
  mutual: boolean;
  incoming: boolean;
  markerStart: boolean;
  markerEnd: boolean;
}

export interface LiveTableRow {
  note: string | null;
  relation: string;
  degree: string;
  joined: string[];
}

export interface FigureFrame {
  viewBox: string;
  minX: number;
  minY: number;
  boxWidth: number;
  boxHeight: number;
  widthAttribute: number;
  heightAttribute: number;
  label: string;
  circles: { cx: number; cy: number }[];
}

export interface GraphSiteHarness {
  readonly site: RunningSite;
  readonly browser: Browser;
  withPage<T>(body: (page: Page) => Promise<T>): Promise<T>;
}

/**
 * Build and serve the 65-note graph corpus once per test file and manage Chromium.
 *
 * Kept per-file rather than shared across workers: Vitest runs each test file
 * in an isolated worker (`isolate: true` in `vitest.config.ts`) and schedules
 * `graph-runtime.test.ts` and `graph-runtime-resilience.test.ts` concurrently,
 * so each worker owns and cleans up its own temp workspace without cross-worker
 * build locks or teardown races.
 */
export function useGraphSite(): GraphSiteHarness {
  let site!: RunningSite;
  let browser!: Browser;

  beforeAll(async () => {
    const corpus = Object.fromEntries(
      Object.entries(graphCorpus()).map(([name, text]) => [
        name,
        text.replace('tags: [garden]', `tags: [${GARDEN_LABEL}]`),
      ]),
    );
    assert.equal(Object.values(corpus).filter((t) => t.includes(`tags: [${GARDEN_LABEL}]`)).length, 3);
    assert.equal(Object.keys(corpus).length, CORPUS_SIZE);
    site = await buildAndServe(corpus);
    // Dynamic import keeps non-browser environments from loading Playwright unless invoked.
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
  }, 180_000);

  afterAll(async () => {
    await browser?.close();
    await site?.close();
    if (site !== undefined) removeWorkspace(site.workspace);
  });

  const withPage = async <T>(body: (page: Page) => Promise<T>): Promise<T> => {
    const page = await browser.newPage();
    try {
      return await body(page);
    } finally {
      await page.close();
    }
  };

  return {
    get site() {
      return site;
    },
    get browser() {
      return browser;
    },
    withPage,
  };
}

export function filled(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));
}

export function assetCounts(urls: readonly string[]): { db: number; wasm: number; glue: number; worker: number } {
  return {
    db: urls.filter((url) => url.includes('/data/site.')).length,
    wasm: urls.filter((url) => url.endsWith('.wasm')).length,
    glue: urls.filter((url) => url.includes('/wasm/') && url.endsWith('.js')).length,
    worker: urls.filter((url) => WORKER_CHUNK_PATTERN.test(url)).length,
  };
}

export async function drawnSlugs(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<Element>('.graph-nodes a.graph-node')].map((anchor) =>
      anchor.getAttribute('href')!.replace(/^\/notes\/|\/$/g, ''),
    ),
  );
}

export async function recordWorkerActivity(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = window as unknown as { __graphReplies: unknown[]; __graphWorkerCreations: number };
    state.__graphReplies = [];
    state.__graphWorkerCreations = 0;
    const Original = window.Worker;
    const Counting = function (this: unknown, scriptURL: string | URL, options?: WorkerOptions): Worker {
      state.__graphWorkerCreations += 1;
      const worker = new Original(scriptURL, options);
      worker.addEventListener('message', (event: MessageEvent) => state.__graphReplies.push(event.data));
      return worker;
    };
    (Counting as unknown as { prototype: object }).prototype = Original.prototype;
    window.Worker = Counting as unknown as typeof Worker;
  });
}

export async function graphReplies(page: Page): Promise<GraphReply[]> {
  return page.evaluate(() => (window as unknown as { __graphReplies: unknown[] }).__graphReplies) as Promise<
    GraphReply[]
  >;
}

export async function workerCreations(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __graphWorkerCreations: number }).__graphWorkerCreations);
}

export async function waitForStatus(page: Page, expected: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    (text: string) => document.querySelector('[data-graph-status]')?.textContent === text,
    expected,
    { timeout },
  );
}

export async function waitForAnswer(page: Page, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    () => {
      const status = document.querySelector('[data-graph-status]')?.textContent ?? '';
      const controls = document.querySelector<HTMLElement>('[data-graph-controls]');
      return status !== '' && status !== controls?.dataset['graphLoading'] && !controls?.hasAttribute('aria-busy');
    },
    undefined,
    { timeout },
  );
}

export async function waitForCenter(page: Page, slug: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    (center: string) =>
      document.querySelector('.graph-nodes a.graph-node')?.getAttribute('href') === `/notes/${center}/`,
    slug,
    { timeout },
  );
}

export async function waitForReplyCount(page: Page, type: 'localGraph' | 'globalGraph', count: number): Promise<void> {
  await page.waitForFunction(
    ({ kind, expected }) => {
      const replies = (window as unknown as { __graphReplies: { result?: { type?: string } }[] }).__graphReplies;
      return replies.filter((reply) => reply.result?.type === kind).length === expected;
    },
    { kind: type, expected: count },
    { timeout: 20_000 },
  );
}

/** Arm a one-shot interceptor on `Worker.prototype.postMessage` that holds the next message of `type`. */
export async function holdNextWorkerRequest(page: Page, type: 'localGraph' | 'globalGraph'): Promise<void> {
  await page.evaluate((kind: string) => {
    const state = window as unknown as {
      __heldRequest: { armed: boolean; message: Record<string, unknown> | null; worker: Worker | null; released: boolean };
      __releaseHeldRequest: () => void;
    };
    const original = Worker.prototype.postMessage;
    state.__heldRequest = { armed: true, message: null, worker: null, released: false };
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      const hold = state.__heldRequest;
      if (hold.armed && (message as { type?: string }).type === kind) {
        hold.armed = false;
        hold.message = message as Record<string, unknown>;
        hold.worker = this;
        return;
      }
      (original as (this: Worker, ...args: unknown[]) => void).call(this, message, ...rest);
    };
    state.__releaseHeldRequest = () => {
      const hold = state.__heldRequest;
      hold.released = true;
      (original as (this: Worker, ...args: unknown[]) => void).call(hold.worker!, hold.message!);
    };
  }, type);
}

export async function readHeldRequest(page: Page): Promise<{ armed: boolean; message: Record<string, unknown> | null; released: boolean }> {
  return page.evaluate(() => {
    const h = (window as unknown as {
      __heldRequest: { armed: boolean; message: Record<string, unknown> | null; released: boolean };
    }).__heldRequest;
    return { armed: h.armed, message: h.message, released: h.released };
  });
}

export async function releaseHeldRequest(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __releaseHeldRequest: () => void }).__releaseHeldRequest());
}

export async function parsedEdges(page: Page): Promise<ParsedEdge[]> {
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll<Element>('.graph-nodes a.graph-node')].map((anchor) => {
      const circle = anchor.querySelector<Element>('circle.graph-dot')!;
      return {
        slug: anchor.getAttribute('href')!.replace(/^\/notes\/|\/$/g, ''),
        x: Number(circle.getAttribute('cx')),
        y: Number(circle.getAttribute('cy')),
      };
    });
    const nearest = (x: number, y: number): string => {
      let best = nodes[0]!;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const node of nodes) {
        const dist = (node.x - x) ** 2 + (node.y - y) ** 2;
        if (dist < bestDist) {
          bestDist = dist;
          best = node;
        }
      }
      return best.slug;
    };
    return [...document.querySelectorAll<SVGLineElement>('.graph-edges line')].map((line) => {
      const classes = (line.getAttribute('class') ?? '').split(/\s+/);
      return {
        from: nearest(Number(line.getAttribute('x1')), Number(line.getAttribute('y1'))),
        to: nearest(Number(line.getAttribute('x2')), Number(line.getAttribute('y2'))),
        mutual: classes.includes('graph-edge-mutual'),
        incoming: classes.includes('graph-edge-incoming'),
        markerStart: line.getAttribute('marker-start') !== null,
        markerEnd: line.getAttribute('marker-end') !== null,
      };
    });
  });
}

export async function anchorLanguages(page: Page, scope: string): Promise<AnchorLanguage[]> {
  return page.evaluate(
    (selector: string) =>
      [...document.querySelectorAll<Element>(`${selector} a[href^="/notes/"]`)].map((anchor) => ({
        slug: anchor.getAttribute('href')!.replace(/^\/notes\/|\/$/g, ''),
        lang: anchor.getAttribute('lang'),
      })),
    scope,
  );
}

export async function liveTableRows(page: Page): Promise<LiveTableRow[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLTableRowElement>('[data-graph-region] .graph-table tbody tr')].map((row) => {
      const cells = [...row.querySelectorAll<HTMLTableCellElement>('td')];
      return {
        note: row.querySelector('th a')?.getAttribute('href') ?? null,
        relation: cells[0]?.textContent ?? '',
        degree: cells[1]?.textContent ?? '',
        joined: [...(cells[2]?.querySelectorAll('a') ?? [])].map((anchor) => anchor.getAttribute('href')!),
      };
    }),
  );
}

export async function figureFrame(page: Page): Promise<FigureFrame> {
  return page.locator('svg.graph-svg').evaluate((svg: SVGSVGElement) => {
    const viewBox = svg.getAttribute('viewBox') ?? '';
    const [minX, minY, boxWidth, boxHeight] = viewBox.split(' ').map(Number);
    return {
      viewBox,
      minX: minX!,
      minY: minY!,
      boxWidth: boxWidth!,
      boxHeight: boxHeight!,
      widthAttribute: Number(svg.getAttribute('width')),
      heightAttribute: Number(svg.getAttribute('height')),
      label: svg.getAttribute('aria-label') ?? '',
      circles: [...svg.querySelectorAll('circle.graph-dot')].map((circle) => ({
        cx: Number(circle.getAttribute('cx')),
        cy: Number(circle.getAttribute('cy')),
      })),
    };
  });
}

export function assertFrameCovers(frame: FigureFrame): void {
  assert.ok(frame.boxWidth > 0 && frame.boxHeight > 0, `empty redrawn frame: ${frame.viewBox}`);
  assert.equal(frame.widthAttribute, frame.boxWidth);
  assert.equal(frame.heightAttribute, frame.boxHeight);
  for (const { cx, cy } of frame.circles) {
    assert.ok(
      cx >= frame.minX && cx <= frame.minX + frame.boxWidth && cy >= frame.minY && cy <= frame.minY + frame.boxHeight,
      `drawn node at (${cx}, ${cy}) outside ${frame.viewBox}`,
    );
  }
}

/** Verify a live redraw shrank the SVG frame, cleared static count labels, and adopted the count-free aria-label. */
export async function assertLiveFrameTransition(page: Page, staticFrame: FigureFrame): Promise<void> {
  const redrawn = await figureFrame(page);
  assert.ok(redrawn.boxWidth < staticFrame.boxWidth, `redrawn selection kept static frame: ${redrawn.viewBox}`);
  assertFrameCovers(redrawn);
  assert.notEqual(redrawn.label, staticFrame.label);
  assert.ok(!/\d/.test(redrawn.label), `live figure name carries counts: ${redrawn.label}`);
  assert.equal(redrawn.label, await page.locator('[data-graph-controls]').getAttribute('data-graph-figure-name'));
  assert.equal(await page.locator('[data-graph-figure-label]').isVisible(), false);
}
