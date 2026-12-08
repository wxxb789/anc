/**
 * Opt-in `--browser` Chromium verification leg for `scripts/check-deployed-site.ts`.
 *
 * Drives a live origin read-only (enforcing GET-only via context-level route
 * interception) and verifies root title, Worker/WASM/SQLite hover preview,
 * paginated tag browsing across sliding windows, console cleanliness, and
 * request health. Playwright is loaded dynamically so the default GET-only pass
 * works without devDependencies installed.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Browser, BrowserContext, Page, Request, Response } from 'playwright';
import {
  DeployedCheckError,
  findNoteRoutes,
  findSnapshotUrl,
  findTitle,
  findWasmUrl,
  findWorkerChunk,
  normalizeTitleWhitespace,
  previewTitleBase,
} from './deployed-site-inspect.ts';

/** One browser session's shared inputs and reporting callbacks. */
export interface BrowserLeg {
  origin: string;
  timeoutMs: number;
  /** The served `/` HTML: its note links are the preview targets. */
  rootHtml: string;
  /** Tag routes the served tag index listed, in the order it listed them. */
  tagRoutes: readonly string[];
  /**
   * The HTTP pass validated the tag index's supported *empty* state: the index
   * is a healthy 200 whose page says there are no tags.
   */
  tagEmpty: boolean;
  record: (name: string, ok: boolean, detail: string) => void;
  info: (name: string, detail: string) => void;
}

/** What the browser observed over the session, for the assertions that read it. */
interface BrowserLog {
  consoleErrors: string[];
  pageErrors: string[];
  failed: string[];
  /** Non-GET requests the interception refused, one entry per attempt. */
  nonGet: string[];
  /** Requests this leg refused, so `requestfailed` does not double-report them. */
  refused: WeakSet<Request>;
  responses: number;
  worker: number;
  snapshot: number;
  wasm: number;
}

/** Observation of one tag route, before and after every continuation. */
interface TagRouteMeasurement {
  route: string;
  label: string;
  regionStatus: string;
  state: string;
  staticHrefs: string[];
  rows: string[];
  observed: string[];
  loaded: number;
  moreClicks: number;
  firstRowsMs: number;
}

/** The one Playwright binding this leg uses (loaded dynamically at runtime). */
interface PlaywrightDriver {
  chromium: { launch: () => Promise<Browser> };
}

const TAG_CONTINUATION_CAP = 200;
const TAG_STATIC_PAGE_CAP = 1000;

/** First line of an error: Playwright's messages carry the cause there. */
function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0];
}

/** Playwright's installed version, or `unknown` when its manifest cannot be read. */
function playwrightVersion(): string {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(createRequire(import.meta.url).resolve('playwright/package.json'), 'utf8'),
    );
    if (typeof manifest === 'object' && manifest !== null && 'version' in manifest && typeof manifest.version === 'string') {
      return manifest.version;
    }
  } catch {
    // Informational only; never fails an assertion.
  }
  return 'unknown';
}

/** Attach every session listener before the first navigation. */
function watchBrowser(page: Page): BrowserLog {
  const log: BrowserLog = {
    consoleErrors: [],
    pageErrors: [],
    failed: [],
    nonGet: [],
    refused: new WeakSet(),
    responses: 0,
    worker: 0,
    snapshot: 0,
    wasm: 0,
  };
  page.on('console', (entry) => {
    if (entry.type() === 'error') log.consoleErrors.push(entry.text());
  });
  page.on('pageerror', (error) => log.pageErrors.push(reason(error)));
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (findWorkerChunk(path) !== undefined) log.worker += 1;
    else if (findSnapshotUrl(path) !== undefined) log.snapshot += 1;
    else if (findWasmUrl(path) !== undefined) log.wasm += 1;
  });
  page.on('requestfailed', (request) => {
    if (log.refused.has(request)) return;
    log.failed.push(`${request.method()} ${request.url()} — ${request.failure()?.errorText ?? 'unknown'}`);
  });
  page.on('response', (response) => {
    log.responses += 1;
    if (response.status() >= 400) log.failed.push(`${response.status()} ${response.url()}`);
  });
  return log;
}

/** Refuse every non-GET request in this context (including dedicated Worker fetches). */
async function interceptNonGet(context: BrowserContext, log: BrowserLog): Promise<void> {
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      await route.continue();
      return;
    }
    log.nonGet.push(`${request.method()} ${request.url()}`);
    log.refused.add(request);
    await route.abort('blockedbyclient');
  });
}

async function panelState(page: Page): Promise<string> {
  const panel = page.locator('#link-preview');
  if ((await panel.count()) === 0) return 'absent';
  return (await panel.isVisible()) ? 'visible' : 'hidden';
}

