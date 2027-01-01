/**
 * Reference-style links resolve through the same path as inline links.
 *
 * **The defect this exists for.** `scripts/resolve-links.ts` visited only `link`
 * and `image` nodes, so a `linkReference` or `imageReference` kept whatever
 * destination its `definition` carried. Measured on the unfixed walk:
 *
 *     See [s][x].  [x]: drafts/secret.md   ->  <a href="drafts/secret.md">s</a>, no finding
 *     See [b][y].  [y]: b.md               ->  <a href="b.md">b</a>, outgoing []
 *
 * The first is a withheld target that neither reached `/private/` nor degraded;
 * the second a live anchor with no DB edge, which breaks the defining equality
 * in `docs/core-design/content-semantics.md` ("the distinct published
 * cross-note destinations in an article equal that note's outgoing DB query").
 *
 * Each gate asserts the rendered HTML as well as the edge set, because a
 * rewritten body that the renderer reads differently is what a reader gets.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Window } from 'happy-dom';
import { markdownToMdast, type MdastNode } from 'satteri';

import { indexCorpus, type CorpusFile } from '../src/lib/link-resolution.ts';
import { WITHHELD_ROUTE } from '../src/lib/route-path.ts';
import { classifyImageSource } from '../src/lib/media.ts';
import { resolveLinksIn } from '../scripts/resolve-links.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import { virtualAssetUrl, virtualPublisher } from './support/graph-publisher.ts';

const CORPUS: readonly CorpusFile[] = [
  { path: 'src.md', slug: 'src' },
  { path: 'notes/beta.md', slug: 'notes-beta' },
  { path: 'drafts/secret plan.md', slug: undefined },
  { path: 'assets/chart.png', slug: undefined },
];

/** The URL `assets/chart.png` publishes as; the walk itself never hashes it. */
const CHART_URL = virtualAssetUrl('b', 'chart.png');

/** The corpus's one media file, resolved the way the producer resolves it. */
const publisher = virtualPublisher(new Map([['assets/chart.png', CHART_URL]]));

/** Resolve one body written as `src.md`, then render what it became. */
async function run(body: string) {
  const result = await resolveLinksIn(body, 'src.md', indexCorpus(CORPUS), 'src', (slug) => `/${slug}/`, publisher);
  // The renderer refuses a local image `src` the build did not publish, so the
  // one asset this corpus has is handed to it. That is what the note page does
  // with the artifact's own list.
  const { html } = await renderMarkdown(result.markdown, { publishedAssets: new Set([CHART_URL]) });
  return { ...result, html };
}

/** Every `href` the rendered HTML carries, in order. */
function hrefs(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((match) => match[1] ?? '');
}

test('a reference to a published note renders its route and contributes the edge', async () => {
  for (const [body, what] of [
    ['See [the beta note][b] now.\n\n[b]: notes/beta.md\n', 'a full reference'],
    ['See [B] now.\n\n[b]: notes/beta.md "A title"\n', 'a shortcut reference, case-folded, with a title'],
    ['See [b][] now.\n\n[b]:\n  <notes/beta.md>\n', 'a collapsed reference to a multi-line definition'],
    ['> See [t][b] now.\n>\n> [b]: notes/beta.md\n', 'a reference inside a blockquote'],
  ] as const) {
    const result = await run(body);
    assert.deepEqual(hrefs(result.html), ['/notes-beta/'], `${what}: ${result.html}`);
    assert.deepEqual(result.outgoing, ['notes-beta'], `${what}: the anchor has no edge`);
    assert.deepEqual(result.findings, [], what);
  }

  // A heading fragment stays on the href and off the edge, as it does inline.
  const fragment = await run('See [h][b].\n\n[b]: notes/beta.md#Some%20Heading\n');
  assert.deepEqual(hrefs(fragment.html), ['/notes-beta/#some-heading'], fragment.html);
  assert.deepEqual(fragment.outgoing, ['notes-beta']);

  // The first definition wins, as CommonMark (and the renderer) reads it.
  const duplicate = await run('See [t][b].\n\n[b]: notes/beta.md\n[B]: drafts/secret%20plan.md\n');
  assert.deepEqual(hrefs(duplicate.html), ['/notes-beta/'], duplicate.html);
  assert.deepEqual(duplicate.outgoing, ['notes-beta']);
});

