/**
 * Markdown longevity components: callouts, delimited tables, timelines,
 * formula cards and chemistry.
 *
 * Each expectation is an authored string or a structural rule, not a value read
 * back from the renderer. The chemistry corpus is the four forms the goal names
 * plus an isotope, rendered through the same `renderMath` the build uses.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { renderMarkdown } from '../src/lib/markdown.ts';
import { renderMath } from '../src/lib/math.ts';
import { parseDelimitedTable } from '../src/lib/table-data.ts';
import { translate } from '../src/lib/translations.ts';
import { scanResidue } from '../scripts/scan-residue.ts';

// --- Collapsible callouts ----------------------------------------------------

test('a callout marker with - or + becomes native details, and a plain marker does not', async () => {
  const collapsed = await renderMarkdown('> [!note]- Hidden title\n> Body text\n');
  assert.match(
    collapsed.html,
    /<details class="callout callout-note" data-callout="note"><summary class="callout-title">Hidden title<\/summary><p>Body text<\/p>\s*<\/details>/,
  );
  assert.doesNotMatch(collapsed.html, /<details[^>]*\sopen/);

  const expanded = await renderMarkdown('> [!tip]+ Shown title\n> Body text\n');
  assert.match(
    expanded.html,
    /<details class="callout callout-tip" data-callout="tip" open><summary class="callout-title">Shown title<\/summary>/,
  );

  const plain = await renderMarkdown('> [!warning] Plain title\n> Body text\n');
  assert.match(plain.html, /<blockquote class="callout callout-warning" data-callout="warning">/);
  assert.doesNotMatch(plain.html, /<details/);
});

test('a collapsible callout with no title gets a title from its kind, in the document language', async () => {
  for (const [language, expected] of [
    ['en', 'Warning'],
    ['zh-CN', '警告'],
  ] as const) {
    const { html } = await renderMarkdown('> [!warning]-\n> Body\n', { chrome: translate(language) });
    assert.match(
      html,
      new RegExp(`<summary class="callout-title">${expected}</summary>`),
      `${language}: the summary is not "${expected}"`,
    );
  }
});

test('a collapsible callout keeps inline formatting in its title', async () => {
  const bold = await renderMarkdown('> [!note]- **Bold** title\n> Body\n');
  assert.match(bold.html, /<summary class="callout-title"><strong>Bold<\/strong> title<\/summary>/);
  assert.match(bold.html, /<p>Body<\/p>/);

  const code = await renderMarkdown('> [!note]- Using `code` in title\n> Body\n');
  assert.match(code.html, /<summary class="callout-title">Using <code>code<\/code> in title<\/summary>/);
  assert.match(code.html, /<p>Body<\/p>/);
});

// --- Delimited data tables ---------------------------------------------------

test('csv quoting, escaped quotes, embedded newlines and CRLF are read exactly', async () => {
  const source = [
    '```csv',
    'name,note,qty',
    '"Smith, J","said ""hello""","3"',
    '"multi',
    'line","plain",2',
    'ragged',
    '```',
    '',
  ].join('\n');
  const { html, hasTable, hasCode } = await renderMarkdown(source);
  assert.ok(hasTable, 'a csv fence did not set hasTable');
  assert.ok(!hasCode, 'a csv fence was also counted as a code block');
  assert.match(html, /<div class="table-scroll" role="region" aria-label="Table 1" tabindex="0"><table>/);
  assert.match(html, /<th scope="col">name<\/th><th scope="col">note<\/th><th scope="col">qty<\/th>/);
  assert.match(html, /<td>Smith, J<\/td><td>said "hello"<\/td><td>3<\/td>/);
  assert.match(html, /<td>multi\nline<\/td><td>plain<\/td><td>2<\/td>/);
  assert.match(html, /<td>ragged<\/td><td><\/td><td><\/td>/, 'a ragged row was not padded');

  const crlf = await renderMarkdown('```csv\r\nname,note\r\nA,"one\r\ntwo"\r\n```\r\n');
  assert.match(crlf.html, /<th scope="col">name<\/th><th scope="col">note<\/th>/);
  assert.match(crlf.html, /<td>A<\/td><td>one\ntwo<\/td>/, 'CRLF input was not normalised to LF');
});

test('tsv uses tabs, and both delimiters escape markup as text', async () => {
  const { html } = await renderMarkdown(
    ['```tsv', 'key\tvalue', 'a\t<img src=x onerror=alert(1)>', '```', ''].join('\n'),
  );
  assert.match(html, /<th scope="col">key<\/th><th scope="col">value<\/th>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img\b/);
});

test('a final explicitly quoted empty record survives, and a trailing line break adds no row', () => {
  const single = parseDelimitedTable('name\n""', ',');
  assert.deepEqual(single?.header, ['name']);
  assert.deepEqual(single?.rows, [['']], 'a final quoted empty record was dropped');

  const double = parseDelimitedTable('name\n""\n""', ',');
  assert.deepEqual(double?.rows, [[''], ['']], 'a quoted empty record after a quoted record was dropped');

  const terminated = parseDelimitedTable('name\n""\n', ',');
  assert.deepEqual(terminated?.rows, [['']], 'the trailing line break invented a phantom row');

  assert.equal(parseDelimitedTable('""', ','), undefined, 'a lone quoted empty cell became a table');
});

test('an empty delimited block stays an ordinary code block', async () => {
  const { html, hasTable } = await renderMarkdown('```csv\n\n```\n');
  assert.ok(!hasTable, 'an empty csv fence claimed the table capability');
  assert.match(html, /<figure class="code-block" data-code-language="csv">/);
});

test('a delimited block whose every cell is empty stays an ordinary code block', async () => {
  // The lone `""` is the case that used to reach the table builder with no
  // header row at all and fail with a TypeError instead of a readable fence.
  for (const source of ['```csv\n""\n```\n', '```csv\n,\n```\n', '```csv\n""\n""\n```\n']) {
    const { html, hasTable } = await renderMarkdown(source);
    assert.ok(!hasTable, `${JSON.stringify(source)}: an empty table claimed the capability`);
    assert.match(html, /<figure class="code-block" data-code-language="csv">/);
  }

  const kept = await renderMarkdown('```csv\nname,\nAda,\n```\n');
  assert.ok(kept.hasTable, 'a table with one non-empty cell was treated as empty');
  assert.match(kept.html, /<th scope="col">name<\/th><th scope="col"><\/th>/);
  assert.match(kept.html, /<td>Ada<\/td><td><\/td>/);
});

test('an unterminated quoted field fails the build', async () => {
  await assert.rejects(
    renderMarkdown('```csv\na,b\n"open,2\n```\n'),
    /quoted field is never closed/,
  );
  await assert.rejects(
    renderMarkdown('```csv\na,b\n"closed"junk,2\n```\n'),
    /closing quote must be followed by a delimiter or a line break/,
  );
});

test('a GFM table also sets hasTable and names its scroll region', async () => {
  const { html, hasTable } = await renderMarkdown('| a | b |\n| - | - |\n| 1 | 2 |\n');
  assert.ok(hasTable, 'a GFM table did not set hasTable');
  assert.match(html, /role="region" aria-label="Table 1"/);
});

// --- Timeline ----------------------------------------------------------------

test('a timeline accepts structured items and date:title pairs', async () => {
  const source = [
    '```timeline',
    '- date: 2024-01-01',
    '  title: Founded',
    '  description: The first note.',
    '  tag: milestone',
    '- 2024-02: Launched',
    '```',
    '',
  ].join('\n');
  const { html, hasTimeline } = await renderMarkdown(source);
  assert.ok(hasTimeline, 'a timeline fence did not set hasTimeline');
  assert.match(html, /<ol class="vertical-timeline">/);
  assert.match(
    html,
    /<li class="vertical-timeline-item"><time class="vertical-timeline-date" datetime="2024-01-01">2024-01-01<\/time><strong class="vertical-timeline-title">Founded<\/strong><span class="vertical-timeline-tag">milestone<\/span><p class="vertical-timeline-body">The first note.<\/p><\/li>/,
  );
  assert.match(
    html,
    /<li class="vertical-timeline-item"><time class="vertical-timeline-date" datetime="2024-02">2024-02<\/time><strong class="vertical-timeline-title">Launched<\/strong><\/li>/,
  );
});

test('a malformed timeline fails rather than publishing its YAML', async () => {
  await assert.rejects(
    renderMarkdown('```timeline\n- date: 2024-01\n  title: Fine\n  colour: red\n```\n'),
    /unknown field "colour"/,
  );
  await assert.rejects(renderMarkdown('```timeline\ndate: 2024-01\n```\n'), /not a YAML sequence/);
});

test('timeline text is escaped, not interpreted', async () => {
  const { html } = await renderMarkdown(
    '```timeline\n- date: 2024-01\n  title: "<script>alert(1)</script>"\n```\n',
  );
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
});

test('a timeline rejects duplicate aliases and non-scalar fields', async () => {
  await assert.rejects(
    renderMarkdown('```timeline\n- date: 2024-01\n  title: T\n  tag: a\n  status: b\n```\n'),
    /uses both "tag" and "status"/,
  );
  await assert.rejects(
    renderMarkdown('```timeline\n- date: 2024-01\n  title: T\n  description: { a: 1 }\n```\n'),
    /non-scalar "description"/,
  );
  await assert.rejects(
    renderMarkdown('```timeline\n- date: 2024-01\n  title: T\n  tag: [a, b]\n```\n'),
    /non-scalar "tag"/,
  );
  await assert.rejects(
    renderMarkdown('```timeline\n- date: 2024-01\n  title: T\n  status: { b: 2 }\n```\n'),
    /non-scalar "status"/,
  );
});

test('a timeline emits datetime only for a real calendar date', async () => {
  const cases = [
    ['2024', ' datetime="2024"'],
    ['2024-02', ' datetime="2024-02"'],
    ['2024-02-29', ' datetime="2024-02-29"'],
    ['2023-02-29', ''],
    ['2024-99-99', ''],
    ['2024-04-31', ''],
    ['2024-01-01T99:99', ''],
    ['Spring 2024', ''],
  ] as const;
  for (const [date, attribute] of cases) {
    const { html } = await renderMarkdown(`\`\`\`timeline\n- date: "${date}"\n  title: T\n\`\`\`\n`);
    const time = /<time class="vertical-timeline-date"([^>]*)>/.exec(html);
    assert.ok(time !== null, `${date}: no <time> element`);
    assert.match(time[1]!, new RegExp(`^${attribute}$`), `${date}: wrong datetime attribute ${JSON.stringify(time[1])}`);
  }
});

test('an empty timeline stays an ordinary code block', async () => {
  const { html, hasTimeline } = await renderMarkdown('```timeline\n\n```\n');
  assert.ok(!hasTimeline);
  assert.match(html, /data-code-language="timeline"/);
});

// --- Formula cards -----------------------------------------------------------

test('a math fence becomes a card with its title, label and build-time MathML', async () => {
  const { html, hasMath, hasFormulaCard } = await renderMarkdown(
    '```math title="Euler" label="(1)"\ne^{i\\pi}+1=0\n```\n',
  );
  assert.ok(hasMath && hasFormulaCard);
  assert.match(html, /<figure class="formula-card" data-formula-kind="math" data-formula-tex="e\^\{i\\pi\}\+1=0">/);
  assert.match(html, /<figcaption class="formula-card-header">Euler<span class="formula-card-label">\(1\)<\/span><\/figcaption>/);
  assert.match(html, /<div class="formula-card-body" tabindex="0"><math data-pagefind-ignore display="block"/);
  assert.doesNotMatch(html, /<code\b[^>]*language-math/);
  assert.doesNotMatch(html, /\sstyle="/);
});

test('percent comment lines carry the title and do not reach the page', async () => {
  const { html, hasFormulaCard } = await renderMarkdown(
    '```math\n% title: Maxwell\n% label: (2)\n\\nabla \\times E = 0\n```\n',
  );
  assert.ok(hasFormulaCard);
  assert.match(html, /<figcaption class="formula-card-header">Maxwell<span class="formula-card-label">\(2\)<\/span>/);
  assert.doesNotMatch(html, /% title|% label/);
});

test('only leading percent comments are directives; a later one stays in the TeX', async () => {
  const { html, hasFormulaCard } = await renderMarkdown('```math\nx = 1\n% title: NotLeading\n```\n');
  assert.ok(hasFormulaCard);
  assert.doesNotMatch(html, /figcaption/, 'a non-leading directive became the card header');
  assert.match(html, /data-formula-tex="x = 1\n% title: NotLeading"/);
});

test('a formula fence with no expression left stays a literal code block', async () => {
  for (const language of ['math', 'chem']) {
    const { html, hasMath, hasCode, hasFormulaCard } = await renderMarkdown(
      `\`\`\`${language}\n% title: Only a header\n\`\`\`\n`,
    );
    assert.equal(hasFormulaCard, false, `${language}: an empty card claimed the formula capability`);
    assert.equal(hasMath, false, `${language}: an empty card claimed the math capability`);
    assert.equal(hasCode, true, `${language}: the fallback is not a code block`);
    assert.match(html, new RegExp(`<figure class="code-block" data-code-language="${language}">`));
    assert.match(html, /% title: Only a header/);
    assert.doesNotMatch(html, /formula-card/);
  }

  const blank = await renderMarkdown('```math\n\n```\n');
  assert.equal(blank.hasFormulaCard, false);
  assert.match(blank.html, /<figure class="code-block" data-code-language="math">/);
  assert.doesNotMatch(blank.html, /<math\b/);
});

test('chem wraps raw chemistry in ce, and keeps authored mhchem commands', async () => {
  const raw = await renderMarkdown('```chem\n2H2 + O2 -> 2H2O\n```\n');
  assert.match(raw.html, /data-formula-kind="chem"/);
  assert.match(raw.html, /data-formula-tex="\\ce\{2H2 \+ O2 -&gt; 2H2O\}"/);
  assert.match(raw.html, /<math\b/);

  const authored = await renderMarkdown('```chem\n\\pu{123 kJ mol-1}\n```\n');
  assert.match(authored.html, /data-formula-tex="\\pu\{123 kJ mol-1\}"/);
});

test('display and inline dollar math keep their existing carriers', async () => {
  const display = await renderMarkdown('$$\na+b\n$$\n');
  assert.match(display.html, /<span class="math-display" tabindex="0"><math\b/);
  assert.equal(display.hasFormulaCard, false);
  const inline = await renderMarkdown('See $$x^2$$ inline.\n');
  assert.match(inline.html, /<span class="math-inline"><math\b/);
});

// --- mhchem ------------------------------------------------------------------

test('mhchem renders formulas, reactions, equilibrium, units and isotopes as CSP-clean MathML', () => {
  const corpus = [
    String.raw`\ce{H2O}`,
    String.raw`\ce{2H2 + O2 -> 2H2O}`,
    String.raw`\ce{CO2 + C <=> 2CO}`,
    String.raw`\pu{123 kJ mol-1}`,
    String.raw`\ce{^{227}_{90}Th+}`,
  ];
  for (const tex of corpus) {
    const markup = renderMath(tex, true);
    assert.match(markup, /^<math\b/, `${tex}: no MathML root`);
    assert.doesNotMatch(markup, /\sstyle="/, `${tex}: an inline style survived extraction`);
    assert.doesNotMatch(markup, /\sid=|<a\b/, `${tex}: a document identifier or link survived`);
    for (const [, attribute, value] of markup.matchAll(/\s(mathcolor|mathbackground|color|background)="([^"]*)"/g)) {
      assert.equal(value, 'currentColor', `${tex}: author-chosen ${attribute}="${value}"`);
    }
  }
});

// --- Image zoom eligibility --------------------------------------------------

test('the zoom capability matches standalone described images only', async () => {
  const cases = [
    ['![A chart](https://example.test/chart.png)\n', true],
    ['![A caption](https://example.test/chart.png "Visible caption")\n', true],
    ['Text before ![inline](https://example.test/x.png) text after.\n', false],
    ['[![linked](https://example.test/x.png)](https://example.test/)\n', false],
    ['![](https://example.test/decorative.png)\n', false],
    ['| a |\n| - |\n| ![cell](https://example.test/x.png) |\n', false],
  ] as const;
  for (const [source, expected] of cases) {
    const { hasZoomableImage, html } = await renderMarkdown(source);
    assert.equal(hasZoomableImage, expected, `${source.trim()}: wrong zoom capability`);
    assert.doesNotMatch(html, /data-zoomable/, 'the build must leave image markup unchanged for runtime marking');
  }
});

test('an image the sanitizer strips never opts a page into the zoom assets', async () => {
  const cases = [
    '![Evil](javascript:alert(1))\n',
    '![Svg](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)\n',
  ] as const;
  for (const source of cases) {
    const { hasZoomableImage, html } = await renderMarkdown(source);
    assert.equal(hasZoomableImage, false, `${source.trim()}: a rejected src claimed the zoom capability`);
    assert.match(html, /<img\b/, `${source.trim()}: no image element, so the check would prove nothing`);
  }
});

// --- Residue scan over component markup --------------------------------------

/** Write one page into a scratch site and return what the residue scan reports. */
function residueFor(html: string): string[] {
  const root = mkdtempSync(join(tmpdir(), 'anc-residue-'));
  try {
    writeFileSync(
      join(root, 'index.html'),
      `<!doctype html><html lang="en"><body>${html}</body></html>`,
      'utf8',
    );
    return scanResidue(root).findings;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

test("a formula card's TeX may contain [[ without tripping the residue scan", async () => {
  const cases = [
    ['```math\n[[1, 2], [3, 4]]\n```\n', '[[1, 2], [3, 4]]'],
    ['```chem\n[[Co(NH3)6]]^{3+}\n```\n', '[[Co(NH3)6]]'],
  ] as const;
  for (const [source, marker] of cases) {
    const { html, hasFormulaCard } = await renderMarkdown(source);
    assert.ok(hasFormulaCard, `${source.trim()}: no formula card`);
    assert.ok(html.includes(marker), `${source.trim()}: the TeX marker never reached the page`);
    assert.deepEqual(residueFor(html), [], `${source.trim()}: the card's own source was read as a wikilink`);
  }
});

test('the residue scan still reads prose, attributes, and non-formula figures', () => {
  assert.deepEqual(residueFor('<p>[[stray]]</p>'), ['index.html: contains unresolved [[wikilink]]']);
  assert.deepEqual(residueFor('<div data-x="javascript:alert(1)">x</div>'), [
    'index.html: contains javascript: URL',
  ]);
  assert.deepEqual(
    residueFor('<figure class="image-figure" data-formula-tex="[[x]]"></figure>'),
    ['index.html: contains unresolved [[wikilink]]'],
    'only a formula-card figure may carry bracketed TeX',
  );
});

// --- Raw-HTML sanitizer negatives --------------------------------------------

test('raw HTML cannot spoof the table region, callout, summary or formula attributes', async () => {
  const role = await renderMarkdown('<div class="table-scroll" role="alert" aria-label="Fake Alert">text</div>\n');
  assert.doesNotMatch(role.html, /role="alert"/);
  assert.doesNotMatch(role.html, /role=/, 'an arbitrary role survived on the table region');
  assert.match(role.html, /aria-label="Fake Alert"/, 'the bound label was dropped rather than bounded');

  const longLabel = await renderMarkdown(
    `<div class="table-scroll" role="region" aria-label="${'A'.repeat(5000)}">x</div>\n`,
  );
  const label = /aria-label="([^"]*)"/.exec(longLabel.html)?.[1] ?? '';
  assert.ok(label.length > 0 && label.length <= 121, `an unbounded label survived (${label.length} characters)`);
  assert.match(longLabel.html, /role="region"/, 'an explicit region role was dropped');

  const callout = await renderMarkdown(
    '<details class="callout" open="evil" data-callout="javascript:alert(1)">' +
      '<summary class="callout-title">x</summary>y</details>\n',
  );
  assert.doesNotMatch(callout.html, /javascript:/);
  assert.doesNotMatch(callout.html, /data-callout=/, 'an invalid callout kind survived');
  assert.doesNotMatch(callout.html, /open="evil"/);
  assert.match(callout.html, /<details[^>]*\sopen(?:="")?\s*>/, 'the boolean open attribute was not normalised');

  const orphan = await renderMarkdown('<summary class="callout-title">Loose</summary>\n');
  assert.doesNotMatch(orphan.html, /<summary/, 'an orphan summary survived outside a details element');
  assert.match(orphan.html, /Loose/);

  const forged = await renderMarkdown(
    '<figure class="image-figure" data-formula-kind="math" data-formula-tex="x">' +
      '<img src="https://example.test/x.png" alt="x"></figure>\n',
  );
  assert.doesNotMatch(forged.html, /data-formula-kind|data-formula-tex/);

  const kind = await renderMarkdown('<figure class="formula-card" data-formula-kind="evil">x</figure>\n');
  assert.doesNotMatch(kind.html, /data-formula-kind/, 'an invalid formula kind survived');
});
