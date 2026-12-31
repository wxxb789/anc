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

/** The `<use>` instance count an over-budget document was refused for. */
function instances(svg: string, label = svg): number {
  const inspection = inspectSvg(Buffer.from(svg));
  if (inspection.ok) return assert.fail(`${label}: accepted instead of svg-workload`);
  assert.equal(inspection.refusal.reason, 'svg-workload', `${label}: ${inspection.refusal.detail}`);
  const count = /creates (\d+) instances/.exec(inspection.refusal.detail)?.[1];
  assert.ok(count, `${label}: ${inspection.refusal.detail}`);
  return Number(count);
}

/** Why the policy refuses a document, or `undefined` when it accepts it. */
function refusal(svg: string): string | undefined {
  const inspection = inspectSvg(Buffer.from(svg));
  return inspection.ok ? undefined : inspection.refusal.detail;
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
  assert.equal(instances(useChain(17)), 131071);
  assert.equal(refusal(useChain(14)), undefined);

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
  assert.equal(instances(useChain(17, 'l:href', ns)), instances(useChain(17)));
  assert.equal(instances(useChain(17)), 131071);

  const positive = await prepareSvg(Buffer.from(useChain(2, 'l:href', ns)));
  if (!positive.ok) assert.fail(`${positive.reason} ${positive.detail ?? ''}`);
  assert.deepEqual(positive.image.dimensions, { width: 200, height: 200 });
});

test.for([
  ['mask', '<mask id="d"><use href="#s0"/></mask>', '<rect width="100" height="100" mask="url(#d)"/>'],
  ['pattern', '<pattern id="d" width="10" height="10"><use href="#s0"/></pattern>', '<rect width="100" height="100" fill="url(#d)"/>'],
  ['clipPath', '<clipPath id="d"><use href="#s0"/></clipPath>', '<rect width="100" height="100" clip-path="url(#d)"/>'],
  ['marker', '<marker id="d"><use href="#s0"/></marker>', '<path d="M0 0L10 10" stroke="#161b21" marker-start="url(#d)"/>'],
  ['filter', '<filter id="d"><use href="#s0"/></filter>', '<rect width="100" height="100" filter="url(#d)"/>'],
] as const)('a drawn reference into %s counts the <use> instances it renders', ([, container, drawn]) => {
  assert.equal(instances(referencedChain(container, drawn)), 131071);
});

test('an unreferenced definition container contributes no use instances', () => {
  assert.equal(refusal(referencedChain('<mask id="d"><use href="#s0"/></mask>', '<rect width="100" height="100"/>')), undefined);
});

test('a shallow use chain reached through a mask still renders', async () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>${symbolChain(2)}` +
    `<mask id="m"><rect width="100" height="100" fill="#ffffff"/><use href="#s0"/></mask></defs>` +
    `<rect width="100" height="100" fill="#8ad884" mask="url(#m)"/></svg>`;
  assert.equal(refusal(svg), undefined);
  const rendered = await prepareSvg(Buffer.from(svg));
  if (!rendered.ok) assert.fail(rendered.reason);
  assert.deepEqual(rendered.image.dimensions, { width: 200, height: 200 });
});

// --- Patterns, inheritance, & markers -----------------------------------------

test('a pattern template href is an edge, in both spellings and as repeated content', () => {
  const drawn = '<rect width="100" height="100" fill="url(#alias)"/>';
  const started = Date.now();
  for (const alias of [
    '<pattern id="alias" width="10" height="10"><use href="#s0"/></pattern>',
    '<pattern id="alias" xlink:href="#p"/>',
    '<pattern id="alias" href="#p"/>',
  ]) {
    assert.equal(instances(patternedChain(drawn, 17, alias)), 131071, alias);
  }
  assert.ok(Date.now() - started < 5_000, 'template-edge walk was not linear');
});

const twoRects = (attributes: string): string =>
  `<rect width="50" height="100" ${attributes}/><rect x="50" width="50" height="100" ${attributes}/>`;

test('an inherited fill on a group counts like an attribute on each child', () => {
  const started = Date.now();
  for (const body of [
    twoRects('fill="url(#p)"'),
    `<g fill="url(#p)">${twoRects('')}</g>`,
    `<g style="fill:url(#p)">${twoRects('')}</g>`,
    `<style>g{fill:url(#p)}</style><g>${twoRects('')}</g>`,
  ]) {
    assert.equal(instances(patternedChain(body, 14)), 32766, body);
  }
  assert.ok(Date.now() - started < 5_000, 'inherited-reference walk was not linear');
});

test.for(['stroke', 'marker-start'])('an inherited %s reference multiplies like fill', (property) => {
  const shapes = '<path d="M0 10h100" fill="none"/><path d="M0 20h100" fill="none"/>';
  assert.equal(instances(patternedChain(`<g ${property}="url(#p)">${shapes}</g>`, 14)), 32766);
});

const mid = (d: string): string => `<path d="${d}" marker-mid="url(#m)"/>`;
const zigzag = '<path d="M0 0L10 10L20 0L30 10"/>';

