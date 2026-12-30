/**
 * Markdown sanitizer security boundaries (hostile HTML, URL schemes, class/id
 * allowlists, tab order, raw-HTML decoy ids) and Goal 0010 image figures,
 * dimensions, and lead-image loading rules.
 */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import Slugger from 'github-slugger';

import { renderMarkdown } from '../src/lib/markdown.ts';

const FIXTURES = new URL('./fixtures/markdown/', import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), 'utf8');

const KNOWN_ROUTES: Readonly<Record<string, string>> = {
  'other-note': '/notes/other-note/',
  'raw-target': '/notes/raw-target/',
};
const routeForSlug = (slug: string): string | undefined => KNOWN_ROUTES[slug];

const DECORATIVE = '/_assets/' + 'e'.repeat(64) + '-decorative.png';
const IMAGE_URL = `/_assets/${'a'.repeat(64)}-chart.png`;
const PORTRAIT_URL = `/_assets/${'b'.repeat(64)}-portrait.png`;
const WIDE_URL = `/_assets/${'c'.repeat(64)}-screenshot.png`;
const PUBLISHED = new Set([IMAGE_URL, PORTRAIT_URL, WIDE_URL]);

const kitchenSink = await renderMarkdown(fixture('kitchen-sink.md'), {
  routeForSlug,
  publishedAssets: new Set([DECORATIVE]),
});
const hostile = await renderMarkdown(fixture('hostile.md'), { routeForSlug });

// --- Sanitizer & HTML security boundaries -------------------------------------

test('no dangerous construct survives sanitization in the hostile fixture', () => {
  for (const pattern of [
    /<script/i, /<iframe/i, /<object/i, /<embed/i, /<form/i, /<svg/i, /<math/i,
    /<style/i, /<base/i, /<link/i, /<meta/i, /<textarea/i, /<select/i, /<option/i,
    /\son[a-z]+\s*=/i, /\sstyle\s*=/i, /javascript:/i, /vbscript:/i, /data:text\/html/i, /file:\/\//i,
  ]) {
    assert.doesNotMatch(hostile.html, pattern);
  }
});

test('non-text containers are discarded whole, not unwrapped into their text', () => {
  for (const leak of [
    'iframe fallback text', 'object fallback text', 'svg text', 'math text',
    'textarea content', 'option text', 'display: none',
  ]) {
    assert.ok(!hostile.html.includes(leak), `leaked: ${leak}`);
  }
});

test('every obfuscated javascript: URL variant is stripped', async () => {
  for (const href of [
    'javascript:window.alert(1)', 'JaVaScRiPt:window.alert(1)', '&#106;avascript:window.alert(1)',
    '&#x6a;avascript:window.alert(1)', 'javascript&colon;window.alert(1)', 'java\tscript:window.alert(1)',
    'java\nscript:window.alert(1)', '   javascript:window.alert(1)',
    'JAVASCRIPT:window.alert(1)', 'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', 'file:///etc/passwd', '//evil.example/path',
  ]) {
    const { html } = await renderMarkdown(`<a href="${href}">x</a>\n<img src="${href}" alt="y">\n`);
    assert.doesNotMatch(html, /\shref=|\ssrc=/, JSON.stringify(href));
  }
});

test('a NUL-prefixed URL becomes an inert relative reference, not a javascript: URL', async () => {
  // satteri 0.12 substitutes U+FFFD for U+0000 (as the HTML tokenizer does), so
  // `\0javascript:` no longer has a scheme: the anchor keeps a harmless relative
  // href, while the image trips the unpublished-local reference gate.
  const { html } = await renderMarkdown('<a href="\0javascript:window.alert(1)">x</a>\n');
  assert.match(html, /<a href="\uFFFDjavascript:window\.alert\(1\)">x<\/a>/);
  await assert.rejects(
    renderMarkdown('<img src="\0javascript:window.alert(1)" alt="y">\n'),
    /a local image reference reached the renderer without being published/,
  );
});

