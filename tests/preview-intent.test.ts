/**
 * Intent and lazy cost, in a real browser under the shipped CSP.
 *
 * Loading an article and scrolling past its graph request no Worker, WASM, or
 * snapshot; hover (after its delay) and keyboard focus start the runtime; the
 * link stays a real anchor; links inside the modal search dialog preview
 * nothing. `sqliteAssetRequests` counts the Worker chunk too, so an eager Worker
 * cannot hide behind a DB-shaped filter.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { focusByTab, sqliteAssetRequests, workerScriptPath } from './support/browser-site.ts';
import {
  dismiss,
  hoverPreview,
  noteLink,
  PANEL,
  panelShown,
  previewLog,
  usePreviewSite,
} from './support/preview-site.ts';

const site = usePreviewSite();

test.concurrent('ordinary reading and scrolling past a graph stay lazy, and intent starts the preview', async () => {
  await site.withPage(async ({ page, server, open }) => {
    const sqlite = sqliteAssetRequests(page);
    const allRequests: string[] = [];
    page.on('request', (request) => allRequests.push(request.url()));
    // The delay is measured page-side, from the browser's own `pointerover`.
    await page.addInitScript(() => {
      document.addEventListener(
        'pointerover',
        (event) => {
          const state = window as unknown as { __overAt?: number };
          if ((event.target as Element).closest('a[href="/notes/beta/"]') !== null) state.__overAt ??= performance.now();
        },
        { capture: true },
      );
    });

    await open('alpha');
    // The graph client arrives as a dynamic import; without it the scroll is vacuous.
    await page.locator('[data-graph-activate]').waitFor({ state: 'visible', timeout: 30_000 });
    assert.deepEqual(sqlite, [], 'an ordinary article load requested SQLite assets before any intent');

    const reached = await page.evaluate(async () => {
      let seen = false;
      const frame = () => new Promise((done) => requestAnimationFrame(done));
      for (let step = 1; step <= 16; step += 1) {
        window.scrollTo(0, (document.body.scrollHeight * (step <= 8 ? step : 16 - step)) / 8);
        await frame();
        const rect = document.querySelector('.graph-region')?.getBoundingClientRect();
        seen ||= rect !== undefined && rect.top < window.innerHeight && rect.bottom > 0;
      }
      return seen;
    });
    assert.equal(reached, true, 'the scroll never reached the graph region');
    await page.waitForTimeout(300);
    assert.deepEqual(sqlite, [], 'scrolling past the graph started the SQLite runtime without intent');

    assert.match(await hoverPreview(page, 'beta'), /Beta Note/);
    const paths = sqlite.map((url) => new URL(url).pathname);
    assert.ok(paths.includes(workerScriptPath(site.dist)), `the Worker chunk was not requested: ${paths}`);
    assert.ok(paths.some((path) => /^\/data\/site\.[0-9a-f]{64}\.sqlite$/.test(path)), `no snapshot: ${paths}`);
    assert.ok(paths.some((path) => /^\/wasm\/.+\.wasm$/.test(path)), `no WASM: ${paths}`);

    const { overAt, openedAt } = await page.evaluate(() => {
      const state = window as unknown as { __overAt?: number; __preview: { shown: { at: number }[] } };
      return { overAt: state.__overAt, openedAt: state.__preview.shown[0]?.at };
    });
    assert.ok(overAt !== undefined && openedAt !== undefined, 'the delay was not measured');
    assert.ok(openedAt - overAt > 60, `the panel opened ${(openedAt - overAt).toFixed(1)} ms after pointerover`);

    // Real Tab presses: the client gates on `:focus-visible`, which `focus()` does not set.
    await dismiss(page);
    assert.ok(await focusByTab(page, '/notes/delta/', 60), 'tabbing never reached the delta link');
    // delta's excerpt is empty; that must not stop the panel.
    await panelShown(page);
    assert.match((await page.locator(PANEL).textContent()) ?? '', /Delta/);

    await page.keyboard.press('Escape');
    await panelShown(page, false);
    await noteLink(page, 'beta').click();
    await page.waitForURL(`${server.origin}/notes/beta/`, { timeout: 30_000 });
    assert.match((await page.locator('article').textContent()) ?? '', /Beta excerpt paragraph/);

    assert.ok(allRequests.length > 0);
    for (const url of allRequests) assert.equal(new URL(url).origin, server.origin, `off-origin request: ${url}`);
  });
});

test.concurrent('a search result inside the modal dialog starts no preview and no SQLite runtime', async () => {
  await site.withPage(async ({ page, open }) => {
    const sqlite = sqliteAssetRequests(page);
    await open('alpha');
    await page.keyboard.press('/');
    const dialog = page.locator('#search-dialog');
    await dialog.waitFor({ state: 'visible', timeout: 30_000 });
    await page.fill('#search-input', 'Beta');
    const results = page.locator('#search-results a');
    await results.first().waitFor({ state: 'visible', timeout: 30_000 });
    assert.match((await results.first().getAttribute('href')) ?? '', /\/notes\//);

    /** Longer than the open delay, after which an unguarded preview has posted its request. */
    const assertNothingStarted = async (intent: string): Promise<void> => {
      await page.waitForTimeout(300);
      assert.deepEqual((await previewLog(page)).posted, [], `${intent} a search result requested a preview`);
      assert.deepEqual(sqlite, [], `${intent} a search result started the SQLite runtime`);
      assert.equal(await page.locator('#search-dialog a[aria-describedby]').count(), 0);
      assert.equal(await page.locator(PANEL).isHidden(), true);
    };

    await page.keyboard.press('ArrowDown');
    assert.ok(
      await page.evaluate(() => document.activeElement?.matches('dialog a') === true),
      'ArrowDown did not focus a result inside the dialog',
    );
    await assertNothingStarted('focusing');
    for (let index = 0; index < (await results.count()); index += 1) {
      await results.nth(index).hover();
      await assertNothingStarted('hovering');
    }

    // Positive control: the same instrument sees the runtime outside the dialog.
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
    await hoverPreview(page, 'beta');
    assert.ok(sqlite.length > 0, 'the instrument saw no runtime even outside the dialog');
  });
});
