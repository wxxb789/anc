/**
 * Cards, inline graphs and maps in a real Chromium under the shipped CSP.
 *
 * Two generated sites: one that configured no tile source, and one that did.
 * The first proves zero external tile requests and zero SQLite bytes before an
 * explicit graph action. The second proves the opt-in layer renders beneath the
 * vector features with visible attribution, and that a failed tile leaves the
 * vector map legible.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';
import type { BrowserContext, Page } from 'playwright';

import { MAX_TILES } from '../src/lib/tile-grid.ts';
import { WORKER_CHUNK_PATTERN, sqliteAssetRequests } from './support/browser-site.ts';
import { useBrowser } from './support/browser.ts';
import { cspViolations as violations, recordCspViolations, requestedPaths, useSites } from './support/markdown-browser.ts';
import { PNG_UNICODE } from './support/media.ts';

const CARD_BLOCK = [
  '```cards',
  '- beta',
  '- [[Missing Note|Written Label]]',
  '- https://example.org/a',
  '```',
].join('\n');

const GRAPH_BLOCK = ['```graph', 'center: alpha', '```'].join('\n');

const MAP_BLOCK = [
  '```map',
  'title: Sketch',
  'markers:',
  '  - name: One',
  '    lat: 10',
  '    lon: 20',
  '    description: Stream gauge',
  'lines:',
  '  - name: Road',
  '    points: [[0, 0], [5, 5]]',
  'areas:',
  '  - name: Yard',
  '    points: [[0, 0], [4, 0], [4, 4]]',
  '```',
].join('\n');

const GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Region' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
          [[2, 2], [2, 4], [4, 4], [4, 2], [2, 2]],
        ],
      },
    },
    { type: 'Feature', properties: { name: 'Route' }, geometry: { type: 'LineString', coordinates: [[0, 0], [5, 5]] } },
    { type: 'Feature', properties: { name: 'Pin' }, geometry: { type: 'Point', coordinates: [3, 4] } },
  ],
});

const CORPUS: Record<string, string> = {
  'alpha.md': [
    '---',
    'title: Alpha Note',
    'tags: [shared]',
    '---',
    '',
    '# Alpha Note',
    '',
    'Alpha links [[beta]].',
    '',
    CARD_BLOCK,
    '',
    GRAPH_BLOCK,
    '',
  ].join('\n'),
  'beta.md': [
    '---',
    'title: Beta Note',
    'language: zh-CN',
    'tags: [shared]',
    '---',
    '',
    '# Beta Note',
    '',
    'Beta excerpt.',
    '',
    'Beta links [[alpha]].',
    '',
  ].join('\n'),
  'links.md': [
    '# Links',
    '',
    '```graph',
    'tag: shared',
    '```',
    '',
    '```graph',
    'notes:',
    '  - alpha',
    '  - beta',
    '  - withheld-note',
    '```',
    '',
  ].join('\n'),
  'maps.md': ['# Maps', '', `\`\`\`geojson\n${GEOJSON}\n\`\`\``, '', MAP_BLOCK, ''].join('\n'),
  'plain.md': '# Plain\n\nOnly prose here, no cards, graph, or map.\n',
};

const { 'publish.config.yaml': TILE_CONFIG, ...TILED_NOTES } = {
  ...CORPUS,
  'publish.config.yaml': [
    'title: Tiles',
    'map:',
    '  tiles: "https://tile.example.test/{z}/{x}/{y}.png"',
    '  attribution: "© Example Map Contributors"',
    '',
  ].join('\n'),
  'maps.md': ['# Maps', '', '```map', 'title: Tiled', 'tiles: true', 'markers:', '  - name: One', '    lat: 10', '    lon: 20', '```', ''].join('\n'),
  'tall.md': ['# Tall', '', '```geojson', '{"type":"LineString","coordinates":[[0,-80],[0,80]]}', '```', ''].join('\n'),
};

const [plain, tiled] = useSites({ files: CORPUS }, { files: TILED_NOTES, config: TILE_CONFIG });
const chromium = useBrowser();
let context: BrowserContext;

beforeAll(async () => {
  context = await chromium.get().newContext();
});

afterAll(async () => {
  await context?.close();
});

async function prepare(page: Page, origin: string, path: string): Promise<void> {
  await recordCspViolations(page);
  await page.goto(`${origin}${path}`, { waitUntil: 'load' });
}

/** A page of the tiled site in its own context, with the tile host answered by `tile`. */
async function withTiles(path: string, tile: 'serve' | 'abort', body: (page: Page) => Promise<void>): Promise<void> {
  const tiledContext = await chromium.get().newContext();
  await tiledContext.route('https://tile.example.test/**', (route) =>
    tile === 'abort'
      ? route.abort()
      : route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(PNG_UNICODE) }),
  );
  try {
    const page = await tiledContext.newPage();
    const failed = tile === 'abort' ? page.waitForEvent('requestfailed') : undefined;
    await prepare(page, tiled.origin, path);
    await failed;
    await body(page);
  } finally {
    await tiledContext.close();
  }
}

