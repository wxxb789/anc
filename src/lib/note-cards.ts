/**
 * Built-in note and link cards from a fenced `cards` block.
 *
 * The block body is a YAML sequence, readable as plain text, on GitHub, and in
 * Obsidian. Each item is a note reference (`slug`, `[[Note]]`, `[[Note|Label]]`,
 * or an object with `note:`/`slug:`) or an external HTTP(S) link. Cards are
 * projected at build time from the published artifact and the snapshot-hydrated
 * entry: title (an explicit `label:`/`title:`, else the wikilink's written
 * label, else the target's title), excerpt, tags, and the published backlink
 * count. No client code is involved.
 *
 * Fail-closed: a reference that does not resolve to a published note renders a
 * `/private/` card carrying only the author's written label and a generic
 * notice. No title, excerpt, tag, or backlink count of the unresolved target can
 * enter the markup, because there is no target object to read.
 */

import type { HastNode, HastPluginDefinition } from 'satteri';
import { parse as parseYaml } from 'yaml';
import { boundLabel } from './markdown-sanitize.ts';
import { WITHHELD_ROUTE, noteRoute } from './route-path.ts';
import {
  backlinkCount,
  boundText,
  element,
  noteLanguage,
  noteReference,
  referenceProblem,
  resolveNote,
  tagRouteForLabel,
  text,
  wikilinkScalar,
  type EmbedContext,
  type ElementNode,
} from './embed-targets.ts';
import { asClassList, fenceLanguage, type CollectedNoteMetadata } from './markdown-plugins.ts';
import type { ContentEntry } from './schema.ts';

const MAX_ITEMS = 50;
const MAX_FENCE_CHARS = 100_000;
const TITLE_LIMIT = 300;
const EXCERPT_LIMIT = 1000;
const MAX_BADGES = 3;

const NOTE_KEYS: ReadonlySet<string> = new Set(['note', 'slug', 'label', 'title', 'description']);
const LINK_KEYS: ReadonlySet<string> = new Set(['url', 'title', 'description', 'tag', 'tags', 'badge']);

/** A malformed cards block, naming the item that could not be read. */
export class CardsError extends Error {
  readonly index: number;

  constructor(reason: string, index: number) {
    super(`cards rejected: item ${index + 1} ${reason}`);
    this.name = 'CardsError';
    this.index = index;
  }
}

type CardItem =
  | { readonly kind: 'note'; readonly reference: string; readonly label?: string; readonly description?: string }
  | {
      readonly kind: 'link';
      readonly url: string;
      readonly title?: string;
      readonly description?: string;
      readonly badges: readonly string[];
    };

function scalar(value: unknown, key: string, index: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new CardsError(`carries a non-string "${key}"`, index);
  const text = value.trim();
  return text === '' ? undefined : text;
}

/** Reject a literal `[[` in authored prose: only `note:`/`slug:` may hold one. */
function proseScalar(value: unknown, key: string, index: number): string | undefined {
  const text = scalar(value, key, index);
  if (text !== undefined && text.includes('[[')) {
    throw new CardsError(`carries a literal "[[" in "${key}"`, index);
  }
  return text;
}

function badgesOf(item: Record<string, unknown>, index: number): string[] {
  const used = ['tag', 'tags', 'badge'].filter((key) => item[key] !== undefined);
  if (used.length > 1) throw new CardsError('uses more than one of "tag", "tags", and "badge"', index);
  const raw = item['tags'] ?? item['tag'] ?? item['badge'];
  if (raw === undefined) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length > MAX_BADGES) throw new CardsError(`carries more than ${MAX_BADGES} badges`, index);
  return values.map((value) => {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new CardsError('carries a non-string or empty badge', index);
    }
    if (value.includes('[[')) throw new CardsError('carries a literal "[[" in a badge', index);
    return boundText(value, 80);
  });
}

