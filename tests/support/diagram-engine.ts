/**
 * Shared Pele diagram fixtures, SVG inspection, CSS declaration parsing, and
 * Chromium page harness for `diagram-engine*.test.ts`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseCss } from 'css-tree';
import { SaxesParser } from 'saxes';
import type { Browser, Page } from 'playwright';

export const DIAGRAMS: Readonly<Record<string, string>> = {
  flowchart: 'graph TD\n  A[Reader] --> B[Site]',
  sequence: 'sequenceDiagram\n  Reader->>Site: request\n  Site-->>Reader: html',
  class: 'classDiagram\n  class Artifact { +slug }\n  Artifact <|-- Note',
  state: 'stateDiagram-v2\n  [*] --> Draft\n  Draft --> [*]',
  entityRelationship: 'erDiagram\n  NOTE ||--o{ EDGE : has',
  journey: 'journey\n  title Read\n  section Visit\n    Open: 5: Reader',
  gantt: 'gantt\n  title Wave\n  dateFormat YYYY-MM-DD\n  section Build\n  Render :a1, 2026-01-01, 5d',
  pie: 'pie title Sources\n  "Notes" : 45\n  "Manual" : 30',
  quadrant: 'quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  A: [0.3, 0.6]',
  gitGraph: 'gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev',
  mindmap: 'mindmap\n  root((corpus))\n    notes\n    tags',
  timeline: 'timeline\n  title History\n  2024 : Start\n  2025 : Ship',
  sankey: 'sankey-beta\nA,B,10\nB,C,5',
  xyChart: 'xychart-beta\n  title "Load"\n  x-axis [a, b, c]\n  bar [1, 2, 3]',
  block: 'block-beta\n  columns 2\n  A B',
  packet: 'packet-beta\n0-7: "Head"\n8-15: "Body"',
  architecture: 'architecture-beta\n  group api(cloud)[API]\n  service db(database)[DB] in api',
  treemap: 'treemap-beta\n"Root"\n  "A": 10\n  "B": 20',
  radar: 'radar-beta\n  axis a["A"], b["B"], c["C"]\n  curve x["X"]{1, 2, 3}',
  kanban: 'kanban\n  Todo\n    task1[Write]',
  c4: 'C4Context\n  title Sys\n  Person(a, "Reader")\n  System(b, "Site")\n  Rel(a, b, "reads")',
  requirement: 'requirementDiagram\n  requirement test_req {\n  id: 1\n  text: privacy\n  risk: high\n  verifymethod: test\n  }',
  info: 'info',
};

export const BRANCH_FIXTURES: Readonly<Record<string, string>> = {
  classStaticMember: 'classDiagram\n  class A {\n    +count$\n  }\n',
  treemapClampZero: 'treemap-beta\n  "A": 1\n  "B": 100000\n',
  treemapClampVisible: 'treemap-beta\n  "A": 1000\n  "B": 100000\n',
};

export const DIRECTIVE_FREE_FIXTURES: ReadonlyArray<readonly [name: string, source: string]> = [
  ...Object.entries(DIAGRAMS),
  ...Object.entries(BRANCH_FIXTURES),
];

export const AUTHORED_SIZE = 'flowchart TD\n A[Reader] --> B[Site]\n style A font-size:40px';
export const AUTHORED_PAINT =
  'flowchart TD\n A[Reader] --> B[Site]\n style A fill:#ff0000,stroke:#00ff00,' +
  'stroke-width:3px,font-weight:600,font-style:italic,font-family:Georgia,letter-spacing:2px,opacity:0.5';
export const CRIT_GANTT = 'gantt\n  dateFormat YYYY-MM-DD\n  section Build\n  Render :crit, a1, 2026-01-01, 5d';

const CORPUS_FILES = [
  'docs/core-design/architecture.md',
  'example/guides/feature-showcase.md',
  'tests/fixtures/markdown/kitchen-sink.md',
] as const;

export function corpusDiagrams(): { path: string; source: string }[] {
  const diagrams = CORPUS_FILES.flatMap((path) =>
    [...readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').matchAll(/```mermaid\n([\s\S]*?)```/g)].map(
      (match) => ({ path, source: match[1]! }),
    ),
  );
  assert.equal(diagrams.length, 3, 'the real corpus no longer carries the three diagrams this build reads');
  for (const { path, source } of diagrams) {
    assert.notEqual(source.trim(), '', `${path} carries an empty diagram`);
  }
  return diagrams;
}

/**
 * Census corpus: 23-type matrix, branch fixtures, real corpus diagrams, and two
 * load-bearing authored-paint probes (`AUTHORED_PAINT` produces `--_w`,
 * `--pele-bold-weight`, and `--pele-fg-on-light`; `fill:#111111` produces
 * `--pele-fg-on-dark`).
 */
