/**
 * Link label escaping (brackets, backslashes, entities, nested autolinks,
 * withheld labels) and plain-text title/excerpt extraction without link or TeX
 * syntax.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { indexCorpus, type CorpusFile } from '../src/lib/link-resolution.ts';
import { resolveImageTarget, type ImagePublisher } from '../src/lib/media.ts';
import { resolveLinksIn } from '../scripts/resolve-links.ts';
import { discover, resolveCorpusLinks } from '../scripts/markdown-to-artifact.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import { PNG_SECOND } from './support/media.ts';
import { withScratch, writeTree } from './support/scratch.ts';

const DIAGRAM_URL = `/_assets/${'a'.repeat(64)}-diagram.png`;

const MEDIA: ReadonlyMap<string, string> = new Map([['assets/diagram.png', DIAGRAM_URL]]);

const publisher: ImagePublisher = {
  async publish({ notePath, target, isWikilink }) {
    const resolved = resolveImageTarget(
      target,
      notePath,
      (path) => (MEDIA.has(path) ? path : undefined),
      isWikilink,
    );
    if (resolved.kind === 'external') return { kind: 'external' };
    if (resolved.kind !== 'local') return { kind: 'failed', reason: resolved.kind };
    const url = MEDIA.get(resolved.path);
    return url === undefined ? { kind: 'failed', reason: 'unsupported' } : { kind: 'published', url };
  },
};

function makeRunner(corpus: readonly CorpusFile[]) {
  const index = indexCorpus(corpus);
  return (body: string) => resolveLinksIn(body, 'src.md', index, 'src', (slug) => `/${slug}/`, publisher);
}

test("the title and the excerpt carry a link's text, never its syntax", async () => {
  await withScratch('exc-syntax-', async (root) => {
    writeTree(root, {
      'beta.md': '# Beta\n\nplain prose\n',
      'drafts/secret.md': '---\npublish: false\n---\n\n# S\n\nhidden\n',
      'assets/logo.png': PNG_SECOND,
      'hub.md': [
        '# See [beta](beta.md) now',
        '',
        'See [[beta]], [[drafts/secret]] too, and ![alt](assets/logo.png).',
        'A badge [![logo](assets/logo.png)](beta.md) and a bracket [[beta|has ] bracket]].',
        'A ref [text][ci] and a bare https://example.invalid/p stay.',
        '',
        '[ci]: https://example.invalid/',
      ].join('\n'),
    });

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const hub = discovery.entries.find((e) => e.slug === 'hub')!;

    assert.equal(hub.title, 'See beta now');
    assert.equal(
      hub.excerpt,
      'See beta, drafts/secret too, and alt. ' +
        'A badge logo and a bracket has ] bracket. ' +
        'A ref [text][ci] and a bare https://example.invalid/p stay. ' +
        '[ci]: https://example.invalid/',
    );
    assert.ok(!hub.excerpt.endsWith('…'), 'the fixture crossed the 200-character cap');
    assert.ok(hub.markdown.includes('[beta](/beta/)'), 'rewritten body carries no link syntax');
    // Superseded-gate note (2026-08-17 reversal): stripping link syntax never
    // strips the author's words, so the withheld path stays in both body and excerpt.
    assert.ok(hub.excerpt.includes('drafts/secret'), 'withheld path was stripped from excerpt');
  });

  // Whole-span rewrite path (`![[...]]`) escapes `]` into `\]`; without this
  // case a mutation deleting the `\]` strip branch stays green.
  await withScratch('exc-escaped-', async (root) => {
    writeTree(root, {
      'beta.md': '# Beta\n\nprose\n',
      'hub.md': '# Hub\n\nAn embed ![[beta|has ] bracket]] here.\n',
    });
    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const hub = discovery.entries.find((e) => e.slug === 'hub')!;
    assert.ok(hub.markdown.includes('[has \\] bracket](/beta/)'), `did not reach escaping path: ${hub.markdown}`);
    assert.equal(hub.excerpt, 'An embed has ] bracket here.');
  });
});

test('a bracket in a label cannot truncate the link it lands in', async () => {
  const run = async (body: string) =>
    (
      await makeRunner([
        { path: 'src.md', slug: 'src' },
        { path: 't.md', slug: 't' },
        { path: 'a.md', slug: 'a' },
      ])(body)
    ).markdown;

  for (const [syntax, spell] of [
    ['wikilink, the split rewrite', (label: string) => `[[t|${label}]]`],
    ['embed, the whole-span rewrite', (label: string) => `![[t|${label}]]`],
  ] as const) {
    assert.equal(await run(spell('has ] bracket')), '[has \\] bracket](/t/)', syntax);
    assert.equal(await run(spell('has [ bracket')), '[has \\[ bracket](/t/)', syntax);
    assert.equal(await run(spell('has [x] bracket')), '[has \\[x\\] bracket](/t/)', syntax);
    assert.equal(await run(spell('plain label')), '[plain label](/t/)', syntax);
  }

  for (const label of ['has ( paren', 'has ) paren']) {
    assert.equal(await run(`[[t|${label}]]`), `[${label}](/t/)`);
    assert.equal(await run(`![[t|${label}]]`), `[${label}](/t/)`);
  }
  assert.equal(await run('[[t|has \\ backslash]]'), '[has \\ backslash](/t/)');
  assert.equal(await run('![[t|has \\ backslash]]'), '[has \\\\ backslash](/t/)');
  assert.equal(await run('[[t|has ` backtick]]'), '[has ` backtick](/t/)');
  assert.equal(await run('![[t|has ` backtick]]'), '[has \\` backtick](/t/)');

  for (const label of [
    'the \\*star\\* file',
    'snake\\_case name',
    'label &lt;img src="https://tracker.invalid/p.gif"&gt; here',
    'a &amp; b',
    'a &#93; b',
    'plain label',
  ]) {
    assert.equal(await run(`[[t|${label}]]`), `[${label}](/t/)`);
    assert.equal(await run(`[${label}](t.md)`), `[${label}](/t/)`);
  }

  assert.equal(await run('[[t|ends with \\]]'), '[[t|ends with \\]]');
  assert.equal(await run('[[t|ends with \\\\]]'), '[ends with \\\\](/t/)');
  assert.equal(await run('[ends with \\\\](t.md)'), '[ends with \\\\](/t/)');
  assert.equal(await run('[[t|has (parens) and `code`]]'), '[has (parens) and `code`](/t/)');
  assert.equal(await run('![[t|has (parens) and `code`]]'), '[has (parens) and code](/t/)');
  assert.equal(await run('[[t|code `has ] bracket` here]]'), '[code `has ] bracket` here](/t/)');
  assert.equal(await run('[[t|has \\] pre-escaped]]'), '[has \\] pre-escaped](/t/)');
  assert.equal(await run('![[t|has \\] pre-escaped]]'), '[has \\] pre-escaped](/t/)');
  assert.equal(await run('[[gone|has ] bracket]]'), 'has ] bracket');
  assert.equal(
    await run('[[t|a ] bracket ![logo](assets/diagram.png) here]]'),
    `[a \\] bracket ![logo](${DIAGRAM_URL}) here](/t/)`,
  );
  assert.equal(
    await run('[a ] bracket ![logo](assets/diagram.png) here](t.md)'),
    `[a ] bracket ![logo](${DIAGRAM_URL}) here](t.md)`,
  );
});

test('an escaped bracket renders as one anchor, with the bracket in its text', async () => {
  const run = async (body: string) =>
    (
      await makeRunner([
        { path: 'src.md', slug: 'src' },
        { path: 't.md', slug: 't' },
      ])(body)
    ).markdown;

  for (const [what, body, expected] of [
    ['wikilink right bracket', 'See [[t|has ] bracket]] here.', 'has ] bracket'],
    ['wikilink left bracket', 'See [[t|has [ bracket]] here.', 'has [ bracket'],
    ['wikilink both brackets', 'See [[t|has [x] bracket]] here.', 'has [x] bracket'],
    ['embed right bracket', 'See ![[t|has ] bracket]] here.', 'has ] bracket'],
    ['author pre-escaped', 'See [[t|has \\] pre-escaped]] here.', 'has ] pre-escaped'],
  ] as const) {
    const { html } = await renderMarkdown(await run(body));
    assert.equal((html.match(/<a\b/g) ?? []).length, 1, `${what}: ${html}`);
    assert.match(html, new RegExp(`<a href="/t/">${expected.replaceAll(/[[\]]/g, '\\$&')}</a>`), what);
    assert.ok(!html.includes('\\'), `${what}: backslash reached reader: ${html}`);
  }

  for (const [what, body, expected] of [
    ['escaped asterisk', '[the \\*star\\* file](t.md)', 'the *star* file'],
    ['escaped underscore', '[[t|a \\_b\\_ c]]', 'a _b_ c'],
    ['trailing backslash', '[[t|ends with \\\\]]', 'ends with \\'],
  ] as const) {
    const { html } = await renderMarkdown(await run(body));
    assert.equal((html.match(/<a\b/g) ?? []).length, 1, `${what}: ${html}`);
    assert.ok(!/<em>|<strong>/.test(html), `${what}: escaped marker became emphasis: ${html}`);
    assert.match(html, new RegExp(`<a href="/t/">${expected.replaceAll(/[*\\]/g, '\\$&')}</a>`), what);
  }

  const entity = await renderMarkdown(await run('[label &lt;img src="https://tracker.invalid/p.gif"&gt; here](t.md)'));
  assert.ok(!/<img\b/.test(entity.html), `entity became live element: ${entity.html}`);
  assert.match(entity.html, /&lt;img/);

  const trailing = await renderMarkdown(await run('[[t|ends with \\\\]]'));
  assert.equal((trailing.html.match(/<a\b/g) ?? []).length, 1, trailing.html);
  assert.match(trailing.html, /<a href="\/t\/">ends with \\<\/a>/);

  // A GFM autolink is a nested `link` node inside the label; escaping into it
  // would splice `%5C` into the URL.
  const autolink = await renderMarkdown(await run('[[t|a ] b <https://x.invalid/p]q> c]]'));
  assert.match(autolink.html, /href="https:\/\/x\.invalid\/p%5Dq"/);
  assert.ok(!autolink.html.includes('%5C'), `backslash reached URL: ${autolink.html}`);
});

test('a withheld link with a bracket in its label is still one anchor', async () => {
  // Superseded-gate note (2026-08-17 reversal): withheld targets share the live
  // anchor rewrite, so unescaped brackets in their labels would silently leave
  // the private path as raw prose with zero anchors (measured at `ebd53ff`).
  const run = makeRunner([
    { path: 'src.md', slug: 'src' },
    { path: 'drafts/secret.md', slug: undefined },
  ]);
  for (const [what, body, expected] of [
    ['right bracket', 'See [[drafts/secret|has ] bracket]] here.', 'has ] bracket'],
    ['left bracket', 'See [[drafts/secret|has [ bracket]] here.', 'has [ bracket'],
    ['no label', 'See [[drafts/secret]] here.', 'drafts/secret'],
  ] as const) {
    const result = await run(body);
    const { html } = await renderMarkdown(result.markdown);
    assert.equal((html.match(/<a\b/g) ?? []).length, 1, `${what}: ${html}`);
    assert.match(html, new RegExp(`<a href="/private/">${expected.replaceAll(/[[\]]/g, '\\$&')}</a>`), what);
    assert.ok(!html.includes('\\'), `${what}: backslash reached reader: ${html}`);
    assert.equal(result.findings[0]?.outcome, 'unpublished', what);
  }
});

test('the title and the excerpt carry no TeX, on every surface that serves them', async () => {
  await withScratch('tex-excerpt-', async (root) => {
    writeTree(root, {
      'inline.md': ['# The identity', '', String.raw`The identity $$\frac{a}{b} = \sqrt{c}$$ holds for all cases.`, ''].join('\n'),
      'two-spans.md': ['# Two', '', String.raw`The bound is $$\alpha$$ and the limit is $$\beta$$.`, ''].join('\n'),
      'brackets.md': ['# Brackets', '', 'The function main() returns zero, and the [] literal is empty.', ''].join('\n'),
      'code-heading.md': ['# Writing `$$x$$` in a note', '', 'Prose.', ''].join('\n'),
      'block.md': ['# Block', '', 'Prose before.', '', '$$', String.raw`\frac{\partial \mathcal{L}}{\partial \theta} = 0`, '$$', '', 'Prose after.', ''].join('\n'),
      'fenced.md': ['# Fenced', '', 'Prose before.', '', '```math', String.raw`f:\mathbb{R} \to \mathbb{C}`, '```', '', 'Prose after.', ''].join('\n'),
      'heading.md': [String.raw`# The $$\alpha$$ theorem`, '', 'Ordinary prose here.', ''].join('\n'),
      'prices.md': ['# Prices', '', 'It costs $5 and then $10 later.', ''].join('\n'),
      'unpaired.md': ['# Unpaired', '', String.raw`A $$x$$ b $$ c, and $$y$$ done.`, ''].join('\n'),
    });

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const bySlug = new Map(discovery.entries.map((entry) => [entry.slug, entry]));

    assert.match(bySlug.get('inline')!.markdown, /\\frac\{a\}\{b\}/, 'fixture lost backslashes');
    assert.equal(bySlug.get('inline')!.excerpt, 'The identity holds for all cases.');
    assert.equal(bySlug.get('block')!.excerpt, 'Prose before. Prose after.');
    assert.equal(bySlug.get('fenced')!.excerpt, 'Prose before. Prose after.');
    assert.equal(bySlug.get('heading')!.title, 'The theorem');
    assert.equal(bySlug.get('prices')!.excerpt, 'It costs $5 and then $10 later.');
    assert.equal(bySlug.get('two-spans')!.excerpt, 'The bound is and the limit is.');
    assert.equal(bySlug.get('brackets')!.excerpt, 'The function main() returns zero, and the [] literal is empty.');
    assert.equal(bySlug.get('code-heading')!.title, 'Writing in a note');
    assert.equal(bySlug.get('unpaired')!.excerpt, 'A b y done.');

    for (const [slug, entry] of bySlug) {
      for (const field of ['title', 'excerpt'] as const) {
        assert.doesNotMatch(entry[field], /\$\$|\\frac|\\sqrt|\\mathbb|\\alpha|\\partial/, `${slug}.${field}`);
      }
    }
  });
});
