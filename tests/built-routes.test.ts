/**
 * Built route inventory, redirect map, internal links, and authored page
 * disclosure boundaries in `dist/`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { entries, getEntry } from '../src/lib/content.ts';
import { readArtifact } from '../src/lib/artifact-source.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import { SCHEMA_VERSION } from '../src/lib/schema.ts';
import { NAV_LANGUAGE, translate } from '../src/lib/translations.ts';
import { snapshotNotes } from './support/snapshot.ts';
import {
  REDIRECT_RULES,
  SITE_MAP,
  collectionFacets,
  isRouteKey,
  noteRoute,
  noteSlugFromPath,
  renderRedirects,
  tagFacets,
} from '../src/lib/routes.ts';
import {
  DIST,
  ROUTES,
  asRendered,
  exists,
  expectedRoutes,
  internalLinks,
  pageFor,
  readRouteHtml,
} from './support/built-routes.ts';

function mainOf(route: string): string {
  const html = readFileSync(new URL(route, DIST), 'utf8');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  assert.ok(main, `${route}: has no main landmark to read`);
  return main[1]!;
}

test('the build emits exactly the expected route set, with no extras', () => {
  assert.deepEqual(ROUTES, expectedRoutes());
});

test('every published note is served from its canonical route', () => {
  for (const entry of entries) {
    assert.ok(ROUTES.includes(noteRoute(entry.slug)), `note "${entry.slug}" is not at its canonical route`);
  }
});

test('no note is served from a path other than its canonical route', () => {
  for (const entry of entries) {
    assert.ok(!ROUTES.includes(`/${entry.slug}/`), `note "${entry.slug}" is served at a second path`);
  }
});

test('a static 404 is emitted for the host to serve', () => {
  assert.ok(exists(new URL('404.html', DIST)), 'dist/404.html is missing');
});

test('the served snapshot describes the corpus the site was built from', () => {
  const notes = snapshotNotes(fileURLToPath(DIST));
  assert.ok(notes.length > 0, 'the served snapshot carries no note, so it was not measured');
  const served = new Map(notes.map((note) => [note.slug, note]));
  assert.equal(
    served.size,
    entries.length,
    'dist/data/site.<digest>.sqlite describes a different corpus than the artifact this site was built from',
  );
  for (const entry of entries) {
    assert.deepEqual(
      served.get(entry.slug),
      {
        slug: entry.slug,
        title: entry.title,
        excerpt: entry.excerpt,
        language: entry.language ?? NAV_LANGUAGE,
        aliases: entry.aliases ?? [],
      },
      `the served snapshot does not describe "${entry.slug}" as the artifact this site was built from`,
    );
  }
});

test('no public route contains a character outside the slug vocabulary', () => {
  const segments = new Set(
    ROUTES.flatMap((route) => route.replace(/\.html$/, '').split('/')).filter((part) => part !== ''),
  );
  assert.ok(segments.size > 0, 'no route segment was inspected');
  for (const segment of segments) {
    assert.ok(isRouteKey(segment), `built route segment "${segment}" is not an addressable public route segment`);
  }
});

test('no public route segment carries a character that breaks a URL', () => {
  // oxlint-disable-next-line no-useless-escape
  const FORBIDDEN = /[\s?#\[\]@!$&'()*+,;=%\\<>"^`{|}]/;
  for (const route of ROUTES) {
    assert.doesNotMatch(route, FORBIDDEN, `built route "${route}" carries a URL-unsafe character`);
    assert.equal(
      new URL(route, 'https://example.invalid').pathname,
      encodeURI(route),
      `built route "${route}" is not stable under URL normalization`,
    );
  }
});

test('the emitted redirect map matches the route model exactly', () => {
  const file = new URL('_redirects', DIST);
  assert.ok(exists(file), 'dist/_redirects is missing — the build step did not run');
  const content = `sha256:${createHash('sha256').update(readArtifact()).digest('hex')}`;
  assert.equal(
    readFileSync(file, 'utf8'),
    renderRedirects(REDIRECT_RULES, { schema: SCHEMA_VERSION, content }),
  );
});

test('every redirect target is a route the build actually emitted', () => {
  for (const rule of REDIRECT_RULES) {
    assert.ok(ROUTES.includes(rule.to), `redirect ${rule.from} points at ${rule.to}, which was not built`);
    assert.ok(!ROUTES.includes(rule.from), `redirect source ${rule.from} is also a live page`);
  }
});

test('every internal link resolves to a built route', () => {
  const assets = new Set(['/favicon.svg', '/favicon.ico', '/robots.txt']);
  const links = internalLinks();
  assert.ok(links.length > 0, 'the build emitted no internal links to check');
  for (const { file, href } of links) {
    const [path] = href.split('#') as [string];
    if (path === '' || assets.has(path)) continue;
    assert.ok(ROUTES.includes(path), `${file}: link to "${href}" resolves to no built route`);
  }
});

test('no in-content link points at a bare /<slug>/ path', () => {
  const bare = new Set(entries.map((entry) => `/${entry.slug}/`));
  for (const { file, href } of internalLinks()) {
    const [path] = href.split('#') as [string];
    assert.ok(!bare.has(path), `${file}: link to "${href}" skips the /notes/ segment`);
  }
});

test('the note page wires the renderer to the canonical route', async () => {
  const published = entries[0];
  assert.ok(published, 'the artifact has no entry to check the mapping against');
  const { html } = await renderMarkdown(
    `[a](/${published.slug}/) [b](/${published.slug}/#section) [c](/no-such-note/)\n`,
    { routeForSlug: (slug) => (getEntry(slug) ? noteRoute(slug) : undefined) },
  );
  assert.ok(html.includes(`href="${noteRoute(published.slug)}"`), `not rewritten: ${html}`);
  assert.ok(html.includes(`href="${noteRoute(published.slug)}#section"`), `fragment lost: ${html}`);
  assert.ok(html.includes('href="/no-such-note/"'), `an unpublished slug was rewritten: ${html}`);
});

test('every page links every fixed route, so no route is an orphan', () => {
  const byFile = new Map<string, Set<string>>();
  for (const { file, href } of internalLinks()) {
    const [path] = href.split('#') as [string];
    (byFile.get(file) ?? byFile.set(file, new Set()).get(file)!).add(path === '' ? '/' : path);
  }
  assert.ok(byFile.size > 0, 'no page was inspected');
  for (const [file, hrefs] of byFile) {
    for (const item of SITE_MAP) {
      assert.ok(hrefs.has(item.href), `${file}: does not link "${item.href}" (${item.label})`);
    }
  }
});

test('the tag and collection indexes render an honest empty state, never a 404', () => {
  const nav = translate(NAV_LANGUAGE);
  const cases = [
    { route: 'tags', marker: nav.tagsEmpty, facets: tagFacets(entries) },
    { route: 'collections', marker: nav.collectionsEmpty, facets: collectionFacets(entries) },
  ] as const;

  for (const { route, marker, facets } of cases) {
    const html = readFileSync(new URL(`${route}/index.html`, DIST), 'utf8');
    if (facets.length === 0) {
      assert.ok(html.includes(asRendered(marker)), `/${route}/ does not explain that it lists none`);
      assert.doesNotMatch(html, /class="facet-list"/, `/${route}/ rendered a list with no facets`);
    } else {
      assert.match(html, /class="facet-list"/, `/${route}/ has facets but rendered no list`);
      for (const facet of facets) {
        assert.ok(html.includes(asRendered(facet.label)), `/${route}/ omits the facet "${facet.label}"`);
      }
    }
  }
});

test('the about and privacy pages state the publication and tracking boundary', () => {
  const about = mainOf('about/index.html').toLowerCase();
  const privacy = mainOf('privacy/index.html').toLowerCase();

  for (const claim of ['publication is the default', 'explicitly excluded', 'not published', 'static file']) {
    assert.ok(about.includes(claim), `/about/ does not state "${claim}"`);
  }
  for (const [route, main, stale] of [
    ['about', about, ['approval list', 'approved for publication']],
    ['privacy', privacy, ['approved for publication']],
  ] as const) {
    for (const phrase of stale) {
      assert.ok(
        !main.includes(phrase),
        `/${route}/ claims "${phrase}", but this tool publishes by default and excludes explicitly`,
      );
    }
  }
  for (const claim of ['no analytics on this site', 'no comments', 'no third-party tracking', 'sets no cookies']) {
    assert.ok(privacy.includes(claim), `/privacy/ does not state "${claim}"`);
  }
});

test('no page this repository authors describes how the private source is organized', () => {
  const forbidden: readonly [RegExp, string][] = [
    [/\bfolders?\b/i, 'a folder layout'],
    [/\bsubfolder/i, 'a folder layout'],
    [/\bdirector(?:y|ies)\b/i, 'a directory layout'],
    [/frontmatter/i, 'frontmatter fields'],
    [/publication manifest|allowlist file/i, 'the manifest mechanics'],
    [/javascript:/i, 'a javascript: URL'],
    [/(?<![A-Za-z])[A-Za-z]:[\\/]/, 'an absolute local path'],
    [/\.(?:md|canvas)\b/i, 'a source filename'],
  ];

  const authored = ROUTES.filter((route) => noteSlugFromPath(route) === undefined);
  assert.ok(authored.length > 0, 'no authored page was inspected');
  assert.ok(
    authored.length < ROUTES.length || entries.length === 0,
    'every route looked authored — the note filter is not working',
  );

  for (const route of authored) {
    const page = pageFor(route);
    const html = readRouteHtml(route);
    for (const [pattern, what] of forbidden) {
      assert.doesNotMatch(html, pattern, `${page}: discloses ${what} (${pattern})`);
    }
  }
});
