/**
 * Pele diagram security & author-directive refusal matrix: decision C refusals
 * for `style`/`classDef`/`linkStyle`, fixed-set collision & provenance checks,
 * author themes, hostile labels, and malformed/unsafe upstream SVG rejection.
 */

import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import type * as Pele from 'pele';

vi.mock('pele', async (importOriginal) => {
  const actual = await importOriginal<typeof Pele>();
  return { ...actual, render: vi.fn<typeof Pele.render>(actual.render) };
});

import { parse as parsePele, render as renderPele } from 'pele';
import { DiagramError } from '../src/lib/diagram-error.ts';
import { renderDiagram } from '../src/lib/pele-render.ts';
import {
  AUTHORED_PAINT,
  AUTHORED_SIZE,
  BRANCH_FIXTURES,
  DIAGRAMS,
  assertCleanDiagramSvg,
  declarationsOf,
  inspectSvgMarkup,
} from './support/diagram-engine.ts';

afterEach(() => {
  vi.mocked(renderPele).mockReset();
});

function elementDeclarations(source: string): string[] {
  return inspectSvgMarkup(renderPele(source, { idPrefix: 'collision', links: false, images: false }).svg)
    .elements.slice(1)
    .flatMap(({ attributes }) => (attributes['style'] === undefined ? [] : declarationsOf(attributes['style'])));
}

async function refuse(source: string): Promise<DiagramError> {
  const failure: unknown = await renderDiagram(source, 'author-probe', 'Author probe').then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof DiagramError, 'adapter published an author declaration instead of refusing');
  assert.equal(failure.source, source);
  return failure;
}

async function expectAuthorRefused(
  source: string,
  declaration: string,
  origin: 'style' | 'classDef' | 'linkStyle',
): Promise<void> {
  const failure = await refuse(source);
  assert.ok(failure.message.includes(declaration), `missing ${declaration}: ${failure.message}`);
  assert.ok(failure.message.includes(`an author '${origin}' directive`), `wrong origin '${origin}': ${failure.message}`);
  assert.ok(failure.message.includes("remove it or rewrite it with pele's native syntax"), failure.message);
  assert.ok(!failure.message.includes('DIAGRAM_ENGINE'), failure.message);
}

const faceSource = (property: string, value: string): string =>
  `flowchart TD\n A[Reader] --> B[Site]\n style A ${property}:${value}`;
const stateFaceSource = (property: string, value: string): string =>
  `stateDiagram-v2\n  A --> B\n  style A ${property}:${value}`;
const blockFaceSource = (property: string, value: string): string =>
  `block-beta\n  columns 2\n  A B\n  style A ${property}:${value}`;

// --- Authored style/directive refusals ----------------------------------------

test('Pele refuses an authored font-size instead of converting it to an attribute', async () => {
  const original = inspectSvgMarkup(renderPele(AUTHORED_SIZE, { idPrefix: 'authored', links: false, images: false }).svg);
  assert.ok(original.elements.some(({ attributes }) => attributes['style']?.includes('font-size:40px')));
  await expectAuthorRefused(AUTHORED_SIZE, 'font-size: 40px', 'style');
});

