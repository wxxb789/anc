/**
 * Authoritative schema for the generated public content artifact.
 *
 * The artifact is produced from the user's notes by the shipped producer, or by
 * this repository's fixture build, and is never hand-edited. Validation is
 * deliberately strict: unknown fields are rejected so a producer change is a
 * loud build failure rather than a silent privacy leak.
 */

import { compareSlugs, isNoteSlug, SLUG_MAX_BYTES } from './route-path.ts';
import { isPositiveDimension, parseAssetUrl } from './media.ts';

export interface ContentEntry {
  slug: string;
  title: string;
  excerpt: string;
  markdown: string;
  outgoing: string[];
  backlinks: string[];
  public_id?: string;
  created?: string;
  updated?: string;
  language?: string;
  tags?: string[];
  collection?: string;
  status?: 'published' | 'tombstone';
  aliases?: string[];
  description?: string;
}

/**
 * One image asset the producer publishes.
 *
 * `url` is the public identity: the SHA-256 of the emitted bytes. `width`/`height` are the emitted raster header's own
 * pixel size, recorded only because the producer already read the authorized
 * bytes; the renderer uses them to reserve layout space. They are optional as a
 * pair: a malformed or truncated header yields neither, and no consumer invents
 * one from the other. Nothing in this declaration changes which bytes publish,
 * where they are served, or what their digest is.
 */
export type AssetDeclaration = { url: string } & (
  | { width: number; height: number }
  | { width?: undefined; height?: undefined }
);

export interface ContentArtifact {
  version: 1;
  entries: ContentEntry[];
  /**
   * Every published image asset, sorted by public URL.
   *
   * **Private IR, not a public manifest.** Nothing copies this into `dist/`: the
   * site's HTML states each `src` inline, and the file set is what the output
   * inventory checks. It exists so the emission step and the inventory can ask
   * "exactly which assets must be present?" without re-deriving an answer from
   * the Markdown, which would be a second parser and a second authority.
   *
   * Absent for a corpus with no local images, which is every corpus before Goal
   * 0009. A URL here is always `/_assets/<sha256>-<name>`; see `src/lib/media.ts`
   * for why the digest owns identity and the name is decoration.
   */
  assets?: AssetDeclaration[];
}

export const SCHEMA_VERSION = 1;

/** Top-level route segments the site owns; a note slug may not collide with them. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'notes',
  'tags',
  'collections',
  'recent',
  'page',
  'graph',
  'search',
  'about',
  'privacy',
  // Where a link to a withheld note lands. Reserved for a reason the others are
  // not: `markdown.ts`'s `INTERNAL_HREF` rewrites every single-segment
  // `/<slug>/` href through `routeForSlug`, so a note published under this slug
  // would silently capture every withheld link on the site and send readers to
  // itself. See `WITHHELD_ROUTE` in `src/lib/route-path.ts`, and the gate in
  // `tests/route-model.test.ts` that holds the mechanism rather than the
  // membership.
  'private',
  '404',
  'rss',
  'sitemap',
  'pagefind',
  'data',
  'wasm',
]);

/**
 * A note slug: `isNoteSlug` from `route-path.ts`, the one definition every
 * consumer shares.
 *
 * Unicode letters, numbers, and marks in hyphen-separated runs — `日记-今天`,
 * `projects-观点`, `three-laws` — lowercase, NFC, with no invisible code point,
 * no leading, trailing, or doubled hyphen, and at most `SLUG_MAX_BYTES` UTF-8
 * bytes. The doubled-hyphen rule exists because a slug and a collection are used
 * *verbatim* as public route segments, and `src/lib/routes.ts` rejects a doubled
 * separator in any route key. The two rules are asserted to agree in
 * `tests/route-model.test.ts`.
 */
export function isSlug(value: string): boolean {
  return isNoteSlug(value);
}