test('a reference to a withheld note links /private/, keeps its label, and makes no edge', async () => {
  const result = await run('See [my plan][x] here.\n\n[x]: drafts/secret%20plan.md\n');
  assert.deepEqual(hrefs(result.html), [WITHHELD_ROUTE], result.html);
  assert.match(result.html, new RegExp(`<a href="${WITHHELD_ROUTE}">my plan</a>`));
  assert.deepEqual(result.outgoing, [], 'a withheld target made an edge');
  assert.deepEqual(
    result.findings.map((finding) => finding.outcome),
    ['unpublished'],
    'not reported as withheld',
  );
  // The withheld destination reaches neither the rendered page nor the body
  // handed onward — the definition line is rewritten too.
  for (const path of ['drafts/secret', 'secret%20plan']) {
    assert.ok(!result.markdown.includes(path), `${path} survived in the body`);
    assert.ok(!result.html.includes(path), `${path} survived in the page`);
  }
});

test('a reference-style image publishes through its definition', async () => {
  // The reference form takes the media pipeline, not the note resolver: its
  // destination is a source path this build never publishes, so both the
  // reference and the definition have to point at the asset's URL afterwards.
  const result = await run('See ![a chart][c] here.\n\n[c]: assets/chart.png\n');
  assert.deepEqual(result.outgoing, [], 'an image reference made a note edge');
  assert.deepEqual(result.mediaFailures, []);
  assert.match(result.html, new RegExp(`<img src="${CHART_URL}" alt="a chart"`), result.html);
  // Both halves of the reference: the inline rewrite and the definition line.
  assert.ok(!result.markdown.includes('assets/chart'), result.markdown);
  assert.ok(result.markdown.includes(`[c]: ${CHART_URL}`), result.markdown);
});

/** Parse one body with the features the rewrite itself enables. */
function tree(markdown: string): MdastNode {
  return markdownToMdast(markdown, { features: { wikilinks: true, gfm: true } }) as MdastNode;
}

/** Every image-bearing node in one body, in document order, as the parser reads it. */
function images(markdown: string): { type: 'image' | 'imageReference'; alt: string; title: string | null; url: string }[] {
  const found: { type: 'image' | 'imageReference'; alt: string; title: string | null; url: string }[] = [];
  const walk = (node: MdastNode): void => {
    if (node.type === 'image') {
      found.push({ type: 'image', alt: node.alt ?? '', title: node.title ?? null, url: node.url ?? '' });
    } else if (node.type === 'imageReference') {
      // A reference node carries no title or destination of its own; both live
      // on its definition, which the rewrite reads and the tests inspect there.
      found.push({ type: 'imageReference', alt: node.alt ?? '', title: null, url: '' });
    }
    for (const child of ('children' in node ? node.children : []) as MdastNode[]) walk(child);
  };
  walk(tree(markdown));
  return found;
}

/** Every `definition` node in one body, with its label, destination and title. */
function definitions(markdown: string): { identifier: string; url: string; title: string | null }[] {
  const found: { identifier: string; url: string; title: string | null }[] = [];
  const walk = (node: MdastNode): void => {
    if (node.type === 'definition') {
      found.push({ identifier: node.identifier ?? '', url: node.url ?? '', title: node.title ?? null });
    }
    for (const child of ('children' in node ? node.children : []) as MdastNode[]) walk(child);
  };
  walk(tree(markdown));
  return found;
}