/** Every tile is an SVG image with a drawn box. */
function tilesPainted(page: Page): Promise<boolean> {
  return page.evaluate(() =>
    [...document.querySelectorAll('.map-tiles image')].every((image) => {
      const rect = image.getBoundingClientRect();
      return image.namespaceURI === 'http://www.w3.org/2000/svg' && rect.width > 0 && rect.height > 0;
    }),
  );
}

test('cards render published metadata, a private fallback, and an external link', async () => {
  const page = await context.newPage();
  await prepare(page, plain.origin, '/notes/alpha/');
  const cards = page.locator('.note-cards .note-card');
  assert.equal(await cards.count(), 3);
  assert.equal(await page.locator('.note-card-title a').nth(0).textContent(), 'Beta Note');
  assert.match((await cards.nth(0).textContent()) ?? '', /Beta excerpt/);
  assert.match((await cards.nth(0).textContent()) ?? '', /1 backlink/);
  assert.match((await cards.nth(0).getAttribute('lang')) ?? '', /zh-CN/);
  assert.equal(await page.locator('.note-card-private a').getAttribute('href'), '/private/');
  assert.equal(await page.locator('.note-card-private a').textContent(), 'Written Label');
  assert.doesNotMatch((await page.locator('.note-card-private').textContent()) ?? '', /Hidden Note/);
  assert.equal(await page.locator('.note-card-external a').getAttribute('href'), 'https://example.org/a');
  assert.deepEqual(await violations(page), []);
  assert.equal(await page.evaluate(() => document.querySelectorAll('[style]').length), 0);
  await page.close();
});

