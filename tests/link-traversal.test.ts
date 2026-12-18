/**
 * Link traversal: single-pass body rewriting + outgoing edge derivation,
 * corpus-level resolution, report output, withheld links, and module-loading
 * invariants.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import ts from 'typescript';

import { indexCorpus, type CorpusFile } from '../src/lib/link-resolution.ts';
import { resolveImageTarget, type ImagePublisher } from '../src/lib/media.ts';
import { WITHHELD_LINK_TEXT, WITHHELD_ROUTE } from '../src/lib/route-path.ts';
import { resolveLinksIn } from '../scripts/resolve-links.ts';
import { discover, resolveCorpusLinks, writeArtifact } from '../scripts/markdown-to-artifact.ts';
import { openReport } from '../scripts/write-report.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import { withScratch, withScratchSync, writeTree } from './support/scratch.ts';

const CORPUS: readonly CorpusFile[] = [
  { path: 'index.md', slug: 'index' },
  { path: 'notes/alpha.md', slug: 'notes-alpha' },
  { path: 'notes/beta.md', slug: 'notes-beta' },
  { path: 'guides/alpha.md', slug: 'guides-alpha' },
  { path: 'drafts/secret.md', slug: undefined },
  { path: 'assets/diagram.png', slug: undefined },
];

const DIAGRAM_URL = `/_assets/${'a'.repeat(64)}-diagram.png`;
const BADGE_URL = `/_assets/${'c'.repeat(64)}-badge.png`;

const MEDIA: ReadonlyMap<string, string> = new Map([
  ['assets/diagram.png', DIAGRAM_URL],
  ['assets/badge.png', BADGE_URL],
  ['assets/chart.png', `/_assets/${'d'.repeat(64)}-chart.png`],
]);

export function virtualPublisher(media: ReadonlyMap<string, string> = MEDIA): ImagePublisher {
  return {
    async publish({ notePath, target, isWikilink }) {
      const resolved = resolveImageTarget(
        target,
        notePath,
        (path) => (media.has(path) ? path : undefined),
        isWikilink,
      );
      if (resolved.kind === 'external') return { kind: 'external' };
      if (resolved.kind !== 'local') return { kind: 'failed', reason: resolved.kind };
      const url = media.get(resolved.path);
      return url === undefined ? { kind: 'failed', reason: 'unsupported' } : { kind: 'published', url };
    },
  };
}

async function traverse(markdown: string, source = 'index.md', slug = 'index', corpus = CORPUS) {
  return resolveLinksIn(markdown, source, indexCorpus(corpus), slug, (target) => `/${target}/`, virtualPublisher());
}

// --- Core walk & resolution ---------------------------------------------------

test('a standard Markdown link contributes an edge, which it did not before', async () => {
  const result = await traverse('See [beta](notes/beta.md) for more.');
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.equal(result.markdown, 'See [beta](/notes-beta/) for more.');
});

test('a wikilink-shaped expression stays inside its math', async () => {
  for (const body of [
    String.raw`The ring $$k[[x]]$$ and the map $$f:\mathbb{R} \to \mathbb{C}$$.`,
    String.raw`See $$k[[index]]$$ and $$\text{[[index]]}$$ here.`,
  ]) {
    const result = await traverse(body);
    assert.equal(result.markdown, body, 'the producer rewrote an expression');
    assert.deepEqual(result.outgoing, [], 'math produced a link edge');
  }
  assert.match(
    (await traverse('The delimiter `$$` is documented here. See [[beta]]. Another `$$` example.')).markdown,
    /See \[beta\]\(\/notes-beta\/\)\./,
  );
  assert.match(
    (await traverse('```\n$$\n```\n\nSee [[beta]].\n\n```\n$$\n```\n')).markdown,
    /See \[beta\]\(\/notes-beta\/\)\./,
  );
});

test('one traversal produces the edge and the href, for every form at once', async () => {
  const body = [
    '# Mixed',
    '',
    'Shortest [[alpha]] here.',
    'Root [[notes/beta]] here.',
    'Relative [[../index]] here.',
    'Markdown [text](../notes/beta.md) here.',
    'Labelled [[notes/beta|shown]] here.',
  ].join('\n');

  const result = await traverse(body, 'notes/alpha.md', 'notes-alpha');
  assert.deepEqual([...result.outgoing].sort(), ['index', 'notes-beta']);
  assert.match(result.markdown, /Shortest \[alpha\]\(\/notes-alpha\/\) here\./);
  assert.match(result.markdown, /Root \[notes\/beta\]\(\/notes-beta\/\) here\./);
  assert.match(result.markdown, /Relative \[\.\.\/index\]\(\/index\/\) here\./);
  assert.match(result.markdown, /Markdown \[text\]\(\/notes-beta\/\) here\./);
  assert.match(result.markdown, /Labelled \[shown\]\(\/notes-beta\/\) here\./);
  assert.match(result.markdown, /^# Mixed\n\n/);
  assert.ok(!result.markdown.includes('[['), 'a wikilink survived the traversal');
});

test('a link inside a code fence is neither rewritten nor an edge', async () => {
  const body = [
    'Real [[notes/beta]] link.',
    '',
    'Inline `[[notes/alpha]]` and:',
    '',
    '```text',
    '[[notes/alpha]]',
    '[link](notes/alpha.md)',
    '```',
  ].join('\n');

  const result = await traverse(body);
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.ok(result.markdown.includes('```text\n[[notes/alpha]]\n[link](notes/alpha.md)\n```'));
  assert.ok(result.markdown.includes('`[[notes/alpha]]`'), 'inline code was rewritten');
  assert.deepEqual(result.findings, [], 'the walk looked inside a code node');
});

test('a percent sign in a wikilink is not decoded, and one in an href is', async () => {
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: '100% done.md', slug: 'done' },
    { path: 'two words.md', slug: 'two-words' },
  ];
  assert.equal((await traverse('See [[100% done]].', 'src.md', 'src', corpus)).markdown, 'See [100% done](/done/).');
  assert.equal(
    (await traverse('See [x](two%20words.md).', 'src.md', 'src', corpus)).markdown,
    'See [x](/two-words/).',
  );
  assert.equal((await traverse('See [[two%20words]].', 'src.md', 'src', corpus)).findings[0]?.outcome, 'unresolved');
});

test('an unresolved link degrades to its display text and is reported', async () => {
  const result = await traverse('# T\n\nSee [[nothing-here]] and [the label](gone.md).');
  assert.deepEqual(result.outgoing, []);
  assert.match(result.markdown, /See nothing-here and the label\./);
  assert.deepEqual(
    result.findings.map((finding) => [finding.outcome, finding.link, finding.line]),
    [
      ['unresolved', '[[nothing-here]]', 3],
      ['unresolved', '[the label](gone.md)', 3],
    ],
  );
  assert.ok(result.findings.every((finding) => finding.candidates === undefined));
});

test('a link to an excluded note is a publication-boundary event, not a broken link', async () => {
  const result = await traverse('See [[secret]] and ![[assets/diagram.png]].');
  assert.deepEqual(result.outgoing, []);
  assert.deepEqual(
    result.findings.map((finding) => [finding.outcome, finding.candidates]),
    [['unpublished', ['drafts/secret.md']]],
  );
  assert.deepEqual(result.mediaFailures, []);
  // Superseded-gate note (2026-08-17 reversal): the excluded note's path now
  // enters the body as a live `/private/` link; this gate's last three
  // assertions previously required `!markdown.includes('drafts/')`,
  // `!markdown.includes('secret.md')`, and plain-text degradation. The finding
  // report above is untouched.
  assert.equal(result.markdown, `See [secret](/private/) and ![assets/diagram.png](${DIAGRAM_URL}).`);
});

test('an ambiguous link renders, and the finding names every candidate and the winner', async () => {
  const result = await traverse('See [[alpha]].', 'index.md', 'index');
  assert.deepEqual(result.outgoing, ['notes-alpha']);
  assert.equal(result.markdown, 'See [alpha](/notes-alpha/).');
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.findings[0], {
    source: 'index.md',
    line: 1,
    link: '[[alpha]]',
    outcome: 'ambiguous',
    candidates: ['guides/alpha.md', 'notes/alpha.md'],
    resolvedTo: 'notes/alpha.md',
  });
});

test('a resolved link produces no finding, so the report is readable', async () => {
  const result = await traverse('See [[notes/beta]] and [x](https://example.com/) and [y](#local).');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.ok(result.markdown.includes('[x](https://example.com/)'));
  assert.ok(result.markdown.includes('[y](#local)'));
});

test('a note linking to its own heading renders the link and contributes no edge', async () => {
  const result = await traverse('See [[index#Some Section]].', 'index.md', 'index');
  assert.deepEqual(result.outgoing, []);
  assert.equal(result.markdown, 'See [index#Some Section](/index/#some-section).');
});

test('an undisplayed wikilink keeps the text its author typed', async () => {
  assert.equal(
    (await traverse('See [[notes/beta#Deep Heading]].')).markdown,
    'See [notes/beta#Deep Heading](/notes-beta/#deep-heading).',
  );
  assert.equal(
    (await traverse('See [[notes/beta#Deep Heading|the deep bit]].')).markdown,
    'See [the deep bit](/notes-beta/#deep-heading).',
  );
});

test('a subpath becomes this site own anchor, on the target route', async () => {
  const result = await traverse('See [[notes/beta#Deep Heading]].');
  assert.match(result.markdown, /\(\/notes-beta\/#deep-heading\)/);
  assert.deepEqual(result.outgoing, ['notes-beta']);
});

test('inline markup inside a degraded label survives', async () => {
  assert.equal((await traverse('Try [**bold** and `code`](gone.md).')).markdown, 'Try **bold** and `code`.');
});

test('the same target linked twice is one edge, and both links are rewritten', async () => {
  const result = await traverse('One [[notes/beta]] two [again](notes/beta.md) three [[notes/beta|x]].');
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.equal(
    result.markdown,
    'One [notes/beta](/notes-beta/) two [again](/notes-beta/) three [x](/notes-beta/).',
  );
});

test('an embed of a note becomes a link rather than an image, and says so', async () => {
  const result = await traverse('Embedded ![[notes/beta]] here.');
  assert.equal(result.markdown, 'Embedded [notes/beta](/notes-beta/) here.');
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.deepEqual(
    result.findings.map((finding) => finding.outcome),
    ['embed-not-transcluded'],
  );
});

test('a CJK body keeps its bytes, and its links still resolve', async () => {
  const result = await traverse('中文段落，参见 [[notes/beta]]，以及 [标签](notes/alpha.md)。结束。');
  assert.equal(
    result.markdown,
    '中文段落，参见 [notes/beta](/notes-beta/)，以及 [标签](/notes-alpha/)。结束。',
  );
  assert.deepEqual([...result.outgoing].sort(), ['notes-alpha', 'notes-beta']);
});

test('every finding carries a line a reader can open the file at', async () => {
  const result = await traverse(['# T', '', 'first [[gone-one]]', '', 'and', '', 'later [[gone-two]]'].join('\n'));
  assert.deepEqual(
    result.findings.map((finding) => [finding.link, finding.line]),
    [
      ['[[gone-one]]', 3],
      ['[[gone-two]]', 7],
    ],
  );
});

test('a linked image builds, which is the badge every README opens with', async () => {
  const result = await traverse('Badge: [![logo](assets/diagram.png)](notes/beta.md)');
  assert.equal(result.markdown, `Badge: [![logo](${DIAGRAM_URL})](/notes-beta/)`);
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.mediaFailures, []);
  assert.equal((await traverse('![logo](assets/diagram.png)')).markdown, `![logo](${DIAGRAM_URL})`);
  assert.equal(
    (await traverse('Badge: [![b](https://img.example/x)](notes/beta.md)')).markdown,
    'Badge: [![b](https://img.example/x)](/notes-beta/)',
  );
  assert.equal((await traverse('[![logo](assets/diagram.png)](gone.md)')).markdown, `![logo](${DIAGRAM_URL})`);
  assert.equal(
    (await traverse('[text with ![i](assets/diagram.png) inside](notes/beta.md)')).markdown,
    `[text with ![i](${DIAGRAM_URL}) inside](/notes-beta/)`,
  );
});

test('an NFC link finds an NFD filename in every segment, not only the last', async () => {
  const nfc = 'café';
  const nfd = 'café';
  assert.notEqual(nfc, nfd, 'the two spellings are one string');
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: `${nfd}/note.md`, slug: 'cafe-note' },
    { path: `dir/${nfd}.md`, slug: 'dir-cafe' },
  ];
  assert.equal((await traverse(`A [[${nfc}/note]] end`, 'src.md', 'src', corpus)).markdown, 'A [café/note](/cafe-note/) end');
  assert.equal((await traverse(`B [[dir/${nfc}]] end`, 'src.md', 'src', corpus)).markdown, 'B [dir/café](/dir-cafe/) end');
});

// --- End-to-end corpus & report -----------------------------------------------

test('a repository resolves end to end, and the artifact it produces validates', async () => {
  await withScratch('tk27-corpus-', async (root) => {
    writeTree(root, {
      'index.md': '# Index\n\nSee [beta](notes/beta.md) and [[notes/alpha]].\n',
      'notes/alpha.md': '# Alpha\n\nBack to [[index]] and out to [[nowhere]].\n',
      'notes/beta.md': '# Beta\n\nA [[../index]] relative link.\n',
      'drafts/held.md': '---\npublish: false\n---\n\n# Held\n\nprose\n',
      'assets/logo.png': 'not really a png\n',
      'links.md': '# Links\n\nTo [[held]] and to [[logo.png]] and to [[missing]].\n',
    });

    const discovery = await discover(root);
    const findings = await resolveCorpusLinks(discovery);
    const bySlug = new Map(discovery.entries.map((entry) => [entry.slug, entry]));
    assert.deepEqual([...bySlug.keys()].sort(), ['index', 'links', 'notes-alpha', 'notes-beta']);

    assert.deepEqual(bySlug.get('index')!.outgoing, ['notes-alpha', 'notes-beta']);
    assert.deepEqual(bySlug.get('notes-alpha')!.outgoing, ['index']);
    assert.deepEqual(bySlug.get('notes-beta')!.outgoing, ['index']);
    assert.deepEqual(bySlug.get('links')!.outgoing, []);
    assert.deepEqual(bySlug.get('index')!.backlinks, ['notes-alpha', 'notes-beta']);
    assert.deepEqual(bySlug.get('notes-alpha')!.backlinks, ['index']);

    assert.deepEqual(
      findings.map((finding) => [finding.source, finding.line, finding.link, finding.outcome]),
      [
        ['links.md', 3, '[[held]]', 'unpublished'],
        ['links.md', 3, '[[logo.png]]', 'unpublished'],
        ['links.md', 3, '[[missing]]', 'unresolved'],
        ['notes/alpha.md', 3, '[[nowhere]]', 'unresolved'],
      ],
    );
    assert.deepEqual(
      findings.map((finding) => finding.candidates),
      [['drafts/held.md'], ['assets/logo.png'], undefined, undefined],
    );

    await writeArtifact(discovery, join(root, 'out', 'content.json'));
    const artifact = JSON.parse(readFileSync(join(root, 'out', 'content.json'), 'utf8'));
    assert.equal(artifact.entries.length, 4);
    assert.ok(!JSON.stringify(artifact).includes('drafts/'), 'an excluded path reached the artifact');
  });
});

test('a title the author wrote in frontmatter survives the traversal', async () => {
  await withScratch('tk27-title-', async (root) => {
    writeTree(root, {
      'a.md': '---\ntitle: Declared\n---\n\n# Heading Instead\n\nSee [[b]].\n',
      'b.md': '# B\n\nprose\n',
    });
    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    assert.equal(discovery.entries.find((e) => e.slug === 'a')!.title, 'Declared');
    assert.equal(discovery.entries.find((e) => e.slug === 'b')!.title, 'B');
  });
});

test('the report carries every finding, sorted, with its candidates', () => {
  withScratchSync('tk27-report-', (root) => {
    const report = openReport(root);
    report.discovered({ discovered: 4, published: 3, dropped: 1 }, [], [
      { source: 'z/last.md', line: 2, link: '[[gone]]', outcome: 'unresolved' },
      {
        source: 'a/first.md',
        line: 40,
        link: '[[alpha]]',
        outcome: 'ambiguous',
        candidates: ['guides/alpha.md', 'notes/alpha.md'],
        resolvedTo: 'notes/alpha.md',
      },
      {
        source: 'a/first.md',
        line: 9,
        link: '[[held]]',
        outcome: 'unpublished',
        candidates: ['drafts/held.md'],
      },
    ]);
    const written = JSON.parse(readFileSync(report.destination, 'utf8'));
    assert.deepEqual(
      written.links.map((row: { source: string; line: number }) => `${row.source}:${row.line}`),
      ['a/first.md:9', 'a/first.md:40', 'z/last.md:2'],
    );
    assert.deepEqual(written.links[1].candidates, ['guides/alpha.md', 'notes/alpha.md']);
    assert.equal(written.links[1].resolvedTo, 'notes/alpha.md');
    assert.equal(written.links[2].candidates, undefined);
    assert.match(report.summary, /^content: 4 discovered, 3 published, 1 dropped$/);
  });
});

test('a report with nothing to say still has a links array', () => {
  withScratchSync('tk27-report-empty-', (root) => {
    const report = openReport(root);
    assert.deepEqual(JSON.parse(readFileSync(report.destination, 'utf8')).links, []);
    report.discovered({ discovered: 1, published: 1, dropped: 0 }, []);
    assert.deepEqual(JSON.parse(readFileSync(report.destination, 'utf8')).links, []);
  });
});

test('resolving one discovery twice is refused rather than silently corrupting it', async () => {
  await withScratch('tk27-twice-', async (root) => {
    writeTree(root, { 'a.md': '# A\n\nSee [[b]].\n', 'b.md': '# B\n\nprose\n' });
    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const after = discovery.entries.find((e) => e.slug === 'a')!.markdown;

    const refusal = await resolveCorpusLinks(discovery).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    assert.ok(refusal, 'a second resolution pass was accepted');
    assert.match(refusal.message, /ran twice over one discovery/);
    assert.equal(refusal.name, 'Error');
    assert.equal(discovery.entries.find((e) => e.slug === 'a')!.markdown, after);
    assert.deepEqual(discovery.entries.find((e) => e.slug === 'a')!.outgoing, ['b']);
  });
});

test('a wikilink in prose cannot survive into the rendered page', async () => {
  await withScratch('tk27-prose-', async (root) => {
    writeTree(root, {
      'other.md': '# Other\n\nprose\n',
      'resolvable.md': '# Resolvable\n\nprose\n',
      'src.md': [
        '# Source',
        '',
        'Text with a raw <code> tag then [[stray]] after.',
        '',
        'A [[resolvable]] one and a [[missing one]] too.',
        '',
        'Documented in a fence, which must survive:',
        '',
        '```text',
        '[[documented]]',
        '```',
        '',
        'And inline `[[also documented]]`.',
      ].join('\n'),
    });
    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const { html } = await renderMarkdown(discovery.entries.find((e) => e.slug === 'src')!.markdown);
    assert.match(html, /<code[^>]*>\[\[documented\]\]<\/code>/);
    assert.match(html, /<code>\[\[also documented\]\]<\/code>/);
    const prose = html.replace(/<(pre|code)(\s[^>]*)?>[\s\S]*?<\/\1>/gi, '');
    assert.ok(!prose.includes('[['), `a wikilink survived into prose: ${prose}`);
    assert.match(prose, /Text with a raw/);
    assert.match(prose, /<a href="\/resolvable\/">resolvable<\/a> one/);
    assert.match(prose, /missing one/);
  });
});

// --- Withheld links -----------------------------------------------------------

test('every withheld link form is live, keeps its label, and ships no withheld body', async () => {
  // Superseded-gate note (2026-08-17 reversal): previously asserted that no
  // directory segment of any withheld file appeared anywhere in the artifact.
  // Under the owner-accepted trade-off, authored labels survive whole as live
  // `/private/` links while withheld note bodies and assets never publish. The
  // 11-form fixture is kept because it exercises every `unpublished` branch.
  await withScratch('tk27-withheld-', async (root) => {
    const withheld = ['zzqclients/zzqacme/zzqrenewal.md', 'zzqprivate/zzqchart.png'];
    writeTree(root, {
      'zzqclients/zzqacme/zzqrenewal.md':
        '---\npublish: false\n---\n\n# Renewal\n\nzzqwithheldbody prose no reader may see\n\n' +
        '![a withheld chart](../../zzqprivate/zzqchart.png)\n',
      'zzqprivate/zzqchart.png': 'not really a png\n',
      'target.md': '# Target\n\nprose\n',
      'src.md': [
        '# Source',
        '',
        'Bare wikilink [[zzqclients/zzqacme/zzqrenewal]] here.',
        'Anchored [[/zzqclients/zzqacme/zzqrenewal]] here.',
        'Subpath [[zzqclients/zzqacme/zzqrenewal#Some Heading]] here.',
        'Embed ![[zzqclients/zzqacme/zzqrenewal]] here.',
        'Label equals target [[zzqclients/zzqacme/zzqrenewal|zzqclients/zzqacme/zzqrenewal]] here.',
        'Markdown [text](zzqclients/zzqacme/zzqrenewal.md) here.',
        'Encoded [text](zzqclients/zzqacme/zzqrenewal%2Emd) here.',
        'Label equals href [zzqclients/zzqacme/zzqrenewal](zzqclients/zzqacme/zzqrenewal.md) here.',
        'Nested [zzqclients/zzqacme/zzqrenewal](target.md) here.',
        'Nested to nothing [zzqclients/zzqacme/zzqrenewal](gone.md) here.',
      ].join('\n'),
    });

    const discovery = await discover(root);
    const findings = await resolveCorpusLinks(discovery);
    await writeArtifact(discovery, join(root, 'out', 'content.json'));
    const artifact = readFileSync(join(root, 'out', 'content.json'), 'utf8');

    assert.equal(existsSync(join(root, 'out', 'assets')), false, 'a withheld note staged image bytes');
    assert.equal(JSON.parse(artifact).assets, undefined, 'a withheld note declared an asset');

    // Non-vacuity controls: the fixture must actually mention `zzqclients`, the
    // withheld note must embed `zzqprivate/zzqchart.png`, both withheld paths
    // must exist in discovery, and >= 8 forms must hit the `unpublished` branch.
    const source = readFileSync(join(root, 'src.md'), 'utf8');
    const withheldSource = readFileSync(join(root, 'zzqclients/zzqacme/zzqrenewal.md'), 'utf8');
    assert.ok(source.includes('zzqclients'), 'the fixture never mentions zzqclients');
    assert.ok(withheldSource.includes('zzqprivate/zzqchart.png'), 'the withheld note embeds no image');
    assert.deepEqual(
      withheld.map((path) => path.split('/')[0]),
      ['zzqclients', 'zzqprivate'],
      'the fixture lost one of its withheld paths',
    );
    const unpublished = findings.filter((f) => f.outcome === 'unpublished').length;
    assert.ok(
      unpublished >= 8,
      `only ${unpublished} findings reached unpublished, so the form assertions below prove little`,
    );

    const entry = discovery.entries.find((e) => e.slug === 'src')!;
    const anchor = `(${WITHHELD_ROUTE})`;
    for (const [expected, what] of [
      [`[zzqclients/zzqacme/zzqrenewal]${anchor}`, 'the bare wikilink'],
      [`[/zzqclients/zzqacme/zzqrenewal]${anchor}`, 'the /-anchored wikilink'],
      [`[zzqclients/zzqacme/zzqrenewal#Some Heading]${anchor}`, 'the subpath wikilink'],
      [`[text]${anchor}`, 'the markdown href and its percent-encoded twin'],
    ] as const) {
      assert.ok(entry.markdown.includes(expected), `${what} did not render as ${expected}`);
    }
    assert.equal(entry.markdown.split(`[zzqclients/zzqacme/zzqrenewal]${anchor}`).length - 1, 4);
    assert.equal(entry.markdown.split(`[text]${anchor}`).length - 1, 2);
    assert.ok(entry.markdown.includes('Nested [zzqclients/zzqacme/zzqrenewal](/target/) here.'));
    assert.ok(!artifact.includes('zzqwithheldbody'), 'withheld body reached artifact');
    assert.ok(!discovery.entries.some((e) => e.slug.includes('zzqrenewal')), 'withheld note became an entry');
    assert.ok(entry.markdown.includes('Bare wikilink') && entry.markdown.includes('here.'));
  });
});

test('every spelling of a withheld target renders as one live link, label intact', async () => {
  // Superseded-gate note (2026-08-17 reversal): replaces the gate that required
  // `!markdown.includes('drafts')` across all nine spellings. Each spelling is
  // retained as exact output because a mutation removing its branch stayed green.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 'drafts/secret plan.md', slug: undefined },
  ];
  const cases: readonly [string, string][] = [
    ['A [[drafts/secret plan]] end', 'A [drafts/secret plan](/private/) end'],
    ['B ![[drafts/secret plan]] end', 'B [drafts/secret plan](/private/) end'],
    ['C [[drafts/secret plan#Some Heading]] end', 'C [drafts/secret plan#Some Heading](/private/) end'],
    ['D [[/drafts/secret plan]] end', 'D [/drafts/secret plan](/private/) end'],
    ['E [[drafts/secret plan|drafts/secret plan]] end', 'E [drafts/secret plan](/private/) end'],
    ['F [drafts/secret plan](drafts/secret%20plan.md) end', 'F [drafts/secret plan](/private/) end'],
    ['G [see notes/the draft](drafts/secret%20plan.md) end', 'G [see notes/the draft](/private/) end'],
    ['H [[/drafts/secret plan|/drafts/secret plan]] end', 'H [/drafts/secret plan](/private/) end'],
    ['I [drafts/secret%20plan.md](drafts/secret%20plan.md) end', 'I [drafts/secret%20plan.md](/private/) end'],
  ];
  for (const [body, expected] of cases) {
    assert.equal((await traverse(body, 'src.md', 'src', corpus)).markdown, expected, body);
  }
  assert.ok((await traverse('J [[drafts/secret plan]] end', 'src.md', 'src', corpus)).markdown.includes(`](${WITHHELD_ROUTE})`));
});

test('a withheld node inside a reference link does not open an anchor inside one', async () => {
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 'other.md', slug: 'other' },
    { path: 'assets/badge.png', slug: undefined },
    { path: 'drafts/secret.md', slug: undefined },
  ];
  const def = '\n\n[ci]: https://ci.example/\n';
  for (const [body, expected, what] of [
    [`Badge: [![build](assets/badge.png)][ci]${def}`, `Badge: [![build](${BADGE_URL})][ci]${def}`, 'image in ref link'],
    [`See [[[drafts/secret]]][ci]${def}`, `See [[drafts/secret](${WITHHELD_ROUTE})][ci]${def}`, 'wikilink beside ref'],
    [`A [text][ci] end${def}`, `A [text][ci] end${def}`, 'ordinary ref link'],
    [`B [![ok](https://img.example/x)][ci] end${def}`, `B [![ok](https://img.example/x)][ci] end${def}`, 'external image in ref'],
  ] as const) {
    assert.equal((await traverse(body, 'src.md', 'src', corpus)).markdown, expected, what);
  }
  assert.equal((await traverse('C ![build](assets/badge.png) end', 'src.md', 'src', corpus)).markdown, `C ![build](${BADGE_URL}) end`);
});

test('a withheld link with no label of its own still has an accessible name', async () => {
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 'drafts/secret.md', slug: undefined },
  ];
  assert.equal(
    (await traverse('[](drafts/secret.md) end', 'src.md', 'src', corpus)).markdown,
    `[${WITHHELD_LINK_TEXT}](${WITHHELD_ROUTE}) end`,
  );
  assert.equal(
    (await traverse('[their words](drafts/secret.md) end', 'src.md', 'src', corpus)).markdown,
    `[their words](${WITHHELD_ROUTE}) end`,
  );
});

// --- Module & dependency boundaries -------------------------------------------

test('the traversal imports no package absent from the manifest', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  const files = [
    fileURLToPath(new URL('../scripts/resolve-links.ts', import.meta.url)),
    fileURLToPath(new URL('../src/lib/markdown-span-edits.ts', import.meta.url)),
  ];
  const imports: string[] = [];
  let resolveLinksRuntimeImportsSatteri = false;

  for (const file of files) {
    const parsed = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const isResolveLinks = file === files[0];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        if (!specifier.startsWith('.') && !specifier.startsWith('node:')) {
          imports.push(specifier);
          if (isResolveLinks && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword && specifier === 'satteri') {
            resolveLinksRuntimeImportsSatteri = true;
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const specifier = node.arguments[0].text;
        if (!specifier.startsWith('.') && !specifier.startsWith('node:')) {
          imports.push(specifier);
          if (isResolveLinks && specifier === 'satteri') resolveLinksRuntimeImportsSatteri = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }
  assert.ok(resolveLinksRuntimeImportsSatteri, 'scripts/resolve-links.ts no longer runtime-imports satteri');
  for (const specifier of imports) {
    assert.ok(specifier in manifest.dependencies, `${specifier} is imported but not a direct dependency`);
  }
});

test('the walk itself loads without a parser, which the cross-platform gate needs', async () => {
  const entry = fileURLToPath(new URL('../scripts/markdown-to-artifact.ts', import.meta.url));
  const forbiddenFiles: Record<string, true> = {
    [fileURLToPath(new URL('../scripts/resolve-links.ts', import.meta.url))]: true,
    [fileURLToPath(new URL('../src/lib/media-codec.ts', import.meta.url))]: true,
    [fileURLToPath(new URL('../src/lib/svg-render.ts', import.meta.url))]: true,
  };
  const forbiddenPackages: Record<string, true> = { satteri: true, sharp: true };
  const visited = new Set<string>();
  const pending = [entry];

  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const parsed = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier;
        const isTypeOnly = ts.isImportDeclaration(node)
          ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
          : node.isTypeOnly;
        if (specifier !== undefined && ts.isStringLiteral(specifier) && !isTypeOnly) {
          const target = specifier.text;
          if (target.startsWith('.')) {
            const resolved = resolve(dirname(file), target);
            assert.ok(!Object.hasOwn(forbiddenFiles, resolved), `${file} statically imports ${target}`);
            if (existsSync(resolved)) pending.push(resolved);
          } else if (!target.startsWith('node:')) {
            const pkg = target.startsWith('@') ? target.split('/').slice(0, 2).join('/') : target.split('/')[0]!;
            assert.ok(!Object.hasOwn(forbiddenPackages, pkg), `${file} statically imports native package ${target}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }

  assert.ok(visited.has(fileURLToPath(new URL('../scripts/artifact-media.ts', import.meta.url))));
  assert.ok(visited.has(fileURLToPath(new URL('../scripts/markdown-frontmatter.ts', import.meta.url))));
  assert.match(readFileSync(entry, 'utf8'), /await import\('\.\/resolve-links\.ts'\)/);
});