async function tagRegion(page: Page): Promise<{ label: string; status: string; state: string }> {
  return page.evaluate(() => {
    const region = document.querySelector('#tag-browser');
    return {
      label: document.querySelector('#tag-browser-current')?.textContent ?? '',
      status: document.querySelector('#tag-browser-status')?.textContent ?? '',
      state: region === null ? 'absent' : region.checkVisibility() ? 'visible' : 'hidden',
    };
  });
}

async function loadedPosition(page: Page): Promise<number> {
  return page.evaluate(() => {
    let position = 0;
    for (const row of document.querySelectorAll('#tag-browser-results li[aria-posinset]')) {
      position = Math.max(position, Number(row.getAttribute('aria-posinset')) || 0);
    }
    return position;
  });
}

async function tagState(page: Page): Promise<string> {
  const region = await tagRegion(page);
  const rows = await page.locator('#tag-browser-results a[href^="/notes/"]').count();
  const loaded = await loadedPosition(page);
  return `region=${region.state} browser-rows=${rows} loaded=${loaded} status=${JSON.stringify(region.status)}`;
}

async function noteHrefs(page: Page, region: string): Promise<string[]> {
  const hrefs = await page.locator(`${region} a[href^="/notes/"]`).evaluateAll((links) =>
    links.map((link) => link.getAttribute('href') ?? ''),
  );
  return [...new Set(hrefs.filter((href) => href.startsWith('/notes/')))];
}

function sample(values: readonly string[], limit = 3): string {
  return values.length === 0 ? '' : ` first=${JSON.stringify(values.slice(0, limit))}`;
}

function navigationStatus(response: Response | null): string {
  return response === null ? 'no response' : String(response.status());
}

/**
 * Open one tag route, crawl its complete static membership, start the enhanced
 * browser list, and follow every continuation while validating each rendered
 * window against the static list.
 */
async function measureTagRoute(page: Page, leg: BrowserLeg, route: string): Promise<TagRouteMeasurement> {
  const load = async (path: string): Promise<void> => {
    const response = await page.goto(`${leg.origin}${path}`, { waitUntil: 'load', timeout: leg.timeoutMs });
    const status = navigationStatus(response);
    if (status !== '200') throw new DeployedCheckError(`the route answered ${status}`);
  };
  await load(route);

  const staticHrefs: string[] = [];
  const visited = new Set<string>([route]);
  let continued = false;
  for (;;) {
    staticHrefs.push(...(await noteHrefs(page, '#tag-static-list')));
    const next = await page.evaluate(
      () => document.querySelector<HTMLAnchorElement>('a.pager-next')?.getAttribute('href') ?? null,
    );
    if (next === null) break;
    if (!next.startsWith('/')) {
      throw new DeployedCheckError(`a static tag continuation is not a site path: ${JSON.stringify(next)}`);
    }
    if (visited.has(next)) {
      throw new DeployedCheckError(`the static tag route links ${next} more than once`);
    }
    if (visited.size >= TAG_STATIC_PAGE_CAP) {
      throw new DeployedCheckError(
        `the static tag route continued past ${TAG_STATIC_PAGE_CAP} pages; this check will not report a bounded listing`,
      );
    }
    visited.add(next);
    continued = true;
    await load(next);
  }
  const membership = [...new Set(staticHrefs)];
  if (continued) await load(route);
  await page.locator('#tag-browser').waitFor({ state: 'visible', timeout: leg.timeoutMs });

  const started = Date.now();
  const start = page.locator('#tag-browse-start');
  if ((await start.count()) > 0) await start.click({ timeout: leg.timeoutMs });
  await page.waitForFunction(
    () => document.querySelectorAll('#tag-browser-results a[href^="/notes/"]').length > 0,
    undefined,
    { timeout: leg.timeoutMs },
  );
  const firstRows = await noteHrefs(page, '#tag-browser-results');
  const firstRowsMs = Date.now() - started;

  const observed = new Set<string>();
  const takeWindow = (windowRows: readonly string[], windowIndex: number): void => {
    const invented: string[] = [];
    for (const href of windowRows) {
      observed.add(href);
      if (!membership.includes(href)) invented.push(href);
    }
    if (invented.length > 0) {
      throw new DeployedCheckError(
        `window ${windowIndex} rendered row(s) the static list does not name: ${JSON.stringify(invented)} ` +
          `(the static list names ${membership.length} row(s))`,
      );
    }
  };

  let rows = firstRows;
  let loaded = await loadedPosition(page);
  let moreClicks = 0;
  takeWindow(rows, 1);
  const more = page.locator('#tag-browse-more');
  while (await more.isVisible()) {
    if (moreClicks >= TAG_CONTINUATION_CAP) {
      throw new DeployedCheckError(
        `still offered a continuation after ${moreClicks} pages (loaded ${loaded}); ` +
          `this check stops at ${TAG_CONTINUATION_CAP} and will not report the list exhausted`,
      );
    }
    const before = loaded;
    await more.click({ timeout: leg.timeoutMs });
    try {
      await page.waitForFunction(
        (position) =>
          [...document.querySelectorAll('#tag-browser-results li[aria-posinset]')].some(
            (row) => Number(row.getAttribute('aria-posinset')) > position,
          ) || document.querySelector('#tag-browse-more')?.hasAttribute('hidden') === true,
        before,
        { timeout: leg.timeoutMs },
      );
    } catch (error) {
      throw new DeployedCheckError(
        `did not load past row ${before} on continuation ${moreClicks + 1} (${reason(error)})`,
      );
    }
    loaded = Math.max(loaded, await loadedPosition(page));
    rows = await noteHrefs(page, '#tag-browser-results');
    moreClicks += 1;
    takeWindow(rows, moreClicks + 1);
  }

  const missing = membership.filter((href) => !observed.has(href));
  if (missing.length > 0) {
    throw new DeployedCheckError(
      `the enhanced list rendered ${observed.size} of the static list's ${membership.length} row(s) before it ` +
        `stopped offering continuations; never rendered ${JSON.stringify(missing.slice(0, 3))}`,
    );
  }

  const region = await tagRegion(page);
  return {
    route,
    label: region.label,
    regionStatus: region.status,
    state: region.state,
    staticHrefs: membership,
    rows,
    observed: [...observed],
    loaded,
    moreClicks,
    firstRowsMs,
  };
}