test('the inline graph is complete without script and requests no SQLite bytes before intent', async () => {
  const page = await context.newPage();
  const sqlite = sqliteAssetRequests(page);
  await prepare(page, plain.origin, '/notes/alpha/');
  assert.equal(await page.locator('.inline-graph .graph-nodes a').count(), 2);
  assert.equal(await page.locator('.inline-graph .graph-table tbody tr').count(), 2);
  assert.deepEqual(sqlite, [], 'an ordinary load started the snapshot Worker');

  await page.locator('.inline-graph [data-graph-activate]').click();
  await page.waitForFunction(() => {
    const status = document.querySelector('.inline-graph .graph-status');
    return status !== null && (status.textContent ?? '').trim() !== '';
  });
  assert.ok(sqlite.length > 0, 'the explicit graph action requested no snapshot bytes');
  const workerRequests = sqlite.filter((url) => WORKER_CHUNK_PATTERN.test(url));
  assert.equal(workerRequests.length, 1, 'the inline graph created more than one Worker');

  await page.locator('section[data-graph-region="note-graph"] [data-graph-activate]').click();
  await page.waitForFunction(() => {
    const status = document.querySelector('section[data-graph-region="note-graph"] [data-graph-status]');
    return status !== null && (status.textContent ?? '').trim() !== '';
  });
  assert.equal(
    sqlite.filter((url) => WORKER_CHUNK_PATTERN.test(url)).length,
    1,
    'the bottom graph created a second Worker instead of sharing the first',
  );
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('a tag inline graph explores live, re-centers, and resets while notes stays curated', async () => {
  const page = await context.newPage();
  await prepare(page, plain.origin, '/notes/links/');
  const figures = page.locator('figure.inline-graph');
  const tagFigure = figures.nth(0);
  const notesFigure = figures.nth(1);

  assert.equal(await notesFigure.locator('[data-graph-controls]').count(), 0, 'a notes graph grew a control');
  assert.equal(await notesFigure.locator('[data-graph-activate]').count(), 0);
  assert.equal(await notesFigure.locator('.graph-table tbody tr').count(), 2);
  const curated = (await notesFigure.textContent()) ?? '';
  assert.match(curated, /Alpha Note/);
  assert.match(curated, /Beta Note/);
  assert.doesNotMatch(curated, /withheld-note/);
  const induced = (await tagFigure.textContent()) ?? '';
  assert.match(induced, /Alpha Note/);
  assert.match(induced, /Beta Note/);
  assert.doesNotMatch(induced, /\[\[/);
  assert.equal(await figures.count(), 2);
  assert.equal(await page.locator('figure.inline-graph svg').count(), 2);
  const ids = await page.evaluate(() =>
    [...document.querySelectorAll('figure.inline-graph [id]')].map((element) => element.id),
  );
  assert.equal(new Set(ids).size, ids.length, 'inline graph markers reuse an id');

  const controls = tagFigure.locator('[data-graph-controls]');
  const loading = (await controls.getAttribute('data-graph-loading')) ?? '';
  const status = tagFigure.locator('.graph-status');
  await tagFigure.locator('[data-graph-activate]').click();
  await page.waitForFunction((loadingText) => {
    const element = document.querySelector('figure.inline-graph .graph-status');
    const text = element instanceof HTMLElement ? (element.textContent ?? '').trim() : '';
    return text !== '' && text !== loadingText;
  }, loading);
  const filtered = ((await status.textContent()) ?? '').trim();
  assert.ok(filtered !== '', 'activation announced nothing');
  assert.equal(await tagFigure.locator('.graph-table tbody [data-graph-recenter]').count(), 2);

  await tagFigure.locator('details.graph-table > summary').click();
  await tagFigure.locator('.graph-table tbody [data-graph-recenter]').first().click();
  await page.waitForFunction(
    ({ loadingText, previous }) => {
      const element = document.querySelector('figure.inline-graph .graph-status');
      const text = element instanceof HTMLElement ? (element.textContent ?? '').trim() : '';
      return text !== '' && text !== loadingText && text !== previous;
    },
    { loadingText: loading, previous: filtered },
  );
  const recentered = ((await status.textContent()) ?? '').trim();
  assert.notEqual(recentered, filtered, 'a re-center did not redraw the graph');

  await tagFigure.locator('[data-graph-reset-control]').click();
  await page.waitForFunction((previous) => {
    const element = document.querySelector('figure.inline-graph .graph-status');
    const text = element instanceof HTMLElement ? (element.textContent ?? '').trim() : '';
    return text === previous;
  }, filtered);
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('an inline graph or map page requests no table stylesheet or enhancer', async () => {
  for (const path of ['/notes/links/', '/notes/maps/']) {
    const page = await context.newPage();
    const requested = requestedPaths(page);
    await prepare(page, plain.origin, path);
    assert.ok(requested.length > 0, `${path} logged no request`);
    for (const asset of requested) {
      assert.doesNotMatch(asset, /\/table[.-]/, `${path} requested ${asset}`);
    }
    assert.equal(await page.locator('[data-table-enhance]').count(), 0, `${path} claimed the table capability`);
    assert.equal(await page.locator('div.table-scroll').count(), 0, `${path} wrapped a disclosure table`);
    await page.close();
  }
});

test('maps are static vector SVG with an equivalent table and no external request', async () => {
  const page = await context.newPage();
  const external: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith('http') && !url.startsWith(plain.origin)) external.push(url);
  });
  await prepare(page, plain.origin, '/notes/maps/');
  assert.equal(await page.locator('figure.geo-map svg .map-feature').count(), 6);
  assert.equal(await page.locator('figure.geo-map').first().locator('details.map-features tbody tr').count(), 3);
  assert.equal(await page.locator('figure.geo-map').nth(1).locator('details.map-features tbody tr').count(), 3);
  assert.equal(await page.locator('.map-tiles').count(), 0, 'an unconfigured site created a tile layer');
  assert.deepEqual(external, [], 'an unconfigured map requested an external resource');
  assert.equal(await page.evaluate(() => document.querySelectorAll('[style]').length), 0);
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('map pan, zoom, reset and feature inspection use geometry attributes only', async () => {
  const page = await context.newPage();
  await prepare(page, plain.origin, '/notes/maps/');
  const svg = page.locator('figure.geo-map').first().locator('svg.map-svg');
  const initial = await svg.getAttribute('viewBox');
  await page.locator('figure.geo-map').first().locator('.map-control-zoom-in').click();
  const zoomed = await svg.getAttribute('viewBox');
  assert.notEqual(zoomed, initial, 'zoom-in did not change the viewBox');

  await page.locator('figure.geo-map').first().locator('.map-canvas').focus();
  await page.keyboard.press('ArrowRight');
  const panned = await svg.getAttribute('viewBox');
  assert.notEqual(panned, zoomed, 'a keyboard arrow did not pan the map');
  const canvas = page.locator('figure.geo-map').first().locator('.map-canvas');
  const box = await canvas.boundingBox();
  assert.ok(box !== null, 'the map canvas has no layout box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  assert.equal(
    await canvas.evaluate((element) => element.classList.contains('is-panning')),
    false,
    'pointerdown started a pan before the pointer moved',
  );
  await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2 + 2);
  assert.equal(await svg.getAttribute('viewBox'), panned, 'a sub-threshold move panned the map');
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 20);
  assert.equal(
    await canvas.evaluate((element) => element.classList.contains('is-panning')),
    true,
    'crossing the drag threshold did not start a pan',
  );
  const dragged = await svg.getAttribute('viewBox');
  assert.notEqual(dragged, panned, 'a pointer drag did not pan the map');
  await page.mouse.up();
  assert.equal(
    await canvas.evaluate((element) => element.classList.contains('is-panning')),
    false,
    'pointerup did not end the pan',
  );
  await page.locator('figure.geo-map').first().locator('.map-control-reset').click();
  assert.equal(await svg.getAttribute('viewBox'), initial, 'reset did not restore the initial framing');

  await page.locator('figure.geo-map').first().locator('.map-feature').first().focus();
  const status = await page.locator('figure.geo-map').first().locator('.map-status').textContent();
  assert.ok((status ?? '').trim() !== '', 'focusing a feature announced nothing');
  assert.equal(await page.evaluate(() => document.querySelectorAll('[style]').length), 0);
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('a map feature click keeps its target, takes focus, and announces its description', async () => {
  const page = await context.newPage();
  await prepare(page, plain.origin, '/notes/maps/');
  const figure = page.locator('figure.geo-map').nth(1);
  const status = figure.locator('.map-status');
  assert.equal((await status.textContent()) ?? '', '');
  await figure.locator('.map-feature circle').first().click();
  const announced = (await status.textContent()) ?? '';
  assert.match(announced, /One/, 'the clicked feature was not announced');
  assert.match(announced, /Stream gauge/, 'the feature description was not announced');
  assert.equal(
    await page.evaluate(
      () => document.activeElement instanceof Element && document.activeElement.closest('.map-feature') !== null,
    ),
    true,
    'the click did not move focus to the feature',
  );
  assert.equal(await page.evaluate(() => document.querySelectorAll('[style]').length), 0);
  assert.deepEqual(await violations(page), []);
  await page.close();
});

test('the configured tile layer sits beneath the vector features with visible attribution', async () => {
  await withTiles('/notes/maps/', 'serve', async (page) => {
    await page.waitForFunction(() => document.querySelectorAll('.map-tiles image').length > 0);
    const attribution = await page.locator('.map-attribution').textContent();
    assert.match(attribution ?? '', /Example Map Contributors/);
    const order = await page.evaluate(() => {
      const svg = document.querySelector('svg.map-svg');
      const background = svg?.querySelector('.map-background');
      const tiles = svg?.querySelector('.map-tiles');
      const graticule = svg?.querySelector('.map-graticule');
      const feature = svg?.querySelector('.map-feature');
      if (!background || !tiles || !graticule || !feature) return false;
      const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      return follows(background, tiles) && follows(tiles, graticule) && follows(tiles, feature);
    });
    assert.equal(order, true, 'the tile layer is not beneath the vector features');
    assert.equal(await tilesPainted(page), true, 'a tile was not an SVG image with a drawn box');
    assert.deepEqual(await violations(page), []);
  });
});

test('a zoomed-out tile layer lowers its level and keeps one bounded layer', async () => {
  await withTiles('/notes/tall/', 'serve', async (page) => {
    await page.waitForFunction(() => document.querySelectorAll('.map-tiles image').length > 0);
    for (let index = 0; index < 20; index += 1) {
      await page.locator('.map-control-zoom-out').click();
    }
    await page.waitForFunction(() => document.querySelectorAll('.map-tiles').length === 1);
    const images = await page.locator('.map-tiles image').count();
    assert.ok(images > 0, 'zooming out removed every tile');
    assert.ok(images <= MAX_TILES, `the zoomed-out view kept ${images} tile images`);
    assert.equal(await page.locator('.map-tiles').count(), 1, 're-tiling leaked a second layer');
    assert.equal(await tilesPainted(page), true, 'a zoomed-out tile was not a drawn SVG image');
    assert.equal(await page.locator('.map-feature').count(), 1, 'zooming out removed the vector feature');
    assert.deepEqual(await violations(page), []);
  });
});

test('a failed tile request leaves the vector map legible', async () => {
  await withTiles('/notes/maps/', 'abort', async (page) => {
    assert.equal(await page.locator('.map-feature').count(), 1);
    assert.equal(await page.locator('details.map-features tbody tr').count(), 1);
    assert.equal(await page.locator('dialog[open]').count(), 0, 'a tile failure opened an error dialog');
  });
});

test('the reading path works with scripting disabled', async () => {
  const noScript = await chromium.get().newContext({ javaScriptEnabled: false });
  const page = await noScript.newPage();
  await page.goto(`${plain.origin}/notes/alpha/`, { waitUntil: 'load' });
  assert.equal(await page.locator('.note-cards .note-card').count(), 3);
  assert.equal(await page.locator('.inline-graph .graph-nodes a').count(), 2);
  assert.equal(await page.locator('.inline-graph .graph-table tbody tr').count(), 2);

  await page.goto(`${plain.origin}/notes/maps/`, { waitUntil: 'load' });
  assert.equal(await page.locator('.map-feature').count(), 6);
  assert.equal(await page.locator('details.map-features tbody tr').count(), 6);
  await page.close();
  await noScript.close();
});

test('a page without an embed requests none of its stylesheets or scripts', async () => {
  const page = await context.newPage();
  const requested = requestedPaths(page);
  await prepare(page, plain.origin, '/notes/plain/');
  for (const path of requested) {
    assert.doesNotMatch(path, /\/cards\.|\/map\.|map-viewer/, `a plain note requested ${path}`);
    assert.doesNotMatch(path, /graph-client|\/graph\./, `a plain note requested ${path}`);
  }
  await page.close();
});
