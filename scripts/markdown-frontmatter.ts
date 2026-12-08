/**
 * Markdown frontmatter parsing, field validation, slug/collection derivation,
 * and plain-text projection (`titleFor`, `excerptFor`).
 *
 * Pure source-text and path helpers with no filesystem I/O or native parser
 * dependency, so discovery can run cross-platform without loading `satteri` or
 * `sharp`.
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

/** Resolve title from frontmatter or first heading/slug fallback, enforcing content limits. */
export function titleFrom(
  data: Record<string, unknown> | undefined,
  body: string,
  slug: string,
  path: string,
): { title: string; declared: boolean } {
  const authored = data?.['title'];
  if (authored !== undefined && (typeof authored !== 'string' || authored.trim() === '')) {
    throw new BuildFailure(
      'invalid-title-frontmatter',
      'frontmatter title must be non-empty text',
      `${path}: title must be a non-empty string`,
    );
  }
  const declared = typeof authored === 'string';
  const title = declared ? authored.trim() : titleFor(body, slug);
  const limits = contentLimitIssues({ title }, 'frontmatter');
  if (limits.length > 0) {
    throw new BuildFailure(
      'title-too-long',
      'one published note has a title over the content limit',
      `${path}: ${limits.join('; ')}`,
    );
  }
  return { title, declared };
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

/** Strip Markdown inline link/image syntax, keeping labels and unescaping brackets. */
function withoutLinkSyntax(markdown: string): string {
  let text = markdown;
  for (;;) {
    const next = text.replace(/!?\[((?:[^\][\\]|\\.)*)\]\([^()\s]*\)/g, '$1');
    if (next === text) break;
    text = next;
  }
  return text.replace(/\\([[\]])/g, '$1');
}

/** Strip `$$...$$` math spans (and unpaired `$$`), repairing stranded punctuation/brackets at removal seams. */
function withoutMath(markdown: string): string {
  const span = /\$\$[\s\S]*?\$\$/g;
  let result = '';
  let read = 0;
  let match: RegExpExecArray | null;

  while ((match = span.exec(markdown)) !== null) {
    const before = markdown.slice(read, match.index);
    const after = markdown.slice(span.lastIndex);

    const leading = /\s*$/.exec(before)?.[0].length ?? 0;
    const trailing = /^\s*/.exec(after)?.[0].length ?? 0;
    const prose = before.slice(0, before.length - leading);
    const next = after[trailing];

    const opensHere = /[([]$/.test(prose);
    const closesNext = next !== undefined && /[)\]]/.test(next);
    if (opensHere && closesNext) {
      result += prose.slice(0, -1);
      read = span.lastIndex + trailing + 1;
      continue;
    }

    const joinTight = next !== undefined && /[.,;:!?)\]]/.test(next);
    result += prose + (prose === '' || joinTight ? '' : ' ');
    read = span.lastIndex + trailing;
  }

  return (result + markdown.slice(read)).replace(/\$\$/g, '');
}

/** Extract plain-text title from first `#` heading (stripping code, links, and math), or fallback. */
export function titleFor(markdown: string, fallback: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim();
  const stripped =
    heading === undefined
      ? ''
      : withoutMath(withoutLinkSyntax(heading.replace(/`[^`\n]*`/g, '')))
          .replace(/\s+/g, ' ')
          .trim();
  return stripped || fallback;
}

/** Extract bounded plain-text excerpt (200 chars + ellipsis) with headings, code, links, and math removed. */
export function excerptFor(markdown: string): string {
  const prose = withoutMath(
    withoutLinkSyntax(
      markdown
        .replace(/^#.*$/gm, '')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`[^`\n]*`/g, ''),
    ),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return prose.length > 200 ? `${prose.slice(0, 200).trimEnd()}…` : prose;
}