/** ISO 8601 calendar date, optionally with a time and explicit offset. */
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
/** BCP 47 shape, e.g. `en`, `zh-CN`, `zh-Hans-CN`. */
export const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export function isLanguageTag(value: string): boolean {
  return LANGUAGE_PATTERN.test(value);
}

/** Joins emoji sequences into one glyph, so it is allowed inside a tag or alias. */
const ZERO_WIDTH_JOINER = String.fromCharCode(0x200d);

export function isSafeTagOrAlias(value: string): boolean {
  return !value.includes('/') && !/[\p{Cc}\p{Cf}]/u.test(value.replaceAll(ZERO_WIDTH_JOINER, ''));
}

const STATUS_VALUES: ReadonlySet<string> = new Set(['published', 'tombstone']);

const REQUIRED_STRINGS = ['slug', 'title', 'excerpt', 'markdown'] as const;
const OPTIONAL_FIELDS = [
  'public_id',
  'created',
  'updated',
  'language',
  'tags',
  'collection',
  'status',
  'aliases',
  'description',
  // Relationship authorities are **not** serialized in the packaged artifact:
  // the snapshot is the public relation model, and the renderer reads it. They
  // remain accepted here because this repository's own producer handoff and its
  // committed fixture corpora still carry them, and because a mixed artifact is
  // a producer defect worth naming.
  'outgoing',
  'backlinks',
] as const;

const KNOWN_FIELDS: ReadonlySet<string> = new Set<string>([
  ...REQUIRED_STRINGS,
  ...OPTIONAL_FIELDS,
]);

/** Top-level artifact keys, for the one unknown-field check. */
const ARTIFACT_FIELDS: ReadonlySet<string> = new Set(['version', 'entries', 'assets']);

/** One asset declaration's keys. */
const ASSET_FIELDS: ReadonlySet<string> = new Set(['url', 'width', 'height']);

/**
 * Refuse every key outside `allowed`, under the caller's own field label.
 *
 * The artifact, each entry, and each asset declaration each reject unknown
 * fields as a producer defect. One helper keeps the message and the rule from
 * being spelled three slightly different ways.
 */
function unknownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: string[],
): void {
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) issues.push(`${prefix}${field}: unknown field is not allowed`);
  }
}

/**
 * Size ceilings, stated per field.
 *
 * Without these the contract bounds nothing: a 3 MB `markdown` body and 5,000
 * tags both pass, and 5,000 tags on one entry is 5,000 public routes. A limit
 * that fails validation is a message naming the field; the same input without
 * one is a build that either takes minutes or emits a route map the host
 * rejects.
 *
 * Lengths are counted in UTF-16 code units, which is what `String.length`
 * returns. The number is a size ceiling, not a grapheme count, so counting
 * astral characters as two is the honest direction: an emoji really does cost
 * twice a Latin letter to store and to serve.
 *
 * Each ceiling is set an order of magnitude above anything the corpus plausibly
 * produces, so it catches a runaway producer rather than constraining an author.
 */
const STRING_LIMITS = {
  // A path segment. The binding bound is `SLUG_MAX_BYTES` (UTF-8 bytes, a
  // filesystem name limit), enforced by `isSlug`; this UTF-16 ceiling is the
  // same number and can never be the tighter of the two.
  slug: SLUG_MAX_BYTES,
  // A `<title>`, a card heading, and a search result. Search engines truncate a
  // title well below this.
  title: 300,
  // The `<meta name="description">`, the card body, and the hover preview.
  excerpt: 1000,
  description: 1000,
  // Requirements section 18 warns above 250 KB of uncompressed article HTML,
  // and rendering Markdown only adds markup, so the source is bounded below it.
  markdown: 200_000,
  // An opaque public identifier, not prose.
  public_id: 128,
  // BCP 47 language tags are capped at 35 characters by the registry itself.
  language: 35,
  collection: 128,
} as const satisfies Partial<Record<keyof ContentEntry, number>>;

