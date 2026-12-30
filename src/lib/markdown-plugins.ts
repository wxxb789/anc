/**
 * Build-time Prism code highlighting and HAST transform plugins for Markdown
 * rendering: headings, Obsidian callouts, code/diagram fences, math carriers,
 * standalone image figures, task lists, and scrollable tables.
 */

import type { HastNode, HastPluginDefinition } from 'satteri';
import Slugger from 'github-slugger';
import { runHighlighterWithAstro } from '@astrojs/prism/dist/highlighter';
import prismComponents from 'prismjs/components.json' with { type: 'json' };
import type { Translation } from './translations.ts';
import { boundLabel, extractRawHtmlIds, imageSourceSurvivesPolicy } from './markdown-sanitize.ts';
import { delimitedTableNode, parseDelimitedTable } from './table-data.ts';
import { parseTimeline, timelineNode } from './timeline.ts';

/** A heading authored in the Markdown body, in document order. */
export interface Heading {
  depth: number;
  id: string;
  text: string;
}

export interface DiagramRequest {
  readonly source: string;
  readonly token: string;
}

export interface MathRequest {
  readonly tex: string;
  readonly isDisplay: boolean;
  readonly token: string;
}

export interface CollectedNoteMetadata {
  readonly headings: Heading[];
  /**
   * Raw-HTML `id` occurrences counted by value so `sanitizeRenderedHtml()` denies each
   * decoy claim without stripping a genuine generated footnote id of the same
   * string.
   */
  readonly rawIds: Map<string, number>;
  hasCode: boolean;
  hasMath: boolean;
  hasMermaid: boolean;
  hasTable: boolean;
  hasTimeline: boolean;
  hasZoomableImage: boolean;
  hasFormulaCard: boolean;
  hasCards: boolean;
  hasInlineGraph: boolean;
  hasMap: boolean;
}

/**
 * Placeholders that survive `sanitize-html` as plain text nodes and are
 * replaced positionally after sanitization with trusted MathML / diagram SVG.
 */
export const DIAGRAM_TOKEN_PREFIX = 'renderedDiagramPlaceholder';
const DIAGRAM_TOKEN_SUFFIX = 'End';
export const MATH_TOKEN_PREFIX = 'renderedMathPlaceholder';
const MATH_TOKEN_SUFFIX = 'End';

const MATH_LANGUAGE = 'math';
const CHEM_LANGUAGE = 'chem';
const MERMAID_LANGUAGE = 'mermaid';
const TIMELINE_LANGUAGE = 'timeline';
const CSV_LANGUAGE = 'csv';
const TSV_LANGUAGE = 'tsv';
const UNHIGHLIGHTED_LANGUAGES: ReadonlySet<string> = new Set([
  MATH_LANGUAGE,
  CHEM_LANGUAGE,
  MERMAID_LANGUAGE,
]);

const PRISM_LANGUAGES: ReadonlySet<string> = new Set(
  Object.entries(prismComponents.languages).flatMap(([id, meta]) =>
    id === 'meta' ? [] : [id, ...[((meta as { alias?: string | string[] }).alias ?? [])].flat()],
  ),
);

/**
 * Prism languages that mutate another grammar when lazily loaded (`jsdoc`,
 * `css-extras`, etc.). Preloading all modifiers once makes highlighting
 * independent of page build order.
 */
const GRAMMAR_MODIFIERS: readonly string[] = Object.entries(prismComponents.languages)
  .filter(([id, meta]) => id !== 'meta' && 'modify' in (meta as object))
  .map(([id]) => id);