async function checkRoot(page: Page, leg: BrowserLeg): Promise<void> {
  const started = Date.now();
  let status: string;
  try {
    status = navigationStatus(await page.goto(`${leg.origin}/`, { waitUntil: 'load', timeout: leg.timeoutMs }));
  } catch (error) {
    status = reason(error);
  }
  const title = normalizeTitleWhitespace(await page.title());
  const servedTitle = findTitle(leg.rootHtml);
  leg.record(
    'browser-root',
    status === '200' && title !== '' && (servedTitle === undefined || title === normalizeTitleWhitespace(servedTitle)),
    `status=${status} title=${JSON.stringify(title)} served-title=${JSON.stringify(servedTitle ?? '')} ms=${Date.now() - started}`,
  );
}

async function checkPreview(page: Page, leg: BrowserLeg, log: BrowserLog): Promise<void> {
  const noteRoutes = findNoteRoutes(leg.rootHtml);
  if (noteRoutes.length === 0) {
    leg.record('browser-preview', false, 'the served / links to no /notes/<slug>/ route to hover');
    return;
  }
  const route = noteRoutes[0];
  const link = page.locator(`a[href="${route}"]`).first();
  const started = Date.now();
  let panelTitle = '';
  let observed = '';
  try {
    await link.hover({ timeout: leg.timeoutMs });
    await page.locator('#link-preview').waitFor({ state: 'visible', timeout: leg.timeoutMs });
    panelTitle = ((await page.locator('#link-preview strong').first().textContent({ timeout: leg.timeoutMs })) ?? '').trim();
  } catch (error) {
    observed = ` panel=${await panelState(page)} after ${Date.now() - started} ms (${reason(error)})`;
  }
  const describedBy = await page.evaluate(
    (href) => document.querySelector(`a[href="${href}"]`)?.getAttribute('aria-describedby') ?? '',
    route,
  );
  const base = previewTitleBase(panelTitle);
  const panelBase = normalizeTitleWhitespace(base);

  let targetStatus: string;
  let targetTitle = '';
  try {
    const response = await page.goto(`${leg.origin}${route}`, { waitUntil: 'load', timeout: leg.timeoutMs });
    targetStatus = navigationStatus(response);
    targetTitle = await page.title();
  } catch (error) {
    targetStatus = reason(error);
  }

  const assets = `worker=${log.worker} snapshot=${log.snapshot} wasm=${log.wasm}`;
  leg.record(
    'browser-preview',
    panelBase !== '' &&
      targetStatus === '200' &&
      normalizeTitleWhitespace(targetTitle).startsWith(panelBase) &&
      describedBy === 'link-preview' &&
      log.worker > 0 &&
      log.snapshot > 0 &&
      log.wasm > 0,
    `${route} panel-title=${JSON.stringify(panelTitle)} panel-title-base=${JSON.stringify(base)} ` +
      `describedby=${JSON.stringify(describedBy)} target-status=${targetStatus} ` +
      `target-title=${JSON.stringify(targetTitle)} runtime-requests=[${assets}] ms=${Date.now() - started}${observed}`,
  );
}