/** Array ceilings: how many members, and how long each member may be. */
const ARRAY_LIMITS = {
  // Every tag is a public route, so an unbounded tag list is an unbounded page
  // count. A note carrying more than this is a classification failure, not a
  // note. There is no matching ceiling on the *corpus* — see the note below
  // on why the entry limit was removed.
  tags: { items: 50, itemChars: 128 },
  // Aliases are bounded public display/search/preview metadata.
  aliases: { items: 50, itemChars: 300 },
  // `outgoing` and `backlinks` deliberately have no count ceiling. The old 500
  // was a serialized-array limit, and the SQLite projection is the relationship
  // authority now: a hub with thousands of backlinks must stay fully reachable,
  // and a graph drawing bound must never reject a DB fact. A producer defect is
  // caught by the edge's own resolution and foreign-key checks instead.
} as const satisfies Partial<Record<keyof ContentEntry, { items: number; itemChars?: number }>>;

/** Size ceilings for a field, exposed so a consumer can state the same number. */
export const FIELD_LIMITS = { strings: STRING_LIMITS, arrays: ARRAY_LIMITS } as const;

/**
 * **There is no ceiling on how many entries an artifact may carry, and the
 * removal of one is the deliberate part.**
 *
 * A `MAX_ENTRIES = 900` lived here and refused a corpus past it. Measured
 * against the shipped binary, a generated repository of 1,000 notes failed the
 * build outright: `entries: has 957 entries, over the limit of 900`. An ordinary
 * Obsidian vault passes 900 notes in a year or two, so the tool refused the
 * corpus it exists to publish.
 *
 * Both premises the number rested on had already stopped being true, and its own
 * comment said so:
 *
 * - *"An artifact past this is an exporter fault — the allowlist is
 *   hand-curated."* There is no allowlist. Under default-publish every Markdown
 *   file in a stranger's repository is an entry, and a stranger does not curate
 *   them.
 * - *"900 rather than a round 1,000 to leave headroom under Cloudflare Pages'
 *   ceiling of 2,000 static redirect rules … TK-12 deleted those rules, so today
 *   the ceiling is not binding."* The host limit it protected is not reached,
 *   because `REDIRECT_RULES` is a hand-written literal that cannot grow with the
 *   corpus.
 *
 * So it was retained on a hypothetical — that a future rename might make rules
 * derived again — while the fault it named could not occur. A cap kept for a
 * mechanism that does not exist is a cap that fails real users to protect a
 * theoretical one.
 *
 * **What is lost, stated plainly.** A producer that runs away now exhausts
 * memory instead of failing with a message. That trade was made knowingly: the
 * limit did not distinguish a runaway producer from an ordinary vault, so it
 * caught the second far more often than the first. If a guard is wanted later it
 * should be an order of magnitude above any real corpus and named for what it
 * catches, rather than a number chosen for a host constraint that no longer
 * applies.
 *
 * Two comments elsewhere quote this ceiling as the bound on their own timings —
 * `src/lib/relations.ts` and `src/lib/graph.ts`. Their measurements stand as
 * measurements *at 900 entries*; they no longer describe the largest corpus this
 * tool accepts, and both say so.
 */

function checkLimits(value: Record<string, unknown>, label: string, issues: string[]): void {
  for (const [field, max] of Object.entries(STRING_LIMITS)) {
    const item = value[field];
    if (typeof item === 'string' && item.length > max) {
      issues.push(`${label}.${field}: is ${item.length} characters, over the ${max} character limit`);
    }
  }

  for (const [field, { items, itemChars }] of Object.entries(ARRAY_LIMITS)) {
    const list = value[field];
    if (!Array.isArray(list)) continue;
    if (list.length > items) {
      issues.push(`${label}.${field}: has ${list.length} entries, over the limit of ${items}`);
    }
    if (itemChars === undefined) continue;
    for (const [position, member] of list.entries()) {
      if (typeof member === 'string' && member.length > itemChars) {
        issues.push(
          `${label}.${field}[${position}]: is ${member.length} characters, ` +
            `over the ${itemChars} character limit`,
        );
      }
    }
  }
}

