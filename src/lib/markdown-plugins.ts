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
import { boundLabel, extractRawHtmlIds } from './markdown-sanitize.ts';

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
const MERMAID_LANGUAGE = 'mermaid';
const UNHIGHLIGHTED_LANGUAGES: ReadonlySet<string> = new Set([MATH_LANGUAGE, MERMAID_LANGUAGE]);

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

function asClassList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return typeof value === 'string' ? value.split(/\s+/) : [];
}

function fenceLanguage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const lang = (data as Record<string, unknown>)['lang'];
  return typeof lang === 'string' ? lang : undefined;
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

/** Obsidian callouts (`> [!note] Title`) become labelled blockquotes with `data-callout`. */
export function calloutPlugin(): HastPluginDefinition {
  return {
    name: 'anc-callouts',
    element: {
      filter: ['blockquote'],
      visit(node) {
        const children = [...(node.children ?? [])];
        const index = children.findIndex((child) => child.type === 'element' && child.tagName === 'p');
        const paragraph = index === -1 ? undefined : children[index];
        if (!paragraph || paragraph.type !== 'element') return;

        const [lead, ...rest] = paragraph.children ?? [];
        if (!lead || lead.type !== 'text') return;
        const marker = /^\[!([A-Za-z][A-Za-z0-9-]{0,23})\][+-]?[ \t]*/.exec(lead.value);
        if (!marker) return;

        const kind = marker[1]!.toLowerCase();
        const remainder = lead.value.slice(marker[0].length);
        const breakAt = remainder.indexOf('\n');
        const title = breakAt === -1 ? remainder : remainder.slice(0, breakAt);
        const body = breakAt === -1 ? '' : remainder.slice(breakAt + 1);

        children[index] = {
          type: 'element',
          tagName: 'p',
          properties: {},
          children: [
            ...(title
              ? [
                  {
                    type: 'element' as const,
                    tagName: 'strong',
                    properties: { className: ['callout-title'] },
                    children: [{ type: 'text' as const, value: title }],
                  },
                  { type: 'text' as const, value: '\n' },
                ]
              : []),
            ...(body ? [{ type: 'text' as const, value: body }] : []),
            ...rest,
          ],
        };

        return {
          type: 'element',
          tagName: 'blockquote',
          properties: { className: ['callout', `callout-${kind}`], 'data-callout': kind },
          children,
        };
      },
    },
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

          const language = fenceLanguage(code.data) ?? 'plaintext';
          const source = ctx.textContent(code).replace(/\n$/, '');

          if (language === MERMAID_LANGUAGE) {
            collected.hasMermaid = true;
            return diagramFigure(source, diagrams, caption);
          }
          collected.hasCode = true;

          return {
            type: 'element',
            tagName: 'figure',
            properties: {
              className: ['code-block'],
              'data-code-language': language,
            },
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
                    children: [{ type: 'raw', value: await highlight(source, language) }],
                  },
                ],
              },
            ],
          };
        },
      },
    ],
  };
}

/** Replace math code nodes with placeholder-carrying spans resolved post-sanitization. */
export function mathPlugin(collected: CollectedNoteMetadata, maths: MathRequest[]): HastPluginDefinition {
  return {
    name: 'anc-math',
    element: {
      filter: ['code'],
      visit(node, ctx) {
        const classes = asClassList(node.properties?.['className']);
        if (!classes.includes(`language-${MATH_LANGUAGE}`)) return;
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

/** Wrap tables in a keyboard-focusable scroll container and convert align styles to `data-align`. */
export function tablePlugin(): HastPluginDefinition {
  const wrapped = new WeakSet<object>();
  return {
    name: 'anc-tables',
    element: {
      filter: ['table', 'th', 'td'],
      visit(node, ctx) {
        if (node.tagName === 'table') {
          if (wrapped.has(node)) return;
          wrapped.add(node);
          ctx.replaceNode(node, {
            type: 'element',
            tagName: 'div',
            properties: { className: ['table-scroll'], tabindex: '0' },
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

  const figureFor = (image: ElementNode, title: string): HastNode => {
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
