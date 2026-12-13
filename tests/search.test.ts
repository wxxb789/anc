/**
 * Search: pure language-partition semantics, corpus query segmentation, built
 * HTML dialog/trigger/index-exclusion markup, and interactive browser search
 * (CSP query, alias search, keyboard flow, bilingual merge, and excerpts).
 *
 * Outage, partial-failure, and Enter-retry recovery live in
 * `tests/search-resilience.test.ts`.
 */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { otherLanguages } from '../src/scripts/search-dialog.ts';
import { translate } from '../src/lib/translations.ts';
import {
  anyNoteRoute,
  builtHtmlFiles,
  collectPageFailures,
  openSearch,
  queryForLanguage,
  readPagefindEntry,
  routeOfHtmlFile,
  searchableTerms,
  searchCorpus,
  statusMessage,
  useSearchBrowser,
} from './support/search.ts';

const PAGES = builtHtmlFiles();

function requirePages(): string[] {
  assert.ok(PAGES.length > 0, 'dist/ is missing or empty — run `pnpm run build` before `pnpm test`');
  return PAGES;
}

const browserHarness = useSearchBrowser();

/* ------------------------------------------------------------------ pure -- */

test('corpus query segmentation does not collapse a CJK title into one synthetic word', () => {
  const terms = searchableTerms('星图与笔记');
  assert.ok(terms.length > 1, 'the CJK title was not segmented into searchable terms');
  assert.ok(!terms.includes('星图与笔记'), 'the complete CJK title became one synthetic query term');
});

test('every language partition except the one Pagefind loads is merged', () => {
  const bilingual = { languages: { en: {}, 'zh-cn': {} } };
  const withRegion = { languages: { en: {}, 'en-gb': {}, fr: {} } };
  const cases: readonly (readonly [
    Parameters<typeof otherLanguages>[0],
    string,
    string[],
    string,
  ])[] = [
    [bilingual, 'en', ['zh-cn'], 'merges the non-primary partition'],
    [bilingual, 'zh-CN', ['en'], 'the comparison must be case-insensitive'],
    [bilingual, 'en-GB', ['zh-cn'], 'en-GB falls back to the en index'],
    [{ languages: { 'zh-cn': {} } }, 'zh', [], 'zh falls back to the zh-cn index'],
    [withRegion, 'en', ['en-gb', 'fr'], 'a sibling region partition must be merged'],
    [withRegion, 'en-GB', ['en', 'fr'], 'an exact match wins over the base subtag'],
    [
      { languages: { en: { page_count: 28 }, 'zh-cn': { page_count: 4 } } },
      'fr',
      ['zh-cn'],
      'the largest partition is already primary and must not be merged onto itself',
    ],
    [{ languages: { en: {} } }, 'en', [], 'a monolingual corpus merges nothing'],
    [{ languages: { en: {} } }, 'fr', [], 'the only partition is always primary'],
    [{}, 'en', [], 'an index-less entry file merges nothing'],
  ];

  for (const [entry, lang, expected, message] of cases) {
    assert.deepEqual(otherLanguages(entry, lang).sort(), [...expected].sort(), message);
  }
});

/* ----------------------------------------------------------- built HTML -- */

test('every page ships the search dialog as markup', () => {
  for (const file of requirePages()) {
    const html = readFileSync(file, 'utf8');
    assert.match(html, /<dialog id="search-dialog"/, `${file}: no search dialog`);
    assert.match(html, /<label[^>]*for="search-input"/, `${file}: the search field has no label`);
    assert.match(html, /<input id="search-input"/, `${file}: no search field`);
    assert.match(html, /id="search-status"[^>]*role="status"/, `${file}: the status line is not a live region`);
    assert.match(html, /id="search-results"/, `${file}: no results container`);
  }
});

test('the search trigger names its keyboard shortcut', () => {
  for (const file of requirePages()) {
    const html = readFileSync(file, 'utf8');
    const language = /<html lang="([^"]+)"/.exec(html)?.[1];
    assert.ok(language !== undefined, `${file}: the page declares no language`);
    const trigger = /<button id="search-toggle"[^>]*>/.exec(html)?.[0];
    assert.ok(trigger !== undefined, `${file}: no search trigger`);
    assert.match(trigger, /aria-keyshortcuts="\/"/, `${file}: the trigger does not name its shortcut`);
    const label = translate(language).searchToggleLabel;
    assert.ok(
      trigger.includes(`aria-label="${label}"`),
      `${file}: the accessible name is not this page's own (lang="${language}"): ${trigger}`,
    );
    assert.ok(
      /slash|斜杠/.test(label),
      `${file}: the "${language}" accessible name does not mention the shortcut key`,
    );
    assert.match(trigger, /data-js-only/, `${file}: a script-only control is offered unconditionally`);
  }
});