/**
 * One reusable HTML parser for the rendered `alt` and `title`.
 *
 * Both attributes are HTML-escaped by the renderer, so comparing them as bytes
 * would compare the renderer's escaping rather than the text a reader gets.
 * happy-dom is a devDependency, and this file is its only consumer; it is a
 * real HTML parser, so this is not a decoder written to agree with the emitter.
 */
const htmlWindow = new Window();

/**
 * The `alt`, `title` and visible caption each `<img>` carries after the shipped
 * renderer.
 *
 * Goal 0010 promotes a titled standalone image to `figure > img + figcaption`,
 * so the title moves out of the attribute and into the caption's text. These
 * resolver tests are about the title *text* surviving its Markdown round trip,
 * not about where the renderer places it; recording both fields lets them assert
 * the value without pinning one output shape.
 */
function renderedImages(html: string): { alt: string; title: string | null; caption: string | null }[] {
  htmlWindow.document.body.innerHTML = html;
  return [...htmlWindow.document.querySelectorAll('img')].map((image) => ({
    alt: image.getAttribute('alt') ?? '',
    title: image.getAttribute('title'),
    caption: image.closest('figure')?.querySelector('figcaption')?.textContent ?? null,
  }));
}

/**
 * Source spellings and the alt each one decodes to.
 *
 * The rewrite re-emits the **decoded** `alt`, not the source text, so the
 * property these rows assert is: parse the authored image, remember its `alt`,
 * rewrite, parse the result, and get that same `alt` back — plus the renderer's
 * `alt` attribute decoding to it. Written as source rather than generated from
 * `alt`, because a generator would encode this file's belief about escaping and
 * could agree with the bug; the expected value is what the repo's parser says
 * the source means, checked before the rewrite runs.
 *
 * The rows are grouped by the construct the decoded text can accidentally
 * re-open: character references, emphasis and code spans, raw HTML, the label
 * delimiters, backslash runs, GFM strikethrough/tables, control characters, and
 * honest text that must not change. A code-span or emphasis row whose source
 * already lost the markers (for example `![a*b*c]` with no escapes) is kept so
 * the parser fact is visible: its `alt` is already `abc`, and the property is
 * still `abc` after the rewrite.
 */
