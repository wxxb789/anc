/**
 * Shared helpers for assertions over built HTML pages in `dist/`.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import type { TestContext } from 'vitest';

import {
  entries,
  tagFacets as authoritativeTagFacets,
} from '../../src/lib/content.ts';
import { NAV_LANGUAGE, translate, type Translation } from '../../src/lib/translations.ts';
import {
  FIXED_ROUTES,
  WITHHELD_ROUTE,
  collectionFacets,
  collectionRoute,
  noteRoute,
  pageCount,
  pageRoute,
  tagFacets,
  tagRoute,
} from '../../src/lib/routes.ts';

export const DIST = new URL('../../dist/', import.meta.url);

export function exists(url: URL): boolean {
  try {
    statSync(url);
    return true;
  } catch {
    return false;
  }
}

/** Every continuation page a bounded listing of `total` notes emits. */
export function continuations(base: string, total: number): string[] {
  return Array.from({ length: pageCount(total) - 1 }, (_, index) => pageRoute(base, index + 2));
}

/** Every route `dist/` serves (excluding `pagefind/`), as browser paths. */
export function builtRoutes(): string[] {
  const found: string[] = [];
  const walk = (dir: URL, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === 'pagefind') continue;
      const child = new URL(name, dir);
      if (statSync(child).isDirectory()) walk(new URL(`${name}/`, dir), `${prefix}${name}/`);
      else if (name === 'index.html') found.push(prefix === '' ? '/' : `/${prefix}`);
      else if (name.endsWith('.html')) found.push(`/${prefix}${name}`);
    }
  };
  if (!exists(DIST)) assert.fail('dist/ is missing — run `pnpm run build` before `pnpm test`');
  walk(DIST, '');
  return found.sort();
}

/** The exact route set the artifact predicts. */
export function expectedRoutes(): string[] {
  return [
    ...FIXED_ROUTES,
    '/404.html',
    WITHHELD_ROUTE,
    ...entries.map((entry) => noteRoute(entry.slug)),
    ...authoritativeTagFacets().map((facet) => tagRoute(facet.key)),
    ...collectionFacets(entries).map((facet) => collectionRoute(facet.key)),
    ...continuations('/', entries.length),
    ...continuations('/recent/', entries.length),
    ...authoritativeTagFacets().flatMap((facet) => continuations(tagRoute(facet.key), facet.entries.length)),
    ...collectionFacets(entries).flatMap((facet) => continuations(collectionRoute(facet.key), facet.entries.length)),
  ].sort();
}

export const ROUTES = builtRoutes();

/** Relative path under `dist/` for a route. */
export function pageFor(route: string): string {
  return route.endsWith('.html') ? route.slice(1) : `${route.slice(1)}index.html`;
}

/** Read a built route's HTML from `dist/`. */
export function readRouteHtml(route: string): string {
  return readFileSync(new URL(pageFor(route), DIST), 'utf8');
}

/** Read a built note page's HTML from `dist/`. */
export function readNoteHtml(slug: string): string {
  return readFileSync(new URL(`notes/${slug}/index.html`, DIST), 'utf8');
}

/** Read all `<script src="...">` bundles referenced across built routes. */
export function shippedScripts(): { route: string; source: string; code: string }[] {
  const seen: { route: string; source: string; code: string }[] = [];
  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    for (const [, source] of html.matchAll(/<script\b[^>]*\ssrc="([^"]*)"/gi)) {
      const file = new URL(source!.slice(1), DIST);
      if (!exists(file)) continue;
      seen.push({ route, source: source!, code: readFileSync(file, 'utf8') });
    }
  }
  return seen;
}

/** Every same-origin `<a href>` in built HTML pages, with its file path. */
export function internalLinks(): { file: string; href: string }[] {
  const links: { file: string; href: string }[] = [];
  const walk = (dir: URL): void => {
    for (const name of readdirSync(dir)) {
      if (name === 'pagefind') continue;
      const child = new URL(name, dir);
      if (statSync(child).isDirectory()) walk(new URL(`${name}/`, dir));
      else if (name.endsWith('.html')) {
        const file = fileURLToPath(child);
        for (const [, href] of readFileSync(file, 'utf8').matchAll(/<a\b[^>]*\shref="([^"]*)"/gi)) {
          if (href!.startsWith('/') && !href!.startsWith('//')) links.push({ file, href: href! });
        }
      }
    }
  };
  walk(DIST);
  return links;
}

/** Label as Astro escapes it in element text. */
export function asRendered(label: string): string {
  return label.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Value as Astro escapes it inside an HTML attribute. */
export function asInAttribute(value: string): string {
  return asRendered(value).replaceAll('"', '&quot;');
}

/** Every built note page as `{ slug, html }`, failing loudly on an empty corpus. */
export function notePages(): { slug: string; html: string }[] {
  assert.ok(entries.length > 0, 'the artifact has no notes, so no page anatomy can be checked');
  return entries.map((entry) => ({ slug: entry.slug, html: readNoteHtml(entry.slug) }));
}

/** Extract one relationship `<aside>` by `aria-labelledby` prefix (`outgoing`, `backlinks`, `related`). */
export function relationSection(html: string, name: string): string | undefined {
  return new RegExp(`<aside class="relations" aria-labelledby="${name}-title">[\\s\\S]*?</aside>`).exec(html)?.[0];
}

/** Note slugs linked in an HTML fragment, in document order. */
export function linkedSlugs(html: string): string[] {
  return [...html.matchAll(/href="\/notes\/([^/"]+)\//g)].map(([, slug]) => slug!);
}

/** Note slugs from `<article class="note-card">` entries, in document order. */
export function cardSlugs(html: string): string[] {
  return [...html.matchAll(/<article class="note-card">[\s\S]*?href="\/notes\/([^/"]+)\//g)].map(
    ([, slug]) => slug!,
  );
}

export const MULTI_ENTRY =
  entries.length > 1 &&
  tagFacets(entries).length > 1 &&
  collectionFacets(entries).length > 1 &&
  entries.some((entry) => entry.backlinks.length > 1);

export function requireMultiEntry(context: TestContext): void {
  context.skip(!MULTI_ENTRY, 'corpus has one entry — run `pnpm run build:fixture`');
}

export function requireBilingual(context: TestContext): void {
  const languages = new Set(entries.map((entry) => entry.language ?? NAV_LANGUAGE));
  context.skip(
    languages.size < 2,
    `the corpus declares ${languages.size} language — run \`pnpm run build:fixture\` for the bilingual gate`,
  );
}

/** Extract the collection explorer `<nav>`, or `undefined` when omitted. */
export function explorer(html: string): string | undefined {
  return /<nav class="explorer"[\s\S]*?<\/nav>/.exec(html)?.[0];
}

/** Every note slug linked inside the explorer rail, in document order. */
export function explorerSlugs(rail: string): string[] {
  return [...rail.matchAll(/<li><a href="\/notes\/([^/"]+)\//g)].map(([, slug]) => slug!);
}

/** Read `<html lang="...">` from a built page. */
export function declaredLanguage(html: string): string {
  const lang = /<html lang="([^"]+)"/.exec(html)?.[1];
  assert.ok(lang !== undefined, 'the page declares no language at all');
  return lang;
}

/** Return the opposite locale (`zh*` <-> `en`) for negative cross-locale assertions. */
export function otherLocale(language: string): Translation {
  return translate(language.toLowerCase().startsWith('zh') ? 'en' : 'zh-CN');
}
