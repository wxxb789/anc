/**
 * Shared Playwright browser lifecycle and loopback `dist/` server helpers for
 * browser-backed suites (`rendered-page*`, `search*`).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { extname, join, normalize } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, type TestContext } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Browser, BrowserContext, BrowserContextOptions, ConsoleMessage, Page } from 'playwright';

import { shippedHeaders } from './browser-site.ts';

const ROOT = new URL('../../', import.meta.url);
export const DIST_DIR = fileURLToPath(new URL('dist/', ROOT));

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.pf_meta': 'application/octet-stream',
  '.pf_fragment': 'application/octet-stream',
  '.pf_index': 'application/octet-stream',
  '.pagefind': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

export type RequestHook = (
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
  headers: Readonly<Record<string, string>>,
) => boolean | Promise<boolean>;

/** Serve `dist/` on loopback with `public/_headers` and an optional request interceptor. */
export async function serveBuiltDist(onRequest?: RequestHook): Promise<Server> {
  const headers = shippedHeaders();
  const server = createServer(async (request, response) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    } catch {
      response.writeHead(400, headers);
      response.end('bad request');
      return;
    }

    if (onRequest !== undefined && (await onRequest(pathname, request, response, headers))) {
      return;
    }

    let file = join(DIST_DIR, normalize(pathname));
    if (file !== DIST_DIR.replace(/[/\\]$/, '') && !file.startsWith(DIST_DIR)) {
      response.writeHead(403, headers);
      response.end('forbidden');
      return;
    }

    try {
      if (statSync(file).isDirectory()) file = join(file, 'index.html');
      const body = readFileSync(file);
      response.writeHead(200, {
        ...headers,
        'Content-Type': MIME_BY_EXT[extname(file)] ?? 'application/octet-stream',
      });
      response.end(body);
    } catch {
      response.writeHead(404, headers);
      response.end('not found');
    }
  });

  const { promise, resolve } = Promise.withResolvers<Server>();
  server.listen(0, '127.0.0.1', () => resolve(server));
  return promise;
}

/** Launch Chromium if Playwright's binary is installed; otherwise report the install hint. */
export async function launchChromium(): Promise<{ browser: Browser } | { unavailable: string }> {
  // Dynamic import keeps non-browser test environments from loading Playwright unless invoked.
  const { chromium } = await import('playwright');
  const install = 'run `pnpm exec playwright install chromium` to run the rendered gates';
  let executable: string;
  try {
    executable = chromium.executablePath();
  } catch (error) {
    return { unavailable: `no Playwright browser is installed — ${install} (${String(error)})` };
  }
  if (!existsSync(executable)) {
    return { unavailable: `no Playwright browser is installed at ${executable} — ${install}` };
  }
  return { browser: await chromium.launch() };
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
  let server: Server | undefined;
  let origin = '';
  let launched: { browser: Browser } | { unavailable: string } | undefined;
  let routes: string[] = [];

  beforeAll(async () => {
    try {
      statSync(DIST_DIR);
    } catch {
      assert.fail('dist/ is missing or unreadable — run `pnpm run build` before `pnpm test`');
    }
    routes = builtDirectoryRoutes();
    assert.ok(routes.length > 0, 'the build produced no pages to render');

    launched = await launchChromium();
    if ('unavailable' in launched) return;

    server = await serveBuiltDist(onRequest);
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (launched !== undefined && 'browser' in launched) await launched.browser.close();
    server?.close();
  }, 180_000);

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