const LABEL_ROWS: readonly { readonly source: string; readonly alt: string }[] = [
  // Character references: an alt containing entity text must not decode twice.
  { source: '![literal &amp;copy;](assets/chart.png)', alt: 'literal &copy;' },
  { source: '![literal &#169;](assets/chart.png)', alt: 'literal ©' },
  { source: '![literal &amp;#169;](assets/chart.png)', alt: 'literal &#169;' },
  { source: '![literal &amp;amp;](assets/chart.png)', alt: 'literal &amp;' },
  { source: '![bare &](assets/chart.png)', alt: 'bare &' },
  // Emphasis: an author's escapes survive the parser but not a raw re-emit.
  { source: '![a\\*b\\*c](assets/chart.png)', alt: 'a*b*c' },
  { source: '![a*b*c](assets/chart.png)', alt: 'abc' },
  { source: '![\\_\\_x\\_\\_](assets/chart.png)', alt: '__x__' },
  { source: '![snake\\_case](assets/chart.png)', alt: 'snake_case' },
  // Code spans: the delimiters are discarded, so a literal one needs escaping.
  { source: '![tick `x`](assets/chart.png)', alt: 'tick x' },
  { source: '![tick \\`x\\`](assets/chart.png)', alt: 'tick `x`' },
  // Raw HTML and comments, which would be reparsed as markup.
  { source: '![<b>x</b>](assets/chart.png)', alt: '<b>x</b>' },
  { source: '![<!-- c -->](assets/chart.png)', alt: '<!-- c -->' },
  // The label delimiters themselves.
  { source: '![\\[x\\] y](assets/chart.png)', alt: '[x] y' },
  // Backslash runs: round-2 rows, kept green.
  { source: '![mix \\\\\\]](assets/chart.png)', alt: 'mix \\]' },
  { source: '![mix \\\\\\\\\\[ x](assets/chart.png)', alt: 'mix \\\\[ x' },
  { source: '![ends with \\\\](assets/chart.png)', alt: 'ends with \\' },
  // GFM constructs, math and ordinary punctuation.
  { source: '![a | b](assets/chart.png)', alt: 'a | b' },
  { source: '![math $$x$$ here](assets/chart.png)', alt: 'math $$x$$ here' },
  { source: '![wow!](assets/chart.png)', alt: 'wow!' },
  { source: '![~~gone~~](assets/chart.png)', alt: 'gone' },
  { source: '![\\~\\~gone\\~\\~](assets/chart.png)', alt: '~~gone~~' },
  // A non-breaking space is text, not syntax.
  { source: '![a\u00a0b](assets/chart.png)', alt: 'a\u00a0b' },
  // Control characters the parser preserves only when they do not become line
  // structure; a raw newline would let `#` or a blank line break the construct.
  { source: '![a&#10;#b](assets/chart.png)', alt: 'a\n#b' },
  { source: '![a&#10;&#10;b](assets/chart.png)', alt: 'a\n\nb' },
  { source: '![a&#13;b](assets/chart.png)', alt: 'a\rb' },
  // Whitespace at the edges of the label.
  { source: '![  leading and trailing  ](assets/chart.png)', alt: '  leading and trailing  ' },
  // A decoded run of two backslashes before ordinary text: the C4 row. Emitted
  // raw it re-parsed as one, because each pair escapes itself.
  { source: '![\\\\\\\\x](assets/chart.png)', alt: '\\\\x' },
  // A quote is inert in a label but is the title's delimiter; one shared set
  // escapes it in both fields.
  { source: '![a "b" c](assets/chart.png)', alt: 'a "b" c' },
  // Honest labels: the text must reach the reader unchanged.
  { source: '![C++ & C#](assets/chart.png)', alt: 'C++ & C#' },
  { source: '![A & B](assets/chart.png)', alt: 'A & B' },
  { source: '![50%](assets/chart.png)', alt: '50%' },
  { source: '![图 1](assets/chart.png)', alt: '图 1' },
];

/**
 * Title spellings and the title each one decodes to.
 *
 * The title is the second field the rewrite serialises, and it used to carry a
 * second copy of the escaping rule: `&` decoded a second time and whitespace was
 * collapsed and trimmed away. The first two rows are C5; the whitespace rows are
 * the old collapse; the backslash rows are C4 in the title; the rest are inert
 * constructs that must survive as text.
 */
const TITLE_ROWS: readonly { readonly titleSource: string; readonly title: string }[] = [
  { titleSource: 'literal &amp;copy;', title: 'literal &copy;' },
  { titleSource: 'literal &copy;', title: 'literal ©' },
  { titleSource: 'A & B', title: 'A & B' },
  { titleSource: 'a  b', title: 'a  b' },
  { titleSource: ' a ', title: ' a ' },
  { titleSource: 'a\nb', title: 'a\nb' },
  { titleSource: 'a\\\\b', title: 'a\\b' },
  { titleSource: 'a\\\\\\\\b', title: 'a\\\\b' },
  { titleSource: 'ends\\\\', title: 'ends\\' },
  { titleSource: 'a\\"b', title: 'a"b' },
  { titleSource: 'tick `x`', title: 'tick `x`' },
  { titleSource: '~~gone~~', title: '~~gone~~' },
  { titleSource: 'math $$x$$', title: 'math $$x$$' },
  { titleSource: 'Figure 1: overview', title: 'Figure 1: overview' },
  { titleSource: '图 1', title: '图 1' },
];

/** Source spelling for `run` literal backslashes followed by one follower. */
function backslashSource(run: number, follower: string): string {
  const pairs = '\\\\'.repeat(run);
  if (follower === '') return pairs;
  return `${pairs}${follower === 'x' || follower === ' ' ? '' : '\\'}${follower}`;
}

