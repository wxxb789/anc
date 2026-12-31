/**
 * One harness for the link-preview browser gates: a cached build of a shared
 * corpus, one Chromium per file, and per test a private server, context, page,
 * and Worker instrument, so tests can run concurrently.
 */

import assert from 'node:assert/strict';
import { beforeAll } from 'vitest';
import type { Locator, Page } from 'playwright';

import { serveDist, type ServedSite } from './browser-site.ts';
import { useBrowser } from './browser.ts';
import { buildCached } from './build-cache.ts';

export const PANEL = '#link-preview';

/**
 * alpha links beta, gamma, and delta (a heading only: an empty excerpt); gamma
 * links alpha and beta, so a page that is neither can preview both. beta's
 * aliases are deliberately not alphabetical.
 */
export function runtimeCorpus(alphaTitle = 'Alpha One'): Record<string, string> {
  return {
    'alpha.md': `---\ntitle: "${alphaTitle}"\n---\n\n# ${alphaTitle}\n\nAlpha body links to [[beta]], [[gamma]], and [[delta]].\n`,
    'beta.md':
      '---\ntitle: Beta Note\naliases: ["Zulu Beta", "Alpha Beta"]\n---\n# Beta Heading\n\nBeta excerpt paragraph for the preview.\n',
    'gamma.md': '---\ntitle: Gamma\n---\n\n# Gamma\n\nGamma links to [[alpha]] and [[beta]].\n',
    'delta.md': '# Delta\n',
  };
}

/** Bytes served in place of the built file for every path matching `pattern`. */
export interface Override {
  pattern: RegExp;
  body: Uint8Array;
  /** Chunked and never ended: only a reader that stops at its own cap ever answers. */
  unending?: boolean;
}

export const SNAPSHOT_ROUTE = /^\/data\/site\./;
export const WASM_ROUTE = /^\/wasm\/sqlite3\..*\.wasm$/;

export interface PreviewServer extends ServedSite {
  override(next: Override | undefined): void;
}

async function servePreview(dist: string): Promise<PreviewServer> {
  let override: Override | undefined;
  const served = await serveDist(dist, {
    onRequest: (pathname, _request, response, headers) => {
      if (override === undefined || !override.pattern.test(pathname)) return false;
      // `no-store`: a poisoned answer must not satisfy the retry from cache.
      response.writeHead(200, {
        ...headers,
        'Cache-Control': 'no-store',
        'Content-Type': pathname.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
        ...(override.unending === true ? {} : { 'Content-Length': String(override.body.byteLength) }),
      });
      if (override.unending === true) response.write(override.body);
      else response.end(override.body);
      return true;
    },
  });
  return Object.assign(served, {
    override(next: Override | undefined) {
      override = next;
    },
  });
}

/** What the in-page instrument records, as `window.__preview`. */
export interface PreviewLog {
  /** `preview` slugs posted to a Worker, held ones included. */
  posted: string[];
  replies: { id: number; ok: boolean; code?: string }[];
  terminations: number;
  /** Every time the panel became visible, so a flicker cannot go unseen. */
  shown: { text: string; at: number }[];
  /** A `preview` for this slug is kept back until `release()`. */
  holdSlug?: string;
  held: number;
  releasedAt: number;
  release(): void;
}

type PreviewWindow = Window & { __preview: PreviewLog };

