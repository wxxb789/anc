/**
 * Search load-state machine, outage handling, merged-partition isolation, and
 * Enter-retry recovery under real HTTP failures and held responses. Each case
 * has its own server, so they run concurrently.
 */

import assert from 'node:assert/strict';
import { test, type TestContext } from 'vitest';
import type { Page } from 'playwright';

import { useDistBrowser } from './support/dist-browser.ts';
import {
  BUNDLE_PATH_SEGMENT,
  primaryIndexPartition,
  queryForLanguage,
  serveInterfered,
  statusMessage,
  waitStatusEquals,
  waitStatusNot,
  type InterferedSite,
  type SearchInterference,
} from './support/search.ts';

const browserHarness = useDistBrowser();

const bundle = (name: string): string => `${BUNDLE_PATH_SEGMENT}${name}`;
const MODULAR_UI = bundle('pagefind-modular-ui.js');

/** Open `/` on a private, interfered server. */
async function onSearchPage(
  context: TestContext,
  interference: SearchInterference,
  body: (page: Page, site: InterferedSite) => Promise<void>,
): Promise<void> {
  const browser = browserHarness.requireBrowser(context);
  const site = await serveInterfered(interference);
  const page = await browser.newPage();
  try {
    await page.goto(`${site.origin}/`);
    await body(page, site);
  } finally {
    await page.close();
    await site.close();
  }
}

/** Open the dialog, wait for the load to settle, and return the status line. */
async function openedStatus(page: Page): Promise<string> {
  await page.click('#search-toggle');
  await waitStatusNot(page, await statusMessage(page, 'loading'), 20_000);
  return (await page.textContent('#search-status')) ?? '';
}

test.concurrent('no results, still loading, and load failure are told apart', async (context) => {
  const messages: Record<string, string> = {};
  const held = Promise.withResolvers<void>();
  await onSearchPage(context, { holdPath: MODULAR_UI, hold: held.promise }, async (page) => {
    const loading = await statusMessage(page, 'loading');
    await page.click('#search-toggle');
    await waitStatusEquals(page, loading, 10_000);
    messages['loading'] = loading;
    held.resolve();
    await waitStatusNot(page, loading, 20_000);
    messages['idle'] = (await page.textContent('#search-status')) ?? '';

    const empty = await statusMessage(page, 'empty');
    await page.fill('#search-input', 'zzqqxwv');
    await waitStatusEquals(page, empty, 20_000);
    messages['empty'] = empty;
    assert.equal(await page.locator('#search-results a').count(), 0, 'the empty state still rendered result rows');
  });
  await onSearchPage(context, { failPath: MODULAR_UI }, async (page) => {
    messages['failed'] = await openedStatus(page);
    assert.ok(await page.isVisible('main'), 'the page became unusable when the search index failed to load');
    assert.ok((await page.locator('main a').count()) > 0, 'no link on the page survived the search failure');
  });

  for (const [name, message] of Object.entries(messages)) {
    assert.ok(message.trim() !== '', `${name} is empty, so that state says nothing to the reader`);
  }
  assert.equal(new Set(Object.values(messages)).size, 4, `two states share a message: ${JSON.stringify(messages)}`);
}, 180_000);

const { primary } = primaryIndexPartition();

/** Assets whose loss is fatal; `retries` when clearing the outage and pressing Enter recovers. */
const FATAL = [
  { name: 'the UI module', path: MODULAR_UI, retries: true },
  { name: 'the Pagefind runtime', path: bundle('pagefind.js'), retries: false },
  { name: 'the WASM', path: bundle(`wasm.${primary.wasm ?? 'unknown'}.pagefind`), retries: true },
  { name: 'the index metadata', path: bundle(`pagefind.${primary.hash}.pf_meta`), retries: true },
];

