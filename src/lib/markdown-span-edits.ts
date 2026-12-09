/**
 * Source-span primitives for editing Markdown in place without re-serializing
 * an mdast tree.
 *
 * Owns span extraction, AST node collection, code/math exclusion ranges,
 * decoded-text serialization, in-place label bracket escaping, reference
 * definition rewriting, and overlap-free last-to-first span application.
 */

import type { MdastNode } from 'satteri';

/** One span of the source to replace, and what to replace it with. */
export interface SpanEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** A node's byte/character offset span and 1-indexed start line. */
export interface SourceSpan {
  readonly start: number;
  readonly end: number;
  readonly line: number;
}

/** Result of one pre-order walk collecting every link-relevant node. */
export interface CollectedLinkNodes {
  readonly links: readonly MdastNode[];
  readonly nested: ReadonlySet<MdastNode>;
  readonly definitions: readonly MdastNode[];
  readonly definitionsById: ReadonlyMap<string, MdastNode>;
  readonly rawHtml: readonly MdastNode[];
}

/**
 * Node types that render as an anchor or embed container, so nothing inside one
 * may open another anchor.
 */
const CONTAINS_LINK: ReadonlySet<string> = new Set([
  'link',
  'image',
  'linkReference',
  'imageReference',
]);

/**
 * Every character that begins or participates in Markdown/HTML syntax when
 * serializing decoded text back into an inline label or title.
 */
const MARKDOWN_SYNTAX: Readonly<Record<string, true>> = {
  '\\': true,
  '"': true,
  '`': true,
  '*': true,
  _: true,
  '[': true,
  ']': true,
  '<': true,
  '&': true,
  '~': true,
  '|': true,
  $: true,
};

/**
 * A node's source span and its line, or `undefined` if the parser omitted offsets.
 */
export function spanOf(node: MdastNode | undefined): SourceSpan | undefined {
  const position = node?.position;
  if (position === undefined) return undefined;
  const { start, end } = position;
  if (start.offset === undefined || end.offset === undefined) return undefined;
  return { start: start.offset, end: end.offset, line: start.line };
}

/**
 * Walk an mdast tree once in document order, collecting every link/image node
 * (marking nested descendants of `CONTAINS_LINK`), reference definitions
 * (first-definition-wins per CommonMark), and raw HTML nodes.
 */
export function collectLinkNodes(root: MdastNode): CollectedLinkNodes {
  const links: MdastNode[] = [];
  const nested = new Set<MdastNode>();
  const definitions: MdastNode[] = [];
  const definitionsById = new Map<string, MdastNode>();
  const rawHtml: MdastNode[] = [];

  const walk = (node: MdastNode, inside: boolean): void => {
    const isLinkContainer = CONTAINS_LINK.has(node.type);
    if (isLinkContainer) {
      links.push(node);
      if (inside) nested.add(node);
    } else if (node.type === 'definition') {
      definitions.push(node);
      if (!definitionsById.has(node.identifier)) definitionsById.set(node.identifier, node);
    } else if (node.type === 'html') {
      rawHtml.push(node);
    }
    const nextInside = inside || isLinkContainer;
    for (const child of ('children' in node ? node.children : []) as MdastNode[]) {
      walk(child, nextInside);
    }
  };

  walk(root, false);
  return { links, nested, definitions, definitionsById, rawHtml };
}

/** The sorted source ranges covered by code spans and fences. */
export function codeSourceRanges(tree: MdastNode): [number, number][] {
  const ranges: [number, number][] = [];
  const walk = (node: MdastNode): void => {
    const item = node as { type: string; children?: MdastNode[] };
    if (item.type === 'code' || item.type === 'inlineCode') {
      const span = spanOf(node);
      if (span !== undefined) ranges.push([span.start, span.end]);
      return;
    }
    for (const child of item.children ?? []) walk(child);
  };
  walk(tree);
  return ranges.sort(([left], [right]) => left - right);
}

/**
 * The source ranges covered by `$$…$$`, paired left to right while skipping
 * delimiters that fall inside code spans or fences.
 */
export function delimitedMathRanges(
  markdown: string,
  code: readonly [number, number][],
): [number, number][] {
  const ranges: [number, number][] = [];
  let open = -1;
  for (let index = 0; index < markdown.length - 1; index += 1) {
    if (markdown[index] !== '$' || markdown[index + 1] !== '$') continue;
    if (insideRanges(code, index)) {
      index += 1;
      continue;
    }
    if (open === -1) open = index;
    else {
      ranges.push([open, index + 2]);
      open = -1;
    }
    index += 1;
  }
  return ranges;
}