test('the search dialog is excluded from the index', () => {
  for (const file of requirePages()) {
    const dialog = /<dialog id="search-dialog"[^>]*>/.exec(readFileSync(file, 'utf8'))?.[0];
    assert.ok(dialog !== undefined, `${file}: no search dialog`);
    assert.match(dialog, /data-pagefind-ignore/, `${file}: the dialog chrome would be indexed into every page`);
  }
});

/* ------------------------------------------------- browser interaction -- */

test('a query returns a result under the shipped CSP, with a clean console', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  const query = queryForLanguage();
  const page = await browser.newPage();
  const failures = collectPageFailures(page);
  try {
    await page.goto(`${browserHarness.origin}/`);
    await openSearch(page);
    await page.fill('#search-input', query);
    await page.waitForSelector('#search-results a', { timeout: 20_000 });

    const results = await page.$$eval('#search-results a', (links) =>
      links.map((link) => ({ href: link.getAttribute('href'), text: link.textContent })),
    );
    assert.ok(results.length > 0, 'a matching query returned no results');
    for (const result of results) {
      assert.match(result.href ?? '', /^\/notes\//, `a result links outside the note routes: ${result.href}`);
      assert.ok((result.text ?? '').trim() !== '', 'a result rendered with no title');
    }
    assert.deepEqual(failures, [], 'the page reported errors while searching');
  } finally {
    await page.close();
  }
}, 120_000);

test.runIf(searchCorpus().projection.length > 1)(
  'an alias that appears nowhere else finds its note',
  async (context) => {
    const { projection, fragments } = searchCorpus();
    const alias = '别名笔记';
    const expected = projection.find((entry) => entry.aliases?.includes(alias));
    assert.equal(expected?.slug, 'alias-heavy', 'the fixture no longer carries the alias this gate measures');
    assert.ok(
      fragments.some((fragment) => {
        const metadata = fragment.meta?.['aliases'];
        return (
          (typeof metadata === 'string' && metadata.includes(alias)) ||
          (Array.isArray(metadata) && metadata.includes(alias))
        );
      }),
      'Pagefind did not store the alias as searchable metadata',
    );

    const browser = browserHarness.requireBrowser(context);
    const page = await browser.newPage();
    try {
      await page.goto(`${browserHarness.origin}/`);
      await openSearch(page);
      await page.fill('#search-input', alias);
      await page.waitForSelector('#search-results a', { timeout: 20_000 });
      const hrefs = await page.$$eval('#search-results a', (links) =>
        links.map((link) => link.getAttribute('href')),
      );
      assert.ok(hrefs.some((href) => href === '/notes/alias-heavy/'));
    } finally {
      await page.close();
    }
  },
  120_000,
);

test('search is fully operable from the keyboard', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  const query = queryForLanguage();
  const page = await browser.newPage();
  const failures = collectPageFailures(page);
  try {
    await page.goto(`${browserHarness.origin}/`);

    await page.keyboard.press('/');
    await page.waitForFunction(() => document.querySelector('dialog')?.open === true, undefined, { timeout: 10_000 });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'search-input', 'the field is not focused');
    assert.equal(await page.inputValue('#search-input'), '', 'the shortcut key was typed into the field');

    await page.waitForFunction(
      (sentence) => document.querySelector('#search-status')?.textContent !== sentence,
      await statusMessage(page, 'loading'),
      { timeout: 20_000 },
    );
    await page.fill('#search-input', query);
    await page.waitForSelector('#search-results a', { timeout: 20_000 });

    await page.keyboard.press('ArrowDown');
    assert.ok(
      await page.evaluate(() => {
        const active = document.activeElement;
        return active !== null && document.querySelector('#search-results')?.contains(active) === true;
      }),
      'ArrowDown did not move focus into the results',
    );
    await page.keyboard.press('ArrowUp');
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      'search-input',
      'ArrowUp from the first result did not return to the field',
    );

    for (let press = 0; press < 12; press += 1) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => document.querySelector('#search-dialog')?.contains(document.activeElement));
      assert.ok(inside, `focus left the dialog after ${press + 1} Tab presses`);
    }

    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('dialog')?.open === false, undefined, { timeout: 10_000 });
    await page
      .waitForFunction(() => document.activeElement?.id === 'search-toggle', undefined, { timeout: 10_000 })
      .catch(() => assert.fail('focus was not restored to the trigger after the dialog closed'));

    await page.evaluate(() => {
      const field = document.createElement('input');
      field.id = 'typing-probe';
      document.querySelector('main')?.append(field);
      field.focus();
    });
    await page.keyboard.type('a/b');
    assert.equal(
      await page.inputValue('#typing-probe'),
      'a/b',
      'a slash typed into a text field was swallowed by the search shortcut',
    );
    assert.equal(
      await page.evaluate(() => document.querySelector('dialog')?.open),
      false,
      'the search shortcut fired while the reader was typing into a field',
    );

    await page.evaluate(() => (document.querySelector('#typing-probe') as HTMLElement).blur());
    await page.keyboard.press('/');
    await page.waitForFunction(() => document.querySelector('dialog')?.open === true, undefined, { timeout: 10_000 });

    assert.deepEqual(failures, [], 'the page reported errors during the keyboard flow');
  } finally {
    await page.close();
  }
}, 180_000);

