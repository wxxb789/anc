/** One Chromium per test file, with a close that cannot fail the file. */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, type TestContext } from 'vitest';
import type { Browser, BrowserContextOptions, Page } from 'playwright';

/** A contended Windows close has been measured at 43 s. */
const CLOSE_GRACE_MS = 45_000;
export const CLOSE_HOOK_TIMEOUT_MS = 60_000;

export interface LaunchedBrowser {
  browser: Browser;
  /** Close, killing the browser process if the close outlives the grace period. */
  close(): Promise<void>;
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

/** Playwright's `Browser` exposes no process handle, so ask the browser for its own pid. */
async function browserPid(browser: Browser): Promise<number | undefined> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    return processInfo.find((info) => info.type === 'browser')?.id;
  } finally {
    await session.detach();
  }
}

export async function openChromium(): Promise<LaunchedBrowser | { unavailable: string }> {
  const launched = await launchChromium();
  if ('unavailable' in launched) return launched;
  const { browser } = launched;
  const pid = await browserPid(browser);
  return {
    browser,
    async close() {
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<true>((done) => {
        timer = setTimeout(done, CLOSE_GRACE_MS, true);
      });
      const timedOut = await Promise.race([browser.close().then(() => false), expired]);
      clearTimeout(timer);
      if (!timedOut || pid === undefined) return;
      console.warn(`browser close exceeded ${CLOSE_GRACE_MS} ms; killing process ${pid}`);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    },
  };
}

export interface BrowserHarness {
  /**
   * The file's browser. Without Chromium, a test that passes its `context` is
   * skipped with the install hint; one that does not fails with it.
   */
  get(context?: TestContext): Browser;
  /** Run `body` on a page in a fresh browser context. */
  withPage<T>(
    body: (page: Page) => Promise<T>,
    options?: BrowserContextOptions,
    context?: TestContext,
  ): Promise<T>;
}

export function useBrowser(): BrowserHarness {
  let launched: LaunchedBrowser | { unavailable: string } | undefined;

  beforeAll(async () => {
    launched = await openChromium();
  }, 120_000);

  afterAll(async () => {
    if (launched !== undefined && 'close' in launched) await launched.close();
  }, CLOSE_HOOK_TIMEOUT_MS);

  const get = (context?: TestContext): Browser => {
    assert.ok(launched !== undefined, 'the suite setup did not run, so no browser was prepared');
    if ('browser' in launched) return launched.browser;
    if (context !== undefined) return context.skip(launched.unavailable);
    return assert.fail(launched.unavailable);
  };

  return {
    get,
    async withPage(body, options, context) {
      const browserContext = await get(context).newContext(options);
      try {
        return await body(await browserContext.newPage());
      } finally {
        await browserContext.close();
      }
    },
  };
}