type Shape = 'inline' | 'reference';
type Field = 'alt' | 'title';
const SHAPES: readonly Shape[] = ['inline', 'reference'];

/**
 * The one round-trip property, over both image shapes and both serialised
 * fields. `spelling` is the authored source of the field under test; `value` is
 * what the parser says it means, checked before the rewrite runs so a stale row
 * cannot measure something else. The other field is `x` (alt) or absent (title).
 */
async function assertRoundTrip(shape: Shape, field: Field, spelling: string, value: string): Promise<void> {
  const what = `${shape} ${field} ${JSON.stringify(spelling)}`;
  const alt = field === 'alt' ? value : 'x';
  const title = field === 'title' ? value : null;
  const label = field === 'alt' ? spelling : 'x';
  const quoted = field === 'title' ? ` "${spelling}"` : '';
  const source =
    shape === 'inline'
      ? `![${label}](assets/chart.png${quoted})\n`
      : `See ![${label}][c] here.\n\n[c]: assets/chart.png${quoted}\n`;

  const authored = images(source);
  assert.equal(authored.length, 1, `${what}: the fixture is not one image`);
  assert.equal(authored[0]!.type, shape === 'inline' ? 'image' : 'imageReference', `${what}: fixture shape`);
  assert.equal(authored[0]!.alt, alt, `${what}: the source no longer decodes to the recorded alt`);
  // A reference's title lives on its definition, not on the node.
  if (shape === 'inline') assert.equal(authored[0]!.title, title, `${what}: the source title is not the recorded one`);
  else {
    assert.deepEqual(
      definitions(source),
      [{ identifier: 'c', url: 'assets/chart.png', title }],
      `${what}: the fixture definition no longer decodes as recorded`,
    );
  }

  const result = await run(source);
  const parsed = images(result.markdown);
  assert.equal(parsed.length, 1, `${what}: not one image after rewrite: ${result.markdown}`);
  assert.equal(parsed[0]!.alt, alt, `${what}: the rewritten alt changed: ${result.markdown}`);
  assert.equal(parsed[0]!.title, title, `${what}: the rewritten title changed: ${result.markdown}`);
  assert.equal(parsed[0]!.url, CHART_URL, `${what}: wrong destination`);
  // The inline shape stands alone in its paragraph, so its title becomes a figure
  // caption; the reference shape sits mid-sentence and keeps the attribute.
  assert.deepEqual(
    renderedImages(result.html),
    [shape === 'inline' ? { alt, title: null, caption: title } : { alt, title, caption: null }],
    `${what}: the rendered attributes changed: ${result.html}`,
  );
  assert.ok(!result.html.includes('!['), `${what}: literal Markdown reached the page: ${result.html}`);
  if (shape === 'reference') {
    // The reference is rewritten inline and only the definition's destination
    // moves: the `[c]` label stays, so a later reference would bind to the asset.
    // The unused definition's title goes with the old destination.
    assert.deepEqual(definitions(result.markdown), [{ identifier: 'c', url: CHART_URL, title: null }], result.markdown);
    assert.ok(result.markdown.includes(`[c]: ${CHART_URL}`), `${what}: ${result.markdown}`);
    assert.ok(!result.markdown.includes('assets/chart'), `${what}: the source path survived`);
  }
}

test.each(SHAPES)('every emitted %s image label round-trips to the alt it started from', async (shape) => {
  assert.ok(LABEL_ROWS.length > 0, 'no label row was driven');
  for (const { source, alt } of LABEL_ROWS) {
    const spelling = source.slice('!['.length, -'](assets/chart.png)'.length);
    await assertRoundTrip(shape, 'alt', spelling, alt);
  }
});

