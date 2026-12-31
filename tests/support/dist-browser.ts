/**
 * Shared Playwright browser lifecycle and loopback `dist/` server helpers for
 * browser-backed suites (`rendered-page*`, `search*`).
 */

import { readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, type TestContext } from 'vitest';
import type { Browser, BrowserContext, BrowserContextOptions, ConsoleMessage, Page } from 'playwright';

import { serveDist, type RequestHook, type ServedSite } from './browser-site.ts';
import { CLOSE_HOOK_TIMEOUT_MS, launchChromium, openChromium, type LaunchedBrowser } from './browser.ts';

const ROOT = new URL('../../', import.meta.url);
export const DIST_DIR = fileURLToPath(new URL('dist/', ROOT));

export { launchChromium };
export type { RequestHook };

/** Wait for the `#link-preview` panel to reach the requested visibility state. */
export function waitForPreview(page: Page, shown: boolean, timeout = 5_000): Promise<unknown> {
  return page.waitForFunction(
    (expected) => document.querySelector<HTMLElement>('#link-preview')?.hidden === !expected,
    shown,
    { timeout },
  );
}

/** Every directory route in `dist/`, excluding `pagefind/`. */
export function builtDirectoryRoutes(): string[] {
  const found: string[] = [];
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory)) {
      if (name === 'pagefind') continue;
      const child = join(directory, name);
      if (statSync(child).isDirectory()) walk(child, `${prefix}${name}/`);
      else if (name === 'index.html') found.push(prefix === '' ? '/' : `/${prefix}`);
    }
  };
  walk(DIST_DIR, '');
  return found.sort();
}

export interface DistBrowserHarness {
  readonly origin: string;
  readonly routes: readonly string[];
  requireBrowser(context: TestContext): Browser;
  visit(page: Page, route: string): Promise<void>;
  withContext<T>(
    context: TestContext,
    options: BrowserContextOptions,
    body: (browserContext: BrowserContext, page: Page) => Promise<T>,
  ): Promise<T>;
}

/**
 * Manage one Chromium instance + loopback `dist/` server across a test file.
 */
export function useDistBrowser(onRequest?: RequestHook): DistBrowserHarness {
  let served: ServedSite | undefined;
  let origin = '';
  let launched: LaunchedBrowser | { unavailable: string } | undefined;
  let routes: string[] = [];

  beforeAll(async () => {
    try {
      statSync(DIST_DIR);
    } catch {
      assert.fail('dist/ is missing or unreadable — run `pnpm run build` before `pnpm test`');
    }
    routes = builtDirectoryRoutes();
    assert.ok(routes.length > 0, 'the build produced no pages to render');

    launched = await openChromium();
    if ('unavailable' in launched) return;

    served = await serveDist(DIST_DIR, onRequest === undefined ? {} : { onRequest });
    origin = served.origin;
  }, 120_000);

  afterAll(async () => {
    if (launched !== undefined && 'close' in launched) await launched.close();
    await served?.close();
  }, CLOSE_HOOK_TIMEOUT_MS);

  const requireBrowser = (context: TestContext): Browser => {
    assert.ok(launched !== undefined, 'the suite setup did not run, so no browser was prepared');
    if ('unavailable' in launched) return context.skip(launched.unavailable);
    return launched.browser;
  };

  const visit = async (page: Page, route: string): Promise<void> => {
    const failures: string[] = [];
    const onConsole = (message: ConsoleMessage): void => {
      if (message.type() === 'error') failures.push(`console: ${message.text()}`);
    };
    const onPageError = (error: Error): void => {
      failures.push(`uncaught: ${error.message}`);
    };
    page.on('console', onConsole);
    page.on('pageerror', onPageError);
    try {
      const response = await page.goto(`${origin}${route}`, { waitUntil: 'load' });
      assert.ok(response, `${route}: the browser issued no response`);
      assert.equal(response.status(), 200, `${route}: served HTTP ${response.status()}, not the page`);
      assert.deepEqual(failures, [], `${route}: the page reported a script error`);
    } finally {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
    }
  };

  const withContext = async <T>(
    context: TestContext,
    options: BrowserContextOptions,
    body: (browserContext: BrowserContext, page: Page) => Promise<T>,
  ): Promise<T> => {
    const browser = requireBrowser(context);
    const browserContext = await browser.newContext(options);
    try {
      const page = await browserContext.newPage();
      return await body(browserContext, page);
    } finally {
      await browserContext.close();
    }
  };

  return {
    get origin() {
      return origin;
    },
    get routes() {
      return routes;
    },
    requireBrowser,
    visit,
    withContext,
  };
}