function externalUrl(value: unknown, index: number): string {
  if (typeof value !== 'string') throw new CardsError('"url" must be a string', index);
  const url = value.trim();
  if (url === '' || /\s/.test(url)) throw new CardsError('"url" must be a single absolute URL', index);
  if (url.includes('[[')) throw new CardsError('"url" must not carry a literal "[["', index);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CardsError('"url" must be an absolute URL', index);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CardsError('"url" must use the http or https scheme', index);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CardsError('"url" must not carry a username or password', index);
  }
  return url;
}

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function stringItem(raw: string, index: number): CardItem {
  const value = raw.trim();
  if (value === '') throw new CardsError('is empty', index);
  if (SCHEME.test(value)) {
    if (value.startsWith('http://') || value.startsWith('https://')) {
      return { kind: 'link', url: externalUrl(value, index), badges: [] };
    }
    throw new CardsError('names a URL scheme other than http or https', index);
  }
  if (referenceProblem(value) !== undefined) {
    throw new CardsError('is a malformed wikilink', index);
  }
  return { kind: 'note', reference: value };
}

function objectItem(raw: Record<string, unknown>, index: number): CardItem {
  const hasNote = raw['note'] !== undefined;
  const hasSlug = raw['slug'] !== undefined;
  const hasUrl = raw['url'] !== undefined;
  const forms = [hasNote, hasSlug, hasUrl].filter(Boolean).length;
  if (forms !== 1) {
    throw new CardsError('must carry exactly one of "note", "slug", or "url"', index);
  }

  if (hasUrl) {
    for (const key of Object.keys(raw)) {
      if (!LINK_KEYS.has(key)) throw new CardsError(`carries unknown field "${key}"`, index);
    }
    const description = proseScalar(raw['description'], 'description', index);
    const title = proseScalar(raw['title'], 'title', index);
    return {
      kind: 'link',
      url: externalUrl(raw['url'], index),
      ...(title === undefined ? {} : { title: boundText(title, TITLE_LIMIT) }),
      ...(description === undefined ? {} : { description: boundText(description, EXCERPT_LIMIT) }),
      badges: badgesOf(raw, index),
    };
  }

  for (const key of Object.keys(raw)) {
    if (!NOTE_KEYS.has(key)) throw new CardsError(`carries unknown field "${key}"`, index);
  }
  if (hasNote && hasSlug) throw new CardsError('uses both "note" and "slug"; keep one', index);
  if (raw['label'] !== undefined && raw['title'] !== undefined) {
    throw new CardsError('uses both "label" and "title"; keep one', index);
  }
  const rawReference = hasNote ? raw['note'] : raw['slug'];
  const reference =
    wikilinkScalar(rawReference) ?? scalar(rawReference, hasNote ? 'note' : 'slug', index);
  if (reference === undefined) throw new CardsError('has an empty note reference', index);
  if (referenceProblem(reference) !== undefined) {
    throw new CardsError('has a malformed wikilink reference', index);
  }
  const label = proseScalar(raw['label'] ?? raw['title'], 'label', index);
  const description = proseScalar(raw['description'], 'description', index);
  return {
    kind: 'note',
    reference,
    ...(label === undefined ? {} : { label: boundText(label, TITLE_LIMIT) }),
    ...(description === undefined ? {} : { description: boundText(description, EXCERPT_LIMIT) }),
  };
}

/** Parse a cards fence; `undefined` leaves an empty block as ordinary code. */
export function parseCards(source: string): CardItem[] | undefined {
  if (source.length > MAX_FENCE_CHARS) throw new CardsError('makes the block too large', 0);
  let value: unknown;
  try {
    value = parseYaml(source);
  } catch {
    throw new CardsError('is not valid YAML', 0);
  }
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value)) throw new CardsError('must be a YAML sequence', 0);
  if (value.length === 0) return undefined;
  if (value.length > MAX_ITEMS) throw new CardsError(`has more than ${MAX_ITEMS} items`, 0);
  return value.map((raw, index) => {
    if (typeof raw === 'string') return stringItem(raw, index);
    if (Array.isArray(raw)) {
      const link = wikilinkScalar(raw);
      if (link !== undefined) {
        if (referenceProblem(link) !== undefined) throw new CardsError('is a malformed wikilink', index);
        return { kind: 'note', reference: link };
      }
    }
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      return objectItem(raw as Record<string, unknown>, index);
    }
    throw new CardsError('must be a string or a table', index);
  });
}

function paragraph(className: string, children: ElementNode['children'], language?: string): ElementNode {
  return element('p', { className: [className], ...(language === undefined ? {} : { lang: language }) }, children);
}