export function contentLimitIssues(value: Record<string, unknown>, label: string): string[] {
  const issues: string[] = [];
  checkLimits(value, label, issues);
  return issues;
}

type Rule = readonly [RegExp, string];

/**
 * Markers that must never reach a public artifact. Scanned against each entry's
 * string values so that no field, present or future, can smuggle one through.
 *
 * These are deliberately NOT matched against a whitespace-stripped form: doing so
 * would join unrelated lines and turn prose such as "Option A:" above "/usr/bin"
 * into an apparent drive path.
 *
 * **`[[` used to be on this list and is not, and the removal is TK-27's.** It was
 * never a privacy rule — `[[` discloses nothing — it was a proxy for "the
 * producer forgot to resolve something", and it was safe only while the producer
 * resolved every wikilink against a closed allowlist. Under default-publish the
 * proxy is false in both directions: a link that resolves to nothing now
 * degrades to text by design, and a note *documenting* wikilink syntax inside a
 * code fence is content that must publish. Measured on the shipped binary, a
 * two-note corpus containing one fenced `[[documented syntax]]` failed the build
 * with "forbidden unresolved [[wikilink]]".
 *
 * The invariant that replaces it lives where the information is, in
 * `scripts/resolve-links.ts`: every wikilink *node* the parser found has a
 * recorded resolution, so a `[[` surviving in `markdown` is by construction
 * inside a fence, inside inline code, or escaped. The residue scan over `dist/`
 * keeps a narrowed form of the old rule, because there a stray `[[` outside a
 * code region means the degradation itself failed — a producer defect rather
 * than a user's.
 *
 * **`msw/` used to be here and is not.** One corpus's private directory prefix
 * is another author's ordinary Mock Service Worker import, so the rule made a
 * stranger's prose or fenced code fail a build with no override. The general
 * rules below stay; the scanner carries the same set over the built bytes.
 */
const STRUCTURAL_MARKERS: readonly Rule[] = [
  [/(?<![A-Za-z])[A-Za-z]:[\\/]/, 'absolute local path'],
];

/**
 * Schemes a browser resolves after discarding whitespace anywhere in the URL, so
 * these are matched against a whitespace-stripped form too. Mirrors the
 * producer's own rule. `file:` carries a lookbehind so that ordinary words
 * ending in "file" ("profile:", "makefile:") followed by "//" stay readable.
 */
const UNSAFE_SCHEMES: readonly Rule[] = [
  [/javascript:/i, 'javascript: URL'],
  [/vbscript:/i, 'vbscript: URL'],
  [/(?<![A-Za-z])file:\/\//i, 'file:// URL'],
];

/**
 * A `data:` URL whose media type is not an allowlisted base64 raster image.
 *
 * Anchored on the `,` that separates a data URL's media type from its payload,
 * so prose such as "Response data: see below" is not mistaken for one. The media
 * type is optional because `data:,` and `data:;base64,` are both legal and both
 * default to `text/plain`, and it is matched as "anything up to the comma" so a
 * parameter or a wildcard type cannot carry a payload past the gate.
 *
 * Interior whitespace is excluded: a media type containing a space does not
 * parse, so `data:text /html,x` degrades to `text/plain` in a browser, and
 * excluding it is what keeps a sentence like "Sample data: see docs/guide, then
 * run it" readable. Whitespace immediately after `data:` or before the comma IS
 * stripped by the browser, so `stripDataUrlPadding` removes it before this runs.
 */
const DISALLOWED_DATA_URI: Rule = [
  /data:(?!image\/(?:png|jpe?g|gif|webp|avif);base64,)(?:,|[^,\s]*(?:\/|;base64)[^,\s]*,)/i,
  'non-image data: URL',
];

/**
 * Drop the whitespace a browser trims from a data URL's media type (fetch spec:
 * the media type is trimmed before parsing), so `data: text/html,` and
 * `data:text/html ,` are judged as the `text/html` they actually resolve to.
 */
function stripDataUrlPadding(text: string): string {
  return text.replace(/(data:)[ \t]+/gi, '$1').replace(/[ \t]+,/g, ',');
}

/**
 * Characters a URL parser discards from anywhere in a URL (WHATWG URL: tab, LF,
 * CR) plus the invisible format characters that could hide inside a marker. A
 * literal space is deliberately NOT removed — browsers do not strip it, so
 * removing it here would fuse ordinary prose into an apparent URL.
 */
const URL_IGNORED = /[\t\n\r\p{Cf}]+/gu;

/** Invisible characters only: safe to remove before looking for a literal marker. */
const INVISIBLE = /\p{Cf}+/gu;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  colon: ':',
  gt: '>',
  lt: '<',
  newline: '\n',
  quot: '"',
  sol: '/',
  tab: '\t',
};

