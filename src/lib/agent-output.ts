/**
 * The opt-in agent-facing projection of the published corpus: `/llms.txt` and
 * one `/notes/<slug>.md` per published note.
 *
 * Both are projected from the validated compiler IR, never from a file on disk:
 * the producer already stripped frontmatter, resolved wikilinks, rewrote
 * withheld links, and published local images, so copying the source would
 * publish all of that raw. A `.md` file is never rendered either, so the
 * renderer's `/<slug>/` route shape is rewritten to `/notes/<slug>/` here, and
 * raw HTML is reduced to text because no sanitizer runs afterwards.
 */

import { markdownToMdast, type MdastNode } from 'satteri';
import {
  applySpanEdits,
  collectLinkNodes,
  rewriteDefinition,
  spanOf,
  type SpanEdit,
} from './markdown-span-edits.ts';
import { ASSET_URL_PREFIX } from './media.ts';
import { noteRoute, slugFromSegment } from './route-path.ts';
import { byTitleThenSlug, collectionFacets } from './routes.ts';
import type { ContentEntry } from './schema.ts';
import { translate } from './translations.ts';

/** The build-environment switch the config loader sets from `publish.config.yaml`'s `llms:`. */
export const AGENT_OUTPUT_VARIABLE = 'PUBLISH_LLMS';

/** Where the agent index is served, relative to the site root. */
export const LLMS_PATH = '/llms.txt';

/** The site identity every absolute URL in the projection is formed from. */
export interface AgentSite {
  /** The publisher's configured site title. */
  readonly title: string;
  /** The neutral description for the site's language; `<blockquote>` text, not user prose. */
  readonly description: string;
  /** The published origin, as a bare absolute origin. */
  readonly origin: string;
  /** The configured media delivery origin, when this build publishes images to one. */
  readonly mediaOrigin?: string;
  /** The site's configured language, so the one localized heading follows the site. */
  readonly language?: string;
}

/** Whether this build opted into agent-facing output. */
export function agentOutputEnabled(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return environment[AGENT_OUTPUT_VARIABLE] === '1';
}

/** The agent-facing Markdown path for one published note. */
export function agentNotePath(slug: string): string {
  return `${noteRoute(slug).slice(0, -1)}.md`;
}

/** The same note path without its leading slash, for joining to a build root. */
export function agentNoteFile(slug: string): string {
  return agentNotePath(slug).slice(1);
}

/** One line of plain text: whitespace collapsed, no leading or trailing space. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const SCRIPT_OR_STYLE_BLOCK = /<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)\s*>/gi;

/** Any HTML tag, with no attempt to pair it with its element. */
const HTML_TAG = /<[^>]*>/g;

/**
 * Published metadata as plain text. Titles, excerpts, tags, and aliases admit
 * raw HTML, and an excerpt can carry a body's `<script>` block verbatim; a
 * script or style element is dropped with its content, every other tag's bytes
 * removed.
 */
function plainText(value: string): string {
  return oneLine(value.replace(SCRIPT_OR_STYLE_BLOCK, ' ').replace(HTML_TAG, ' '));
}

/** A title or heading made safe as Markdown link text. */
function linkLabel(value: string): string {
  return plainText(value).replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]');
}

