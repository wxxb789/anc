/**
 * Markdown frontmatter parsing, field validation, and slug/collection
 * derivation.
 *
 * Pure source-text and path helpers with no filesystem I/O or native parser
 * dependency, so discovery can run cross-platform without loading `satteri` or
 * `sharp`. Titles and excerpts derived from the *body* are not here: reading a
 * heading or a fence as Markdown needs a parser, and that projection lives in
 * `markdown-plain.ts` at the render stage.
 */

import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import {
  FIELD_LIMITS,
  contentLimitIssues,
  contentPrivacyIssues,
  isLanguageTag,
  isSafeTagOrAlias,
  isSlug,
} from '../src/lib/schema.ts';
import { SLUG_MAX_BYTES, slugSegment, utf8Length } from '../src/lib/route-path.ts';
import { BuildFailure } from './write-report.ts';

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const UNRECOGNISED_PUBLISH_BLOCK = /^---[ \t]*\r?\n(?:[^\n]*\n)*?[ \t]*publish[ \t]*:/;

/** Frontmatter fault carrying a private detail string for the walk to prefix with the file path. */
export class FrontmatterError extends Error {
  readonly code: string;
  readonly detail: string;

  constructor(code: string, message: string, detail: string) {
    super(message);
    this.name = 'FrontmatterError';
    this.code = code;
    this.detail = detail;
  }
}

/** Deterministic fallback slug for paths whose segments yield no addressable slug. */
function hashSlug(relativePath: string): string {
  return `note-${createHash('sha256').update(relativePath.normalize('NFC'), 'utf8').digest('hex').slice(0, 10)}`;
}

/** Derive a deterministic, NFC-normalised slug from a repo-relative `.md` path. */
export function slugFor(relativePath: string): string {
  const segments = relativePath.replace(/\.md$/, '').split('/').map(slugSegment);
  if (segments.at(-1) === '') return hashSlug(relativePath);
  const slug = segments.filter((segment) => segment !== '').join('-');
  return isSlug(slug) ? slug : hashSlug(relativePath);
}

/** Derive the flat collection key from the first directory segment, if addressable. */
export function collectionFor(relativePath: string): string | undefined {
  const separator = relativePath.indexOf('/');
  if (separator === -1) return undefined;
  const collection = slugSegment(relativePath.slice(0, separator));
  if (collection === '') return undefined;
  const limits = contentLimitIssues({ collection }, 'frontmatter');
  if (utf8Length(collection) > SLUG_MAX_BYTES) {
    limits.push(`frontmatter.collection: is ${utf8Length(collection)} UTF-8 bytes, over the ${SLUG_MAX_BYTES} byte limit`);
  }
  if (limits.length > 0) {
    throw new BuildFailure(
      'collection-folder-too-long',
      'one published note exceeds the collection field limit',
      `${relativePath}: ${limits.join('; ')}`,
    );
  }
  return isSlug(collection) ? collection : undefined;
}

/** Read a bounded public-label list (`tags` or `aliases`) without silently coercing YAML values. */
export function publicLabelsFor(
  data: Record<string, unknown> | undefined,
  field: 'tags' | 'aliases',
  path: string,
): string[] | undefined {
  const value = data?.[field];
  if (value === undefined) return undefined;
  let reason: string | undefined;
  if (!Array.isArray(value)) reason = `${field} must be a YAML list`;
  else {
    const limits = contentLimitIssues({ [field]: value }, 'frontmatter');
    const privacy = contentPrivacyIssues({ [field]: value }, 'frontmatter');
    if (limits.length > 0) reason = limits.join('; ');
    else if (privacy.length > 0) reason = privacy.join('; ');
    else {
      const invalid = value.findIndex(
        (item) =>
          typeof item !== 'string' ||
          item.trim() === '' ||
          item !== item.trim() ||
          !isSafeTagOrAlias(item),
      );
      if (invalid >= 0) reason = `${field}[${invalid}] must be non-empty public text`;
      else if (new Set(value).size !== value.length) reason = `${field} must not contain duplicates`;
    }
  }
  if (reason !== undefined) {
    throw new BuildFailure(
      `invalid-${field}-frontmatter`,
      `frontmatter ${field} must be a YAML list of non-empty text`,
      `${path}: ${reason}; ${field} must not contain "/" or control characters`,
    );
  }
  const labels = value as string[];
  return labels.length === 0 ? undefined : [...labels];
}

/** Validate an NFC-normalised frontmatter `slug:` override without rewriting uppercase/punctuation. */
export function slugOverrideFor(data: Record<string, unknown> | undefined, path: string): string | undefined {
  const value = data?.['slug'];
  if (value === undefined) return undefined;
  const slug = typeof value === 'string' ? value.normalize('NFC') : undefined;
  if (slug === undefined || !isSlug(slug)) {
    throw new BuildFailure(
      'invalid-slug-frontmatter',
      'frontmatter slug must be a lowercase public route key',
      `${path}: slug must use lowercase letters, digits, or marks in single-hyphen runs, ` +
        `at most ${SLUG_MAX_BYTES} UTF-8 bytes`,
    );
  }
  return slug;
}