const grammarsReady: Promise<void> = (async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  require('prismjs');
  const loadLanguages = require('prismjs/components/index.js') as (langs: readonly string[]) => void;
  loadLanguages(GRAMMAR_MODIFIERS);
})();

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  cmd: 'batch',
  ps1: 'powershell',
  text: 'plaintext',
};

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const DIAGRAM_KIND_NAMES: Readonly<Record<string, string>> = {
  graph: 'Flowchart',
  flowchart: 'Flowchart',
  'flowchart-v2': 'Flowchart',
  sequencediagram: 'Sequence',
  classdiagram: 'Class',
  'statediagram-v2': 'State',
  statediagram: 'State',
  erdiagram: 'Entity-relationship',
  journey: 'User journey',
  gitgraph: 'Git graph',
  'xychart-beta': 'XY chart',
  'sankey-beta': 'Sankey',
  'block-beta': 'Block',
  'packet-beta': 'Packet',
  'architecture-beta': 'Architecture',
  'treemap-beta': 'Treemap',
  'radar-beta': 'Radar',
  quadrantchart: 'Quadrant',
  requirementdiagram: 'Requirement',
  c4context: 'C4 context',
  mindmap: 'Mind map',
  kanban: 'Kanban',
  timeline: 'Timeline',
  gantt: 'Gantt',
  pie: 'Pie',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/**
 * Namespace Prism token classes to `token-*` so the sanitizer's `span` class
 * allowlist stays closed against layout class collisions.
 */
function namespaceTokenClasses(html: string): string {
  return html.replace(/class="([^"]*)"/g, (_match, list: string) => {
    const namespaced = list
      .split(/\s+/)
      .filter(Boolean)
      .map((name) => (name === 'token' ? name : `token-${name}`));
    return `class="${namespaced.join(' ')}"`;
  });
}

async function highlight(code: string, language: string): Promise<string> {
  const grammar = LANGUAGE_ALIASES[language] ?? language;
  if (UNHIGHLIGHTED_LANGUAGES.has(language) || !PRISM_LANGUAGES.has(grammar)) return escapeHtml(code);
  await grammarsReady;
  const { html } = await runHighlighterWithAstro(grammar, code);
  // Prism returns unescaped verbatim input when a grammar tokenizes nothing.
  return html === code ? escapeHtml(code) : namespaceTokenClasses(html);
}

/** Derive an accessible diagram caption from its Mermaid `title` directive or diagram kind. */
export function diagramCaption(source: string, caption: Translation['diagramCaption']): string {
  const declared =
    /^\s*(?:---[\s\S]*?\btitle:\s*(.+?)$|(?:pie|gantt|journey|xychart-beta|quadrantChart|radar-beta)\s+title\s+(.+?)$)/m.exec(
      source,
    );
  const title = (declared?.[1] ?? declared?.[2])?.trim().replace(/^["']|["']$/g, '');
  if (title !== undefined && title !== '') return boundLabel(title);

  const kind = /^\s*(?:---[\s\S]*?---\s*)?([A-Za-z][\w-]*)/.exec(source)?.[1] ?? 'Mermaid';
  return caption(DIAGRAM_KIND_NAMES[kind.toLowerCase()] ?? kind);
}

/** A `className` property as a list, whether the renderer wrote a string or an array. */
export function asClassList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return typeof value === 'string' ? value.split(/\s+/) : [];
}

/** The info-string language a fenced code node carries. */
export function fenceLanguage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const lang = (data as Record<string, unknown>)['lang'];
  return typeof lang === 'string' ? lang : undefined;
}

function fenceMeta(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const meta = (data as Record<string, unknown>)['meta'];
  return typeof meta === 'string' ? meta : undefined;
}

/** `title="…"` / `label="…"` in a fence info string, quoted or bare. */
function fenceAttributes(meta: string | undefined): { title?: string; label?: string } {
  const found: { title?: string; label?: string } = {};
  if (meta === undefined) return found;
  const pattern = /(?:^|\s)(title|label)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  for (const match of meta.matchAll(pattern)) {
    const key = match[1] as 'title' | 'label';
    const value = (match[2] ?? match[3] ?? match[4] ?? '').trim();
    if (value !== '') found[key] = value;
  }
  return found;
}

