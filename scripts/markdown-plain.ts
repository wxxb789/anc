/**
 * Plain-text projection of one note body: the title and excerpt the artifact,
 * feed, page metadata, and search index carry.
 *
 * Parsed by `satteri` with the renderer's own feature set, so a construct the
 * page renders as a heading, a code block, or math is read as that construct
 * rather than as prose — the shapes a line-oriented strip cannot tell apart.
 * The producer calls this after link resolution, because the published fields
 * describe the rewritten body; discovery defers every derived title and excerpt
 * to this stage instead of loading a parser to reach them.
 */

import { markdownToMdast, type MdastNode } from 'satteri';
import { spanOf } from '../src/lib/markdown-span-edits.ts';

/** Code points the excerpt keeps before its ellipsis. */
const EXCERPT_LIMIT = 200;

/**
 * The renderer's parser features, minus the render-only pieces.
 *
 * `singleDollarTextMath: false` is load-bearing: an ordinary price must survive
 * as prose, because a stripper wider than the renderer eats an author's words.
 * `wikilinks: false` is the renderer's setting and also the projection's: a
 * resolved link is already inline syntax, so a `[[…]]` left here is an
 * unresolved one the producer must not silently swallow.
 */
const FEATURES = {
  frontmatter: false,
  gfm: true,
  math: { singleDollarTextMath: false },
  smartPunctuation: false,
  wikilinks: false,
} as const;

/** A note's plain title (when it has an `h1`) and its bounded plain excerpt. */
export interface PlainProjection {
  /** The first top-level `h1`'s text, or `undefined` when the note has none. */
  readonly title: string | undefined;
  /** The body's prose with markup, code, and math removed, at most 200 code points. */
  readonly excerpt: string;
}

/** A paragraph's text split where a construct was removed, so the seam can be rejoined. */
type Segment = { readonly removed: true } | { readonly removed: false; readonly text: string };

/** Nodes whose children are inline content to be read as one run of text. */
const INLINE_CONTEXT: Readonly<Record<string, true>> = {
  paragraph: true,
  heading: true,
  tableCell: true,
  emphasis: true,
  strong: true,
  delete: true,
  link: true,
  superscript: true,
  subscript: true,
};

/** Inline nodes emitted as the source wrote them rather than reinterpreted. */
const VERBATIM_INLINE: Readonly<Record<string, true>> = {
  linkReference: true,
  imageReference: true,
  footnoteReference: true,
};

const childrenOf = (node: MdastNode): MdastNode[] => ('children' in node ? (node.children as MdastNode[]) : []);

/** The source text a node was written as, when the parser recorded its offsets. */
function written(node: MdastNode, source: string): string | undefined {
  const span = spanOf(node);
  return span === undefined ? undefined : source.slice(span.start, span.end);
}

/** The characters a resolved string is compared against at a removal seam. */
const TERMINAL_PUNCTUATION = /^[.,;:!?)\]]/;

/**
 * One paragraph's text, with removed constructs leaving a single space unless
 * the next character is punctuation the removal stranded.
 */
function joined(segments: readonly Segment[]): string {
  let text = '';
  let removed = false;
  for (const segment of segments) {
    if (segment.removed) {
      text = text.trimEnd();
      removed = true;
      continue;
    }
    if (!removed) {
      text += segment.text;
      continue;
    }
    const next = segment.text.trimStart();
    // A whitespace-only run belongs to the seam. Consuming it here would clear
    // the pending boundary and concatenate the words either side of the
    // removal: "Use `foo` **always**" used to become "Usealways".
    if (next === '') continue;
    text += text === '' || TERMINAL_PUNCTUATION.test(next) ? next : ` ${next}`;
    removed = false;
  }
  return text;
}

/** Append the inline text of each child of an inline-context node. */
function inlineSegments(node: MdastNode, source: string, into: Segment[]): void {
  for (const child of childrenOf(node)) {
    switch (child.type) {
      case 'text':
        into.push({ removed: false, text: child.value });
        break;
      case 'inlineCode':
      case 'inlineMath':
        into.push({ removed: true });
        break;
      case 'image':
        into.push({ removed: false, text: child.alt ?? '' });
        break;
      case 'html':
        into.push({ removed: false, text: child.value });
        break;
      case 'break':
        into.push({ removed: false, text: ' ' });
        break;
      default:
        if (VERBATIM_INLINE[child.type] === true) {
          into.push({ removed: false, text: written(child, source) ?? '' });
        } else if (INLINE_CONTEXT[child.type] === true) {
          inlineSegments(child, source, into);
        } else if ('value' in child && typeof child.value === 'string') {
          into.push({ removed: false, text: child.value });
        } else {
          inlineSegments(child, source, into);
        }
    }
  }
}

/** One inline run's text, seams rejoined. */
function inlineText(node: MdastNode, source: string): string {
  const segments: Segment[] = [];
  inlineSegments(node, source, segments);
  return joined(segments);
}

/**
 * One node's readable text.
 *
 * Block constructs the renderer does not serve as prose — headings, code,
 * math, thematic breaks — contribute nothing. A reference definition or a raw
 * HTML block is emitted as written: nothing here resolves one, and inventing a
 * reading of it would be a second interpretation of the corpus.
 */
function nodeText(node: MdastNode, source: string): string {
  if (node.type === 'heading' || node.type === 'code' || node.type === 'math' || node.type === 'thematicBreak') {
    return '';
  }
  if (node.type === 'definition') return written(node, source) ?? '';
  if (node.type === 'html') return node.value;
  if (INLINE_CONTEXT[node.type] === true) return inlineText(node, source);
  const nested = childrenOf(node)
    .map((child) => nodeText(child, source).trim())
    .filter((text) => text !== '');
  if (nested.length > 0) return nested.join(' ');
  return 'value' in node && typeof node.value === 'string' ? node.value : '';
}

/** Collapse whitespace, and drop a math delimiter the parser left as text. */
function oneLine(text: string): string {
  return text.replaceAll('$$', '').replace(/\s+/g, ' ').trim();
}

/**
 * Project a rewritten note body to the two plain-text fields the artifact
 * publishes.
 *
 * The excerpt is the whole body's prose in document order, headings and code
 * removed, which is the text a reader receives rather than the bytes an author
 * wrote. It is bounded the way a search result is, and the bound is applied
 * after normalization so it never splits a whitespace run.
 */
export function projectMarkdown(markdown: string): PlainProjection {
  const tree = markdownToMdast(markdown, { features: FEATURES });
  // Only a top-level `h1` names the note: one inside a quote or a list item is
  // part of that block's own reading, and the renderer does not lift it either.
  const heading = childrenOf(tree).find((child) => child.type === 'heading' && child.depth === 1);
  const title = heading === undefined ? undefined : oneLine(inlineText(heading, markdown));
  const excerpt = oneLine(
    childrenOf(tree)
      .map((child) => nodeText(child, markdown).trim())
      .filter((text) => text !== '')
      .join(' '),
  );
  const points = Array.from(excerpt);
  return {
    title: title === '' ? undefined : title,
    // Counted in code points, not UTF-16 units: a slice at a unit boundary can
    // cut a surrogate pair in half and put an unpaired surrogate into the
    // artifact, the feed, and every description that repeats them.
    excerpt:
      points.length > EXCERPT_LIMIT ? `${points.slice(0, EXCERPT_LIMIT).join('').trimEnd()}…` : excerpt,
  };
}