test('form controls are neutralized into inert checkboxes', () => {
  for (const input of hostile.html.match(/<input[^>]*>/g) ?? []) {
    assert.match(input, /type="checkbox"/);
    assert.match(input, /disabled/);
    assert.doesNotMatch(input, /\bname=|\bvalue=/);
  }
});

test('a raw-HTML button does not survive as a control', async () => {
  assert.doesNotMatch(hostile.html, /<button/i);
  const { html } = await renderMarkdown('<button type="submit" onclick="x()">Send</button>\n');
  assert.doesNotMatch(html, /<button|\sonclick=/i);
  assert.ok(html.includes('Send'));
});

test('only pipeline-emitted classes survive', async () => {
  const { html } = await renderMarkdown(
    '<span class="site-header">a</span><span class="evil-injected">b</span>' +
      '<div class="callout">c</div><p class="brand">d</p>' +
      '<ol class="site-header" start="5"><li class="back-home">e</li></ol>\n',
  );
  for (const injected of ['site-header', 'evil-injected', 'brand', 'back-home', 'callout']) {
    assert.ok(!html.includes(injected), injected);
  }
  const highlighted = await renderMarkdown('```js\nconst a = 1;\n```\n');
  assert.match(highlighted.html, /class="token token-keyword"/);
  for (const [, list] of highlighted.html.matchAll(/<span class="([^"]*)"/g)) {
    for (const name of list.split(/\s+/)) assert.match(name, /^token(?:-[a-z0-9-]+)?$/);
  }
  assert.match((await renderMarkdown('<code class="language-js EVIL">c</code>\n')).html, /<code class="language-js">c<\/code>/);
});

test('body content cannot mint an element id', async () => {
  const { html } = await renderMarkdown(
    '<a id="search-toggle" href="https://x/">a</a>\n\n<li id="search-dialog">b</li>\n\n<h2 id="chosen">c</h2>\n',
  );
  for (const injected of ['search-toggle', 'search-dialog', 'chosen']) assert.ok(!html.includes(injected));
  const collide = await renderMarkdown('## Real\n\n<h2 id="real">Fake</h2>\n');
  assert.equal((collide.html.match(/id="real"/g) ?? []).length, 1);
  assert.match(kitchenSink.html, /id="prose-and-inline-marks"/);
  assert.match(kitchenSink.html, /id="user-content-fn-src"/);
  assert.match(kitchenSink.html, /id="footnote-label"/);
});

test('no allowed tag can carry a body-authored id to the page', async () => {
  const HOOKS = ['search-toggle', 'search-dialog', 'main', 'link-preview', 'scheme-toggle', 'theme-select'];
  const TAGS = [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'u', 'del', 's', 'ins', 'mark', 'sup', 'sub',
    'abbr', 'small', 'span', 'q', 'cite', 'kbd', 'samp', 'var', 'time',
    'bdi', 'bdo', 'wbr', 'ruby', 'rt', 'rp', 'dfn',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'blockquote', 'pre', 'code', 'figure', 'figcaption', 'section', 'div',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'a', 'img', 'input',
  ];
  for (const tag of TAGS) {
    for (const hook of HOOKS) {
      const { html } = await renderMarkdown(`<${tag} id="${hook}">x</${tag}>\n`);
      assert.ok(!html.includes(`id="${hook}"`), `<${tag}> carried id="${hook}"`);
    }
  }
});

test('comments and doctype do not survive', async () => {
  const { html } = await renderMarkdown('<!DOCTYPE html>\n\n<p>a<!-- secret note -->b</p>\n');
  assert.doesNotMatch(html, /secret note|<!/);
});

test('wikilinks are not resolved here; the exporter owns that boundary', async () => {
  const { html } = await renderMarkdown('A [[private-note]] reference.\n');
  assert.doesNotMatch(html, /<a /);
  assert.match(html, /\[\[private-note\]\]/);
});

test('a leading --- is a rule, not swallowed as frontmatter', async () => {
  const { html } = await renderMarkdown('---\ntitle: not frontmatter\n---\n\nBody text.\n');
  assert.match(html, /Body text\./);
  assert.match(html, /not frontmatter/);
});