/**
 * Split leading `% title:` / `% label:` comment lines off a TeX body.
 *
 * A percent comment is ordinary TeX, so this syntax is readable by any TeX
 * engine and by Obsidian's math block; only the two named keys are consumed,
 * and only until the expression itself starts. A directive after the first
 * TeX line is a comment inside the expression, not a card header.
 */
function formulaSource(source: string): { title?: string; label?: string; body: string } {
  const found: { title?: string; label?: string } = {};
  const body: string[] = [];
  let leading = true;
  for (const line of source.split('\n')) {
    if (leading) {
      const match = /^\s*%\s*(title|label)\s*:\s*(.*?)\s*$/.exec(line);
      if (match !== null) {
        const value = match[2]!;
        if (value !== '') found[match[1] as 'title' | 'label'] = value;
        continue;
      }
      if (line.trim() !== '') leading = false;
    }
    body.push(line);
  }
  return { ...found, body: body.join('\n').trim() };
}

const MHCHEM_COMMAND = /\\(?:ce|pu)(?![A-Za-z])/;

function formulaCard(
  kind: 'math' | 'chem',
  tex: string,
  title: string | undefined,
  label: string | undefined,
  maths: MathRequest[],
): HastNode {
  const token = `${MATH_TOKEN_PREFIX}${maths.length}${MATH_TOKEN_SUFFIX}`;
  maths.push({ tex, isDisplay: true, token });
  return {
    type: 'element',
    tagName: 'figure',
    properties: {
      className: ['formula-card'],
      'data-formula-kind': kind,
      'data-formula-tex': tex,
    },
    children: [
      ...(title === undefined && label === undefined
        ? []
        : [
            {
              type: 'element' as const,
              tagName: 'figcaption',
              properties: { className: ['formula-card-header'] },
              children: [
                ...(title === undefined ? [] : [{ type: 'text' as const, value: title }]),
                ...(label === undefined
                  ? []
                  : [
                      {
                        type: 'element' as const,
                        tagName: 'span',
                        properties: { className: ['formula-card-label'] },
                        children: [{ type: 'text' as const, value: label }],
                      },
                    ]),
              ],
            },
          ]),
      {
        type: 'element',
        tagName: 'div',
        properties: { className: ['formula-card-body'], tabindex: '0' },
        children: [{ type: 'text', value: token }],
      },
    ],
  };
}

function hasOnlyContent(children: readonly unknown[], image: unknown, captions: boolean): boolean {
  let images = 0;
  for (const raw of children) {
    const child = raw as {
      type: string;
      tagName?: string;
      value?: string;
      children?: unknown[];
    };
    if (child.type === 'text') {
      if ((child.value ?? '').trim() !== '') return false;
      continue;
    }
    if (child.type !== 'element') return false;
    if (child === image) {
      images += 1;
      continue;
    }
    if (captions && child.tagName === 'figcaption') continue;
    return false;
  }
  return images === 1;
}

function zoomableImage(node: { properties?: Record<string, unknown> }, parent: unknown): boolean {
  const alt = node.properties?.['alt'];
  const source = node.properties?.['src'];
  if (typeof alt !== 'string' || alt.trim() === '') return false;
  if (typeof source !== 'string' || !imageSourceSurvivesPolicy(source)) return false;
  const holder = parent as
    | { type: string; tagName?: string; properties?: Record<string, unknown>; children?: unknown[] }
    | undefined;
  if (holder === undefined || holder.type !== 'element') return false;
  if (holder.tagName === 'a') return false;
  if (holder.tagName === 'p' || holder.tagName === 'li') {
    return hasOnlyContent(holder.children ?? [], node, false);
  }
  if (holder.tagName === 'figure') {
    return (
      asClassList(holder.properties?.['className']).includes('image-figure') &&
      hasOnlyContent(holder.children ?? [], node, true)
    );
  }
  return false;
}

