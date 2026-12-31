/**
 * Readers over one built HTML page or fragment. Deliberately free of `dist/`, so
 * a suite that builds its own corpus can import them.
 */

import assert from 'node:assert/strict';

/** Label as Astro escapes it in element text. */
export function asRendered(label: string): string {
  return label.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Value as Astro escapes it inside an HTML attribute. */
export function asInAttribute(value: string): string {
  return asRendered(value).replaceAll('"', '&quot;');
}

/** Read `<html lang="...">` from a built page. */
export function declaredLanguage(html: string): string {
  const lang = /<html lang="([^"]+)"/.exec(html)?.[1];
  assert.ok(lang !== undefined, 'the page declares no language at all');
  return lang;
}

/** Extract one relationship `<aside>` by `aria-labelledby` prefix (`outgoing`, `backlinks`, `related`). */
export function relationSection(html: string, name: string): string | undefined {
  return new RegExp(`<aside class="relations" aria-labelledby="${name}-title">[\\s\\S]*?</aside>`).exec(html)?.[0];
}

/** One graph region by `aria-labelledby` prefix (`note-graph`, `site-graph`). */
export function graphSection(html: string, region: string): string | undefined {
  return new RegExp(
    `<section class="graph-region"[^>]*aria-labelledby="${region}-title"[^>]*>[\\s\\S]*?</section>`,
  ).exec(html)?.[0];
}

/** Note slugs linked in an HTML fragment, in document order. */
export function linkedSlugs(html: string): string[] {
  return [...html.matchAll(/href="\/notes\/([^/"]+)\//g)].map(([, slug]) => slug!);
}
