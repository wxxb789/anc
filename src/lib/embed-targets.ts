/**
 * Reference resolution and shared context for embedded reading surfaces.
 *
 * `cards` and `graph` fences name notes by slug or wikilink. Their references
 * are not prose links: the producer's traversal never sees them, so they create
 * no `edges` rows. They are resolved here against the published artifact
 * (slugs and author-ordered aliases), and every unresolved reference fails
 * closed — a card links to `/private/` with only the author's written label,
 * and a graph omits the node entirely.
 *
 * Pure and artifact-free like `relations.ts`: callers pass the corpus in. The
 * XML escaper and HAST builders every embed renderer splices with live here too,
 * so cards, graphs and maps escape through one table.
 */

import type { HastNode } from 'satteri';
import { partLanguage, type Translation } from './translations.ts';
import type { MapTilesConfig } from './map-tiles.ts';
import type { ContentEntry } from './schema.ts';
import { routeKey, tagRoute, type Facet } from './routes.ts';

/** Everything an embedded surface may read about the published corpus. */
export interface EmbedContext {
  readonly entries: readonly ContentEntry[];
  readonly facets: readonly Facet[];
  readonly current: ContentEntry;
  readonly lang: string;
  readonly t: Translation;
  readonly mapTiles: MapTilesConfig | undefined;
}

/** A wikilink's path half and the `|label` half when the author wrote one. */
export interface NoteReference {
  readonly target: string;
  readonly label: string | undefined;
}

interface Index {
  readonly bySlug: ReadonlyMap<string, ContentEntry>;
  readonly byAlias: ReadonlyMap<string, ContentEntry>;
  readonly byTitle: ReadonlyMap<string, ContentEntry>;
  readonly facetsByKey: ReadonlyMap<string, Facet>;
}

const indexes = new WeakMap<EmbedContext, Index>();

function indexFor(context: EmbedContext): Index {
  const existing = indexes.get(context);
  if (existing !== undefined) return existing;
  const bySlug = new Map<string, ContentEntry>();
  const byAlias = new Map<string, ContentEntry>();
  const byTitle = new Map<string, ContentEntry>();
  for (const entry of context.entries) {
    bySlug.set(entry.slug, entry);
    if (!byTitle.has(entry.title)) byTitle.set(entry.title, entry);
    const foldedTitle = entry.title.toLowerCase();
    if (!byTitle.has(foldedTitle)) byTitle.set(foldedTitle, entry);
    for (const alias of entry.aliases ?? []) {
      // First occurrence wins, like the alias ordinal; an alias is display
      // metadata here, not a second route, so a duplicate stays harmless.
      if (!byAlias.has(alias)) byAlias.set(alias, entry);
      const folded = alias.toLowerCase();
      if (!byAlias.has(folded)) byAlias.set(folded, entry);
    }
  }
  const facetsByKey = new Map(context.facets.map((facet) => [facet.key, facet]));
  const index = { bySlug, byAlias, byTitle, facetsByKey };
  indexes.set(context, index);
  return index;
}

/**
 * Split `[[path|label]]` into its target and written label.
 *
 * A non-wikilink string is its own target, so `- my-slug` and `note: my-slug`
 * are the same reference. `label` is present only for `[[target|label]]`: a
 * published card then shows it instead of the target's title, and a withheld
 * card always shows the written label or, without one, the written target.
 */
export function noteReference(raw: string): NoteReference {
  const trimmed = raw.trim();
  const wikilink = /^\[\[([\s\S]*)\]\]$/.exec(trimmed);
  if (wikilink === null) return { target: trimmed, label: undefined };
  const inner = wikilink[1] ?? '';
  const bar = inner.indexOf('|');
  const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
  if (bar === -1) return { target, label: undefined };
  const label = inner.slice(bar + 1).trim();
  return { target, label: label === '' ? undefined : label };
}