/** Validate `language:` / `lang:` frontmatter as a BCP 47 tag, rejecting disagreements. */
export function languageFor(data: Record<string, unknown> | undefined, path: string): string | undefined {
  const language = data?.['language'];
  const lang = data?.['lang'];
  for (const [field, value] of [
    ['language', language],
    ['lang', lang],
  ] as const) {
    if (value === undefined) continue;
    if (
      typeof value !== 'string' ||
      value !== value.trim() ||
      !isLanguageTag(value) ||
      value.length > FIELD_LIMITS.strings.language
    ) {
      throw new BuildFailure(
        'invalid-language-frontmatter',
        'frontmatter language must be a BCP 47 tag',
        `${path}: ${field} must be a BCP 47 tag such as en, zh-CN, or zh-Hans-CN`,
      );
    }
  }

  const preferred = language as string | undefined;
  const short = lang as string | undefined;
  if (preferred !== undefined && short !== undefined && preferred.toLowerCase() !== short.toLowerCase()) {
    throw new BuildFailure(
      'conflicting-language-frontmatter',
      'frontmatter lang and language must name the same locale',
      `${path}: lang and language disagree; keep one key or make their BCP 47 tags equal`,
    );
  }
  return preferred ?? short;
}

/** Validate optional frontmatter `description:` against content length and privacy bounds. */
export function descriptionFor(data: Record<string, unknown> | undefined, path: string): string | undefined {
  const value = data?.['description'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BuildFailure(
      'invalid-description-frontmatter',
      'frontmatter description must be valid public text',
      `${path}: description must be a non-empty string`,
    );
  }
  const limits = contentLimitIssues({ description: value }, 'frontmatter');
  if (limits.length > 0) {
    throw new BuildFailure(
      'invalid-description-frontmatter',
      'frontmatter description must be valid public text',
      `${path}: ${limits.join('; ')}`,
    );
  }
  const privacy = contentPrivacyIssues({ description: value }, 'frontmatter');
  if (privacy.length > 0) {
    throw new BuildFailure(
      'invalid-description-frontmatter',
      'frontmatter description must be valid public text',
      `${path}: ${privacy.join('; ')}`,
    );
  }
  return value;
}

/** Validate an authored or derived title against the content limit. */
function assertTitleLimits(title: string, path: string): void {
  const limits = contentLimitIssues({ title }, 'frontmatter');
  if (limits.length > 0) {
    throw new BuildFailure(
      'title-too-long',
      'one published note has a title over the content limit',
      `${path}: ${limits.join('; ')}`,
    );
  }
}

/** Resolve an authored frontmatter title, or `undefined` when the note declares none. */
export function titleFrom(data: Record<string, unknown> | undefined, path: string): string | undefined {
  const authored = data?.['title'];
  if (authored === undefined) return undefined;
  if (typeof authored !== 'string' || authored.trim() === '') {
    throw new BuildFailure(
      'invalid-title-frontmatter',
      'frontmatter title must be non-empty text',
      `${path}: title must be a non-empty string`,
    );
  }
  const title = authored.trim();
  assertTitleLimits(title, path);
  return title;
}

/** Refuse a derived title over the content limit; the render stage calls this. */
export function checkedTitle(title: string, path: string): string {
  assertTitleLimits(title, path);
  return title;
}

/**
 * Split leading YAML frontmatter from body text, failing closed on malformed
 * blocks or unterminated blocks carrying `publish:`.
 */
export function frontmatterOf(source: string): { body: string; data: Record<string, unknown> | undefined } {
  const markdown = source.startsWith(BYTE_ORDER_MARK) ? source.slice(BYTE_ORDER_MARK.length) : source;
  // Leading blank line after `---` distinguishes a thematic break from frontmatter.
  const match = /^---[ \t]*\r?\n(?!\s*\r?\n)([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (match === null) {
    if (UNRECOGNISED_PUBLISH_BLOCK.test(markdown)) {
      throw new FrontmatterError(
        'unrecognised-frontmatter',
        'a leading `---` block carries `publish:` but has no closing `---` line, so the ' +
          'flag would be ignored and the note published. See the report for the file.',
        'opening `---` and a `publish:` key with no closing delimiter line',
      );
    }
    return { body: markdown, data: undefined };
  }

  const raw = match[1] ?? '';
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (error) {
    throw new FrontmatterError(
      'malformed-frontmatter',
      'malformed YAML frontmatter — a parse error here would silently discard a ' +
        '`publish: false` in the same block, so the build stops. See the report for the file.',
      error instanceof Error ? error.message : String(error),
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { body: markdown, data: undefined };
  }
  return { body: markdown.slice(match[0].length), data: parsed as Record<string, unknown> };
}

/** Read boolean `publish:` flag, refusing non-boolean YAML 1.2 near-misses loudly. */
export function publishFlag(data: Record<string, unknown> | undefined): boolean | undefined {
  if (data === undefined || !('publish' in data)) return undefined;
  const value = data['publish'];
  if (typeof value === 'boolean') return value;

  throw new FrontmatterError(
    'non-boolean-publish-flag',
    'frontmatter `publish:` must be `true` or `false` — YAML 1.2 reads `no`, `off`, ' +
      '`"false"` and `0` as a string or a number, not as a boolean, and a note meaning ' +
      'to withhold itself would publish. See the report for the file.',
    `publish: ${JSON.stringify(value)} (${typeof value})`,
  );
}
