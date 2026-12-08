/**
 * Pure inspection, parsing, and header/magic validation for post-deployment
 * checks against a live origin.
 *
 * Owns CLI argument parsing, HTML/JS asset-reference discovery, binary magic
 * and content-type predicates, and HTML `<title>` / preview-title normalization
 * so both the HTTP pass and the browser leg share one source of truth.
 */

import { PREVIEW_TITLE_LIMIT, PREVIEW_TRUNCATION_MARKER } from '../src/lib/preview-model.ts';

/** A named assertion failed to find what the served artifact must reference. */
export class DeployedCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeployedCheckError';
  }
}

/** Lowercase header names, last value wins, as a `Headers` object presents them. */
export function normalizeHeaders(headers: Iterable<[string, string]>): Map<string, string> {
  const normalized = new Map<string, string>();
  for (const [name, value] of headers) normalized.set(name.toLowerCase(), value);
  return normalized;
}

/** The references a `<title>`'s text can carry, and the character each decodes to. */
const TITLE_REFERENCE_TEXT: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

/**
 * Decode the small set of HTML entities a `<title>` can carry in one pass so
 * `&amp;lt;` decodes once to `&lt;` (matching the HTML tokenizer / `document.title`).
 */
function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (reference) => TITLE_REFERENCE_TEXT[reference] ?? reference);
}

/**
 * Collapse ASCII whitespace (tab, LF, FF, CR, space) and trim only ASCII
 * spaces, matching `document.title` while preserving non-ASCII spaces like U+00A0.
 */
export function normalizeTitleWhitespace(text: string): string {
  return text.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
}

/** The document's `<title>`, or `undefined` when absent or blank. */
export function findTitle(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return undefined;
  const title = normalizeTitleWhitespace(decodeEntities(match[1]));
  return title === '' ? undefined : title;
}

/**
 * Root-relative script URLs the page loads, in document order: classic and
 * module `<script src>` plus `<link rel="modulepreload">`.
 */
export function collectScriptUrls(html: string): string[] {
  const urls = new Set<string>();
  for (const match of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const tag = match[0];
    if (match[1].toLowerCase() === 'link' && !/rel="(?:modulepreload|preload)"/i.test(tag)) continue;
    const attribute = /(?:\bsrc|\bhref)="([^"]+)"/i.exec(tag);
    if (!attribute) continue;
    const value = attribute[1];
    if (!/\.js(?:\?|$)/.test(value)) continue;
    if (!/^(?:\.{1,2}\/|\/)/.test(value)) continue;
    urls.add(value);
  }
  return [...urls];
}

/** The snapshot URL a served chunk names, or `undefined`. */
export function findSnapshotUrl(text: string): string | undefined {
  return /(\/data\/site\.[0-9a-f]{64}\.sqlite)/.exec(text)?.[1];
}

/** The WASM URL a served chunk names, or `undefined`. */
export function findWasmUrl(text: string): string | undefined {
  return /(\/wasm\/sqlite3\.[0-9a-f]{64}\.wasm)/.exec(text)?.[1];
}

/** The worker chunk a served chunk names, or `undefined`. */
export function findWorkerChunk(text: string): string | undefined {
  return /((?:\/|\.{1,2}\/)?(?:_astro\/)?snapshot-worker-[A-Za-z0-9_-]+\.js)/.exec(text)?.[1];
}

/** Unique `/notes/<slug>/` routes linked from HTML, in document order. */
export function findNoteRoutes(html: string): string[] {
  const routes = new Set<string>();
  for (const match of html.matchAll(/href="(\/notes\/[^"?#]+\/)"/g)) routes.add(match[1]);
  return [...routes];
}

/** Tag routes listed in the static tag index's facet list. */
export function findTagRoutes(tagIndexHtml: string): string[] {
  const list = /<ul\b[^>]*class="[^"]*\bfacet-list\b[^"]*"[^>]*>([\s\S]*?)<\/ul>/i.exec(tagIndexHtml);
  if (!list) return [];
  const routes = new Set<string>();
  for (const match of list[1].matchAll(/href="(\/tags\/[^"/]+\/)"/g)) routes.add(match[1]);
  return [...routes];
}

/** The tag index renders the supported empty state instead of a facet list. */
export function hasEmptyFacetState(tagIndexHtml: string): boolean {
  return /<p\b[^>]*class="[^"]*\bempty-state\b[^"]*"/i.test(tagIndexHtml);
}

/** The static tag page renders at least one note card inside its grid. */
export function hasNonEmptyNoteList(html: string): boolean {
  return (
    /<[a-z]+\b[^>]*class="[^"]*\bnote-grid\b[^"]*"/i.test(html) &&
    /<article\b[^>]*class="[^"]*\bnote-card\b[^"]*"/i.test(html)
  );
}

/** `SQLite format 3\0`, the 16-byte file header every SQLite database opens with. */
export function hasSqliteMagic(bytes: Uint8Array): boolean {
  const magic = 'SQLite format 3\u0000';
  if (bytes.length < magic.length) return false;
  for (let index = 0; index < magic.length; index++) {
    if (bytes[index] !== magic.charCodeAt(index)) return false;
  }
  return true;
}

/** `\0asm`, the 4-byte WebAssembly module header. */
export function hasWasmMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d
  );
}