test.each(SHAPES)('every emitted %s image title round-trips to the title it started from', async (shape) => {
  assert.ok(TITLE_ROWS.length > 0, 'no title row was driven');
  for (const { titleSource, title } of TITLE_ROWS) await assertRoundTrip(shape, 'title', titleSource, title);
});

/**
 * Followers for the generated backslash matrix: a letter, a space, ASCII
 * punctuation, both label delimiters, another construct character, and the end
 * of the text. Each row is encoded independently with CommonMark's own escape
 * rules and checked against the parser before the rewrite runs, so the matrix
 * does not share the serializer's belief.
 */
const MATRIX_FOLLOWERS = ['x', ' ', '.', '[', ']', '*', ''] as const;

test('a generated 1–5 backslash matrix round-trips in both fields and both shapes', async () => {
  assert.ok(MATRIX_FOLLOWERS.length > 0, 'no follower was driven');
  for (let slashes = 1; slashes <= 5; slashes += 1) {
    for (const follower of MATRIX_FOLLOWERS) {
      for (const shape of SHAPES) {
        for (const field of ['alt', 'title'] as const) {
          await assertRoundTrip(shape, field, backslashSource(slashes, follower), '\\'.repeat(slashes) + follower);
        }
      }
    }
  }
});

/**
 * No visual regression: the serialiser may add backslashes to the *source* only
 * where a construct would otherwise consume the character — `&` can begin a
 * character reference — and a reader must never see one.
 */
test('an honest image label or title emits readable source and renders unchanged', async () => {
  for (const [field, authored, emitted] of [
    ['alt', 'A & B', 'A \\& B'],
    ['alt', 'C++', 'C++'],
    ['alt', '50%', '50%'],
    ['alt', '图 1', '图 1'],
    ['title', 'Figure 1: overview', 'Figure 1: overview'],
    ['title', 'A & B', 'A \\& B'],
    ['title', 'C++', 'C++'],
    ['title', '50%', '50%'],
    ['title', '图 1', '图 1'],
  ] as const) {
    const isAlt = field === 'alt';
    const result = await run(isAlt ? `![${authored}](assets/chart.png)\n` : `![x](assets/chart.png "${authored}")\n`);
    const expected = isAlt ? `![${emitted}](${CHART_URL})` : `"${emitted}"`;
    assert.ok(result.markdown.includes(expected), `${authored}: emitted ${result.markdown}`);
    assert.deepEqual(
      renderedImages(result.html),
      [{ alt: isAlt ? authored : 'x', title: null, caption: isAlt ? null : authored }],
      `${authored}: ${result.html}`,
    );
  }
});

test('an image label inside a table cell keeps the cell and its alt', async () => {
  // The paragraph rows above would pass even if `|` were left raw, because a
  // pipe is ordinary text outside a table. Inside one it is the cell separator:
  // measured with a raw re-emit, the cell ended at the pipe and the page carried
  // the text `![a` with no image at all.
  const result = await run('| head |\n| --- |\n| ![a \\| b](assets/chart.png) |\n');
  assert.ok(result.markdown.includes('![a \\| b]('), result.markdown);
  const parsed = images(result.markdown);
  assert.equal(parsed.length, 1, `the rewritten table lost its image: ${result.markdown}`);
  assert.equal(parsed[0]!.alt, 'a | b', result.markdown);
  assert.deepEqual(renderedImages(result.html), [{ alt: 'a | b', title: null, caption: null }], result.html);
  assert.equal((result.html.match(/<td>/g) ?? []).length, 1, `the cell split: ${result.html}`);
  assert.equal((result.html.match(/<img\b/g) ?? []).length, 1, `the image vanished: ${result.html}`);
});