/** Whether one source offset falls inside a sorted list of `[start, end)` ranges. */
export function insideRanges(ranges: readonly [number, number][], offset: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = ranges[middle]!;
    if (offset < start) high = middle - 1;
    else if (offset >= end) low = middle + 1;
    else return true;
  }
  return false;
}

/**
 * The span a node's label occupies in the source, or `undefined` if it has none.
 *
 * Splitting an outer link rewrite around this span leaves nested nodes' own
 * spans untouched so inner and outer edits never overlap.
 */
export function labelSpan(node: MdastNode): { start: number; end: number } | undefined {
  const children = 'children' in node ? node.children : [];
  const first = spanOf(children[0] as MdastNode | undefined);
  const last = spanOf(children.at(-1) as MdastNode | undefined);
  return first === undefined || last === undefined
    ? undefined
    : { start: first.start, end: last.end };
}

/**
 * The display text a link or image leaves behind: alt text for images, or the
 * raw source slice of its children for links so inline markup survives.
 */
export function displayText(node: MdastNode, source: string): string {
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  const span = labelSpan(node);
  return span === undefined ? '' : source.slice(span.start, span.end);
}

/** Whether a node was authored as `[[…]]` or `![[…]]`, decided from its source span. */
export function isWikilinkNode(node: MdastNode, source: string): boolean {
  const span = spanOf(node);
  if (span === undefined) return false;
  const text = source.slice(span.start, span.end);
  return text.startsWith('[[') || text.startsWith('![[');
}

/**
 * Decoded text -> Markdown inline source (used for image `alt` and `title`).
 *
 * Escapes every Markdown/HTML syntax character, doubles every backslash
 * unconditionally, and encodes LF/CR as numeric character references.
 */
export function serializeText(text: string): string {
  let result = '';
  for (const character of text) {
    if (character === '\n') result += '&#10;';
    else if (character === '\r') result += '&#13;';
    else if (MARKDOWN_SYNTAX[character] === true) result += `\\${character}`;
    else result += character;
  }
  return result;
}

/** An image title quoted and serialized from the parser's decoded value. */
export function inlineTitle(title: string | null | undefined): string {
  if (typeof title !== 'string' || title === '') return '';
  return ` "${serializeText(title)}"`;
}

/**
 * Emit edits escaping unescaped `[` and `]` inside `text` descendants of a
 * link label, skipping `inlineCode` and any descendant under a nested link/image
 * (including GFM autolinks) so existing escapes and inner rewrites stay intact.
 */
export function escapeLabelEdits(node: MdastNode, source: string, into: SpanEdit[]): void {
  const walk = (current: MdastNode, insideNested: boolean): void => {
    for (const child of ('children' in current ? current.children : []) as MdastNode[]) {
      const nested = insideNested || CONTAINS_LINK.has(child.type);
      if (child.type === 'text' && !nested) {
        const span = spanOf(child);
        if (span !== undefined) {
          const written = source.slice(span.start, span.end);
          const escaped = written.replace(/(\\*)([[\]])/g, (_, slashes: string, bracket: string) =>
            slashes.length % 2 === 1 ? `${slashes}${bracket}` : `${slashes}\\${bracket}`,
          );
          if (escaped !== written) into.push({ start: span.start, end: span.end, text: escaped });
        }
      }
      walk(child, nested);
    }
  };
  walk(node, false);
}

/**
 * Rewrite a reference definition to point at `destination`, preserving its
 * authored label bytes up to the first unescaped `]` and dropping any title.
 */
export function rewriteDefinition(written: string, destination: string): string | undefined {
  let slashes = 0;
  for (let index = 1; index < written.length; index += 1) {
    const character = written[index];
    if (character === ']' && slashes % 2 === 0) return `${written.slice(0, index + 1)}: ${destination}`;
    slashes = character === '\\' ? slashes + 1 : 0;
  }
  return undefined;
}

/**
 * Replace spans last-to-first, refusing any overlap so earlier replacements
 * never shift later offsets and no two nodes can splice over one another.
 */
export function applySpanEdits(source: string, edits: readonly SpanEdit[]): string {
  const ordered = [...edits].sort((a, b) => b.start - a.start);
  let result = source;
  let boundary = source.length;
  for (const edit of ordered) {
    if (edit.end > boundary) {
      throw new Error(
        'two link nodes claimed overlapping source spans, so the rewritten body would be ' +
          'neither. Every rewrite is written around a node label rather than over it, so no ' +
          'input should reach this — the note that did is worth reporting.',
      );
    }
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    boundary = edit.start;
  }
  return result;
}
