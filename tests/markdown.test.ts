/**
 * Markdown renderer pipeline: GFM constructs, localized chrome, code/math/Mermaid
 * rendering, heading anchors & TOC, route rewriting, page-title deduplication,
 * content flags, determinism, and shipped artifact checks.
 */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { entries, publishedAssets } from '../src/lib/content.ts';
import { TOC_MIN_HEADINGS, defaultRouteForSlug, renderMarkdown, type TocEntry } from '../src/lib/markdown.ts';
import { translate } from '../src/lib/translations.ts';

const FIXTURES = new URL('./fixtures/markdown/', import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), 'utf8');

const KNOWN_ROUTES: Readonly<Record<string, string>> = {
  'other-note': '/notes/other-note/',
  'raw-target': '/notes/raw-target/',
};
const routeForSlug = (slug: string): string | undefined => KNOWN_ROUTES[slug];
const DECORATIVE = '/_assets/' + 'e'.repeat(64) + '-decorative.png';

const kitchenSink = await renderMarkdown(fixture('kitchen-sink.md'), {
  routeForSlug,
  publishedAssets: new Set([DECORATIVE]),
});
const hostile = await renderMarkdown(fixture('hostile.md'), { routeForSlug });

// --- Supported constructs & localized chrome ----------------------------------

test('renders GFM tables with alignment preserved as a data attribute', () => {
  assert.match(kitchenSink.html, /<div[^>]*class="table-scroll"[^>]*tabindex="0"[^>]*><table>/);
  assert.match(kitchenSink.html, /<th data-align="left">Language<\/th>/);
  assert.match(kitchenSink.html, /<th data-align="center">Runs at<\/th>/);
  assert.match(kitchenSink.html, /<th data-align="right">Notes<\/th>/);
  assert.doesNotMatch(kitchenSink.html, /style=/);
});

test('renders footnotes with their backreference section', () => {
  assert.match(kitchenSink.html, /<section data-footnotes class="footnotes">/);
  assert.match(kitchenSink.html, /href="#user-content-fn-src"/);
  assert.match(kitchenSink.html, /href="#user-content-fnref-src"/);
  assert.match(kitchenSink.html, /The synthetic source note\./);
});

test('the footnote section is labelled in the document own language', async () => {
  const source = '# T\n\nOne[^a] and again[^a].\n\n[^a]: The note.\n';
  const expected = {
    en: { heading: 'Footnotes', first: 'Back to reference 1', rerun: 'Back to reference 1-2' },
    'zh-CN': { heading: '脚注', first: '返回正文引用 1', rerun: '返回正文引用 1-2' },
  } as const;

  for (const [language, words] of Object.entries(expected)) {
    const { html } = await renderMarkdown(source, { pageTitle: 'T', chrome: translate(language) });
    assert.ok(html.includes(`id="footnote-label">${words.heading}<`), language);
    for (const label of [words.first, words.rerun]) assert.ok(html.includes(`aria-label="${label}"`), label);
    const other = language === 'en' ? expected['zh-CN'] : expected.en;
    for (const label of [other.heading, other.first]) assert.ok(!html.includes(label), label);
  }
});

test('an untitled diagram is captioned in the document own language', async () => {
  const untitled = '# T\n\n```mermaid\ngraph TD\n  A --> B\n```\n';
  const titled = '# T\n\n```mermaid\n---\ntitle: 部署流程\n---\ngraph TD\n  A --> B\n```\n';
  for (const [language, expected] of [['en', 'Flowchart diagram'], ['zh-CN', 'Flowchart 图示']] as const) {
    const { html } = await renderMarkdown(untitled, { pageTitle: 'T', chrome: translate(language) });
    assert.equal(/<figcaption[^>]*>([^<]*)<\/figcaption>/.exec(html)?.[1], expected);
  }
  for (const language of ['en', 'zh-CN'] as const) {
    const { html } = await renderMarkdown(titled, { pageTitle: 'T', chrome: translate(language) });
    assert.equal(/<figcaption[^>]*>([^<]*)<\/figcaption>/.exec(html)?.[1], '部署流程');
  }
});

