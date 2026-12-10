/**
 * The plain-text projection of a note body: what `<title>`, `og:title`, the
 * excerpt, the feed summary, and the search result actually say.
 *
 * Every fixture here is the shape a line-oriented strip got wrong: a `#` that
 * is code rather than a heading, a fence that a heading pattern matched through,
 * a math span whose removal strands the next punctuation mark, and a link whose
 * syntax is not prose. The projection reads a parsed document, so these are
 * statements about the parser's reading rather than about a pattern's.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { projectMarkdown } from '../scripts/markdown-plain.ts';

test('a heading is a title only when the parser reads it as one', () => {
  // The reported defect: `# …` inside a fenced block and an indented block is
  // code, and a line scan promotes it to the note's title.
  const codeOnly = [
    '```sh',
    '#!/bin/sh',
    '# not a heading',
    '```',
    '',
    '    # indented code',
    '',
    'Ordinary prose.',
    '',
  ].join('\n');
  assert.deepEqual(projectMarkdown(codeOnly), {
    title: undefined,
    excerpt: 'Ordinary prose.',
  });

  // A shebang and a hashtag in prose are text, not headings, and stay in the
  // excerpt where a reader sees them.
  const prose = '# Real title\n\nRun #!/bin/sh, and #hashtag stays prose.\n';
  assert.deepEqual(projectMarkdown(prose), {
    title: 'Real title',
    excerpt: 'Run #!/bin/sh, and #hashtag stays prose.',
  });

  // Only a top-level `h1` names the note; a deeper heading is a section.
  assert.equal(projectMarkdown('## Section\n\nprose\n').title, undefined);
});

test('a title is the heading text with links and code read as text', () => {
  assert.equal(
    projectMarkdown('# [Guide](/guide/) to `pnpm` and $$\\alpha$$ math\n').title,
    'Guide to and math',
  );
  assert.equal(projectMarkdown('# See ![logo](/logo.png) here\n').title, 'See logo here');
});

test('a removed code span or math span keeps the word boundary around it', () => {
  // A whitespace-only run between the removal and the next inline container is
  // part of the seam. Consuming it cleared the pending boundary and joined the
  // words, so a description read `Usealways` and a title `Guide toworkspaces`.
  assert.equal(projectMarkdown('Use `foo` **always**\n').excerpt, 'Use always');
  assert.equal(
    projectMarkdown('# Guide to `x` [workspaces](/ws/)\n').title,
    'Guide to workspaces',
  );
  assert.equal(projectMarkdown('Before $$x$$ **after**.\n').excerpt, 'Before after.');
});

test('the excerpt is prose, with syntax, code, and math removed', () => {
  const source = [
    '# Heading that is not excerpt text',
    '',
    'See [beta](/beta/), ![alt](/logo.png), and `code`.',
    '',
    '```js',
    '# not a heading',
    '```',
    '',
    String.raw`The bound is $$\alpha$$ and the limit is $$\beta$$.`,
    '',
    'It costs $5 and then $10 later.',
    '',
    '    indented code',
    '',
  ].join('\n');
  assert.deepEqual(projectMarkdown(source), {
    title: 'Heading that is not excerpt text',
    excerpt:
      'See beta, alt, and. ' +
      'The bound is and the limit is. ' +
      'It costs $5 and then $10 later.',
  });
  // Note the last row: a single `$` is currency, because the parser runs with
  // the renderer's `singleDollarTextMath: false`. A stripper wider than the
  // renderer eats an author's prices.
});

test('an unresolved reference link and its definition stay as written', () => {
  // Nothing here resolves a reference link, so re-reading it as its label would
  // be this module inventing an interpretation the renderer does not make.
  const source = 'A ref [text][ci] stays.\n\n[ci]: https://example.invalid/\n';
  assert.equal(
    projectMarkdown(source).excerpt,
    'A ref [text][ci] stays. [ci]: https://example.invalid/',
  );
});

test('the excerpt is cut at the bound with one ellipsis and no stray space', () => {
  const long = `${'word '.repeat(60)}.`;
  const { excerpt } = projectMarkdown(`${long}\n`);
  assert.ok(excerpt.length <= 201, `the excerpt is ${excerpt.length} characters`);
  assert.ok(excerpt.endsWith('…'), 'the excerpt was not cut');
  assert.ok(!excerpt.includes('  '), 'the bound left a doubled space');
  assert.ok(!excerpt.endsWith(' …'), 'the bound left a space before the ellipsis');
});

test('the excerpt bound never splits a surrogate pair', () => {
  // `'a'.repeat(199)` puts an emoji's high surrogate exactly where a UTF-16
  // slice at the 200-unit bound would cut it from its low surrogate. The bound
  // counts code points, so the pair is kept whole and the ellipsis follows it.
  const { excerpt } = projectMarkdown(`${'a'.repeat(199)}😀tail\n`);
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(excerpt),
    `the excerpt carries an unpaired surrogate: ${JSON.stringify(excerpt)}`,
  );
  assert.ok(excerpt.includes('😀'), 'the pair was dropped instead of kept whole');
  assert.ok(excerpt.endsWith('…'), 'the excerpt was not cut');
  assert.equal(
    Array.from(excerpt).length,
    201,
    'the bound did not keep 200 code points plus the ellipsis',
  );
});