test('Pele refuses an authored paint declaration, naming the declaration it meets', async () => {
  const rawStyles = inspectSvgMarkup(renderPele(AUTHORED_PAINT, { idPrefix: 'declared', links: false, images: false }).svg)
    .elements.flatMap(({ attributes }) => attributes['style'] ?? [])
    .join(' ');
  assert.match(rawStyles, /fill:#ff0000/);
  assert.match(rawStyles, /font-weight:600/);
  await expectAuthorRefused(AUTHORED_PAINT, 'fill: #ff0000', 'style');
});

test('Pele refuses an authored literal radius rather than choose between it and the rounding class', async () => {
  const source = faceSource('rx', '8px');
  assert.match(renderPele(source, { idPrefix: 'literal-radius', links: false, images: false }).svg, /style="rx:var\(--_r\);rx:8px;"/);
  await expectAuthorRefused(source, 'rx: 8px', 'style');
});

test('Pele refuses an authored declaration the renderer itself would have dropped', async () => {
  const source = faceSource('fill', 'not-a-color');
  const node = inspectSvgMarkup(renderPele(source, { idPrefix: 'declared-invalid', links: false, images: false }).svg)
    .elements.find(({ attributes }) => attributes['style']?.includes('fill:not-a-color'));
  assert.ok(node && node.attributes['fill'] === 'var(--_s)');
  await expectAuthorRefused(source, 'fill: not-a-color', 'style');
});

test('Pele refuses a negative declaration even where the renderer keeps the value', async () => {
  const source = faceSource('letter-spacing', '-2px');
  assert.match(renderPele(source, { idPrefix: 'negative-kept', links: false, images: false }).svg, /style="letter-spacing:-2px;"/);
  await expectAuthorRefused(source, 'letter-spacing: -2px', 'style');
});

test('Pele refuses the authored unitless radius the r3 sweep projected', async () => {
  const source = faceSource('rx', '4');
  assert.match(renderPele(source, { idPrefix: 'unitless-radius', links: false, images: false }).svg, /style="rx:var\(--_r\);rx:4;"/);
  await expectAuthorRefused(source, 'rx: 4', 'style');
});

test('Pele refuses an authored word-spacing declaration the emit allowlist used to reject by name', async () => {
  const source = faceSource('word-spacing', '-2px');
  assert.match(renderPele(source, { idPrefix: 'word-spacing', links: false, images: false }).svg, /style="word-spacing:-2px;"/);
  await expectAuthorRefused(source, 'word-spacing: -2px', 'style');
});

const REFUSED_DECLARATIONS: ReadonlyArray<{ graph: 'state' | 'block'; property: string; value: string }> = [
  { graph: 'state', property: 'rx', value: 'clamp(4px)' },
  { graph: 'state', property: 'rx', value: 'calc(4px)' },
  { graph: 'state', property: 'rx', value: 'calc(0px - 4px)' },
  { graph: 'state', property: 'stroke-width', value: 'calc(4px)' },
  { graph: 'state', property: 'fill', value: 'var(--pele-accent)' },
  { graph: 'state', property: 'fill', value: 'rgb(from red r g b)' },
  { graph: 'state', property: 'fill', value: 'rgb(calc(255) 0 0)' },
  { graph: 'block', property: 'rx', value: 'calc(4px)' },
];

test.each(REFUSED_DECLARATIONS)(
  'Pele refuses the reachable authored declaration $graph $property:$value',
  async ({ graph, property, value }) => {
    const source = graph === 'state' ? stateFaceSource(property, value) : blockFaceSource(property, value);
    const { svg } = renderPele(source, { idPrefix: 'refused-declaration', links: false, images: false });
    assert.ok(inspectSvgMarkup(svg).elements.some(({ attributes }) => attributes['style']?.includes(`${property}:${value}`)));
    await expectAuthorRefused(source, `${property}: ${value}`, 'style');
  },
);

test.each([
  ['classDef', 'flowchart TD\n A[Reader] --> B[Site]\n classDef red fill:#ff0000,stroke:#00ff00\n class A red', 'fill:#ff0000', 'fill: #ff0000'],
  ['linkStyle', 'flowchart TD\n A[Reader] --> B[Site]\n linkStyle 0 stroke:#5b7bd5,stroke-width:4px', 'stroke:#5b7bd5', 'stroke: #5b7bd5'],
] as const)('Pele refuses a %s declaration the same way as an authored style', async (origin, source, written, named) => {
  const { svg } = renderPele(source, { idPrefix: 'refused-directive', links: false, images: false });
  assert.ok(inspectSvgMarkup(svg).elements.some(({ attributes }) => attributes['style']?.includes(written)));
  await expectAuthorRefused(source, named, origin);
});

// --- Fixed-set collisions, treemap/quadrant classDef, & provenance ------------

const COLLIDING_DECLARATIONS: ReadonlyArray<{
  name: string;
  origin: 'style' | 'classDef';
  source: string;
  control: string;
  refused: string;
}> = [
  { name: 'stateDiagram-v2 style', origin: 'style', source: 'stateDiagram-v2\n  A --> B\n  style A rx:var(--_r)', control: 'stateDiagram-v2\n  A --> B', refused: 'rx: var(--_r)' },
  { name: 'stateDiagram-v2 style, the property laundered by pele’s writer', origin: 'style', source: 'stateDiagram-v2\n  A --> B\n  style A RX:var(--_r)', control: 'stateDiagram-v2\n  A --> B', refused: 'RX: var(--_r)' },
  { name: 'stateDiagram-v2 style, whitespace laundered by pele’s writer', origin: 'style', source: 'stateDiagram-v2\n  A --> B\n  style A rx : var(--_r)', control: 'stateDiagram-v2\n  A --> B', refused: 'rx: var(--_r)' },
  { name: 'stateDiagram-v2 classDef', origin: 'classDef', source: 'stateDiagram-v2\n  A --> B\n  classDef red rx:var(--_r)\n  class A red', control: 'stateDiagram-v2\n  A --> B', refused: 'rx: var(--_r)' },
  { name: 'classDiagram style', origin: 'style', source: 'classDiagram\n  class Artifact { +slug }\n  Artifact <|-- Note\n  style Artifact rx:var(--_r)', control: 'classDiagram\n  class Artifact { +slug }\n  Artifact <|-- Note', refused: 'rx: var(--_r)' },
  { name: 'block style', origin: 'style', source: 'block-beta\n  columns 2\n  A B\n  style A rx:var(--_r)', control: 'block-beta\n  columns 2\n  A B', refused: 'rx: var(--_r)' },
  { name: 'block classDef', origin: 'classDef', source: 'block-beta\n  columns 2\n  A B\n  classDef red rx:var(--_r)\n  class A red', control: 'block-beta\n  columns 2\n  A B', refused: 'rx: var(--_r)' },
  { name: 'block style on a nested composite’s child (r8)', origin: 'style', source: 'block-beta\n  columns 1\n  block:outer\n    A\n  end\n  style A rx:var(--_r)', control: 'block-beta\n  columns 1\n  block:outer\n    A\n  end', refused: 'rx: var(--_r)' },
  { name: 'usecase style', origin: 'style', source: 'usecase-beta\na\n  style a rx:var(--_r)', control: 'usecase-beta\na', refused: 'rx: var(--_r)' },
  { name: 'usecase classDef', origin: 'classDef', source: 'usecase-beta\na\n  classDef red rx:var(--_r)\n  class a red', control: 'usecase-beta\na', refused: 'rx: var(--_r)' },
];

test.each(COLLIDING_DECLARATIONS)(
  'Pele refuses the authored fixed-set collision: $name',
  async ({ origin, source, control, refused }) => {
    const member = 'rx: var(--_r)';
    assert.ok(
      elementDeclarations(source).filter((d) => d === member).length >
        elementDeclarations(control).filter((d) => d === member).length,
    );
    await expectAuthorRefused(source, refused, origin);
  },
);

test('Pele refuses an authored underline the element set now accepts as pele’s static member', async () => {
  const source = 'flowchart TD\n  A[Reader] --> B[Site]\n  style A text-decoration:underline';
  const control = 'flowchart TD\n  A[Reader] --> B[Site]';
  assert.equal(elementDeclarations(control).filter((d) => d === 'text-decoration: underline').length, 0);
  assert.ok(elementDeclarations(source).filter((d) => d === 'text-decoration: underline').length > 0);
  await expectAuthorRefused(source, 'text-decoration: underline', 'style');
});

test('Pele refuses an authored clamp an unused classDef retains, which the output never carries', async () => {
  const source = BRANCH_FIXTURES['treemapClampVisible']! + '  classDef red rx:min(var(--_r),0px)';
  const model = parsePele(source);
  if (model.type !== 'treemap') throw new Error('not a treemap');
  assert.deepEqual([...model.classes], [['red', ['rx:min(var(--_r)', '0px)']]]);
  const declarations = elementDeclarations(source);
  assert.ok(declarations.includes('rx: min(var(--_r),0.5px)'));
  assert.ok(!declarations.includes('rx: min(var(--_r),0px)'));
  await expectAuthorRefused(source, 'rx: min(var(--_r), 0px)', 'classDef');
});

test('Pele refuses an authored clamp an applied treemap classDef forwards intact', async () => {
  const source = 'treemap-beta\n  "A": 1:::red\n  "B": 100000\n  classDef red rx:min(var(--_r)\\,3.99px)';
  const model = parsePele(source);
  if (model.type !== 'treemap') throw new Error('not a treemap');
  assert.deepEqual([...model.classes], [['red', ['rx:min(var(--_r),3.99px)']]]);
  assert.ok(elementDeclarations(source).includes('rx: min(var(--_r),3.99px)'));
  const unapplied = elementDeclarations(source.replace(':::red', ''));
  assert.ok(unapplied.includes('rx: min(var(--_r),0px)') && !unapplied.includes('rx: min(var(--_r),3.99px)'));
  await expectAuthorRefused(source, 'rx: min(var(--_r),3.99px)', 'classDef');
});

test('Pele refuses an unused quadrant classDef, which the output never carries', async () => {
  const source = 'quadrantChart\n  A: [0.3, 0.6]\n  classDef red color:#ff0000';
  const model = parsePele(source);
  if (model.type !== 'quadrantChart') throw new Error('not a quadrantChart');
  assert.deepEqual([...model.classes], [['red', { color: '#ff0000' }]]);
  assert.deepEqual(elementDeclarations(source).filter((d) => d !== 'rx: var(--_r)'), []);
  await expectAuthorRefused(source, 'color: #ff0000', 'classDef');
});

test('Pele refuses a quadrant classDef applied to a point, naming the definition it compiled from', async () => {
  const source = 'quadrantChart\n  A:::red: [0.3, 0.6]\n  classDef red color:#ff0000';
  assert.ok(elementDeclarations(source).includes('fill: #ff0000'));
  await expectAuthorRefused(source, 'color: #ff0000', 'classDef');
});

test('Pele refuses the quadrant properties its parser validates one by one', async () => {
  const source = 'quadrantChart\n  A: [0.3, 0.6]\n  classDef red radius:5,stroke-color:#00ff00,stroke-width:2px';
  const model = parsePele(source);
  if (model.type !== 'quadrantChart') throw new Error('not a quadrantChart');
  assert.deepEqual([...model.classes], [['red', { radius: 5, strokeColor: '#00ff00', strokeWidth: '2px' }]]);
  await expectAuthorRefused(source, 'radius: 5, stroke-color: #00ff00, stroke-width: 2px', 'classDef');
});

test.each([
  ['a class tagged default at creation', 'classDiagram\n  class A\n  classDef default fill:#ff0000'],
  [
    'a requirement’s applied class',
    'requirementDiagram\n  requirement test_req {\n  id: 1\n  text: privacy\n  risk: high\n  verifymethod: test\n  }\n' +
      '  classDef red fill:#ff0000\n  class test_req red',
  ],
])('Pele reports the copied classDef as the classDef directive that carried it: %s', async (_name, source) => {
  assert.ok(elementDeclarations(source).includes('fill: #ff0000'));
  await expectAuthorRefused(source, 'fill: #ff0000', 'classDef');
});

test('Pele refuses an author theme, which writes --pele-series-* into the root block', async () => {
  const source = '%%{init: {"themeVariables": {"pie1": "#ff0000"}}}%%\npie title Sources\n  "Notes" : 45';
  const failure = await refuse(source);
  assert.ok(failure.message.includes('--pele-series-1: #ff0000'));
  assert.ok(failure.message.includes('root style declaration'));
  assert.ok(failure.message.includes('remove the theme directive'));
  assert.ok(!failure.message.includes('DIAGRAM_ENGINE'));
});

// --- Unsafe upstream SVG & hostile labels -------------------------------------

const SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10">';
test.each([
  ['empty', ''],
  ['whitespace', ' \n '],
  ['empty SVG', `${SVG_OPEN}</svg>`],
  ['wrong root', '<div>not SVG</div>'],
  ['malformed XML', `${SVG_OPEN}<path></svg>`],
  ['script', `${SVG_OPEN}<script>alert(1)</script></svg>`],
  ['style element', `${SVG_OPEN}<style>path { fill: red }</style><path d="M0 0L1 1"/></svg>`],
  ['event', `${SVG_OPEN}<path onload="alert(1)" d="M0 0L1 1"/></svg>`],
  ['foreign namespace', `${SVG_OPEN}<path xmlns="http://www.w3.org/1999/xhtml"/></svg>`],
  ['external href', `${SVG_OPEN}<a href="https://example.invalid/"><text>link</text></a></svg>`],
  ['external paint', `${SVG_OPEN}<path fill="url(https://example.invalid/p.svg#paint)" d="M0 0L1 1"/></svg>`],
  ['fallback external paint', `${SVG_OPEN}<path fill="var(--paint,url(https://example.invalid/p.svg#paint))" d="M0 0L1 1"/></svg>`],
  ['escaped external paint', `${SVG_OPEN}<path fill="u\\72l(https://example.invalid/p.svg#paint)" d="M0 0L1 1"/></svg>`],
  ['element style declaration', `${SVG_OPEN}<path style="fill:red" d="M0 0L1 1"/></svg>`],
  ['unknown root declaration', `${SVG_OPEN.replace('>', ' style="color:red">')}<path d="M0 0L1 1"/></svg>`],
  ['fixed declaration with another value', `${SVG_OPEN.replace('>', ' style="--_bg:var(--not-pele-bg)">')}<path d="M0 0L1 1"/></svg>`],
  ['DOCTYPE', `<!DOCTYPE svg [<!ENTITY probe SYSTEM "file:///nonexistent-diagram-canary">]>${SVG_OPEN}<text>&probe;</text></svg>`],
  ['stylesheet instruction', `<?xml-stylesheet href="https://example.invalid/s.css"?>${SVG_OPEN}<path d="M0 0L1 1"/></svg>`],
])('Pele rejects unsafe or blank upstream output: %s', async (_name, svg) => {
  vi.mocked(renderPele).mockReturnValueOnce({
    svg,
    width: 10,
    height: 10,
    links: [],
    type: 'flowchart',
    mermaidType: 'flowchart-v2',
  });
  const source = DIAGRAMS['flowchart']!;
  await assert.rejects(
    () => renderDiagram(source, 'unsafe', 'Unsafe'),
    (error: unknown) => error instanceof DiagramError && error.source === source,
  );
});

test('Pele treats hostile label text and accessible names as text, not markup', async () => {
  const name = '"><script>alert(1)</script><svg onload="alert(2)">';
  const svg = await renderDiagram('flowchart TD\n A["Reader <img src=x onerror=alert(1)>"] --> B[Site]', 'hostile', name);
  assertCleanDiagramSvg(svg);
  assert.equal(inspectSvgMarkup(svg).root['aria-label'], name);
  assert.match(inspectSvgMarkup(svg).text, /Reader/);
});