async function checkTagBrowsing(page: Page, leg: BrowserLeg): Promise<void> {
  if (leg.tagRoutes.length === 0) {
    if (leg.tagEmpty) {
      leg.record(
        'browser-tags',
        true,
        'the served tag index has no tags (validated empty state); there is no /tags/<tag>/ route to open',
      );
      return;
    }
    leg.record('browser-tags', false, 'the served tag index listed no /tags/<tag>/ route to open');
    return;
  }
  const measurements: TagRouteMeasurement[] = [];
  for (const route of leg.tagRoutes) {
    let measured: TagRouteMeasurement;
    try {
      measured = await measureTagRoute(page, leg, route);
    } catch (error) {
      leg.record(
        'browser-tags',
        false,
        `${route}: ${reason(error)}; observed ${await tagState(page)} ` +
          `(examined ${measurements.length + 1} of ${leg.tagRoutes.length} routes)`,
      );
      return;
    }
    measurements.push(measured);
    if (measured.moreClicks > 0) break;
  }

  const continued = measurements.find((entry) => entry.moreClicks > 0);
  const chosen = continued ?? measurements[0];
  leg.record(
    'browser-tags',
    chosen.rows.length > 0 && chosen.staticHrefs.length > 0,
    `${chosen.route} label=${JSON.stringify(chosen.label)} rows=${chosen.rows.length} ` +
      `static-rows=${chosen.staticHrefs.length} loaded=${chosen.loaded} pages=${chosen.moreClicks + 1} ` +
      `more-clicks=${chosen.moreClicks} first-rows-ms=${chosen.firstRowsMs} region=${chosen.state} ` +
      `routes-examined=${measurements.length} status=${JSON.stringify(chosen.regionStatus)} ` +
      `observed-rows=${chosen.observed.length}`,
  );
  leg.info(
    'browser-tags-continuation',
    continued === undefined
      ? `examined ${measurements.length} of ${leg.tagRoutes.length} tag route(s); every one fitted a single page ` +
          `(loaded ${measurements.map((entry) => entry.loaded).join('/')} rows against static rows ` +
          `${measurements.map((entry) => entry.staticHrefs.length).join('/')}), so no continuation was offered to take`
      : `${continued.route} continued ${continued.moreClicks} time(s), ending at ${continued.loaded} rows ` +
          `(static rows ${continued.staticHrefs.length})`,
  );
}

function checkConsole(leg: BrowserLeg, log: BrowserLog): void {
  leg.record(
    'browser-console',
    log.consoleErrors.length === 0 && log.pageErrors.length === 0,
    `console-errors=${log.consoleErrors.length} page-errors=${log.pageErrors.length}` +
      sample([...log.pageErrors, ...log.consoleErrors]),
  );
}

function checkRequests(leg: BrowserLeg, log: BrowserLog): void {
  leg.record(
    'browser-requests',
    log.failed.length === 0 && log.nonGet.length === 0,
    `responses=${log.responses} failed=${log.failed.length} non-get=${log.nonGet.length}` +
      sample([...log.failed, ...log.nonGet]),
  );
}

async function loadPlaywright(record: BrowserLeg['record']): Promise<PlaywrightDriver | undefined> {
  try {
    return await import('playwright');
  } catch (error) {
    record(
      'browser-launch',
      false,
      `playwright is not installed (${reason(error)}); it is a devDependency of this repository, so an ` +
        'installed copy of the package must add it before --browser can run',
    );
    return undefined;
  }
}

/** Run the opt-in `--browser` verification leg against the deployed origin. */
export async function runBrowserLeg(leg: BrowserLeg): Promise<void> {
  const playwright = await loadPlaywright(leg.record);
  if (playwright === undefined) return;

  let browser: Browser;
  try {
    browser = await playwright.chromium.launch();
  } catch (error) {
    leg.record(
      'browser-launch',
      false,
      `Chromium did not launch (${reason(error)}); install it with \`npx playwright install chromium\`, ` +
        'or run the check without --browser',
    );
    return;
  }

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const log = watchBrowser(page);
    await interceptNonGet(context, log);
    leg.info(
      'browser',
      `chromium=${browser.version()} playwright=${playwrightVersion()} viewport=1280x800 (emulated) ` +
        'read-only=GET-enforced',
    );

    await checkRoot(page, leg);
    await checkPreview(page, leg, log);
    await checkTagBrowsing(page, leg);
    checkConsole(leg, log);
    checkRequests(leg, log);
  } finally {
    await browser.close();
  }
}
