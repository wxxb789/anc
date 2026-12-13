/**
 * Built note-page anatomy, multi-entry listing surfaces, and the server-rendered
 * collection explorer rail.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { entries, getEntry, publishedAssets, tagRouteForLabel } from '../src/lib/content.ts';
import { GROUP_WINDOW } from '../src/lib/collection-navigation.ts';
import { renderMarkdown, TOC_MIN_HEADINGS } from '../src/lib/markdown.ts';
import { NAV_LANGUAGE, translate } from '../src/lib/translations.ts';
import {
  RELATED_LIMIT,
  collectionNeighbours,
  hasTagPeer,
  relatedNotes,
} from '../src/lib/relations.ts';
import {
  collectionFacets,
  collectionRoute,
  noteRoute,
  noteSlugFromPath,
  noteTimestamp,
  recentFirst,
  tagFacets,
  tagRoute,
} from '../src/lib/routes.ts';
import {
  ROUTES,
  asRendered,
  cardSlugs,
  continuations,
  declaredLanguage,
  explorer,
  explorerSlugs,
  linkedSlugs,
  notePages,
  pageFor,
  readNoteHtml,
  readRouteHtml,
  relationSection,
  requireMultiEntry,
  shippedScripts,
} from './support/built-routes.ts';

// --- Page anatomy -------------------------------------------------------------

test('every note page carries the anatomy this ticket owns', () => {
  for (const { slug, html } of notePages()) {
    const t = translate(declaredLanguage(html));
    assert.ok(
      html.includes(`<nav class="breadcrumbs" aria-label="${t.breadcrumbLabel}">`),
      `${slug}: no breadcrumbs named in this page's own language`,
    );
    assert.match(html, /<h1 class="note-title">/, `${slug}: no page title`);
    assert.match(html, /<article class="prose" data-pagefind-body(?:\s[^>]*)?>/, `${slug}: no article body`);
    assert.match(html, /<footer class="note-footer">/, `${slug}: no provenance footer`);

    const canonical = /<p class="note-canonical">([^<]*)<\/p>/.exec(html)?.[1];
    assert.ok(canonical !== undefined, `${slug}: the footer has no canonical URL line`);
    assert.ok(
      new RegExp(String.raw`https?://[^\s<]+${noteRoute(slug)}(?:\s|$)`).test(canonical),
      `${slug}: the canonical line "${canonical}" does not carry this note's absolute URL`,
    );
  }
});

test('every note page carries all three relationship sections', () => {
  for (const { slug, html } of notePages()) {
    for (const name of ['outgoing', 'backlinks', 'related']) {
      const section = relationSection(html, name);
      assert.ok(section, `${slug}: no "${name}" section`);
      assert.match(section, /<h2 id="[^"]+-title">/, `${slug}: the "${name}" section has no heading`);
      const populated = /<ul class="relations-list">/.test(section);
      const empty = /<p class="empty-state">/.test(section);
      assert.ok(
        populated !== empty,
        `${slug}: the "${name}" section renders ${populated ? 'both a list and' : 'neither a list nor'} an empty state`,
      );
    }
  }
});

test('the outgoing and backlink sections match the artifact edges exactly', () => {
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    for (const [name, expected] of [
      ['outgoing', entry.outgoing],
      ['backlinks', entry.backlinks],
    ] as const) {
      assert.deepEqual(
        linkedSlugs(relationSection(html, name)!).sort(),
        [...expected].sort(),
        `${slug}: the "${name}" section is not the artifact's edge set`,
      );
    }
  }
});

test('relationship links carry the destination title, and edge lists are in title order', () => {
  let orderedLists = 0;
  for (const { slug, html } of notePages()) {
    for (const name of ['outgoing', 'backlinks', 'related']) {
      const section = relationSection(html, name)!;
      const titles: string[] = [];
      for (const [, target, title] of section.matchAll(/href="\/notes\/([^/"]+)\/">([^<]*)<\/a>/g)) {
        const destination = getEntry(target!);
        assert.ok(destination, `${slug}: the "${name}" section links "${target}", which is not published`);
        assert.equal(title, asRendered(destination.title), `${slug}: "${target}" is not linked by its title`);
        titles.push(destination.title);
      }
      if (name === 'related') continue;
      assert.deepEqual(titles, [...titles].sort(), `${slug}: the "${name}" section is not in title order`);
      if (titles.length > 1) orderedLists += 1;
    }
  }
  if (entries.some((entry) => entry.outgoing.length > 1 || entry.backlinks.length > 1)) {
    assert.ok(orderedLists > 0, 'the corpus has a multi-edge list but none was checked for order');
  }
});

test('the note title is rendered once, above the article', () => {
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const headings = [...html.matchAll(/<h1\b[^>]*>/g)];
    assert.equal(headings.length, 1, `${slug}: has ${headings.length} h1 elements, not 1`);
    assert.match(headings[0]![0], /class="note-title"/, `${slug}: the h1 is not the page title`);

    const article = /<article\b[^>]*>([\s\S]*?)<\/article>/.exec(html);
    assert.ok(article, `${slug}: has no article`);
    assert.doesNotMatch(article[1]!, /<h1\b/, `${slug}: the article body still carries an h1`);
    assert.ok(
      html.includes(`<h1 class="note-title">${asRendered(entry.title)}</h1>`),
      `${slug}: the page title is not the artifact's title`,
    );
  }
});

test('the breadcrumb trail is public routes and the page title, in order', () => {
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const trail = /<nav class="breadcrumbs"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
    assert.ok(trail, `${slug}: no breadcrumb nav`);

    const items = [...trail[1]!.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(([, item]) => item!);
    const expectedDepth = entry.collection === undefined ? 3 : 4;
    assert.equal(items.length, expectedDepth, `${slug}: trail is ${items.length} deep, expected ${expectedDepth}`);

    for (const item of items.slice(0, -1)) {
      const href = /href="([^"]*)"/.exec(item)?.[1];
      assert.ok(href, `${slug}: a breadcrumb before the last is not a link: ${item}`);
      assert.ok(ROUTES.includes(href.split('#')[0]!), `${slug}: breadcrumb links "${href}", which is not a built route`);
    }

    const last = items.at(-1)!;
    assert.doesNotMatch(last, /<a\b/, `${slug}: the current page is linked to itself`);
    assert.match(last, /aria-current="page"/, `${slug}: the current page is not marked`);
    assert.ok(last.includes(asRendered(entry.title)), `${slug}: the last crumb is not the title`);

    if (entry.collection !== undefined) {
      assert.ok(
        items[2]!.includes(`href="${collectionRoute(entry.collection)}"`),
        `${slug}: the collection crumb does not link the collection route`,
      );
    }
  }
});

test('note metadata renders every field the artifact carries, and no other', () => {
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const meta = /<dl class="note-meta">([\s\S]*?)<\/dl>/.exec(html)?.[1];
    const t = translate(declaredLanguage(html));
    const expected = [
      [t.metaPublished, entry.created],
      [t.metaUpdated, entry.updated],
      [t.metaCollection, entry.collection],
    ] as const;
    const carriesAny = expected.some(([, value]) => value !== undefined) || (entry.tags?.length ?? 0) > 0;
    assert.equal(meta !== undefined, carriesAny, `${slug}: metadata block presence does not match artifact`);
    if (meta === undefined) continue;

    for (const [label, value] of expected) {
      assert.equal(meta.includes(`<dt>${label}</dt>`), value !== undefined, `${slug}: "${label}" row mismatch`);
    }
    for (const value of [entry.created, entry.updated]) {
      if (value !== undefined) assert.ok(meta.includes(`datetime="${value}"`), `${slug}: missing <time datetime>`);
    }
    for (const tag of entry.tags ?? []) {
      assert.ok(
        meta.includes(`href="${tagRouteForLabel(tag)}"`) && meta.includes(asRendered(tag)),
        `${slug}: tag "${tag}" is not rendered as a link to its facet page`,
      );
    }
  }
});

test('the optional summary renders exactly when the artifact carries one', () => {
  let rendered = 0;
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const summary = /<p class="note-summary">([\s\S]*?)<\/p>/.exec(html);
    assert.equal(summary !== null, entry.description !== undefined, `${slug}: summary presence mismatch`);
    if (summary === null) continue;
    rendered += 1;
    assert.equal(summary[1], asRendered(entry.description!), `${slug}: summary is not artifact description`);
  }
  if (entries.some((entry) => entry.description !== undefined)) {
    assert.ok(rendered > 0, 'an entry carries a description but no page rendered a summary');
  }
});

test('the table of contents is server-rendered, nested, and complete', async () => {
  let withToc = 0;
  let nested = 0;
  const flatten = (items: readonly { id: string; children: readonly unknown[] }[]): string[] =>
    items.flatMap((item) => [
      item.id,
      ...flatten(item.children as readonly { id: string; children: readonly unknown[] }[]),
    ]);

  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const { toc } = await renderMarkdown(entry.markdown, { pageTitle: entry.title, publishedAssets });
    const rendered = /<nav class="toc"[\s\S]*?<\/nav>/.exec(html)?.[0];

    if (toc.length === 0) {
      assert.equal(rendered, undefined, `${slug}: renders a table of contents below the threshold`);
      continue;
    }
    withToc += 1;
    assert.ok(rendered, `${slug}: has ${toc.length} root headings but rendered no table of contents`);
    assert.match(rendered, /<details class="toc-details" open>/, `${slug}: collapse is not a <details>`);

    const listed = [...rendered.matchAll(/href="#([^"]+)"/g)].map(([, id]) => id!);
    assert.deepEqual(listed, flatten(toc), `${slug}: the table of contents is not the heading tree, in order`);

    if (toc.some((root) => root.children.length > 0)) {
      nested += 1;
      assert.match(
        rendered,
        /<ol class="toc-list">[\s\S]*<li>[\s\S]*<ol class="toc-list">/,
        `${slug}: has nested headings but rendered a flat list`,
      );
    }
  }
  assert.ok(withToc > 0, `no note reached ${TOC_MIN_HEADINGS} headings, so nothing was checked`);
  assert.ok(nested > 0, 'no note had a nested heading, so the nesting was never exercised');
});

test('the code stylesheet is linked only by pages that contain a code fence', async () => {
  let gated = 0;
  let highlighted = 0;
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    const { hasCode } = await renderMarkdown(entry.markdown, { pageTitle: entry.title, publishedAssets });
    const linked = /<link\b[^>]*href="\/_astro\/code\.[^"]*\.css"/.test(html);
    assert.equal(linked, hasCode, `${slug}: hasCode=${hasCode} disagrees with code stylesheet link`);

    if (/class="token[ "]/.test(html)) {
      highlighted += 1;
      assert.ok(linked, `${slug}: ships highlighted markup with no stylesheet`);
    }
    if (hasCode) gated += 1;
  }
  assert.ok(gated > 0, 'no note contains a code fence, so the gate was never exercised');
  assert.ok(highlighted > 0, 'no note ships highlighted markup, so the reader-facing half proved nothing');
  if (entries.length > 1) {
    assert.ok(gated < entries.length, 'every note contains code, so the negative case was never exercised');
  }
});

test('no page outside the note route links the code stylesheet', () => {
  for (const route of ROUTES) {
    if (noteSlugFromPath(route) !== undefined) continue;
    assert.doesNotMatch(
      readRouteHtml(route),
      /href="\/_astro\/code\.[^"]*\.css"/,
      `${pageFor(route)}: links the code stylesheet on a route that renders no code`,
    );
  }
});

// --- Multi-entry surfaces -----------------------------------------------------

test('the note grid renders one card per entry, with more than one', (context) => {
  requireMultiEntry(context);
  const visited = new Set<string>();
  let html = '';
  let cards = 0;
  for (let route = '/'; ; ) {
    assert.ok(!visited.has(route), `the home listing revisits ${route}`);
    visited.add(route);
    const page = readRouteHtml(route);
    html += page;
    cards += (page.match(/<article class="note-card">/g) ?? []).length;
    const next = /<a class="pager-next" href="([^"]+)"/.exec(page)?.[1];
    if (next === undefined) break;
    route = next;
  }
  assert.equal(cards, entries.length, 'the home listing does not carry one card per published note');
  assert.ok(cards > 1, 'a grid of one card proves nothing about a grid');
  assert.match(html, /class="note-grid"/, 'the grid container is missing');
  assert.doesNotMatch(html, /class="empty-state"/, 'a populated corpus rendered the empty state');
  for (const entry of entries) {
    assert.ok(html.includes(`href="${noteRoute(entry.slug)}"`), `the home listing omits "${entry.slug}"`);
  }
});

test('the backlinks aside renders every incoming link, and only those', (context) => {
  requireMultiEntry(context);
  const hub = [...entries].sort((a, b) => b.backlinks.length - a.backlinks.length)[0]!;
  assert.ok(hub.backlinks.length > 1, 'no entry has more than one backlink to check');
  const aside = relationSection(readNoteHtml(hub.slug), 'backlinks');
  assert.ok(aside, `${hub.slug}: has ${hub.backlinks.length} backlinks but rendered no aside`);
  assert.deepEqual(linkedSlugs(aside).sort(), [...hub.backlinks].sort(), 'the aside is not the exact backlink set');

  const orphan = entries.find((entry) => entry.backlinks.length === 0);
  assert.ok(orphan, 'the corpus has no orphan to check the empty case against');
  const orphanSection = relationSection(readNoteHtml(orphan.slug), 'backlinks');
  assert.ok(orphanSection, `${orphan.slug}: rendered no backlinks section at all`);
  assert.match(orphanSection, /class="empty-state"/, `${orphan.slug}: has no backlinks and no empty state`);
  assert.doesNotMatch(orphanSection, /href="\/notes\//, `${orphan.slug}: an empty section still links a note`);
});

test('the related list is the derivation, in the derivation s order', (context) => {
  requireMultiEntry(context);
  let withSuggestions = 0;

  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    const section = relationSection(html, 'related')!;
    const rendered = linkedSlugs(section);
    const expected = relatedNotes(entry, entries).map((note) => note.slug);
    assert.deepEqual(rendered, expected, `${entry.slug}: the related list is not the derivation`);
    assert.ok(rendered.length <= RELATED_LIMIT, `${entry.slug}: the related list is unbounded`);

    const linked = new Set([entry.slug, ...entry.outgoing, ...entry.backlinks]);
    for (const suggested of rendered) {
      assert.ok(!linked.has(suggested), `${entry.slug}: suggests "${suggested}", which is already linked`);
    }
    if (rendered.length > 0) {
      withSuggestions += 1;
      assert.ok(
        section.includes(asRendered(translate(entry.language).relatedDerivation)),
        `${entry.slug}: the related list does not state the derivation rule in its own language`,
      );
    }
    for (const other of ['outgoing', 'backlinks']) {
      assert.doesNotMatch(
        relationSection(html, other)!,
        /class="relations-derivation"/,
        `${entry.slug}: the "${other}" section claims a derivation, but its edges are authored`,
      );
    }
  }

  assert.ok(withSuggestions > 1, 'no note rendered a related list, so this gate checked nothing');
  const untagged = entries.find((entry) => (entry.tags?.length ?? 0) === 0);
  assert.ok(untagged, 'the corpus has no untagged note to check the empty related state against');
  assert.match(
    relationSection(readNoteHtml(untagged.slug), 'related')!,
    /class="empty-state"/,
    `${untagged.slug}: has no tags but rendered related suggestions`,
  );
});

test('the empty related state names the right reason, in the page own language', () => {
  let checkedEmpty = 0;
  for (const { slug, html } of notePages()) {
    const entry = getEntry(slug)!;
    if (relatedNotes(entry, entries).length > 0) continue;
    const t = translate(declaredLanguage(html));
    assert.notEqual(t.relatedAlreadyListed, t.relatedNoTagPeer, `${slug}: both empty-state reasons are identical`);
    const section = relationSection(html, 'related')!;
    const hasPeer = hasTagPeer(entry, entries);
    assert.ok(
      section.includes(hasPeer ? t.relatedAlreadyListed : t.relatedNoTagPeer),
      `${slug}: the empty related state does not give the reason the model computes`,
    );
    assert.ok(
      !section.includes(hasPeer ? t.relatedNoTagPeer : t.relatedAlreadyListed),
      `${slug}: the empty related state gives both reasons at once`,
    );
    checkedEmpty += 1;
  }
  assert.ok(checkedEmpty > 0, 'no note rendered an empty related state, so no reason was checked');
});

test('the collection pager appears exactly where there is a sequence', (context) => {
  requireMultiEntry(context);
  let withPager = 0;
  let withoutPager = 0;

  for (const entry of entries) {
    const pager = /<nav class="collection-pager"[\s\S]*?<\/nav>/.exec(readNoteHtml(entry.slug))?.[0];
    const { previous, next } = collectionNeighbours(entry, entries);
    const expected = [previous, next].filter((note) => note !== undefined);

    if (expected.length === 0) {
      assert.equal(pager, undefined, `${entry.slug}: has no collection sequence but rendered a pager`);
      withoutPager += 1;
      continue;
    }

    assert.ok(pager, `${entry.slug}: is inside a collection sequence but rendered no pager`);
    assert.match(pager, /<a\b/, `${entry.slug}: rendered an empty pager`);
    assert.deepEqual(
      linkedSlugs(pager),
      expected.map((note) => note.slug),
      `${entry.slug}: the pager does not point at its collection neighbours, in order`,
    );
    for (const note of expected) {
      assert.ok(pager.includes(`>${asRendered(note.title)}<`), `${entry.slug}: pager omits "${note.slug}" title`);
    }
    assert.match(pager, /aria-label="[^"]+"/, `${entry.slug}: the pager nav has no accessible name`);
    withPager += 1;
  }
  assert.ok(withPager > 1, 'no note rendered a pager, so this gate checked nothing');
  assert.ok(withoutPager > 0, 'every note rendered a pager, so the "where meaningful" case is untested');
});

test('every tag and collection page lists exactly its own notes', (context) => {
  requireMultiEntry(context);
  for (const [facets, route] of [
    [tagFacets(entries), tagRoute],
    [collectionFacets(entries), collectionRoute],
  ] as const) {
    assert.ok(facets.length > 1, 'one facet proves nothing about facet pages');
    for (const facet of facets) {
      assert.deepEqual(
        cardSlugs(readRouteHtml(route(facet.key))),
        facet.entries.map((entry) => entry.slug),
        `${route(facet.key)}: does not list exactly its own notes, in order`,
      );
    }
    assert.ok(facets.some((facet) => facet.entries.length > 1), 'no facet groups more than one note');
    assert.ok(facets.some((facet) => facet.entries.length < entries.length), 'every facet contains the whole corpus');
  }
});

test('/recent/ renders in the model s order, most recently updated first', (context) => {
  requireMultiEntry(context);
  const listing = ['/recent/', ...continuations('/recent/', entries.length)];
  const rendered = listing.flatMap((route) => cardSlugs(readRouteHtml(route)));
  assert.ok(listing.length > 1, 'the fixture is too small to exercise /recent/ pagination');
  const expected = recentFirst(entries).map((entry) => entry.slug);

  assert.deepEqual(rendered, expected, '/recent/ is not in the order the route model computes');
  assert.ok(rendered.length > 1, 'an ordering of one note is not an ordering');
  assert.notDeepEqual(rendered, [...rendered].sort(), '/recent/ is in slug order, so dates were not applied');

  const undatedAt = expected.findIndex((slug) => noteTimestamp(getEntry(slug)!) === undefined);
  assert.ok(undatedAt > 0, 'the corpus has no dated/undated boundary to check');
  const tail = expected.slice(undatedAt);
  assert.ok(tail.length > 1, 'the undated tail has nothing to order');
  assert.deepEqual(tail, [...tail].sort(), 'undated notes are not in slug order');
  for (const slug of expected.slice(0, undatedAt)) {
    assert.notEqual(noteTimestamp(getEntry(slug)!), undefined, 'an undated note sorted above a dated one');
  }
});

test('both document languages reach the built pages', (context) => {
  requireMultiEntry(context);
  const langs = new Set(entries.map((entry) => /<html[^>]*\slang="([^"]+)"/.exec(readNoteHtml(entry.slug))?.[1]));
  assert.ok(langs.size > 1, `every note page declared the same language: ${[...langs].join(', ')}`);
  for (const entry of entries) {
    if (entry.language === undefined) continue;
    assert.match(
      readNoteHtml(entry.slug),
      new RegExp(`<html[^>]*\\slang="${entry.language}"`),
      `${entry.slug}: does not declare its own language`,
    );
  }
});

// --- Explorer rail ------------------------------------------------------------

test('the explorer lists every published note, on every route', (context) => {
  requireMultiEntry(context);
  const largest = Math.max(
    ...collectionFacets(entries).map((facet) => facet.entries.length),
    entries.filter((entry) => entry.collection === undefined).length,
  );
  context.skip(
    largest > GROUP_WINDOW,
    `the largest group holds ${largest} notes, past the ${GROUP_WINDOW}-note window — ` +
      'the bounded rail is gated in tests/adoption.test.ts',
  );
  const expected = entries.map((entry) => entry.slug).sort();

  for (const route of ROUTES) {
    const rail = explorer(readRouteHtml(route));
    assert.ok(rail, `${route}: renders no collection explorer`);
    assert.deepEqual(explorerSlugs(rail).sort(), expected, `${route}: the explorer is not the published corpus`);
  }
});

test('the explorer groups match the collection model, in its order', (context) => {
  requireMultiEntry(context);
  const rail = explorer(readRouteHtml('/'))!;
  const rendered = [...rail.matchAll(/<span class="explorer-label">([^<]*)<\/span>/g)].map(([, label]) => label!);
  const counts = [...rail.matchAll(/<span class="explorer-count">(\d+)<\/span>/g)].map(([, n]) => Number(n));

  const facets = collectionFacets(entries);
  const uncollected = entries.filter((entry) => entry.collection === undefined);
  const expectedLabels = facets.map((facet) => asRendered(facet.label));
  const expectedCounts = facets.map((facet) => facet.entries.length);
  if (uncollected.length > 0) {
    expectedLabels.push(asRendered(translate(NAV_LANGUAGE).uncollected));
    expectedCounts.push(uncollected.length);
  }

  assert.deepEqual(rendered, expectedLabels, 'the rail is not the collection index, in its order');
  assert.deepEqual(counts, expectedCounts, 'a group count is not the number of notes in it');
  assert.equal(expectedCounts.reduce((a, b) => a + b, 0), entries.length, 'groups do not cover corpus once');
});

test('the explorer opens exactly the group holding the page being read', (context) => {
  requireMultiEntry(context);
  let checkedCollected = 0;
  let checkedUncollected = 0;

  for (const entry of entries) {
    const rail = explorer(readNoteHtml(entry.slug))!;
    assert.match(rail, /<details class="explorer-group"/, `${entry.slug}: the collapse is not a <details>`);

    const groups = [...rail.matchAll(/<details class="explorer-group"( open)?>([\s\S]*?)<\/details>/g)];
    const open = groups.filter(([, isOpen]) => isOpen !== undefined);
    assert.equal(open.length, 1, `${entry.slug}: ${open.length} groups are open, expected exactly one`);
    assert.ok(
      explorerSlugs(open[0]![2]!).includes(entry.slug),
      `${entry.slug}: the open group does not contain the page being read`,
    );
    if (entry.collection === undefined) checkedUncollected += 1;
    else checkedCollected += 1;
  }
  assert.ok(checkedCollected > 0, 'no note in a collection was checked');
  assert.ok(checkedUncollected > 0, 'no note outside a collection was checked');
});

test('the explorer marks the current note, and only it', (context) => {
  requireMultiEntry(context);
  for (const entry of entries) {
    const rail = explorer(readNoteHtml(entry.slug))!;
    const marked = [...rail.matchAll(/href="\/notes\/([^/"]+)\/" aria-current="page"/g)].map(([, slug]) => slug!);
    assert.deepEqual(marked, [entry.slug], `${entry.slug}: the rail marks the wrong note, or none`);
  }
  for (const facet of collectionFacets(entries)) {
    const rail = explorer(readRouteHtml(collectionRoute(facet.key)))!;
    assert.doesNotMatch(rail, /aria-current="page"/, `/collections/${facet.key}/: marks a note as current`);
  }
});

test('the explorer is excluded from the search index', (context) => {
  requireMultiEntry(context);
  const html = readNoteHtml(entries[0]!.slug);
  assert.match(explorer(html)!, /<nav class="explorer"[^>]*\sdata-pagefind-ignore/, 'explorer indexed as content');
  const body = /<article class="prose" data-pagefind-body(?:\s[^>]*)?>[\s\S]*?<\/article>/.exec(html)?.[0];
  assert.ok(body, 'the note page has no indexed article body');
  assert.doesNotMatch(body, /class="explorer/, 'the explorer renders inside the indexed article body');
});

test('a corpus with nothing to browse renders no explorer', (context) => {
  context.skip(entries.length > 1, 'corpus has more than one note — this is the published-corpus case');
  for (const route of ROUTES) {
    assert.equal(explorer(readRouteHtml(route)), undefined, `${route}: renders explorer for one-note corpus`);
  }
});

test('no script is loaded for the explorer', () => {
  const RAIL_MARKERS = /explorer|collection-navigation|details\[open\]|explorer-group/i;
  const SCRIPT_BUDGET_BYTES = 40_000;
  const bytesByRoute = new Map<string, number>();
  const scripts = shippedScripts();

  for (const { route, source, code } of scripts) {
    bytesByRoute.set(route, (bytesByRoute.get(route) ?? 0) + code.length);
    assert.doesNotMatch(
      code,
      RAIL_MARKERS,
      `${route}: the shipped script "${source}" references the explorer`,
    );
  }
  for (const [route, bytes] of bytesByRoute) {
    assert.ok(bytes <= SCRIPT_BUDGET_BYTES, `${route}: ships ${bytes} B of JS, over ${SCRIPT_BUDGET_BYTES} B`);
  }
  assert.ok(scripts.length > 0, 'no shipped script was read, so this gate inspected nothing');
});
