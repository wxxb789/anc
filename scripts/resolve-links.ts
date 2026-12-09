/**
 * One walk of one note's Markdown, producing its rewritten body and its edges
 * from the same values.
 *
 * Each `link`, `image`, `linkReference`, and `imageReference` is resolved
 * exactly once, producing both the rewritten body text and (for published
 * notes) its `outgoing` edge so page hrefs and DB edges cannot drift. Edits
 * are applied by source span via `../src/lib/markdown-span-edits.ts` rather than
 * re-serializing the mdast tree, leaving untouched bytes intact and keeping
 * fenced/inline code naturally excluded.
 */

import { markdownToMdast, type MdastNode } from 'satteri';
import sanitizeHtml from 'sanitize-html';
import { resolveLink, type LinkIndex } from '../src/lib/link-resolution.ts';
import {
  classifyImageSource,
  type ImagePublisher,
  type MediaFailureReason,
} from '../src/lib/media.ts';
import { WITHHELD_LINK_TEXT, WITHHELD_ROUTE } from '../src/lib/route-path.ts';
import {
  applySpanEdits,
  codeSourceRanges,
  collectLinkNodes,
  delimitedMathRanges,
  displayText,
  escapeLabelEdits,
  inlineTitle,
  insideRanges,
  isWikilinkNode,
  labelSpan,
  rewriteDefinition,
  serializeText,
  spanOf,
  type SpanEdit,
} from '../src/lib/markdown-span-edits.ts';
import type { LinkFindingRow } from './write-report.ts';

/**
 * One image reference this note carries that the build refuses to publish.
 *
 * The row exists so the *report* can name it — the source file, the line, the
 * reference as authored — while the stream carries a count. An image reference
 * is never degraded: a broken `<img>`, a `/private/` link, and a silently
 * dropped element are all outcomes Goal 0009 forbids, so the producer collects
 * every failure and the build stops.
 */
export interface MediaFailureRow {
  /** The writing file's path, relative to the content directory. */
  readonly source: string;
  /** 1-indexed line within that file. */
  readonly line: number;
  /** The reference exactly as authored, so it can be searched for. */
  readonly link: string;
  readonly reason: MediaFailureReason;
  /** The private half of the reason: a construct, attribute or code point. */
  readonly detail?: string;
}

/** What one note's traversal produced. */
export interface TraversalResult {
  /** The body with every internal link rewritten. Every other byte unchanged. */
  readonly markdown: string;
  /** Published slugs this note links to, deduplicated, in document order. */
  readonly outgoing: readonly string[];
  /** Everything the report needs from this note. */
  readonly findings: readonly LinkFindingRow[];
  /**
   * Image references the build must refuse. Non-empty means the caller stops the
   * build; the body above has already degraded them to their authored alt text so
   * the value is self-consistent, but it is never written.
   */
  readonly mediaFailures: readonly MediaFailureRow[];
}

/**
 * Whether a reference names a file other than a note.
 *
 * The one question that decides whether an `![[…]]` embed is the media
 * pipeline's business or the note resolver's. A wikilink embed with no extension
 * is Obsidian's transclusion syntax for a note (`![[beta]]`, `![[A note]]`); one
 * carrying an extension names a file (`![[chart.png]]`, `![[report.pdf]]`), and
 * Goal 0009's boundary is that a referenced file which is not a note must be
 * published or fail. `.md` is excluded because `![[note.md]]` is still a note.
 */
function namesNonNoteFile(reference: string): boolean {
  const cut = reference.indexOf('#');
  const path = cut === -1 ? reference : reference.slice(0, cut);
  const slash = path.lastIndexOf('/');
  const base = slash === -1 ? path : path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return base.slice(dot).toLowerCase() !== '.md';
}

/**
 * Every `src` a fragment of raw HTML gives an `<img>`, in document order.
 *
 * Parsed by `sanitize-html` — the same parser that later decides whether an
 * element reaches the page — rather than matched with a regex, because the
 * question is what a *browser* would fetch and a regex over `[^>]*` stops at the
 * first `>` inside a quoted attribute. Measured shape: `<img alt="a > b"
 * src="x.png">` is one tag with one src, and a search that truncates at `>` sees
 * none.
 *
 * Returns `undefined` when the fragment mentions `<img` but the parser found no
 * element, which is malformed raw HTML rather than a remote image. The caller
 * treats that as a failure too: an `<img>` this build cannot read is not one it
 * can certify as remote.
 */