export class ContentValidationError extends Error {
  readonly issues: readonly string[];

  constructor(source: string, issues: readonly string[]) {
    super(
      `${source}: ${issues.length} content contract violation${issues.length === 1 ? '' : 's'}\n` +
        issues.map((issue) => `  - ${issue}`).join('\n'),
    );
    this.name = 'ContentValidationError';
    this.issues = issues;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Decode the entity forms a browser would resolve inside an attribute value. */
function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));?/g,
    (match, decimal?: string, hex?: string, name?: string) => {
      const code = decimal !== undefined ? Number(decimal) : hex !== undefined ? parseInt(hex, 16) : NaN;
      if (Number.isFinite(code)) return code <= 0x10ffff ? String.fromCodePoint(code) : match;
      return (name !== undefined ? NAMED_ENTITIES[name.toLowerCase()] : undefined) ?? match;
    },
  );
}

function scan(text: string, rules: readonly Rule[], found: Set<string>): void {
  for (const [pattern, label] of rules) if (pattern.test(text)) found.add(label);
}

/**
 * Every string reachable in the entry, so no field can hide a marker in a nested
 * value. Iterative rather than recursive, and pushing one element at a time
 * rather than spreading: a deeply nested or very wide artifact must fail
 * validation with a contract error, not crash the build.
 */
function* strings(value: unknown): Generator<string> {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') yield current;
    else if (Array.isArray(current)) for (const item of current) stack.push(item);
    else if (typeof current === 'object' && current !== null) {
      for (const [key, item] of Object.entries(current)) {
        yield key;
        stack.push(item);
      }
    }
  }
}

function checkPrivacy(entry: Record<string, unknown>, label: string, issues: string[]): void {
  const found = new Set<string>();

  // Scan the parsed string values, not the JSON encoding of the entry: in JSON
  // text a newline is the two characters "\" + "n", which would make ordinary
  // prose such as "Option A:\n- foo" look like the drive path "A:\".
  for (const value of strings(entry)) {
    const decoded = decodeEntities(value);
    // Structural markers get the invisible characters removed, so
    // `java<ZWJ>script:` cannot hide a scheme a browser would still resolve.
    // They do NOT get line breaks removed: joining lines would turn prose such
    // as "Option A:" above "/usr/bin" into an apparent drive path.
    const visible = decoded.replace(INVISIBLE, '');
    // Scheme rules additionally drop the tab/CR/LF a URL parser ignores, so
    // `java\tscript:` inside one URL is caught. This mirrors the producer.
    const compact = decoded.replace(URL_IGNORED, '');
    for (const text of [value, decoded, visible]) scan(text, STRUCTURAL_MARKERS, found);
    for (const text of [value, decoded, compact]) {
      scan(text, UNSAFE_SCHEMES, found);
      scan(stripDataUrlPadding(text), [DISALLOWED_DATA_URI], found);
    }
  }

  for (const marker of [...found].sort()) issues.push(`${label}: forbidden ${marker} in serialized content`);
}