test('a heading anchor is named for its heading, without surrounding whitespace', async () => {
  for (const [body, heading] of [
    ['## Status <!-- note -->\n\nx\n', 'Status'],
    ['## ![icon](https://example.test/x.png) Overview\n\nx\n', 'Overview'],
    ['## Plain Heading\n\nx\n', 'Plain Heading'],
    ['## `code` in a heading\n\nx\n', 'code in a heading'],
  ] as const) {
    const { html } = await renderMarkdown(`# T\n\n${body}`, { pageTitle: 'T', chrome: translate('zh-CN') });
    assert.equal(/<a class="heading-anchor"[^>]*aria-label="([^"]*)"/.exec(html)?.[1], `跳转到章节：${heading}`);
  }
});

test('renders task lists as disabled checkboxes, never interactive', () => {
  assert.match(kitchenSink.html, /<ul class="contains-task-list">/);
  assert.match(kitchenSink.html, /<input type="checkbox" disabled aria-label="Unchecked item" \/> Unchecked item/);
  assert.match(kitchenSink.html, /<input type="checkbox" disabled aria-label="Checked item" checked \/> Checked item/);
});

test('a task checkbox is named by its own item, in every list shape', async () => {
  const nested = await renderMarkdown('- [ ] Parent task\n  - [ ] Child A\n  - [x] Child B\n');
  assert.deepEqual(
    [...nested.html.matchAll(/aria-label="([^"]*)"/g)].map(([, label]) => label),
    ['Parent task', 'Child A', 'Child B'],
  );
  const loose = await renderMarkdown('- [ ] First\n\n- [x] Second\n');
  assert.match(loose.html, /<p><input type="checkbox" disabled aria-label="First" \/>/);
  assert.match(loose.html, /aria-label="Second" checked/);
});

test('a task checkbox is named in the document s own language, and boundedly', async () => {
  assert.match((await renderMarkdown('- [ ] 写文档\n')).html, /aria-label="写文档"/);
  assert.match((await renderMarkdown('- [x] Ship **the** release\n')).html, /aria-label="Ship the release" checked/);

  const longLabel = /aria-label="([^"]*)"/.exec((await renderMarkdown(`- [ ] ${'x'.repeat(400)}\n`)).html)?.[1];
  assert.ok(longLabel && longLabel.length < 200 && longLabel.endsWith('…'));
  assert.match((await renderMarkdown(`- [ ] ${'a'.repeat(119)}😀 tail\n`)).html, /aria-label="a{119}😀…"/);

  const rawLabel = /aria-label="([^"]*)"/.exec((await renderMarkdown(`<input aria-label="${'A'.repeat(5000)}">\n`)).html)?.[1];
  assert.ok(rawLabel !== undefined && rawLabel.length < 200);
});

test('renders callouts with kind and promoted title, leaving plain quotes alone', () => {
  assert.match(
    kitchenSink.html,
    /<blockquote class="callout callout-note" data-callout="note">\s*<p><strong class="callout-title">Callout with a title<\/strong>/,
  );
  assert.match(kitchenSink.html, /<blockquote class="callout callout-warning" data-callout="warning">/);
  assert.doesNotMatch(kitchenSink.html, /\[!note\]|\[!warning\]/);
  assert.match(kitchenSink.html, /<blockquote>\s*<p>An ordinary blockquote/);
});

