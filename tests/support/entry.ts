/** Hand-authored `ContentEntry` corpora. */

import type { ContentEntry } from '../../src/lib/schema.ts';

export function contentEntry(slug: string, overrides: Partial<ContentEntry> = {}): ContentEntry {
  return {
    slug,
    title: slug,
    excerpt: '',
    markdown: `# ${slug}\n`,
    outgoing: [],
    backlinks: [],
    ...overrides,
  };
}

/** Derive `backlinks` as the exact inverse of `outgoing`, as the exporter does. */
export function withBacklinks(entries: readonly ContentEntry[]): ContentEntry[] {
  return entries.map((item) => ({
    ...item,
    backlinks: entries
      .filter((other) => other.outgoing.includes(item.slug))
      .map((other) => other.slug)
      .sort(),
  }));
}

export function lookupIn(entries: readonly ContentEntry[]): (slug: string) => ContentEntry | undefined {
  const bySlug = new Map(entries.map((item) => [item.slug, item]));
  return (slug) => bySlug.get(slug);
}
