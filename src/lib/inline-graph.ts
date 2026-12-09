/**
 * Inline graph embeds from a fenced `graph` block.
 *
 * Build-time SVG plus an equivalent table, produced from the finalized
 * published corpus and laid out by the same `graph-selection.ts` /
 * `graph-layout.ts` modules the page's own graph and the browser Worker use.
 * The body is a YAML mapping (`center`, `note`, `tag`, `notes`, `title`,
 * `caption`, `limit`), readable as plain text and on GitHub.
 *
 * Withheld and missing references never enter `nodes` or `edges`: a center
 * that does not resolve renders no figure at all, and every explicitly named
 * note is filtered through the published artifact before selection.
 *
 * The SVG is spliced after sanitization, exactly like a diagram or MathML, so
 * raw `<svg>` never enters the untrusted-HTML allowlist. The interactive
 * controls are spliced the same way and are hidden until `graph-client.ts`
 * runs; with scripting off the figure and table are complete.
 */

import type { HastPluginDefinition } from 'satteri';
import { parse as parseYaml } from 'yaml';
import {
  GLOBAL_NODE_LIMIT,
  LOCAL_NODE_LIMIT,
  type Graph,
  type GraphNode,
  localGraph,
} from './graph.ts';
import {
  layoutGlobal,
  relationKey,
  type RelationKey,
} from './graph-layout.ts';
import { selectGlobal, type SelectionEdge } from './graph-selection.ts';
import { noteRoute } from './route-path.ts';
import {
  boundText,
  element,
  escapeXml,
  noteLanguage,
  publishedEntry,
  referenceProblem,
  resolveFacet,
  resolveNote,
  text,
  wikilinkScalar,
  type EmbedContext,
  type ElementNode,
} from './embed-targets.ts';
import { asClassList, fenceLanguage, type CollectedNoteMetadata } from './markdown-plugins.ts';
import type { ContentEntry } from './schema.ts';

/** Trusted-markup token prefix for an inline graph's SVG and controls. */
export const INLINE_GRAPH_TOKEN_PREFIX = 'renderedInlineGraphPlaceholder';

const MAX_GRAPH_FENCE_CHARS = 20_000;
const MAX_NAMED_NOTES = 100;
const GRAPH_KEYS: ReadonlySet<string> = new Set([
  'center',
  'note',
  'tag',
  'notes',
  'title',
  'caption',
  'limit',
]);

/** A malformed graph block. */
export class InlineGraphError extends Error {
  constructor(reason: string) {
    super(`graph rejected: ${reason}`);
    this.name = 'InlineGraphError';
  }
}

interface GraphSpec {
  readonly center?: string;
  readonly tag?: string;
  readonly notes?: readonly string[];
  readonly caption?: string;
  readonly limit?: number;
}

function scalar(value: unknown, key: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new InlineGraphError(`"${key}" must be a string`);
  const text = value.trim();
  return text === '' ? undefined : text;
}

function checkedReference(value: string, key: string): string {
  const problem = referenceProblem(value);
  if (problem !== undefined) throw new InlineGraphError(`"${key}" ${problem}`);
  return value;
}

