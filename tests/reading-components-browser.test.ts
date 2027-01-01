/**
 * The reading components in a real Chromium under the shipped CSP.
 *
 * One generated site carries every new construct, one note carries none, and one
 * long note carries a code fence and headings. The gates cover: native
 * disclosure without script, the image dialog and its exclusions, the table
 * reader moving the real node and restoring it, sort and filter, the timeline
 * and formula cards across every theme preset, code copy, TOC tracking, the
 * script-disabled reading path, zero CSP violations, and zero feature requests
 * on a page that uses none of them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';
import type { BrowserContext, Page } from 'playwright';

import { THEME_PRESETS } from '../src/lib/themes.ts';
import { useBrowser } from './support/browser.ts';
import { cspViolations as violations, recordCspViolations, requestedPaths, useSite } from './support/markdown-browser.ts';
import { COMPONENTS_SITE } from './support/markdown-corpus.ts';

const LOCAL_ASSET = /^\/_assets\/[0-9a-f]{64}-diagram\.(?:png|webp)$/;

const site = useSite(COMPONENTS_SITE);
const chromium = useBrowser();
let context: BrowserContext;

async function componentPage(): Promise<Page> {
  const page = await context.newPage();
  await recordCspViolations(page);
  await page.route('https://cdn.example.test/**', (route) => route.abort());
  await page.goto(`${site.origin}/notes/components/`, { waitUntil: 'load' });
  return page;
}

/** One computed colour of `selector` under every theme preset. */
function colorAcrossThemes(page: Page, selector: string, property: 'borderLeftColor' | 'borderTopColor'): Promise<string[]> {
  return page.evaluate(
    ({ themes, query, side }) => {
      const element = document.querySelector(query);
      if (element === null) return [];
      return themes.map((theme) => {
        document.documentElement.dataset['theme'] = theme;
        return getComputedStyle(element)[side];
      });
    },
    { themes: [...THEME_PRESETS], query: selector, side: property },
  );
}

beforeAll(async () => {
  context = await chromium.get().newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
});

afterAll(async () => {
  await context?.close();
});