function containsZoomableImage(node: { children?: readonly unknown[] }, parent?: unknown): boolean {
  for (const raw of node.children ?? []) {
    const child = raw as {
      type: string;
      tagName?: string;
      properties?: Record<string, unknown>;
      children?: unknown[];
    };
    if (child.type !== 'element') continue;
    if (child.tagName === 'img' && zoomableImage(child, parent)) return true;
    if (containsZoomableImage(child, child)) return true;
  }
  return false;
}

function isRenderedSource(item: { tagName?: string; properties?: Record<string, unknown> }): boolean {
  const classes = asClassList(item.properties?.['className']);
  return (
    (item.tagName === 'code' && classes.some((name) => name === 'language-math' || name === 'language-mermaid')) ||
    (item.tagName === 'span' && (classes.includes('math-inline') || classes.includes('math-display')))
  );
}

function textOutsideRenderedSources(node: { children?: readonly unknown[] }): string {
  let text = '';
  const walk = (children: readonly unknown[]): void => {
    for (const child of children) {
      const item = child as {
        type: string;
        tagName?: string;
        value?: string;
        children?: unknown[];
        properties?: Record<string, unknown>;
      };
      if (item.type === 'text') {
        text += item.value ?? '';
        continue;
      }
      if (item.type !== 'element' || isRenderedSource(item)) continue;
      if (item.children !== undefined) walk(item.children);
    }
  };
  walk(node.children ?? []);
  return text;
}

function containsRenderedSource(node: { children?: readonly unknown[] }): boolean {
  for (const child of node.children ?? []) {
    const item = child as {
      type: string;
      tagName?: string;
      children?: unknown[];
      properties?: Record<string, unknown>;
    };
    if (item.type !== 'element') continue;
    if (isRenderedSource(item) || containsRenderedSource(item)) return true;
  }
  return false;
}

function taskItemContent(node: { children?: readonly unknown[] }): {
  checkbox: { type: string; tagName?: string } | undefined;
  text: string;
} {
  let checkbox: { type: string; tagName?: string } | undefined;
  let text = '';

  const walk = (children: readonly unknown[]): void => {
    for (const child of children) {
      const item = child as {
        type: string;
        tagName?: string;
        value?: string;
        children?: unknown[];
        properties?: Record<string, unknown>;
      };
      if (item.type === 'text') {
        text += item.value ?? '';
        continue;
      }
      if (item.type !== 'element') continue;
      if (item.tagName === 'ul' || item.tagName === 'ol') continue;
      if (isRenderedSource(item)) continue;
      if (item.tagName === 'input') {
        checkbox ??= item;
        continue;
      }
      if (item.children !== undefined) walk(item.children);
    }
  };
  walk(node.children ?? []);

  return { checkbox, text };
}

function diagramFigure(
  source: string,
  diagrams: DiagramRequest[],
  format: Translation['diagramCaption'],
): HastNode {
  const caption = diagramCaption(source, format);
  const token = `${DIAGRAM_TOKEN_PREFIX}${diagrams.length}${DIAGRAM_TOKEN_SUFFIX}`;
  diagrams.push({ source, token });
  return {
    type: 'element',
    tagName: 'figure',
    properties: { className: ['diagram'], 'data-diagram': MERMAID_LANGUAGE },
    children: [
      {
        type: 'element',
        tagName: 'div',
        properties: { className: ['diagram-canvas'], tabindex: '0' },
        children: [{ type: 'text', value: token }],
      },
      { type: 'element', tagName: 'figcaption', properties: {}, children: [{ type: 'text', value: caption }] },
    ],
  };
}

/**
 * Stable anchor ids plus visible labelled heading links, reserving raw-HTML ids
 * encountered in document order so raw decoys cannot shadow generated anchors.
 */
