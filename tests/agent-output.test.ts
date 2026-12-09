/**
 * The opt-in agent-facing output: `/llms.txt` and `/notes/<slug>.md`. Asserts
 * over the artifact, not source text: off means absent and the inventory
 * refuses a stray file; copies are projections with no frontmatter, withheld
 * content, raw HTML, or unfollowable route; and the inventory, residue, and
 * secret gates all see them.
 */

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { markdownToMdast, type MdastNode } from 'satteri';
import type { ContentEntry } from '../src/lib/schema.ts';
import { loadArtifact } from '../src/lib/artifact-source.ts';
import {
  AGENT_OUTPUT_VARIABLE,
  agentNoteFile,
  agentOutputEnabled,
  renderAgentNoteMarkdown,
  renderLlmsIndex,
  type AgentSite,
} from '../src/lib/agent-output.ts';
import { emitAgentOutput } from '../scripts/emit-agent-output.ts';
import { assertOutputInventory } from '../scripts/verify-output-inventory.ts';
import { assertNoResidue, scanResidue } from '../scripts/scan-residue.ts';
import { scanSecrets } from '../scripts/scan-secrets.ts';
import { BuildFailure } from '../scripts/write-report.ts';
import { startPreview } from '../scripts/preview-site.ts';
import { PNG_UNICODE } from './support/media.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST = join(ROOT, 'dist');
const BINARY = join(ROOT, 'bin/anc.mjs');
const ARTIFACT = loadArtifact();

