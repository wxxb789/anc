/**
 * Terminal HTML sanitization policy for rendered Markdown notes.
 *
 * Enforces the explicit tag/attribute/class/scheme allowlist, rewrites internal
 * `/<slug>/` hrefs, validates published image sources and delivery origins,
 * attaches intrinsic dimensions and eager/lazy loading, denies raw-HTML id
 * decoys, neutralizes orphan `figcaption` and `summary` elements, pins the
 * table region's role and label, validates callout and formula-card
 * attributes, and pins keyboard-focusable `tabindex="0"` on scrollable
 * containers.
 */

import sanitizeHtml from 'sanitize-html';
import { slugFromSegment } from './route-path.ts';
import { classifyImageSource, type ImageDimensions } from './media.ts';
import { deliveredMediaUrl, mediaDeliveryOrigin } from './media-delivery.ts';
import { isLanguageTag } from './schema.ts';

const TASK_LABEL_LIMIT = 120;

/** Collapse whitespace and bound by Unicode code points (never splitting surrogate pairs). */
export function boundLabel(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const characters = [...collapsed];
  return characters.length > TASK_LABEL_LIMIT
    ? `${characters.slice(0, TASK_LABEL_LIMIT).join('')}…`
    : collapsed;
}

/** Single-segment root-relative href (`/<segment>/` with optional fragment). */
const INTERNAL_HREF = /^\/([^/?#\s]+)\/(#[^\s]*)?$/;

/** Structural GFM footnote ids emitted by satteri. */
const FOOTNOTE_ID = /^(?:user-content-fn(?:ref)?-[^\s"]+|footnote-label)$/;

/**
 * Base64 raster `data:` URI allowlist, matching `DISALLOWED_DATA_URI` in
 * `schema.ts`. `image/svg+xml` and non-image payloads are excluded.
 */
const SAFE_IMAGE_DATA_URI = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=]*$/i;

const POLICY: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'u', 'del', 's', 'ins', 'mark', 'sup', 'sub',
    'abbr', 'small', 'span', 'q', 'cite', 'kbd', 'samp', 'var', 'time',
    'bdi', 'bdo', 'wbr', 'ruby', 'rt', 'rp', 'dfn',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'blockquote', 'pre', 'code', 'figure', 'figcaption', 'section', 'div', 'article',
    'details', 'summary',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'a', 'img', 'input',
  ],
  allowedAttributes: {
    a: [
      'href', 'title', 'class', 'rel', 'lang', 'aria-label', 'aria-describedby',
      'data-footnote-ref', 'data-footnote-backref', 'id',
    ],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading', 'decoding'],
    h1: ['id'],
    h2: ['id', 'class'],
    h3: ['id'],
    h4: ['id'],
    h5: ['id'],
    h6: ['id'],
    code: ['class'],
    pre: ['tabindex', 'class'],
    span: ['class', 'tabindex'],
    li: ['id', 'class'],
    ul: ['class'],
    ol: ['class', 'start'],
    section: ['class', 'data-footnotes'],
    article: ['class', 'lang'],
    p: ['class', 'lang'],
    blockquote: ['class', 'cite', 'data-callout'],
    figure: ['class', 'data-code-language', 'data-diagram', 'data-formula-kind', 'data-formula-tex'],
    figcaption: ['class'],
    div: ['class', 'tabindex', 'role', 'aria-label'],
    caption: ['class'],
    details: ['class', 'open', 'data-callout'],
    summary: ['class'],
    input: ['type', 'checked', 'disabled', 'aria-label'],
    th: ['colspan', 'rowspan', 'scope', 'data-align'],
    td: ['colspan', 'rowspan', 'data-align'],
    col: ['span'],
    colgroup: ['span'],
    time: ['datetime'],
    abbr: ['title'],
    dfn: ['title'],
    bdo: ['dir'],
    q: ['cite'],
  },
  allowedClasses: {
    a: ['heading-anchor', 'data-footnote-backref', 'note-card-link'],
    code: ['language-*'],
    h2: ['sr-only'],
    ul: ['contains-task-list', 'note-cards', 'note-card-tags', 'graph-joined'],
    section: ['footnotes', 'note-cards-grid'],
    blockquote: ['callout', 'callout-*'],
    details: ['callout', 'callout-*', 'graph-table', 'map-features'],
    summary: ['callout-title'],
    figure: ['code-block', 'diagram', 'image-figure', 'formula-card', 'inline-graph', 'geo-map'],
    figcaption: ['formula-card-header'],
    div: [
      'diagram-canvas', 'table-scroll', 'formula-card-body', 'graph-canvas', 'map-canvas',
      'graph-table-scroll', 'map-table-scroll',
    ],
    caption: ['sr-only'],
    pre: [],
    strong: ['callout-title', 'vertical-timeline-title'],
    ol: ['vertical-timeline'],
    li: ['task-list-item', 'vertical-timeline-item'],
    time: ['vertical-timeline-date'],
    span: [
      'token', 'token-*', 'math-inline', 'math-display', 'vertical-timeline-tag', 'formula-card-label',
      'note-card-badge', 'graph-none',
    ],
    article: ['note-card', 'note-card-private', 'note-card-external'],
    p: [
      'vertical-timeline-body',
      'note-card-title',
      'note-card-excerpt',
      'note-card-backlinks',
      'note-card-badges',
      'empty-state',
    ],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https', 'data'] },
  allowProtocolRelative: false,
  nonTextTags: [
    'script', 'style', 'textarea', 'option', 'noscript', 'template',
    'iframe', 'object', 'embed', 'form', 'svg', 'math', 'title',
  ],
};

const ID_BEARING_TAGS: ReadonlySet<string> = new Set(
  Object.entries(POLICY.allowedAttributes ?? {})
    .filter(([, allowed]) => (allowed as readonly unknown[]).includes('id'))
    .map(([tag]) => tag),
);

/**
 * Extract every `id` from a raw-HTML fragment that could survive `sanitizeHtml`
 * on an id-bearing tag, using the same parser and `nonTextTags` list.
 */
export function extractRawHtmlIds(html: string): string[] {
  const ids: string[] = [];
  sanitizeHtml(html, {
    allowedTags: [],
    allowedAttributes: {},
    nonTextTags: POLICY.nonTextTags,
    transformTags: {
      '*': (tagName, attribs) => {
        const id = attribs['id'];
        if (typeof id === 'string' && id !== '' && ID_BEARING_TAGS.has(tagName)) ids.push(id);
        return { tagName, attribs };
      },
    },
  });
  return ids;
}

/**
 * Predict whether `sanitize-html`'s post-transform scheme check will retain
 * `source`, so eager-lead image assignment is never spent on a stripped `src`.
 */
export function imageSourceSurvivesPolicy(source: string | undefined): source is string {
  if (source === undefined) return false;
  if (/^data:/i.test(source) && !SAFE_IMAGE_DATA_URI.test(source)) return false;

  let href = Array.from(source, (character) => (character <= ' ' ? '' : character)).join('');
  for (;;) {
    const first = href.indexOf('<!--');
    if (first === -1) break;
    const last = href.indexOf('-->', first + 4);
    if (last === -1) break;
    href = href.slice(0, first) + href.slice(last + 3);
  }
  if (href === '') return false;
  const allowProtocolRelative = POLICY.allowProtocolRelative !== false;
  if (!allowProtocolRelative && /^[/\\]{2}/.test(href)) return false;
  const scheme = /^([a-zA-Z][a-zA-Z0-9.\-+]*):/.exec(href)?.[1]?.toLowerCase();
  if (scheme === undefined) return true;
  const byTag = typeof POLICY.allowedSchemesByTag === 'object' ? POLICY.allowedSchemesByTag : undefined;
  const allowed = byTag?.['img'] ?? (Array.isArray(POLICY.allowedSchemes) ? POLICY.allowedSchemes : []);
  return allowed.includes(scheme);
}

/** Sanitize rendered article HTML as the single security exit of `renderMarkdown`. */
export function sanitizeRenderedHtml(
  html: string,
  routeForSlug: (slug: string) => string | undefined,
  generatedIds: ReadonlySet<string>,
  rawIds: ReadonlyMap<string, number>,
  publishedAssets: ReadonlySet<string>,
  assetDimensions: ReadonlyMap<string, ImageDimensions>,
): string {
  const unusedIds = new Set(generatedIds);
  const usedFootnoteIds = new Set<string>();
  const denials = new Map(rawIds);
  let leadImagePending = true;
  const openTags: string[] = [];
  const deliveryOrigin = mediaDeliveryOrigin();

  return sanitizeHtml(html, {
    ...POLICY,
    onOpenTag: (name) => openTags.push(name),
    onCloseTag: (name) => {
      const index = openTags.lastIndexOf(name);
      if (index !== -1) openTags.length = index;
    },
    transformTags: {
      '*': (tagName, attribs) => {
        const { lang, ...rest } = attribs;
        const language: sanitizeHtml.Attributes =
          lang !== undefined && isLanguageTag(lang) ? { lang } : {};
        const id = rest['id'];
        if (id !== undefined && ID_BEARING_TAGS.has(tagName)) {
          const owed = denials.get(id) ?? 0;
          if (owed > 0) denials.set(id, owed - 1);
          else {
            if (unusedIds.delete(id)) return { tagName, attribs: { ...rest, ...language } };
            if (FOOTNOTE_ID.test(id) && !usedFootnoteIds.has(id)) {
              usedFootnoteIds.add(id);
              return { tagName, attribs: { ...rest, ...language } };
            }
          }
          const { id: _dropped, ...withoutId } = rest;
          return { tagName, attribs: { ...withoutId, ...language } };
        }
        return { tagName, attribs: { ...rest, ...language } };
      },
      a: (tagName, attribs) => {
        const match = INTERNAL_HREF.exec(attribs['href'] ?? '');
        if (!match) return { tagName, attribs };
        const slug = slugFromSegment(match[1]!);
        if (slug === undefined) return { tagName, attribs };
        const route = routeForSlug(slug);
        if (!route) return { tagName, attribs };
        return { tagName, attribs: { ...attribs, href: `${route}${match[2] ?? ''}` } };
      },
      img: (tagName, attribs) => {
        const source = attribs['src'];
        const external = source !== undefined && classifyImageSource(source) !== 'local';
        if (source !== undefined && !external && !publishedAssets.has(source)) {
          throw new Error(
            'a local image reference reached the renderer without being published: ' +
              JSON.stringify(source) +
              '. The producer publishes an image by rewriting it to its /_assets/<digest>-<name> URL; ' +
              'a local src anywhere else names no file this build emits.',
          );
        }
        const src =
          source !== undefined && /^data:/i.test(source) && !SAFE_IMAGE_DATA_URI.test(source)
            ? undefined
            : source;
        const delivered =
          src !== undefined && publishedAssets.has(src) && deliveryOrigin !== undefined
            ? deliveredMediaUrl(src, deliveryOrigin)
            : src;
        const survives = imageSourceSurvivesPolicy(delivered);
        let dimensions: ImageDimensions | undefined;
        let loading: 'eager' | 'lazy' | undefined;
        if (survives && src !== undefined) {
          dimensions = assetDimensions.get(src);
          loading = leadImagePending ? 'eager' : 'lazy';
          leadImagePending = false;
        }
        const {
          loading: _loading,
          decoding: _decoding,
          width: _width,
          height: _height,
          ...withoutImageClaims
        } = attribs;
        return {
          tagName,
          attribs: {
            ...(survives ? attribs : withoutImageClaims),
            ...(delivered === undefined ? { src: '' } : { src: delivered }),
            alt: typeof attribs['alt'] === 'string' ? attribs['alt'] : '',
            ...(dimensions === undefined
              ? {}
              : { width: String(dimensions.width), height: String(dimensions.height) }),
            ...(loading === undefined ? {} : { loading, decoding: 'async' }),
          },
        };
      },
      figcaption: (tagName, attribs) => {
        // `onOpenTag` already pushed `'figcaption'` at `length - 1`, so `length - 2` is its parent.
        const parent = openTags[openTags.length - 2];
        return parent === 'figure'
          ? { tagName, attribs }
          : { tagName: 'span', attribs: {} };
      },
      summary: (tagName, attribs) => {
        // `onOpenTag` already pushed `'summary'` at `length - 1`, so `length - 2` is its parent.
        const parent = openTags[openTags.length - 2];
        return parent === 'details'
          ? { tagName, attribs }
          : { tagName: 'span', attribs: {} };
      },
      details: (tagName, attribs) => {
        const { open, 'data-callout': callout, ...rest } = attribs;
        return {
          tagName,
          attribs: {
            ...rest,
            ...(typeof callout === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(callout)
              ? { 'data-callout': callout }
              : {}),
            ...(open === undefined ? {} : { open: '' }),
          },
        };
      },
      figure: (tagName, attribs) => {
        const isFormula = (attribs['class'] ?? '').split(/\s+/).includes('formula-card');
        const { 'data-formula-kind': kind, 'data-formula-tex': tex, ...rest } = attribs;
        return {
          tagName,
          attribs: {
            ...rest,
            ...(isFormula && (kind === 'math' || kind === 'chem')
              ? { 'data-formula-kind': kind }
              : {}),
            ...(isFormula && typeof tex === 'string' ? { 'data-formula-tex': tex } : {}),
          },
        };
      },
      input: (tagName, attribs) => {
        const label = attribs['aria-label'];
        return {
          tagName,
          attribs: {
            type: 'checkbox',
            disabled: '',
            ...(typeof label === 'string' && label !== ''
              ? { 'aria-label': boundLabel(label) }
              : {}),
            ...('checked' in attribs ? { checked: '' } : {}),
          },
        };
      },
      pre: (tagName, attribs) => ({ tagName, attribs: { ...attribs, tabindex: '0' } }),
      span: (tagName, attribs) => {
        const { tabindex: _dropped, ...rest } = attribs;
        const isScrollable = (attribs['class'] ?? '').split(/\s+/).includes('math-display');
        return { tagName, attribs: isScrollable ? { ...rest, tabindex: '0' } : rest };
      },
      div: (tagName, attribs) => {
        const { tabindex: _tabindex, role, 'aria-label': label, ...rest } = attribs;
        const classes = (attribs['class'] ?? '').split(/\s+/);
        const isTableRegion = classes.includes('table-scroll');
        const isScrollable =
          isTableRegion ||
          classes.includes('diagram-canvas') ||
          classes.includes('formula-card-body') ||
          classes.includes('graph-canvas') ||
          classes.includes('map-canvas') ||
          classes.includes('graph-table-scroll') ||
          classes.includes('map-table-scroll');
        const name = typeof label === 'string' ? boundLabel(label) : '';
        return {
          tagName,
          attribs: {
            ...rest,
            ...(isTableRegion && role === 'region' ? { role: 'region' } : {}),
            ...(name === '' ? {} : { 'aria-label': name }),
            ...(isScrollable ? { tabindex: '0' } : {}),
          },
        };
      },
    },
  });
}
