/**
 * Preview content against the built snapshot and the static pages.
 *
 * Goal 0003's evaluation row 2 ("Correct content"): every preview a real
 * Chromium opens from a hovered link must carry the title, excerpt, aliases,
 * and language of the row the built SQLite snapshot actually holds — including
 * an empty excerpt, author-ordered aliases that are deliberately not
 * alphabetical, CJK/emoji text, and the same alias claimed by two notes. The
 * target is checked against `snapshotNotes(dist)` — the shipped bytes, opened
 * read-only — rather than re-deriving what the pipeline should have written.
 *
 * The page is a real build served under the shipped CSP (see
 * `tests/support/browser-site.ts`), and the SQLite assets are real requests:
 * the test records them and asserts the panel's content came from a
 * `/data/site.*` fetch, so an equal-looking panel scraped from static markup
 * would not pass.
 *
 * The shared alias is part of the main corpus: `content-semantics.md` says the
 * same alias may belong to different notes, so `emoji` and `shared` both claim
 * it, and exact title equality shows neither panel gains the other's names.
 *
 * The negative half keeps the same standard. A `/private/` link, a
 * `/notes/missing/` link, and an off-origin link must leave the panel hidden
 * and must not put unpublished metadata on any surface — asserted against the
 * snapshot's slug list and joined text, not against the absence of a payload
 * the page happened not to fetch. And because a negative assertion passes for a
 * script that is simply dead, each negative run first opens a known-good panel
 * from the same page.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Page } from 'playwright';

import { sqliteAssetRequests } from './support/browser-site.ts';
import { dismiss, hoverPreview, noteLink, PANEL, usePreviewSite } from './support/preview-site.ts';
import { snapshotNotes, snapshotSlugs, snapshotText, type SnapshotNote } from './support/snapshot.ts';

/** The alias the design-contract corpus deliberately gives to two different notes. */
const SHARED_ALIAS = 'shared';

/** Planted strings: they can only appear in output if the withheld note leaked. */
const WITHHELD_TITLE = 'WithheldTitleZZQ';
const WITHHELD_BODY = 'withheldbodyzzq';

/**
 * The corpus every content assertion below hovers from: non-alphabetical
 * aliases, CJK and emoji, an empty excerpt, the language fallback, and the
 * same alias on two notes (`emoji` and `shared`) — the case row 2 names and
 * `content-semantics.md` permits.
 */
const CORPUS: Record<string, string> = {
  // The page every preview is opened from. `[[withheld]]` becomes a live
  // `/private/` anchor and the external link keeps its off-origin URL. The
  // `[unknown](/notes/missing/)` link is here as the author wrote it, but the
  // producer degrades an unresolved Markdown link to plain text, so the
  // unknown-target check injects a probe anchor with that href and says so.
  'source.md': [
    '# Source',
    '',
    'Body links to [[zh]], [[emoji]], [[empty]], [[fallback]], [[shared]], [[markup]], and [[withheld]].',
    'Plus [unknown](/notes/missing/) and [external](https://example.com/notes/emoji/).',
    '',
  ].join('\n'),
  // A foreign-language note: its metadata must be marked with `lang` when the
  // panel is shown on the default-language page below.
  'zh.md': ['---', 'language: zh-CN', '---', '# 中文标题', '', '这是中文摘要正文。', ''].join('\n'),
  // Non-alphabetical aliases, including CJK, plus `shared`, which the shared
  // note below also claims. If any layer re-sorted by collation, `zulu` would
  // land last.
  'emoji.md': [
    '---',
    'aliases: ["zulu", "苹果", "Alpha", "shared"]',
    '---',
    '# Wave 🌊',
    '',
    'Emoji wave 🌊 and 中文 body text.',
    '',
  ].join('\n'),
  // Heading only: the excerpt must be empty, and the panel must still render a
  // (present, empty) excerpt paragraph rather than dropping it.
  'empty.md': ['# Empty', ''].join('\n'),
  // No language frontmatter: the DB stores the navigation fallback, so the
  // panel must not repeat the page's own language as a redundant `lang`.
  'fallback.md': ['# Fallback', '', 'Fallback body with no language field.', ''].join('\n'),
  'shared.md': [
    '---',
    'aliases: ["shared", "其他"]',
    '---',
    '# Shared alias note',
    '',
    'Body for the shared alias note.',
    '',
  ].join('\n'),
  // Metadata only an HTML parser would treat as elements: it must stay text.
  'markup.md': '---\ntitle: "<i>Title</i>"\naliases: ["<em>Older"]\n---\n# Markup Title\n\nMarkup body.\n',
  'withheld.md': [
    '---',
    'publish: false',
    '---',
    `# ${WITHHELD_TITLE}`,
    '',
    WITHHELD_BODY,
    '',
  ].join('\n'),
};

/** The targets every content assertion hovers from `/notes/source/`. */
const TARGETS = ['zh', 'emoji', 'empty', 'fallback', 'shared', 'markup'] as const;

