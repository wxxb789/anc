/**
 * Built-in cards, inline graphs and maps.
 *
 * The expected values are authored here: titles, excerpts, the one published
 * backlink, a withheld label that must survive while nothing else about the
 * target does, and geometry coordinates. Rendering the same fixture twice and
 * comparing would prove consistency, not correctness.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

import { parseConfig } from '../scripts/load-config.ts';
import { scanResidue } from '../scripts/scan-residue.ts';
import type { ContentEntry } from '../src/lib/schema.ts';
import { tagFacets } from '../src/lib/routes.ts';
import { translate } from '../src/lib/translations.ts';
import { renderMarkdown, type RenderedNote } from '../src/lib/markdown.ts';
import type { EmbedContext } from '../src/lib/embed-targets.ts';
import { needsLongitudeShift, projectPosition } from '../src/lib/geo-projection.ts';
import { MAX_TILES, planTileCoverage } from '../src/lib/tile-grid.ts';
import { CardsError } from '../src/lib/note-cards.ts';
import { InlineGraphError } from '../src/lib/inline-graph.ts';
import { GeoMapError } from '../src/lib/geo-map.ts';
import type { MapTilesConfig } from '../src/lib/map-tiles.ts';

const ALPHA: ContentEntry = {
  slug: 'alpha',
  title: 'Alpha Note',
  excerpt: 'Alpha excerpt',
  markdown: '',
  outgoing: ['beta'],
  backlinks: [],
  tags: ['shared'],
  language: 'en',
};
const BETA: ContentEntry = {
  slug: 'beta',
  title: 'Beta Note',
  excerpt: 'Beta excerpt',
  markdown: '',
  outgoing: ['alpha'],
  backlinks: ['alpha'],
  tags: ['shared'],
  language: 'zh-CN',
};
const GAMMA: ContentEntry = {
  slug: 'gamma',
  title: 'Gamma Note',
  excerpt: 'Gamma excerpt',
  markdown: '',
  outgoing: [],
  backlinks: ['alpha', 'beta'],
  tags: ['other'],
  language: 'en',
};
const ENTRIES: ContentEntry[] = [ALPHA, BETA, GAMMA];

const RUNBOOK: ContentEntry = {
  slug: 'ops-runbook',
  title: 'Ops Runbook',
  excerpt: 'Runbook excerpt',
  markdown: '',
  outgoing: ['sre-notes'],
  backlinks: ['sre-notes'],
  tags: ['Ops & SRE'],
  language: 'en',
};
const SRE: ContentEntry = {
  slug: 'sre-notes',
  title: 'SRE Notes',
  excerpt: 'SRE excerpt',
  markdown: '',
  outgoing: ['ops-runbook'],
  backlinks: ['ops-runbook'],
  tags: ['ops & sre'],
  language: 'en',
};
const CAFE: ContentEntry = {
  slug: 'cafe-note',
  title: 'Cafe Note',
  excerpt: 'Cafe excerpt',
  markdown: '',
  outgoing: [],
  backlinks: [],
  tags: ['Café'],
  language: 'en',
};

function context(mapTiles?: MapTilesConfig): EmbedContext {
  return {
    entries: ENTRIES,
    facets: tagFacets(ENTRIES),
    current: ALPHA,
    lang: 'en',
    t: translate('en'),
    mapTiles,
  };
}

/** A corpus whose tag spellings differ from the surviving facet label. */
function facetContext(): EmbedContext {
  const entries = [RUNBOOK, SRE, CAFE];
  return {
    entries,
    facets: tagFacets(entries),
    current: RUNBOOK,
    lang: 'en',
    t: translate('en'),
    mapTiles: undefined,
  };
}

const TILES: MapTilesConfig = {
  tiles: 'https://tile.example.test/{z}/{x}/{y}.png',
  attribution: '© Example Map Contributors',
};

function render(markdown: string, mapTiles?: MapTilesConfig): Promise<RenderedNote> {
  return renderMarkdown(markdown, { pageTitle: 'Page', embeds: context(mapTiles), chrome: translate('en') });
}

