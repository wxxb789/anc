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
import sanitizeHtml from 'sanitize-html';
import {
  applySpanEdits,
  collectLinkNodes,
  labelSpan,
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

/**
 * Elements whose bytes are never text: the HTML policy drops each one with its
 * body (`POLICY.nonTextTags` in `markdown-sanitize.ts`), so neither projection
 * may carry that body as prose.
 */
const NON_TEXT_TAGS: readonly string[] = [
  'script', 'style', 'textarea', 'option', 'noscript', 'template',
  'iframe', 'object', 'embed', 'form', 'svg', 'math', 'title',
];

/** What `sanitize-html` escapes in text, read back as the characters it stood for. */
const ESCAPED_ENTITY: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };

/**
 * The text an HTML fragment carries: every tag removed, every non-text body
 * dropped, comments gone, and only markup-forming sequences (`&entity;` and
 * tag/autolink-opening `<`) re-escaped so ordinary `&`, `<`, query-string URLs,
 * and code spans stay verbatim while extracted tags stay inert in Markdown.
 */
function htmlText(value: string): string {
  return sanitizeHtml(value, {
    allowedTags: [],
    allowedAttributes: {},
    nonTextTags: [...NON_TEXT_TAGS],
  })
    .replace(/&(?:amp|lt|gt);/g, (entity) => ESCAPED_ENTITY[entity] ?? entity)
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, '&amp;')
    .replace(/<(?=[A-Za-z/!?])/g, '&lt;');
}