test.for([
  // [marker placements, shape, symbol levels, refused instance count]
  ['a path', mid('M0 0L10 10L20 0L30 10'), 14, 32766],
  ['a polyline', '<polyline points="0,0 10,10 20,0 30,10" marker-mid="url(#m)"/>', 14, 32766],
  ['a 3-point polygon', '<polygon points="0,0 10,10 20,0" marker-mid="url(#m)"/>', 14, 32766],
  ['a 4-point polygon', '<polygon points="0,0 10,10 20,0 30,10" marker-mid="url(#m)"/>', 14, 49149],
  ['the closing vertex of a 2-vertex path', mid('M0 0L10 10Z'), 15, 32767],
  ['the closing vertex of a 3-vertex path', mid('M0 0L10 10L20 20Z'), 14, 32766],
  ['the implicit start after a closepath', mid('M0 0Z L10 10 L20 20 L30 30'), 14, 32766],
  ['one placement over the cap', '<path d="M0 0L10 10" marker-start="url(#m)"/>', 15, 32767],
  ['marker-start once per subpath', '<path d="M0 0L10 10 M20 20L30 30" marker-start="url(#m)"/>', 14, 32766],
  ['marker-end once per subpath', '<path d="M0 0L10 10 M20 20L30 30" marker-end="url(#m)"/>', 14, 32766],
  ['an inherited marker-mid per path, not per group', `<g marker-mid="url(#m)">${zigzag}${zigzag}</g>`, 14, 65532],
  ['all three slots of the shorthand', '<path d="M0 0L10 10L20 0L30 10" style="marker:url(#m)"/>', 14, 65532],
  ['the token-count bound of an unparseable path', mid('M0 0L10 10 !!!'), 14, 65532],
] as const)('a marker is multiplied by %s', ([, body, levels, expected]) => {
  assert.equal(instances(markerChain(body, levels)), expected);
});

test.for([
  ['a 2-vertex path has no interior vertex', mid('M0 0L10 10'), 15],
  ['a line has no interior vertex', '<line x1="0" y1="0" x2="10" y2="10" marker-mid="url(#m)"/>', 15],
  ['one placement is at the cap', '<path d="M0 0L10 10" marker-start="url(#m)"/>', 14],
  ['two subpaths have no interior vertex', mid('M0 0L10 10 M20 20L30 30'), 15],
] as const)('a marker stays inside the budget when %s', ([, body, levels]) => {
  assert.equal(refusal(markerChain(body, levels)), undefined);
});

test('compact arc flags cannot under-count marker placements', () => {
  const compact = mid('M0 0A10 10 0 0110 10 10 10 0 0120 20 10 10 0 0130 30 10 10 0 0140 40');
  const spaced = mid('M0 0A10 10 0 0 1 10 10A10 10 0 0 1 20 20A10 10 0 0 1 30 30A10 10 0 0 1 40 40');
  assert.equal(instances(markerChain(compact, 13)), 49146);
  assert.equal(instances(markerChain(spaced, 13)), 90101);
});

const dotMarked = (d: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs><symbol id="dot"><circle cx="1" cy="1" r="1"/></symbol><marker id="m"><use href="#dot"/></marker></defs>${mid(d)}</svg>`;

test('a compact arc, and many vertices with a one-instance marker, stay inside the budget', () => {
  assert.equal(refusal(dotMarked('M0 0A10 10 0 0110 10')), undefined);
  const commands = Array.from({ length: 999 }, (_, i) => `L${i + 1} ${i % 2}`).join('');
  assert.equal(refusal(dotMarked(`M0 0${commands}`)), undefined);
});

test('a nearer declaration suppresses the inherited reference', () => {
  for (const body of [`<g fill="url(#p)"><g fill="none">${twoRects('')}</g></g>`, `<g fill="url(#p)">${twoRects('fill="none"')}</g>`]) {
    assert.equal(refusal(patternedChain(body, 14)), undefined, body);
  }
});

const inherited = (children: string, prefix = ''): string => patternedChain(`${prefix}<g fill="url(#p)">${children}</g>`, 14);

test('a CSS-wide keyword does not erase the inherited reference', () => {
  for (const svg of [
    inherited(twoRects('fill="inherit"')),
    inherited(twoRects('fill="inherit"'), '<style>rect{fill:inherit}</style>'),
    inherited(twoRects(String.raw`fill="\69 nherit"`)),
    patternedChain(String.raw`<g style="f\69 ll:url(#p)">` + `${twoRects('')}</g>`, 14),
  ]) {
    assert.equal(instances(svg), 32766);
  }
  assert.equal(refusal(inherited(twoRects('fill="initial"'))), undefined);
});

test('a value that only parses keeps the inherited reference like inherit does', () => {
  for (const svg of [
    ...['inherit', 'bogus', 'transparent', 'Canvas', 'rgb(calc(255),0,0)', 'hwb(0 0% 0%)', String.raw`\72 ed`].map((fill) =>
      inherited(twoRects(`fill="${fill}"`)),
    ),
    inherited(twoRects('style="fill:bogus"')),
    inherited(twoRects(''), '<style>rect{fill:bogus}</style>'),
  ]) {
    assert.equal(instances(svg), 32766, svg.slice(-300));
  }
});

test('a provable non-reference paint suppresses the inherited pattern', () => {
  const values = ['#f00', 'none', 'rgb(255,0,0)', 'rgba(255,0,0,.5)', 'rgb(255 0 0 / 50%)', 'hsl(0deg 100% 50%)', 'currentColor', 'red', 'rebeccapurple', 'initial'];
  for (const value of values) assert.equal(refusal(inherited(twoRects(`fill="${value}"`))), undefined, value);
  assert.equal(refusal(inherited(twoRects('style="fill:currentColor"'))), undefined);
  assert.equal(refusal(inherited(twoRects(''), '<style>rect{fill:rgb(255,0,0)}</style>')), undefined);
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
  assert.equal(instances(svg), 32767);
});

test('a shallow inherited reference still renders through librsvg', async () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs>` +
    `<linearGradient id="g"><stop offset="0" stop-color="#8ad884"/><stop offset="1" stop-color="#86c8e6"/></linearGradient>` +
    `<symbol id="dot"><circle cx="5" cy="5" r="5"/></symbol></defs>` +
    `<g fill="url(#g)"><rect width="100" height="100"/><use href="#dot" x="10" y="10"/></g></svg>`;
  assert.equal(refusal(svg), undefined);
  const rendered = await prepareSvg(Buffer.from(svg));
  if (!rendered.ok) assert.fail(`${rendered.reason} ${rendered.detail ?? ''}`);
  assert.deepEqual(rendered.image.dimensions, { width: 200, height: 200 });
});

