/**
 * Static rendered local and site-wide graph assertions over built HTML pages:
 * edge accuracy, computed layout coordinates, accessible names, equivalent
 * tables, truncation bounds, and SVG group semantics.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { entries, getEntry } from '../src/lib/content.ts';
import { translate, type Translation } from '../src/lib/translations.ts';
import {
  LOCAL_NODE_LIMIT,
  boundCounts,
  drawnNeighbours,
  globalGraph,
  localGraph,
  truncateLabel,
  type Graph,
  type GraphNode,
} from '../src/lib/graph.ts';
import { GRAPH_SEGMENT } from '../src/lib/routes.ts';
import {
  asInAttribute,
  asRendered,
  declaredLanguage,
  graphSection,
  notePages,
  readNoteHtml,
  readRouteHtml,
} from './support/built-routes.ts';

function relationWord(node: GraphNode, t: Translation): string {
  if (node.isSubject) return t.graphSubjectRelation;
  switch (node.direction) {
    case 'outgoing':
      return t.graphOutgoingRelation;
    case 'incoming':
      return t.graphIncomingRelation;
    case 'mutual':
      return t.graphMutualRelation;
    default:
      return t.graphLinkedRelation;
  }
}

/** Resolve rendered SVG lines back to sorted slug pairs via nearest drawn circles. */
function renderedEdgePairs(section: string): string[] {
  const positions = [...section.matchAll(/<circle class="graph-dot" cx="(-?[\d.]+)" cy="(-?[\d.]+)"/g)].map(
    (m) => [Number(m[1]), Number(m[2])] as const,
  );
  const slugs = [...section.matchAll(/<a class="graph-node[^"]*" href="\/notes\/([^/"]+)\//g)].map(([, s]) => s!);
  assert.equal(positions.length, slugs.length, 'a drawn node has no circle, or a circle has no link');

  const nearest = (x: number, y: number): string => {
    let best = '';
    let bestDistance = Infinity;
    for (const [index, [cx, cy]] of positions.entries()) {
      const distance = Math.hypot(cx - x, cy - y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = slugs[index]!;
      }
    }
    return best;
  };

  return [
    ...section.matchAll(
      /<line class="graph-edge[^"]*" x1="(-?[\d.]+)" y1="(-?[\d.]+)" x2="(-?[\d.]+)" y2="(-?[\d.]+)"/g,
    ),
  ]
    .map(([, x1, y1, x2, y2]) => [nearest(Number(x1), Number(y1)), nearest(Number(x2), Number(y2))].sort().join(' '))
    .sort();
}

/** Every authored edge with both ends inside `drawn`, derived directly from the artifact. */
function artifactPairsWithin(drawn: ReadonlySet<string>): string[] {
  const pairs = new Set<string>();
  for (const candidate of entries) {
    if (!drawn.has(candidate.slug)) continue;
    for (const target of candidate.outgoing) {
      if (drawn.has(target)) pairs.add([candidate.slug, target].sort().join(' '));
    }
  }
  return [...pairs].sort();
}

/** Assert SVG labels, aria-hidden decorative parts, and accessible node names for a graph section. */
function assertGraphAccessibility(
  section: string,
  graph: Graph,
  t: Translation,
  contextLabel: string,
  wordFor: (node: GraphNode) => string,
): void {
  for (const node of graph.nodes) {
    const expected = asInAttribute(t.graphNodeLabel(node.entry.title, wordFor(node), node.degree));
    assert.ok(section.includes(`aria-label="${expected}"`), `${contextLabel}: no node named "${expected}"`);
  }
  for (const [tag] of section.matchAll(/<circle class="graph-dot"[^>]*>/g)) {
    assert.match(tag, /aria-hidden="true"/, `${contextLabel}: a node circle is exposed to assistive technology`);
  }
  for (const [tag] of section.matchAll(/<text class="graph-label"[^>]*>/g)) {
    assert.match(tag, /aria-hidden="true"/, `${contextLabel}: a truncated label is read beside its full title`);
  }
  const labels = [...section.matchAll(/<text class="graph-label"[^>]*>([^<]*)<\/text>/g)].map(([, text]) => text!);
  assert.deepEqual(
    labels,
    graph.nodes.map((node) => asRendered(truncateLabel(node.entry.title))),
    `${contextLabel}: drawn labels do not match truncated titles`,
  );
  for (const label of labels) {
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(label), `${contextLabel}: lone surrogate in "${label}"`);
  }
}

/** Assert the `<details class="graph-table">` equivalent representation against `graph`. */
function assertGraphTable(
  section: string,
  graph: Graph,
  contextLabel: string,
  wordFor: (node: GraphNode) => string,
): void {
  const table = /<details class="graph-table">[\s\S]*?<\/details>/.exec(section);
  assert.ok(table, `${contextLabel}: the graph has no equivalent table`);
  const joined = drawnNeighbours(graph);
  const rows = [...table[0].matchAll(/<tr><th scope="row">[\s\S]*?<\/tr>/g)].map((m) => m[0]);
  assert.equal(rows.length, graph.nodes.length, `${contextLabel}: table row count != drawn nodes`);

  for (const node of graph.nodes) {
    const row = rows.find((candidate) =>
      new RegExp(`^<tr><th scope="row"><a href="/notes/${node.entry.slug}/"`).test(candidate),
    );
    assert.ok(row, `${contextLabel}: table omits ${node.entry.slug}`);
    const heading = /^<tr><th scope="row">([\s\S]*?)<\/th>/.exec(row)![1]!;
    assert.ok(heading.includes(`>${asRendered(node.entry.title)}<`), `${contextLabel}: missing full title`);
    assert.ok(row.includes(`<td>${asRendered(wordFor(node))}</td>`), `${contextLabel}: wrong relation cell`);
    assert.ok(row.includes(`<td>${node.degree}</td>`), `${contextLabel}: wrong degree cell`);
    const listed = [...row.matchAll(/<li><a\s+href="\/notes\/([^/"]+)\//g)].map(([, target]) => target!);
    assert.deepEqual(
      listed,
      (joined.get(node.entry.slug) ?? []).map((other) => other.slug),
      `${contextLabel}: linked-to column mismatch for ${node.entry.slug}`,
    );
  }
}

const graphs = new Map<string, Graph>();

/** The model's local graph for one note, computed once. */
function graphOf(slug: string): Graph {
  let graph = graphs.get(slug);
  if (graph === undefined) graphs.set(slug, (graph = localGraph(getEntry(slug)!, getEntry)));
  return graph;
}

const edgeFree = (): boolean => entries.every((entry) => graphOf(entry.slug).edges.length === 0);

/** Every note page whose neighbourhood is drawn. */
function drawnPages(): { slug: string; html: string; graph: Graph; section: string }[] {
  return notePages()
    .map((page) => ({ ...page, graph: graphOf(page.slug) }))
    .filter(({ graph }) => graph.edges.length > 0)
    .map((page) => ({ ...page, section: graphSection(page.html, 'note-graph')! }));
}

test('the rendered neighbourhood draws exactly the artifact s edges over its nodes', () => {
  let inspected = 0;
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const section = graphSection(html, 'note-graph');
    assert.ok(section, `${slug}: no graph region at all`);

    const neighbours = [...new Set([...entry.outgoing, ...entry.backlinks])].sort();
    if (neighbours.length === 0) {
      assert.match(section, /<p class="empty-state">/, `${slug}: no neighbourhood, but no empty state`);
      assert.ok(!section.includes('<svg'), `${slug}: drew a graph for a note with no edges`);
      inspected += 1;
      continue;
    }

    const drawn = new Set([
      slug,
      ...neighbours
        .map((target) => getEntry(target)!)
        .sort((a, b) => (a.title !== b.title ? (a.title < b.title ? -1 : 1) : a.slug < b.slug ? -1 : 1))
        .slice(0, LOCAL_NODE_LIMIT)
        .map((candidate) => candidate.slug),
    ]);
    const expected = new Set(artifactPairsWithin(drawn));
    if (expected.size === 0) {
      assert.match(section, /<p class="empty-state">/, `${slug}: no drawable edges, but no empty state`);
      inspected += 1;
      continue;
    }

    const lines = [...section.matchAll(/<line class="graph-edge[^"]*"/g)].length;
    assert.equal(lines, expected.size, `${slug}: draws ${lines} edges, expected ${expected.size}`);
    assert.deepEqual(renderedEdgePairs(section), [...expected].sort(), `${slug}: drawn lines != artifact edges`);

    const nodes = [...section.matchAll(/<a class="graph-node[^"]*" href="\/notes\/([^/"]+)\//g)].map(([, s]) => s!);
    assert.deepEqual([...nodes].sort(), [...drawn].sort(), `${slug}: drawn nodes mismatch`);
    inspected += 1;
  }
  assert.ok(inspected > 0, 'no graph region was inspected');
});

test('every drawn node sits where the layout put it', () => {
  const pages = drawnPages();
  assert.ok(pages.length > 0 || edgeFree(), 'no note graph was inspected and the corpus is not edge-free');
  for (const { slug, graph, section } of pages) {
    assert.ok(section.includes(`viewBox="${graph.viewBox}"`), `${slug}: viewBox mismatch`);
    for (const node of graph.nodes) {
      assert.ok(section.includes(`cx="${node.x}" cy="${node.y}"`), `${slug}: wrong circle for ${node.entry.slug}`);
    }
    for (const edge of graph.edges) {
      assert.ok(
        section.includes(`x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}"`),
        `${slug}: missing edge line`,
      );
    }
  }
});

test('an incoming edge is drawn as a different shape, not a different colour', (context) => {
  const withBoth = entries.filter((entry) => {
    const dirs = new Set(graphOf(entry.slug).edges.map((edge) => edge.direction));
    return dirs.has('incoming') && dirs.has('outgoing');
  });
  context.skip(
    withBoth.length === 0,
    'no note has both an incoming and an outgoing drawn edge — run `pnpm run build:fixture`',
  );

  for (const entry of withBoth) {
    const section = graphSection(readNoteHtml(entry.slug), 'note-graph')!;
    const graph = graphOf(entry.slug);
    const dashed = [...section.matchAll(/<line class="([^"]*)"/g)].filter(([, name]) =>
      name!.includes('graph-edge-incoming'),
    ).length;
    assert.equal(dashed, graph.edges.filter((e) => e.direction === 'incoming').length, `${entry.slug}: dash count`);
    assert.ok(dashed > 0 && dashed < [...section.matchAll(/<line /g)].length, `${entry.slug}: dash non-distinction`);
  }
});

test('every graph node is a link whose accessible name states its relationship', () => {
  const pages = drawnPages();
  assert.ok(pages.length > 0 || edgeFree(), 'no note graph was inspected and the corpus is not edge-free');
  for (const { slug, html, graph, section } of pages) {
    const t = translate(declaredLanguage(html));
    assertGraphAccessibility(section, graph, t, slug, (n) => relationWord(n, t));
  }
});

test('the graph table is the equivalent representation, not a summary', () => {
  const pages = drawnPages();
  assert.ok(pages.length > 0 || edgeFree(), 'no note graph was inspected and the corpus is not edge-free');
  for (const { slug, html, graph, section } of pages) {
    const t = translate(declaredLanguage(html));
    assertGraphTable(section, graph, slug, (n) => relationWord(n, t));
  }
});

test('the site graph route renders the corpus graph with real links', () => {
  const html = readRouteHtml('/graph/');
  const section = graphSection(html, 'site-graph');
  assert.ok(section, '/graph/ has no graph region');
  const graph = globalGraph(entries);

  if (graph.edges.length === 0) {
    assert.match(section, /<p class="empty-state">/, '/graph/ has no edges and no empty state');
    assert.ok(!section.includes('<svg'), '/graph/ drew a graph with no edges in it');
    return;
  }

  assert.ok(section.includes(`viewBox="${graph.viewBox}"`), '/graph/ renders a layout it did not compute');
  const nodes = [...section.matchAll(/<a class="graph-node[^"]*" href="\/notes\/([^/"]+)\//g)].map(([, s]) => s!);
  const drawn = new Set(graph.nodes.map((node) => node.entry.slug));
  assert.deepEqual([...nodes].sort(), [...drawn].sort(), '/graph/ does not draw the ranked node set');
  assert.deepEqual(renderedEdgePairs(section), artifactPairsWithin(drawn), '/graph/ edge lines mismatch');

  const t = translate(declaredLanguage(html));
  for (const node of graph.nodes) {
    assert.ok(section.includes(`cx="${node.x}" cy="${node.y}"`), `/graph/: wrong circle for ${node.entry.slug}`);
  }
  assertGraphAccessibility(section, graph, t, '/graph/', () => t.graphLinkedRelation);
  assertGraphTable(section, graph, '/graph/', () => t.graphLinkedRelation);
});

test('a truncated graph says so, and every graph offers the way to the rest', () => {
  const pages = drawnPages();
  assert.ok(pages.length > 0 || edgeFree(), 'no note graph was inspected and the corpus is not edge-free');
  for (const { slug, html, graph, section } of pages) {
    const entry = getEntry(slug)!;
    const t = translate(declaredLanguage(html));

    assert.ok(section.includes(`href="/${GRAPH_SEGMENT}/"`), `${slug}: no route to /graph/`);
    const bound = /<p class="graph-bound">([\s\S]*?)<\/p>/.exec(section);
    assert.ok(bound, `${slug}: no graph-bound line`);

    const neighbours = new Set([...entry.outgoing, ...entry.backlinks]).size;
    const sentence = asRendered(t.graphBoundedLocal(Math.min(neighbours, LOCAL_NODE_LIMIT), neighbours));
    const counts = boundCounts(graph);
    assert.equal(counts.total, neighbours, `${slug}: bound total mismatch`);
    assert.equal(counts.shown, Math.min(neighbours, LOCAL_NODE_LIMIT), `${slug}: bound shown mismatch`);

    if (graph.omitted > 0) {
      assert.ok(bound[1]!.includes(sentence), `${slug}: drops ${graph.omitted} notes without saying so`);
    } else {
      assert.ok(!bound[1]!.includes(sentence), `${slug}: draws every neighbour and still states a bound`);
      // Ablation guard: when nothing is omitted the bound sentence is absent,
      // so asserting the `<p class="graph-bound">` carries only the expansion
      // link catches a mutation deleting the `{omitted > 0 && …}` branch.
      assert.match(bound[1]!, /^\s*<a href=/, `${slug}: bound line carries extra text`);
    }
  }
});

test('the graph SVG is a group rather than a leaf image role', () => {
  let inspected = 0;
  for (const html of [...notePages().map((p) => p.html), readRouteHtml('/graph/')]) {
    for (const [tag] of html.matchAll(/<svg class="graph-svg"[^>]*>/g)) {
      assert.ok(tag.includes('role="group"'), 'graph SVG does not carry role="group"');
      assert.ok(!tag.includes('role="img"'), 'graph SVG carries leaf role="img"');
      assert.match(tag, /aria-label="[^"]+"/, 'graph SVG has no accessible name');
      inspected += 1;
    }
  }
  assert.ok(
    inspected > 0 || edgeFree(),
    'no graph SVG was inspected and the corpus is not edge-free',
  );
});