export function contentPrivacyIssues(value: Record<string, unknown>, label: string): string[] {
  const issues: string[] = [];
  checkPrivacy(value, label, issues);
  return issues;
}

function checkStringArray(
  value: unknown,
  label: string,
  issues: string[],
  options: { sorted: boolean },
): value is string[] {
  if (!Array.isArray(value)) {
    issues.push(`${label}: must be an array of strings`);
    return false;
  }
  const clean = value.filter((item, index) => {
    const ok = typeof item === 'string' && item.trim() !== '' && item === item.trim();
    if (!ok) issues.push(`${label}[${index}]: must be a non-empty string without surrounding whitespace`);
    return ok;
  }) as string[];
  if (clean.length !== value.length) return false;

  if (new Set(clean).size !== clean.length) issues.push(`${label}: must not contain duplicates`);
  // Slug lists are in canonical slug order (code points, the order SQLite's
  // BINARY collation uses), not JavaScript's UTF-16 `<`; see `compareSlugs`.
  if (options.sorted && clean.some((item, index) => index > 0 && compareSlugs(clean[index - 1]!, item) > 0)) {
    issues.push(`${label}: must be sorted in ascending order`);
  }
  return true;
}

function checkEntry(value: unknown, index: number, issues: string[]): ContentEntry | undefined {
  if (!isPlainObject(value)) {
    issues.push(`entries[${index}]: must be an object`);
    return undefined;
  }

  const slug = value['slug'];
  const label = typeof slug === 'string' ? `entries[${index}] (slug "${slug}")` : `entries[${index}]`;
  const before = issues.length;

  unknownFields(value, KNOWN_FIELDS, `${label}.`, issues);

  for (const field of REQUIRED_STRINGS) {
    const item = value[field];
    if (typeof item !== 'string') issues.push(`${label}.${field}: is required and must be a string`);
    else if (field !== 'excerpt' && item.trim() === '') issues.push(`${label}.${field}: must not be empty`);
  }

  if (typeof slug === 'string') {
    if (!isSlug(slug)) {
      issues.push(
        `${label}.slug: must be lowercase letters, digits, or marks in single-hyphen runs, ` +
          `NFC, at most ${SLUG_MAX_BYTES} UTF-8 bytes`,
      );
    } else if (RESERVED_SLUGS.has(slug)) {
      issues.push(`${label}.slug: collides with reserved route segment "${slug}"`);
    }
  }

  for (const field of ['outgoing', 'backlinks'] as const) {
    const item = value[field];
    if (item === undefined) continue;
    checkStringArray(item, `${label}.${field}`, issues, { sorted: true });
  }

  for (const field of ['public_id', 'collection', 'description'] as const) {
    const item = value[field];
    if (item !== undefined && (typeof item !== 'string' || item.trim() === '')) {
      issues.push(`${label}.${field}: must be a non-empty string when present`);
    }
  }
  if (typeof value['collection'] === 'string' && !isSlug(value['collection'])) {
    issues.push(
      `${label}.collection: must be lowercase letters, digits, or marks in single-hyphen runs, ` +
        `NFC, at most ${SLUG_MAX_BYTES} UTF-8 bytes`,
    );
  }

  for (const field of ['created', 'updated'] as const) {
    const item = value[field];
    if (item !== undefined && (typeof item !== 'string' || !DATE.test(item) || Number.isNaN(Date.parse(item)))) {
      issues.push(`${label}.${field}: must be an ISO 8601 date when present`);
    }
  }

  const language = value['language'];
  if (language !== undefined && (typeof language !== 'string' || !isLanguageTag(language))) {
    issues.push(`${label}.language: must be a BCP 47 language tag when present`);
  }

  const status = value['status'];
  if (status !== undefined && (typeof status !== 'string' || !STATUS_VALUES.has(status))) {
    issues.push(`${label}.status: must be one of ${[...STATUS_VALUES].join(', ')} when present`);
  }

  // Tags become `/tags/<tag>/` route keys; aliases enter display, search, and
  // preview payloads but deliberately not link resolution. A "/" would break
  // tag routing and could carry a private path fragment in either field; a control
  // or format character (bidi overrides, soft hyphens) could disguise either.
  // U+200D is exempt: it joins emoji sequences such as a person-at-keyboard glyph.
  for (const field of ['tags', 'aliases'] as const) {
    const item = value[field];
    if (item === undefined) continue;
    if (checkStringArray(item, `${label}.${field}`, issues, { sorted: false })) {
      for (const [position, member] of item.entries()) {
        if (!isSafeTagOrAlias(member)) {
          issues.push(`${label}.${field}[${position}]: must not contain "/" or a control character`);
        }
      }
    }
  }

  // Size before content, and an oversized entry stops here: a 3 MB body is
  // rejected on its length rather than scanned four times over first, which is
  // what makes "a contract error, not a slow build" true rather than
  // aspirational. Only a *size* issue short-circuits — an entry with an unknown
  // field or a bad slug is still privacy-scanned, so no violation goes
  // unreported for an entry that would otherwise have been merely malformed.
  const beforeLimits = issues.length;
  issues.push(...contentLimitIssues(value, label));
  if (issues.length !== beforeLimits) return undefined;

  issues.push(...contentPrivacyIssues(value, label));

  return issues.length === before ? (value as unknown as ContentEntry) : undefined;
}

