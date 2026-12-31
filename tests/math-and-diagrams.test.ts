/**
 * Math and diagrams: the constructs TK-15 turned from downgrades into rendered
 * content.
 *
 * Three properties are load-bearing and each is checked here rather than
 * inferred from the code that produces it:
 *
 * 1. **What ships is what the CSP permits.** A build-time diagram is markup —
 *    real SVG, no inline style, no `<style>` element, no script — and math is
 *    sanitized, inline-style-free MathML substituted into the markup after
 *    sanitization. `tests/built-output.test.ts` owns
 *    the `dist/` assertions; the renderer's own guarantees live in
 *    `tests/diagram-engine.test.ts` and the math rows below.
 * 2. **Nothing reaches a page that does not need it.** A note with no math
 *    links no math stylesheet; a note with no diagram links no diagram
 *    stylesheet, and no page requests a renderer script for either. Both
 *    directions are asserted, because a gate that only checks the positive
 *    passes when everything ships everywhere.
 * Determinism is owned elsewhere: across renders by `tests/markdown.test.ts`,
 * across processes by `tests/diagram-engine.test.ts`.
 *
 * `dist/` gates skip when the published one-note corpus has no math or diagram
 * to look at, and say so — `pnpm run build:fixture` is what un-skips them.
 */

import { readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'vitest';

import { renderMarkdown } from '../src/lib/markdown.ts';
import { renderMath, MathRejectedError, MATH_STYLE_CLASSES } from '../src/lib/math.ts';
import temml from 'temml';

import { extractStyles } from '../src/lib/math-output.ts';
import { entries, publishedAssets } from '../src/lib/content.ts';
import { indexWithPagefind } from '../scripts/run-pagefind.ts';
import { scanResidue } from '../scripts/scan-residue.ts';
import { filesUnder } from './support/fs-tree.ts';
import { withScratch, writeText } from './support/scratch.ts';

const ROOT = new URL('../', import.meta.url);
const DIST = fileURLToPath(new URL('dist/', ROOT));

function filesWith(root: string, extension: string): string[] {
  return filesUnder(root)
    .filter((path) => path.endsWith(extension))
    .map((path) => join(root, path));
}

function builtPages(): { file: string; html: string }[] {
  return filesWith(DIST, '.html')
    .filter((file) => !file.includes('pagefind'))
    .map((file) => ({ file, html: readFileSync(file, 'utf8') }));
}

/** Note slugs whose body contains each construct, by what the renderer reports. */
async function corpusConstructs(): Promise<{ math: Set<string>; diagram: Set<string> }> {
  const found = { math: new Set<string>(), diagram: new Set<string>() };
  for (const entry of entries) {
    // The renderer refuses an unpublished local image `src`, so it needs the artifact's asset list.
    const rendered = await renderMarkdown(entry.markdown, { pageTitle: entry.title, publishedAssets });
    if (rendered.hasMath) found.math.add(entry.slug);
    if (rendered.hasMermaid) found.diagram.add(entry.slug);
  }
  return found;
}

/** Index one rendered body with Pagefind and hand over what a reader's search would see. */
function withPagefindIndex(html: string, body: (indexed: string, root: string) => void): Promise<void> {
  return withScratch('anc-math-pagefind-', async (root) => {
    writeText(root, 'index.html', `<!doctype html><html lang="en"><body data-pagefind-body>${html}</body></html>`);
    assert.equal(await indexWithPagefind(root), 1, 'Pagefind indexed no page');
    const fragments = filesWith(root, '.pf_fragment');
    assert.ok(fragments.length > 0, 'Pagefind wrote no fragment, so there is no index surface to inspect');
    body(fragments.map((file) => gunzipSync(readFileSync(file)).toString('utf8')).join('\n'), root);
  });
}

// --- Math --------------------------------------------------------------------

test('math renders as MathML with no client JavaScript and no inline style', () => {
  const html = renderMath(String.raw`\sum_{i=1}^{n} w_i x_i \geq \theta`, true);
  assert.match(html, /^<math\b/, 'the root element is MathML, not a span of glyphs');
  assert.match(html, /<munderover>/, 'the expression is structured, not a flat run of characters');
  assert.doesNotMatch(html, /\sstyle="/, "style-src 'self' forbids an inline style");
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img|<svg/i, 'MathML needs no image fallback');
});

/**
 * Every construct that must render as CSP-clean, theme-safe MathML. The
 * extraction is only sound if the class table is complete over what survives,
 * and the only colour that may survive is `currentColor`: it resolves to the
 * surrounding ink, so it cannot fail contrast in either theme.
 */
const RENDERABLE = [
  String.raw`\frac{a}{b}`,
  String.raw`\sqrt[3]{x^2+y^2}`,
  String.raw`\sum_{i=1}^{n} x_i`,
  String.raw`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`,
  String.raw`\begin{aligned} x &= 1 \\ y &= 2 \end{aligned}`,
  String.raw`\begin{array}{c|c} a & b \\ \hline c & d \end{array}`,
  String.raw`\begin{cases} 1 & x>0 \\ 0 & x\le 0 \end{cases}`,
  String.raw`\boxed{E=mc^2}`,
  String.raw`\bordermatrix{ & 1 \cr 2 & 3 }`,
  String.raw`\begin{CD} A @>f>> B \end{CD}`,
  String.raw`\raisebox{2pt}{up}`,
  String.raw`\text{中文数学: } \sum_i 值_i`,
  String.raw`\begin{gather} a \\ b \end{gather}`,
  String.raw`\overbrace{a}^{b}\underbrace{c}_{d}`,
  String.raw`\vec v\hat n\widetilde{abc}`,
  String.raw`\cancel{x}\sout{w}`,
  String.raw`\rule{2em}{1pt}`,
  // mhchem: formulas, reactions, equilibrium, units, isotopes.
  String.raw`\ce{H2O}`,
  String.raw`\ce{2H2 + O2 -> 2H2O}`,
  String.raw`\ce{CO2 + C <=> 2CO}`,
  String.raw`\pu{123 kJ mol-1}`,
  String.raw`\ce{^{227}_{90}Th+}`,
];

test.each([true, false])('rendered MathML carries no style, id, anchor or authored colour (display: %s)', (isDisplay) => {
  let rendered = 0;
  for (const tex of RENDERABLE) {
    let html: string;
    try {
      html = renderMath(tex, isDisplay);
    } catch (error) {
      // Some environments are display-only (`\begin{CD}`); a refusal is the documented behaviour.
      assert.ok(!isDisplay && error instanceof MathRejectedError, `${tex}: unexpected failure ${String(error)}`);
      continue;
    }
    rendered += 1;
    assert.match(html, /^<math\b/, `${tex}: no MathML root`);
    assert.doesNotMatch(html, /\sstyle="/, `${tex}: an inline style survived extraction`);
    assert.doesNotMatch(html, /\sid=|<a\b/, `${tex}: a document identifier or link survived`);
    for (const [, attribute, value] of html.matchAll(/\s(mathbackground|mathcolor|color|background)="([^"]*)"/g)) {
      assert.equal(value, 'currentColor', `${tex}: ${attribute}="${value}" is an authored colour`);
    }
  }
  assert.ok(rendered >= RENDERABLE.length - 3, `only ${rendered} expressions rendered`);
});

test('the classes the math extractor writes all have a rule', () => {
  const stylesheet = readFileSync(new URL('src/styles/math.css', ROOT), 'utf8');
  const names = new Set(Object.values(MATH_STYLE_CLASSES));
  assert.ok(names.size > 0, 'the extractor declares no classes, so this gate checks nothing');
  for (const name of names) {
    assert.match(
      stylesheet,
      new RegExp(`\\.${name}(?![\\w-])`),
      `math.css has no rule for "${name}", which the extractor writes onto elements`,
    );
  }
});

/**
 * Constructs that must fail the build rather than ship.
 *
 * - Authored colour: `\textcolor{red}` is 3.9:1 on the dark background and
 *   yellow 1.1:1 on the light one, and dropping it silently removes the only
 *   thing distinguishing the term (requirements §15.2). `\fcolorbox` is the one
 *   that once got away, emitting `mathbackground` as an attribute.
 * - Malformed input: Temml's fallback is error markup the sanitizer would leave
 *   unmarked.
 * - URL and attribute injection, refused under `trust: false`, which is the
 *   whole boundary.
 * - References and labels need a document post-pass and would ship broken or
 *   colliding ids.
 */
const REFUSED = [
  String.raw`\textcolor{red}{x}`,
  String.raw`\color{blue} y`,
  String.raw`\colorbox{red}{x}`,
  String.raw`\fcolorbox{red}{yellow}{x}`,
  String.raw`\pagecolor{red}`,
  String.raw`\frac{`,
  String.raw`\nosuchcommand`,
  String.raw`\href{https://example.com}{x}`,
  String.raw`\url{https://example.com}`,
  String.raw`\includegraphics[width=1em]{x.png}`,
  String.raw`\class{foo}{x}`,
  String.raw`\style{color: red}{x}`,
  String.raw`\htmlData{a=b}{x}`,
  String.raw`\ref{eq1}`,
  String.raw`\eqref{eq1}`,
  String.raw`\begin{equation}\label{main} x = 1 \end{equation}`,
];

test.each(REFUSED)('%s is refused', (tex) => {
  assert.throws(() => renderMath(tex, true), MathRejectedError);
});

test('a refusal fails the Markdown render', async () => {
  await assert.rejects(renderMarkdown(String.raw`See $$\textcolor{red}{x}$$ here.`, { pageTitle: 'x' }), MathRejectedError);
});

test('the alternatives the refusal offers, and a TeX comment, still render', () => {
  // A comment is not a reference: the check reads the rendered output.
  for (const tex of [String.raw`\mathbf{x}`, String.raw`\underline{x}`, String.raw`\boxed{x}`, String.raw`\overbrace{x}^{y}`, 'x % \\ref{eq}\n + y']) {
    assert.doesNotThrow(() => renderMath(tex, true), `${tex} was refused`);
  }
});

test('a rule renders in the reader’s own ink rather than hardcoded black', () => {
  // `\rule` is the one place Temml hardcodes a colour, which on the dark palette
  // is a black bar on a near-black background.
  const html = renderMath(String.raw`\rule{2em}{1pt}`, true);
  assert.doesNotMatch(html, /mathbackground="black"/);
  assert.match(html, /mathbackground="currentColor"/);
});

// --- The pipeline ------------------------------------------------------------

test('a diagram figure carries a caption that names it', async () => {
  const declared = await renderMarkdown('```mermaid\npie title Publication Sources\n  "Vault" : 45\n```\n');
  assert.match(declared.html, /<figcaption>Publication Sources<\/figcaption>/);
  // The SVG carries the caption as `aria-label` too, so a screen reader meeting
  // the graphics role hears the same words as the sighted reader.
  assert.match(declared.html, /aria-label="Publication Sources"/);

  // With no declared title the diagram's kind is the honest fallback: it says
  // what the reader is looking at without inventing a description.
  const undeclared = await renderMarkdown('```mermaid\nsequenceDiagram\n  A->>B: x\n```\n');
  assert.match(undeclared.html, /<figcaption>Sequence diagram<\/figcaption>/);
});

test('two diagrams on one page do not collide on element ids', async () => {
  // An id is unique within one element's own render, so two diagrams on one
  // page would both define the same id and the second definition would win for
  // both — silently, in both diagrams, with no error anywhere.
  //
  // **The source is chosen from a census, not from convenience.** Measured
  // 2026-11-16 through the `pele` engine over the 23-type matrix and the
  // branch fixtures, only the sankey renderer mints ids at all — two for a
  // two-edge source, five for the five-edge pair below — and each is referenced
  // exactly once through `url(#…)`. The flowchart pair this gate used before
  // the engine switch carries **zero** ids under this renderer: uniqueness over
  // an empty set is true and the gate would assert nothing.
  //
  // What makes the two diagrams' ids differ is the `diagram-<index>` id prefix
  // `markdown.ts` passes to the renderer. A renderer that dropped it would mint
  // the same id for both identical sources, and the equality below is what
  // fails.
  const rendered = await renderMarkdown(
    '```mermaid\nsankey-beta\nA,B,10\nB,C,5\nC,D,3\nD,E,7\nE,F,2\n```\n\n' +
      '```mermaid\nsankey-beta\nA,B,10\nB,C,5\nC,D,3\nD,E,7\nE,F,2\n```\n',
  );
  const ids = [...rendered.html.matchAll(/\sid="([^"]*)"/g)].map(([, id]) => id!);
  assert.ok(
    ids.length >= 8,
    `only ${ids.length} ids; the measured pair mints 10 (5 per diagram), so a one-diagram render must not pass this row`,
  );
  assert.equal(new Set(ids).size, ids.length, 'two diagrams on one page share an element id');

  // Every internal reference resolves. A unique-id check alone would pass a
  // renaming that changed the definitions and left `url(#…)` pointing at the
  // old names — and a sankey has no arrowheads: the definitions are
  // `<linearGradient>` paint servers referenced from each link path's `fill`,
  // so a dangling reference costs each link its gradient (it paints the flat
  // fallback colour in the same `fill`), not an arrowhead.
  const references = [...rendered.html.matchAll(/url\(#([^)]*)\)/g)].map(([, id]) => id!);
  assert.ok(
    references.length >= 8,
    `only ${references.length} references; the measured pair mints 10 (5 per diagram), so a one-diagram render must not pass this row`,
  );
  const defined = new Set(ids);
  for (const reference of references) {
    assert.ok(defined.has(reference), `url(#${reference}) points at no element on the page`);
  }
});

test('a page rendering both constructs reports both and neither leaks a placeholder', async () => {
  const rendered = await renderMarkdown('$$\na+b\n$$\n\n```mermaid\ngraph TD\n  A --> B\n```\n');
  assert.equal(rendered.hasMath, true);
  assert.equal(rendered.hasMermaid, true);
  assert.doesNotMatch(rendered.html, /rendered\w*Placeholder/, 'a substitution marker reached the page');
});

test('a note body cannot forge a rendering placeholder', async () => {
  // The markers are spliced into *sanitized* HTML, which makes them the one
  // seam in this pipeline where body content could plausibly reach the page
  // unsanitized. Substitution is positional and exhausting, so a body that
  // writes a marker is a loud build failure rather than a body receiving
  // somebody else's diagram — and it can never inject markup either way,
  // because the replacement is chosen by index from this render's own list.
  //
  // Every shape a marker can appear in is checked, because they reach the
  // sanitizer by different routes: prose is a text node, a fence is escaped
  // source, raw HTML is an opaque node, and an attribute value is neither.
  const forgeries = [
    'renderedMathPlaceholder0End\n\n$$\na\n$$\n',
    'renderedDiagramPlaceholder0End\n\n```mermaid\ngraph TD\n  A --> B\n```\n',
    '```js\nrenderedMathPlaceholder0End\n```\n\n$$\na\n$$\n',
    '`renderedMathPlaceholder0End`\n\n$$\na\n$$\n',
    '<div>renderedMathPlaceholder0End</div>\n\n$$\na\n$$\n',
    '<a href="/x/" title="renderedMathPlaceholder0End">y</a>\n\n$$\na\n$$\n',
    '![renderedMathPlaceholder0End](https://example.com/a.png)\n\n$$\na\n$$\n',
    // A marker this render never minted: a different index, and the diagram
    // form on a page that has only math. Neither collides with a real token, so
    // without the residue check they would ship as visible gibberish.
    'renderedMathPlaceholder0End\n',
    'renderedMathPlaceholder99End\n\n$$\na\n$$\n',
    'renderedDiagramPlaceholder0End\n\n$$\na\n$$\n',
  ];
  for (const markdown of forgeries) {
    await assert.rejects(
      () => renderMarkdown(markdown),
      /placeholder/i,
      `a forged placeholder reached the page: ${markdown.slice(0, 60)}`,
    );
  }
});

test('hostile content inside math or a diagram cannot reach the page as markup', async () => {
  // Both renderers take author text and emit markup that bypasses the
  // sanitizer, so what an author writes *inside* an expression or a diagram
  // label is the other half of the seam. Every case below must render inert:
  // none may produce a script, a handler, or a live URL.
  //
  // `\s` before the handler pattern is what distinguishes `onerror=` as an
  // attribute from `onerror=` as escaped text: the escaped form is preceded by
  // `&quot;` or a letter, never by whitespace inside a tag.
  const hostile = [
    '$$\n\\text{</math><script>alert(1)</script>}\n$$\n',
    '```mermaid\ngraph TD\n  A["</svg><script>alert(1)</script>"] --> B\n```\n',
    '```mermaid\ngraph TD\n  A["<img src=x onerror=alert(1)>"] --> B\n```\n',
    '```mermaid\ngraph TD\n  A --> B\n  click A callback\n```\n',
  ];
  for (const markdown of hostile) {
    const { html } = await renderMarkdown(markdown);
    assert.doesNotMatch(html, /<script/i, `a script survived: ${markdown.slice(0, 50)}`);
    assert.doesNotMatch(html, /<style/i, `a style element survived: ${markdown.slice(0, 50)}`);
    assert.doesNotMatch(html, /\sstyle="/, `an inline style survived: ${markdown.slice(0, 50)}`);
    // Only real attributes count. Escaped text is inert by construction.
    for (const tag of html.match(/<[a-zA-Z][^>]*>/g) ?? []) {
      assert.doesNotMatch(tag, /\son[a-z]+\s*=/i, `a handler attribute survived: ${tag.slice(0, 80)}`);
      assert.doesNotMatch(tag, /="javascript:/i, `a javascript: URL survived: ${tag.slice(0, 80)}`);
    }
  }
});

test('a diagram cannot emit a link the projection never approved', async () => {
  // Mermaid's `click` directive turns a node into an anchor pointing anywhere
  // the author wrote, including a `javascript:` URL — and the SVG never passes
  // through the href allowlist that governs prose links.
  //
  // The renderer answers by construction: `pele-render.ts` renders with
  // `links: false`, so the directive is dropped — measured 2026-11-16, the URL
  // reaches no byte of the output and no anchor is minted. What is asserted
  // here is that property rather than the mechanism: no anchor and no URL in
  // the markup.
  const sources = [
    '```mermaid\ngraph TD\n  A --> B\n  click A "https://evil.example" _blank\n```\n',
    '```mermaid\ngraph TD\n  A --> B\n  click A href "javascript:alert(1)"\n```\n',
  ];

  for (const source of sources) {
    const { html } = await renderMarkdown(source);
    assert.doesNotMatch(html, /<a\b/i, `${source}: a diagram emitted an anchor`);
    assert.doesNotMatch(html, /(?:xlink:)?href\s*=/i, `${source}: a diagram emitted an href`);
    assert.doesNotMatch(html, /javascript:/i, `${source}: a javascript: URL reached the markup`);
    assert.ok(!html.includes('evil.example'), `${source}: the URL reached the markup`);
    assert.match(html, /<svg\b/, `${source}: nothing rendered, so the absence proves nothing`);
  }
});

// --- What reaches a page -----------------------------------------------------

test('no chunk carries a diagram or math runtime', () => {
  // Both renderers are build-time only: `markdown.ts` reaches `pele-render.ts`
  // and `math.ts`, and no byte of either may appear under `dist/`. Measured over
  // `dist/` because the failure — chunks emitted but referenced by nothing — is
  // invisible in the rendered page and was a real defect during TK-15.
  //
  // `mermaid|cytoscape|dagre` is a re-addition tripwire. Bytes are read, not
  // only names. `dist/wasm/*.js` is the SQLite loader, shipped independently of
  // any renderer and bounded by other gates.
  const scripts = filesWith(DIST, '.js').filter(
    (file) => !file.includes('pagefind') && !/[/\\]wasm[/\\]/.test(file),
  );
  const forbidden: readonly [RegExp, string][] = [
    [/pele/i, 'the diagram runtime'],
    [/mermaid|cytoscape|dagre/i, 'a deleted diagram runtime'],
    [/temml/i, 'the math runtime'],
  ];
  let inspected = 0;
  for (const file of scripts) {
    inspected += 1;
    const code = readFileSync(file, 'utf8');
    // The *published* name, not the host path: a checkout directory is allowed
    // to be named after anything (this one contains the string being checked),
    // and what matters is the name a reader's request carries.
    const name = relative(DIST, file);
    for (const [pattern, what] of forbidden) {
      assert.ok(!pattern.test(name), `${name}: ${what} chunk shipped`);
      assert.ok(!pattern.test(code), `${file}: ${what} code shipped`);
    }
  }
  assert.ok(inspected > 0, 'no chunk was inspected, so the absence was never checked');

  // The site-wide total is this site's own scripts, which is the 100 KB this
  // gate has always allowed them. Both renderers are build-time, so no page
  // opts into a chunk and the total does not move with the corpus.
  const ceiling = 100 * 1024;
  const bytes = scripts.reduce((total, file) => total + statSync(file).size, 0);
  assert.ok(bytes < ceiling, `client JavaScript totals ${bytes} B, over the ${ceiling} B ceiling`);
});

test('a page with no diagram and no math requests neither asset', async (t: TestContext) => {
  const { math: withMath, diagram: withDiagram } = await corpusConstructs();
  if (withMath.size === 0 && withDiagram.size === 0) {
    return t.skip('no corpus entry carries math or a diagram — run `pnpm run build:fixture`');
  }

  let checkedBare = 0;
  for (const { file, html } of builtPages()) {
    const slug = /notes[\\/]([^\\/]+)[\\/]index\.html$/.exec(file)?.[1];
    const linksMath = /<link[^>]+href="[^"]*math[^"]*\.css"/.test(html);
    const linksDiagram = /<link[^>]+href="[^"]*diagram[^"]*\.css"/.test(html);

    if (slug !== undefined && withMath.has(slug)) {
      assert.ok(linksMath, `${file}: has math but links no math stylesheet`);
    } else {
      assert.ok(!linksMath, `${file}: links the math stylesheet without containing math`);
      if (slug !== undefined) checkedBare += 1;
    }

    if (slug !== undefined && withDiagram.has(slug)) {
      assert.ok(linksDiagram, `${file}: has a diagram but links no diagram stylesheet`);
    } else {
      assert.ok(!linksDiagram, `${file}: links the diagram stylesheet without containing a diagram`);
    }

    // The `<script>` half, which matters more than the `<link>` half: no page
    // requests either renderer, because both produce final markup at build
    // time. A re-added runtime chunk named after one fails here.
    for (const [, source] of html.matchAll(/<script\b[^>]*\ssrc="([^"]*)"/g)) {
      assert.doesNotMatch(
        source!,
        /math|temml|diagram|mermaid/i,
        `${file}: requests a renderer script`,
      );
    }
  }

  assert.ok(checkedBare > 0, 'no page without math was inspected, so the negative was never checked');
});

test('no diagram rule re-couples label size to the root or overrides the renderer', () => {
  // The geometry is baked into the SVG at build time against a 16px root font
  // (pinned by the root-declaration census in `tests/diagram-engine.test.ts`).
  const stylesheet = readFileSync(new URL('src/styles/diagram.css', ROOT), 'utf8');
  // In `px`, not `rem`: a reader who scales the root font size scales the whole
  // SVG, which keeps each label inside its box, whereas scaling only the text
  // would reintroduce exactly the mismatch this pin removes. The refusal is
  // scoped by selector rather than by block: it binds every `.diagram`-prefixed
  // rule.
  assert.doesNotMatch(
    stylesheet,
    /\.diagram[^{]*\{[^}]*font-size:\s*[\d.]+rem/,
    'a rem font size re-couples the label to the root size and reintroduces clipping',
  );
  // The renderer carries per-element `font-size` presentation attributes —
  // `font-size` is in the adapter's emission allowlist — and a class rule beats
  // an attribute, so a `.diagram text` size rule would override the renderer's
  // own sizing.
  assert.doesNotMatch(
    stylesheet,
    /\.diagram text[^{]*\{[^}]*font-size/,
    'pinning SVG text overrides the per-element sizes the renderer wrote',
  );
});

test('the per-page cost of math and diagrams is recorded', async (t: TestContext) => {
  // Requirements §18 budgets the article route. These are the numbers the report
  // quotes; the gate exists so a regression that doubles them is caught rather
  // than discovered later. Bounds are deliberately loose — this measures the
  // shape of the cost, not a byte-exact target.
  const pages = builtPages().filter(({ html }) => html.includes('data-diagram="mermaid"'));
  if (pages.length === 0) return t.skip('no built page carries a diagram — run `pnpm run build:fixture`');

  for (const { file, html } of pages) {
    for (const figure of html.match(/<svg\b[\s\S]*?<\/svg>/g) ?? []) {
      const gzip = gzipSync(figure).length;
      assert.ok(gzip < 12 * 1024, `${file}: one diagram costs ${gzip} B gzip, far above the 486-801 B measured across six types`);
    }
  }

  const stylesheets = filesWith(DIST, '.css').filter((file) => /math|diagram/.test(file));
  for (const file of stylesheets) {
    const gzip = gzipSync(readFileSync(file)).length;
    assert.ok(gzip < 6 * 1024, `${file}: ${gzip} B gzip, above what a per-page sheet should cost`);
  }
});

// --- Build-time math ---------------------------------------------------------

/**
 * Math reaches the page as final MathML, inside a carrier the sanitizer keeps.
 *
 * `data-pagefind-ignore` is written on the Math root after sanitization, so it
 * is in the output and cannot be authored; Pagefind then stores the prose around
 * an expression rather than its symbols. The `span` carrier has to survive the
 * allowlist or the display case loses its keyboard stop — a defect a mode-blind
 * markup check would not see.
 */
test('math ships sanitized MathML in its carrier, outside the search index', async () => {
  for (const [what, body, isDisplay] of [
    ['display', String.raw`$$
f:\mathbb{R} \to \mathbb{C}
$$
`, true],
    ['inline', 'See $$x^2 + y^2$$ inline.\n', false],
  ] as const) {
    const { html, hasMath, hasFormulaCard } = await renderMarkdown(body, { pageTitle: 'x' });
    assert.ok(hasMath, `${what}: hasMath was not set`);
    if (isDisplay) {
      assert.match(html, /<span class="math-display" tabindex="0"><math\b/, `${what}: the display carrier is wrong`);
    } else {
      assert.match(html, /<span class="math-inline"><math\b/, `${what}: the inline carrier is wrong`);
      assert.doesNotMatch(html, /<span class="math-inline"[^>]*tabindex/, `${what}: inline math became a tab stop`);
    }
    assert.match(html, /<math\b[^>]*data-pagefind-ignore/, `${what}: the Math root carries no search exclusion`);
    assert.doesNotMatch(html, /\sstyle="/, `${what}: an inline style reached the page`);
    assert.doesNotMatch(html, /<code\b[^>]*class="language-math"/, `${what}: the TeX source shipped`);
    assert.equal(hasFormulaCard, false, `${what}: dollar math became a formula card`);
  }

  // The MathML is escaped inside Temml (`src/lib/math.ts:153`) and spliced into
  // already-serialized HTML by `substituteRendered`, so no serializer runs over
  // the substituted markup. Measured: `a < b > c` comes out with `&lt;` and no
  // `<b`. Asserted rather than assumed, because a text node that reached the
  // page raw would be an injection point rather than a cosmetic defect.
  const { html } = await renderMarkdown('See $$a < b > c$$ inline.\n', { pageTitle: 'x' });
  assert.ok(!/<b\b/.test(html), `an unescaped angle bracket reached the page: ${html}`);
  assert.match(html, /&lt;/, `the comparison operator vanished entirely: ${html}`);
});

/**
 * `extractStyles` is what removes every `style` attribute Temml writes before
 * the MathML is spliced into the page, so a residual `style` is a CSP violation
 * on a real page. Measured in Chromium under the policy from `public/_headers`:
 * without this call `\begin{pmatrix}` violated 4 times, `\begin{aligned}` and
 * `\begin{array}` 4 each, `\boxed` once, `\pmb` once and `\sideset` twice; with
 * it, all six are silent.
 *
 * **The corpus is the six that violated**, not a convenient sample. The received
 * account named only `\pmb` and `\sideset`, and a gate built from that account
 * would pass while a matrix violated four times on every page carrying one.
 */
test('the shared extraction leaves no inline style in the shipped MathML', () => {
  const corpus = [
    ['a matrix', String.raw`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`],
    ['aligned', String.raw`\begin{aligned} x &= 1 \\ y &= 2 \end{aligned}`],
    ['an array', String.raw`\begin{array}{c|c} a & b \\ \hline c & d \end{array}`],
    ['boxed', String.raw`\boxed{E=mc^2}`],
    ['pmb', String.raw`\pmb{x}`],
    ['sideset', String.raw`\sideset{_a^b}{_c^d}\sum`],
  ] as const;

  let styled = 0;
  for (const [what, tex] of corpus) {
    const raw = temml.renderToString(tex, { displayMode: false, throwOnError: false });
    // **The expression must have rendered, not errored.** Temml's error markup is
    // a `<span class="temml-error" style="color:#b22222…">`, which carries a
    // `style` — so a malformed fixture satisfies the count below while measuring
    // an error span rather than the structure it names. Three rows of this corpus
    // were exactly that: a heredoc ate one backslash from each `\\` row, so
    // `\begin{pmatrix} a & b \ c & d \end{pmatrix}` was a parse error that
    // happened to be styled. `docs/gate-reading.md` case 5.
    assert.doesNotMatch(raw, /temml-error/, `${what}: the fixture does not parse, so it measures an error span`);
    if (/\sstyle="/.test(raw)) styled += 1;
    assert.doesNotMatch(
      extractStyles(raw),
      /\sstyle="/,
      `${what}: a style attribute survived extraction and would violate style-src`,
    );
  }
  // Non-vacuity: the corpus must actually contain the thing being extracted, or
  // this passes on six expressions Temml never styled.
  assert.equal(styled, corpus.length, `only ${styled} of ${corpus.length} corpus expressions carried a style`);
});

/**
 * `src/lib/math.ts` refuses `\textcolor`, `\color`, `\colorbox`, `\fcolorbox`
 * and `\pagecolor`, then re-checks the rendered output for any colour attribute
 * whatever — a check its own docblock calls total.
 */
test('an authored colour is refused at build time', async () => {
  for (const command of [
    String.raw`\textcolor{red}{x}`,
    String.raw`\colorbox{yellow}{x}`,
    String.raw`\fcolorbox{red}{yellow}{x}`,
  ]) {
    await assert.rejects(
      () => renderMarkdown(`See $$${command}$$ here.\n`, { pageTitle: 'x' }),
      (error: unknown) => error instanceof MathRejectedError,
      `${command}: an author-chosen colour was accepted`,
    );
  }

  // Non-vacuity: an ordinary expression still renders, so the rows above are a
  // statement about colour rather than about math failing wholesale.
  const { hasMath } = await renderMarkdown('See $$x^2$$ here.\n', { pageTitle: 'x' });
  assert.ok(hasMath, 'an ordinary expression stopped rendering, so the refusals prove nothing');
});

/**
 * References and labels are a document post-pass, not a self-contained render.
 *
 * Temml's `\ref`/`\eqref` produce an empty anchor its `postProcess()` would fill
 * in a live document, and `\label` emits an `id` the sanitizer never sees. Both
 * would ship broken or colliding markup now that the MathML is the final page.
 */
test('math constructs that need a document post-pass are refused', () => {
  for (const tex of [
    String.raw`\ref{eq1}`,
    String.raw`\eqref{eq1}`,
    String.raw`\begin{equation}\label{main} x = 1 \end{equation}`,
  ]) {
    assert.throws(() => renderMath(tex, true), MathRejectedError, `${tex} was accepted`);
  }

  // A TeX comment is not a reference. The check reads the rendered output, so
  // text after `%` never reaches it.
  assert.doesNotThrow(
    () => renderMath('x % \\ref{eq}\n + y', true),
    'a valid TeX comment was rejected as a reference',
  );
});

/**
 * Pagefind stores prose, not typeset mathematics.
 *
 * The root `data-pagefind-ignore` is what keeps a symbol run out of the index.
 * `f:/x` is the load-bearing case: Pagefind joins Temml's separate `<mi>`,
 * `<mo>` and `<mi>` into a contiguous drive-path shape, which the residue scan
 * refuses in a fragment. The prose sentinel is the positive control — without
 * it, an index that stored nothing would pass every absence assertion.
 */
test('Pagefind indexes prose but not rendered math', async () => {
  const rendered = await renderMarkdown(
    String.raw`Prose paragraph carries proseindexsentinel beside $$\text{mathindexsentinel}$$ and $$k[[x]]$$ and $$f:/x$$ here.
`,
    { pageTitle: 'x' },
  );
  assert.match(rendered.html, /<math\b[^>]*data-pagefind-ignore/, 'the Math root carries no search exclusion');
  assert.ok(
    rendered.html.includes('mathindexsentinel'),
    'the MathML text never reached the page, so its absence from the index would prove nothing',
  );

  await withPagefindIndex(rendered.html, (indexed, root) => {
    assert.ok(indexed.includes('proseindexsentinel'), 'the fragment carries none of the page text, so the absences are vacuous');
    assert.ok(!indexed.includes('mathindexsentinel'), 'Pagefind indexed typeset math text');
    assert.ok(!indexed.includes('[['), 'Pagefind indexed an expression as a wikilink-shaped fragment');
    assert.ok(!indexed.includes('f:/x'), 'Pagefind indexed an expression as a drive-path-shaped fragment');
    assert.deepEqual(scanResidue(root).findings, [], 'the rendered index carried residue');
  });
}, 90_000);

/**
 * A host path inside a highlighted fence is still caught after Pagefind rejoins
 * Prism's punctuation spans.
 *
 * Prism splits each backslash of `C:\Users\alice\private.md` into its own
 * `<span class="token">`, so the HTML byte scan cannot see the contiguous path.
 * Pagefind's text extraction rejoins it in the fragment, and the residue scan
 * must fail the site there. This control predates the math work; removing the
 * client-math test file that happened to carry it must not remove the check.
 */
test('Pagefind rejoins a highlighted host path, and the residue scan still fails it', async () => {
  const hostPath = String.raw`C:\Users\alice\private.md`;
  const rendered = await renderMarkdown('```bash\ncd ' + hostPath + '\n```\n', { pageTitle: 'x' });
  assert.match(rendered.html, /class="token /, 'Prism did not split the fence, so the HTML scan would see the path');

  await withPagefindIndex(rendered.html, (indexed, root) => {
    assert.ok(
      indexed.includes(hostPath.replaceAll('\\', '\\\\')),
      'Pagefind did not rejoin the highlighted path, so the residue check below would be vacuous',
    );
    assert.ok(
      scanResidue(root).findings.some(
        (finding) => finding.includes('the search index') && finding.includes('absolute local path'),
      ),
      'the highlighted host path passed the residue scan after Pagefind rejoined it',
    );
  });
}, 90_000);