test('the component page runs with zero CSP violations and no inline style attribute', async () => {
  const page = await componentPage();
  await page.waitForSelector('.table-toolbar');
  await page.waitForSelector('.formula-copy');
  assert.deepEqual(await violations(page), []);

  assert.equal(
    await page.evaluate(() => document.querySelectorAll('[style]').length),
    0,
    'an element carries a style attribute',
  );
  assert.equal(await page.evaluate(() => document.documentElement.dataset['js']), 'on');

  const html = readFileSync(join(site.dist, 'notes', 'components', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\sstyle\s*=/, 'the built HTML carries a style attribute');
  await page.close();
});

test('collapsible callouts are native disclosures and print their body', async () => {
  const page = await componentPage();
  const collapsed = page.locator('details.callout-note');
  const expanded = page.locator('details.callout-tip');
  assert.equal(await collapsed.count(), 1);
  assert.equal(await expanded.count(), 1);
  assert.equal(await collapsed.evaluate((node) => (node as HTMLDetailsElement).open), false);
  assert.equal(await expanded.evaluate((node) => (node as HTMLDetailsElement).open), true);
  assert.equal(await collapsed.locator('summary').textContent(), 'Collapsed note');
  assert.match((await expanded.textContent()) ?? '', /Visible body text\./);

  await collapsed.locator('summary').click();
  assert.equal(await collapsed.evaluate((node) => (node as HTMLDetailsElement).open), true);
  await collapsed.evaluate((node) => {
    (node as HTMLDetailsElement).open = false;
  });

  await page.emulateMedia({ media: 'print' });
  const visibility = await collapsed.evaluate(
    (node) => getComputedStyle(node, '::details-content').contentVisibility,
  );
  assert.equal(visibility, 'visible', 'a collapsed callout hides its body on paper');
  await page.emulateMedia({ media: 'screen' });
  await page.close();
});

test('only standalone described images zoom, in a native dialog, with keyboard and print handling', async () => {
  const page = await componentPage();
  await page.waitForSelector('img[data-zoomable]');
  const marked = page.locator('img[data-zoomable]');
  assert.equal(await marked.count(), 2, 'expected the local and the external standalone image');

  const linked = page.locator('a img[data-zoomable]');
  assert.equal(await linked.count(), 0, 'a linked image became a zoom trigger');
  const empty = page.locator('img[alt=""][data-zoomable]');
  assert.equal(await empty.count(), 0, 'a decorative image became a zoom trigger');
  const inline = page.locator('p').filter({ hasText: 'Inline' }).locator('img[data-zoomable]');
  assert.equal(await inline.count(), 0, 'an inline image became a zoom trigger');

  const captions = await page.locator('figure.image-figure figcaption').allTextContents();
  assert.ok(captions.includes('Diagram caption') && captions.includes('Hosted caption'), captions.join(' | '));
  const figureImage = (alt: string) => page.locator(`figure.image-figure img[alt="${alt}"]`);
  assert.equal(await figureImage('A local diagram').count(), 1, 'the local Model B image is not a figure');
  assert.equal(await figureImage('Hosted image').count(), 1, 'the hosted Model A image is not a figure');
  assert.equal(
    await figureImage('Hosted image').getAttribute('src'),
    'https://cdn.example.test/_assets/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd-pic.webp',
  );

  const local = marked.first();
  assert.match((await local.getAttribute('src')) ?? '', LOCAL_ASSET);
  await local.click();
  const dialog = page.locator('dialog.image-zoom-dialog');
  assert.equal(await dialog.count(), 1);
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), true);
  assert.equal(
    await dialog.locator('img').evaluate((node) => (node as HTMLImageElement).alt),
    'A local diagram',
  );
  assert.equal(await dialog.locator('.image-zoom-caption').textContent(), 'Diagram caption');
  const source = new URL((await dialog.locator('img').getAttribute('src')) ?? 'http://invalid/').pathname;
  assert.match(source, LOCAL_ASSET);

  await page.keyboard.press('Escape');
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), false);
  assert.equal(await local.evaluate((node) => node === document.activeElement), true, 'focus did not return');

  await local.focus();
  await page.keyboard.press('Enter');
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), true);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), false);

  await local.focus();
  await page.keyboard.press('Space');
  assert.equal(
    await dialog.evaluate((node) => (node as HTMLDialogElement).open),
    true,
    'the Space key did not open the viewer',
  );
  await dialog.locator('.image-zoom-close').click();
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), false);

  await local.click();
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), false, 'beforeprint left the viewer open');

  const external = marked.nth(1);
  await external.click();
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), true);
  assert.equal(await dialog.locator('.image-zoom-caption').textContent(), 'Hosted caption');

  // The dialog's own padding is not the backdrop: a click there must leave the
  // viewer open, and only a point outside its box dismisses it.
  await dialog.click({ position: { x: 4, y: 4 } });
  assert.equal(
    await dialog.evaluate((node) => (node as HTMLDialogElement).open),
    true,
    'a click on the dialog padding closed the viewer',
  );
  await page.mouse.click(2, 2);
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), false, 'a backdrop click left the viewer open');
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('the table reader moves the real node, sorts, filters, and restores it', async () => {
  const page = await componentPage();
  await page.waitForSelector('.table-toolbar');
  const wrapper = page.locator('.table-scroll').first();
  const tableBefore = await wrapper.locator('> table').elementHandle();
  assert.ok(tableBefore !== null);

  const expand = wrapper.locator('.table-expand');
  await expand.click();
  const dialog = page.locator('dialog.table-dialog');
  await page.waitForFunction(() => document.querySelector<HTMLDialogElement>('dialog.table-dialog')?.open === true);
  assert.equal(await page.locator('.table-stand-in').count(), 1, 'the original position lost its placeholder');
  assert.equal(
    await dialog.locator('table').evaluate((node, before) => node === before, tableBefore),
    true,
    'the dialog received a clone rather than the real table',
  );

  const quantities = () =>
    page.$$eval('.table-dialog tbody tr', (rows) =>
      rows.map((row) => (row as HTMLTableRowElement).cells[1]?.textContent),
    );
  const qtyHeader = page.locator('.table-dialog th').nth(1);
  await qtyHeader.locator('.table-sort').click();
  assert.equal(await qtyHeader.getAttribute('aria-sort'), 'ascending');
  assert.deepEqual(await quantities(), ['2', '10', '30']);
  await qtyHeader.locator('.table-sort').click();
  assert.equal(await qtyHeader.getAttribute('aria-sort'), 'descending');
  assert.deepEqual(await quantities(), ['30', '10', '2']);
  await qtyHeader.locator('.table-sort').click();
  assert.equal(await qtyHeader.getAttribute('aria-sort'), 'none');
  assert.deepEqual(await quantities(), ['10', '2', '30']);

  const filter = dialog.locator('.table-filter');
  await filter.fill('alp');
  assert.equal(await dialog.locator('tbody tr:not([hidden])').count(), 1);
  assert.match((await dialog.locator('.table-status').textContent()) ?? '', /1 of 3 rows shown/);
  await filter.fill('');

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const wrapper = document.querySelector('.table-scroll');
    return wrapper?.querySelector(':scope > table') !== null;
  });
  assert.equal(await wrapper.locator('> table').count(), 1, 'the table did not return to its wrapper');
  assert.equal(await page.locator('.table-stand-in').count(), 0, 'the placeholder survived the restore');
  assert.equal(
    await page.locator('.table-expand').evaluate((node) => node === document.activeElement),
    true,
    'focus did not return to the expand control',
  );

  await page.locator('.table-expand').click();
  // The print snapshot is taken before the queued `close` event runs, so the
  // table has to be back in the article by the time `beforeprint` returns.
  const print = await page.evaluate(() => {
    window.dispatchEvent(new Event('beforeprint'));
    const dialog = document.querySelector<HTMLDialogElement>('dialog.table-dialog');
    const scroll = document.querySelector('.table-scroll');
    return {
      open: dialog === null ? null : dialog.open,
      tableInScroll: scroll !== null && scroll.querySelector(':scope > table') !== null,
      tableInDialog: dialog !== null && dialog.querySelector('table') !== null,
      standIn: document.querySelector('.table-stand-in') !== null,
    };
  });
  assert.equal(print.open, false, 'beforeprint left the table viewer open');
  assert.equal(print.tableInScroll, true, 'the table was not back in its wrapper inside the beforeprint dispatch');
  assert.equal(print.tableInDialog, false, 'the table stayed inside the dialog inside the beforeprint dispatch');
  assert.equal(print.standIn, false, 'the placeholder survived the beforeprint dispatch');
  assert.equal(await wrapper.locator('> table').count(), 1);

  await page.locator('.table-expand').click();
  assert.equal(
    await page.evaluate(() => document.querySelector<HTMLDialogElement>('dialog.table-dialog')?.open),
    true,
  );
  const box = await page.locator('dialog.table-dialog').boundingBox();
  assert.ok(box !== null, 'the table dialog has no box');
  await page.evaluate(
    ({ x, y }) => {
      document
        .querySelector<HTMLDialogElement>('dialog.table-dialog')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
    },
    { x: box.x + 2, y: box.y + 2 },
  );
  assert.equal(
    await page.evaluate(() => document.querySelector<HTMLDialogElement>('dialog.table-dialog')?.open),
    true,
    'a click inside the dialog box closed the reader',
  );
  await page.mouse.click(2, 2);
  assert.equal(await page.evaluate(() => document.querySelector<HTMLDialogElement>('dialog.table-dialog')?.open), false);
  await page.waitForFunction(() => {
    const wrapper = document.querySelector('.table-scroll');
    return wrapper?.querySelector(':scope > table') !== null && document.querySelector('.table-stand-in') === null;
  });
  assert.equal(await wrapper.locator('> table').count(), 1);

  assert.equal(await page.evaluate(() => document.querySelectorAll('[style]').length), 0);
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('the timeline is a readable ordered list in every theme', async () => {
  const page = await componentPage();
  assert.equal(await page.locator('.vertical-timeline-item').count(), 2);
  assert.equal(await page.locator('.vertical-timeline-date[datetime="2024-01-01"]').count(), 1);
  assert.match((await page.locator('.vertical-timeline-tag').textContent()) ?? '', /milestone/);

  const borders = await colorAcrossThemes(page, '.vertical-timeline', 'borderLeftColor');
  assert.equal(borders.length, THEME_PRESETS.length);
  for (const color of borders) assert.notEqual(color, 'rgba(0, 0, 0, 0)', 'a theme renders no timeline rule');
  assert.ok(new Set(borders).size > 1, 'the timeline ignores the theme tokens');
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('formula cards carry build-time MathML and copy their TeX', async () => {
  const page = await componentPage();
  await page.waitForSelector('.formula-copy');
  assert.equal(await page.locator('.formula-card').count(), 2);
  assert.equal(await page.locator('.formula-card[data-formula-kind="math"] math[data-pagefind-ignore]').count(), 1);
  assert.equal(await page.locator('.formula-card[data-formula-kind="chem"] math[data-pagefind-ignore]').count(), 1);
  assert.match((await page.locator('.formula-card-header').first().textContent()) ?? '', /Euler\(1\)/);

  const tex = await page.locator('.formula-card').first().getAttribute('data-formula-tex');
  assert.equal(tex, String.raw`e^{i\pi}+1=0`);
  await page.locator('.formula-copy').first().click();
  await page.waitForFunction(() => document.querySelector('.formula-copy')?.textContent === 'Copied');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), tex);

  const borders = await colorAcrossThemes(page, '.formula-card', 'borderTopColor');
  assert.equal(borders.length, THEME_PRESETS.length);
  assert.ok(new Set(borders).size > 1, 'the formula card ignores the theme tokens');
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('with scripting disabled the components stay readable and no dead control appears', async () => {
  const noScript = await chromium.get().newContext({ javaScriptEnabled: false });
  const page = await noScript.newPage();
  await page.goto(`${site.origin}/notes/components/`, { waitUntil: 'load' });

  assert.equal(await page.locator('details.callout').count(), 2);
  assert.match((await page.locator('details.callout-note').textContent()) ?? '', /Hidden body text\./);
  assert.equal(await page.locator('.table-toolbar').count(), 0);
  assert.equal(await page.locator('.formula-copy').count(), 0);
  assert.equal(await page.locator('dialog.table-dialog, dialog.image-zoom-dialog').count(), 0);
  assert.equal(await page.locator('img[role="button"]').count(), 0);
  assert.equal(await page.locator('.table-scroll > table').count(), 1);
  assert.equal(await page.locator('.vertical-timeline-item').count(), 2);
  assert.equal(await page.locator('.formula-card math').count(), 2);
  assert.notEqual(await page.locator('.table-scroll > table').boundingBox(), null);
  await noScript.close();
});

test('a note with no components requests no feature script or stylesheet', async () => {
  const page = await context.newPage();
  await recordCspViolations(page);
  const requested: string[] = [];
  page.on('request', (request) => requested.push(new URL(request.url()).pathname));
  await page.goto(`${site.origin}/notes/plain/`, { waitUntil: 'load' });
  await page.waitForLoadState('networkidle');

  const features = requested.filter((path) =>
    /(?:zoom|image-zoom|table|timeline|formula|code-copy|toc-active)/.test(path),
  );
  assert.deepEqual(features, [], `a plain note requested feature assets: ${features.join(', ')}`);
  const html = readFileSync(join(site.dist, 'notes', 'plain', 'index.html'), 'utf8');
  for (const attribute of ['data-image-zoom', 'data-table-enhance', 'data-formula-copy']) {
    assert.ok(!html.includes(attribute), `a plain note carries ${attribute}`);
  }
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('a component page requests its exact feature assets and GFM tables are enhanced too', async () => {
  const page = await context.newPage();
  const requested = requestedPaths(page);
  await page.route('https://cdn.example.test/**', (route) => route.abort());
  await page.goto(`${site.origin}/notes/components/`, { waitUntil: 'load' });
  await page.waitForSelector('.table-toolbar');
  await page.waitForSelector('.formula-copy');
  await page.waitForSelector('img[data-zoomable]');

  for (const name of ['zoom', 'table', 'timeline', 'formula']) {
    assert.ok(
      requested.some((path) => new RegExp(`/${name}\\.[\\w-]+\\.css$`).test(path)),
      `the component page did not request ${name}.css`,
    );
  }
  for (const name of ['image-zoom', 'table-enhance', 'formula-copy']) {
    assert.ok(
      requested.some((path) => path.includes(`/${name}.`)),
      `the component page did not request ${name}`,
    );
  }

  const gfm = await context.newPage();
  const gfmRequests: string[] = [];
  gfm.on('request', (request) => gfmRequests.push(new URL(request.url()).pathname));
  await gfm.goto(`${site.origin}/notes/gfm-table/`, { waitUntil: 'load' });
  await gfm.waitForSelector('.table-toolbar');
  assert.equal(await gfm.locator('.table-scroll > table').count(), 1);

  const sortButtons = gfm.locator('.table-scroll th .table-sort');
  assert.equal(await gfm.locator('.table-scroll th .table-sort strong').count(), 1, 'the header lost its bold markup');
  assert.equal(await gfm.locator('.table-scroll th .table-sort code').count(), 1, 'the header lost its code markup');
  assert.equal(await sortButtons.first().getAttribute('aria-label'), 'Sort by key');
  const articleAlign = await sortButtons.evaluateAll((nodes) =>
    nodes.map((node) => getComputedStyle(node).textAlign),
  );
  assert.deepEqual(articleAlign, ['left', 'right'], 'column alignment was lost in the article');

  await gfm.locator('.table-expand').click();
  await gfm.waitForFunction(() => document.querySelector<HTMLDialogElement>('dialog.table-dialog')?.open === true);
  const readerAlign = await gfm
    .locator('dialog.table-dialog th .table-sort')
    .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).textAlign));
  assert.deepEqual(readerAlign, ['left', 'right'], 'column alignment was lost in the reader');
  await gfm.keyboard.press('Escape');
  assert.ok(gfmRequests.some((path) => path.includes('/table-enhance.')), 'the page requested no table module');
  await gfm.close();
  await page.close();
});

test('a table with no body rows keeps the plain readable surface', async () => {
  const page = await context.newPage();
  const requested: string[] = [];
  page.on('request', (request) => requested.push(new URL(request.url()).pathname));
  await page.goto(`${site.origin}/notes/header-only/`, { waitUntil: 'networkidle' });
  assert.ok(
    requested.some((path) => path.includes('/table-enhance.')),
    'the page never requested the table module, so the absence below would prove nothing',
  );

  assert.equal(await page.locator('.table-scroll > table').count(), 1);
  assert.equal(await page.locator('dialog.table-dialog').count(), 0, 'a header-only table created a dead dialog');
  assert.equal(await page.locator('.table-sort').count(), 0, 'a header-only table gained a sort control');
  assert.equal(await page.locator('.table-filter').count(), 0, 'a header-only table gained a filter');
  assert.equal(await page.locator('.table-expand').count(), 0, 'a header-only table gained an expand control');
  await page.close();
});

test('a zh-CN note carries its own control labels', async () => {
  const page = await context.newPage();
  await recordCspViolations(page);
  await page.goto(`${site.origin}/notes/zh/`, { waitUntil: 'load' });
  await page.waitForSelector('img[data-zoomable]');
  await page.waitForSelector('.table-toolbar');
  await page.waitForSelector('.formula-copy');

  assert.equal(await page.locator('img[data-zoomable]').getAttribute('aria-label'), '放大图片：本地图');
  assert.equal(await page.locator('details.callout-warning summary').textContent(), '警告');
  assert.equal(await page.locator('.table-expand').textContent(), '展开表格');
  assert.equal(await page.locator('.table-filter').getAttribute('aria-label'), '筛选行');
  assert.equal(await page.locator('.formula-copy').textContent(), '复制 TeX');

  await page.locator('.table-expand').click();
  await page.waitForFunction(() => document.querySelector<HTMLDialogElement>('dialog.table-dialog')?.open === true);
  assert.equal(await page.locator('dialog.table-dialog').getAttribute('aria-label'), '已展开的表格');
  assert.equal(await page.locator('dialog.table-dialog .table-close').textContent(), '关闭表格');
  const sortLabel = await page.locator('dialog.table-dialog th .table-sort').first().getAttribute('aria-label');
  assert.equal(sortLabel, '按 name 排序');
  await page.locator('dialog.table-dialog .table-sort').first().click();
  assert.equal(await page.locator('dialog.table-dialog .table-status').textContent(), '显示 2 / 2 行');
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('a code fence gains a working copy control only with scripting', async () => {
  const page = await context.newPage();
  await page.addInitScript(() => {
    const state = window as typeof window & { __copiedCode?: string; __copyFails?: boolean };
    state.__copyFails = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (state.__copyFails) {
            state.__copyFails = false;
            throw new Error('simulated clipboard denial');
          }
          state.__copiedCode = text;
        },
      },
    });
  });
  const requested = requestedPaths(page);
  await page.goto(`${site.origin}/notes/guide/`, { waitUntil: 'load' });
  const button = page.locator('.code-copy');
  await button.waitFor();
  assert.equal(await button.count(), 1);
  assert.ok(requested.some((path) => path.includes('/code-copy.')), 'the module name no longer identifies the request');
  assert.notEqual(
    await button.evaluate((node) => getComputedStyle(node).borderTopStyle + getComputedStyle(node).display),
    'outsetinline-block',
    'the inserted control carries no site styling',
  );
  const expected = await page.locator('.code-block > pre > code').textContent();
  const labels = {
    copied: await page.getAttribute('.prose', 'data-code-copied'),
    failed: await page.getAttribute('.prose', 'data-code-copy-failed'),
  };
  for (const outcome of ['failed', 'copied'] as const) {
    const label = labels[outcome];
    assert.ok(label !== null && label !== '');
    await button.click();
    await page.waitForFunction((text) => document.querySelector('.code-copy')?.textContent === text, label);
    assert.equal(await page.textContent('.code-block [role="status"]'), label);
  }
  assert.equal(
    await page.evaluate(() => (window as typeof window & { __copiedCode?: string }).__copiedCode),
    expected,
  );
  await page.close();

  const noScript = await chromium.get().newContext({ javaScriptEnabled: false });
  const staticPage = await noScript.newPage();
  await staticPage.goto(`${site.origin}/notes/guide/`, { waitUntil: 'load' });
  assert.equal(await staticPage.locator('.code-block').count(), 1);
  assert.equal(await staticPage.locator('.code-copy').count(), 0);
  await noScript.close();
});

