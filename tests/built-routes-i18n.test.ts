/**
 * Bilingual chrome, count grammar, foreign-language marking, locale isolation,
 * and cross-locale leak checks over built HTML pages.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { entries } from '../src/lib/content.ts';
import {
  MESSAGE_DATASET,
  NAV_LANGUAGE,
  SCHEME_DATASET,
  datasetAttribute,
  translate,
  type Translation,
} from '../src/lib/translations.ts';
import { relatedNotes } from '../src/lib/relations.ts';
import {
  collectionFacets,
  collectionRoute,
  noteRoute,
  recentFirst,
  tagFacets,
  tagRoute,
} from '../src/lib/routes.ts';
import {
  ROUTES,
  asInAttribute,
  asRendered,
  declaredLanguage,
  explorer,
  otherLocale,
  readNoteHtml,
  readRouteHtml,
  requireBilingual,
  requireMultiEntry,
  shippedScripts,
} from './support/built-routes.ts';

test('a note page renders the chrome of its own language, and not the other', () => {
  assert.ok(entries.length > 0, 'the artifact has no notes, so no chrome can be checked');
  const ALWAYS = [
    { key: 'skipToContent', as: 'text' },
    { key: 'searchToggle', as: 'text' },
    { key: 'readerToggle', as: 'text' },
    { key: 'searchFieldLabel', as: 'text' },
    { key: 'searchClose', as: 'text' },
    { key: 'outgoingHeading', as: 'text' },
    { key: 'backlinksHeading', as: 'text' },
    { key: 'relatedHeading', as: 'text' },
    { key: 'noteProvenance', as: 'text' },
    { key: 'navRecent', as: 'text' },
    { key: 'navTags', as: 'text' },
    { key: 'siteSubtitle', as: 'text' },
    { key: 'tocHeading', as: 'text' },
    { key: 'breadcrumbLabel', as: 'attribute' },
    { key: 'primaryNavLabel', as: 'attribute' },
    { key: 'siteMapLabel', as: 'attribute' },
    { key: 'searchToggleLabel', as: 'attribute' },
    { key: 'themeSelectLabel', as: 'attribute' },
    { key: 'searchDialogLabel', as: 'attribute' },
    { key: 'navNotes', as: 'text' },
    { key: 'navHome', as: 'text' },
  ] as const;

  const withoutBrand = (html: string): string => html.replace(/<a class="brand"[^>]*>[\s\S]*?<\/a>/g, '');
  const renders = (html: string, value: string, as: 'text' | 'attribute'): boolean =>
    as === 'text'
      ? withoutBrand(html).includes(`>${asRendered(value)}<`)
      : withoutBrand(html).includes(`="${asRendered(value)}"`);

  let inspected = 0;
  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    const language = declaredLanguage(html);
    assert.equal(language, entry.language ?? NAV_LANGUAGE, `${entry.slug}: <html lang> mismatch`);

    const own = translate(language);
    const other = otherLocale(language);
    for (const { key, as } of ALWAYS) {
      if (key === 'tocHeading' && !html.includes('class="toc"')) continue;
      assert.ok(
        renders(html, own[key], as),
        `${entry.slug} (lang="${language}"): missing "${key}" in own language (${JSON.stringify(own[key])})`,
      );
      assert.ok(
        !renders(html, other[key], as),
        `${entry.slug} (lang="${language}"): renders "${key}" in other language (${JSON.stringify(other[key])})`,
      );
      inspected += 1;
    }
  }
  assert.ok(inspected > 0, 'no chrome string was inspected');
});

test('one build carries Chinese chrome and English chrome on different pages', (context) => {
  requireBilingual(context);
  const pageByLanguage = new Map<string, { slug: string; html: string }>();
  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    const language = declaredLanguage(html);
    if (!pageByLanguage.has(language)) pageByLanguage.set(language, { slug: entry.slug, html });
  }
  assert.ok(pageByLanguage.size >= 2, 'the build emitted note pages in fewer than two languages');

  const english = [...pageByLanguage].find(([lang]) => !lang.toLowerCase().startsWith('zh'));
  const chinese = [...pageByLanguage].find(([lang]) => lang.toLowerCase().startsWith('zh'));
  assert.ok(english !== undefined && chinese !== undefined, 'missing English or Chinese note page');

  const asText = (html: string, value: string) => html.includes(`>${asRendered(value)}<`);
  for (const key of ['skipToContent', 'backlinksHeading', 'readerToggle', 'noteProvenance'] as const) {
    const enText = translate('en')[key];
    const zhText = translate('zh-CN')[key];
    assert.match(zhText, /\p{Script=Han}/u, `the zh-CN "${key}" carries no Han character`);
    assert.ok(asText(english[1].html, enText), `${english[1].slug}: missing English "${key}"`);
    assert.ok(!asText(english[1].html, zhText), `${english[1].slug}: renders Chinese "${key}"`);
    assert.ok(asText(chinese[1].html, zhText), `${chinese[1].slug}: missing Chinese "${key}"`);
    assert.ok(!asText(chinese[1].html, enText), `${chinese[1].slug}: renders English "${key}"`);
  }
});

test('every route that is not a single document renders the navigation language', () => {
  const noteRoutes = new Set(entries.map((entry) => noteRoute(entry.slug)));
  const nav = translate(NAV_LANGUAGE);
  const other = otherLocale(NAV_LANGUAGE);

  let inspected = 0;
  for (const route of ROUTES) {
    if (noteRoutes.has(route)) continue;
    const html = readRouteHtml(route);
    assert.equal(declaredLanguage(html), NAV_LANGUAGE, `${route}: does not declare navigation language`);
    for (const key of ['skipToContent', 'navRecent', 'siteSubtitle', 'readerToggle'] as const) {
      assert.ok(html.includes(`>${asRendered(nav[key])}<`), `${route}: missing "${key}" in nav language`);
      assert.ok(!html.includes(`>${asRendered(other[key])}<`), `${route}: renders "${key}" in wrong language`);
    }
    inspected += 1;
  }
  assert.ok(inspected > 0, 'no non-document route was inspected');
});

test('every rendered count uses the grammar of the page it is on', () => {
  let corpusSizes = 0;
  let facetCounts = 0;
  let relationCounts = 0;

  for (const [route, size] of [
    ['/', entries.length],
    ['/recent/', recentFirst(entries).length],
  ] as const) {
    const html = readRouteHtml(route);
    const expected = asRendered(translate(declaredLanguage(html)).publishedCount(size));
    assert.ok(html.includes(expected), `${route}: does not state corpus size as ${JSON.stringify(expected)}`);
    corpusSizes += 1;
  }

  for (const [facets, route] of [
    [tagFacets(entries), tagRoute],
    [collectionFacets(entries), collectionRoute],
  ] as const) {
    if (facets.length === 0) continue;
    const indexRoute = route(facets[0]!.key).replace(/[^/]+\/$/, '');
    const html = readRouteHtml(indexRoute);
    const locale = translate(declaredLanguage(html));
    const rendered = [...html.matchAll(/<span class="facet-count">([^<]*)<\/span>/g)].map(([, text]) => text!);
    assert.deepEqual(
      rendered,
      facets.map((facet) => asRendered(locale.noteCount(facet.entries.length))),
      `${indexRoute}: a facet count is not this page's own grammar`,
    );
    facetCounts += rendered.length;
  }

  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    const locale = translate(declaredLanguage(html));
    const counts = [...html.matchAll(/<span class="relations-count">([^<]*)<\/span>/g)].map(([, text]) => text!);
    const expected = [entry.outgoing.length, entry.backlinks.length, relatedNotes(entry, entries).length]
      .filter((size) => size > 0)
      .map((size) => asRendered(locale.noteCount(size)));
    assert.deepEqual(counts, expected, `${entry.slug}: relations count grammar mismatch`);
    relationCounts += counts.length;
  }

  assert.equal(corpusSizes, 2, 'the home and recent pages did not both state a corpus size');
  assert.ok(
    facetCounts > 0 || tagFacets(entries).length + collectionFacets(entries).length === 0,
    'the corpus has facets but no facet count was inspected',
  );
  assert.ok(
    relationCounts > 0 || entries.every((entry) => entry.outgoing.length + entry.backlinks.length === 0),
    'the corpus has edges but no relations count was inspected',
  );
});

test('English renders both a singular and a plural count, and Chinese renders one form', (context) => {
  requireMultiEntry(context);
  const byLanguage = new Map<string, Set<string>>();
  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    const language = declaredLanguage(html);
    const found = byLanguage.get(language) ?? new Set<string>();
    for (const [, text] of html.matchAll(/<span class="(?:relations|facet)-count">([^<]*)<\/span>/g)) {
      found.add(text!);
    }
    byLanguage.set(language, found);
  }

  const englishRendered = new Set(
    [...byLanguage].filter(([lang]) => !lang.toLowerCase().startsWith('zh')).flatMap(([, c]) => [...c]),
  );
  assert.ok(englishRendered.has(asRendered(translate('en').noteCount(1))), 'no English singular count rendered');
  assert.ok([...englishRendered].some((text) => /^\d+ notes$/.test(text)), 'no English plural count rendered');

  let chineseCounts = 0;
  for (const [language, counts] of byLanguage) {
    if (!language.toLowerCase().startsWith('zh')) continue;
    for (const text of counts) {
      assert.match(text, /^\d+ 篇笔记$/, `${language} count "${text}" is not invariant Chinese form`);
      chineseCounts += 1;
    }
  }
  assert.ok(chineseCounts > 0, 'no Chinese page rendered a count');
});

test('a listed title in another language is marked, and one in the same language is not', (context) => {
  requireBilingual(context);
  const bySlug = new Map(entries.map((entry) => [entry.slug, entry]));
  let marked = 0;
  let unmarked = 0;

  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    const pageLanguage = declaredLanguage(html);
    const rail = explorer(html);
    if (rail === undefined) continue;

    for (const [, attributes, slug] of rail.matchAll(/<li><a\s([^>]*href="\/notes\/([^/"]+)\/"[^>]*)>/g)) {
      const entry = bySlug.get(slug!);
      assert.ok(entry, `${route}: the rail links "${slug}", which is not a published note`);
      const own = entry.language ?? NAV_LANGUAGE;
      const declared = /\slang="([^"]*)"/.exec(attributes!)?.[1];
      if (own === pageLanguage) {
        assert.equal(declared, undefined, `${route}: "${slug}" carries redundant lang="${declared}"`);
        unmarked += 1;
      } else {
        assert.equal(declared, own, `${route}: "${slug}" is ${own} on ${pageLanguage} page`);
        marked += 1;
      }
    }
  }
  assert.ok(marked > 0, 'no foreign-language title was inspected');
  assert.ok(unmarked > 0, 'no same-language title was inspected');
});

test('artifact text is rendered verbatim whatever language the chrome is in', () => {
  assert.ok(entries.length > 0, 'the artifact has no notes, so no content can be checked');
  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    assert.ok(html.includes(asRendered(entry.title)), `${entry.slug}: title not rendered verbatim`);
    for (const tag of entry.tags ?? []) {
      assert.ok(html.includes(asRendered(tag)), `${entry.slug}: tag "${tag}" not rendered verbatim`);
    }
    if (entry.collection !== undefined) {
      assert.ok(html.includes(asRendered(entry.collection)), `${entry.slug}: collection not rendered verbatim`);
    }
  }
  for (const facet of tagFacets(entries)) {
    const html = readRouteHtml(tagRoute(facet.key));
    assert.ok(html.includes(asRendered(facet.label)), `/tags/${facet.key}/: label not rendered verbatim`);
  }
});

test('no shipped script carries a translation table', () => {
  const MARKERS = [
    translate('en').searchFailed,
    translate('zh-CN').searchFailed,
    translate('en').searchEmpty,
    translate('zh-CN').searchEmpty,
    translate('zh-CN').skipToContent,
    translate('en').noteProvenance,
    translate('zh-CN').noteProvenance,
    '跟随系统',
    '浅色',
    '深色',
    '主题预设',
    '宋版',
    '蓝图',
    '书边',
    '换乘',
  ];

  const scripts = shippedScripts();
  for (const { route, source, code } of scripts) {
    for (const marker of MARKERS) {
      assert.ok(
        !code.includes(marker),
        `${route}: shipped script "${source}" carries chrome string ${JSON.stringify(marker)}`,
      );
    }
  }
  assert.ok(scripts.length > 0, 'no shipped script was read, so this gate inspected nothing');
});

test('the article chrome the renderer emits is in the document own language', () => {
  let anchors = 0;
  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    const language = declaredLanguage(html);
    const own = translate(language);
    const other = otherLocale(language);

    for (const [, headingText] of html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/g)) {
      const label = /<a class="heading-anchor" href="#[^"]*" aria-label="([^"]*)"/.exec(headingText!)?.[1];
      if (label === undefined) continue;
      const heading = headingText!
        .slice(0, headingText!.indexOf('<a class="heading-anchor"'))
        .replace(/<[^>]*>/g, '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&#38;', '&')
        .replaceAll('&amp;', '&')
        .trim();
      assert.equal(label, asInAttribute(own.headingAnchorLabel(heading)), `${entry.slug}: wrong anchor language`);
      assert.notEqual(label, asInAttribute(other.headingAnchorLabel(heading)), `${entry.slug}: other locale anchor`);
      anchors += 1;
    }
  }
  assert.ok(anchors > 0, 'no heading anchor was inspected');
});

test('every data- attribute a shipped script reads is present and non-empty', () => {
  const expected = [
    { selector: 'button id="scheme-toggle"', keys: Object.values(SCHEME_DATASET) },
    { selector: 'p id="search-status"', keys: Object.values(MESSAGE_DATASET) },
  ] as const;

  let checked = 0;
  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    for (const { selector, keys } of expected) {
      const [tag, id] = selector.split(' ') as [string, string];
      const element = new RegExp(`<${tag}\\s[^>]*${id}[^>]*>`).exec(html)?.[0];
      assert.ok(element !== undefined, `${route}: no element matching "${selector}"`);
      for (const key of keys) {
        const attr = datasetAttribute(key);
        const attrValue: string | undefined = new RegExp(`\\s${attr}="([^"]*)"`).exec(element)?.[1];
        assert.ok(attrValue !== undefined && attrValue.trim() !== '', `${route}: "${selector}" missing/empty ${attr}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 0, 'no attribute was inspected');
});

test('a foreign-language title is marked in every list, not only the rail', (context) => {
  requireBilingual(context);
  const bySlug = new Map(entries.map((entry) => [entry.slug, entry]));
  const SURFACES: readonly { name: string; pattern: RegExp; reversed: boolean }[] = [
    { name: 'note card heading', pattern: /<h[23]\s?([^>]*)><a href="\/notes\/([^/"]+)\//g, reversed: false },
    {
      name: 'note card excerpt',
      pattern: /<article class="note-card">[\s\S]*?<a href="\/notes\/([^/"]+)\/"[^>]*>[\s\S]*?<p\s?([^>]*)>/g,
      reversed: true,
    },
    { name: 'relations list', pattern: /<li><a href="\/notes\/([^/"]+)\/"\s?([^>]*)>/g, reversed: true },
    {
      name: 'collection pager',
      pattern: /<a[^>]*href="\/notes\/([^/"]+)\/"[^>]*rel="(?:prev|next)"[^>]*>[\s\S]*?<span class="pager-title"\s?([^>]*)>/g,
      reversed: true,
    },
  ];

  const marked = new Map<string, number>();
  const unmarked = new Map<string, number>();

  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    const pageLanguage = declaredLanguage(html);
    const body = html.replace(/<nav class="explorer"[\s\S]*?<\/nav>/, '');

    for (const surface of SURFACES) {
      for (const match of body.matchAll(surface.pattern)) {
        const [attributes, slug] = surface.reversed ? [match[2]!, match[1]!] : [match[1]!, match[2]!];
        const entry = bySlug.get(slug);
        if (entry === undefined) continue;
        const own = entry.language ?? NAV_LANGUAGE;
        const declared = /(?:^|\s)lang="([^"]*)"/.exec(attributes)?.[1];
        if (own.toLowerCase() === pageLanguage.toLowerCase()) {
          assert.equal(declared, undefined, `${route}: ${surface.name} for "${slug}" carries redundant lang`);
          unmarked.set(surface.name, (unmarked.get(surface.name) ?? 0) + 1);
        } else {
          assert.equal(declared, own, `${route}: ${surface.name} for "${slug}" missing lang="${own}"`);
          marked.set(surface.name, (marked.get(surface.name) ?? 0) + 1);
        }
      }
    }
  }

  for (const surface of SURFACES) {
    assert.ok((marked.get(surface.name) ?? 0) > 0, `no foreign-language title inspected on ${surface.name}`);
    assert.ok((unmarked.get(surface.name) ?? 0) > 0, `no same-language title inspected on ${surface.name}`);
  }
});

test('no page renders a string from a locale other than its own', () => {
  const SENTINEL = '\u0001';
  const fixedParts = (locale: Translation, key: string): string[] => {
    const value = (locale as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string') return [value];
    if (typeof value !== 'function') return [];
    const rendered = String((value as (input: never) => string)(SENTINEL as never));
    if (rendered.includes('undefined')) return [];
    return rendered.split(SENTINEL).filter((part) => part.trim().length >= 4 || /\p{Script=Han}/u.test(part));
  };

  const KEYS = Object.keys(translate('en'));
  assert.ok(KEYS.length > 40, `the contract has only ${KEYS.length} keys`);

  const CONTENT = new Set<string>();
  for (const entry of entries) {
    for (const text of [entry.title, entry.excerpt, entry.description, entry.collection]) {
      if (text !== undefined) CONTENT.add(text);
    }
    for (const tag of entry.tags ?? []) CONTENT.add(tag);
    for (const alias of entry.aliases ?? []) CONTENT.add(alias);
  }
  const isContent = (text: string): boolean => [...CONTENT].some((value) => value.includes(text));

  let compared = 0;
  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    const language = declaredLanguage(html);
    const own = translate(language);
    const other = otherLocale(language);

    for (const key of KEYS) {
      const mine = fixedParts(own, key);
      for (const foreign of fixedParts(other, key)) {
        if (mine.some((part) => part.includes(foreign)) || isContent(foreign)) continue;
        assert.ok(
          !html.includes(asRendered(foreign)) && !html.includes(asInAttribute(foreign)),
          `${route} (lang="${language}"): renders ${JSON.stringify(foreign)} from other locale ("${key}")`,
        );
        compared += 1;
      }
    }
  }
  assert.ok(compared > 0, 'no key was compared, so this gate checked nothing');
});

test('a page with no excerpt falls back to its own language description', () => {
  let fallbacks = 0;
  let excerpts = 0;
  for (const entry of entries) {
    const html = readNoteHtml(entry.slug);
    const language = declaredLanguage(html);
    const described = /<meta name="description" content="([^"]*)"/.exec(html)?.[1];
    assert.ok(described !== undefined, `${entry.slug}: has no meta description`);

    if (entry.excerpt.trim() === '') {
      assert.equal(described, asInAttribute(translate(language).siteDescription), `${entry.slug}: wrong fallback`);
      assert.notEqual(described, asInAttribute(otherLocale(language).siteDescription), `${entry.slug}: wrong locale`);
      fallbacks += 1;
    } else {
      assert.equal(described, asInAttribute(entry.excerpt), `${entry.slug}: description is not entry excerpt`);
      excerpts += 1;
    }
  }
  assert.ok(excerpts > 0, 'no entry with an excerpt was checked');
  assert.ok(
    fallbacks > 0 || entries.every((entry) => entry.excerpt.trim() !== ''),
    'the corpus has an empty-excerpt entry but the fallback was never checked',
  );
});

test('the rail collection link is named in the page own language', (context) => {
  requireBilingual(context);
  const collections = collectionFacets(entries).map((facet) => facet.label);
  let checked = 0;

  for (const route of ROUTES) {
    const html = readRouteHtml(route);
    const language = declaredLanguage(html);
    const own = translate(language);
    const other = otherLocale(language);

    for (const [, label] of html.matchAll(/<a class="explorer-index" href="\/collections\/[^"]*">([^<]*)<\/a>/g)) {
      const collection = collections.find((candidate) => label === asRendered(own.explorerIndex(candidate)));
      assert.ok(collection !== undefined, `${route} (lang="${language}"): unexpected rail link "${label}"`);
      assert.notEqual(label, asRendered(other.explorerIndex(collection)), `${route}: rail link in other language`);
      checked += 1;
    }
  }
  assert.ok(checked > 0, 'no rail collection link was inspected');
});