export function headingPlugin(
  collected: CollectedNoteMetadata,
  pageTitle: string | undefined,
  label: Translation['headingAnchorLabel'],
): HastPluginDefinition {
  const slugger = new Slugger();
  let isFirstHeading = true;
  return {
    name: 'anc-headings',
    raw(node) {
      for (const id of extractRawHtmlIds(node.value)) {
        collected.rawIds.set(id, (collected.rawIds.get(id) ?? 0) + 1);
        slugger.slug(id);
      }
    },
    element: {
      filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
      visit(node, ctx) {
        if (typeof node.properties?.['id'] === 'string') return;
        const slugText = ctx.textContent(node);
        const text = textOutsideRenderedSources(node);
        const wasFirst = isFirstHeading;
        isFirstHeading = false;

        // Strip only a leading `<h1>` matching the page title (without math/diagram sources).
        if (
          pageTitle !== undefined &&
          wasFirst &&
          node.tagName === 'h1' &&
          !containsRenderedSource(node) &&
          text.trim() === pageTitle.trim()
        ) {
          ctx.removeNode(node);
          return;
        }

        const id = slugger.slug(slugText.trim()) || slugger.slug('section');
        const readable = text.trim() === '' ? id.replaceAll('-', ' ') : text;
        collected.headings.push({ depth: Number.parseInt(node.tagName[1] ?? '1', 10), id, text: readable });
        ctx.setProperty(node, 'id', id);
        ctx.appendChild(node, {
          type: 'element',
          tagName: 'a',
          properties: {
            className: ['heading-anchor'],
            href: `#${id}`,
            'aria-label': label(readable.trim()),
          },
          children: [{ type: 'text', value: '#' }],
        });
      },
    },
  };
}

/**
 * Obsidian callouts: labelled blockquotes, and native `<details>` when the
 * marker carries `-` (collapsed) or `+` (expanded).
 *
 * A collapsible callout needs no script: `<details>` and `<summary>` are the
 * browser's own disclosure widget, so a JavaScript-disabled reader can open and
 * close it. A marker with no title gets a title derived from its kind, because
 * an empty `<summary>` has no accessible name.
 */
export function calloutPlugin(calloutTitle: Translation['calloutTitle']): HastPluginDefinition {
  return {
    name: 'anc-callouts',
    element: {
      filter: ['blockquote'],
      visit(node) {
        const children = [...(node.children ?? [])];
        const index = children.findIndex((child) => child.type === 'element' && child.tagName === 'p');
        const paragraph = index === -1 ? undefined : children[index];
        if (!paragraph || paragraph.type !== 'element') return;

        const inline = [...(paragraph.children ?? [])];
        const lead = inline[0];
        if (!lead || lead.type !== 'text') return;
        const marker = /^\[!([A-Za-z][A-Za-z0-9-]{0,23})\]([+-]?)[ \t]*/.exec(lead.value);
        if (!marker) return;

        const kind = marker[1]!.toLowerCase();
        const collapsible = marker[2] !== '';
        const titleNodes: typeof inline = [];
        const bodyNodes: typeof inline = [];
        let inTitle = true;
        for (const child of [{ ...lead, value: lead.value.slice(marker[0].length) }, ...inline.slice(1)]) {
          if (!inTitle) {
            bodyNodes.push(child);
            continue;
          }
          if (child.type !== 'text') {
            titleNodes.push(child);
            continue;
          }
          const breakAt = child.value.indexOf('\n');
          if (breakAt === -1) {
            titleNodes.push(child);
            continue;
          }
          const head = child.value.slice(0, breakAt);
          if (head !== '') titleNodes.push({ ...child, value: head });
          const tail = child.value.slice(breakAt + 1);
          if (tail !== '') bodyNodes.push({ ...child, value: tail });
          inTitle = false;
        }
        const titleIsBlank = titleNodes.every(
          (child) => child.type === 'text' && child.value.trim() === '',
        );
        const calloutProperties = { className: ['callout', `callout-${kind}`], 'data-callout': kind };

        if (collapsible) {
          return {
            type: 'element',
            tagName: 'details',
            properties: {
              ...calloutProperties,
              ...(marker[2] === '+' ? { open: true } : {}),
            },
            children: [
              {
                type: 'element',
                tagName: 'summary',
                properties: { className: ['callout-title'] },
                children: titleIsBlank
                  ? [{ type: 'text', value: calloutTitle(kind) }]
                  : titleNodes,
              },
              ...(bodyNodes.length === 0
                ? []
                : [
                    {
                      type: 'element' as const,
                      tagName: 'p',
                      properties: {},
                      children: bodyNodes,
                    },
                  ]),
              ...children.slice(index + 1),
            ],
          };
        }

        children[index] = {
          type: 'element',
          tagName: 'p',
          properties: {},
          children: [
            ...(titleIsBlank
              ? []
              : [
                  {
                    type: 'element' as const,
                    tagName: 'strong',
                    properties: { className: ['callout-title'] },
                    children: titleNodes,
                  },
                  { type: 'text' as const, value: '\n' },
                ]),
            ...bodyNodes,
          ],
        };

        return {
          type: 'element',
          tagName: 'blockquote',
          properties: calloutProperties,
          children,
        };
      },
    },
  };
}