function instrument(): void {
  const held: (() => void)[] = [];
  const log: PreviewLog = {
    posted: [],
    replies: [],
    terminations: 0,
    shown: [],
    held: 0,
    releasedAt: -1,
    release() {
      log.releasedAt = performance.now();
      for (const post of held.splice(0)) post();
    },
  };
  (window as unknown as PreviewWindow).__preview = log;

  window.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener('message', (event: MessageEvent) => {
        const reply = event.data as PreviewLog['replies'][number] | null;
        if (typeof reply?.ok === 'boolean') log.replies.push({ id: reply.id, ok: reply.ok, code: reply.code });
      });
    }
    override postMessage(message: unknown, transfer?: unknown): void {
      const { type, slug } = message as { type?: string; slug?: string };
      if (type === 'preview') {
        log.posted.push(slug!);
        if (log.holdSlug !== undefined && slug === log.holdSlug) {
          log.held += 1;
          held.push(() => super.postMessage(message, transfer as Transferable[]));
          return;
        }
      }
      super.postMessage(message, transfer as Transferable[]);
    }
    override terminate(): void {
      log.terminations += 1;
      super.terminate();
    }
  };

  new MutationObserver(() => {
    const panel = document.querySelector<HTMLElement>('#link-preview');
    if (panel !== null && !panel.hidden) log.shown.push({ text: panel.textContent ?? '', at: performance.now() });
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
}

export function previewLog(page: Page): Promise<Omit<PreviewLog, 'release'>> {
  return page.evaluate(() => {
    const { release: _release, ...log } = (window as unknown as PreviewWindow).__preview;
    return log;
  });
}

export async function holdPreview(page: Page, slug: string | undefined): Promise<void> {
  await page.evaluate((held) => {
    (window as unknown as PreviewWindow).__preview.holdSlug = held;
  }, slug);
}

export async function releaseHeld(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as PreviewWindow).__preview.release());
}

/** Wait until the instrument's `key` holds at least `count` items. */
export async function waitForLog(
  page: Page,
  key: 'posted' | 'replies' | 'terminations' | 'held',
  count: number,
): Promise<void> {
  await page.waitForFunction(
    ([name, wanted]) => {
      const value = (window as unknown as PreviewWindow).__preview[name];
      return (typeof value === 'number' ? value : value.length) >= wanted;
    },
    [key, count] as const,
    { timeout: 30_000 },
  );
}

export function noteLink(page: Page, slug: string): Locator {
  return page.locator(`article a[href="/notes/${slug}/"]`).first();
}

export async function panelShown(page: Page, shown = true): Promise<void> {
  await page.locator(PANEL).waitFor({ state: shown ? 'visible' : 'hidden', timeout: 30_000 });
}

/** Hover the note link and return the visible panel's text. */
export async function hoverPreview(page: Page, slug: string): Promise<string> {
  await noteLink(page, slug).hover();
  await panelShown(page);
  return (await page.locator(PANEL).textContent()) ?? '';
}

/** Move the pointer off every link and wait out the close delay. */
export async function dismiss(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await panelShown(page, false);
}

/**
 * What a failed preview owes the reader: no panel (nor a description pointing at
 * one), a working anchor, and the article.
 */
export async function assertStaticFallback(page: Page, slug: string, phase: string): Promise<void> {
  const link = noteLink(page, slug);
  assert.equal(await page.locator(PANEL).isHidden(), true, `${phase}: a failed preview showed the panel`);
  assert.equal(await link.getAttribute('aria-describedby'), null, `${phase}: a hidden panel described the link`);
  assert.equal(await link.getAttribute('href'), `/notes/${slug}/`, `${phase}: the anchor lost its static href`);
  assert.match((await page.locator('article').textContent()) ?? '', /links to/, `${phase}: the article text was lost`);
}

export interface PreviewContext {
  page: Page;
  server: PreviewServer;
  /** Navigate to a note page on this test's server. */
  open(slug: string): Promise<void>;
}

export interface PreviewSite {
  /** The cached, read-only build. */
  readonly dist: string;
  /** Run `body` on an instrumented page with its own server; any uncaught page error fails it. */
  withPage<T>(body: (context: PreviewContext) => Promise<T>): Promise<T>;
}

export function usePreviewSite(corpus: Record<string, string> = runtimeCorpus()): PreviewSite {
  const browser = useBrowser();
  let dist = '';
  beforeAll(async () => {
    dist = await buildCached({ files: corpus });
  }, 600_000);

  return {
    get dist() {
      return dist;
    },
    async withPage(body) {
      const server = await servePreview(dist);
      try {
        return await browser.withPage(async (page) => {
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          await page.addInitScript(instrument);
          const result = await body({
            page,
            server,
            open: async (slug) => {
              await page.goto(`${server.origin}/notes/${slug}/`, { waitUntil: 'load' });
            },
          });
          assert.deepEqual(errors, [], 'the page raised uncaught errors');
          return result;
        });
      } finally {
        await server.close();
      }
    },
  };
}