/** Published metadata as plain text: tags removed, non-text elements dropped with their bodies. */
function plainText(value: string): string {
  return oneLine(htmlText(value));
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

/**
 * Raw HTML reduced to inert Markdown text: every tag is removed, every
 * non-text subtree (`<script>`, `<style>`, `<iframe>`, etc.) is dropped with
 * its body while surrounding prose in benign wrapper elements is preserved, and
 * markup-forming entities/openers stay escaped so extracted text cannot become
 * a live raw HTML tag or autolink.
 *
 * The text a tag leaves behind was never Markdown-parsed on the page — an HTML
 * block's body is literal — so it is escaped here before it lands in a Markdown
 * file, where `[gone](/x/)` would otherwise become a live destination nothing
 * rewrote. A comment goes with its content, which is also what the page shows.
 */
function neutralizedHtml(value: string): string {
  return htmlText(value)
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
 * Where one of `candidates` sits in the destination slot of a link's raw
 * source: the bytes right after `](`, past optional whitespace and an optional
 * `<` opener. Searching forward from that delimiter, rather than for the last
 * occurrence, keeps a label or title that repeats the URL out of the match.
 */
function destinationSlot(
  raw: string,
  delimiter: number,
  candidates: readonly string[],
): { at: number; written: string } | undefined {
  let cursor = delimiter + 2;
  while (cursor < raw.length && (raw[cursor] === ' ' || raw[cursor] === '\t' || raw[cursor] === '\n')) {
    cursor += 1;
  }
  if (raw[cursor] === '<') cursor += 1;
  for (const candidate of candidates) {
    if (candidate !== '' && raw.startsWith(candidate, cursor)) return { at: cursor, written: candidate };
  }
  return undefined;
}

/**
 * Where an image node's `](` delimiter sits: the unescaped, balanced `]` that
 * closes `![alt]`, skipping backslash escapes and backtick code spans inside
 * the alt text so a `](` inside `![see \](x)](url)` or `![`](/a/)`](/a/)`
 * never masquerades as the destination opener.
 */
function imageLabelEnd(raw: string): number {
  if (!raw.startsWith('![')) return 0;
  let depth = 1;
  let cursor = 2;
  while (cursor < raw.length) {
    const character = raw[cursor];
    if (character === '\\') {
      cursor += 2;
      continue;
    }
    if (character === '`') {
      let ticks = 1;
      while (raw[cursor + ticks] === '`') ticks += 1;
      const close = raw.indexOf('`'.repeat(ticks), cursor + ticks);
      if (close === -1) {
        cursor += ticks;
      } else {
        cursor = close + ticks;
      }
      continue;
    }
    if (character === '[') {
      depth += 1;
    } else if (character === ']') {
      depth -= 1;
      if (depth === 0) return cursor;
    }
    cursor += 1;
  }
  return 0;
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
  dropped: readonly DroppedSpan[],
  edits: SpanEdit[],
): void {
  if (url === '') return;
  const span = spanOf(node);
  if (span === undefined) return;
  const raw = source.slice(span.start, span.end);
  // Anchor the scan at the end of the label so a nested image or code span
  // inside `[label](dest)` cannot be matched before the node's own `](`.
  const label = node.type === 'link' ? labelSpan(node) : undefined;
  const searchFrom =
    node.type === 'image'
      ? imageLabelEnd(raw)
      : label === undefined
        ? 0
        : Math.max(0, label.end - span.start);
  // A destination carrying a space is percent-encoded in the artifact and may
  // arrive from the parser either way; both spellings name the same bytes.
  // A title may repeat both the URL and the delimiter, so every `](` is tried
  // in source order and the first whose destination slot holds this spelling is
  // the label's own.
  for (
    let delimiter = raw.indexOf('](', searchFrom);
    delimiter !== -1;
    delimiter = raw.indexOf('](', delimiter + 1)
  ) {
    const slot = destinationSlot(raw, delimiter, [url, encodeURI(url)]);
    if (slot === undefined) continue;
    const start = span.start + slot.at;
    const end = start + slot.written.length;
    if (insideSpan(dropped, start, end)) return;
    const destination = projectDestination(url, projection);
    if (destination === url) return;
    edits.push({ start, end, text: destination });
    return;
  }
}

/** One source range whose bytes are dropped whole. */
interface DroppedSpan {
  readonly start: number;
  readonly end: number;
}

/** Whether `[start, end)` intersects any dropped span. */
function insideSpan(spans: readonly DroppedSpan[], start: number, end: number): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

const isAsciiSpace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;

/**
 * Parse a raw HTML node that is exactly one tag and nothing else, in a single
 * linear scan with no backtracking. A whole block that opens and closes an
 * element is left to `neutralizedHtml`; `<`, `>`, and `/` inside quoted
 * attribute values stay part of the tag, while a bare `<` or `>` rejects it.
 */
function htmlTagEdge(value: string): { name: string; closing: boolean; solo: boolean } | undefined {
  const length = value.length;
  if (length < 3 || value.charCodeAt(0) !== 0x3c || value.charCodeAt(length - 1) !== 0x3e) {
    return undefined;
  }
  const bodyEnd = length - 1;
  let cursor = 1;
  while (cursor < bodyEnd && isAsciiSpace(value.charCodeAt(cursor))) cursor += 1;
  let closing = false;
  if (cursor < bodyEnd && value.charCodeAt(cursor) === 0x2f) {
    closing = true;
    cursor += 1;
    while (cursor < bodyEnd && isAsciiSpace(value.charCodeAt(cursor))) cursor += 1;
  }
  const nameStart = cursor;
  const first = cursor < bodyEnd ? value.charCodeAt(cursor) : -1;
  if (!((first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a))) return undefined;
  cursor += 1;
  while (cursor < bodyEnd) {
    const code = value.charCodeAt(cursor);
    const isNameChar =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2d;
    if (!isNameChar) break;
    cursor += 1;
  }
  const name = value.slice(nameStart, cursor).toLowerCase();

  let hasLeadingSpace = false;
  while (cursor < bodyEnd && isAsciiSpace(value.charCodeAt(cursor))) {
    hasLeadingSpace = true;
    cursor += 1;
  }
  if (cursor === bodyEnd) return { name, closing, solo: !closing && wholeElement(name, false) };
  if (value.charCodeAt(cursor) === 0x2f && cursor + 1 === bodyEnd) {
    return { name, closing, solo: !closing && wholeElement(name, true) };
  }
  if (!hasLeadingSpace) return undefined;

  let trailingEnd = bodyEnd;
  while (trailingEnd > cursor && isAsciiSpace(value.charCodeAt(trailingEnd - 1))) trailingEnd -= 1;
  let selfClosing = false;
  while (cursor < trailingEnd) {
    const code = value.charCodeAt(cursor);
    if (code === 0x3c || code === 0x3e) return undefined;
    if (code === 0x22 || code === 0x27) {
      const close = value.indexOf(value[cursor]!, cursor + 1);
      if (close === -1 || close >= trailingEnd) return undefined;
      cursor = close + 1;
      continue;
    }
    if (code === 0x2f && cursor + 1 === trailingEnd) {
      if (trailingEnd !== bodyEnd) return undefined;
      selfClosing = true;
      cursor += 1;
      break;
    }
    cursor += 1;
  }
  return { name, closing, solo: !closing && wholeElement(name, selfClosing) };
}

/**
 * Whether one raw node holds a whole element: the void `<embed>` never has an
 * end tag, and foreign content (`svg`, `math`) accepts the XML self-closing
 * form. A raw-text element does not — `<script/>` still opens one in HTML5 —
 * so its node only ever carries the opening tag.
 */
function wholeElement(name: string, selfClosing: boolean): boolean {
  if (name === 'embed') return true;
  return selfClosing && (name === 'svg' || name === 'math');
}

/**
 * The spans inline document-context elements cover. CommonMark forms a block
 * `html` node only when such a tag starts a block, so inside a paragraph the
 * opening tag, its literal body, and its closing tag arrive as siblings; the
 * HTML page still drops the element whole, and so must the projection.
 */
function documentHostSpans(root: MdastNode): DroppedSpan[] {
  const spans: DroppedSpan[] = [];
  const walk = (node: MdastNode): void => {
    const children = ('children' in node ? node.children : []) as MdastNode[];
    const open: { name: string; start: number }[] = [];
    for (const child of children) {
      const edge = child.type === 'html' ? htmlTagEdge(child.value) : undefined;
      const span = edge === undefined ? undefined : spanOf(child);
      if (edge !== undefined && span !== undefined && NON_TEXT_TAGS.includes(edge.name)) {
        if (edge.solo) {
          spans.push({ start: span.start, end: span.end });
        } else if (!edge.closing) {
          open.push({ name: edge.name, start: span.start });
        } else {
          let match = -1;
          for (let index = open.length - 1; index >= 0; index -= 1) {
            if (open[index]?.name === edge.name) {
              match = index;
              break;
            }
          }
          if (match !== -1) {
            const start = open[match]?.start ?? span.start;
            open.length = match;
            if (open.length === 0) spans.push({ start, end: span.end });
          }
        }
      }
      walk(child);
    }
    const container = spanOf(node);
    if (open.length > 0 && container !== undefined) {
      spans.push({ start: open[0]?.start ?? container.start, end: container.end });
    }
  };
  walk(root);
  const ordered = spans.sort((left, right) => left.start - right.start || right.end - left.end);
  const disjoint: DroppedSpan[] = [];
  for (const span of ordered) {
    const previous = disjoint.at(-1);
    if (previous === undefined || span.start >= previous.end) disjoint.push(span);
  }
  return disjoint;
}

/**
 * The note body as standalone Markdown: only link, image, definition, and raw
 * HTML nodes are edited; every other byte keeps the producer's spelling. Spans
 * apply last-to-first through the shared editor, which refuses overlap.
 */
function projectBody(markdown: string, projection: Projection): string {
  const source = markdown.replace(/\r\n?/g, '\n');
  const tree = markdownToMdast(source, { features: { gfm: true } });
  const { links, definitions, rawHtml } = collectLinkNodes(tree);
  const dropped = documentHostSpans(tree);
  const edits: SpanEdit[] = [];

  for (const node of links) {
    if (node.type !== 'link' && node.type !== 'image') continue;
    addDestinationEdit(node, node.url, source, projection, dropped, edits);
  }

  for (const node of definitions) {
    if (node.type !== 'definition') continue;
    const span = spanOf(node);
    if (span === undefined || insideSpan(dropped, span.start, span.end)) continue;
    const destination = projectDestination(node.url, projection);
    if (destination === node.url) continue;
    const rewritten = rewriteDefinition(source.slice(span.start, span.end), destination);
    if (rewritten !== undefined) edits.push({ start: span.start, end: span.end, text: rewritten });
  }

  for (const node of rawHtml) {
    if (node.type !== 'html') continue;
    const span = spanOf(node);
    if (span === undefined || insideSpan(dropped, span.start, span.end)) continue;
    edits.push({ start: span.start, end: span.end, text: neutralizedHtml(node.value) });
  }

  for (const span of dropped) edits.push({ start: span.start, end: span.end, text: '' });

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