/** One rendered fence: `figure.code-block > pre > code`, with the highlighted HTML inside. */
function codeBlockFigure(language: string, highlighted: string): HastNode {
  return {
    type: 'element',
    tagName: 'figure',
    properties: { className: ['code-block'], 'data-code-language': language },
    children: [
      {
        type: 'element',
        tagName: 'pre',
        properties: {},
        children: [
          {
            type: 'element',
            tagName: 'code',
            properties: { className: [`language-${language}`] },
            children: [{ type: 'raw', value: highlighted }],
          },
        ],
      },
    ],
  };
}

/** Code fences become highlighted `figure > pre > code`; Mermaid fences emit diagram figures. */
export function codePlugin(
  collected: CollectedNoteMetadata,
  diagrams: DiagramRequest[],
  caption: Translation['diagramCaption'],
): HastPluginDefinition {
  return {
    name: 'anc-code',
    element: [
      {
        filter: ['pre'],
        async visit(node, ctx) {
          const code = node.children?.find((child) => child.type === 'element' && child.tagName === 'code');
          if (!code || code.type !== 'element') return;
          if (asClassList(code.properties?.['className']).includes(`language-${MATH_LANGUAGE}`)) return;
          const holder = ctx.parent(node);
          if (
            holder?.type === 'element' &&
            holder.tagName === 'figure' &&
            asClassList(holder.properties?.['className']).includes('code-block')
          ) {
            // `mathPlugin` renders an empty formula fence with this same figure;
            // re-wrapping its `pre` would nest a second block inside it.
            return;
          }

          const language = fenceLanguage(code.data) ?? 'plaintext';
          const source = ctx.textContent(code).replace(/\n$/, '');

          if (language === MERMAID_LANGUAGE) {
            collected.hasMermaid = true;
            return diagramFigure(source, diagrams, caption);
          }
          if (language === CSV_LANGUAGE || language === TSV_LANGUAGE) {
            const table = parseDelimitedTable(source, language === CSV_LANGUAGE ? ',' : '\t');
            if (table !== undefined) return delimitedTableNode(table);
          }
          if (language === TIMELINE_LANGUAGE) {
            const entries = parseTimeline(source);
            if (entries !== undefined) {
              collected.hasTimeline = true;
              return timelineNode(entries);
            }
          }
          collected.hasCode = true;

          return codeBlockFigure(language, await highlight(source, language));
        },
      },
    ],
  };
}