/** This project's own name, read from the manifest rather than spelled. */
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string };
const OWN_NAME = MANIFEST.name.replace(/^@[^/]+\//, '');
const OWN_NAME_TOKEN = new RegExp(
  `(?:^|[^a-z0-9_])${OWN_NAME.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}(?:[^a-z0-9_]|$)`,
  'i',
);

const SITE: AgentSite = {
  title: 'Field Notes',
  description: 'A collection of notes, published as static pages.',
  origin: 'https://notes.example.org',
  language: 'en',
};

function entry(overrides: Partial<ContentEntry> & Pick<ContentEntry, 'slug' | 'title'>): ContentEntry {
  return { excerpt: '', markdown: '', outgoing: [], backlinks: [], ...overrides };
}

/** A temporary directory removed however the callback returns. */
function scratch<T>(prefix: string, body: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** Copy the built site so a case can add or remove one member without touching `dist/`. */
function copyDist(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-output-dist-'));
  cpSync(DIST, root, { recursive: true });
  return root;
}

function inventoryFailure(root: string, agentOutput: boolean): BuildFailure {
  try {
    assertOutputInventory(root, ARTIFACT, undefined, { agentOutput });
  } catch (error) {
    assert.ok(error instanceof BuildFailure, 'the inventory failure lost its disclosure-checked type');
    assert.equal(error.code, 'output-inventory-mismatch');
    return error;
  }
  assert.fail('expected the output inventory to fail');
}

test('the switch is off unless the build environment says otherwise', () => {
  assert.equal(agentOutputEnabled({}), false);
  assert.equal(agentOutputEnabled({ [AGENT_OUTPUT_VARIABLE]: '' }), false);
  assert.equal(agentOutputEnabled({ [AGENT_OUTPUT_VARIABLE]: 'true' }), false);
  assert.equal(agentOutputEnabled({ [AGENT_OUTPUT_VARIABLE]: '1' }), true);
});

test('the index lists published notes, grouped, with absolute percent-encoded links', () => {
  const entries = [
    entry({ slug: 'beta', title: 'Beta [draft]', excerpt: 'Second\nnote.', collection: 'journal' }),
    entry({ slug: '日记-今天', title: '日记 今天', markdown: 'x', collection: 'journal' }),
    entry({ slug: 'alpha', title: 'Alpha', excerpt: '' }),
  ];
  const index = renderLlmsIndex(SITE, entries);

  assert.ok(index.startsWith('# Field Notes\n'), 'the index does not open with the site title');
  assert.ok(index.includes('> A collection of notes, published as static pages.\n'), 'the blockquote is missing');
  assert.ok(index.indexOf('## Notes') < index.indexOf('## journal'), 'the ungrouped section is not first');
  assert.ok(
    index.includes('- [Alpha](https://notes.example.org/notes/alpha.md)\n'),
    'an empty excerpt was followed by a colon',
  );
  assert.ok(
    index.includes('- [Beta \\[draft\\]](https://notes.example.org/notes/beta.md): Second note.'),
    'the entry line is not a link with its excerpt on one line',
  );
  assert.ok(
    index.includes('](https://notes.example.org/notes/%E6%97%A5%E8%AE%B0-%E4%BB%8A%E5%A4%A9.md)'),
    'a non-ASCII slug was not percent-encoded like the sitemap',
  );
  assert.ok(index.endsWith('\n') && !index.includes('\r'), 'the index is not LF text ending in one newline');
});

test('the index is flat with no collection, and empty for an empty corpus', () => {
  const flat = renderLlmsIndex(SITE, [entry({ slug: 'only', title: 'Only', markdown: 'x' })]);
  assert.ok(flat.includes('## Notes\n\n- [Only]'), 'a corpus without collections did not use the flat section');
  assert.equal(flat.match(/^## /gm)?.length, 1, 'a flat index emitted more than one section');
  assert.ok(!renderLlmsIndex(SITE, []).includes('## '), 'an empty corpus emitted a section heading');

  const localized = renderLlmsIndex(
    { ...SITE, language: 'zh-CN' },
    [entry({ slug: 'only', title: 'Only', markdown: 'x' })],
  );
  assert.ok(localized.includes('## 笔记'), 'the section heading did not follow the site language');
});

test('a note copy carries public fields, resolved routes, and no raw HTML', () => {
  const markdown = [
    'A link to [[beta]] and a withheld target [[secret]].',
    '',
    'Inline `[[x]]` in code stays as written.',
    '',
    '```text',
    '[[fenced]]',
    '```',
    '',
    '<div class="frame">kept text</div>',
    '',
    '<script>window.alert("nope")</script>',
    '',
    '![chart](/_assets/abc-chart.png)',
    '',
    '[relative](../elsewhere/)',
    '',
    '[asset](/_assets/abc-chart.png)',
  ]
    .join('\n')
    .replace('[[beta]]', '[beta](/beta/)')
    .replace('[[secret]]', '[secret](/private/)');
  const text = renderAgentNoteMarkdown(
    SITE,
    entry({
      slug: 'alpha',
      title: 'Alpha',
      excerpt: 'The first note.',
      description: 'A description.',
      created: '2026-01-01',
      updated: '2026-01-02',
      collection: 'journal',
      language: 'en',
      tags: ['one', 'two'],
      aliases: ['first'],
      markdown,
    }),
    new Set(['alpha', 'beta']),
  );

  assert.ok(text.startsWith('# Alpha\n'), 'the copy does not open with the title');
  assert.ok(text.includes('> A description.\n'), 'the summary prefers the description');
  assert.ok(text.includes('- Canonical: https://notes.example.org/notes/alpha/'), 'the canonical URL is missing');
  assert.ok(text.includes('- Created: 2026-01-01') && text.includes('- Updated: 2026-01-02'));
  assert.ok(text.includes('- Collection: journal') && text.includes('- Language: en'));
  assert.ok(text.includes('- Tags: one, two') && text.includes('- Aliases: first'));

  assert.ok(text.includes('[beta](https://notes.example.org/notes/beta/)'), 'a published route was not rewritten');
  assert.ok(text.includes('[secret](https://notes.example.org/private/)'), 'a withheld link lost its route');
  assert.ok(text.includes('`[[x]]`'), 'an inline code span was rewritten');
  assert.ok(text.includes('```text\n[[fenced]]\n```'), 'a fenced code block was rewritten');
  assert.ok(!text.includes('<div'), 'a raw HTML tag survived');
  assert.ok(text.includes('kept text'), 'a raw HTML block lost its text');
  assert.ok(!text.includes('<script'), 'a raw script block survived');
  assert.ok(!text.includes('window.alert'), 'a raw script body survived');
  assert.ok(
    text.includes('![chart](https://notes.example.org/_assets/abc-chart.png)'),
    'a local image was not made absolute',
  );
  assert.ok(
    text.includes('[relative](https://notes.example.org/notes/elsewhere/)'),
    'a relative destination was not resolved against the note page',
  );
  assert.ok(text.includes('[asset](https://notes.example.org/_assets/abc-chart.png)'), 'a link to an asset is not absolute');
  assert.ok(!text.includes('](/'), 'a root-relative destination survived');
  assert.ok(text.endsWith('\n') && !text.includes('\r'), 'the copy is not LF text ending in one newline');
});

test('an image served from a configured media origin uses that origin', () => {
  const text = renderAgentNoteMarkdown(
    { ...SITE, mediaOrigin: 'https://media.example.org' },
    entry({ slug: 'alpha', title: 'Alpha', markdown: '![chart](/_assets/abc-chart.png)\n' }),
    new Set(['alpha']),
  );
  assert.ok(
    text.includes('](https://media.example.org/_assets/abc-chart.png)'),
    'the delivered media origin was not used for an image',
  );
});

test('an HTML block leaves inert text, and a comment leaves nothing', () => {
  const text = renderAgentNoteMarkdown(
    SITE,
    entry({
      slug: 'alpha',
      title: 'Alpha',
      markdown: [
        '<div class="frame">',
        '[gone](/beta/) and ![chart](/_assets/abc-chart.png)',
        '</div>',
        '',
        '<!-- a > b [c](/beta/) -->',
        '',
        'after <b>bold</b> text',
      ].join('\n'),
    }),
    new Set(['alpha', 'beta']),
  );
  // An HTML block's body is literal on the page, so no stripped tag may leave a
  // destination that reads as a link nothing rewrote.
  assert.ok(!text.includes('[gone]('), 'a stripped tag left a live link behind');
  assert.ok(!text.includes('![chart]('), 'a stripped tag left a live image behind');
  assert.ok(text.includes('\\[gone\\](/beta/)'), 'the block text was not reduced to inert text');
  assert.ok(!text.includes('<!--') && !text.includes('-->'), 'an HTML comment survived, wholly or in part');
  assert.ok(!text.includes('c]('), 'a comment body was carried into the prose');
  assert.ok(text.includes('after bold text'), 'an inline tag was not reduced to its text');
});

test('raw HTML in published metadata is reduced to text in both files', () => {
  const raw = entry({
    slug: 'raw',
    title: 'Raw <b>bold</b>',
    excerpt: 'A <script>bad()</script> note.',
    markdown: 'x',
  });
  const index = renderLlmsIndex(SITE, [raw]);
  assert.ok(!index.includes('<'), 'raw HTML survived into the index');
  assert.ok(!index.includes('bad()'), 'a script body survived into the index');
  assert.ok(index.includes('Raw bold'), 'a tag was removed with its text');

  const copy = renderAgentNoteMarkdown(SITE, raw, new Set(['raw']));
  assert.ok(!copy.includes('<b>'), 'raw HTML survived into the note copy header');
  assert.ok(!copy.includes('bad()'), 'a script body survived into the note copy header');
});

test('an inline document-context element drops its body with the page', () => {
  const markdown = [
    'Hello <script>window.alert(1)</script> and <style>.a{display:none}</style> and <iframe src="https://evil.example">frame</iframe> world.',
    '',
    'Inline <svg><script>console.log(4)</script></svg> done.',
    '',
    'Nested <svg><svg>inner-svg</svg></svg> end.',
    '',
    'Unclosed <script>unclosed-body',
    '',
    '<textarea>not visible text</textarea>',
    '',
    'Quoted <iframe title="a > b">quoted-frame</iframe> end.',
  ].join('\n');
  const text = renderAgentNoteMarkdown(SITE, entry({ slug: 'alpha', title: 'Alpha', markdown }), new Set(['alpha']));

  for (const leaked of [
    'window.alert',
    '.a{display',
    'evil.example',
    'console.log',
    'inner-svg',
    'unclosed-body',
    'not visible text',
    'quoted-frame',
  ]) {
    assert.ok(!text.includes(leaked), `an inline document-context body leaked: ${leaked}`);
  }
  for (const tag of ['<script', '<style', '<iframe', '<svg', '<textarea']) {
    assert.ok(!text.includes(tag), `a document-context tag survived: ${tag}`);
  }
  assert.ok(text.includes('Hello') && text.includes('world.'), 'the prose around a dropped element was lost');
  assert.ok(text.includes('Inline') && text.includes('done.'), 'an inline element dropped its whole paragraph');
  assert.ok(text.includes('Nested') && text.includes('end.'), 'a nested document-context element over-ran its range');
  assert.ok(text.includes('Quoted') && text.includes('end.'), 'a quoted `>` hid an inline element from the walk');
});

test('a void or self-closing element drops its own node and nothing after it', () => {
  const markdown = [
    'Hello <embed src="https://example.org/x"> world.',
    '',
    'Hello <svg /> world.',
    '',
    'Hello <math /> world.',
    '',
    '<embed src="https://example.org/x">',
    '',
    'Important note body.',
    '',
    'Kept <script/>after-script',
  ].join('\n');
  const text = renderAgentNoteMarkdown(SITE, entry({ slug: 'alpha', title: 'Alpha', markdown }), new Set(['alpha']));

  assert.ok(!text.includes('example.org/x'), 'a void element survived into the copy');
  assert.ok(!text.includes('<svg') && !text.includes('<math'), 'a self-closing element survived into the copy');
  assert.equal(
    text.match(/world\./g)?.length,
    3,
    'a void or self-closing element deleted the prose that follows it on its line',
  );
  assert.ok(text.includes('Important note body.'), 'a block-level void element deleted the rest of the note');
  assert.ok(text.includes('Kept'), 'a raw-text element deleted the prose before it');
  assert.ok(!text.includes('after-script'), 'a self-closing raw-text element was read as a whole element');
});

test('a quoted `<` in an inline document-context tag does not hide its body', () => {
  const markdown = [
    'Hello <script data-x="a < b">alert(1)</script> world.',
    '',
    'Hello <iframe title="a < b">frame-leak</iframe> world.',
  ].join('\n');
  const text = renderAgentNoteMarkdown(SITE, entry({ slug: 'alpha', title: 'Alpha', markdown }), new Set(['alpha']));

  assert.ok(!text.includes('alert(1)'), 'a quoted `<` hid an inline script body from the walk');
  assert.ok(!text.includes('frame-leak'), 'a quoted `<` hid an inline iframe body from the walk');
  assert.ok(!text.includes('<script') && !text.includes('<iframe'), 'a quoted `<` kept an element tag in the copy');
  assert.equal(text.match(/world\./g)?.length, 2, 'a quoted `<` deleted the prose around a dropped element');
});

test('a destination is rewritten in its own slot, never in the label or title', () => {
  const text = renderAgentNoteMarkdown(
    SITE,
    entry({
      slug: 'alpha',
      title: 'Alpha',
      markdown: ['[note](</beta/> "/beta/")', '', '[tag]( /tags/foo/ "/tags/foo/")'].join('\n'),
    }),
    new Set(['alpha', 'beta']),
  );

  assert.ok(
    text.includes('[note](<https://notes.example.org/notes/beta/> "/beta/")'),
    'an angle-bracketed destination was not rewritten in place',
  );
  assert.ok(
    text.includes('[tag]( https://notes.example.org/tags/foo/ "/tags/foo/")'),
    'a space-padded destination was not rewritten in place',
  );
  assert.ok(!text.includes('</beta/>') && !text.includes(' /tags/foo/ '), 'a destination was left root-relative');
  assert.ok(text.includes('"/beta/"') && text.includes('"/tags/foo/"'), 'a title that repeats the URL was mutated');
});

test('a destination is found past a title that repeats the delimiter', () => {
  const text = renderAgentNoteMarkdown(
    SITE,
    entry({ slug: 'alpha', title: 'Alpha', markdown: '[note](/beta/ "see ](x)")' }),
    new Set(['alpha', 'beta']),
  );

  assert.ok(
    text.includes('[note](https://notes.example.org/notes/beta/ "see ](x)")'),
    'a `](` inside the title hid the destination slot',
  );
});

test('link labels and image alt text containing `](` never shadow the real destination', () => {
  const sha = 'a'.repeat(64);
  const asset = `/_assets/${sha}-a.png`;
  const absAsset = `https://notes.example.org${asset}`;
  const markdown = [
    `[![alt](${asset})](${asset})`,
    '',
    `[![alt](${asset})](/beta/)`,
    '',
    '[`](/beta/)`](/beta/)',
    '',
    '[note](/beta/ "see ](x)")',
    '',
    `![see \\](x)](${asset})`,
    '',
    `![see \`](/beta/)\`](${asset})`,
    '',
    `![see \`](${asset})\`](${asset})`,
  ].join('\n');

  const text = renderAgentNoteMarkdown(SITE, entry({ slug: 'alpha', title: 'Alpha', markdown }), new Set(['alpha', 'beta']));

  assert.ok(
    text.includes(`[![alt](${absAsset})](${absAsset})`),
    'a clickable image targeting the same asset failed to rewrite both destinations',
  );
  assert.ok(
    text.includes(`[![alt](${absAsset})](https://notes.example.org/notes/beta/)`),
    'a clickable image targeting an internal note failed to rewrite both destinations',
  );
  assert.ok(
    text.includes('[`](/beta/)`](https://notes.example.org/notes/beta/)'),
    'inline code in a link label was corrupted or hid the link destination',
  );
  assert.ok(
    text.includes('[note](https://notes.example.org/notes/beta/ "see ](x)")'),
    'a link title containing `](` failed to rewrite the destination cleanly',
  );
  assert.ok(
    text.includes(`![see \\](x)](${absAsset})`),
    'an image alt containing an escaped `](` was corrupted or hid the image destination',
  );
  assert.ok(
    text.includes(`![see \`](/beta/)\`](${absAsset})`),
    'an image alt containing a literal `](` in backticks hid the image destination',
  );
  assert.ok(
    text.includes(`![see \`](${asset})\`](${absAsset})`),
    'an image alt containing inline code with the same URL was corrupted or hid the image destination',
  );
});

test('scanning a large non-matching HTML block stays linear with zero ReDoS backtracking', () => {
  const markdown = `Before.\n\n<script${' '.repeat(10_000)}>\nalert(1)\n</script>\n\nAfter.`;
  const started = performance.now();
  const text = renderAgentNoteMarkdown(SITE, entry({ slug: 'alpha', title: 'Alpha', markdown }), new Set(['alpha']));
  const elapsedMs = performance.now() - started;

  assert.ok(elapsedMs < 100, `non-matching HTML block scan took ${elapsedMs.toFixed(1)} ms (expected < 100 ms)`);
  assert.ok(!text.includes('alert(1)'), 'the raw script block body leaked');
  assert.ok(text.includes('Before.') && text.includes('After.'), 'surrounding prose was lost');
});

test('HTML comments, quoted angle brackets, and loose comparisons stay accurate text', () => {
  const angled = entry({
    slug: 'angle',
    title: 'Before <!-- a > b --> after',
    excerpt: 'Loose a < b and c > d; Tom &amp; Jerry & Co.',
    description: '<div title="a > b">quoted</div>',
    markdown: [
      '<div title="a > b">body a < b and c > d &amp; Tom & Jerry</div>',
      '',
      'A paragraph keeps a < b and c > d as written.',
    ].join('\n'),
  });
  const index = renderLlmsIndex(SITE, [angled]);
  assert.ok(!index.includes('b -->'), 'an HTML comment left its tail in the index');
  assert.ok(
    index.includes('Loose a < b and c > d; Tom & Jerry & Co.'),
    'a loose comparison or an escaped ampersand in an excerpt was misread',
  );

  const text = renderAgentNoteMarkdown(SITE, angled, new Set(['angle']));
  assert.ok(text.startsWith('# Before after\n'), 'the comment or its tail survived in the heading');
  assert.ok(text.includes('> quoted\n'), 'a quoted `>` mishandled the summary tag');
  assert.ok(
    text.includes('body a < b and c > d & Tom & Jerry'),
    'a loose comparison or an escaped ampersand in an HTML block was misread',
  );
  assert.ok(text.includes('A paragraph keeps a < b and c > d as written.'), 'a paragraph comparison was rewritten');
  assert.ok(!text.includes('b">'), 'a quoted `>` split a tag into text');
});

test('nested non-text elements drop only their own subtree while keeping surrounding prose', () => {
  const markdown = [
    '<div>Important explanation<script>ignored()</script>More explanation</div>',
    '',
    '<div>Keep before<style>.x{display:none}</style> and after</div>',
    '',
    '<div>Visible<iframe src="https://evil.example">frame-body</iframe> still visible</div>',
    '',
    '<div>Prefix<meta charset="utf-8"><link rel="stylesheet" href="x"><base href="https://evil.example">Suffix</div>',
    '',
    '<script>unclosed-secret',
  ].join('\n');
  const text = renderAgentNoteMarkdown(SITE, entry({ slug: 'alpha', title: 'Alpha', markdown }), new Set(['alpha']));

  assert.ok(
    text.includes('Important explanationMore explanation'),
    'a nested <script> dropped surrounding prose inside a benign wrapper',
  );
  assert.ok(
    text.includes('Keep before and after'),
    'a nested <style> dropped surrounding prose inside a benign wrapper',
  );
  assert.ok(
    text.includes('Visible still visible'),
    'a nested <iframe> dropped surrounding prose inside a benign wrapper',
  );
  assert.ok(
    text.includes('PrefixSuffix'),
    'void document-context tags dropped surrounding prose inside a benign wrapper',
  );
  for (const leaked of ['ignored()', '.x{display:none}', 'frame-body', 'unclosed-secret', 'evil.example']) {
    assert.ok(!text.includes(leaked), `a non-text element body leaked: ${leaked}`);
  }
  for (const tag of ['<script', '<style', '<iframe', '<meta', '<link', '<base', '<div']) {
    assert.ok(!text.includes(tag), `a raw HTML tag survived: ${tag}`);
  }
});

function hasHtmlNode(node: MdastNode): boolean {
  if (node.type === 'html') return true;
  return 'children' in node && Array.isArray(node.children) && node.children.some(hasHtmlNode);
}

test('escaped HTML tags in raw blocks and metadata stay entity-encoded instead of becoming raw HTML', () => {
  const tricky = entry({
    slug: 'entities',
    title: 'Use &lt;iframe src="https://example.org/"&gt;&lt;/iframe&gt;',
    excerpt: 'Avoid <div>&lt;script&gt;x&lt;/script&gt;</div> and &#60;script&#62;y&#60;/script&#62; here.',
    description:
      'Note &lt;iframe src="https://example.org/"&gt;&lt;/iframe&gt; and &lt;https://evil.example&gt; carefully.',
    markdown: [
      '<div>&lt;iframe src="https://example.org/"&gt;&lt;/iframe&gt;</div>',
      '',
      '<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>',
      '',
      '<div>&#x3C;script&#x3E;hex()&#x3C;/script&#x3E;</div>',
      '',
      '<div>&#60;script&#62;dec()&#60;/script&#62;</div>',
      '',
      '<div>&lt;https://evil.example&gt;</div>',
      '',
      '<div>&amp;lt;b&amp;gt;</div>',
    ].join('\n'),
  });
  const index = renderLlmsIndex(SITE, [tricky]);
  const copy = renderAgentNoteMarkdown(SITE, tricky, new Set(['entities']));

  for (const output of [index, copy]) {
    assert.ok(!output.includes('<iframe'), 'an escaped <iframe> entity became a raw HTML tag');
    assert.ok(!output.includes('</iframe>'), 'an escaped </iframe> entity became a raw HTML tag');
    assert.ok(!output.includes('<script'), 'an escaped <script> entity became a raw HTML tag');
    assert.ok(!output.includes('</script>'), 'an escaped </script> entity became a raw HTML tag');
    assert.ok(!output.includes('<https://evil.example'), 'an escaped autolink became a live autolink');
    assert.ok(
      !hasHtmlNode(markdownToMdast(output, { features: { gfm: true } })),
      'satteri parsed an html node from selectively escaped output',
    );
  }
  assert.ok(
    index.includes('&lt;iframe src="https://example.org/">&lt;/iframe>'),
    'the index dropped the literal iframe text instead of keeping it entity-encoded',
  );
  assert.ok(
    index.includes('Avoid &lt;script>x&lt;/script> and &lt;script>y&lt;/script> here.'),
    'the index dropped or unescaped the excerpt entity text',
  );
  assert.ok(
    copy.includes('> Note &lt;iframe src="https://example.org/">&lt;/iframe> and &lt;https://evil.example> carefully.\n'),
    'the note copy summary did not keep the entity-encoded tag inert',
  );
  assert.ok(
    copy.includes('&lt;iframe src="https://example.org/">&lt;/iframe>'),
    'the note copy body did not keep the entity-encoded iframe inert',
  );
  assert.ok(
    copy.includes('&lt;script>alert(1)&lt;/script>'),
    'the note copy body did not keep the entity-encoded script inert',
  );
  assert.ok(
    copy.includes('&lt;script>hex()&lt;/script>') && copy.includes('&lt;script>dec()&lt;/script>'),
    'numeric character references for <script> were not kept inert',
  );
  assert.ok(copy.includes('&lt;https://evil.example>'), 'an escaped autolink was lost');
  assert.ok(copy.includes('&amp;lt;b&amp;gt;'), 'a double-escaped entity was decoded into a tag or single entity');
});

test('selective escaping preserves query-string URLs, code spans, and ordinary ampersands', () => {
  const site: AgentSite = { ...SITE, title: 'Ops & SRE notes', description: 'Q&A about R&D.' };
  const readable = entry({
    slug: 'ops',
    title: 'Why `a && b` short-circuits',
    excerpt: 'See https://example.com/?a=1&b=2 for Ops & SRE.',
    description: 'Explains `x < y && y > z`.',
    tags: ['Ops & SRE', 'r&d'],
    markdown: '<div>Tom & Jerry, https://example.com/?a=1&b=2</div>',
  });
  const index = renderLlmsIndex(site, [readable]);
  const copy = renderAgentNoteMarkdown(site, readable, new Set(['ops']));

  assert.ok(index.startsWith('# Ops & SRE notes\n\n> Q&A about R&D.\n'), 'site title or description mangled `&`');
  assert.ok(
    index.includes('- [Why `a && b` short-circuits](https://notes.example.org/notes/ops.md): See https://example.com/?a=1&b=2 for Ops & SRE.\n'),
    'index mangled code span, query-string URL, or ordinary `&`',
  );
  assert.ok(copy.includes('# Why `a && b` short-circuits\n'), 'note heading mangled code span `&&`');
  assert.ok(copy.includes('> Explains `x < y && y > z`.\n'), 'note summary mangled `<` or `&&` inside code span');
  assert.ok(copy.includes('- Tags: Ops & SRE, r&d\n'), 'note tags mangled `&`');
  assert.ok(copy.includes('Tom & Jerry, https://example.com/?a=1&b=2\n'), 'raw HTML prose mangled `&` or query string');
});

test('the inventory refuses a stray agent file when the build did not opt in', () => {
  const root = copyDist();
  try {
    writeFileSync(join(root, 'llms.txt'), '# stray\n', 'utf8');
    const failure = inventoryFailure(root, false);
    assert.match(failure.detail, /llms\.txt/, 'the stray index was not named');
    rmSync(join(root, 'llms.txt'));

    const slug = ARTIFACT.entries[0]!.slug;
    writeFileSync(join(root, agentNoteFile(slug)), '# stray\n', 'utf8');
    const noteFailure = inventoryFailure(root, false);
    assert.match(noteFailure.detail, new RegExp(agentNoteFile(slug).replaceAll('/', '\\/')), 'the stray copy was not named');
    rmSync(join(root, agentNoteFile(slug)));
    assert.ok(assertOutputInventory(root, ARTIFACT, undefined, { agentOutput: false }) > 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('the inventory owns the exact published set when the build opted in', () => {
  const root = copyDist();
  try {
    const emitted = emitAgentOutput(root, { enabled: true });
    assert.equal(emitted.notes, ARTIFACT.entries.length, 'the emitter did not cover every published note');
    assert.ok(existsSync(join(root, 'llms.txt')), 'the emitter wrote no index');
    assert.ok(assertOutputInventory(root, ARTIFACT, undefined, { agentOutput: true }) > 0);

    const slug = ARTIFACT.entries[0]!.slug;
    const path = join(root, agentNoteFile(slug));
    const bytes = readFileSync(path);
    rmSync(path);
    const missing = inventoryFailure(root, true);
    assert.match(missing.detail, new RegExp(agentNoteFile(slug).replaceAll('/', '\\/')), 'the missing copy was not named');
    writeFileSync(path, bytes);

    writeFileSync(join(root, 'notes', 'withheld.md'), '# withheld\n', 'utf8');
    const extra = inventoryFailure(root, true);
    assert.match(extra.detail, /notes\\\/withheld\.md|notes\/withheld\.md/, 'an unpublished copy was accepted');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('the residue scan reads .txt and .md, and exempts Markdown code regions', () => {
  scratch('agent-residue-', (directory) => {
    writeFileSync(join(directory, 'index.html'), '<h1>built</h1>\n', 'utf8');
    writeFileSync(join(directory, 'llms.txt'), '# Notes\n\n- [Alpha](/notes/alpha.md): the first note.\n', 'utf8');
    mkdirSync(join(directory, 'notes'));
    writeFileSync(
      join(directory, 'notes', 'alpha.md'),
      '# Alpha\n\nA documented wikilink: `[[not a link]]`.\n\n```text\n[[also not a link]]\n```\n',
      'utf8',
    );
    const clean = scanResidue(directory);
    assert.deepEqual(clean.findings, [], `a Markdown code region was reported as residue: ${clean.findings.join('; ')}`);
    assert.ok(clean.scannedCount >= 3, 'the scan did not read the new members');

    writeFileSync(join(directory, 'llms.txt'), '# Notes\n\nSee javascript:alert(1) for the scheme.\n', 'utf8');
    writeFileSync(join(directory, 'notes', 'beta.md'), '# Beta\n\nA stray [[wikilink]] in prose.\n', 'utf8');
    const reported = scanResidue(directory);
    assert.equal(reported.findings.length, 2, `expected the two planted markers, got: ${reported.findings.join('; ')}`);
    assert.ok(reported.findings.some((finding) => finding.startsWith('llms.txt')), 'the .txt marker was not caught');
    assert.ok(
      reported.findings.some((finding) => finding.startsWith('notes/beta.md')),
      'the .md prose marker was not caught',
    );
  });
});

test('the secret scan reads llms.txt and notes/<slug>.md', () => {
  scratch('agent-secrets-', (directory) => {
    const first = 'ghp_4fJ9xQ2mN7vL5sT8yR1cW6kP3dH0bA9eZ7uC';
    const second = 'ghp_8nR2vD6yK1mQ5sT9xF4cH7bL0pW3aE6jU2zG';
    writeFileSync(join(directory, 'index.html'), '<h1>built</h1>\n', 'utf8');
    writeFileSync(join(directory, 'llms.txt'), `- [Alpha](/notes/alpha.md): token=${first}\n`, 'utf8');
    mkdirSync(join(directory, 'notes'));
    writeFileSync(join(directory, 'notes', 'alpha.md'), `# Alpha\n\ntoken=${second}\n`, 'utf8');
    let error: BuildFailure | undefined;
    try {
      scanSecrets(directory);
    } catch (caught) {
      assert.ok(caught instanceof BuildFailure, 'the secret scan failed without its disclosure-checked type');
      error = caught;
    }
    assert.ok(error !== undefined, 'a secret planted in the agent output was not caught');
    assert.equal(error.code, 'secret-scan-findings');
    assert.match(error.detail, /llms\.txt/, 'the scan did not read the index');
    assert.match(error.detail, /notes[\\/]alpha\.md/, 'the scan did not read the note copy');
    assert.ok(!error.detail.includes(first) && !error.detail.includes(second), 'the scan echoed a secret value');
  });
});

/**
 * The end-to-end build: the shipped binary, a foreign corpus, and `llms: true`.
 *
 * The corpus carries every shape the projection must survive — a published
 * wikilink, a withheld target, a local image, a fenced wikilink, raw HTML, and a
 * custom frontmatter key — because each one is a byte that could reach a public
 * file by being copied instead of projected.
 */
test('a real build emits the projection for published notes only, and preview serves it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-output-build-'));
  try {
    const content = join(directory, 'notes');
    mkdirSync(content, { recursive: true });
    writeFileSync(
      join(content, 'publish.config.yaml'),
      [
        'title: Foreign Notes',
        'origin: https://notes.example.org/',
        'llms: true',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(content, 'alpha.md'),
      [
        '---',
        'publish: true',
        'private-note: must-not-appear',
        '---',
        '# Alpha',
        '',
        'Links to [[beta]] and to [[withheld]].',
        '',
        'A documented wikilink lives in code: `[[not a link]]`.',
        '',
        '![chart](chart.png)',
        '',
        '<div class="frame">kept text</div>',
        '',
        '<script>window.alert("nope")</script>',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(content, 'beta.md'), '# Beta\n\nThe second note.\n', 'utf8');
    writeFileSync(
      join(content, 'withheld.md'),
      '---\npublish: false\n---\n# Withheld\n\nWITHHELD-BODY-MUST-NOT-SHIP\n',
      'utf8',
    );
    writeFileSync(join(content, 'chart.png'), PNG_UNICODE);

    // The output is the default `<content>/dist`, so the second build below sees
    // its own previous output exactly as a real repository would.
    const build = spawnSync(process.execPath, [BINARY, 'build'], { cwd: content, encoding: 'utf8' });
    assert.equal(build.status, 0, `the build failed:\n${build.stdout}\n${build.stderr}`);

    const dist = join(content, 'dist');
    const index = readFileSync(join(dist, 'llms.txt'), 'utf8');
    assert.ok(index.startsWith('# Foreign Notes\n'), 'the index does not open with the configured title');
    assert.ok(index.includes('](https://notes.example.org/notes/alpha.md)'), 'the published note is not indexed');
    assert.ok(index.includes('](https://notes.example.org/notes/beta.md)'), 'the second note is not indexed');
    assert.ok(!index.includes('/notes/withheld.md'), 'a withheld note reached the index');
    assert.ok(!index.includes('WITHHELD-BODY-MUST-NOT-SHIP'), 'withheld content reached the index');
    assert.ok(!index.includes('[['), 'an unresolved wikilink reached the index');
    assert.ok(!index.includes('<div') && !index.includes('<script'), 'raw HTML reached the index');
    assert.ok(!index.includes('window.alert'), 'a raw script body reached the index');

    const alpha = readFileSync(join(dist, 'notes', 'alpha.md'), 'utf8');
    assert.ok(alpha.startsWith('# Alpha\n'), 'the note copy does not open with its title');
    assert.ok(alpha.includes('- Canonical: https://notes.example.org/notes/alpha/'));
    assert.ok(alpha.includes('[beta](https://notes.example.org/notes/beta/)'), 'an internal route was not rewritten');
    assert.ok(alpha.includes('[withheld](https://notes.example.org/private/)'), 'a withheld link lost its route');
    assert.ok(alpha.includes('`[[not a link]]`'), 'a documented wikilink in code was rewritten');
    assert.ok(
      /!\[chart\]\(https:\/\/notes\.example\.org\/_assets\/[0-9a-f]{64}-chart\.(?:webp|png)\)/.test(alpha),
      'the image URL is not the published asset',
    );
    assert.ok(!alpha.includes('private-note'), 'a custom frontmatter key reached the copy');
    assert.ok(!alpha.includes('publish:'), 'frontmatter reached the copy');
    assert.ok(!alpha.includes('<div') && !alpha.includes('<script'), 'raw HTML reached the copy');
    assert.ok(alpha.includes('kept text'), 'a raw HTML block lost its text');
    assert.ok(!alpha.includes('WITHHELD'), 'withheld content reached a published note');
    assert.ok(!existsSync(join(dist, 'notes', 'withheld.md')), 'a withheld note got a copy');

    assert.ok(assertNoResidue(dist) > 0, 'the built site carried residue');

    // Pagefind indexes HTML only. The `.md` header's canonical line exists in
    // no page, so its absence from every inflated fragment is the measurement.
    const fragments = readdirSync(join(dist, 'pagefind'), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.pf_fragment'))
      .map((name) => gunzipSync(readFileSync(join(dist, 'pagefind', name))).toString('utf8'))
      .join('\n');
    assert.ok(fragments.length > 0, 'Pagefind wrote no fragment, so this check would be vacuous');
    assert.ok(
      !fragments.includes('Canonical: https://notes.example.org'),
      'Pagefind indexed an agent note copy',
    );

    for (const file of [join(dist, 'llms.txt'), join(dist, 'notes', 'alpha.md'), join(dist, 'notes', 'beta.md')]) {
      assert.ok(!OWN_NAME_TOKEN.test(readFileSync(file, 'utf8')), `${file} carries this project's name`);
    }

    const server = await startPreview(dist, 0, ROOT);
    try {
      const llms = await fetchPath(server.port, '/llms.txt');
      assert.equal(llms.status, 200, 'preview did not serve /llms.txt');
      assert.match(llms.type, /^text\/plain/, `preview did not serve the index as plain text: ${llms.type}`);
      assert.ok(llms.body.startsWith('# Foreign Notes'), 'preview served a different index');

      const note = await fetchPath(server.port, '/notes/alpha.md');
      assert.equal(note.status, 200, 'preview did not serve /notes/alpha.md');
      assert.match(note.type, /^text\/markdown/, `preview did not serve the copy as Markdown: ${note.type}`);
      assert.ok(note.body.startsWith('# Alpha'), 'preview served a different copy');

      const withheldNote = await fetchPath(server.port, '/notes/withheld.md');
      assert.equal(withheldNote.status, 404, 'preview served a withheld note copy');
    } finally {
      await server.stop();
    }

    // A second build must not read its own output. The `.md` copies live inside
    // the content directory when `--out` is the default, so discovery has to
    // recognise the previous build by its snapshot marker and skip it.
    const rebuild = spawnSync(process.execPath, [BINARY, 'build'], { cwd: content, encoding: 'utf8' });
    assert.equal(rebuild.status, 0, `the second build failed:\n${rebuild.stdout}\n${rebuild.stderr}`);
    const rebuiltIndex = readFileSync(join(dist, 'llms.txt'), 'utf8');
    assert.equal(
      rebuiltIndex.match(/^- \[/gm)?.length,
      2,
      'the second build discovered its own copies as notes',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}, 300_000);

/** One GET over loopback, with the status, content type, and body. */
function fetchPath(
  port: number,
  path: string,
): Promise<{ status: number | undefined; type: string; body: string }> {
  const { promise, resolve } = Promise.withResolvers<{ status: number | undefined; type: string; body: string }>();
  const request = httpGet(`http://127.0.0.1:${port}${path}`, { timeout: 8000 }, (response) => {
    let body = '';
    response.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    response.on('end', () =>
      resolve({ status: response.statusCode, type: response.headers['content-type'] ?? '', body }),
    );
  });
  request.on('timeout', () => {
    request.destroy();
    resolve({ status: undefined, type: 'TIMEOUT', body: '' });
  });
  request.on('error', (error) => resolve({ status: undefined, type: `ERR ${error.message}`, body: '' }));
  return promise;
}