function rawImageSources(html: string): string[] | undefined {
  const sources: string[] = [];
  sanitizeHtml(html, {
    allowedTags: ['img'],
    // Not a security decision — the renderer's sanitizer owns that. The
    // attributes are only needed long enough for the transform to read `src`.
    allowedAttributes: { img: ['src', 'alt', 'title', 'width', 'height', 'loading', 'decoding', 'srcset', 'sizes'] },
    // Schemes are read, not filtered, here.
    allowedSchemes: [],
    allowProtocolRelative: true,
    transformTags: {
      img: (tagName, attribs) => {
        sources.push(typeof attribs['src'] === 'string' ? attribs['src'] : '');
        return { tagName, attribs };
      },
    },
  });
  return sources.length === 0 ? undefined : sources;
}

/** Rewrite unused or used internal reference definitions to remove withheld or source paths. */
function rewriteInternalDefinitions(
  markdown: string,
  definitionNodes: readonly MdastNode[],
  publishedDefinitions: ReadonlyMap<MdastNode, string>,
  sourcePath: string,
  index: LinkIndex,
  routeFor: (slug: string) => string,
  edits: SpanEdit[],
): void {
  for (const definition of definitionNodes) {
    if (definition.type !== 'definition') continue;
    const span = spanOf(definition);
    if (span === undefined) continue;
    const published = publishedDefinitions.get(definition);
    let destination: string;
    if (published !== undefined) {
      destination = published;
    } else {
      const resolution = resolveLink(definition.url, sourcePath, index, false);
      if (resolution.kind === 'resolved' || resolution.kind === 'ambiguous') {
        destination = `${routeFor(resolution.slug)}${resolution.anchor}`;
      } else if (resolution.kind === 'unpublished') {
        destination = WITHHELD_ROUTE;
      } else continue;
    }
    const text = rewriteDefinition(markdown.slice(span.start, span.end), destination);
    if (text !== undefined) edits.push({ start: span.start, end: span.end, text });
  }
}

/** Refuse any raw-HTML `<img>` whose `src` is not remote or an inline data URI. */
function collectRawHtmlImageFailures(
  rawNodes: readonly MdastNode[],
  sourcePath: string,
  mediaFailures: MediaFailureRow[],
): void {
  for (const node of rawNodes) {
    if (node.type !== 'html') continue;
    const value = node.value.replace(/<!--[\s\S]*?-->/g, '');
    if (!/<img[\s/>]/i.test(value)) continue;
    const span = spanOf(node);
    const sources = rawImageSources(value);
    const offenders =
      sources === undefined
        ? ['']
        : sources.filter((source) => classifyImageSource(source) !== 'remote');
    if (offenders.length === 0) continue;
    mediaFailures.push({
      source: sourcePath,
      line: span?.line ?? 1,
      link: value.trim(),
      reason: 'html-form',
    });
  }
}

/**
 * Resolve every link in one note, rewriting the body and collecting the edges.
 *
 * @param markdown The note's body, frontmatter already stripped.
 * @param sourcePath The note's path relative to the content root, which tiers 2
 *   and 5 resolve against.
 * @param index The corpus index, built once for the whole build.
 * @param selfSlug The writing note's own slug, so a link to its own heading
 *   renders without producing the self-edge `checkCorpus` rejects.
 * @param routeFor The public route for a published slug. Injected rather than
 *   hardcoded for the same reason `renderMarkdown` injects it: this module does
 *   not own the route shape, and a later ticket moving notes under a prefix must
 *   not have to edit a traversal.
 * @param media The asset publisher. Required rather than defaulted, because a
 *   default that ignored images is the fail-open shape this module exists to
 *   avoid: every local image reference must either publish or be recorded as a
 *   failure, and the caller is the only one that can say which.
 */