/**
 * Replace math code nodes with placeholder-carrying spans resolved
 * post-sanitization.
 *
 * A fenced `math` or `chem` block becomes a formula card: a semantic figure
 * whose header carries an optional title and label, and whose body is the
 * build-time MathML. `$$…$$` keeps the display span it has always had, and
 * inline math stays inline. `chem` wraps raw chemistry in `\ce{…}` unless the
 * author already wrote `\ce` or `\pu`. A fence with no expression left after
 * its leading directives stays a literal code block, so an author's comment
 * line is shown rather than replaced by an empty card.
 */
export function mathPlugin(collected: CollectedNoteMetadata, maths: MathRequest[]): HastPluginDefinition {
  return {
    name: 'anc-math',
    element: {
      filter: ['code'],
      async visit(node, ctx) {
        const classes = asClassList(node.properties?.['className']);
        const language = fenceLanguage(node.data);
        const fencedLanguage =
          language === CHEM_LANGUAGE ? CHEM_LANGUAGE : language === MATH_LANGUAGE ? MATH_LANGUAGE : undefined;
        if (fencedLanguage === undefined && !classes.includes(`language-${MATH_LANGUAGE}`)) return;

        if (fencedLanguage !== undefined) {
          const source = ctx.textContent(node).replace(/\n$/, '');
          const parsed = formulaSource(source);
          const parent = ctx.parent(node);
          const target = parent?.type === 'element' && parent.tagName === 'pre' ? parent : node;
          if (parsed.body === '') {
            // No expression left after the leading directives: an empty card
            // would render `<math></math>` and hide the author's comment line.
            collected.hasCode = true;
            ctx.replaceNode(target, codeBlockFigure(fencedLanguage, await highlight(source, fencedLanguage)));
            return;
          }
          collected.hasMath = true;
          const attributes = fenceAttributes(fenceMeta(node.data));
          const kind = fencedLanguage === CHEM_LANGUAGE ? 'chem' : 'math';
          const tex =
            kind === 'chem' && !MHCHEM_COMMAND.test(parsed.body)
              ? `\\ce{${parsed.body.replace(/\s*\n\s*/g, ' ')}}`
              : parsed.body;
          collected.hasFormulaCard = true;
          ctx.replaceNode(
            target,
            formulaCard(kind, tex, attributes.title ?? parsed.title, attributes.label ?? parsed.label, maths),
          );
          return;
        }

        collected.hasMath = true;
        const isDisplay = classes.includes('math-display');
        const parent = ctx.parent(node);
        const target = parent?.type === 'element' && parent.tagName === 'pre' ? parent : node;

        const token = `${MATH_TOKEN_PREFIX}${maths.length}${MATH_TOKEN_SUFFIX}`;
        maths.push({ tex: ctx.textContent(node), isDisplay, token });

        ctx.replaceNode(target, {
          type: 'element',
          tagName: 'span',
          properties: {
            className: [isDisplay ? 'math-display' : 'math-inline'],
            ...(isDisplay ? { tabindex: '0' } : {}),
          },
          children: [{ type: 'text', value: token }],
        });
      },
    },
  };
}

/** Label each GFM task-list checkbox from its own item prose (excluding nested lists). */
export function taskListPlugin(): HastPluginDefinition {
  return {
    name: 'anc-task-lists',
    element: {
      filter: ['li'],
      visit(node, ctx) {
        if (!asClassList(node.properties?.['className']).includes('task-list-item')) return;
        const { checkbox, text } = taskItemContent(node);
        if (checkbox === undefined) return;
        const label = boundLabel(text);
        if (label === '') return;
        ctx.setProperty(checkbox as Parameters<typeof ctx.setProperty>[0], 'aria-label', label);
      },
    },
  };
}

/**
 * Wrap every table in a keyboard-focusable scroll region and convert align
 * styles to `data-align`.
 *
 * The region's accessible name is generated from its position, because a
 * `role="region"` without a name is not exposed as a landmark at all. GFM
 * tables and `csv`/`tsv` tables share this one wrapper and set `hasTable`.
 */