/**
 * Why a reference cannot be read, or `undefined` when it is one bare token or
 * one complete `[[target]]` / `[[target|label]]`.
 *
 * Bracket characters are accepted only in that one shape: an unmatched or
 * nested bracket would become part of the target text, and an unresolved embed
 * would print it — literal `[[` outside a code span is residue the build scan
 * refuses. Embed parsers call this before resolving so the author gets a named
 * failure at the block instead of a residue finding at the end of the build.
 */
export function referenceProblem(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return 'is empty';
  if (!trimmed.includes('[') && !trimmed.includes(']')) return undefined;
  return /^\[\[[^[\]]+\]\]$/.test(trimmed) ? undefined : 'is a malformed wikilink';
}

/**
 * A bare `[[Note]]` in YAML is a flow sequence, not a string.
 *
 * `- [[Some Note]]` is exactly what an Obsidian author types, and YAML reads
 * the brackets as nesting. Unwrap the single-string arrays the parser produced
 * and restore the wikilink spelling so the same reference rules apply to both
 * syntaxes. Any other array shape stays malformed.
 */
export function wikilinkScalar(value: unknown): string | undefined {
  let current = value;
  let wrapped = false;
  while (Array.isArray(current) && current.length === 1) {
    current = current[0];
    wrapped = true;
  }
  return wrapped && typeof current === 'string' ? `[[${current}]]` : undefined;
}

/** The published note a reference names, or `undefined`. */
export function resolveNote(context: EmbedContext, raw: string): ContentEntry | undefined {
  const { target } = noteReference(raw);
  if (target === '') return undefined;
  const index = indexFor(context);
  return (
    index.bySlug.get(target) ??
    index.byAlias.get(target) ??
    index.byAlias.get(target.toLowerCase()) ??
    index.byTitle.get(target) ??
    index.byTitle.get(target.toLowerCase())
  );
}

/** A published entry by exact slug, from the context's shared index. */
export function publishedEntry(context: EmbedContext, slug: string): ContentEntry | undefined {
  return indexFor(context).bySlug.get(slug);
}

/**
 * The published tag facet a reference names.
 *
 * Facets are grouped by canonical route key, which folds case and NFC, so an
 * author may name a tag in any spelling of its label (`ops & sre` for
 * `Ops & SRE`) and reach the same facet; the exact key is tried first.
 */
export function resolveFacet(context: EmbedContext, raw: string): Facet | undefined {
  const text = noteReference(raw).target;
  const facetsByKey = indexFor(context).facetsByKey;
  return facetsByKey.get(text) ?? facetsByKey.get(routeKey(text));
}

/** The published backlink count, from the snapshot-hydrated entry. */
export function backlinkCount(entry: ContentEntry): number {
  return entry.backlinks.length;
}

/** The route for a tag's display label, through the facet index's own key. */
export function tagRouteForLabel(context: EmbedContext, label: string): string | undefined {
  const facet = resolveFacet(context, label);
  return facet === undefined ? undefined : tagRoute(facet.key);
}

/** `lang` for prose in a note's own language, or `undefined` for the page's. */
export function noteLanguage(entry: ContentEntry, pageLanguage: string): string | undefined {
  return partLanguage(entry.language, pageLanguage);
}

/** Collapse whitespace and bound by Unicode code points. */
export function boundText(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  const characters = [...collapsed];
  return characters.length <= limit ? collapsed : `${characters.slice(0, limit).join('')}…`;
}

const XML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export type ElementNode = Extract<HastNode, { type: 'element' }>;

/** One child value of a HAST element. */
export type ElementChild = ElementNode['children'][number];

/** Escape the five characters that end text or an attribute value in markup. */
export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => XML_ESCAPES[character] ?? character);
}

/** A HAST element node. */
export function element(
  tagName: string,
  properties: ElementNode['properties'],
  children: ElementNode['children'],
): ElementNode {
  return { type: 'element', tagName, properties, children };
}

/** A HAST text child. */
export function text(value: string): ElementChild {
  return { type: 'text', value };
}
