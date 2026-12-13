/**
 * SVG workload & expansion-budget policy: finite limits, filter coordinate
 * systems, `<use>` exponential expansion, definition containers, pattern
 * templates, inherited paint/marker references, marker placement bounds, and
 * CSS selector attribution.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { inspectSvg, requiredCharacters, SVG_POLICY_LIMITS, type SvgLimits } from '../src/lib/svg-policy.ts';
import { prepareSvg, SVG_RENDER_LIMITS } from '../src/lib/svg-render.ts';

function symbolChain(levels: number, href = 'href', leaf = '<rect width="2" height="2"/>'): string {
  const symbols = [`<symbol id="s${levels - 1}">${leaf}</symbol>`];
  for (let i = levels - 2; i >= 0; i -= 1) {
    symbols.push(`<symbol id="s${i}"><use ${href}="#s${i + 1}"/><use ${href}="#s${i + 1}"/></symbol>`);
  }
  return symbols.join('');
}

const useChain = (levels: number, href = 'href', rootAttrs = ''): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${rootAttrs} width="100" height="100"><defs>${symbolChain(levels, href)}</defs><use ${href}="#s0"/></svg>`;

const referencedChain = (container: string, drawn: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>${symbolChain(17)}${container}</defs>${drawn}</svg>`;

const maskChain = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>${symbolChain(14, 'href', '<path d="M0 0h2v2H0z"/>')}<mask id="m"><path d="M0 0h100v100H0z" fill="#ffffff"/><use href="#s0"/></mask></defs>${body}</svg>`;

const patternedChain = (body: string, levels: number, extra = ''): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100"><defs>${symbolChain(levels, 'href', '<path d="M0 0h2v2H0z"/>')}<pattern id="p" width="10" height="10"><use href="#s0"/></pattern>${extra}</defs>${body}</svg>`;

const markerChain = (body: string, levels = 14): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>${symbolChain(levels)}<marker id="m"><use href="#s0"/></marker></defs>${body}</svg>`;

const nestedGroups = (body: string, depth: number): string => '<g>'.repeat(depth) + body + '</g>'.repeat(depth);

function workloadDetail(svg: string, expectedInstances: RegExp, label: string): string {
  const inspection = inspectSvg(Buffer.from(svg));
  if (inspection.ok) assert.fail(`${label}: accepted instead of svg-workload`);
  assert.equal(inspection.refusal.reason, 'svg-workload', `${label}: ${inspection.refusal.detail}`);
  assert.match(inspection.refusal.detail, expectedInstances, `${label}: ${inspection.refusal.detail}`);
  return inspection.refusal.detail;
}

function isAccepted(svg: string, label: string): boolean {
  const inspection = inspectSvg(Buffer.from(svg));
  assert.equal(inspection.ok, true, inspection.ok ? '' : `${label}: ${inspection.refusal.detail}`);
  return inspection.ok;
}

// --- Finite budgets & filter coordinate systems -------------------------------

test('every finite policy budget refuses at its boundary', async () => {
  const wrap = (body: string): string => `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20">${body}</svg>`;
  const cases: readonly { readonly name: string; readonly svg: string; readonly limits: Partial<SvgLimits> }[] = [
    { name: 'elements', svg: wrap('<rect/>'), limits: { maxElements: 1 } },
    { name: 'depth', svg: wrap('<g><g><rect/></g></g>'), limits: { maxDepth: 2 } },
    { name: 'uses', svg: wrap('<use href="#a"/><use href="#a"/>'), limits: { maxUses: 1 } },
    { name: 'use instances', svg: wrap('<use href="#a"/>'), limits: { maxUseInstances: 0 } },
    { name: 'text characters', svg: wrap('<text>ab</text>'), limits: { maxTextCharacters: 1 } },
    { name: 'style element', svg: wrap('<style>rect{fill:red}</style>'), limits: { maxStyleCharacters: 1 } },
    { name: 'style attribute', svg: wrap('<rect style="fill:red"/>'), limits: { maxStyleCharacters: 1 } },
    { name: 'filter primitives', svg: wrap('<feGaussianBlur/><feOffset/>'), limits: { maxFilterPrimitives: 1 } },
    { name: 'filter region', svg: wrap('<filter filterUnits="userSpaceOnUse" x="11"/>'), limits: { maxFilterRegion: 10 } },
    { name: 'filter region percent', svg: wrap('<filter width="11%"/>'), limits: { maxFilterRegionPercent: 10 } },
    { name: 'std deviation', svg: wrap('<feGaussianBlur stdDeviation="2"/>'), limits: { maxStdDeviation: 1 } },
    { name: 'kernel entries', svg: wrap('<feConvolveMatrix order="2"/>'), limits: { maxKernelEntries: 1 } },
    { name: 'turbulence octaves', svg: wrap('<feTurbulence numOctaves="2"/>'), limits: { maxTurbulenceOctaves: 1 } },
  ];
  for (const entry of cases) {
    const inspection = inspectSvg(Buffer.from(entry.svg), { ...SVG_POLICY_LIMITS, ...entry.limits });
    if (inspection.ok) assert.fail(`${entry.name}: accepted boundary document`);
    assert.equal(inspection.refusal.reason, 'svg-workload', `${entry.name}: ${inspection.refusal.detail}`);
  }

  const distinct = inspectSvg(Buffer.from(wrap('<text>ab</text>')), { ...SVG_POLICY_LIMITS, maxDistinctTextCharacters: 1 });
  if (!distinct.ok) assert.fail(distinct.refusal.detail);
  const characters = requiredCharacters(distinct.source, { ...SVG_POLICY_LIMITS, maxDistinctTextCharacters: 1 });
  assert.ok(!Array.isArray(characters) && characters.reason === 'svg-workload');

  const oversized = await prepareSvg(Buffer.from('<svg/>'), { ...SVG_RENDER_LIMITS, maxSourceBytes: 5 });
  if (oversized.ok) assert.fail('accepted oversized document');
  assert.equal(oversized.reason, 'too-large');
});

test('a filter region is judged in the coordinate system its element declares', async () => {
  const filtered = (filter: string): Buffer =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><defs>${filter}</defs><rect width="120" height="120" fill="#8ad884" filter="url(#f)"/></svg>`,
    );

  for (const filter of [
    '<filter id="f" width="6" height="6"><feGaussianBlur stdDeviation="1"/></filter>',
    '<filter id="f" width="600%" height="600%"><feGaussianBlur stdDeviation="1"/></filter>',
    '<filter id="f" filterUnits="userSpaceOnUse" width="20000" height="20000"><feGaussianBlur stdDeviation="1"/></filter>',
    '<filter id="f" primitiveUnits="objectBoundingBox"><feGaussianBlur stdDeviation="1" width="6" height="6"/></filter>',
  ]) {
    const inspection = inspectSvg(filtered(filter));
    if (inspection.ok) assert.fail(`accepted over-budget filter: ${filter}`);
    assert.equal(inspection.refusal.reason, 'svg-workload');
  }

  for (const filter of [
    '<filter id="f" width="1" height="1"><feGaussianBlur stdDeviation="1"/></filter>',
    '<filter id="f" primitiveUnits="objectBoundingBox"><feGaussianBlur stdDeviation="1" width="1" height="1"/></filter>',
  ]) {
    const bytes = filtered(filter);
    const inspection = inspectSvg(bytes);
    if (!inspection.ok) assert.fail(`refused 100% region: ${inspection.refusal.detail}`);
    const rendered = await prepareSvg(bytes);
    if (!rendered.ok) assert.fail(`render failed: ${rendered.reason}`);
    assert.deepEqual(rendered.image.dimensions, { width: 240, height: 240 });
  }
});

// --- `<use>` chains & referenced definitions ----------------------------------

test('the use expansion budget refuses a small document that would render 2^17 instances', async () => {
  workloadDetail(useChain(17), /131071/, '2^17 chain');
  isAccepted(useChain(14), '2^14 chain');

  const oneSided = `<svg xmlns="http://www.w3.org/2000/svg" width="200" viewBox="0 0 100 50"><rect width="100" height="50" fill="#8ad884"/></svg>`;
  const inferred = inspectSvg(Buffer.from(oneSided));
  if (!inferred.ok) assert.fail(inferred.refusal.detail);
  assert.deepEqual({ width: inferred.source.width, height: inferred.source.height }, { width: 200, height: 100 });
  const rendered = await prepareSvg(Buffer.from(oneSided));
  if (!rendered.ok) assert.fail(rendered.reason);
  assert.deepEqual(rendered.image.dimensions, { width: 400, height: 200 });
  assert.deepEqual(rendered.image.displayDimensions, { width: 200, height: 100 });
});

test('the use expansion budget resolves href by namespace, not by prefix', async () => {
  const ns = 'xmlns:l="http://www.w3.org/1999/xlink"';
  const defaultDetail = workloadDetail(useChain(17), /131071/, 'default prefix');
  const altDetail = workloadDetail(useChain(17, 'l:href', ns), /131071/, 'alternate prefix');
  assert.equal(altDetail, defaultDetail);

  const positive = await prepareSvg(Buffer.from(useChain(2, 'l:href', ns)));
  if (!positive.ok) assert.fail(`${positive.reason} ${positive.detail ?? ''}`);
  assert.deepEqual(positive.image.dimensions, { width: 200, height: 200 });
});

const REFERENCE_FAMILIES: Readonly<Record<string, { readonly container: string; readonly drawn: string }>> = {
  mask: { container: '<mask id="d"><use href="#s0"/></mask>', drawn: '<rect width="100" height="100" mask="url(#d)"/>' },
  pattern: { container: '<pattern id="d" width="10" height="10"><use href="#s0"/></pattern>', drawn: '<rect width="100" height="100" fill="url(#d)"/>' },
  clipPath: { container: '<clipPath id="d"><use href="#s0"/></clipPath>', drawn: '<rect width="100" height="100" clip-path="url(#d)"/>' },
  marker: { container: '<marker id="d"><use href="#s0"/></marker>', drawn: '<path d="M0 0L10 10" stroke="#161b21" marker-start="url(#d)"/>' },
  filter: { container: '<filter id="d"><use href="#s0"/></filter>', drawn: '<rect width="100" height="100" filter="url(#d)"/>' },
};

for (const [family, { container, drawn }] of Object.entries(REFERENCE_FAMILIES)) {
  test(`a drawn reference into ${family} counts the <use> instances it renders`, () => {
    assert.match(workloadDetail(referencedChain(container, drawn), /131071/, family), /131071/);
  });
}

test('an unreferenced definition container contributes no use instances', () => {
  assert.ok(isAccepted(referencedChain('<mask id="d"><use href="#s0"/></mask>', '<rect width="100" height="100"/>'), 'unreferenced'));
});

test('a shallow use chain reached through a mask still renders', async () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>${symbolChain(2)}` +
    `<mask id="m"><rect width="100" height="100" fill="#ffffff"/><use href="#s0"/></mask></defs>` +
    `<rect width="100" height="100" fill="#8ad884" mask="url(#m)"/></svg>`;
  isAccepted(svg, 'shallow mask');
  const rendered = await prepareSvg(Buffer.from(svg));
  if (!rendered.ok) assert.fail(rendered.reason);
  assert.deepEqual(rendered.image.dimensions, { width: 200, height: 200 });
});

// --- Patterns, inheritance, & markers -----------------------------------------

test('a pattern template href is an edge, in both spellings and as repeated content', () => {
  const drawn = '<rect width="100" height="100" fill="url(#alias)"/>';
  const started = Date.now();
  const details = Object.entries({
    'repeated content': patternedChain(drawn, 17, '<pattern id="alias" width="10" height="10"><use href="#s0"/></pattern>'),
    'xlink:href': patternedChain(drawn, 17, '<pattern id="alias" xlink:href="#p"/>'),
    href: patternedChain(drawn, 17, '<pattern id="alias" href="#p"/>'),
  }).map(([name, svg]) => workloadDetail(svg, /131071/, name));
  assert.ok(Date.now() - started < 5_000, 'template-edge walk was not linear');
  assert.equal(new Set(details).size, 1);
});

test('an inherited fill on a group counts like an attribute on each child', () => {
  const children = '<rect width="50" height="100"/><rect x="50" width="50" height="100"/>';
  const started = Date.now();
  const details = Object.entries({
    'per-child attribute': patternedChain('<rect width="50" height="100" fill="url(#p)"/><rect x="50" width="50" height="100" fill="url(#p)"/>', 14),
    'group attribute': patternedChain(`<g fill="url(#p)">${children}</g>`, 14),
    'group style attribute': patternedChain(`<g style="fill:url(#p)">${children}</g>`, 14),
    'group stylesheet rule': patternedChain(`<style>g{fill:url(#p)}</style><g>${children}</g>`, 14),
  }).map(([name, svg]) => workloadDetail(svg, /32766/, name));
  assert.ok(Date.now() - started < 5_000, 'inherited-reference walk was not linear');
  assert.equal(new Set(details).size, 1);
});

test('inherited stroke and marker-start references multiply like fill', () => {
  const shapes = '<path d="M0 10h100" fill="none"/><path d="M0 20h100" fill="none"/>';
  assert.match(workloadDetail(patternedChain(`<g stroke="url(#p)">${shapes}</g>`, 14), /32766/, 'stroke'), /32766/);
  assert.match(workloadDetail(patternedChain(`<g marker-start="url(#p)">${shapes}</g>`, 14), /32766/, 'marker-start'), /32766/);
});

test('a marker reference is multiplied by the placements its shape produces', () => {
  assert.match(workloadDetail(markerChain('<path d="M0 0L10 10L20 0L30 10" marker-mid="url(#m)"/>'), /32766/, 'path'), /32766/);
  assert.match(workloadDetail(markerChain('<polyline points="0,0 10,10 20,0 30,10" marker-mid="url(#m)"/>'), /32766/, 'polyline'), /32766/);
  assert.match(workloadDetail(markerChain('<polygon points="0,0 10,10 20,0" marker-mid="url(#m)"/>'), /32766/, '3-pt polygon'), /32766/);
  assert.match(workloadDetail(markerChain('<polygon points="0,0 10,10 20,0 30,10" marker-mid="url(#m)"/>'), /49149/, '4-pt polygon'), /49149/);
});

test('compact arc flags cannot under-count marker placements', () => {
  const compact = '<path d="M0 0A10 10 0 0110 10 10 10 0 0120 20 10 10 0 0130 30 10 10 0 0140 40" marker-mid="url(#m)"/>';
  const spaced = '<path d="M0 0A10 10 0 0 1 10 10A10 10 0 0 1 20 20A10 10 0 0 1 30 30A10 10 0 0 1 40 40" marker-mid="url(#m)"/>';
  const count = (body: string, name: string): number => {
    const detail = workloadDetail(markerChain(body, 13), /creates \d+ instances/, name);
    return Number(/creates (\d+) instances/.exec(detail)![1]);
  };
  const compactCount = count(compact, 'compact');
  const spacedCount = count(spaced, 'spaced');
  assert.equal(compactCount, 49146);
  assert.equal(spacedCount, 90101);
  assert.ok(spacedCount >= compactCount);
});

test('a compact arc inside the budget is still accepted', () => {
  assert.ok(isAccepted(
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs><symbol id="dot"><circle cx="1" cy="1" r="1"/></symbol><marker id="m"><use href="#dot"/></marker></defs><path d="M0 0A10 10 0 0110 10" marker-mid="url(#m)"/></svg>`,
    'compact arc inside budget',
  ));
});

test('a closepath contributes the closing vertex to the interior bound', () => {
  assert.match(workloadDetail(markerChain('<path d="M0 0L10 10Z" marker-mid="url(#m)"/>', 15), /32767/, '2-vertex closed'), /32767/);
  assert.match(workloadDetail(markerChain('<path d="M0 0L10 10L20 20Z" marker-mid="url(#m)"/>'), /32766/, '3-vertex closed'), /32766/);
});

test('a drawing command after a closepath keeps its implicit start vertex', () => {
  assert.match(workloadDetail(markerChain('<path d="M0 0Z L10 10 L20 20 L30 30" marker-mid="url(#m)"/>'), /32766/, 'after closepath'), /32766/);
});

test('marker placements count the zero interior-vertex and one-placement cases', () => {
  const twoVertices = '<path d="M0 0L10 10"';
  assert.ok(isAccepted(markerChain(`${twoVertices} marker-mid="url(#m)"/>`, 15), 'zero interior path'));
  assert.ok(isAccepted(markerChain('<line x1="0" y1="0" x2="10" y2="10" marker-mid="url(#m)"/>', 15), 'zero interior line'));
  assert.ok(isAccepted(markerChain(`${twoVertices} marker-start="url(#m)"/>`), 'one placement at cap'));
  assert.match(workloadDetail(markerChain(`${twoVertices} marker-start="url(#m)"/>`, 15), /32767/, 'one placement over cap'), /32767/);
});

test('marker-start and marker-end count once per subpath', () => {
  const twoSubpaths = '<path d="M0 0L10 10 M20 20L30 30"';
  assert.match(workloadDetail(markerChain(`${twoSubpaths} marker-start="url(#m)"/>`), /32766/, 'marker-start'), /32766/);
  assert.match(workloadDetail(markerChain(`${twoSubpaths} marker-end="url(#m)"/>`), /32766/, 'marker-end'), /32766/);
  assert.ok(isAccepted(markerChain(`${twoSubpaths} marker-mid="url(#m)"/>`, 15), 'marker-mid zero interior'));
});

test('an inherited marker-mid on a group is multiplied per path, not per group', () => {
  const path = '<path d="M0 0L10 10L20 0L30 10"/>';
  assert.match(workloadDetail(markerChain(`<g marker-mid="url(#m)">${path}${path}</g>`), /65532/, 'inherited marker-mid'), /65532/);
});

test('the marker shorthand multiplies all three marker slots', () => {
  assert.match(workloadDetail(markerChain('<path d="M0 0L10 10L20 0L30 10" style="marker:url(#m)"/>'), /65532/, 'marker shorthand'), /65532/);
});

test('many vertices with a one-instance marker stay inside the budget', () => {
  const commands = Array.from({ length: 999 }, (_, i) => `L${i + 1} ${i % 2}`).join('');
  assert.ok(isAccepted(
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs><symbol id="dot"><circle cx="1" cy="1" r="1"/></symbol><marker id="m"><use href="#dot"/></marker></defs><path d="M0 0${commands}" marker-mid="url(#m)"/></svg>`,
    'many vertices',
  ));
});

test('an unparseable path falls back to its token-count bound, not one placement', () => {
  assert.match(workloadDetail(markerChain('<path d="M0 0L10 10 !!!" marker-mid="url(#m)"/>'), /65532/, 'unparseable path'), /65532/);
});

test('a nearer declaration suppresses the inherited reference', () => {
  const children = '<rect width="50" height="100"/><rect x="50" width="50" height="100"/>';
  assert.ok(isAccepted(patternedChain(`<g fill="url(#p)"><g fill="none">${children}</g></g>`, 14), 'nearer group'));
  assert.ok(isAccepted(
    patternedChain('<g fill="url(#p)"><rect width="50" height="100" fill="none"/><rect x="50" width="50" height="100" fill="none"/></g>', 14),
    'own declaration',
  ));
});

test('a CSS-wide keyword does not erase the inherited reference', () => {
  const children = '<rect width="50" height="100" fill="inherit"/><rect x="50" width="50" height="100" fill="inherit"/>';
  for (const [name, svg] of Object.entries({
    attribute: patternedChain(`<g fill="url(#p)">${children}</g>`, 14),
    rule: patternedChain(`<style>rect{fill:inherit}</style><g fill="url(#p)">${children}</g>`, 14),
    'escaped keyword': patternedChain(String.raw`<g fill="url(#p)"><rect width="50" height="100" fill="\69 nherit"/><rect x="50" width="50" height="100" fill="\69 nherit"/></g>`, 14),
    'escaped property': patternedChain(String.raw`<g style="f\69 ll:url(#p)"><rect width="50" height="100"/><rect x="50" width="50" height="100"/></g>`, 14),
  })) {
    assert.match(workloadDetail(svg, /32766/, name), /32766/);
  }
  assert.ok(isAccepted(
    patternedChain('<g fill="url(#p)"><rect width="50" height="100" fill="initial"/><rect x="50" width="50" height="100" fill="initial"/></g>', 14),
    'fill:initial',
  ));
});

test('a value that only parses keeps the inherited reference like inherit does', () => {
  const children = (fill: string): string =>
    `<rect width="50" height="100" fill="${fill}"/><rect x="50" width="50" height="100" fill="${fill}"/>`;
  const details = Object.entries({
    inherit: patternedChain(`<g fill="url(#p)">${children('inherit')}</g>`, 14),
    bogus: patternedChain(`<g fill="url(#p)">${children('bogus')}</g>`, 14),
    transparent: patternedChain(`<g fill="url(#p)">${children('transparent')}</g>`, 14),
    'system colour': patternedChain(`<g fill="url(#p)">${children('Canvas')}</g>`, 14),
    'calc colour': patternedChain(`<g fill="url(#p)">${children('rgb(calc(255),0,0)')}</g>`, 14),
    hwb: patternedChain(`<g fill="url(#p)">${children('hwb(0 0% 0%)')}</g>`, 14),
    escaped: patternedChain(`<g fill="url(#p)">${children(String.raw`\72 ed`)}</g>`, 14),
    'style attr': patternedChain('<g fill="url(#p)"><rect width="50" height="100" style="fill:bogus"/><rect x="50" width="50" height="100" style="fill:bogus"/></g>', 14),
    stylesheet: patternedChain('<style>rect{fill:bogus}</style><g fill="url(#p)"><rect width="50" height="100"/><rect x="50" width="50" height="100"/></g>', 14),
  }).map(([name, svg]) => workloadDetail(svg, /32766/, name));
  assert.equal(new Set(details).size, 1);
});

test('a provable non-reference paint suppresses the inherited pattern', () => {
  for (const value of [
    '#f00', 'none', 'rgb(255,0,0)', 'rgba(255,0,0,.5)', 'rgb(255 0 0 / 50%)',
    'hsl(0deg 100% 50%)', 'currentColor', 'red', 'rebeccapurple', 'initial',
  ]) {
    assert.ok(isAccepted(
      patternedChain(`<g fill="url(#p)"><rect width="50" height="100" fill="${value}"/><rect x="50" width="50" height="100" fill="${value}"/></g>`, 14),
      value,
    ));
  }
  assert.ok(isAccepted(
    patternedChain('<g fill="url(#p)"><rect width="50" height="100" style="fill:currentColor"/><rect x="50" width="50" height="100" style="fill:currentColor"/></g>', 14),
    'style currentColor',
  ));
  assert.ok(isAccepted(
    patternedChain('<style>rect{fill:rgb(255,0,0)}</style><g fill="url(#p)"><rect width="50" height="100"/><rect x="50" width="50" height="100"/></g>', 14),
    'stylesheet rgb',
  ));
});

test('an explicit inherit on a local reference property is refused as svg-css', () => {
  const bodies: Readonly<Record<string, (p: string) => string>> = {
    attribute: (p) => `<rect width="100" height="100" ${p}="inherit"/>`,
    'style attribute': (p) => `<rect width="100" height="100" style="${p}:inherit"/>`,
    stylesheet: (p) => `<style>rect{${p}:inherit}</style><rect width="100" height="100"/>`,
  };
  for (const property of ['mask', 'filter', 'clip-path']) {
    for (const [spelling, body] of Object.entries(bodies)) {
      const inspection = inspectSvg(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">${body(property)}</svg>`));
      if (inspection.ok) assert.fail(`${property} in ${spelling}: accepted inherit`);
      assert.equal(inspection.refusal.reason, 'svg-css');
      assert.ok(inspection.refusal.detail.includes(property) && inspection.refusal.detail.includes('inherit'));
    }
  }
});

test('a use inherits its own paint reference into the content it instantiates', () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>` +
    `${symbolChain(14, 'href', '<path d="M0 0h2v2H0z"/>')}` +
    `<pattern id="p" width="10" height="10"><use href="#s0"/></pattern>` +
    `<symbol id="t"><rect width="50" height="100"/><rect x="50" width="50" height="100"/></symbol></defs>` +
    `<g fill="url(#p)"><use href="#t"/></g></svg>`;
  assert.match(workloadDetail(svg, /32767/, 'use inherited paint'), /32767/);
});

test('a shallow inherited reference still renders through librsvg', async () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>` +
    `<linearGradient id="g"><stop offset="0" stop-color="#8ad884"/><stop offset="1" stop-color="#86c8e6"/></linearGradient>` +
    `<symbol id="dot"><circle cx="5" cy="5" r="5"/></symbol></defs>` +
    `<g fill="url(#g)"><rect width="100" height="100"/><use href="#dot" x="10" y="10"/></g></svg>`;
  isAccepted(svg, 'shallow inherited fill');
  const rendered = await prepareSvg(Buffer.from(svg));
  if (!rendered.ok) assert.fail(`${rendered.reason} ${rendered.detail ?? ''}`);
  assert.deepEqual(rendered.image.dimensions, { width: 200, height: 200 });
});

// --- Stylesheet selector attribution ------------------------------------------

test('a stylesheet reference is counted once per matched element, like the attribute spelling', () => {
  const fromAttr = workloadDetail(
    maskChain('<rect width="100" height="100" mask="url(#m)"/><rect width="100" height="100" mask="url(#m)"/>'),
    /32766/,
    'attribute',
  );
  const fromCss = workloadDetail(
    maskChain('<style>rect{mask:url(#m)}</style><rect width="100" height="100"/><rect width="100" height="100"/>'),
    /32766/,
    'stylesheet',
  );
  assert.equal(fromCss, fromAttr);
});

test('a one-consumer stylesheet reference stays inside the budget and renders', async () => {
  const svg = maskChain('<style>rect{mask:url(#m)}</style><rect width="100" height="100" fill="#8ad884"/>');
  isAccepted(svg, 'one-consumer stylesheet');
  const rendered = await prepareSvg(Buffer.from(svg));
  if (!rendered.ok) assert.fail(rendered.reason);
  assert.deepEqual(rendered.image.dimensions, { width: 200, height: 200 });
});

test('a stylesheet rule that matches no element contributes no reference', () => {
  assert.ok(isAccepted(maskChain('<style>.absent{mask:url(#m)}</style><rect width="100" height="100" mask="url(#m)"/>'), 'unmatched rule'));
});

test('class- and id-selected rules count like the type-selected one', () => {
  assert.match(workloadDetail(
    maskChain('<style>.shape{mask:url(#m)}</style><rect width="100" height="100" class="shape"/><rect width="100" height="100" class="shape"/>'),
    /32766/,
    'class',
  ), /32766/);
  assert.match(workloadDetail(
    maskChain('<style>#same{mask:url(#m)}</style><rect width="100" height="100" id="same"/><rect width="100" height="100" id="same"/>'),
    /32766/,
    'id',
  ), /32766/);
});

test('two declarations naming the same definition count twice on one matched element', () => {
  assert.match(workloadDetail(maskChain('<style>rect{mask:url(#m);filter:url(#m)}</style><rect width="100" height="100"/>'), /32766/, 'two declarations'), /32766/);
});

test('a selector list applies one rule once to an element that matches twice', () => {
  assert.match(workloadDetail(
    maskChain('<style>.shape, rect{mask:url(#m)}</style><rect width="100" height="100" class="shape"/><rect width="100" height="100" class="shape"/>'),
    /32766/,
    'selector list',
  ), /32766/);
});

test('descendant and child selectors attribute a reference to their subject', () => {
  for (const selector of ['g rect', 'g > rect']) {
    assert.match(workloadDetail(
      maskChain(`<style>${selector}{mask:url(#m)}</style><g><rect width="100" height="100"/></g><g><rect width="100" height="100"/></g>`),
      /32766/,
      selector,
    ), /32766/);
  }
});

test('a long descendant selector is matched in polynomial time', () => {
  for (const [depth, steps] of [[32, 8], [32, 12], [40, 10]] as const) {
    const selector = ['missing', ...Array.from({ length: steps }, () => 'g'), 'rect'].join(' ');
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs>` +
      `<mask id="m"><path d="M0 0h10v10H0z" fill="#ffffff"/></mask><symbol id="s"><path d="M0 0h2v2H0z"/></symbol></defs>` +
      `<style>${selector}{mask:url(#m)}</style>${nestedGroups('<rect width="10" height="10"/>', depth)}<use href="#s"/></svg>`;
    const started = Date.now();
    isAccepted(svg, `depth ${depth}, ${steps} steps`);
    assert.ok(Date.now() - started < 5_000, `depth ${depth}, ${steps} steps exceeded 5s`);
  }
});

test('a long matching descendant selector counts like its single compound', () => {
  const depth = 32;
  const selector = [...Array.from({ length: depth }, () => 'g'), 'rect'].join(' ');
  const shapes = '<rect width="100" height="100"/><rect width="100" height="100"/>';
  const desc = workloadDetail(maskChain(`<style>${selector}{mask:url(#m)}</style>${nestedGroups(shapes, depth)}`), /32766/, 'descendant');
  const comp = workloadDetail(maskChain(`<style>rect{mask:url(#m)}</style>${nestedGroups(shapes, depth)}`), /32766/, 'compound');
  assert.equal(desc, comp);
});

test('a selector form the policy cannot attribute is refused, never dropped', () => {
  for (const [name, selector, construct] of [
    ['attribute selector', 'rect[fill]', /an attribute selector/],
    ['pseudo-class', 'rect:hover', /the pseudo-class ':hover'/],
    ['pseudo-element', 'rect::before', /the pseudo-element '::before'/],
    ['adjacent sibling', 'g + g', /adjacent-sibling/],
    ['general sibling', 'g ~ g', /general-sibling/],
    ['namespace', 'svg|rect', /namespace-qualified/],
    ['escaped identifier', '.a\\:b', /escaped identifier/],
  ] as const) {
    const inspection = inspectSvg(
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style>${selector}{mask:url(#m)}</style><rect width="10" height="10"/></svg>`),
    );
    if (inspection.ok) assert.fail(`${name}: silently ignored`);
    assert.equal(inspection.refusal.reason, 'svg-css', `${name}: ${inspection.refusal.detail}`);
    assert.match(inspection.refusal.detail, construct, `${name}: ${inspection.refusal.detail}`);
  }
});