test.concurrent.for<(typeof FATAL)[number]>(FATAL)(
  'losing $name reports failure, not an empty index',
  { timeout: 180_000 },
  async ({ path, retries }, context) => {
    const query = queryForLanguage();
    await onSearchPage(context, { failPath: path }, async (page, site) => {
      const failed = await statusMessage(page, 'failed');
      assert.equal(await openedStatus(page), failed, `${path}: the reader was not told of the failure`);
      await page.fill('#search-input', query);
      assert.equal(await page.textContent('#search-status'), failed, `${path}: typing replaced the failure`);
      assert.ok(await page.isVisible('main'), `${path}: the page became unusable`);
      if (!retries) return;

      site.interfere({});
      await page.fill('#search-input', '');
      await page.focus('#search-input');
      await page.keyboard.press('Enter');
      await waitStatusNot(page, failed, 20_000).catch(() =>
        assert.fail(`${path}: Enter did not retry after the outage cleared`),
      );
      await page.fill('#search-input', query);
      await page
        .waitForSelector('#search-results a', { timeout: 20_000 })
        .catch(() => assert.fail(`${path}: the retry reported success but ${JSON.stringify(query)} found nothing`));
    });
  },
);

/**
 * Enter on the Close button must close the dialog; Enter with focus on the dialog
 * itself must retry, observed by MutationObserver so a transient `loading` frame
 * cannot race past polling.
 */
test.concurrent('in the failed state Enter closes on Close and retries on the dialog', async (context) => {
  await onSearchPage(context, { failPath: MODULAR_UI }, async (page) => {
    const failed = await statusMessage(page, 'failed');
    await page.click('#search-toggle');
    await waitStatusEquals(page, failed, 20_000);
    await page.focus('.search-close button');
    await page.keyboard.press('Enter');
    await page
      .waitForFunction(() => document.querySelector('dialog')?.open === false, undefined, { timeout: 10_000 })
      .catch(() => assert.fail('Enter on the Close button did not close the dialog'));

    await page.click('#search-toggle');
    await waitStatusEquals(page, failed, 20_000);
    const loading = await statusMessage(page, 'loading');
    await page.evaluate(() => {
      const status = document.querySelector('#search-status')!;
      const seen: string[] = [];
      (globalThis as unknown as { retryStates: string[] }).retryStates = seen;
      new MutationObserver(() => seen.push(status.textContent ?? '')).observe(status, {
        characterData: true,
        childList: true,
        subtree: true,
      });
      (document.querySelector('#search-dialog') as HTMLElement).focus();
    });
    await page.keyboard.press('Enter');
    await page
      .waitForFunction(
        (text) => (globalThis as unknown as { retryStates: string[] }).retryStates.includes(text),
        loading,
        { timeout: 10_000 },
      )
      .catch(() => assert.fail('Enter on the dialog itself did not retry, though the message says it would'));
  });
}, 180_000);

test.concurrent('a lost merged language leaves the rest of the search working', async (context) => {
  const { entry, homeLang, merged, primaryName } = primaryIndexPartition();
  if (merged.length === 0) {
    return context.skip(
      'the corpus indexes one language, so there is no merged partition to lose — run `pnpm run build:fixture` for the bilingual gate',
    );
  }
  const homeQuery = queryForLanguage(primaryName);

  for (const language of merged) {
    const hash = entry.languages?.[language]?.hash;
    assert.ok(hash !== undefined, `the "${language}" partition declares no index hash`);
    await onSearchPage(context, { failPath: bundle(`pagefind.${hash}.pf_meta`) }, async (page) => {
      assert.notEqual(
        await openedStatus(page),
        await statusMessage(page, 'failed'),
        `losing the merged "${language}" index failed the whole search for "${homeLang}"`,
      );
      // Load-bearing: a failed merge can poison the primary index while the
      // status still reads idle, so only returned rows prove it survived.
      await page.fill('#search-input', homeQuery);
      await page
        .waitForSelector('#search-results a', { timeout: 20_000 })
        .catch(() => assert.fail(`losing "${language}" left ${JSON.stringify(homeQuery)} with no results`));
    });
  }
}, 180_000);
