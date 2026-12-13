/**
 * Shared corpus-derived query, Pagefind index inspection, and browser search
 * dialog helpers for `tests/search*.test.ts`.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, relative, sep } from 'node:path';
import assert from 'node:assert/strict';
import type { ConsoleMessage, Page } from 'playwright';

import { otherLanguages } from '../../src/scripts/search-dialog.ts';
import { MESSAGE_DATASET, translate, type Translation } from '../../src/lib/translations.ts';
import { DIST_DIR, useDistBrowser, type DistBrowserHarness } from './dist-browser.ts';
import { snapshotNotes } from './snapshot.ts';

export const BUNDLE_PATH_SEGMENT = '/pagefind/';

export interface IndexedFragment {
  content: string;
  meta?: Record<string, unknown>;
}

export interface PagefindEntry {
  languages?: Record<string, { hash?: string; wasm?: string | null; page_count?: number }>;
}

export interface SearchInterference {
  failPath?: string;
  exact?: boolean;
  slowPath?: string;
  delayMs?: number;
}

const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' });

export function searchableTerms(text: string): string[] {
  return [...WORD_SEGMENTER.segment(text)]
    .filter((part) => part.isWordLike)
    .map((part) => part.segment)
    .filter((term) => [...term].length <= 32)
    .sort((a, b) => [...b].length - [...a].length);
}

export function indexedFragments(): IndexedFragment[] {
  const pending = [join(DIST_DIR, 'pagefind')];
  const fragments: string[] = [];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) pending.push(path);
      else if (path.endsWith('.pf_fragment')) fragments.push(path);
    }
  }
  assert.ok(fragments.length > 0, 'Pagefind wrote no fragment from which to derive a search query');
  return fragments.map((path) => {
    const decoded = gunzipSync(readFileSync(path)).toString('utf8');
    const objectStart = decoded.indexOf('{');
    assert.ok(objectStart >= 0, `${path}: Pagefind fragment contains no JSON object`);
    return JSON.parse(decoded.slice(objectStart)) as IndexedFragment;
  });
}

let cachedCorpus:
  | {
      readonly projection: ReturnType<typeof snapshotNotes>;
      readonly fragments: IndexedFragment[];
      readonly fragmentText: string;
    }
  | undefined;

export function searchCorpus() {
  if (cachedCorpus === undefined) {
    const projection = snapshotNotes(DIST_DIR);
    const fragments = indexedFragments();
    cachedCorpus = {
      projection,
      fragments,
      fragmentText: fragments.map((fragment) => fragment.content).join('\n'),
    };
  }
  return cachedCorpus;
}

export function queryForLanguage(language?: string): string {
  const { projection, fragmentText } = searchCorpus();
  assert.ok(projection.length > 0, 'the built corpus has no entry from which to derive a search query');
  for (const entry of projection) {
    const page = readFileSync(join(DIST_DIR, 'notes', entry.slug, 'index.html'), 'utf8');
    const pageLanguage = /<html lang="([^"]+)"/.exec(page)?.[1]?.toLowerCase();
    if (language !== undefined && pageLanguage !== language.toLowerCase()) continue;
    const query = searchableTerms(`${entry.title} ${entry.excerpt}`).find((term) =>
      fragmentText.includes(term),
    );
    if (query === undefined) continue;
    assert.ok(page.includes(query), `derived query ${JSON.stringify(query)} is absent from its built note`);
    return query;
  }
  throw new Error(
    language === undefined
      ? 'no indexed title or excerpt contains a corpus-derived search term'
      : `no indexed ${JSON.stringify(language)} note contains a corpus-derived search term`,
  );
}

export function builtHtmlFiles(): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      if (name === 'pagefind') continue;
      const child = join(directory, name);
      if (statSync(child).isDirectory()) walk(child);
      else if (name === 'index.html') found.push(child);
    }
  };
  try {
    walk(DIST_DIR);
  } catch {
    return [];
  }
  return found;
}

export function routeOfHtmlFile(file: string): string {
  return `/${relative(DIST_DIR, file).replaceAll(sep, '/').replace(/index\.html$/, '')}`;
}

export function readPagefindEntry(): PagefindEntry {
  return JSON.parse(readFileSync(join(DIST_DIR, 'pagefind', 'pagefind-entry.json'), 'utf8')) as PagefindEntry;
}

export function homeLanguage(): string {
  return (/<html lang="([^"]+)"/.exec(readFileSync(join(DIST_DIR, 'index.html'), 'utf8'))?.[1] ?? '').toLowerCase();
}

export function primaryIndexPartition(): {
  entry: PagefindEntry;
  homeLang: string;
  merged: string[];
  primaryName: string;
  primary: { hash?: string; wasm?: string | null; page_count?: number };
} {
  const entry = readPagefindEntry();
  const languages = Object.entries(entry.languages ?? {});
  assert.ok(languages.length > 0, 'the build produced no search index');
  const homeLang = homeLanguage();
  const merged = otherLanguages({ languages: entry.languages }, homeLang);
  const mergedSet = new Set(merged);
  const primaryEntry = languages.find(([name]) => !mergedSet.has(name));
  assert.ok(primaryEntry !== undefined, `no index partition serves a "${homeLang}" page`);
  return { entry, homeLang, merged, primaryName: primaryEntry[0], primary: primaryEntry[1] };
}

export function anyNoteRoute(): string {
  const notes = readdirSync(join(DIST_DIR, 'notes'));
  assert.ok(notes.length > 0, 'the build produced no note pages');
  return `/notes/${notes[0]}/`;
}

export function collectPageFailures(page: Page): string[] {
  const failures: string[] = [];
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() === 'error') failures.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error: Error) => failures.push(`uncaught: ${error.message}`));
  return failures;
}

const SEARCH_STATE_KEY = {
  idle: 'searchIdle',
  loading: 'searchLoading',
  empty: 'searchEmpty',
  failed: 'searchFailed',
} as const satisfies Record<keyof typeof MESSAGE_DATASET, keyof Translation>;

export async function statusMessage(
  page: Page,
  state: keyof typeof SEARCH_STATE_KEY,
): Promise<string> {
  const language = await page.getAttribute('html', 'lang');
  assert.ok(language !== null && language !== '', 'the page declares no lang, so no chrome language can be resolved');
  const sentence = translate(language)[SEARCH_STATE_KEY[state]];
  assert.ok(sentence !== '', `the "${language}" locale has no ${state} sentence for the dialog to announce`);
  return sentence;
}

export async function waitStatusEquals(page: Page, expected: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    (sentence) => document.querySelector('#search-status')?.textContent === sentence,
    expected,
    { timeout },
  );
}

export async function waitStatusNot(page: Page, rejected: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    (sentence) => {
      const text = document.querySelector('#search-status')?.textContent ?? '';
      return text !== '' && text !== sentence;
    },
    rejected,
    { timeout },
  );
}

export async function openSearch(page: Page): Promise<void> {
  const loading = await statusMessage(page, 'loading');
  await page.click('#search-toggle');
  await page.waitForFunction(
    (sentence) => {
      const status = document.querySelector('#search-status');
      return status !== null && status.textContent !== sentence;
    },
    loading,
    { timeout: 20_000 },
  );
}

export interface SearchBrowserHarness extends DistBrowserHarness {
  setInterference(next: SearchInterference): void;
  withInterference<T>(next: SearchInterference, body: () => Promise<T>): Promise<T>;
}

/**
 * Browser + loopback `dist/` harness with mutable per-test request interference
 * (503 outages and artificial latency) for search runtime & resilience tests.
 */
export function useSearchBrowser(): SearchBrowserHarness {
  let interference: SearchInterference = {};
  const base = useDistBrowser(async (pathname, _request, response, headers) => {
    const { failPath, exact = false, slowPath, delayMs = 0 } = interference;
    if (failPath !== undefined && (exact ? pathname === failPath : pathname.includes(failPath))) {
      response.writeHead(503, headers);
      response.end('unavailable');
      return true;
    }
    if (slowPath !== undefined && pathname.includes(slowPath) && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return false;
  });

  return {
    get origin() {
      return base.origin;
    },
    get routes() {
      return base.routes;
    },
    requireBrowser: base.requireBrowser,
    visit: base.visit,
    withContext: base.withContext,
    setInterference(next: SearchInterference) {
      interference = next;
    },
    async withInterference<T>(next: SearchInterference, body: () => Promise<T>): Promise<T> {
      interference = next;
      try {
        return await body();
      } finally {
        interference = {};
      }
    },
  };
}