function renderWith(markdown: string, embeds: EmbedContext): Promise<RenderedNote> {
  return renderMarkdown(markdown, { pageTitle: 'Page', embeds, chrome: translate('en') });
}

// --- Cards ------------------------------------------------------------------

test('a published card carries its title, excerpt, tags and exact backlink count', async () => {
  const { html, hasCards } = await render('```cards\n- gamma\n- beta\n```\n');
  assert.ok(hasCards, 'a valid cards block did not set hasCards');
  assert.match(html, /<section class="note-cards-grid"><ul class="note-cards">/);
  assert.match(html, /<article class="note-card"><p class="note-card-title"><a class="note-card-link" href="\/notes\/gamma\/">Gamma Note<\/a><\/p>/);
  assert.match(html, /<p class="note-card-excerpt">Gamma excerpt<\/p>/);
  assert.match(html, /<p class="note-card-backlinks">2 backlinks<\/p>/, 'gamma has two published backlinks');
  assert.match(html, /<article class="note-card" lang="zh-CN">/, 'beta declares another language');
  assert.match(
    html,
    /<p class="note-card-backlinks" lang="en">1 backlink<\/p>/,
    'the English backlink sentence is not marked as page language inside a zh-CN card',
  );
  assert.match(html, /<ul class="note-card-tags"><li><a href="\/tags\/shared\/">shared<\/a><\/li><\/ul>/);
});

test('a published card shows the wikilink written label while a bare target keeps its title', async () => {
  const { html } = await render(
    '```cards\n' +
      '- [[alpha|Custom label]]\n' +
      '- [[alpha]]\n' +
      '- note: "[[beta|Pipe label]]"\n' +
      '  label: Explicit label\n' +
      '- [[beta|Custom beta]]\n' +
      '```\n',
  );
  const titles = [...html.matchAll(/<a class="note-card-link" href="\/notes\/([^/]+)\/">([^<]*)<\/a>/g)].map(
    (match) => `${match[1]}:${match[2]}`,
  );
  assert.deepEqual(titles, [
    'alpha:Custom label',
    'alpha:Alpha Note',
    'beta:Explicit label',
    'beta:Custom beta',
  ]);
  assert.equal(
    [...html.matchAll(/<article class="note-card" lang="zh-CN">/g)].length,
    2,
    'a written label dropped the note language',
  );
});

test('an unresolved card fails closed with only the authored label and /private/', async () => {
  const { html } = await render('```cards\n- [[Hidden Note|Written Label]]\n- [[Not Published]]\n```\n');
  assert.match(html, /<article class="note-card note-card-private">/);
  assert.match(html, /<a class="note-card-link" href="\/private\/">Written Label<\/a>/);
  assert.match(html, /This note is not published\./);
  assert.ok(!html.includes('[['), 'a literal wikilink reached the page');
  assert.doesNotMatch(html, /Hidden Note/, 'the withheld title leaked into the card');
  assert.doesNotMatch(html, /note-card-backlinks/, 'a private card claimed a backlink count');
  assert.doesNotMatch(html, /note-card-tags/, 'a private card claimed tags');
});