const SNAPSHOT_CONTENT_TYPES: Readonly<Record<string, true>> = {
  'application/octet-stream': true,
  'application/vnd.sqlite3': true,
  'application/x-sqlite3': true,
  'application/sqlite': true,
  'application/sqlite3': true,
  'application/x-sqlite': true,
  'binary/octet-stream': true,
};

/** A media type a static host may honestly use for the SQLite snapshot. */
export function isPlausibleSnapshotContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  return SNAPSHOT_CONTENT_TYPES[value.split(';')[0].trim().toLowerCase()] === true;
}

/** A media type a static host may honestly use for the WASM module. */
export function isPlausibleWasmContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  const type = value.split(';')[0].trim().toLowerCase();
  return type === 'application/wasm' || type === 'application/octet-stream';
}

const JAVASCRIPT_CONTENT_TYPES: Readonly<Record<string, true>> = {
  'application/javascript': true,
  'text/javascript': true,
};

/** A media type a static host may honestly use for a JavaScript asset. */
export function isPlausibleJavaScriptContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  return JAVASCRIPT_CONTENT_TYPES[value.split(';')[0].trim().toLowerCase()] === true;
}

/**
 * Return the first reference found across served texts, or throw loudly so
 * discovery failures never turn into skipped assertions.
 */
export function requireReference(
  name: string,
  finder: (text: string) => string | undefined,
  texts: readonly string[],
): string {
  for (const text of texts) {
    const found = finder(text);
    if (found !== undefined) return found;
  }
  throw new DeployedCheckError(`no ${name} reference found in the served HTML/JS`);
}

/**
 * Extract the stored note title base from a preview panel title by stripping
 * any trailing truncation marker emitted at `PREVIEW_TITLE_LIMIT` and any
 * `" (<aliases>)"` suffix.
 */
export function previewTitleBase(panelTitle: string): string {
  const truncated =
    panelTitle.length === PREVIEW_TITLE_LIMIT && panelTitle.endsWith(PREVIEW_TRUNCATION_MARKER);
  const text = truncated ? panelTitle.slice(0, -1) : panelTitle;
  const aliasGroup = text.indexOf(' (');
  return (aliasGroup === -1 ? text : text.slice(0, aliasGroup)).trim();
}

/** Parsed command line. `origin` is normalized to a bare `scheme://host[:port]`. */
export interface DeployedCheckArguments {
  origin: string;
  timeoutMs: number;
  browser: boolean;
}

/** Parse `--origin` (required), `--timeout` (milliseconds), and `--browser`. */
export function parseArguments(argv: readonly string[]): DeployedCheckArguments {
  let origin: string | undefined;
  let timeoutMs = 15_000;
  let browser = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--origin') {
      origin = argv[++index];
    } else if (argument.startsWith('--origin=')) {
      origin = argument.slice('--origin='.length);
    } else if (argument === '--timeout') {
      timeoutMs = Number(argv[++index]);
    } else if (argument.startsWith('--timeout=')) {
      timeoutMs = Number(argument.slice('--timeout='.length));
    } else if (argument === '--browser') {
      browser = true;
    } else {
      throw new DeployedCheckError(`unknown argument: ${argument}`);
    }
  }
  if (origin === undefined || origin === '') {
    throw new DeployedCheckError('--origin is required, e.g. --origin https://example.org/');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new DeployedCheckError(`--timeout must be a positive number of milliseconds, got ${String(timeoutMs)}`);
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new DeployedCheckError(`--origin is not a URL: ${origin}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DeployedCheckError(`--origin must be http or https, got ${url.protocol}`);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new DeployedCheckError(`--origin must be a bare origin with no path, query, or fragment: ${origin}`);
  }
  return { origin: url.origin, timeoutMs, browser };
}