test('the TOC marks exactly the section crossing the reading offset, and moves with it', async () => {
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${site.origin}/notes/guide/`, { waitUntil: 'load' });
  const links = page.locator('.toc a[href^="#"]');
  assert.ok((await links.count()) > 2, 'the fixture page has too few TOC entries to track scrolling');
  const current = page.locator('.toc a[aria-current="location"]');
  await current.waitFor({ state: 'attached' });
  const idle = await links.nth(2).evaluate((node) => getComputedStyle(node).fontWeight);
  // Two targets in turn: the second proves the marker is removed from the first.
  for (const index of [2, 3]) {
    const target = links.nth(index);
    const hash = (await target.getAttribute('href'))!;
    await target.click();
    await page.waitForFunction(
      (href) => document.querySelector(`.toc a[href="${href}"]`)?.getAttribute('aria-current') === 'location',
      hash,
    );
    assert.equal(await current.count(), 1);
    const position = await page.evaluate((id) => {
      const heading = document.getElementById(id)!;
      const padding = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
      return { top: heading.getBoundingClientRect().top, padding };
    }, decodeURIComponent(hash.slice(1)));
    assert.ok(Math.abs(position.top - position.padding) <= 2);
    assert.notEqual(await target.evaluate((node) => getComputedStyle(node).fontWeight), idle, 'the current entry is not styled');
  }
  await page.close();
});