// --- Stylesheet selector attribution ------------------------------------------

const masked = (body: string, style = ''): string => maskChain(style === '' ? body : `<style>${style}</style>${body}`);
const shape = (attributes = ''): string => `<rect width="100" height="100" ${attributes}/>`;

test('a stylesheet reference is counted once per matched element, like the attribute spelling', () => {
  assert.equal(instances(masked(shape('mask="url(#m)"').repeat(2))), 32766);
  assert.equal(instances(masked(shape().repeat(2), 'rect{mask:url(#m)}')), 32766);
});

test('a one-consumer stylesheet reference stays inside the budget and renders', async () => {
  const svg = masked(shape('fill="#8ad884"'), 'rect{mask:url(#m)}');
  assert.equal(refusal(svg), undefined);
  const rendered = await prepareSvg(Buffer.from(svg));
  if (!rendered.ok) assert.fail(rendered.reason);
  assert.deepEqual(rendered.image.dimensions, { width: 200, height: 200 });
});

test('a stylesheet rule that matches no element contributes no reference', () => {
  assert.equal(refusal(masked(shape('mask="url(#m)"'), '.absent{mask:url(#m)}')), undefined);
});

test.for([
  ['class selectors', '.shape{mask:url(#m)}', shape('class="shape"').repeat(2)],
  ['id selectors', '#same{mask:url(#m)}', shape('id="same"').repeat(2)],
  ['two declarations on one element', 'rect{mask:url(#m);filter:url(#m)}', shape()],
  ['a selector list matching twice, once', '.shape, rect{mask:url(#m)}', shape('class="shape"').repeat(2)],
  ['descendant selectors by subject', 'g rect{mask:url(#m)}', `<g>${shape()}</g>`.repeat(2)],
  ['child selectors by subject', 'g > rect{mask:url(#m)}', `<g>${shape()}</g>`.repeat(2)],
] as const)('a stylesheet reference is attributed for %s', ([, style, body]) => {
  assert.equal(instances(masked(body, style)), 32766);
});

test('a long descendant selector is matched in polynomial time', () => {
  for (const [depth, steps] of [[32, 8], [32, 12], [40, 10]] as const) {
    const selector = ['missing', ...Array.from({ length: steps }, () => 'g'), 'rect'].join(' ');
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs>` +
      `<mask id="m"><path d="M0 0h10v10H0z" fill="#ffffff"/></mask><symbol id="s"><path d="M0 0h2v2H0z"/></symbol></defs>` +
      `<style>${selector}{mask:url(#m)}</style>${nestedGroups('<rect width="10" height="10"/>', depth)}<use href="#s"/></svg>`;
    const started = Date.now();
    assert.equal(refusal(svg), undefined, `depth ${depth}, ${steps} steps`);
    assert.ok(Date.now() - started < 5_000, `depth ${depth}, ${steps} steps exceeded 5s`);
  }
});

test('a long matching descendant selector counts like its single compound', () => {
  const selector = [...Array.from({ length: 32 }, () => 'g'), 'rect'].join(' ');
  for (const rule of [`${selector}{mask:url(#m)}`, 'rect{mask:url(#m)}']) {
    assert.equal(instances(masked(nestedGroups(shape().repeat(2), 32), rule)), 32766, rule);
  }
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