test('heading attribute syntax cannot choose its own id or class', async () => {
  const { html } = await renderMarkdown('# Real heading { #chosen-id .evil }\n');
  assert.doesNotMatch(html, /id="chosen-id"|class="evil"/);
  assert.match(html, /\{ #chosen-id \.evil \}/);
});

test('a raw-HTML id cannot shadow a heading anchor that follows it', async () => {
  for (const [decoy, heading] of [
    ['<a id="introduction">decoy</a>', 'Introduction'],
    ["<a id='introduction'>decoy</a>", 'Introduction'],
    ['<a id=introduction>decoy</a>', 'Introduction'],
    ['<a id = "introduction">decoy</a>', 'Introduction'],
    ['<a ID="introduction">decoy</a>', 'Introduction'],
    ['<a id="&#105;ntroduction">decoy</a>', 'Introduction'],
    ['<a id="&#x69;ntroduction">decoy</a>', 'Introduction'],
    ['<a id="foo&lowbar;bar">decoy</a>', 'Foo_Bar'],
    ['<a id="foo&UnderBar;bar">decoy</a>', 'Foo_Bar'],
    ['<ul><li id="introduction">decoy</li></ul>', 'Introduction'],
    ['<h2 id="introduction">decoy</h2>', 'Introduction'],
  ] as const) {
    const rendered = await renderMarkdown(`${decoy}\n\n## ${heading}\n`);
    const anchor = rendered.headings[0]?.id;
    const taken = new Slugger().slug(heading);
    assert.ok(anchor && anchor !== taken, decoy);
    assert.match(rendered.html, new RegExp(`<h2 id="${anchor}">${heading}<a class="heading-anchor" href="#${anchor}"`));
    assert.ok(rendered.html.includes('decoy'));
    assert.doesNotMatch(rendered.html, new RegExp(`id="${taken}"`));
  }
});

test('text that is not an id does not move a heading anchor', async () => {
  for (const noise of [
    '<!-- id="introduction" -->',
    '<div data-id="introduction">x</div>',
    '<a title="id=introduction" href="https://example.com/">x</a>',
    '<p>The text id="introduction" written as prose.</p>',
    '<a id="">x</a>',
    '<div id="introduction">x</div>',
    '<span id="introduction">x</span>',
    '<section id="introduction">x</section>',
    '<form><a id="introduction">x</a></form>',
  ]) {
    const rendered = await renderMarkdown(`${noise}\n\n## Introduction\n`);
    assert.equal(rendered.headings[0]?.id, 'introduction', noise);
    assert.match(rendered.html, /<h2 id="introduction">/);
  }
  assert.equal((await renderMarkdown('<a id="">x</a>\n\n## ...\n')).headings[0]?.id, 'section');
});

test('every scrollable block is reachable by keyboard', async () => {
  const { html } = await renderMarkdown('```js\nconst a = 1;\n```\n\n$$\nx\n$$\n\n<pre tabindex="5">raw</pre>\n');
  const blocks = html.match(/<pre[^>]*>/g) ?? [];
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.match(block, /^<pre tabindex="0"(?: |>)/);
  assert.match(html, /<span class="math-display" tabindex="0">/);
});

test('a raw-HTML span cannot claim a place in the tab order', async () => {
  const { html } = await renderMarkdown('<span tabindex="5">decoy</span> and <span class="math-display" tabindex="9">fake</span>\n');
  for (const tag of html.match(/<span[^>]*>/g) ?? []) assert.doesNotMatch(tag, /tabindex="[1-9]/);
});

test('a raw-HTML id cannot steal a generated footnote id', async () => {
  for (const id of ['footnote-label', 'user-content-fn-a', 'user-content-fnref-a']) {
    const { html } = await renderMarkdown(`<a id="${id}">decoy</a>\n\ntext[^a]\n\n[^a]: note\n`);
    assert.match(html, /<p><a>decoy<\/a><\/p>/);
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length, 1);
    const ids = [...html.matchAll(/\sid="([^"]*)"/g)].map(([, v]) => v!);
    for (const [, target] of html.matchAll(/\shref="#([^"]*)"/g)) assert.ok(ids.includes(target!));
  }
});

test('no rendered document contains a duplicate id or a dangling fragment link', async () => {
  for (const source of [
    fixture('kitchen-sink.md'),
    fixture('hostile.md'),
    '<a id="a">x</a>\n\n## A\n\n## A\n\n<span id="a-1">y</span>\n\n## A\n',
    'text[^n]\n\n## Notes\n\n[^n]: a footnote\n',
  ]) {
    const { html } = await renderMarkdown(source, { routeForSlug, publishedAssets: new Set([DECORATIVE]) });
    const ids = [...html.matchAll(/\sid="([^"]*)"/g)].map(([, id]) => id!);
    assert.equal(new Set(ids).size, ids.length);
    for (const [, target] of html.matchAll(/\shref="#([^"]*)"/g)) assert.ok(ids.includes(target!));
  }
});

// --- Image authorization, inline data URIs, & Goal 0010 figures ---------------

test('image embeds always carry explicit alt text', () => {
  assert.match(kitchenSink.html, new RegExp(`<img src="${DECORATIVE}" alt="" loading="eager" decoding="async" />`));
  assert.match(kitchenSink.html, /<img src="https:\/\/example\.com\/diagram\.png" alt="A described diagram" loading="lazy" decoding="async" \/>/);
  const images = kitchenSink.html.match(/<img[^>]*>/g) ?? [];
  assert.ok(images.length > 0);
  for (const image of images) assert.match(image, /\balt="/);
});

test('a local image src the build did not publish stops the render', async () => {
  for (const source of ['decorative.png', './decorative.png', '/decorative.png', '', 'my%20image.png']) {
    await assert.rejects(renderMarkdown(`<img src="${source}" alt="x">\n`), /without being published/);
  }
  const published = await renderMarkdown(`<img src="${DECORATIVE}" alt="x">\n`, { publishedAssets: new Set([DECORATIVE]) });
  assert.match(published.html, new RegExp(`<img src="${DECORATIVE}" alt="x"`));
});

test('an inline image is allowed only as a base64 raster, matching the artifact scanner', async () => {
  for (const safe of ['data:image/png;base64,iVBORw0KGgo=', 'data:image/gif;base64,R0lGOD', 'data:image/webp;base64,UklGRg']) {
    assert.match((await renderMarkdown(`![x](${safe})\n`)).html, /\ssrc="data:image\//);
  }
  for (const unsafe of [
    'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Pg==', 'data:text/html,<script>window.alert(1)</script>',
    'data:,plain', 'data:;base64,PHN2Zz4=', 'data: image/png;base64,ABC', 'data:image/png,notbase64',
  ]) {
    const { html } = await renderMarkdown(`<img src="${unsafe}" alt="x">\n`);
    assert.doesNotMatch(html, /\ssrc=/);
    assert.match(html, /alt="x"/);
  }
  assert.doesNotMatch((await renderMarkdown('<a href="data:image/png;base64,ABC">x</a>\n')).html, /\shref=/);
});

test('an authored title is a visible caption on a standalone image, and alt stays distinct', async () => {
  const { html } = await renderMarkdown(`![A chart of quarterly revenue](${IMAGE_URL} "Figure 1: revenue by quarter")\n`, {
    publishedAssets: PUBLISHED,
  });
  assert.match(
    html,
    new RegExp(
      `<figure class="image-figure"><img src="${IMAGE_URL}" alt="A chart of quarterly revenue" loading="eager" decoding="async" /><figcaption>Figure 1: revenue by quarter</figcaption></figure>`,
    ),
  );
  assert.doesNotMatch(html, /\stitle="/);
});

test('a title that disagrees with alt is still a caption, and alt is not rewritten', async () => {
  const { html } = await renderMarkdown(`![A photograph of a cat](${IMAGE_URL} "A wide screenshot of a command line")\n`, {
    publishedAssets: PUBLISHED,
  });
  assert.match(html, /alt="A photograph of a cat"/);
  assert.match(html, /<figcaption>A wide screenshot of a command line<\/figcaption>/);
  assert.equal((html.match(/<figcaption>/g) ?? []).length, 1);
});

test('alt text alone never becomes a caption, and decorative alt stays empty', async () => {
  for (const [source, alt] of [[`![A described chart](${IMAGE_URL})\n`, 'A described chart'], [`![](${IMAGE_URL})\n`, '']] as const) {
    const { html } = await renderMarkdown(source, { publishedAssets: PUBLISHED });
    assert.doesNotMatch(html, /<figure|<figcaption/);
    assert.match(html, new RegExp(`<img src="${IMAGE_URL}" alt="${alt}" loading="eager" decoding="async" />`));
  }
});

test('tight and loose list items produce the same figure, without double wrapping', async () => {
  const figureOf = (html: string): string[] => html.match(/<figure class="image-figure">[\s\S]*?<\/figure>/g) ?? [];
  const tight = await renderMarkdown(`- ![alt](${IMAGE_URL} "List caption")\n`, { publishedAssets: PUBLISHED });
  const loose = await renderMarkdown(`- ![alt](${IMAGE_URL} "List caption")\n\n- a second item\n`, { publishedAssets: PUBLISHED });
  assert.equal(figureOf(tight.html).length, 1);
  assert.deepEqual(figureOf(tight.html), figureOf(loose.html));
  assert.match(figureOf(tight.html)[0]!, /<figcaption>List caption<\/figcaption>/);
  assert.match(loose.html, /<li>\s*<figure class="image-figure">/);

  const nested = await renderMarkdown(`- outer\n  - ![alt](${IMAGE_URL} "Nested caption")\n`, { publishedAssets: PUBLISHED });
  assert.equal(figureOf(nested.html).length, 1);
  assert.match(nested.html, /<ul>\s*<li><figure class="image-figure">/);

  for (const source of [`- ![a](${IMAGE_URL} "A") ![b](${IMAGE_URL} "B")\n`, `- before ![a](${IMAGE_URL} "A") after\n`]) {
    assert.doesNotMatch((await renderMarkdown(source, { publishedAssets: PUBLISHED })).html, /<figure|<figcaption/);
  }
});

test('the raw-image matrix keeps the lead claims iff the sanitizer keeps the src', async () => {
  for (const src of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', '&#106;avascript:alert(1)', 'javascript&colon;alert(1)',
    'java\tscript:alert(1)', '   javascript:alert(1)', '//evil.example/x.png',
    '\\\\evil.example/x.png', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:image/png;base64,iVBORw0KGgo=', 'http://example.test/x.png', 'https://example.test/x.png',
    'mailto:someone@example.test', 'ftp://example.test/x.png', 'blob:https://example.test/x',
    'tel:+1234567890', 'http://example.test/<!-- -->x.png',
  ]) {
    const tag = ((await renderMarkdown(`<img src="${src.replaceAll('"', '&quot;')}" alt="probe">\n`)).html.match(/<img[^>]*>/) ?? [''])[0]!;
    const kept = /\ssrc=/.test(tag);
    assert.equal(kept, /\sloading=/.test(tag) && /\sdecoding=/.test(tag), `${src}: ${tag}`);
    if (!kept) assert.doesNotMatch(tag, /\swidth=|\sheight=/);
  }
  for (const src of ['', '   ', 'java<!-- -->script:alert(1)', '\0javascript:alert(1)']) {
    await assert.rejects(renderMarkdown(`<img src="${src}" alt="probe">\n`), /without being published/);
  }
});

test('inline and link-wrapped images keep their existing meaning, title included', async () => {
  const inline = await renderMarkdown(`Text before ![an inline chart](${IMAGE_URL} "Inline title") and text after.\n`, { publishedAssets: PUBLISHED });
  assert.doesNotMatch(inline.html, /<figure|<figcaption/);
  assert.match(inline.html, new RegExp(`<img src="${IMAGE_URL}" alt="an inline chart" title="Inline title" loading="eager" decoding="async" />`));

  const linked = await renderMarkdown(`[![a badge](${IMAGE_URL} "Badge title")](https://example.test/target)\n`, { publishedAssets: PUBLISHED });
  assert.doesNotMatch(linked.html, /<figure|<figcaption/);
  assert.match(linked.html, /<a href="https:\/\/example\.test\/target"><img [^>]*title="Badge title"/);
});

test('a title with quotes, angle brackets and a script cannot inject markup into its caption', async () => {
  const { html } = await renderMarkdown(
    `![alt](${IMAGE_URL} "5 &lt; 6 &amp; &quot;quoted&quot; &lt;script&gt;alert(1)&lt;/script&gt;")\n`,
    { publishedAssets: PUBLISHED },
  );
  assert.match(html, /<figcaption>/);
  assert.match(html, /5 &lt; 6 &amp; "quoted" &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script\b|<figcaption>[^<]*<strong>/i);
});

test('a figcaption outside a figure does not survive as caption semantics', async () => {
  const orphan = await renderMarkdown('<figcaption>orphan caption</figcaption>\n');
  assert.doesNotMatch(orphan.html, /<figcaption/);
  assert.match(orphan.html, /<span>orphan caption<\/span>/);

  const paired = await renderMarkdown('<figure><img src="https://example.test/x.png" alt="x"><figcaption>kept</figcaption></figure>\n');
  assert.match(paired.html, /<figure><img src="https:\/\/example\.test\/x\.png" alt="x" loading="eager" decoding="async" \/><figcaption>kept<\/figcaption><\/figure>/);
});

test('intrinsic dimensions reserve space, and the first image stays eager', async () => {
  const rendered = await renderMarkdown(`![portrait](${PORTRAIT_URL})\n\n![wide](${WIDE_URL})\n\n![again](${IMAGE_URL})\n`, {
    publishedAssets: PUBLISHED,
    assetDimensions: new Map([[PORTRAIT_URL, { width: 24, height: 72 }], [WIDE_URL, { width: 480, height: 120 }]]),
  });
  const images = rendered.html.match(/<img[^>]*>/g) ?? [];
  assert.equal(images.length, 3);
  assert.match(images[0]!, /width="24" height="72" loading="eager" decoding="async"/);
  assert.match(images[1]!, /width="480" height="120" loading="lazy" decoding="async"/);
  assert.match(images[2]!, /loading="lazy" decoding="async"/);
  assert.doesNotMatch(images[2]!, /\swidth=|\sheight=/);
});

test('a hostile raw image attribute cannot survive the allowlist or the loading rule', async () => {
  const { html } = await renderMarkdown('<img src="https://example.test/x.png" alt="raw" onerror="window.__pwned=1" style="width:9999px" loading="lazy">\n');
  assert.doesNotMatch(html, /onerror|style=|<script/i);
  assert.match(html, /loading="eager" decoding="async"/);
});

test('a stripped source does not spend the lead image', async () => {
  for (const stripped of [
    'javascript:window.alert(1)', 'file:///etc/passwd', '//evil.example/path',
    'mailto:someone@example.test', 'ftp://example.test/file.png',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
  ]) {
    const { html } = await renderMarkdown(`<img src="${stripped}" alt="junk" loading="lazy" width="9" height="9">\n\n![real](${IMAGE_URL})\n`, {
      publishedAssets: PUBLISHED,
    });
    const images = html.match(/<img[^>]*>/g) ?? [];
    assert.equal(images.length, 2, stripped);
    assert.doesNotMatch(images[0]!, /\ssrc=|\sloading=|\sdecoding=|\swidth=|\sheight=/, stripped);
    assert.match(images[1]!, /loading="eager" decoding="async"/, stripped);
  }
});

test('figure rendering is deterministic', async () => {
  const source = `![alt](${IMAGE_URL} "A stable caption")\n\n![second](${WIDE_URL})\n`;
  const options = { publishedAssets: PUBLISHED, assetDimensions: new Map([[WIDE_URL, { width: 480, height: 120 }]]) };
  assert.equal((await renderMarkdown(source, options)).html, (await renderMarkdown(source, options)).html);
});