export async function resolveLinksIn(
  markdown: string,
  sourcePath: string,
  index: LinkIndex,
  selfSlug: string,
  routeFor: (slug: string) => string,
  media: ImagePublisher,
): Promise<TraversalResult> {
  const tree = markdownToMdast(markdown, { features: { wikilinks: true, gfm: true } });
  // `k[[x]]` is the ring of formal power series, not a link to `x`. The parser
  // does not know that from the markup alone, so every link whose span starts
  // inside `$$…$$` is left exactly as authored. Parsing math here instead was
  // measured to strip `$$…$$` from an image's `alt`, a real content loss; the
  // range check keeps the parser's alt text while shielding the expression.
  const mathRanges = delimitedMathRanges(markdown, codeSourceRanges(tree));
  const {
    links: nodes,
    nested: nestedNodes,
    definitions: definitionNodes,
    definitionsById: definitions,
    rawHtml: rawNodes,
  } = collectLinkNodes(tree as MdastNode);

  const edits: SpanEdit[] = [];
  const findings: LinkFindingRow[] = [];
  const mediaFailures: MediaFailureRow[] = [];
  /**
   * Definitions an image reference republished through, and the URL it became.
   *
   * The definition's own rewrite runs after the node loop, and without this it
   * would resolve the *source path* against the corpus and find no note, leaving
   * `[ref]: chart.png` in the body of the note that published it. No reader sees
   * a definition, but the body handed onward would still carry the one path the
   * asset pipeline replaced.
   */
  const publishedDefinitions = new Map<MdastNode, string>();
  const outgoing: string[] = [];
  const seen = new Set<string>();

  for (const node of nodes) {
    // A reference resolves through its definition's destination, and is then
    // rewritten exactly as the inline form with that destination would be — see
    // {@link rewriteDefinition} for the definition's own half.
    let url: string;
    let definition: MdastNode | undefined;
    if (node.type === 'link' || node.type === 'image') url = node.url;
    else if (node.type === 'linkReference' || node.type === 'imageReference') {
      definition = definitions.get(node.identifier);
      // The parser only emits a reference node when a matching definition
      // exists, so this is unreachable; a reference with nothing to resolve is
      // left as authored rather than guessed at.
      if (definition?.type !== 'definition') continue;
      url = definition.url;
    } else continue;
    // A node with no span cannot be edited and cannot be located in a report,
    // so it is left exactly as authored. `offset` is optional in unist —
    // `column` and `line` are the required pair — and every construct measured
    // here carries one, but a parser is free not to and a fabricated `0` would
    // splice text at the top of the document.
    const span = spanOf(node);
    if (span !== undefined && insideRanges(mathRanges, span.start)) continue;
    if (span === undefined) continue;

    // A reference's destination is a definition's, which is always Markdown
    // syntax — and `[[a] b][x]` starts with `[[` without being a wikilink.
    const isWikilink = (node.type === 'link' || node.type === 'image') && isWikilinkNode(node, markdown);
    const written = markdown.slice(span.start, span.end);
    const label = displayText(node, markdown);
    const nested = nestedNodes.has(node);

    // **Image references are the media pipeline's, not the note resolver's.**
    // Markdown image syntax is unambiguous; an `![[…]]` embed is the media
    // pipeline's only when it names a file rather than a note (`![[chart.png]]`
    // versus `![[beta]]`), which is what keeps Obsidian's note transclusion
    // syntax — and its existing demote-to-link behaviour — intact. Handing an
    // image to the note resolver would degrade it to text, to a `/private/` link,
    // or to a link to a note the author meant to display; none of which is a
    // picture.
    //
    // Decided before the resolver runs, and by the reference's own shape: the
    // ownership question has nothing to do with which note a path might name, and
    // asking it first means an image never pays for the five note-link tiers.
    const isImage = node.type === 'image' || node.type === 'imageReference';
    const mediaOwned = isImage && (!isWikilink || namesNonNoteFile(url));

    if (mediaOwned) {
      const outcome = await media.publish({ notePath: sourcePath, target: url, isWikilink });
      const title =
        node.type === 'image' ? node.title : definition?.type === 'definition' ? definition.title : null;
      if (outcome.kind === 'external') continue;
      if (outcome.kind === 'published') {
        // The destination is replaced and the alt text kept — the author's words
        // are the only description a reader without the image has. Written as an
        // inline image even when the source was a reference, because the
        // reference's destination is a source path this build never publishes.
        edits.push({
          start: span.start,
          end: span.end,
          text: `![${serializeText(label)}](${outcome.url}${inlineTitle(title)})`,
        });
        if (definition !== undefined) publishedDefinitions.set(definition, outcome.url);
        continue;
      }
      mediaFailures.push({
        source: sourcePath,
        line: span.line,
        link: written,
        reason: outcome.reason,
        ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
      });
      // Degraded to its own alt text so the returned body is self-consistent.
      // The caller stops the build; this value is never written.
      edits.push({ start: span.start, end: span.end, text: serializeText(label) });
      continue;
    }

    // **The single resolution, for everything that is not an image.** The
    // replacement text, the edge, and the finding all read this one value. There
    // is no second call and no second decision.
    const resolution = resolveLink(url, sourcePath, index, isWikilink);

    if (resolution.kind === 'external') {
      // Left byte-for-byte, including a wikilink that turned out to be a bare
      // fragment — rewriting one would change a link this build has no opinion
      // about.
      continue;
    }

    // **Every edit is written around the label, never over it.** A node's label
    // is where a nested node writes, so an edit spanning it would overwrite
    // whatever that nested node produced — measured, `applyEdits` refused the
    // overlap and the build failed on `[![logo](logo.png)](gone.md)`. Splitting
    // each rewrite into the two regions on either side of the label is what
    // makes an outer node and a nested one both writable in one pass. A node
    // with no label span — an image, or a link the parser gave none — has
    // nothing nested to protect and is replaced whole.
    //
    // The whole-span form is also the only one that could escape its label
    // *through* {@link serializeText}: the split form leaves the label's own
    // bytes in place, which is what preserves a nested node's rewrite. So the
    // split form escapes its label separately, in edits scoped to the label's
    // own text nodes — see {@link escapeLabelEdits}, which is where that had
    // been missing for as long as the split form existed.
    const inner = node.type === 'link' || node.type === 'linkReference' ? labelSpan(node) : undefined;
    const rewrite = (before: string, after: string, fallbackLabel = label): void => {
      if (inner === undefined) {
        edits.push({
          start: span.start,
          end: span.end,
          text: before + serializeText(fallbackLabel) + after,
        });
        return;
      }
      edits.push({ start: span.start, end: inner.start, text: before });
      edits.push({ start: inner.end, end: span.end, text: after });
      // Only where an anchor is actually opened. An `unresolved` link degrades
      // to plain text, and text is not a construct a `]` can break — escaping
      // there would ship the author a visible backslash in prose.
      if (before !== '') escapeLabelEdits(node, markdown, edits);
    };

    if (resolution.kind === 'unresolved' || resolution.kind === 'unpublished') {
      // **`unpublished` keeps the author's label whole and becomes a live link
      // to {@link WITHHELD_ROUTE}.** Owner decision, 2026-08-17, reversing the
      // 2026-08-14 rule that reduced the label to the target's last segment.
      //
      // What changed, measured on the same input:
      //
      //     See [[clients/acme/2026-renewal]] for the numbers.
      //     before:  See 2026-renewal for the numbers.
      //     after:   See [clients/acme/2026-renewal](/private/) for the numbers.
      //
      // **What it costs, stated because the code cannot state it later.** A
      // wikilink's label *is* its target, so the full path of every withheld
      // note a published note links now enters `dist/`. One `grep` over the
      // built site lists the directory structure the author excluded. That is
      // the intended consequence rather than an oversight; the owner heard it
      // and kept the rule. The withheld note's *body* still never ships, which
      // is a different fact and is gated separately.
      //
      // `unresolved` still degrades to text: there is no honest destination for
      // a link to nothing, and `/private/` would claim the target exists.
      //
      // **A withheld node nested inside a link stays text**, and that is forced
      // rather than chosen: CommonMark has no nested anchor, so emitting one
      // produces `[[chart](/private/)](/target/)` — measured through the shipped
      // renderer as `[<a href="/private/">chart</a>](/notes-beta/)`, an anchor
      // to the withheld page with the outer link destroyed and its closing
      // syntax spilled into the prose. A `link` inside a `link` is
      // unrepresentable in mdast (measured), so the containers this has to
      // survive are the image and the two *reference* forms — see
      // {@link CONTAINS_LINK}, which is where omitting `linkReference` put the
      // nested anchor back.
      //
      // The label a nested node keeps is its own text, which for an image is
      // the alt the author wrote. That is usually not the path — but
      // `![[private/chart.png]]` has an alt *equal to* the path, so this drops
      // the path in some spellings and keeps it in others. Neither is a privacy
      // property any more; what decides it is only whether an anchor can open
      // here.
      const live = resolution.kind === 'unpublished' && !nested;
      // The slug is not available on an `unpublished` resolution — there is no
      // published note to name — so an empty label falls back to the withheld
      // page's own title. `[](x.md)` and `![](x.png)` otherwise emit
      // `<a href="/private/"></a>`, an anchor with no accessible name, which is
      // the defect the resolved branch below already guards against with
      // `label || resolution.slug`. Under the previous rule these degraded to
      // nothing at all, so the shape did not exist to guard.
      if (live) rewrite('[', `](${WITHHELD_ROUTE})`, label || WITHHELD_LINK_TEXT);
      else rewrite('', '');
      findings.push({
        source: sourcePath,
        line: span.line,
        link: written,
        outcome: resolution.kind,
        ...(resolution.kind === 'unpublished' ? { candidates: [...resolution.candidates] } : {}),
      });
      continue;
    }

    // Resolved or ambiguous: both render, and both contribute an edge. An
    // ambiguous link is a link that *worked* — decision D1 makes ambiguity a
    // warning, because failing is worst exactly where it is most likely and a
    // stranger running this tool cannot always act on it. What separates the two
    // is that one is reported.
    //
    // **An `![[note]]` embed becomes a link, not an image.** Obsidian
    // transcludes it — the target note's content is rendered inline — and
    // nothing here does that: transclusion is a content decision (which
    // headings, how deep, what happens to a cycle) that no ticket has made. An
    // `<img src>` pointing at an HTML page is the one outcome that is certainly
    // wrong, so the embed degrades to an ordinary link to the note, and the
    // report says an embed was demoted rather than leaving the author to
    // discover a missing image. An embed of a *file* — the ordinary
    // `![[diagram.png]]` — never reaches here: an image is not a published note,
    // so it left as `unpublished` above.
    // The image node reaching this point is a wikilink embed of a note — the
    // media branch above owns every file reference — and it is demoted to a
    // link for the reason this branch states. `isImage` is the same test made
    // before that branch, so control-flow narrowing cannot hide it.
    const embedDemoted = isImage;
    const href = `${routeFor(resolution.slug)}${resolution.anchor}`;
    // The slug is the fallback name for a node with no label at all — `[](x)`
    // and an image whose alt is empty — because `[](/route/)` renders an anchor
    // with no accessible name. A node that *has* a label keeps it, whatever it
    // contains.
    rewrite('[', `](${href})`, label || resolution.slug);

    if (embedDemoted) {
      findings.push({
        source: sourcePath,
        line: span.line,
        link: written,
        outcome: 'embed-not-transcluded',
      });
    }

    // A note linking to its own heading is ordinary, and `checkCorpus` rejects
    // an entry that lists itself in `outgoing`. The link still renders — the
    // anchor is real — and simply contributes no edge.
    if (resolution.slug !== selfSlug && !seen.has(resolution.slug)) {
      seen.add(resolution.slug);
      outgoing.push(resolution.slug);
    }

    if (resolution.kind === 'ambiguous') {
      findings.push({
        source: sourcePath,
        line: span.line,
        link: written,
        outcome: 'ambiguous',
        candidates: [...resolution.candidates],
        resolvedTo: resolution.path,
      });
    }
  }

  rewriteInternalDefinitions(
    markdown,
    definitionNodes,
    publishedDefinitions,
    sourcePath,
    index,
    routeFor,
    edits,
  );
  collectRawHtmlImageFailures(rawNodes, sourcePath, mediaFailures);

  return { markdown: applySpanEdits(markdown, edits), outgoing, findings, mediaFailures };
}