test('a query reaches every indexed language from any page', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  const languages = Object.keys(readPagefindEntry().languages ?? {});
  if (languages.length < 2) {
    return context.skip(
      `the corpus has ${languages.length} indexed language — run \`pnpm run build:fixture\` for the bilingual gate`,
    );
  }

  const languageByRoute = new Map<string, string>();
  const pageByLanguage = new Map<string, string>();
  for (const file of requirePages()) {
    const language = /<html lang="([^"]+)"/.exec(readFileSync(file, 'utf8'))?.[1]?.toLowerCase();
    if (language === undefined) continue;
    const route = routeOfHtmlFile(file);
    languageByRoute.set(route, language);
    if (route.startsWith('/notes/') && !pageByLanguage.has(language)) pageByLanguage.set(language, route);
  }
  assert.ok(pageByLanguage.size >= 2, 'the fixture corpus does not carry a note page in two languages');

  const page = await browser.newPage();
  try {
    for (const [from, route] of pageByLanguage) {
      await page.goto(`${browserHarness.origin}${route}`);
      await openSearch(page);

      const reachedLanguages = new Set<string>();
      for (const term of ['e', '的', 'a', '一']) {
        await page.fill('#search-input', '');
        await page.fill('#search-input', term);
        await page.waitForTimeout(700);
        const hrefs = await page.$$eval('#search-results a', (links) =>
          links.map((link) => link.getAttribute('href') ?? ''),
        );
        for (const href of hrefs) {
          const path = new URL(href, `${browserHarness.origin}${route}`).pathname;
          assert.match(path, /^\/notes\//, `${route}: a result left the note routes: ${href}`);
          const language = languageByRoute.get(path);
          if (language !== undefined) reachedLanguages.add(language);
        }
      }

      const foreign = [...reachedLanguages].filter((language) => language !== from);
      assert.ok(
        foreign.length > 0,
        `searching from a "${from}" page (${route}) reached only "${from}" pages — reached: ${JSON.stringify([...reachedLanguages])}`,
      );
    }
  } finally {
    await page.close();
  }
}, 240_000);

test('a result excerpt carries public body text and links to a real route', async (context) => {
  const browser = browserHarness.requireBrowser(context);
  const query = queryForLanguage();
  const page = await browser.newPage();
  try {
    await page.goto(`${browserHarness.origin}${anyNoteRoute()}`);
    await openSearch(page);
    await page.fill('#search-input', query);
    await page.waitForSelector('#search-results a', { timeout: 20_000 });

    const excerpts = await page.$$eval('.pagefind-modular-list-excerpt', (nodes) =>
      nodes.map((node) => node.textContent ?? ''),
    );
    assert.ok(excerpts.length > 0, 'no result rendered an excerpt');
    for (const excerpt of excerpts) {
      assert.ok(!excerpt.includes('/home/'), `an excerpt carries a private home path: ${excerpt}`);
      assert.ok(!excerpt.includes('[['), `an excerpt carries an unresolved wikilink: ${excerpt}`);
      assert.ok(!/[A-Za-z]:\\/.test(excerpt), `an excerpt carries a local path: ${excerpt}`);
      assert.ok(!excerpt.includes('Close search'), `an excerpt carries the dialog chrome: ${excerpt}`);
    }
  } finally {
    await page.close();
  }
}, 120_000);