function noteCard(entry: ContentEntry, item: Extract<CardItem, { kind: 'note' }>, context: EmbedContext): ElementNode {
  const language = noteLanguage(entry, context.lang);
  const title = item.label ?? noteReference(item.reference).label ?? entry.title;
  const description = item.description ?? entry.excerpt;
  const tags = entry.tags ?? [];
  const children: ElementNode['children'] = [
    paragraph(
      'note-card-title',
      [element('a', { className: ['note-card-link'], href: noteRoute(entry.slug) }, [text(title)])],
      language,
    ),
  ];
  if (description !== '') children.push(paragraph('note-card-excerpt', [text(description)], language));
  if (tags.length > 0) {
    children.push(
      element(
        'ul',
        { className: ['note-card-tags'] },
        tags.map((tag) => {
          const route = tagRouteForLabel(context, tag);
          return element(
            'li',
            {},
            route === undefined
              ? [text(tag)]
              : [element('a', { href: route }, [text(tag)])],
          );
        }),
      ),
    );
  }
  children.push(
    paragraph(
      'note-card-backlinks',
      [text(context.t.noteCardBacklinks(backlinkCount(entry)))],
      language === undefined ? undefined : context.lang,
    ),
  );
  return element(
    'article',
    { className: ['note-card'], ...(language === undefined ? {} : { lang: language }) },
    children,
  );
}

function privateCard(item: Extract<CardItem, { kind: 'note' }>, context: EmbedContext): ElementNode {
  const reference = noteReference(item.reference);
  const written = item.label ?? reference.label ?? reference.target;
  const label = boundLabel(written);
  return element('article', { className: ['note-card', 'note-card-private'] }, [
    paragraph('note-card-title', [
      element('a', { className: ['note-card-link'], href: WITHHELD_ROUTE }, [
        text(label === '' ? context.t.withheldTitle : label),
      ]),
    ]),
    paragraph('note-card-excerpt', [text(context.t.noteCardPrivate)]),
  ]);
}

function linkCard(item: Extract<CardItem, { kind: 'link' }>, context: EmbedContext): ElementNode {
  const title = item.title ?? item.url;
  const badges = item.badges.length === 0 ? [context.t.noteCardExternal] : item.badges;
  const children: ElementNode['children'] = [
    paragraph('note-card-title', [
      element('a', { className: ['note-card-link'], href: item.url, rel: ['noopener', 'noreferrer'] }, [text(title)]),
    ]),
  ];
  if (item.description !== undefined) children.push(paragraph('note-card-excerpt', [text(item.description)]));
  children.push(
    paragraph(
      'note-card-badges',
      badges.map((badge) => element('span', { className: ['note-card-badge'] }, [text(badge)])),
    ),
  );
  return element('article', { className: ['note-card', 'note-card-external'] }, children);
}

function cardNode(item: CardItem, context: EmbedContext): ElementNode {
  if (item.kind === 'link') return linkCard(item, context);
  const entry = resolveNote(context, item.reference);
  return entry === undefined ? privateCard(item, context) : noteCard(entry, item, context);
}

/** Render parsed items as the semantic card grid. */
export function cardsNode(items: readonly CardItem[], context: EmbedContext): HastNode {
  return element(
    'section',
    { className: ['note-cards-grid'] },
    [
      element(
        'ul',
        { className: ['note-cards'] },
        items.map((item) => element('li', {}, [cardNode(item, context)])),
      ),
    ],
  );
}

function isCardsFence(code: { properties?: Record<string, unknown>; data?: unknown }): boolean {
  return asClassList(code.properties?.['className']).includes('language-cards') || fenceLanguage(code.data) === 'cards';
}

/** Intercept `pre > code.language-cards`; an empty block stays ordinary code. */
export function cardsPlugin(context: EmbedContext, collected: CollectedNoteMetadata): HastPluginDefinition {
  return {
    name: 'anc-note-cards',
    element: {
      filter: ['pre'],
      visit(node, ctx) {
        const code = node.children?.find((child) => child.type === 'element' && child.tagName === 'code');
        if (!code || code.type !== 'element' || !isCardsFence(code)) return;
        const items = parseCards(ctx.textContent(code).replace(/\n$/, ''));
        if (items === undefined) return;
        collected.hasCards = true;
        return cardsNode(items, context);
      },
    },
  };
}
