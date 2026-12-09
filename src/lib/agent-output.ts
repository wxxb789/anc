/**
 * The opt-in agent-facing projection of the published corpus.
 *
 * Two artifacts, from one authority: `/llms.txt` (an index in the
 * [llms.txt](https://llmstxt.org/) shape) and `/notes/<slug>.md` (one plain
 * Markdown copy per published note). Both are projected from the validated
 * compiler IR — `entry.slug`, `entry.title`, and the rest of `ContentEntry` —
 * and never from a file on disk.
 *
 * **Why IR and not the repository's Markdown.** The producer has already
 * stripped frontmatter, resolved every wikilink, rewritten withheld links to
 * `/private/`, and replaced local image references with their published
 * `/_assets/` URLs. Copying the source file would publish the private
 * frontmatter, every wikilink that resolution degraded, and every local path
 * that resolution replaced. The artifact is the same data the HTML reader gets,
 * which is what makes this a projection rather than a second publication path.
 *
 * **What the body still needs.** `entry.markdown` speaks the renderer's route
 * shape, not the public one: an internal link is `/<slug>/` because the HTML
 * sanitizer rewrites it to `noteRoute(slug)` on its way into an `href`. A
 * standalone `.md` file is never rendered, so the same rewrite has to happen
 * here — plus the absolute forms a downloaded file needs: the site origin for
 * routes, the delivered media origin for images, and the canonical note URL as
 * the base for anything still relative.
 *
 * **Raw HTML is reduced to its text.** The HTML pipeline's security exit is the
 * sanitizer; a `.md` file has no renderer to sanitize it later, so a raw
 * `<script>` or `<style>` block is dropped whole and every other tag's bytes are
 * removed. A `<div>` the author wrote leaves its text behind rather than a tag a
 * consumer might execute.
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

/** One line of plain text: whitespace collapsed, no leading or trailing space. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const SCRIPT_OR_STYLE_BLOCK = /<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)\s*>/gi;

/** Any HTML tag, with no attempt to pair it with its element. */
const HTML_TAG = /<[^>]*>/g;

/**
 * A published text field as plain text.
 *
 * `title`, `excerpt`, `description`, tags, and aliases are published metadata,
 * and the contract admits raw HTML in them: the HTML pipeline escapes each one
 * into an attribute or a text node, where markup is inert. A `.md` or `.txt`
 * reader has no such exit, and the producer's summary path can carry a body's
 * raw HTML into the excerpt verbatim — measured, a `<script>` block in a note
 * body reached `llms.txt` through its excerpt. So a paired script or style
 * element is dropped with its content, and every remaining tag's bytes are
 * removed before the text is emitted.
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
 * The index's sections: an ungrouped `Notes` section, then one per collection.
 *
 * Collection membership and order come from `collectionFacets`, the same
 * grouping the `/collections/` routes render, so the index and the site agree
 * on which note belongs where. A note in no collection is never dropped: it
 * keeps the flat section, which is the whole index for a corpus with no
 * collections at all.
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
 * `/llms.txt`: the site's name, a neutral description, and one link per
 * published note to its Markdown copy.
 *
 * Sorted and grouped deterministically — collection sections in the route
 * model's own order, members by title then slug — so two builds of one corpus
 * are byte-identical. Only `entries` appear; the caller passes the published
 * artifact's entries, so a withheld note has no line here to omit.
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

/** Raw HTML reduced to its text; a block that opens a document-context element is dropped. */
function neutralizedHtml(value: string): string {
  if (HTML_DOCUMENT_HOST.test(value)) return '';
  return value.replace(HTML_TAG, '');
}

/**
 * The absolute destination a reader of the `.md` file should follow.
 *
 * Every published destination becomes an absolute URL, because the reader may
 * be an agent that saved this file with no site around it. The one rewrite that
 * is not merely absolute: a single-segment `/<slug>/` href is the renderer's
 * route shape for a published note, and its public address is
 * `/notes/<slug>/` — the same substitution `markdown-sanitize` performs on the
 * way into HTML. A `/private/` href is left as a route (and then made
 * absolute): it names the withheld-note page, which is the only thing a link to
 * a withheld note may disclose.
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
 * Rewrite one inline link or image destination in place.
 *
 * The replacement is found by the delimiter that follows the label, never by a
 * blind search: `[x](/a/ "/a/")` carries the destination once as the
 * destination and once as a title, and only the first may be rewritten. A
 * destination the parser decoded differently from its source bytes (an escaped
 * or entity-bearing form) is left exactly as authored rather than guessed at.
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
 * The note body as a standalone Markdown document.
 *
 * Parsed for its link, image, definition, and raw-HTML nodes only; every other
 * byte is preserved exactly as the producer wrote it, including fenced code and
 * the author's own emphasis. Spans are applied last-to-first by the shared
 * editor, which refuses overlap.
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
 * The header carries only fields the artifact already publishes — never the
 * author's frontmatter keys, which the producer stripped and which may hold
 * anything. The body is the producer's resolved Markdown with public routes and
 * absolute origins applied.
 *
 * `publishedSlugs` is the artifact's own slug set: it is what makes an internal
 * `/<slug>/` href resolvable. A slug this artifact does not publish cannot have
 * a `noteRoute` (the producer rewrote it to `/private/`), so passing a narrower
 * set would only leave hrefs unrewritten.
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