test('a failed image label with backslashes or syntax characters degrades to text', async () => {
  // The caller stops the build on `mediaFailures`, but the returned body still
  // has to be self-consistent: escaping it with the image rule must produce
  // ordinary text, never something that later parses as an image or as markup.
  for (const source of [
    '![ends with \\\\](missing.png)',
    '![a \\] b](missing.png)',
    '![literal &amp;copy;](missing.png)',
    '![a\\*b\\*c](missing.png)',
    '![<b>x</b>](missing.png)',
  ]) {
    const result = await run(`${source}\n`);
    const alt = images(source)[0]!.alt;
    assert.equal(result.mediaFailures.length, 1, `${JSON.stringify(source)}: the failure was not recorded`);
    assert.equal(images(result.markdown).length, 0, `${JSON.stringify(source)}: a degraded label still parses as an image: ${result.markdown}`);
    assert.ok(!result.markdown.includes('!['), `${JSON.stringify(source)}: ${result.markdown}`);
    assert.ok(!result.html.includes('<img'), `${JSON.stringify(source)}: a failed image rendered an element: ${result.html}`);
    // The degraded text is the same words, not a Markdown construct.
    htmlWindow.document.body.innerHTML = result.html;
    assert.equal(htmlWindow.document.body.textContent?.trim(), alt, `${JSON.stringify(source)}: ${result.html}`);
  }
});

/**
 * Raw-HTML `src` values and the one answer both sides must give for them.
 *
 * `expected` is the shared classifier's answer; `rendered` is what the renderer
 * does with the element: `kept` (the sanitizer preserves the src), `stripped`
 * (the renderer treats it as non-local and the sanitizer removes the attribute,
 * existing behaviour), or `refused` (the renderer's published-asset check
 * throws because the value is local). The producer refuses every non-remote
 * value before the renderer sees it in a real build.
 */
const RAW_IMAGE_ROWS: readonly {
  readonly name: string;
  readonly src: string;
  readonly expected: 'remote' | 'refused' | 'local';
  readonly rendered: 'kept' | 'stripped' | 'refused';
}[] = [
  { name: 'leading space', src: ' https://example.test/pic.png', expected: 'remote', rendered: 'kept' },
  { name: 'leading tab', src: '\thttps://example.test/pic.png', expected: 'remote', rendered: 'kept' },
  { name: 'leading newline', src: '\nhttps://example.test/pic.png', expected: 'remote', rendered: 'kept' },
  { name: 'all whitespace', src: '   ', expected: 'local', rendered: 'refused' },
  { name: 'protocol-relative', src: '//host.example/x.png', expected: 'remote', rendered: 'stripped' },
  { name: 'backslash-relative', src: '\\\\host.example\\x.png', expected: 'remote', rendered: 'stripped' },
  { name: 'uppercase scheme', src: 'HTTPS://HOST.EXAMPLE/X.PNG', expected: 'remote', rendered: 'kept' },
  { name: 'tab-split javascript', src: 'java\tscript:alert(1)', expected: 'refused', rendered: 'stripped' },
  { name: 'file', src: 'file:///etc/passwd', expected: 'refused', rendered: 'stripped' },
  { name: 'vbscript', src: 'vbscript:msgbox(1)', expected: 'refused', rendered: 'stripped' },
  { name: 'bare relative', src: 'pic.png', expected: 'local', rendered: 'refused' },
  { name: 'data raster', src: 'data:image/png;base64,iVBORw0KGgo=', expected: 'remote', rendered: 'kept' },
];