test('malformed or bracket-carrying card text fails the block instead of printing "[["', async () => {
  for (const block of [
    '```cards\n- [[Unclosed\n```\n',
    '```cards\n- prefix [[note]]\n```\n',
    '```cards\n- [[a|[[b]]]]\n```\n',
    '```cards\n- url: https://example.org/\n  title: "About [[Wikilinks]]"\n```\n',
    '```cards\n- note: alpha\n  label: "[[Alias]]"\n```\n',
  ]) {
    await assert.rejects(render(block), CardsError, `accepted:\n${block}`);
  }

  const { html } = await render(
    '```cards\n- alpha\n- [[Hidden Note|Written Label]]\n- url: https://example.org/a\n  title: About Wikilinks\n```\n',
  );
  const directory = mkdtempSync(join(tmpdir(), 'anc-cards-residue-'));
  try {
    writeFileSync(join(directory, 'index.html'), html);
    const { findings, scannedCount } = scanResidue(directory);
    assert.ok(scannedCount > 0, 'the residue scan inspected nothing');
    assert.deepEqual(findings, [], 'a rendered card carried residue');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('external cards accept http and https and refuse another scheme', async () => {
  const { html } = await render(
    '```cards\n- https://example.org/a\n- url: http://example.org/b\n  title: B\n  tag: Docs\n```\n',
  );
  assert.match(html, /href="https:\/\/example.org\/a"/);
  assert.match(html, /href="http:\/\/example.org\/b"/);
  assert.match(html, /<span class="note-card-badge">Docs<\/span>/);
  assert.match(html, /<span class="note-card-badge">External link<\/span>/);

  await assert.rejects(render('```cards\n- javascript:alert(1)\n```\n'), CardsError);
  await assert.rejects(render('```cards\n- url: data:text/html,hi\n```\n'), CardsError);
});

test('an empty cards block stays a code block and malformed YAML fails', async () => {
  const empty = await render('```cards\n\n```\n');
  assert.ok(!empty.hasCards);
  assert.match(empty.html, /<figure class="code-block" data-code-language="cards">/);
  await assert.rejects(render('```cards\nnote: [unclosed\n```\n'), CardsError);
  await assert.rejects(render('```cards\n- note: alpha\n  url: https://example.org/\n```\n'), CardsError);
});

// --- Inline graphs ----------------------------------------------------------

test('a center graph draws the local neighbourhood and its accessible table', async () => {
  const { html, hasInlineGraph } = await render('```graph\ncenter: alpha\n```\n');
  assert.ok(hasInlineGraph);
  assert.match(html, /<figure class="inline-graph">/);
  assert.match(html, /<svg class="graph-svg"/);
  assert.match(html, /href="\/notes\/beta\/"/);
  assert.match(html, /<details class="graph-table"><summary>The same notes and links, as a table<\/summary>/);
  assert.match(html, /<td>linked both ways<\/td>/);
  assert.doesNotMatch(html, /\[\[/);
  assert.doesNotMatch(html, /\sstyle\s*=/, 'an SVG shape carried a style attribute');
  assert.doesNotMatch(html, /renderedInlineGraphPlaceholder/);
});

test('tag and notes graphs are induced over published entries only', async () => {
  const tagged = await render('```graph\ntag: shared\n```\n');
  assert.match(tagged.html, /<a class="graph-node[^"]*" href="\/notes\/alpha\/"/);
  assert.match(tagged.html, /<a class="graph-node[^"]*" href="\/notes\/beta\/"/);
  assert.doesNotMatch(tagged.html, /href="\/notes\/gamma\/"/);

  const named = await render('```graph\nnotes:\n  - alpha\n  - "[[Beta Note]]"\n  - withheld-note\n```\n');
  assert.match(named.html, /href="\/notes\/alpha\/"/);
  assert.match(named.html, /href="\/notes\/beta\/"/);
  assert.doesNotMatch(named.html, /withheld-note/);
  assert.doesNotMatch(named.html, /\[\[/);
});

test('a tag reference folds case and NFC through the canonical tag key', async () => {
  const caseVariant = await renderWith('```graph\ntag: ops & sre\n```\n', facetContext());
  assert.match(caseVariant.html, /<figure class="inline-graph">/);
  assert.match(caseVariant.html, /data-graph-initial-tag="ops-sre"/);
  for (const slug of ['ops-runbook', 'sre-notes']) {
    assert.match(caseVariant.html, new RegExp(`href="/notes/${slug}/"`));
  }

  const composed = await renderWith('```graph\ntag: Café\n```\n', facetContext());
  const decomposed = await renderWith('```graph\ntag: cafe\u0301\n```\n', facetContext());
  const keyOf = (html: string): string | undefined => /data-graph-initial-tag="([^"]+)"/.exec(html)?.[1];
  assert.ok(keyOf(composed.html) !== undefined, 'the composed tag render carried no tag key');
  assert.equal(keyOf(decomposed.html), keyOf(composed.html), 'an NFC variant chose a different facet');
  assert.match(decomposed.html, /href="\/notes\/cafe-note\/"/);

  const card = await renderWith('```cards\n- sre-notes\n```\n', facetContext());
  assert.match(
    card.html,
    /<ul class="note-card-tags"><li><a href="\/tags\/ops-sre\/">ops &amp; sre<\/a><\/li><\/ul>/,
  );
});

test('a notes graph stays the curated static set with no explorer controls', async () => {
  const named = await render('```graph\nnotes:\n  - alpha\n  - "[[Beta Note]]"\n```\n');
  assert.match(named.html, /<figure class="inline-graph">/);
  assert.doesNotMatch(named.html, /data-graph-controls/);
  assert.doesNotMatch(named.html, /data-graph-activate/);
  assert.equal([...named.html.matchAll(/<a class="graph-node/g)].length, 2);

  for (const mode of ['tag: shared', 'center: alpha']) {
    const interactive = await render(`\`\`\`graph\n${mode}\n\`\`\`\n`);
    assert.match(interactive.html, /data-graph-controls/, `${mode} lost its explorer`);
    assert.match(interactive.html, /data-graph-activate/);
  }
});

test('inline graph and map tables do not claim the prose-table capability', async () => {
  const graph = await render('```graph\ncenter: alpha\n```\n');
  assert.equal(graph.hasInlineGraph, true);
  assert.equal(graph.hasTable, false);
  assert.match(
    graph.html,
    /<details class="graph-table"><summary>[^<]*<\/summary><div class="graph-table-scroll" tabindex="0"><table><caption class="sr-only">/,
  );
  assert.doesNotMatch(graph.html, /class="table-scroll"/);

  const map = await render('```geojson\n{"type":"Point","coordinates":[0,0]}\n```\n');
  assert.equal(map.hasMap, true);
  assert.equal(map.hasTable, false);
  assert.match(map.html, /<div class="map-table-scroll" tabindex="0"><table><caption class="sr-only">/);
  assert.doesNotMatch(map.html, /class="table-scroll"/);

  const prose = await render('| a | b |\n| - | - |\n| 1 | 2 |\n');
  assert.equal(prose.hasTable, true);
  assert.match(prose.html, /<div class="table-scroll"[^>]*role="region"[^>]*tabindex="0"/);
});

test('inline graph table links mark a foreign-language note', async () => {
  const { html } = await render('```graph\ntag: shared\n```\n');
  assert.match(html, /<th scope="row"><a href="\/notes\/beta\/" lang="zh-CN">Beta Note<\/a><\/th>/);
  assert.match(html, /<li><a href="\/notes\/beta\/" lang="zh-CN">Beta Note<\/a><\/li>/);
  assert.match(html, /<th scope="row"><a href="\/notes\/alpha\/">Alpha Note<\/a><\/th>/);
});

test('an unresolvable center renders the empty state and no figure', async () => {
  const { html, hasInlineGraph } = await render('```graph\ncenter: withheld-note\n```\n');
  assert.ok(!hasInlineGraph);
  assert.match(html, /<p class="empty-state">Nothing is published to draw here\.<\/p>/);
  assert.doesNotMatch(html, /<svg/);
});

test('a graph limit is bounded and a malformed block fails', async () => {
  await assert.rejects(render('```graph\ncenter: alpha\nlimit: 1000\n```\n'), InlineGraphError);
  await assert.rejects(render('```graph\ncenter: alpha\ntag: shared\n```\n'), InlineGraphError);
  await assert.rejects(render('```graph\ncenter: alpha\nunknown: value\n```\n'), InlineGraphError);
});

// --- Maps -------------------------------------------------------------------

test('GeoJSON points, lines and polygons with holes become an SVG and a table', async () => {
  const geojson = JSON.stringify({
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
  const { html, hasMap } = await render(`\`\`\`geojson\n${geojson}\n\`\`\`\n`);
  assert.ok(hasMap);
  assert.match(html, /<figure class="geo-map"><figcaption>Map of 3 features<\/figcaption>/);
  assert.match(html, /<path class="map-polygon" fill-rule="evenodd" d="[^"]*Z [^"]*Z" \/>/);
  assert.match(html, /<path class="map-line" d="/);
  assert.match(html, /<circle class="map-marker"/);
  assert.match(html, /<details class="map-features"><summary>The same map features, as a table<\/summary>/);
  assert.match(html, /<th scope="row">Region<\/th><td>Polygon<\/td>/);
  assert.match(html, /<td>Point<\/td><td>4.0000, 3.0000<\/td>/);
  assert.doesNotMatch(html, /\sstyle\s*=/);
});

test('a concise map block reads [lat, lon] and closes an open ring', async () => {
  const { html } = await render(
    [
      '```map',
      'title: Sketch',
      'markers:',
      '  - name: One',
      '    lat: 10',
      '    lon: 20',
      'lines:',
      '  - name: Road',
      '    points: [[0, 0], [5, 5]]',
      'areas:',
      '  - name: Yard',
      '    points: [[0, 0], [4, 0], [4, 4]]',
      '```',
      '',
    ].join('\n'),
  );
  assert.match(html, /<figcaption>Sketch<\/figcaption>/);
  assert.match(html, /<td>10.0000, 20.0000<\/td>/, 'marker [lat, lon] was read in the wrong order');
  assert.match(html, /<th scope="row">Yard<\/th><td>Polygon<\/td>/);
  assert.match(html, /0\.0000, 0\.0000 · 4\.0000, 0\.0000 · 4\.0000, 4\.0000 · 0\.0000, 0\.0000/, 'the open ring was not closed');
});

test('GeoJSON coordinates are bounds-checked and the document is bounded', async () => {
  await assert.rejects(
    render('```geojson\n{"type":"Point","coordinates":[0,91]}\n```\n'),
    GeoMapError,
  );
  await assert.rejects(
    render('```geojson\n{"type":"Point","coordinates":[0,"x"]}\n```\n'),
    GeoMapError,
  );
  const empty = await render('```geojson\n{"type":"FeatureCollection","features":[]}\n```\n');
  assert.ok(!empty.hasMap, 'an empty collection claimed the map capability');
  assert.match(empty.html, /<p class="empty-state">This map has no features to draw\.<\/p>/);
  const positions = Array.from({ length: 4001 }, (_, index) => [index / 100, 0]);
  const oversized = JSON.stringify({ type: 'LineString', coordinates: positions });
  await assert.rejects(render(`\`\`\`geojson\n${oversized}\n\`\`\`\n`), GeoMapError);
  await assert.rejects(render(`\`\`\`geojson\n{"type":"Point","coordinates":[0,0,0,0]}\n\`\`\`\n`), GeoMapError);
});

test('concise map markers reject non-finite and out-of-range coordinates', async () => {
  for (const marker of [
    ['lat: 95', 'lon: 0'],
    ['lat: 0', 'lon: 200'],
    ['lat: .nan', 'lon: 0'],
    ['lat: 0', 'lon: .inf'],
  ]) {
    await assert.rejects(
      render(`\`\`\`map\nmarkers:\n  - name: Bad\n    ${marker[0]}\n    ${marker[1]}\n\`\`\`\n`),
      GeoMapError,
      `accepted ${marker.join(', ')}`,
    );
  }
});

test('concise map text is bounded before it reaches a label or the status line', async () => {
  const name = 'N'.repeat(400);
  const description = 'D'.repeat(1200);
  const { html } = await render(
    `\`\`\`map\nmarkers:\n  - name: ${name}\n    lat: 0\n    lon: 0\n    description: ${description}\n\`\`\`\n`,
  );
  assert.ok(!html.includes(name), 'an unbounded marker name reached the map');
  assert.ok(!html.includes(description), 'an unbounded marker description reached the map');
  assert.match(html, /N{300}…/);
  assert.match(html, /D{1000}…/);
});

test('empty geometries draw no feature instead of crashing the renderer', async () => {
  for (const document of [
    '{"type":"MultiPoint","coordinates":[]}',
    '{"type":"MultiLineString","coordinates":[]}',
    '{"type":"Polygon","coordinates":[]}',
    '{"type":"MultiPolygon","coordinates":[]}',
  ]) {
    const empty = await render(`\`\`\`geojson\n${document}\n\`\`\`\n`);
    assert.ok(!empty.hasMap, `${document} claimed the map capability`);
    assert.match(empty.html, /<p class="empty-state">This map has no features to draw\.<\/p>/);
  }

  const mixed = await render(
    '```geojson\n{"type":"FeatureCollection","features":[' +
      '{"type":"Feature","properties":{},"geometry":{"type":"MultiPoint","coordinates":[]}},' +
      '{"type":"Feature","properties":{"name":"Pin"},"geometry":{"type":"Point","coordinates":[1,2]}}]}\n```\n',
  );
  assert.ok(mixed.hasMap);
  assert.equal([...mixed.html.matchAll(/<g class="map-feature"/g)].length, 1);
  assert.equal([...mixed.html.matchAll(/<tbody><tr>/g)].length, 1);
});

test('tile coverage lowers the zoom level instead of multiplying requests', () => {
  const viewport = { originX: 0, originY: 0, scale: 3.6 };
  const plan = planTileCoverage(viewport, { x: -10_000, y: -10_000, width: 20_000, height: 20_000 });
  assert.ok(plan.count > 0, 'the zoomed-out view requested no tile');
  assert.ok(plan.count <= MAX_TILES, `the zoomed-out view requested ${plan.count} tiles`);
  assert.ok(plan.level < 18, `the zoomed-out view chose level ${plan.level}`);
});

test('tile coverage reaches city and street levels for small frames', () => {
  for (const worldSpan of [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1]) {
    const plan = planTileCoverage(
      { originX: 0, originY: 0, scale: 1 },
      { x: 128, y: 128, width: worldSpan, height: worldSpan },
    );
    assert.ok(plan.level >= 12 && plan.level <= 18, `span ${worldSpan} chose level ${plan.level}`);
    assert.ok(plan.count > 0 && plan.count <= MAX_TILES, `span ${worldSpan} requested ${plan.count} tiles`);
  }
});

test('tile coverage still lowers a tall high-zoom frame below MAX_TILES', () => {
  const plan = planTileCoverage(
    { originX: 0, originY: 0, scale: 1 },
    { x: 128, y: 0, width: 0.1, height: 100 },
  );
  assert.ok(plan.count > 0 && plan.count <= MAX_TILES, `the tall frame requested ${plan.count} tiles`);
  assert.ok(plan.level < 18, `the tall frame did not step down from level ${plan.level}`);
});

test('tile configuration is opt-in and passed to the map only when configured', async () => {
  await assert.rejects(
    render('```map\nmarkers:\n  - name: One\n    lat: 1\n    lon: 2\ntiles: true\n```\n'),
    GeoMapError,
  );

  const configured = await render(
    '```map\nmarkers:\n  - name: One\n    lat: 1\n    lon: 2\ntiles: true\n```\n',
    TILES,
  );
  assert.match(configured.html, /data-map-tiles="https:\/\/tile\.example\.test\/\{z\}\/\{x\}\/\{y\}\.png"/);
  assert.match(configured.html, /<p class="map-attribution">© Example Map Contributors<\/p>/);

  const geojson = await render('```geojson\n{"type":"Point","coordinates":[0,0]}\n```\n', TILES);
  assert.match(geojson.html, /data-map-tiles=/);

  const optedOut = await render(
    '```map\nmarkers:\n  - name: One\n    lat: 1\n    lon: 2\ntiles: false\n```\n',
    TILES,
  );
  assert.doesNotMatch(optedOut.html, /data-map-tiles/);
  assert.doesNotMatch(optedOut.html, /map-attribution/);
});

// --- Shared properties ------------------------------------------------------

test('every block is off by default and a plain page requests no capability', async () => {
  const { html, hasCards, hasInlineGraph, hasMap, hasCode } = await renderMarkdown(
    '```cards\n- alpha\n```\n',
  );
  assert.ok(!hasCards && !hasInlineGraph && !hasMap);
  assert.ok(hasCode, 'without embed context a cards fence is ordinary code');
  assert.match(html, /<figure class="code-block" data-code-language="cards">/);
});

test('a date-line crossing is projected as a narrow frame', () => {
  const positions = [
    [179, 0],
    [-179, 0],
  ] as const;
  assert.equal(needsLongitudeShift(positions), true);
  const west = projectPosition([179, 0], true);
  const east = projectPosition([-179, 0], true);
  assert.ok(east.x - west.x < 10, 'the date line was projected the long way around');
  assert.ok(projectPosition([0, 90], false).y >= 0);
});

test('a date-line map keeps negative-longitude meridians on the left', async () => {
  const { html } = await render(
    [
      '```map',
      'title: Date line',
      'zoom: 1',
      'center: [0, 0]',
      'markers:',
      '  - name: East',
      '    lat: 0',
      '    lon: 5',
      '  - name: West',
      '    lat: 0',
      '    lon: -179',
      '```',
      '',
    ].join('\n'),
  );
  const graticule = /<g class="map-graticule"[^>]*>([\s\S]*?)<\/g>/.exec(html)?.[1] ?? '';
  const meridians = [...graticule.matchAll(/<line x1="([0-9.]+)" y1="0" x2="([0-9.]+)"/g)]
    .filter((match) => match[1] === match[2])
    .map((match) => Number(match[1]));
  assert.ok(meridians.length >= 3, `the graticule drew ${meridians.length} meridians: ${meridians.join(', ')}`);
  assert.ok(meridians.some((x) => x < 1), `no meridian west of 0° longitude: ${meridians.join(', ')}`);
  assert.ok(meridians.some((x) => x > 999), `no meridian at the eastern frame edge: ${meridians.join(', ')}`);
});

// --- Configuration ----------------------------------------------------------

test('map.tiles accepts only an HTTPS template with placeholders and an attribution', async () => {
  const { MAP_TILES_VARIABLE, MAP_ATTRIBUTION_VARIABLE } = await import('../src/lib/map-tiles.ts');
  assert.equal(MAP_TILES_VARIABLE, 'PUBLISH_MAP_TILES');
  assert.equal(MAP_ATTRIBUTION_VARIABLE, 'PUBLISH_MAP_ATTRIBUTION');

  const loaded = parseConfig(
    'map:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png"\n  attribution: "© Example"\n',
  );
  assert.deepEqual(loaded.map, {
    tiles: 'https://tile.example.test/{z}/{x}/{y}.png',
    attribution: '© Example',
  });

  for (const text of [
    'map:\n  tiles: "http://tile.example.test/{z}/{x}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://tile.example.test/{z}/{x}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png?key=secret"\n  attribution: "©"\n',
    'map:\n  tiles: "https://user:pass@tile.example.test/{z}/{x}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://{x}.0.0.1/{z}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://{z}.{x}.{y}.example.test/t.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://tile.example.test:{z}00/{x}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://localhost/{z}/{x}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://localhost./{z}/{x}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://tiles.localhost./{z}/{x}/{y}.png"\n  attribution: "©"\n',
    'map:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png "\n  attribution: "©"\n',
    'map:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png"\n',
    'map:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png"\n  attribution: ""\n',
    'map:\n  attribution: "©"\n',
    'map:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png"\n  attribution: "©"\n  extra: 1\n',
  ]) {
    assert.throws(() => parseConfig(text), /config-invalid|map/, `accepted:\n${text}`);
  }
});

test('map config reports member lines and refuses an eaten "!" tag', async () => {
  assert.throws(
    () =>
      parseConfig(
        'title: T\nmap:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png"\n  attribution: ! ©\n',
      ),
    /map \(line 4\): the value carries a "!" tag/,
  );
  assert.throws(
    () =>
      parseConfig(
        'title: T\nmap:\n  tiles: "https://tile.example.test/{z}/{x}/{y}.png"\n' +
          '  attribution: "©"\n  bogus: 1\n',
      ),
    /map \(line 5\): unknown key is not allowed/,
  );
});
