/**
 * Build-time Markdown rendering for the public content artifact.
 *
 * Orchestrates satteri HAST transforms (`markdown-plugins.ts`), terminal HTML
 * sanitization (`markdown-sanitize.ts`), and post-sanitization positional
 * splicing for trusted MathML (`math.ts`) and build-time diagrams (`pele-render.ts`).
 */

import { markdownToHtml, type Features } from 'satteri';
import { renderMath } from './math.ts';
import { NAV_LANGUAGE, translate, type Translation } from './translations.ts';
import type { ImageDimensions } from './media.ts';
import {
  DIAGRAM_TOKEN_PREFIX,
  MATH_TOKEN_PREFIX,
  calloutPlugin,
  codePlugin,
  diagramCaption,
  headingPlugin,
  imageFigurePlugin,
  imageZoomPlugin,
  mathPlugin,
  tablePlugin,
  taskListPlugin,
  type CollectedNoteMetadata,
  type DiagramRequest,
  type Heading,
  type MathRequest,
} from './markdown-plugins.ts';
import { cardsPlugin } from './note-cards.ts';
import { INLINE_GRAPH_TOKEN_PREFIX, inlineGraphPlugin } from './inline-graph.ts';
import { GEO_MAP_TOKEN_PREFIX, geoMapPlugin } from './geo-map.ts';
import type { EmbedContext } from './embed-targets.ts';
import {
  sanitizeRenderedHtml,
} from './markdown-sanitize.ts';

export type { Heading };

/** A heading plus the headings nested beneath it. */
export interface TocEntry extends Heading {
  children: TocEntry[];
}