/** The panel as a reader and a test can both observe it. */
interface PanelContent {
  title: string;
  excerpt: string;
  /** Whether the `p` exists at all, so an empty excerpt cannot hide a missing node. */
  hasExcerpt: boolean;
  titleLang: string | null;
  excerptLang: string | null;
  elements: string[];
}

const site = usePreviewSite(CORPUS);

let notes: Map<string, SnapshotNote> | undefined;

/** The built snapshot's own row for a slug, or a failure naming the corpus. */
function note(slug: string): SnapshotNote {
  notes ??= new Map(snapshotNotes(site.dist).map((entry) => [entry.slug, entry]));
  const found = notes.get(slug);
  assert.ok(found !== undefined, `the built snapshot has no \`${slug}\` node, so this check is vacuous`);
  return found;
}

/** Read the panel out of the live DOM, including attribute absence. */
function readPanel(page: Page): Promise<PanelContent> {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('#link-preview');
    if (panel === null) throw new Error('the page carries no #link-preview element');
    const strong = panel.querySelector('strong');
    const paragraph = panel.querySelector('p');
    return {
      title: strong?.textContent ?? '',
      excerpt: paragraph?.textContent ?? '',
      hasExcerpt: paragraph !== null,
      titleLang: strong?.getAttribute('lang') ?? null,
      excerptLang: paragraph?.getAttribute('lang') ?? null,
      elements: [...panel.querySelectorAll('*')].map((child) => child.localName),
    };
  });
}

/** Code points, for the explicit CJK/emoji survival checks below. */
function codePoints(text: string): number[] {
  return [...text].map((character) => character.codePointAt(0)!);
}

test.concurrent('every preview carries the DB title, author-ordered aliases, and exact excerpt', async () => {
  await site.withPage(async ({ page, open }) => {
    const sqliteRequests = sqliteAssetRequests(page);
    await open('source');
    const pageLanguage = (await page.getAttribute('html', 'lang')) ?? '';
    const panels = new Map<string, PanelContent>();

    for (const slug of TARGETS) {
      const expected = note(slug);
      assert.equal(await noteLink(page, slug).count(), 1, `the source page has no link to ${slug}`);
      await hoverPreview(page, slug);
      const shown = await readPanel(page);
      panels.set(slug, shown);

      // Verbatim, every alias in stored ordinal order, and nothing from another note.
      const aliases = expected.aliases.length === 0 ? '' : ` (${expected.aliases.join(', ')})`;
      assert.equal(shown.title, `${expected.title}${aliases}`, `${slug}: wrong panel title`);
      // Exactly a strong and a p: metadata is text, and an empty excerpt keeps its node.
      assert.deepEqual(shown.elements, ['strong', 'p'], `${slug}: unexpected panel elements`);
      assert.equal(shown.excerpt, expected.excerpt, `${slug}: the panel excerpt differs from the DB excerpt`);

      const foreign = expected.language.toLowerCase() !== pageLanguage.toLowerCase();
      const lang = foreign ? expected.language : null;
      assert.deepEqual([shown.titleLang, shown.excerptLang], [lang, lang], `${slug}: wrong lang`);
      await dismiss(page);
    }

    // The DB itself must hold what the corpus authored: equality with the panel
    // alone would also pass for a producer that shared aliases between notes.
    assert.deepEqual(note('emoji').aliases, ['zulu', '苹果', 'Alpha', SHARED_ALIAS]);
    assert.deepEqual(note('shared').aliases, [SHARED_ALIAS, '其他']);
    assert.deepEqual([note('markup').title, note('markup').aliases], ['<i>Title</i>', ['<em>Older']]);

    // The fixture exercises what row 2 names, rather than passing on ASCII that
    // happens to equal itself. These read the DB, not hand-typed copies.
    assert.equal(note('zh').language, 'zh-CN', 'the zh note did not store its frontmatter language');
    for (const slug of ['emoji', 'empty', 'fallback', 'shared'] as const) {
      assert.equal(note(slug).language, 'en', `${slug}: the navigation-language fallback was not stored in the DB`);
    }
    assert.equal(note('empty').excerpt, '', 'the heading-only note did not store an empty excerpt');
    assert.ok(
      codePoints(note('emoji').title).some((point) => point > 0xffff),
      'the emoji note title has no astral code point, so the emoji half of this gate measured nothing',
    );
    assert.ok(
      /\p{Script=Han}/u.test(note('emoji').excerpt) && codePoints(note('emoji').excerpt).some((point) => point > 0xffff),
      'the emoji note excerpt has no CJK or no astral code point, so its half of this gate measured nothing',
    );
    assert.ok(/\p{Script=Han}/u.test(note('zh').excerpt), 'the zh note excerpt has no CJK, so its half of this gate measured nothing');

    // Exact code points, compared against the DB strings: strict string
    // equality already implies this, and stating it in code points is what
    // keeps a future refactor from normalizing one side silently.
    assert.deepEqual(
      codePoints(panels.get('emoji')!.excerpt),
      codePoints(note('emoji').excerpt),
      'the emoji note excerpt did not survive as the same code points',
    );
    assert.deepEqual(
      codePoints(panels.get('zh')!.excerpt),
      codePoints(note('zh').excerpt),
      'the zh note excerpt did not survive as the same code points',
    );

    // The values above were produced by a projection query, not by markup that
    // happened to read well: the first hover downloaded the built DB.
    assert.ok(
      sqliteRequests.some((url) => url.includes('/data/site.')),
      'no snapshot request was observed, so the panel content was not proven to come from the built DB',
    );
  });
});