export function tablePlugin(
  collected: CollectedNoteMetadata,
  regionLabel: Translation['tableRegionLabel'],
): HastPluginDefinition {
  const wrapped = new WeakSet<object>();
  let index = 0;
  return {
    name: 'anc-tables',
    element: {
      filter: ['table', 'th', 'td'],
      visit(node, ctx) {
        if (node.tagName === 'table') {
          if (wrapped.has(node)) return;
          // An inline graph or map's equivalent table already has its own
          // scroll region: wrapping it again would claim the prose-table
          // capability and hand its live rows to `table-enhance.ts`.
          const parent = ctx.parent(node);
          if (parent?.type === 'element') {
            const parentClass = asClassList(parent.properties?.['className']);
            if (parentClass.includes('graph-table-scroll') || parentClass.includes('map-table-scroll')) {
              return;
            }
          }
          wrapped.add(node);
          collected.hasTable = true;
          index += 1;
          ctx.replaceNode(node, {
            type: 'element',
            tagName: 'div',
            properties: {
              className: ['table-scroll'],
              tabindex: '0',
              role: 'region',
              'aria-label': regionLabel(index),
            },
            children: [node],
          });
          return;
        }
        const style = node.properties?.['style'];
        if (typeof style !== 'string') return;
        const align = /text-align:\s*(left|center|right)/i.exec(style);
        ctx.setProperty(node, 'style', null);
        if (align) ctx.setProperty(node, 'data-align', align[1]!.toLowerCase());
      },
    },
  };
}

/**
 * Record whether the finished article contains an image a reader can ask to
 * see full size: standalone, not inside a link, and carrying alternative text.
 *
 * The build only needs the boolean; `image-zoom.ts` applies the same rule to
 * the real DOM and marks the images it finds. Keeping the marker at runtime
 * leaves the article markup unchanged for every page that does not opt in.
 */
export function imageZoomPlugin(collected: CollectedNoteMetadata): HastPluginDefinition {
  return {
    name: 'anc-image-zoom',
    before(root) {
      collected.hasZoomableImage = containsZoomableImage(root);
    },
  };
}

/** Promote a standalone titled image inside `<p>` or `<li>` to `figure > img + figcaption`. */
export function imageFigurePlugin(): HastPluginDefinition {
  type ElementNode = Extract<HastNode, { type: 'element' }>;

  const titledOnlyImage = (node: ElementNode): { image: ElementNode; title: string } | undefined => {
    const meaningful = (node.children ?? []).filter(
      (child) => !(child.type === 'text' && /^\s*$/.test(child.value)),
    );
    if (meaningful.length !== 1) return undefined;
    const image = meaningful[0]!;
    if (image.type !== 'element' || image.tagName !== 'img') return undefined;
    const title = image.properties?.['title'];
    if (typeof title !== 'string' || title.trim() === '') return undefined;
    return { image, title };
  };

  const figureFor = (image: ElementNode, title: string): ElementNode => {
    const { title: _caption, ...properties } = image.properties ?? {};
    return {
      type: 'element',
      tagName: 'figure',
      properties: { className: ['image-figure'] },
      children: [
        { ...image, properties },
        {
          type: 'element',
          tagName: 'figcaption',
          properties: {},
          children: [{ type: 'text', value: title }],
        },
      ],
    };
  };

  return {
    name: 'anc-image-figures',
    element: [
      {
        filter: ['p'],
        visit(node, ctx) {
          const found = titledOnlyImage(node);
          if (found === undefined) return;
          ctx.replaceNode(node, figureFor(found.image, found.title));
        },
      },
      {
        filter: ['li'],
        visit(node) {
          const found = titledOnlyImage(node);
          if (found === undefined) return;
          const figure = figureFor(found.image, found.title);
          return {
            ...node,
            children: (node.children ?? []).map((child) => (child === found.image ? figure : child)),
          };
        },
      },
    ],
  };
}