export interface RenderedNote {
  /** Sanitized HTML, safe to inject with `set:html`. */
  html: string;
  /** Every authored heading, flat and in document order. */
  headings: Heading[];
  /** Nested heading tree when `headings.length >= TOC_MIN_HEADINGS`, else empty. */
  toc: TocEntry[];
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

/** The localized chrome strings this renderer emits inside article HTML. */
export type ArticleChrome = Pick<
  Translation,
  | 'headingAnchorLabel'
  | 'diagramCaption'
  | 'footnotesHeading'
  | 'footnoteBackLabel'
  | 'calloutTitle'
  | 'tableRegionLabel'
>;

export interface RenderOptions {
  /** Leading `# Title` to strip when it duplicates the page's outer `<h1>`. */
  pageTitle?: string;
  /** Maps a published slug to its canonical public route for `/<slug>/` hrefs. */
  routeForSlug?: (slug: string) => string | undefined;
  /** Localized article chrome; defaults to `NAV_LANGUAGE`. */
  chrome?: ArticleChrome;
  /** Published `/_assets/<digest>-<name>` URLs permitted for local `<img src>`. */
  publishedAssets?: ReadonlySet<string>;
  /** Intrinsic pixel dimensions keyed by published asset URL. */
  assetDimensions?: ReadonlyMap<string, ImageDimensions>;
  /** Published corpus and chrome for `cards`, `graph`, `geojson`, and `map` fences. */
  embeds?: EmbedContext;
}

/** Default route shape when callers do not inject a custom slug mapper. */
export const defaultRouteForSlug = (slug: string): string => `/${slug}/`;

/** Minimum headings required before emitting a table of contents. */
export const TOC_MIN_HEADINGS = 3;

function featuresFor(chrome: ArticleChrome): Features {
  return {
    gfm: {
      footnotes: {
        label: chrome.footnotesHeading,
        backLabel: chrome.footnoteBackLabel('{reference}'),
      },
    },
    // Producer strips frontmatter; single-dollar prose is currency; wikilinks are
    // pre-resolved by the producer; headingAttributes would bypass id/class allowlists.
    frontmatter: false,
    math: { singleDollarTextMath: false },
    smartPunctuation: false,
    wikilinks: false,
    headingAttributes: false,
  };
}

/** Mark rendered MathML root with `data-pagefind-ignore` after sanitization. */
function pagefindIgnored(markup: string): string {
  const opening = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(markup);
  if (opening === null) throw new Error('rendered math did not begin with an element');
  return `${markup.slice(0, opening[0].length)} data-pagefind-ignore${markup.slice(opening[0].length)}`;
}

/**
 * Positionally and exhaustively splice trusted post-sanitization markup at
 * exact placeholder tokens (`split`/`join` avoids `$` replacement hazards).
 */
function substituteRendered(
  html: string,
  replacements: readonly { token: string; markup: string }[],
): string {
  let result = html;
  for (const { token, markup } of replacements) {
    const parts = result.split(token);
    if (parts.length !== 2) {
      throw new Error(
        `rendering placeholder appeared ${parts.length - 1} times, expected exactly once. ` +
          'A note body that writes the placeholder text itself causes this; the text is ' +
          `"${token}".`,
      );
    }
    result = parts.join(markup);
  }

  const residue = new RegExp(
    `${DIAGRAM_TOKEN_PREFIX}|${MATH_TOKEN_PREFIX}|${INLINE_GRAPH_TOKEN_PREFIX}|${GEO_MAP_TOKEN_PREFIX}`,
  ).exec(result);
  if (residue !== null) {
    throw new Error(
      `a rendering placeholder survived substitution: "${residue[0]}". A note body that ` +
        'writes the placeholder text itself causes this.',
    );
  }

  return result;
}

/** Nest a flat, document-order heading list by depth. */
function buildToc(headings: readonly Heading[]): TocEntry[] {
  const roots: TocEntry[] = [];
  const open: TocEntry[] = [];
  for (const heading of headings) {
    const entry: TocEntry = { ...heading, children: [] };
    while (open.length > 0 && open[open.length - 1]!.depth >= entry.depth) open.pop();
    (open[open.length - 1]?.children ?? roots).push(entry);
    open.push(entry);
  }
  return roots;
}

/** Render one artifact entry's Markdown to sanitized HTML and page metadata. */
export async function renderMarkdown(markdown: string, options: RenderOptions = {}): Promise<RenderedNote> {
  const routeForSlug = options.routeForSlug ?? defaultRouteForSlug;
  const chrome = options.chrome ?? translate(NAV_LANGUAGE);
  const collected: CollectedNoteMetadata = {
    headings: [],
    rawIds: new Map(),
    hasCode: false,
    hasMath: false,
    hasMermaid: false,
    hasTable: false,
    hasTimeline: false,
    hasZoomableImage: false,
    hasFormulaCard: false,
    hasCards: false,
    hasInlineGraph: false,
    hasMap: false,
  };
  const diagrams: DiagramRequest[] = [];
  const maths: MathRequest[] = [];
  const embeds: { token: string; markup: string }[] = [];
  const embedPlugins =
    options.embeds === undefined
      ? []
      : [
          cardsPlugin(options.embeds, collected),
          inlineGraphPlugin(options.embeds, collected, embeds),
          geoMapPlugin(options.embeds, collected, embeds),
        ];

  const { html } = await markdownToHtml(markdown, {
    features: featuresFor(chrome),
    hastPlugins: [
      headingPlugin(collected, options.pageTitle, chrome.headingAnchorLabel),
      calloutPlugin(chrome.calloutTitle),
      mathPlugin(collected, maths),
      ...embedPlugins,
      codePlugin(collected, diagrams, chrome.diagramCaption),
      imageFigurePlugin(),
      taskListPlugin(),
      tablePlugin(collected, chrome.tableRegionLabel),
      imageZoomPlugin(collected),
    ],
  });

  const sanitized = sanitizeRenderedHtml(
    html,
    routeForSlug,
    new Set(collected.headings.map((heading) => heading.id)),
    collected.rawIds,
    options.publishedAssets ?? new Set<string>(),
    options.assetDimensions ?? new Map<string, ImageDimensions>(),
  );

  const replacements = [
    ...maths.map((request) => ({
      token: request.token,
      markup: pagefindIgnored(renderMath(request.tex, request.isDisplay)),
    })),
    ...(await Promise.all(
      diagrams.map(async (request, index) => ({
        token: request.token,
        // Dynamic import keeps `pele-render` unloaded for notes without Mermaid fences.
        markup: await (await import('./pele-render.ts')).renderDiagram(
          request.source,
          `diagram-${index}`,
          diagramCaption(request.source, chrome.diagramCaption),
        ),
      })),
    )),
    ...embeds,
  ];

  return {
    html: substituteRendered(sanitized, replacements),
    headings: collected.headings,
    toc: collected.headings.length >= TOC_MIN_HEADINGS ? buildToc(collected.headings) : [],
    hasCode: collected.hasCode,
    hasMath: collected.hasMath,
    hasMermaid: collected.hasMermaid,
    hasTable: collected.hasTable,
    hasTimeline: collected.hasTimeline,
    hasZoomableImage: collected.hasZoomableImage,
    hasFormulaCard: collected.hasFormulaCard,
    hasCards: collected.hasCards,
    hasInlineGraph: collected.hasInlineGraph,
    hasMap: collected.hasMap,
  };
}