function checkCorpus(entries: readonly ContentEntry[], issues: string[], edges: boolean): void {
  const bySlug = new Map<string, ContentEntry>();
  for (const entry of entries) {
    if (bySlug.has(entry.slug)) issues.push(`entries: duplicate slug "${entry.slug}"`);
    else bySlug.set(entry.slug, entry);
  }

  // No alias is checked across entries. `docs/core-design/content-semantics.md`
  // owns the rule: aliases are "not alternate resolver targets, routes, globally
  // unique names, or graph nodes", and "the same alias may belong to different
  // notes" — so a repeated alias, or an alias that equals another note's slug,
  // is metadata, not a conflict. The schema still enforces per-note uniqueness
  // in the SQLite projection's `(node_id, alias)` key.

  if (!edges) return;

  const expectedBacklinks = new Map<string, string[]>(entries.map((entry) => [entry.slug, []]));
  for (const entry of entries) {
    const label = `entries (slug "${entry.slug}")`;
    for (const target of entry.outgoing) {
      if (target === entry.slug) issues.push(`${label}.outgoing: must not link to itself`);
      else if (!bySlug.has(target)) issues.push(`${label}.outgoing: "${target}" does not resolve to a published entry`);
      else expectedBacklinks.get(target)?.push(entry.slug);
    }
    for (const source of entry.backlinks) {
      if (source === entry.slug) issues.push(`${label}.backlinks: must not link to itself`);
      else if (!bySlug.has(source)) issues.push(`${label}.backlinks: "${source}" does not resolve to a published entry`);
    }
  }

  for (const entry of entries) {
    const expected = (expectedBacklinks.get(entry.slug) ?? []).sort(compareSlugs);
    const actual = [...entry.backlinks].sort(compareSlugs);
    if (expected.length !== actual.length || expected.some((slug, index) => slug !== actual[index])) {
      issues.push(
        `entries (slug "${entry.slug}").backlinks: must be the exact inverse of outgoing links ` +
          `(expected [${expected.join(', ')}], got [${entry.backlinks.join(', ')}])`,
      );
    }
  }
}

