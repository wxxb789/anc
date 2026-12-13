/**
 * Search load-state machine, outage handling, merged-partition isolation, and
 * Enter-retry recovery under real HTTP failures and latency.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Page } from 'playwright';

import {
  BUNDLE_PATH_SEGMENT,
  primaryIndexPartition,
  queryForLanguage,
  statusMessage,
  useSearchBrowser,
  waitStatusEquals,
  waitStatusNot,
} from './support/search.ts';

const browserHarness = useSearchBrowser();

test('no results, still loading, and load failure are told apart', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  let page: Page | undefined;
  try {
    browserHarness.setInterference({ slowPath: 'pagefind-modular-ui.js', delayMs: 1_500 });
    page = await browser.newPage();
    await page.goto(`${browserHarness.origin}/`);

    const loadingSentence = await statusMessage(page, 'loading');
    const emptySentence = await statusMessage(page, 'empty');

    await page.click('#search-toggle');
    await waitStatusEquals(page, loadingSentence, 10_000);
    const loadingMessage = await page.textContent('#search-status');

    browserHarness.setInterference({});
    await waitStatusNot(page, loadingSentence, 20_000);
    const idleMessage = await page.textContent('#search-status');

    await page.fill('#search-input', 'zzqqxwv');
    await waitStatusEquals(page, emptySentence, 20_000);
    const emptyMessage = await page.textContent('#search-status');
    const rowsWhenEmpty = await page.$$eval('#search-results a', (links) => links.length);
    await page.close();
    page = undefined;

    browserHarness.setInterference({ failPath: BUNDLE_PATH_SEGMENT });
    const broken = await browser.newPage();
    try {
      await broken.goto(`${browserHarness.origin}/`);
      await broken.click('#search-toggle');
      await waitStatusEquals(broken, await statusMessage(broken, 'failed'), 20_000);
      const failedMessage = await broken.textContent('#search-status');

      const messages = { loadingMessage, idleMessage, emptyMessage, failedMessage };
      for (const [name, message] of Object.entries(messages)) {
        assert.ok((message ?? '').trim() !== '', `${name} is empty, so that state says nothing to the reader`);
      }
      assert.equal(
        new Set(Object.values(messages)).size,
        4,
        `two states share a message, so the reader cannot tell them apart: ${JSON.stringify(messages)}`,
      );
      assert.equal(rowsWhenEmpty, 0, 'the empty state still rendered result rows');
      assert.ok(await broken.isVisible('main'), 'the page became unusable when the search index failed to load');
      assert.ok(
        (await broken.$$eval('main a', (links) => links.length)) > 0,
        'no link on the page survived the search failure',
      );
    } finally {
      await broken.close();
    }
  } finally {
    browserHarness.setInterference({});
    if (page !== undefined && !page.isClosed()) await page.close();
  }
}, 180_000);

test('a broken search runtime reports failure rather than a working empty index', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  const query = queryForLanguage();
  const { primary } = primaryIndexPartition();
  const fatal = [
    `${BUNDLE_PATH_SEGMENT}pagefind.js`,
    `${BUNDLE_PATH_SEGMENT}wasm.${primary.wasm ?? 'unknown'}.pagefind`,
    `${BUNDLE_PATH_SEGMENT}pagefind.${primary.hash}.pf_meta`,
  ];

  for (const missing of fatal) {
    await browserHarness.withInterference({ failPath: missing, exact: true }, async () => {
      const page = await browser.newPage();
      try {
        await page.goto(`${browserHarness.origin}/`);
        const failed = await statusMessage(page, 'failed');
        await page.click('#search-toggle');
        await waitStatusNot(page, await statusMessage(page, 'loading'), 20_000).catch(() => undefined);
        const status = (await page.textContent('#search-status')) ?? '';
        await page.fill('#search-input', query);
        await page.waitForTimeout(1_500);
        assert.ok(await page.isVisible('main'), `${missing}: the page became unusable`);
        assert.equal(
          status,
          failed,
          `with ${missing} unavailable the reader was told ${JSON.stringify(status)} instead of failure`,
        );
      } finally {
        await page.close();
      }
    });
  }
}, 180_000);

test('a lost merged language leaves the rest of the search working', async (context) => {
  const browser = browserHarness.requireBrowser(context);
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
    await browserHarness.withInterference(
      { failPath: `${BUNDLE_PATH_SEGMENT}pagefind.${hash}.pf_meta`, exact: true },
      async () => {
        const page = await browser.newPage();
        try {
          await page.goto(`${browserHarness.origin}/`);
          const failed = await statusMessage(page, 'failed');
          await page.click('#search-toggle');
          await waitStatusNot(page, await statusMessage(page, 'loading'), 20_000).catch(() => undefined);
          const status = (await page.textContent('#search-status')) ?? '';
          assert.notEqual(
            status,
            failed,
            `losing the merged "${language}" index failed the whole search for "${homeLang}"`,
          );

          // Load-bearing: Pagefind registers a merged partition synchronously
          // before its first await and flat-maps `search()` across all
          // registered instances, so a failed merge can poison the primary
          // index while status still reads idle; `rows > 0` proves primary
          // queries still return results.
          await page.fill('#search-input', homeQuery);
          await page.waitForTimeout(1_500);
          const rows = await page.$$eval('#search-results a', (links) => links.length);
          assert.ok(
            rows > 0,
            `losing the merged "${language}" index left ${JSON.stringify(homeQuery)} with no results`,
          );
        } finally {
          await page.close();
        }
      },
    );
  }
}, 180_000);

test('the retry offered on failure recovers once the outage clears', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  const query = queryForLanguage();
  const { primary } = primaryIndexPartition();
  const outages = [
    `${BUNDLE_PATH_SEGMENT}pagefind-modular-ui.js`,
    `${BUNDLE_PATH_SEGMENT}wasm.${primary.wasm ?? 'unknown'}.pagefind`,
    `${BUNDLE_PATH_SEGMENT}pagefind.${primary.hash}.pf_meta`,
  ];

  // Enter on the Close button must close the dialog, while Enter with focus on
  // the dialog itself must trigger a retry (observed via MutationObserver so a
  // fast transient `loading` frame cannot race past polling).
  await browserHarness.withInterference({ failPath: outages[0]!, exact: true }, async () => {
    const closable = await browser.newPage();
    try {
      await closable.goto(`${browserHarness.origin}/`);
      const failedSentence = await statusMessage(closable, 'failed');
      await closable.click('#search-toggle');
      await waitStatusEquals(closable, failedSentence, 20_000);
      await closable.focus('.search-close button');
      await closable.keyboard.press('Enter');
      await closable
        .waitForFunction(() => document.querySelector('dialog')?.open === false, undefined, { timeout: 10_000 })
        .catch(() => assert.fail('in the failed state, Enter on the Close button did not close the dialog'));

      await closable.click('#search-toggle');
      await waitStatusEquals(closable, failedSentence, 20_000);
      const loadingMessage = await statusMessage(closable, 'loading');
      await closable.evaluate(() => {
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
      await closable.keyboard.press('Enter');
      await closable
        .waitForFunction(
          (text) => (globalThis as unknown as { retryStates: string[] }).retryStates.includes(text),
          loadingMessage,
          { timeout: 10_000 },
        )
        .catch(() =>
          assert.fail('Enter with focus on the dialog itself did not retry, though the message says it would'),
        );
    } finally {
      await closable.close();
    }
  });

  // Clearing each outage and pressing Enter in the input must reload the runtime
  // and answer a real query.
  for (const missing of outages) {
    await browserHarness.withInterference({ failPath: missing, exact: true }, async () => {
      const page = await browser.newPage();
      try {
        await page.goto(`${browserHarness.origin}/`);
        const failed = await statusMessage(page, 'failed');
        await page.click('#search-toggle');
        await waitStatusEquals(page, failed, 20_000).catch(() =>
          assert.fail(`${missing}: search never reported failure, so there was nothing to retry`),
        );

        browserHarness.setInterference({});
        await page.focus('#search-input');
        await page.keyboard.press('Enter');
        await waitStatusNot(page, failed, 20_000).catch(() =>
          assert.fail(`${missing}: Enter did not retry after the outage cleared`),
        );

        await page.fill('#search-input', query);
        await page
          .waitForSelector('#search-results a', { timeout: 20_000 })
          .catch(() =>
            assert.fail(`${missing}: retry reported success but ${JSON.stringify(query)} returned nothing`),
          );
      } finally {
        await page.close();
      }
    });
  }
}, 240_000);