export function censusSources(): string[] {
  return [
    ...Object.values(DIAGRAMS),
    ...Object.values(BRANCH_FIXTURES),
    ...corpusDiagrams().map(({ source }) => source),
    AUTHORED_PAINT,
    CRIT_GANTT,
    'flowchart TD\n A[Reader] --> B[Site]\n style A fill:#111111',
  ];
}

export function inspectSvgMarkup(svg: string): {
  elements: { name: string; attributes: Record<string, string> }[];
  root: Record<string, string>;
  text: string;
} {
  const elements: { name: string; attributes: Record<string, string> }[] = [];
  let text = '';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('opentag', (tag) => {
    elements.push({
      name: tag.local,
      attributes: Object.fromEntries(Object.values(tag.attributes).map(({ name, value }) => [name, value])),
    });
  });
  parser.on('text', (value) => {
    text += value;
  });
  parser.write(svg).close();
  assert.equal(elements[0]?.name, 'svg');
  return { elements, root: elements[0]!.attributes, text };
}

export function assertCleanDiagramSvg(svg: string): void {
  const { elements } = inspectSvgMarkup(svg);
  for (const { name, attributes } of elements) {
    assert.ok(!['style', 'script', 'foreignObject', 'a', 'image'].includes(name), `unsafe element: ${name}`);
    for (const attribute of Object.keys(attributes)) {
      assert.doesNotMatch(attribute, /^(?:style|on.*|(?:xlink:)?href|src)$/i);
    }
  }
  assert.doesNotMatch(svg, /<style\b|\sstyle\s*=|<script\b/i);
}

export function declarationsOf(style: string): string[] {
  return (parseCss(style, { context: 'declarationList', positions: true }).children?.toArray() ?? []).map((node) => {
    const fields: Record<string, unknown> = node;
    const property = fields['property'];
    const loc = (fields['value'] as { loc?: { start: { offset: number }; end: { offset: number } } } | undefined)?.loc;
    assert.ok(typeof property === 'string' && loc !== undefined, `unreadable declaration in ${style}`);
    return `${property}: ${style.slice(loc.start.offset, loc.end.offset).trim()}`;
  });
}

/** Run `body` against a Chromium page serving `markup` under `tokens.css` + `diagram.css` and `style-src 'self'`. */
export async function withDiagramPage<T>(markup: string, body: (page: Page) => Promise<T>): Promise<T> {
  // Dynamic import keeps non-browser environments from loading Playwright unless invoked.
  const { chromium } = await import('playwright');
  const styles: Readonly<Record<string, string>> = {
    '/tokens.css': readFileSync(new URL('../../src/styles/tokens.css', import.meta.url), 'utf8'),
    '/diagram.css': readFileSync(new URL('../../src/styles/diagram.css', import.meta.url), 'utf8'),
  };
  const browser: Browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('https://diagram.test/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') {
        await route.fulfill({
          contentType: 'text/html',
          headers: { 'content-security-policy': "default-src 'none'; style-src 'self'" },
          body:
            '<!doctype html><html><head><link rel="stylesheet" href="/tokens.css">' +
            `<link rel="stylesheet" href="/diagram.css"></head><body>${markup}</body></html>`,
        });
        return;
      }
      const css = styles[pathname];
      if (css !== undefined) await route.fulfill({ contentType: 'text/css', body: css });
      else await route.abort();
    });
    await page.goto('https://diagram.test/');
    return await body(page);
  } finally {
    await browser.close();
  }
}