/**
 * The image assets this artifact publishes. Every entry names a canonical
 * `/_assets/<sha256>-<name>` URL — one spelling per asset, so the emission step
 * and the inventory cannot disagree about which file a URL names — and the list
 * is sorted and unique, so two builds of the same corpus serialize the same
 * bytes. A URL that is not canonical is a producer defect rather than an
 * author's mistake, and it fails here rather than in a filename lookup.
 *
 * `width`/`height` are the **CSS layout size** of the published picture: the
 * emitted header's pixel size for a raster, and the logical size for an SVG
 * rasterized at 2× (a 600-pixel diagram publishes a 1,200-pixel WebP and lays out
 * at 600). They are a pair or absent: one without the other describes no aspect
 * ratio a browser can reserve, and the producer never writes a guess. Their only
 * consumer is the renderer's layout attributes; they do not participate in
 * identity.
 */
function checkAssets(rawAssets: unknown, issues: string[]): void {
  if (rawAssets === undefined) return;
  if (!Array.isArray(rawAssets)) {
    issues.push('assets: must be an array of published asset declarations');
    return;
  }

  const seen = new Set<string>();
  let previous: string | undefined;
  for (const [index, value] of rawAssets.entries()) {
    if (!isPlainObject(value)) {
      issues.push(`assets[${index}]: must be an object with a url`);
      continue;
    }
    unknownFields(value, ASSET_FIELDS, `assets[${index}].`, issues);
    const url = value['url'];
    if (typeof url !== 'string') {
      issues.push(`assets[${index}].url: must be a string`);
      continue;
    }
    if (parseAssetUrl(url) === undefined) {
      issues.push(`assets[${index}].url: is not a canonical published asset path (/_assets/<sha256>-<name>)`);
      continue;
    }
    const width = value['width'];
    const height = value['height'];
    if ((width === undefined) !== (height === undefined)) {
      issues.push(`assets[${index}]: width and height must be declared together`);
    }
    for (const [field, dimension] of [
      ['width', width],
      ['height', height],
    ] as const) {
      if (dimension !== undefined && !isPositiveDimension(dimension)) {
        issues.push(`assets[${index}].${field}: must be a positive integer`);
      }
    }
    if (seen.has(url)) issues.push(`assets[${index}]: appears twice`);
    seen.add(url);
    if (previous !== undefined && !(previous < url)) {
      issues.push(`assets: must be sorted in ascending order, at index ${index}`);
    }
    previous = url;
  }
}

/**
 * Validate a parsed content artifact.
 *
 * @throws {ContentValidationError} listing every violation, each naming the
 * offending entry and field.
 */
export function validateArtifact(data: unknown, source = 'content artifact'): ContentArtifact {
  const issues: string[] = [];

  if (!isPlainObject(data)) throw new ContentValidationError(source, ['artifact: must be an object']);

  unknownFields(data, ARTIFACT_FIELDS, '', issues);
  if (data['version'] !== SCHEMA_VERSION) {
    issues.push(`version: must be ${SCHEMA_VERSION}, got ${JSON.stringify(data['version'])}`);
  }

  checkAssets(data['assets'], issues);

  const rawEntries = data['entries'];
  if (!Array.isArray(rawEntries)) issues.push('entries: must be an array');
  else {
    const valid: ContentEntry[] = [];
    for (const [index, entry] of rawEntries.entries()) {
      const checked = checkEntry(entry, index, issues);
      if (checked) valid.push(checked);
    }
    const declared = rawEntries.map(
      (entry) => isPlainObject(entry) && 'outgoing' in entry && 'backlinks' in entry,
    );
    const all = declared.every(Boolean);
    const none = declared.every((value) => !value);
    if (!all && !none) {
      issues.push('entries: outgoing/backlinks must be declared on every entry or on none of them');
    }
    if (valid.length === rawEntries.length && (all || none)) checkCorpus(valid, issues, all);
  }

  if (issues.length > 0) throw new ContentValidationError(source, issues);
  const artifact = data as unknown as ContentArtifact;
  // An artifact with no serialized relation authorities is the packaged target:
  // the snapshot is the public relation model, so the in-memory entries start
  // with empty lists and the build hydrates them from the finalized DB.
  for (const entry of artifact.entries) {
    entry.outgoing ??= [];
    entry.backlinks ??= [];
  }
  return artifact;
}