test.concurrent('static note pages carry the same DB title and author-ordered aliases', async () => {
  await site.withPage(async ({ server }) => {
  // Node fetch against the same origin the browser used: the preview is only
  // "correct content" if the static page a reader would land on agrees with the
  // DB the preview read. Titles are plain text (no markup), so containment is
  // exact rather than an escaping guess. The targets are independent, so the
  // five fetches run together rather than serially.
  await Promise.all(
    TARGETS.map(async (slug) => {
      const expected = note(slug);
      const response = await fetch(`${server.origin}/notes/${slug}/`);
      assert.equal(response.status, 200, `/notes/${slug}/ returned ${response.status}`);
      const html = await response.text();

      const escaped = (text: string): string => text.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const heading = /<h1\b[^>]*\bnote-title\b[^>]*>([\s\S]*?)<\/h1>/.exec(html);
      assert.ok(heading !== null, `${slug}: the static page has no note-title heading`);
      assert.equal(heading[1]!.trim(), escaped(expected.title), `${slug}: the static heading is not the DB title`);

      const aliasList = /<ul\b[^>]*\bnote-aliases\b[^>]*>([\s\S]*?)<\/ul>/.exec(html);
      if (expected.aliases.length === 0) {
        assert.equal(aliasList, null, `${slug}: the page rendered an alias list for a note the DB gives none`);
        return;
      }
      assert.ok(aliasList !== null, `${slug}: the DB has aliases but the static page rendered no alias list`);
      const rendered = [...aliasList[1]!.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1]!.trim());
      assert.deepEqual(
        rendered,
        expected.aliases.map(escaped),
        `${slug}: the static page's alias sequence disagrees with the DB ordinal order (non-alphabetical order must not be re-sorted)`,
      );
    }),
  );
  });
});

test.concurrent('unknown, withheld, and external targets stay panel-free and unpublished', async () => {
  await site.withPage(async ({ page, open }) => {
    const externalRequests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).hostname === 'example.com') externalRequests.push(request.url());
    });
    await open('source');
    const panel = page.locator(PANEL);

    // Positive control: without it a hidden panel also passes for a dead script.
    await hoverPreview(page, 'zh');
    await dismiss(page);

    /** Hover a link that must not preview, and assert the panel stays hidden. */
    async function assertNoPanel(label: string, href: string): Promise<void> {
      const link = page.locator(`a[href="${href}"]`).first();
      assert.equal(await link.count(), 1, `${label}: the source page has no ${href} link`);
      await link.hover();
      // Longer than the 120 ms intent delay plus a warm query.
      await page.waitForTimeout(400);
      assert.equal(await panel.isHidden(), true, `${label}: hovering ${href} produced a preview panel`);
      await page.mouse.move(0, 0);
    }
    // Withheld: the link is the accepted live `/private/` anchor, and the
    // snapshot carries no row for it — checked before the hover so a hidden
    // panel is not the only evidence.
    const slugs = snapshotSlugs(site.dist);
    assert.ok(!slugs.includes('withheld'), 'the snapshot published the withheld note');
    await assertNoPanel('withheld', '/private/');

    // Unknown: a note route the build never published. The producer degrades
    // the corpus's `[unknown](/notes/missing/)` to plain text (`resolve-links.ts`:
    // "unresolved still degrades to text: there is no honest destination"), so
    // the property is measured with a probe anchor injected into the live page —
    // the same idiom `rendered-page.test.ts` uses for a heading target the
    // corpus does not contain.
    assert.ok(!slugs.includes('missing'), 'the snapshot carries a `missing` node that the corpus never wrote');
    await page.evaluate(() => {
      const probe = document.createElement('a');
      probe.href = '/notes/missing/';
      probe.id = 'probe-unknown-target';
      probe.textContent = 'probe';
      document.querySelector('main')!.append(probe);
    });
    await assertNoPanel('unknown', '/notes/missing/');

    // External: a different origin is not previewable, and hovering it must not
    // fire a request to that origin (a preview that fetched the target page
    // would be the scrape-the-target design this projection exists to avoid).
    await assertNoPanel('external', 'https://example.com/notes/emoji/');
    assert.deepEqual(externalRequests, [], 'hovering the external link sent a request to its origin');

    // The withheld note's own metadata and body must not be in the projection
    // at all. `snapshotText` is a positive control first: it reads real values.
    const text = snapshotText(site.dist);
    assert.ok(text.includes(note('zh').title), 'snapshotText returned nothing, so the absence checks below are vacuous');
    assert.ok(!text.includes(WITHHELD_TITLE), 'the withheld title reached the snapshot');
    assert.ok(!text.includes(WITHHELD_BODY), 'the withheld body reached the snapshot');
  });
});

