/**
 * The reading components in a real Chromium under the shipped CSP.
 *
 * One generated site carries every new construct, and one note carries none.
 * The gates cover: native disclosure without script, the image dialog and its
 * exclusions, the table reader moving the real node and restoring it, sort and
 * filter, the timeline across all seven themes, formula cards and the copy
 * control, the script-disabled reading path, zero CSP violations, and zero
 * feature requests on a page that uses none of them.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';

import { buildSiteWithMedia, removeWorkspace, serveDist, type BuiltSite, type ServedSite } from './support/browser-site.ts';
import { PNG_UNICODE } from './support/media.ts';

const COMPONENTS = [
  '# Components',
  '',
  '> [!note]- Collapsed note',
  '> Hidden body text.',
  '>',
  '> - nested item',
  '',
  '> [!tip]+ Expanded tip',
  '> Visible body text.',
  '',
  '![A local diagram](assets/diagram.png "Diagram caption")',
  '',
  '![Hosted image](https://cdn.example.test/_assets/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd-pic.webp "Hosted caption")',
  '',
  'Inline ![inline](assets/diagram.png) image.',
  '',
  '[![linked](assets/diagram.png)](https://example.test/)',
  '',
  '![](assets/diagram.png)',
  '',
  '```csv',
  'name,qty,note',
  'Beta,10,second',
  'Alpha,2,first',
  'Gamma,30,third',
  '```',
  '',
  '```timeline',
  '- date: 2024-01-01',
  '  title: Founded',
  '  description: The first note.',
  '  tag: milestone',
  '- 2024-02: Launched',
  '```',
  '',
  '```math title="Euler" label="(1)"',
  'e^{i\\pi}+1=0',
  '```',
  '',
  '```chem',
  '2H2 + O2 -> 2H2O',
  '```',
  '',
].join('\n');

const CORPUS = {
  'components.md': COMPONENTS,
  'plain.md': '# Plain\n\nOnly prose here, no components.\n',
  'gfm-table.md': '# GFM table\n\n| **key** | `value` |\n| :--- | ---: |\n| b | 2 |\n| a | 1 |\n',
  'header-only.md': '# Header only\n\n| key | value |\n| --- | --- |\n',
  'zh.md': [
    '---',
    'language: zh-CN',
    '---',
    '',
    '# 中文组件',
    '',
    '> [!warning]-',
    '> 正文。',
    '',
    '```csv',
    'name,qty',
    '甲,1',
    '乙,2',
    '```',
    '',
    '```math title="欧拉" label="(1)"',
    'e^{i\\pi}+1=0',
    '```',
    '',
    '![本地图](assets/diagram.png "图注")',
    '',
  ].join('\n'),
};

let built: BuiltSite;
let server: ServedSite;
let browser: Browser;
let context: BrowserContext;

function violations(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { __violations: string[] }).__violations ?? [],
  );
}

async function componentPage(): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(() => {
    const state = window as unknown as { __violations: string[] };
    state.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      state.__violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
  await page.route('https://cdn.example.test/**', (route) => route.abort());
  await page.goto(`${server.origin}/notes/components/`, { waitUntil: 'load' });
  return page;
}

beforeAll(async () => {
  built = buildSiteWithMedia(CORPUS, { 'assets/diagram.png': PNG_UNICODE });
  server = await serveDist(built.dist);
  const { chromium } = await import('playwright');
  browser = await chromium.launch();
  context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
}, 240_000);

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await server?.close();
  if (built !== undefined) removeWorkspace(built.workspace);
}, 240_000);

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

  const html = readFileSync(join(built.dist, 'notes', 'components', 'index.html'), 'utf8');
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

  const local = marked.first();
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
  assert.match(source, /^\/_assets\/[0-9a-f]{64}-diagram\.(?:png|webp)$/);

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

test('a note mixes a local Model B image and a hosted Model A image as zoomable figures', async () => {
  const page = await componentPage();
  await page.waitForSelector('img[data-zoomable]');
  const captions = await page.locator('figure.image-figure figcaption').allTextContents();
  assert.ok(captions.includes('Diagram caption'), captions.join(' | '));
  assert.ok(captions.includes('Hosted caption'), captions.join(' | '));

  const local = page.locator('figure.image-figure img[alt="A local diagram"]');
  const remote = page.locator('figure.image-figure img[alt="Hosted image"]');
  assert.equal(await local.count(), 1, 'the local Model B image is not a figure');
  assert.equal(await remote.count(), 1, 'the hosted Model A image is not a figure');
  assert.match((await local.getAttribute('src')) ?? '', /^\/_assets\/[0-9a-f]{64}-diagram\.(?:png|webp)$/);
  assert.equal(
    await remote.getAttribute('src'),
    'https://cdn.example.test/_assets/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd-pic.webp',
  );

  const dialog = page.locator('dialog.image-zoom-dialog');
  await remote.click();
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), true);
  assert.equal(await dialog.locator('.image-zoom-caption').textContent(), 'Hosted caption');
  await page.keyboard.press('Escape');
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), false);

  await local.focus();
  await page.keyboard.press('Enter');
  assert.equal(await dialog.evaluate((node) => (node as HTMLDialogElement).open), true);
  assert.equal(await dialog.locator('.image-zoom-caption').textContent(), 'Diagram caption');
  await page.keyboard.press('Escape');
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

  const borders = await page.evaluate(() => {
    const list = document.querySelector('.vertical-timeline');
    if (list === null) return [];
    const themes = ['garden', 'songban', 'cyanotype', 'zettel', 'marginalia', 'instrument', 'interchange'];
    const colors: string[] = [];
    for (const theme of themes) {
      document.documentElement.dataset['theme'] = theme;
      colors.push(getComputedStyle(list).borderLeftColor);
    }
    document.documentElement.dataset['theme'] = 'garden';
    return colors;
  });
  assert.equal(borders.length, 7);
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

  const borders = await page.evaluate(() => {
    const card = document.querySelector('.formula-card');
    if (card === null) return [];
    const themes = ['garden', 'songban', 'cyanotype', 'zettel', 'marginalia', 'instrument', 'interchange'];
    const colors: string[] = [];
    for (const theme of themes) {
      document.documentElement.dataset['theme'] = theme;
      colors.push(getComputedStyle(card).borderTopColor);
    }
    document.documentElement.dataset['theme'] = 'garden';
    return colors;
  });
  assert.equal(borders.length, 7);
  assert.ok(new Set(borders).size > 1, 'the formula card ignores the theme tokens');
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('with scripting disabled the components stay readable and no dead control appears', async () => {
  const noScript = await browser.newContext({ javaScriptEnabled: false });
  const page = await noScript.newPage();
  await page.goto(`${server.origin}/notes/components/`, { waitUntil: 'load' });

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
  const requested: string[] = [];
  page.on('request', (request) => requested.push(new URL(request.url()).pathname));
  await page.goto(`${server.origin}/notes/plain/`, { waitUntil: 'load' });
  await page.waitForLoadState('networkidle');

  const features = requested.filter((path) =>
    /(?:zoom|image-zoom|table|timeline|formula)/.test(path),
  );
  assert.deepEqual(features, [], `a plain note requested feature assets: ${features.join(', ')}`);
  const html = readFileSync(join(built.dist, 'notes', 'plain', 'index.html'), 'utf8');
  for (const attribute of ['data-image-zoom', 'data-table-enhance', 'data-formula-copy']) {
    assert.ok(!html.includes(attribute), `a plain note carries ${attribute}`);
  }
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('a component page requests its exact feature assets and GFM tables are enhanced too', async () => {
  const page = await componentPage();
  const requested: string[] = [];
  page.on('request', (request) => requested.push(new URL(request.url()).pathname));
  await page.reload({ waitUntil: 'load' });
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
  await gfm.goto(`${server.origin}/notes/gfm-table/`, { waitUntil: 'load' });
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
  await page.goto(`${server.origin}/notes/header-only/`, { waitUntil: 'networkidle' });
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
  await page.goto(`${server.origin}/notes/zh/`, { waitUntil: 'load' });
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

test('non-Pagefind CSS stays inside the 40 KB gzip budget and each feature sheet is separate', () => {
  const stylesheets: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.css') && !name.includes('pagefind')) stylesheets.push(path);
    }
  };
  walk(join(built.dist, '_astro'));

  const sizes = stylesheets.map((file) => [file, gzipSync(readFileSync(file)).length] as const);
  const total = sizes.reduce((sum, [, bytes]) => sum + bytes, 0);
  assert.ok(total < 40 * 1024, `built CSS is ${total} bytes gzipped, over the 40 KB budget`);
  for (const name of ['zoom', 'table', 'timeline', 'formula']) {
    assert.ok(
      sizes.some(([file]) => new RegExp(`^${name}\\.[\\w-]+\\.css$`).test(basename(file))),
      `${name}.css is not a separate emitted sheet`,
    );
  }
});