test('the producer and renderer classify raw image sources with one predicate', async () => {
  for (const row of RAW_IMAGE_ROWS) {
    assert.equal(classifyImageSource(row.src), row.expected, `${row.name}: shared classifier`);
    const body = `<img src="${row.src}" alt="probe">\n`;
    const result = await resolveLinksIn(body, 'src.md', indexCorpus([{ path: 'src.md', slug: 'src' }]), 'src', (slug) => `/${slug}/`, publisher);
    const failures = result.mediaFailures.map((failure) => failure.reason);
    if (row.expected === 'remote') {
      assert.deepEqual(failures, [], `${row.name}: the producer refused a remote source`);
    } else {
      assert.deepEqual(failures, ['html-form'], `${row.name}: the producer did not report the source`);
    }

    if (row.rendered === 'refused') {
      await assert.rejects(
        renderMarkdown(body, { publishedAssets: new Set() }),
        /without being published/,
        `${row.name}: the renderer accepted a local source`,
      );
      continue;
    }
    const { html } = await renderMarkdown(body, { publishedAssets: new Set() });
    if (row.rendered === 'kept') {
      assert.match(html, /\ssrc=/, `${row.name}: the renderer dropped a kept src: ${html}`);
    } else {
      // Existing sanitizer policy: protocol-relative and refused schemes are
      // non-local here, so the membership check is skipped and the sanitizer
      // removes the attribute exactly as it did before this fix.
      assert.doesNotMatch(html, /\ssrc=/, `${row.name}: the renderer kept a stripped src: ${html}`);
    }
    if (row.name === 'leading space') {
      assert.ok(html.includes('src=" https://example.test/pic.png"'), `the exact src was not kept: ${html}`);
    }
  }

  // An `<img>` with no src keeps its current split treatment: the producer
  // reports the form, the renderer leaves the element without a src attribute.
  const noSrc = await resolveLinksIn('<img alt="probe">\n', 'src.md', indexCorpus([{ path: 'src.md', slug: 'src' }]), 'src', (slug) => `/${slug}/`, publisher);
  assert.deepEqual(noSrc.mediaFailures.map((failure) => failure.reason), ['html-form'], 'an img with no src was accepted');
  const renderedNoSrc = await renderMarkdown('<img alt="probe">\n', { publishedAssets: new Set() });
  assert.doesNotMatch(renderedNoSrc.html, /\ssrc=/, renderedNoSrc.html);
});

test('a badge image inside a link keeps the image and the anchor', async () => {
  const result = await run('Badge [![chart][c]](notes/beta.md) end.\n\n[c]: assets/chart.png\n');
  assert.deepEqual(hrefs(result.html), ['/notes-beta/'], result.html);
  assert.match(result.html, new RegExp(`<a href="/notes-beta/"><img src="${CHART_URL}" alt="chart"`), result.html);
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.ok(!result.html.includes('assets/chart'), result.html);
});

test('a reference to a missing target renders as text, not an anchor', async () => {
  const result = await run('See [**gone** thing][g] here.\n\n[g]: nowhere.md\n');
  assert.deepEqual(hrefs(result.html), [], result.html);
  assert.match(result.html, /<p>See <strong>gone<\/strong> thing here\.<\/p>/);
  assert.deepEqual(result.outgoing, []);
  assert.deepEqual(result.findings.map((finding) => finding.outcome), ['unresolved']);
});

test('an unused definition contributes no edge and renders nothing', async () => {
  // An edge exists iff a rendered anchor to its target does. A definition by
  // itself renders nothing, so it may not make one.
  const result = await run('No references here.\n\n[b]: notes/beta.md\n[x]: drafts/secret%20plan.md\n');
  assert.deepEqual(hrefs(result.html), [], result.html);
  assert.deepEqual(result.outgoing, []);
  assert.deepEqual(result.findings, []);
  assert.ok(!result.markdown.includes('drafts/secret'), 'an unused withheld definition kept its path');
});

test('an external definition is left byte-for-byte', async () => {
  const body = 'See [e][x] and ![i][y].\n\n[x]: https://example.invalid/page "T"\n[y]: https://img.invalid/a.png\n';
  const result = await run(body);
  assert.equal(result.markdown, body);
  assert.deepEqual(result.outgoing, []);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(hrefs(result.html), ['https://example.invalid/page'], result.html);
});

test('a reference to the note itself renders but makes no self-edge', async () => {
  const result = await run('See [top][me] and [again][me].\n\n[me]: src.md#Top\n');
  assert.deepEqual(hrefs(result.html), ['/src/#top', '/src/#top'], result.html);
  assert.deepEqual(result.outgoing, []);
});