test('highlights code fences at build time with class-only markup', () => {
  assert.match(kitchenSink.html, /<figure class="code-block" data-code-language="js"><pre tabindex="0"><code class="language-js">/);
  assert.match(kitchenSink.html, /<span class="token token-keyword">const<\/span>/);
  assert.doesNotMatch(kitchenSink.html, /style="color/);
});

test('a code block is a bare figure with no dead controls', () => {
  assert.equal((kitchenSink.html.match(/<figure class="code-block"[^>]*>/g) ?? []).length, 2);
  assert.doesNotMatch(kitchenSink.html, /<button|data-copy-code|>Copy</i);
});

test('an unlabelled fence is still a code block', () => {
  assert.match(
    kitchenSink.html,
    /<figure class="code-block" data-code-language="plaintext"><pre tabindex="0"><code class="language-plaintext">plain fence with no language<\/code><\/pre>/,
  );
});

test('inline marks and external links survive', () => {
  for (const pattern of [
    /<strong>bold<\/strong>/,
    /<em>emphasis<\/em>/,
    /<del>strikethrough<\/del>/,
    /<code>inline code<\/code>/,
    /<a href="https:\/\/example\.com\/docs\/">public link<\/a>/,
  ]) {
    assert.match(kitchenSink.html, pattern);
  }
});

test('a Mermaid fence emits a build-time rendered figure', () => {
  assert.equal(kitchenSink.hasMermaid, true);
  assert.match(kitchenSink.html, /<figure class="diagram" data-diagram="mermaid">/);
  assert.match(kitchenSink.html, /<svg\b[^>]*aria-label="Flowchart diagram"/);
  assert.doesNotMatch(kitchenSink.html, /<script|<style|\sstyle="/i);
});

test('math emits build-time MathML and leaves single dollars literal', () => {
  assert.equal(kitchenSink.hasMath, true);
  assert.match(kitchenSink.html, /\$5 to \$10/);
  assert.match(kitchenSink.html, /<span class="math-display" tabindex="0"><math\b/);
  assert.match(kitchenSink.html, /<math[^>]*\sdisplay="block"/);
  assert.match(kitchenSink.html, /<mi>m<\/mi>/);
  assert.match(kitchenSink.html, /<math\b[^>]*data-pagefind-ignore/);
  assert.doesNotMatch(kitchenSink.html, /<code\b[^>]*class="language-math"|data-code-language="math"/);
});

test('math inside a heading or task item leaves no TeX in derived text', async () => {
  const heading = await renderMarkdown(String.raw`## Map $$f:\mathbb{R} \to \mathbb{C}$$` + '\n\nBody.\n', { pageTitle: 'x' });
  assert.match(heading.html, /<math\b/);
  assert.doesNotMatch(heading.html, /\\mathbb|renderedMathPlaceholder/);

  const linked = await renderMarkdown(String.raw`## Map $$x$$` + '\n\nBody.\n', { pageTitle: 'x' });
  assert.match(linked.html, /id="map-x"/);

  const matchingTitle = await renderMarkdown(String.raw`# On $$x^2$$` + '\n\nBody.\n', { pageTitle: 'On' });
  assert.match(matchingTitle.html, /<h1\b[^>]*>On /);
  assert.match(matchingTitle.html, /<math\b/);

  const task = await renderMarkdown(String.raw`- [ ] Prove $$f:\mathbb{R} \to \mathbb{C}$$ now` + '\n', { pageTitle: 'x' });
  assert.match(task.html, /<math\b/);
  assert.doesNotMatch(task.html, /\\mathbb|renderedMathPlaceholder/);
  assert.match(task.html, /aria-label="Prove now"/);
});

test('unsupported plugin syntax renders as inert source, not executed', () => {
  for (const language of ['dataview', 'dataviewjs', 'tasks']) {
    assert.match(hostile.html, new RegExp(`data-code-language="${language}"`));
  }
  assert.match(hostile.html, /LIST FROM #private/);
  assert.doesNotMatch(hostile.html, /<script/i);
});

test('an unknown fence language is escaped rather than passed through as HTML', async () => {
  const rendered = await renderMarkdown('```nosuchlang\n<script>window.alert(1)</script>\n```\n');
  assert.match(rendered.html, /&lt;script&gt;window\.alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(rendered.html, /<script/i);
  assert.match(rendered.html, /data-code-language="nosuchlang"/);
});

test('a fence language Prism spells differently is still highlighted', async () => {
  const rendered = await renderMarkdown('```cmd\ndel temp.pem\n```\n');
  assert.match(rendered.html, /<span class="token token-keyword">del<\/span>/);
  assert.match(rendered.html, /data-code-language="cmd"/);
  assert.match(rendered.html, /class="language-cmd"/);
});

// --- Heading anchors, TOC, & pageTitle deduplication --------------------------

test('heading anchor ids are slugified, deduplicated, and linked', () => {
  const ids = kitchenSink.headings.map((h) => h.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('prose-and-inline-marks') && ids.includes('混合-mixed-标题'));
  for (const { id } of kitchenSink.headings) {
    assert.match(kitchenSink.html, new RegExp(`id="${id}"`));
    assert.ok(kitchenSink.html.includes(`<a class="heading-anchor" href="#${id}"`));
  }
});

test('repeated heading text yields distinct, stable ids', async () => {
  const source = '## Repeat\n\n## Repeat\n\n## Repeat\n';
  const first = await renderMarkdown(source);
  assert.deepEqual(first.headings.map((h) => h.id), ['repeat', 'repeat-1', 'repeat-2']);
  assert.deepEqual((await renderMarkdown(source)).headings, first.headings);
});

test('slugger state does not leak across renders', async () => {
  const a = await renderMarkdown('## Shared\n');
  const b = await renderMarkdown('## Shared\n');
  assert.deepEqual(a.headings, b.headings);
  assert.equal(b.headings[0]?.id, 'shared');
});

test('a heading with no sluggable text still gets a usable anchor', async () => {
  const ids = (await renderMarkdown('## ...\n\n## ???\n')).headings.map((h) => h.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.notEqual(id, '');
});

test('an unsluggable heading does not steal the id of a real one', async () => {
  for (const source of ['## ...\n\n## Section\n', '## Section\n\n## ...\n']) {
    const rendered = await renderMarkdown(source);
    const ids = rendered.headings.map((h) => h.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.equal((rendered.html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length, 1);
  }
});

test('generated footnote heading stays out of the heading tree', () => {
  assert.ok(!kitchenSink.headings.some((h) => h.id === 'footnote-label'));
  assert.match(kitchenSink.html, /id="footnote-label"/);
});

test('table of contents nests by depth', () => {
  assert.equal(kitchenSink.toc.length, 1);
  assert.equal(kitchenSink.toc[0]?.id, 'kitchen-sink');
  const nested = kitchenSink.toc[0]?.children.find((c) => c.id === '混合-mixed-标题');
  assert.equal(nested?.children[0]?.id, 'nested-subsection');
});

test('short pages get no table of contents but keep their headings', async () => {
  const short = await renderMarkdown('# Only\n\nBody.\n');
  assert.deepEqual(short.toc, []);
  assert.equal(short.headings.length, 1);
  const atThreshold = await renderMarkdown('# A\n\n## B\n\n## C\n');
  assert.equal(atThreshold.headings.length, TOC_MIN_HEADINGS);
  assert.ok(atThreshold.toc.length > 0);
});

test('a page starting at h2 still produces a tree', async () => {
  const rendered = await renderMarkdown('## A\n\n### B\n\n## C\n');
  assert.deepEqual(rendered.toc.map((e) => e.id), ['a', 'c']);
  assert.deepEqual(rendered.toc[0]?.children.map((e) => e.id), ['b']);
});

test('an irregular heading structure never drops a heading from the tree', async () => {
  const flatten = (list: readonly TocEntry[]): string[] => list.flatMap((e) => [e.id, ...flatten(e.children)]);
  for (const source of [
    '# A\n\n#### B\n\n## C\n',
    '#### A\n\n# B\n\n## C\n',
    '###### A\n\n##### B\n\n#### C\n',
    '# A\n\n## B\n\n### C\n\n# D\n\n## E\n',
  ]) {
    const rendered = await renderMarkdown(source);
    assert.deepEqual(flatten(rendered.toc), rendered.headings.map((h) => h.id));
  }
});

test('the body heading that restates the page title is removed', async () => {
  const rendered = await renderMarkdown('# My Note\n\n## Section\n\nBody.\n', { pageTitle: 'My Note' });
  assert.doesNotMatch(rendered.html, /<h1|My Note/);
  assert.deepEqual(rendered.headings.map((h) => h.id), ['section']);
  assert.doesNotMatch((await renderMarkdown('#   My Note  \n\n## Section\n', { pageTitle: 'My Note' })).html, /<h1/);
});

test('the removed heading reserves no id, so a later heading of that name is clean', async () => {
  const rendered = await renderMarkdown('# My Note\n\n## Intro\n\n## My Note\n', { pageTitle: 'My Note' });
  assert.deepEqual(rendered.headings.map((h) => h.id), ['intro', 'my-note']);
  assert.match(rendered.html, /<h2 id="my-note">My Note/);
});

test('a body h1 that is not the title is left exactly as authored', async () => {
  const rendered = await renderMarkdown('# Something Else\n\n## Section\n', { pageTitle: 'My Note' });
  assert.match(rendered.html, /<h1 id="something-else">Something Else/);
  assert.deepEqual(rendered.headings.map((h) => [h.depth, h.id]), [[1, 'something-else'], [2, 'section']]);
});

test('a second h1 further down the body keeps its level and its subtree', async () => {
  const rendered = await renderMarkdown('# My Note\n\n## A\n\n# Part Two\n\n## Section\n\n### Deep\n', { pageTitle: 'My Note' });
  assert.match(rendered.html, /<h1 id="part-two">Part Two/);
  assert.deepEqual(rendered.headings.map((h) => h.depth), [2, 1, 2, 3]);
  assert.deepEqual(rendered.toc.map((e) => e.id), ['a', 'part-two']);
  assert.deepEqual(rendered.toc[1]?.children.map((e) => e.id), ['section']);
  assert.deepEqual(rendered.toc[1]?.children[0]?.children.map((e) => e.id), ['deep']);
});

test('every heading in the tree still has an anchor on the page', async () => {
  for (const source of [
    '# My Note\n\n## A\n\n### B\n',
    '# Other\n\n## A\n\n# My Note\n\n## B\n',
    '## A\n\n## B\n\n## C\n',
    '# My Note\n\n## My Note\n\n## A\n',
  ]) {
    const rendered = await renderMarkdown(source, { pageTitle: 'My Note' });
    for (const heading of rendered.headings) assert.ok(rendered.html.includes(`id="${heading.id}"`));
  }
});

test('without a page title the body is rendered exactly as before', async () => {
  const rendered = await renderMarkdown('# My Note\n\n## Section\n\n# Another\n');
  assert.match(rendered.html, /<h1 id="my-note">My Note/);
  assert.match(rendered.html, /<h1 id="another">Another/);
  assert.deepEqual(rendered.headings.map((h) => h.depth), [1, 2, 1]);
});

// --- Route mapping, flags, determinism, & shipped artifact --------------------

test('internal links are rewritten through the injected mapping', () => {
  assert.match(kitchenSink.html, /<a href="\/notes\/other-note\/">internal note link<\/a>/);
  assert.match(kitchenSink.html, /<a href="\/notes\/other-note\/#a-heading">internal heading link<\/a>/);
  assert.match(kitchenSink.html, /<a href="https:\/\/example\.com\/">external link<\/a>/);
});

test('raw-HTML internal links are rewritten too', async () => {
  assert.match((await renderMarkdown('<a href="/raw-target/">raw</a>\n', { routeForSlug })).html, /href="\/notes\/raw-target\/"/);
});

test('the default mapping keeps today’s route shape', async () => {
  assert.equal(defaultRouteForSlug('some-note'), '/some-note/');
  assert.match((await renderMarkdown('[x](/some-note/)\n')).html, /href="\/some-note\/"/);
});

test('an unmapped slug is left alone rather than pointed at the site root', async () => {
  assert.match((await renderMarkdown('[x](/unknown-note/)\n', { routeForSlug })).html, /href="\/unknown-note\/"/);
});

test('non-note paths are not treated as slugs', async () => {
  const rendered = await renderMarkdown(
    '[a](/deep/path/) [b](/other-note/extra/) [c](/Other-Note/) [d](/)\n',
    { routeForSlug: () => '/notes/rewritten/' },
  );
  for (const href of ['/deep/path/', '/other-note/extra/', '/Other-Note/', '/']) {
    assert.ok(rendered.html.includes(`href="${href}"`));
  }
});

test('a mapping returning a dangerous route is still sanitized', async () => {
  for (const route of ['javascript:window.alert(1)', 'data:text/html,<script>x</script>', '//evil.example/']) {
    assert.doesNotMatch((await renderMarkdown('[x](/other-note/)\n', { routeForSlug: () => route })).html, /\shref=/);
  }
});

test('sanitization runs after the rewrite, so a rewritten href is re-checked', async () => {
  const rendered = await renderMarkdown('[x](/other-note/#frag)\n', { routeForSlug: () => 'https://example.com/notes/x/' });
  assert.match(rendered.html, /href="https:\/\/example\.com\/notes\/x\/#frag"/);
});

test('content flags reflect what the page actually contains', async () => {
  assert.equal(kitchenSink.hasCode, true);
  assert.equal(kitchenSink.hasMath, true);
  assert.equal(kitchenSink.hasMermaid, true);

  const prose = await renderMarkdown('Just prose, with `inline code` only.\n');
  assert.equal(prose.hasCode, false);
  assert.equal(prose.hasMath, false);
  assert.equal(prose.hasMermaid, false);

  const displayMath = await renderMarkdown('$$\na + b\n$$\n');
  assert.equal(displayMath.hasMath, true);
  assert.equal(displayMath.hasCode, false);
});

test('a Mermaid-only page does not claim to contain code', async () => {
  const rendered = await renderMarkdown('```mermaid\ngraph TD; A-->B;\n```\n');
  assert.equal(rendered.hasMermaid, true);
  assert.equal(rendered.hasCode, false);
});

test('rendering the same fixture twice yields byte-identical output', async () => {
  for (const name of ['kitchen-sink.md', 'hostile.md']) {
    const source = fixture(name);
    const opts = { routeForSlug, publishedAssets: new Set([DECORATIVE]) };
    const first = await renderMarkdown(source, opts);
    const second = await renderMarkdown(source, opts);
    assert.equal(second.html, first.html);
    assert.deepEqual(second.headings, first.headings);
    assert.deepEqual(second.toc, first.toc);
  }
});

test('concurrent renders do not contaminate each other', async () => {
  const source = fixture('kitchen-sink.md');
  const assets = { routeForSlug, publishedAssets: new Set([DECORATIVE]) };
  const [a, b, c] = await Promise.all([
    renderMarkdown(source, assets),
    renderMarkdown('## Shared\n\n## Shared\n', { routeForSlug }),
    renderMarkdown(source, assets),
  ]);
  assert.equal(c.html, a.html);
  assert.deepEqual(b.headings.map((h) => h.id), ['shared', 'shared-1']);
});

test('highlighting does not depend on what other pages the build rendered first', async () => {
  // Prism's grammar registry is a process-wide singleton, and components such
  // as `jsdoc`, `js-extras`, and `css-extras` permanently mutate other grammars
  // when loaded. Without eager loading at module init, identical `js` fences
  // render differently depending on page order — a silent determinism break.
  const probe = '```js\n/** @param a */\nreturn 1;\n```\n';
  const before = await renderMarkdown(probe);
  for (const contaminant of ['jsdoc', 'js-extras', 'js-templates', 'css-extras', 'phpdoc']) {
    await renderMarkdown(`\`\`\`${contaminant}\nx\n\`\`\`\n`);
  }
  assert.equal(
    (await renderMarkdown(probe)).html,
    before.html,
    'rendering a different language changed a js fence',
  );
});

test('the shipped artifact renders clean of residue markers', async () => {
  for (const entry of entries) {
    const { html } = await renderMarkdown(entry.markdown, { routeForSlug, publishedAssets });
    for (const pattern of [/\[\[/, /<script/i, /\son[a-z]+\s*=/i, /javascript:/i, /file:\/\//i, /(?<![A-Za-z])[A-Za-z]:[\\/]/]) {
      assert.doesNotMatch(html, pattern, `entry "${entry.slug}" leaked ${pattern}`);
    }
  }
});

test('every fence in the shipped artifact resolves to a real grammar', async () => {
  const unhighlighted = async (markdown: string): Promise<string[]> => {
    const { html } = await renderMarkdown(markdown, { routeForSlug, publishedAssets });
    return (html.match(/<figure class="code-block"[^>]*>[\s\S]*?<\/figure>/g) ?? [])
      .filter((figure) => !/data-code-language="(?:plaintext|text)"/.test(figure) && !/class="token /.test(figure))
      .map((figure) => figure.slice(0, 160));
  };
  assert.equal((await unhighlighted('```nosuchlanguage\nx = 1\n```\n')).length, 1);
  for (const entry of entries) assert.deepEqual(await unhighlighted(entry.markdown), [], entry.slug);
});