/** Join a document's lines, collapsing trailing blank lines to exactly one newline. */
function asDocument(lines: readonly string[]): string {
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

interface NoteGroup {
  readonly heading: string;
  readonly entries: readonly ContentEntry[];
}

/**
 * The index sections: the ungrouped `Notes` section first, then one per
 * collection, using the same `collectionFacets` grouping as the route model.
 * A note in no collection keeps the flat section rather than being dropped.
 */
function noteGroups(entries: readonly ContentEntry[], language: string | undefined): NoteGroup[] {
  const collections = collectionFacets(entries);
  const heading = translate(language).navNotes;
  if (collections.length === 0) {
    return entries.length === 0 ? [] : [{ heading, entries: [...entries].sort(byTitleThenSlug) }];
  }
  const grouped = new Set(collections.flatMap((facet) => facet.entries.map((entry) => entry.slug)));
  const ungrouped = entries.filter((entry) => !grouped.has(entry.slug)).sort(byTitleThenSlug);
  const groups: NoteGroup[] = ungrouped.length === 0 ? [] : [{ heading, entries: ungrouped }];
  for (const facet of collections) groups.push({ heading: facet.label, entries: facet.entries });
  return groups;
}

/**
 * `/llms.txt`: site name, neutral description, and one link per published note
 * to its Markdown copy. Sorted and grouped deterministically, so two builds of
 * one corpus are byte-identical; only the caller's published entries appear.
 */
export function renderLlmsIndex(site: AgentSite, entries: readonly ContentEntry[]): string {
  const origin = new URL(site.origin);
  const lines = [`# ${plainText(site.title)}`, ''];
  const description = plainText(site.description);
  if (description !== '') lines.push(`> ${description}`, '');
  lines.push('Each note below is also served as Markdown at the URL its entry names.', '');
  for (const group of noteGroups(entries, site.language)) {
    lines.push(`## ${plainText(group.heading)}`, '');
    for (const entry of group.entries) {
      const url = new URL(agentNotePath(entry.slug), origin).href;
      const excerpt = plainText(entry.excerpt);
      lines.push(`- [${linkLabel(entry.title)}](${url})${excerpt === '' ? '' : `: ${excerpt}`}`);
    }
    lines.push('');
  }
  return asDocument(lines);
}

interface Projection {
  readonly origin: URL;
  readonly canonical: string;
  readonly publishedSlugs: ReadonlySet<string>;
  readonly mediaOrigin?: string;
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** Single-segment root-relative href: `/<slug>/` with an optional fragment. */
const INTERNAL_ROUTE = /^\/([^/?#\s]+)\/(#[^\s]*)?$/;

/** Raw HTML elements whose content must not be carried into a Markdown file at all. */
const HTML_DOCUMENT_HOST = /<(?:script|style|iframe|object|embed|form|link|meta|base)\b/i;

/** An HTML comment, closed or running to the end of the node: its bytes are never text. */
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/**
 * Raw HTML reduced to inert text; a block that opens a document-context element
 * is dropped.
 *
 * The text a tag leaves behind was never Markdown-parsed on the page — an HTML
 * block's body is literal — so it is escaped here before it lands in a Markdown
 * file, where `[gone](/x/)` would otherwise become a live destination nothing
 * rewrote. A comment goes with its content, which is also what the page shows:
 * `<!-- a > b -->` leaves no `b -->` trailing in the prose.
 */
function neutralizedHtml(value: string): string {
  if (HTML_DOCUMENT_HOST.test(value)) return '';
  return value
    .replace(HTML_COMMENT, '')
    .replace(HTML_TAG, '')
    .replaceAll('\\', '\\\\')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');
}

/**
 * The absolute destination a reader of the `.md` file should follow. A
 * single-segment `/<slug>/` for a published note becomes `/notes/<slug>/` — the
 * substitution `markdown-sanitize` performs into HTML — while a `/private/` link
 * stays a route, disclosing no more than the withheld-note page. Every
 * destination is absolute because the reader may have saved the file with no
 * site around it; a relative one resolves against the canonical note URL.
 */
function projectDestination(url: string, projection: Projection): string {
  if (url === '' || url.startsWith('#') || url.startsWith('//') || SCHEME.test(url)) return url;
  if (!url.startsWith('/')) return new URL(url, projection.canonical).href;
  const internal = INTERNAL_ROUTE.exec(url);
  if (internal !== null) {
    const slug = slugFromSegment(internal[1] ?? '');
    if (slug !== undefined && projection.publishedSlugs.has(slug)) {
      return new URL(`${noteRoute(slug)}${internal[2] ?? ''}`, projection.origin).href;
    }
  }
  if (url.startsWith(ASSET_URL_PREFIX) && projection.mediaOrigin !== undefined) {
    return `${projection.mediaOrigin}${url}`;
  }
  return new URL(url, projection.origin).href;
}

/**
 * Rewrite one inline link or image destination in place, found by the delimiter
 * that follows the label: `[x](/a/ "/a/")` carries it twice and only the first
 * may change. A source spelling the parser decoded differently is left alone.
 */
function addDestinationEdit(
  node: MdastNode,
  url: string,
  source: string,
  projection: Projection,
  edits: SpanEdit[],
): void {
  if (url === '') return;
  const span = spanOf(node);
  if (span === undefined) return;
  const raw = source.slice(span.start, span.end);
  // A destination carrying a space is percent-encoded in the artifact and may
  // arrive from the parser either way; both spellings name the same bytes, and
  // only the one the source actually holds can be spliced.
  const written = [url, encodeURI(url)].find((candidate) => raw.includes(candidate));
  if (written === undefined) return;
  const destination = projectDestination(url, projection);
  if (destination === url) return;
  const delimiter = raw.lastIndexOf('](');
  const at = delimiter !== -1 && raw.startsWith(written, delimiter + 2) ? delimiter + 2 : raw.lastIndexOf(written);
  if (at === -1) return;
  edits.push({ start: span.start + at, end: span.start + at + written.length, text: destination });
}

/**
 * The note body as standalone Markdown: only link, image, definition, and raw
 * HTML nodes are edited; every other byte keeps the producer's spelling. Spans
 * apply last-to-first through the shared editor, which refuses overlap.
 */
function projectBody(markdown: string, projection: Projection): string {
  const source = markdown.replace(/\r\n?/g, '\n');
  const tree = markdownToMdast(source, { features: { gfm: true } });
  const { links, definitionsById, rawHtml } = collectLinkNodes(tree);
  const edits: SpanEdit[] = [];

  for (const node of links) {
    if (node.type !== 'link' && node.type !== 'image') continue;
    addDestinationEdit(node, node.url, source, projection, edits);
  }

  for (const node of definitionsById.values()) {
    if (node.type !== 'definition') continue;
    const destination = projectDestination(node.url, projection);
    if (destination === node.url) continue;
    const span = spanOf(node);
    if (span === undefined) continue;
    const rewritten = rewriteDefinition(source.slice(span.start, span.end), destination);
    if (rewritten !== undefined) edits.push({ start: span.start, end: span.end, text: rewritten });
  }

  for (const node of rawHtml) {
    if (node.type !== 'html') continue;
    const span = spanOf(node);
    if (span === undefined) continue;
    edits.push({ start: span.start, end: span.end, text: neutralizedHtml(node.value) });
  }

  return applySpanEdits(source, edits);
}

/**
 * `/notes/<slug>.md`: one published note as a neutral Markdown document.
 *
 * The header carries only published artifact fields, never the author's
 * frontmatter keys. `publishedSlugs` is the artifact's own set: it is what makes
 * an internal `/<slug>/` href resolvable, since the producer rewrote every
 * unpublished target to `/private/`.
 */
export function renderAgentNoteMarkdown(
  site: AgentSite,
  entry: ContentEntry,
  publishedSlugs: ReadonlySet<string>,
): string {
  const origin = new URL(site.origin);
  const canonical = new URL(noteRoute(entry.slug), origin).href;
  const lines = [`# ${plainText(entry.title)}`, ''];
  const summary = plainText(entry.description ?? entry.excerpt);
  if (summary !== '') lines.push(`> ${summary}`, '');

  const facts = [`- Canonical: ${canonical}`];
  if (entry.created !== undefined) facts.push(`- Created: ${entry.created}`);
  if (entry.updated !== undefined) facts.push(`- Updated: ${entry.updated}`);
  if (entry.collection !== undefined) facts.push(`- Collection: ${plainText(entry.collection)}`);
  if (entry.language !== undefined) facts.push(`- Language: ${entry.language}`);
  if (entry.tags !== undefined && entry.tags.length > 0) {
    facts.push(`- Tags: ${entry.tags.map(plainText).join(', ')}`);
  }
  if (entry.aliases !== undefined && entry.aliases.length > 0) {
    facts.push(`- Aliases: ${entry.aliases.map(plainText).join(', ')}`);
  }
  lines.push(...facts, '');

  const body = projectBody(entry.markdown, {
    origin,
    canonical,
    publishedSlugs,
    ...(site.mediaOrigin === undefined ? {} : { mediaOrigin: site.mediaOrigin }),
  });
  if (body !== '') lines.push(body);
  return asDocument(lines);
}