/** Parse one `graph` fence; an empty block stays an ordinary code block. */
export function parseGraphSpec(source: string): GraphSpec | undefined {
  if (source.length > MAX_GRAPH_FENCE_CHARS) throw new InlineGraphError('the block is too large');
  let value: unknown;
  try {
    value = parseYaml(source);
  } catch {
    throw new InlineGraphError('the block is not valid YAML');
  }
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new InlineGraphError('the block must be a YAML mapping');
  }
  const table = value as Record<string, unknown>;
  for (const key of Object.keys(table)) {
    if (!GRAPH_KEYS.has(key)) throw new InlineGraphError(`unknown field "${key}"`);
  }
  const center = wikilinkScalar(table['center']) ?? scalar(table['center'], 'center');
  const note = wikilinkScalar(table['note']) ?? scalar(table['note'], 'note');
  const tag = scalar(table['tag'], 'tag');
  if (center !== undefined) checkedReference(center, 'center');
  if (note !== undefined) checkedReference(note, 'note');
  if (tag !== undefined) checkedReference(tag, 'tag');
  if (center !== undefined && note !== undefined) {
    throw new InlineGraphError('uses both "center" and "note"; keep one');
  }
  if (table['title'] !== undefined && table['caption'] !== undefined) {
    throw new InlineGraphError('uses both "title" and "caption"; keep one');
  }
  let notes: string[] | undefined;
  if (table['notes'] !== undefined) {
    if (!Array.isArray(table['notes'])) throw new InlineGraphError('"notes" must be a sequence');
    if (table['notes'].length > MAX_NAMED_NOTES) throw new InlineGraphError('"notes" names too many notes');
    notes = table['notes'].map((item, index) => {
      if (typeof item === 'string' && item.trim() !== '') {
        return checkedReference(item.trim(), `notes item ${index + 1}`);
      }
      const link = wikilinkScalar(item);
      if (link !== undefined) return checkedReference(link, `notes item ${index + 1}`);
      throw new InlineGraphError(`"notes" item ${index + 1} must be a non-empty string`);
    });
  }
  const modes = [center ?? note, tag, notes].filter((mode) => mode !== undefined).length;
  if (modes > 1) throw new InlineGraphError('uses more than one of "center", "tag", and "notes"');

  let limit: number | undefined;
  if (table['limit'] !== undefined) {
    const raw = table['limit'];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > GLOBAL_NODE_LIMIT) {
      throw new InlineGraphError(`"limit" must be an integer from 1 to ${GLOBAL_NODE_LIMIT}`);
    }
    limit = raw;
  }
  const caption = scalar(table['caption'] ?? table['title'], 'caption');
  if (caption !== undefined && caption.includes('[[')) {
    throw new InlineGraphError('"caption" must not carry a literal "[["');
  }
  const centerReference = center ?? note;
  return {
    ...(centerReference === undefined ? {} : { center: centerReference }),
    ...(tag === undefined ? {} : { tag }),
    ...(notes === undefined ? {} : { notes }),
    ...(caption === undefined ? {} : { caption: boundText(caption, 300) }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function edgesAmong(entries: readonly ContentEntry[]): SelectionEdge[] {
  const present = new Set(entries.map((entry) => entry.slug));
  const edges: SelectionEdge[] = [];
  for (const entry of entries) {
    for (const target of entry.outgoing) {
      if (present.has(target)) edges.push({ from: entry.slug, to: target });
    }
  }
  return edges;
}

interface Selection {
  readonly graph: Graph | undefined;
  readonly scope: 'local' | 'global';
  readonly center: string;
  readonly tag: string;
  readonly interactive: boolean;
}

function select(context: EmbedContext, spec: GraphSpec): Selection {
  const lookup = (slug: string): ContentEntry | undefined => publishedEntry(context, slug);
  if (spec.notes !== undefined) {
    const chosen: ContentEntry[] = [];
    const seen = new Set<string>();
    for (const reference of spec.notes) {
      const entry = resolveNote(context, reference);
      if (entry === undefined || seen.has(entry.slug)) continue;
      seen.add(entry.slug);
      chosen.push(entry);
    }
    if (chosen.length === 0) {
      return { graph: undefined, scope: 'global', center: '', tag: '', interactive: false };
    }
    const selection = selectGlobal(chosen, edgesAmong(chosen), spec.limit ?? GLOBAL_NODE_LIMIT);
    return {
      graph: layoutGlobal(selection),
      scope: 'local',
      center: chosen[0]!.slug,
      tag: '',
      interactive: false,
    };
  }
  if (spec.tag !== undefined) {
    const facet = resolveFacet(context, spec.tag);
    if (facet === undefined) {
      return { graph: undefined, scope: 'global', center: '', tag: '', interactive: false };
    }
    const selection = selectGlobal(facet.entries, edgesAmong(facet.entries), spec.limit ?? GLOBAL_NODE_LIMIT);
    return {
      graph: layoutGlobal(selection),
      scope: 'global',
      center: '',
      tag: facet.key,
      interactive: true,
    };
  }
  const reference = spec.center ?? context.current.slug;
  const center = resolveNote(context, reference) ?? (reference === context.current.slug ? context.current : undefined);
  if (center === undefined) {
    return { graph: undefined, scope: 'local', center: '', tag: '', interactive: false };
  }
  return {
    graph: localGraph(center, lookup, spec.limit ?? LOCAL_NODE_LIMIT),
    scope: 'local',
    center: center.slug,
    tag: '',
    interactive: true,
  };
}

const RELATION_LABELS = {
  subject: 'graphSubjectRelation',
  outgoing: 'graphOutgoingRelation',
  incoming: 'graphIncomingRelation',
  mutual: 'graphMutualRelation',
  linked: 'graphLinkedRelation',
} as const;

function relationWord(context: EmbedContext, key: RelationKey): string {
  return context.t[RELATION_LABELS[key]];
}

/** Render the static SVG. Every value is escaped; no `style` attribute appears. */
export function renderInlineGraphSvg(
  graph: Graph,
  context: EmbedContext,
  region: string,
): string {
  const marker = `${region}-arrow`;
  const edges = graph.edges
    .map((edge) => {
      const classes = ['graph-edge'];
      if (edge.isMutual) classes.push('graph-edge-mutual');
      if (edge.direction === 'incoming') classes.push('graph-edge-incoming');
      return (
        `<line class="${classes.join(' ')}" x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}" ` +
        `marker-end="url(#${marker})"${edge.isMutual ? ` marker-start="url(#${marker})"` : ''} />`
      );
    })
    .join('');
  const nodes = graph.nodes
    .map((node) => {
      const lang = noteLanguage(node.entry, context.lang);
      const nodeClass = node.isSubject ? 'graph-node graph-node-subject' : 'graph-node';
      const name = context.t.graphNodeLabel(node.entry.title, relationWord(context, relationKey(node)), node.degree);
      return (
        `<a class="${nodeClass}" href="${escapeXml(noteRoute(node.entry.slug))}" ` +
        `aria-label="${escapeXml(name)}"${lang === undefined ? '' : ` lang="${escapeXml(lang)}"`}>` +
        `<circle class="graph-dot" cx="${node.x}" cy="${node.y}" r="${node.isSubject ? 9 : 6}" aria-hidden="true" />` +
        `<text class="graph-label" x="${node.x}" y="${node.y}" dy="1.9em" aria-hidden="true">` +
        `${escapeXml(node.label)}</text></a>`
      );
    })
    .join('');
  const label = escapeXml(context.t.graphFigureLabel(graph.nodes.length, graph.edges.length));
  return (
    `<svg class="graph-svg" viewBox="${graph.viewBox}" width="${graph.width}" height="${graph.height}" ` +
    `role="group" focusable="false" aria-label="${label}">` +
    `<defs aria-hidden="true"><marker id="${marker}" class="graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" ` +
    `markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" /></marker></defs>` +
    `<g class="graph-edges" aria-hidden="true">${edges}</g>` +
    `<g class="graph-nodes">${nodes}</g></svg>`
  );
}

function joinedCell(
  graph: Graph,
  node: GraphNode,
  context: EmbedContext,
): ElementNode {
  const neighbours = new Map<string, ContentEntry>();
  for (const edge of graph.edges) {
    if (edge.from === node.entry.slug) {
      const other = graph.nodes.find((candidate) => candidate.entry.slug === edge.to);
      if (other !== undefined) neighbours.set(other.entry.slug, other.entry);
    } else if (edge.to === node.entry.slug) {
      const other = graph.nodes.find((candidate) => candidate.entry.slug === edge.from);
      if (other !== undefined) neighbours.set(other.entry.slug, other.entry);
    }
  }
  if (neighbours.size === 0) return element('td', {}, [element('span', { className: ['graph-none'] }, [text(context.t.graphNoLinks)])]);
  return element(
    'td',
    {},
    [
      element(
        'ul',
        { className: ['graph-joined'] },
        [...neighbours.values()].map((other) => {
          const language = noteLanguage(other, context.lang);
          return element('li', {}, [
            element(
              'a',
              { href: noteRoute(other.slug), ...(language === undefined ? {} : { lang: language }) },
              [text(other.title)],
            ),
          ]);
        }),
      ),
    ],
  );
}

/** The controls and status region, spliced after sanitization. */
function controlsMarkup(selection: Selection, context: EmbedContext): string {
  const data: [string, string][] = [
    ['data-graph-scope', selection.scope],
    ['data-graph-center', selection.center],
    ['data-graph-initial-tag', selection.tag],
    ['data-graph-inline', 'true'],
    ['data-graph-recenter', context.t.graphExplorerRecenter],
    ['data-graph-recenter-label', context.t.graphExplorerRecenterLabel],
    ['data-graph-status-local', context.t.graphExplorerStatusLocal],
    ['data-graph-status-global', context.t.graphExplorerStatusGlobal],
    ['data-graph-status-filtered', context.t.graphExplorerStatusFiltered],
    ['data-graph-loading', context.t.graphExplorerLoading],
    ['data-graph-failed', context.t.graphExplorerFailed],
    ['data-graph-unknown-center', context.t.graphExplorerUnknownCenter],
    ['data-graph-empty-filter', context.t.graphExplorerEmptyFilter],
    ['data-graph-node-label', context.t.graphExplorerNodeLabel],
    ['data-graph-node-label-one', context.t.graphExplorerNodeLabelOne],
    ['data-graph-figure-name', context.t.graphDescription],
    ['data-graph-no-links', context.t.graphNoLinks],
    ...(Object.keys(RELATION_LABELS) as RelationKey[]).map((key): [string, string] => [
      `data-graph-relation-${key}`,
      relationWord(context, key),
    ]),
  ];
  const attributes = data.map(([name, value]) => `${name}="${escapeXml(value)}"`).join(' ');
  return (
    `<div class="graph-explorer" ${attributes} data-graph-controls hidden>` +
    `<button type="button" data-graph-activate>${escapeXml(context.t.graphExplorerOpen)}</button>` +
    `<button type="button" data-graph-reset-control hidden>${escapeXml(context.t.graphExplorerReset)}</button>` +
    `<p class="graph-status" role="status" aria-live="polite" data-graph-status></p>` +
    `</div>`
  );
}

/** Intercept a `graph` fence and queue its trusted post-sanitization markup. */
export function inlineGraphPlugin(
  context: EmbedContext,
  collected: CollectedNoteMetadata,
  extras: { token: string; markup: string }[],
): HastPluginDefinition {
  let blocks = 0;
  return {
    name: 'anc-inline-graph',
    element: {
      filter: ['pre'],
      visit(node, ctx) {
        const code = node.children?.find((child) => child.type === 'element' && child.tagName === 'code');
        if (!code || code.type !== 'element') return;
        const classes = asClassList(code.properties?.['className']);
        if (!classes.includes('language-graph') && fenceLanguage(code.data) !== 'graph') return;
        const spec = parseGraphSpec(ctx.textContent(code).replace(/\n$/, ''));
        if (spec === undefined) return;
        const selection = select(context, spec);
        if (selection.graph === undefined || selection.graph.nodes.length === 0) {
          return element('p', { className: ['empty-state'] }, [text(context.t.graphInlineEmpty)]);
        }
        const graph = selection.graph;
        blocks += 1;
        const region = `inline-graph-${blocks}`;
        const caption = spec.caption ?? context.t.graphInlineDerivation;
        const svgToken = `${INLINE_GRAPH_TOKEN_PREFIX}${blocks}svgEnd`;
        const controlsToken = `${INLINE_GRAPH_TOKEN_PREFIX}${blocks}controlsEnd`;
        extras.push({ token: svgToken, markup: renderInlineGraphSvg(graph, context, region) });
        if (selection.interactive) {
          extras.push({ token: controlsToken, markup: controlsMarkup(selection, context) });
        }
        collected.hasInlineGraph = true;

        const rows = graph.nodes.map((node) => {
          const language = noteLanguage(node.entry, context.lang);
          return element('tr', {}, [
            element('th', { scope: 'row' }, [
              element(
                'a',
                { href: noteRoute(node.entry.slug), ...(language === undefined ? {} : { lang: language }) },
                [text(node.entry.title)],
              ),
            ]),
            element('td', {}, [text(relationWord(context, relationKey(node)))]),
            element('td', {}, [text(String(node.degree))]),
            joinedCell(graph, node, context),
          ]);
        });
        return element('figure', { className: ['inline-graph'] }, [
          element('figcaption', {}, [text(caption)]),
          element('div', { className: ['graph-canvas'], tabindex: '0' }, [text(svgToken)]),
          element('details', { className: ['graph-table'] }, [
            element('summary', {}, [text(context.t.graphTableCaption)]),
            element('div', { className: ['graph-table-scroll'], tabindex: '0' }, [
              element('table', {}, [
                element('caption', { className: ['sr-only'] }, [text(context.t.graphTableCaption)]),
                element('thead', {}, [
                  element('tr', {}, [
                    element('th', { scope: 'col' }, [text(context.t.graphColumnNote)]),
                    element('th', { scope: 'col' }, [text(context.t.graphColumnRelation)]),
                    element('th', { scope: 'col' }, [text(context.t.graphColumnLinks)]),
                    element('th', { scope: 'col' }, [text(context.t.graphColumnLinkedTo)]),
                  ]),
                ]),
                element('tbody', {}, rows),
              ]),
            ]),
          ]),
          ...(selection.interactive ? [text(controlsToken)] : []),
        ]);
      },
    },
  };
}
