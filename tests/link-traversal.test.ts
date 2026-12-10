/**
 * The traversal: one walk producing both the rewritten body and the edge set.
 *
 * These gates hold the properties `tests/link-resolution.test.ts` cannot, because
 * they are about the *walk* rather than about the resolver — what reaches
 * `outgoing`, what the body says afterwards, and what a note documenting link
 * syntax does to both.
 *
 * The structural claim is that `outgoing` and the rewritten hrefs come from one
 * resolution per node, so they cannot disagree. That is not gated by comparing
 * the two — a comparison test would pass on two passes that happened to agree
 * today — but it *is* gated: severing the edge from the rewrite (recording an
 * edge the body no longer links, or rewriting a link without recording its
 * edge) is a mutation the gates below go red on, because each names the pair a
 * single link must produce.
 *
 * The corpus in `traverse()` is deliberately hostile in three ways the plan
 * names: a note documenting wikilink syntax inside a fence, a same-basename
 * pair, and a link to a discovered-but-unpublished file. Without them the
 * interesting branches are unreachable and this file would be green while
 * nothing it claims was executed.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
import { PNG_SECOND } from './support/media.ts';

/** A scratch directory removed when the callback returns, however it returns. */
async function scratch<T>(prefix: string, body: (directory: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The synchronous form, for the report gates, which do no I/O of their own. */
function scratch2<T>(prefix: string, body: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Write a file, creating the directories above it. */
function put(root: string, relativePath: string, body: string): void {
  const path = join(root, relativePath);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body, 'utf8');
}

/** The corpus every gate below resolves against, unless it builds its own. */
const CORPUS: readonly CorpusFile[] = [
  { path: 'index.md', slug: 'index' },
  { path: 'notes/alpha.md', slug: 'notes-alpha' },
  { path: 'notes/beta.md', slug: 'notes-beta' },
  { path: 'guides/alpha.md', slug: 'guides-alpha' },
  { path: 'drafts/secret.md', slug: undefined },
  { path: 'assets/diagram.png', slug: undefined },
];

/** The digest a virtual asset publishes under; the walk never hashes it. */
const DIAGRAM_URL = `/_assets/${'a'.repeat(64)}-diagram.png`;

/**
 * The corpus's one media file, and the URL it publishes as.
 *
 * A media map rather than a filesystem: these gates are about the traversal, and
 * the bytes a real image would supply belong to `tests/media-pipeline.test.ts`.
 * What is shared with the real path is {@link resolveImageTarget}, so a
 * note-relative reference resolves note-relatively here too.
 */
const MEDIA: ReadonlyMap<string, string> = new Map([
  ['assets/diagram.png', DIAGRAM_URL],
  ['assets/badge.png', `/_assets/${'c'.repeat(64)}-badge.png`],
  ['assets/chart.png', `/_assets/${'d'.repeat(64)}-chart.png`],
]);

/** The publisher the traversal is given: virtual paths in, URLs out. */
function virtualPublisher(media: ReadonlyMap<string, string> = MEDIA): ImagePublisher {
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

/** Resolve one body written at one path, against {@link CORPUS}. */
async function traverse(markdown: string, source = 'index.md', slug = 'index', media = virtualPublisher()) {
  return resolveLinksIn(markdown, source, indexCorpus(CORPUS), slug, (target) => `/${target}/`, media);
}

test('a standard Markdown link contributes an edge, which it did not before', async () => {
  // The defect this ticket removes, stated as the plan states it:
  // `{markdown: 'See [B](/b/).', outgoing: []}` was a valid entry — a live
  // anchor with no backlink on B, and no gate anywhere that could see it.
  const result = await traverse('See [beta](notes/beta.md) for more.');
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.equal(result.markdown, 'See [beta](/notes-beta/) for more.');
});

test('a wikilink-shaped expression stays inside its math', async () => {
  // `k[[x]]` is the ring of formal power series, not a link to `x`. The
  // producer parses the note before the renderer does, so without the math
  // grammar this was rewritten as `kx` or turned into a live anchor and a false
  // edge — measured, and impossible to notice from the rendered page because
  // the expression was already gone.
  for (const body of [
    String.raw`The ring $$k[[x]]$$ and the map $$f:\mathbb{R} \to \mathbb{C}$$.`,
    String.raw`See $$k[[index]]$$ and $$\text{[[index]]}$$ here.`,
  ]) {
    const result = await traverse(body);
    assert.equal(result.markdown, body, 'the producer rewrote an expression');
    assert.deepEqual(result.outgoing, [], 'math produced a link edge');
  }

  // A `$$` a note is *documenting* is code, not a math boundary. Pairing it as
  // math would swallow the ordinary wikilink between two literal delimiters.
  const documented = await traverse('The delimiter `$$` is documented here. See [[beta]]. Another `$$` example.');
  assert.match(documented.markdown, /See \[beta\]\(\/notes-beta\/\)\./);

  const fenced = await traverse('```\n$$\n```\n\nSee [[beta]].\n\n```\n$$\n```\n');
  assert.match(fenced.markdown, /See \[beta\]\(\/notes-beta\/\)\./);
});

test('one traversal produces the edge and the href, for every form at once', async () => {
  // Five forms in one body, and the assertion is the *pair*: each form's href
  // and its edge. A rewrite without an edge, or an edge without a rewrite,
  // fails here — which is what makes this a gate on the single resolution
  // rather than on either half.
  const body = [
    '# Mixed',
    '',
    'Shortest [[alpha]] here.', // ambiguous: notes/ and guides/ both hold one
    'Root [[notes/beta]] here.',
    'Relative [[../index]] here.',
    'Markdown [text](../notes/beta.md) here.',
    'Labelled [[notes/beta|shown]] here.',
  ].join('\n');

  const result = await traverse(body, 'notes/alpha.md', 'notes-alpha');

  // Every edge, by content and not by count: two wrong edges of the same
  // cardinality is exactly the failure a length check passes. `[[alpha]]` from
  // `notes/alpha.md` resolves to that same file — the oracle agrees, and tier
  // 5's near bucket is why — so it renders and contributes no edge, because
  // `checkCorpus` rejects an entry listing itself.
  assert.deepEqual([...result.outgoing].sort(), ['index', 'notes-beta']);

  // Every href, in the body. `[[alpha]]` is ambiguous — `notes/alpha.md` and
  // `guides/alpha.md` share a basename — and it still renders, which is
  // decision D1.
  assert.match(result.markdown, /Shortest \[alpha\]\(\/notes-alpha\/\) here\./);
  assert.match(result.markdown, /Root \[notes\/beta\]\(\/notes-beta\/\) here\./);
  assert.match(result.markdown, /Relative \[\.\.\/index\]\(\/index\/\) here\./);
  assert.match(result.markdown, /Markdown \[text\]\(\/notes-beta\/\) here\./);
  assert.match(result.markdown, /Labelled \[shown\]\(\/notes-beta\/\) here\./);

  // Nothing else moved. The heading and the prose are byte-identical, which is
  // what span editing buys over re-serializing the tree.
  assert.match(result.markdown, /^# Mixed\n\n/);
  assert.ok(!result.markdown.includes('[['), 'a wikilink survived the traversal');
});

test('a link inside a code fence is neither rewritten nor an edge', async () => {
  // `export.py` ran a regex over raw Markdown, so a note *documenting* wikilink
  // syntax had its own examples rewritten and a phantom edge injected into
  // `outgoing` — which `checkCorpus` then proved symmetric and passed. Asserted
  // on the edge list's contents, because a cardinality check passes that defect:
  // the phantom edge and the real one are both one edge.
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
  // The fence's own bytes survive, brackets and all.
  assert.ok(result.markdown.includes('```text\n[[notes/alpha]]\n[link](notes/alpha.md)\n```'));
  assert.ok(result.markdown.includes('`[[notes/alpha]]`'), 'inline code was rewritten');

  // **Non-vacuity, and the mutation that demanded it.** Both assertions above
  // are satisfied by a walk that visits `code` and `inlineCode` too and simply
  // fails to resolve their contents — measured: adding those node types to the
  // walk left this file green, because a fence's *value* is not a url and every
  // finding it produced went unexamined. So the gate also says the fence
  // produced no finding at all: a walk that looked inside one would report the
  // example links as unresolved, which is a report full of a note's own prose.
  assert.deepEqual(
    result.findings,
    [],
    'the fence produced a finding, so the walk looked inside a code node',
  );
});

test('a percent sign in a wikilink is not decoded, and one in an href is', async () => {
  // The two syntaxes differ in exactly one place, and this is it. A wikilink is
  // not percent-encoded, so decoding one corrupts what the author typed:
  // `[[100% done]]` would become `[[100 done]]` under a naive decode, or throw
  // on a malformed sequence. A Markdown href *is* encoded, so `%20` must decode
  // or a filename with a space never resolves.
  //
  // Both directions are asserted, because a mutation making every node a
  // wikilink and a mutation making none one each break only one of them.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: '100% done.md', slug: 'done' },
    { path: 'two words.md', slug: 'two-words' },
  ];
  const run = async (body: string) =>
    resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher());

  // The wikilink is used verbatim: `100% done` is a real filename.
  assert.equal((await run('See [[100% done]].')).markdown, 'See [100% done](/done/).');
  // The href is decoded: `%20` is a space.
  assert.equal((await run('See [x](two%20words.md).')).markdown, 'See [x](/two-words/).');
  // And a wikilink carrying what looks like an escape is *not* decoded — under
  // a decode this resolves to `two words.md` and silently links somewhere the
  // author did not name.
  assert.equal((await run('See [[two%20words]].')).findings[0]?.outcome, 'unresolved');
});

test('an unresolved link degrades to its display text and is reported', async () => {
  // Not silently dropped and not left as a live-looking dead anchor. The
  // finding carries the text and the position, never a count — "zero because
  // there were none" and "zero because I never looked" are the same number.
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
  // No candidates key at all, rather than an empty array: an empty list reads
  // as "looked and found none", and there was nothing to look at.
  assert.ok(result.findings.every((finding) => finding.candidates === undefined));
});

test('a link to an excluded note is a publication-boundary event, not a broken link', async () => {
  // The most useful line in the report: the user excluded a note that something
  // links to. It is the mistyped-exclusion hazard seen from the other side, and
  // merging it with `unresolved` would hide it.
  //
  // **The image half of this fixture moved in Goal 0009.** It used to write
  // `![[diagram.png]]` and assert the same `unpublished` finding as the note
  // link — because an image was "a file this build did not publish". An image
  // reference is now the media pipeline's, so it publishes (`assets/diagram.png`
  // is the corpus's one media file) or stops the build; it is never a `/private/`
  // link. Keeping the old assertion would have pinned the behaviour the goal
  // replaced.
  const result = await traverse('See [[secret]] and ![[assets/diagram.png]].');

  assert.deepEqual(result.outgoing, []);
  assert.deepEqual(
    result.findings.map((finding) => [finding.outcome, finding.candidates]),
    [['unpublished', ['drafts/secret.md']]],
  );
  assert.deepEqual(result.mediaFailures, []);

  // **The excluded note's path enters the body, and the link is live.** Owner
  // decision 2026-08-17, reversing the rule this gate's last three assertions
  // used to hold — they read `!markdown.includes('drafts/')`,
  // `!markdown.includes('secret.md')`, and `equal(markdown, 'See secret and
  // diagram.png.')`. The finding half above is untouched: the *report* was
  // never the surface that decision was about.
  assert.equal(result.markdown, `See [secret](/private/) and ![assets/diagram.png](${DIAGRAM_URL}).`);
});

test('an ambiguous link renders, and the finding names every candidate and the winner', async () => {
  const result = await traverse('See [[alpha]].', 'index.md', 'index');

  // It renders — ambiguity warns, it does not fail. The winner matches the
  // oracle: from a corpus-root source every candidate is "near", so tier 5
  // ranks by path length and `notes/alpha.md` is shorter than `guides/alpha.md`.
  assert.deepEqual(result.outgoing, ['notes-alpha']);
  assert.equal(result.markdown, 'See [alpha](/notes-alpha/).');

  assert.equal(result.findings.length, 1);
  const finding = result.findings[0]!;
  assert.equal(finding.outcome, 'ambiguous');
  assert.equal(finding.link, '[[alpha]]');
  assert.equal(finding.source, 'index.md');
  assert.deepEqual(finding.candidates, ['guides/alpha.md', 'notes/alpha.md']);
  // Which one it picked, so the author can see whether the guess was theirs.
  assert.equal(finding.resolvedTo, 'notes/alpha.md');
});

test('a resolved link produces no finding, so the report is readable', async () => {
  const result = await traverse('See [[notes/beta]] and [x](https://example.com/) and [y](#local).');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.outgoing, ['notes-beta']);
  // External links and bare fragments are untouched, byte for byte.
  assert.ok(result.markdown.includes('[x](https://example.com/)'));
  assert.ok(result.markdown.includes('[y](#local)'));
});

test('a note linking to its own heading renders the link and contributes no edge', async () => {
  // `checkCorpus` rejects an entry listing itself in `outgoing`, and a note
  // linking to its own section is an ordinary thing to write. The link is real,
  // so it renders; it is simply not an edge.
  const result = await traverse('See [[index#Some Section]].', 'index.md', 'index');
  assert.deepEqual(result.outgoing, []);
  assert.equal(result.markdown, 'See [index#Some Section](/index/#some-section).');
});

test('an undisplayed wikilink keeps the text its author typed', async () => {
  // Obsidian derives a display string for a subpath link by splitting on `#`
  // and joining with ` > `, so `[[note#head]]` shows as `note > head`. That is
  // deliberately **not** reproduced: it is a rendering convention rather than a
  // resolution rule, it invents punctuation the author did not write, and a
  // note whose link text is not what its author typed is a diff nobody made.
  // The `|` form exists for authors who want different text, and it is honoured
  // exactly.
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
  // The label is taken from the node's own child span rather than reconstructed
  // from its text, so `**bold**` degrades to `**bold**` and not to `bold`.
  const result = await traverse('Try [**bold** and `code`](gone.md).');
  assert.equal(result.markdown, 'Try **bold** and `code`.');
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
  // Obsidian transcludes `![[note]]`; nothing here does, and an `<img src>`
  // pointing at an HTML page is the one outcome that is certainly wrong. The
  // demotion is reported rather than left for the author to discover as a
  // missing image.
  const result = await traverse('Embedded ![[notes/beta]] here.');
  assert.equal(result.markdown, 'Embedded [notes/beta](/notes-beta/) here.');
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.deepEqual(
    result.findings.map((finding) => finding.outcome),
    ['embed-not-transcluded'],
  );
});

test('a CJK body keeps its bytes, and its links still resolve', async () => {
  // Node positions are UTF-16 offsets into the exact string handed to the
  // parser, so a body whose links sit after multi-byte text is where an
  // offset-arithmetic mistake shows up as text sliced mid-character.
  const result = await traverse('中文段落，参见 [[notes/beta]]，以及 [标签](notes/alpha.md)。结束。');
  assert.equal(
    result.markdown,
    '中文段落，参见 [notes/beta](/notes-beta/)，以及 [标签](/notes-alpha/)。结束。',
  );
  assert.deepEqual([...result.outgoing].sort(), ['notes-alpha', 'notes-beta']);
});

test('every finding carries a line a reader can open the file at', async () => {
  const body = ['# T', '', 'first [[gone-one]]', '', 'and', '', 'later [[gone-two]]'].join('\n');
  const result = await traverse(body);
  assert.deepEqual(
    result.findings.map((finding) => [finding.link, finding.line]),
    [
      ['[[gone-one]]', 3],
      ['[[gone-two]]', 7],
    ],
  );
});

test('a repository resolves end to end, and the artifact it produces validates', async () => {
  // The producer's two steps over a real directory, because everything above
  // this point tests one note at a time and the interesting failures are
  // corpus-shaped: a link resolving against the full file set, the edge set
  // and its inverse, and an artifact the contract accepts.
  await scratch('tk27-corpus-', async (root) => {
    // Document order is deliberately the reverse of slug order — `notes-beta`
    // is written first and sorts second. A corpus whose two orders agree cannot
    // tell a sorted `outgoing` from an unsorted one, which is half of why the
    // sort defect survived: the assertion normalised, and the fixture could not
    // have exposed it even if it had not.
    put(root, 'index.md', '# Index\n\nSee [beta](notes/beta.md) and [[notes/alpha]].\n');
    put(root, 'notes/alpha.md', '# Alpha\n\nBack to [[index]] and out to [[nowhere]].\n');
    put(root, 'notes/beta.md', '# Beta\n\nA [[../index]] relative link.\n');
    put(root, 'drafts/held.md', '---\npublish: false\n---\n\n# Held\n\nprose\n');
    // A file with an image name and no image bytes. Nothing here embeds it — the
    // fixture links to it — so the media pipeline never reads it and its contents
    // are irrelevant; what matters is that it exists and is not published.
    put(root, 'assets/logo.png', 'not really a png\n');
    // A link *to* the excluded note and *to* the asset, which is what makes the
    // `unpublished` outcome reachable over a real directory. Without these the
    // corpus resolves against the published set and the full set identically,
    // and the distinction the resolver exists to draw goes unexecuted —
    // measured: narrowing resolution to the published entries left this file
    // green until these two links existed.
    put(root, 'links.md', '# Links\n\nTo [[held]] and to [[logo.png]] and to [[missing]].\n');

    const discovery = await discover(root);
    const findings = await resolveCorpusLinks(discovery);

    const bySlug = new Map(discovery.entries.map((entry) => [entry.slug, entry]));
    assert.deepEqual([...bySlug.keys()].sort(), ['index', 'links', 'notes-alpha', 'notes-beta']);

    // Edges from every form, by content. `[[nowhere]]` contributes none.
    //
    // Compared **without** sorting the actual, which is the whole point of the
    // assertion. This line used to read `.outgoing.sort()`, and that normalised
    // away the property `checkCorpus` enforces: the traversal emits document
    // order, `checkCorpus` requires ascending order, and a gate that sorts the
    // value before comparing it cannot see the difference. This corpus happened
    // to be in slug order too, so both halves of the vacuity were present at
    // once — the gate normalised what it was checking, over a fixture that could
    // not have exposed it either way.
    //
    // Measured on the shipped binary before the fix: `See [[zebra]] and
    // [[apple]].` exited 1 with `outgoing: must be sorted in ascending order`,
    // while the same corpus with the links swapped exited 0. Nobody writes prose
    // in slug-alphabetical order, so this was a first build a stranger could not
    // get past. `scripts/markdown-to-artifact.ts` sorts, and this asserts it.
    assert.deepEqual(bySlug.get('index')!.outgoing, ['notes-alpha', 'notes-beta']);
    assert.deepEqual(bySlug.get('notes-alpha')!.outgoing, ['index']);
    assert.deepEqual(bySlug.get('notes-beta')!.outgoing, ['index']);
    assert.deepEqual(bySlug.get('links')!.outgoing, []);

    // Backlinks are the exact inverse, which is what `checkCorpus` demands and
    // what makes the artifact below validate rather than throw.
    assert.deepEqual(bySlug.get('index')!.backlinks, ['notes-alpha', 'notes-beta']);
    assert.deepEqual(bySlug.get('notes-alpha')!.backlinks, ['index']);

    // Every finding, with its source and its line — and specifically the two
    // outcomes that are only distinguishable because resolution ran over the
    // *full* file set. A link to an excluded note is a publication-boundary
    // event and names the file; a link to nothing is a broken link and names
    // no candidate. Resolving against the published entries alone reports both
    // as `unresolved`, which is the distinction being asserted here.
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

    // And the artifact the contract accepts. Before backlinks were derived this
    // threw `backlinks: must be the exact inverse of outgoing links`, which is
    // every repository with an internal link failing to build.
    await writeArtifact(discovery, join(root, 'out', 'content.json'));
    const artifact = JSON.parse(readFileSync(join(root, 'out', 'content.json'), 'utf8'));
    assert.equal(artifact.entries.length, 4);
    // No excluded path anywhere in the artifact, including in an excerpt.
    assert.ok(!JSON.stringify(artifact).includes('drafts/'), 'an excluded path reached the artifact');
  });
});

test('a title the author wrote in frontmatter survives the traversal', async () => {
  // The traversal re-derives a title from the *rewritten* body, because the
  // authored one may have carried a wikilink. That re-derivation must not
  // overwrite a title the author declared — measured: without the guard, a note
  // carrying `title: Declared` published under its heading instead.
  await scratch('tk27-title-', async (root) => {
    put(root, 'a.md', '---\ntitle: Declared\n---\n\n# Heading Instead\n\nSee [[b]].\n');
    put(root, 'b.md', '# B\n\nprose\n');

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);

    const entry = discovery.entries.find((candidate) => candidate.slug === 'a')!;
    assert.equal(entry.title, 'Declared');
    // …and a note without one still gets its heading, so the guard did not
    // simply stop deriving titles.
    assert.equal(discovery.entries.find((candidate) => candidate.slug === 'b')!.title, 'B');
  });
});

test('the report carries every finding, sorted, with its candidates', () => {
  // The writer's half of the report integration. `discovered()` takes the
  // findings and sorts them where a reader would look; the *stream* still
  // carries only counts, which is the split TK-25 §2 requires — a workflow log
  // is world-readable and a link naming a withheld note is a disclosure.
  scratch2('tk27-report-', (root) => {
    const report = openReport(root);

    // Deliberately out of order, so the sort is doing work.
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

    // Sorted by source then line, and *numerically* by line: a string sort puts
    // 40 before 9.
    assert.deepEqual(
      written.links.map((row: { source: string; line: number }) => `${row.source}:${row.line}`),
      ['a/first.md:9', 'a/first.md:40', 'z/last.md:2'],
    );

    // Every candidate reaches the file, which is the acceptance criterion.
    assert.deepEqual(written.links[1].candidates, ['guides/alpha.md', 'notes/alpha.md']);
    assert.equal(written.links[1].resolvedTo, 'notes/alpha.md');
    // And the row with nothing to look at carries no empty list, which would
    // read as "looked and found none".
    assert.equal(written.links[2].candidates, undefined);

    // The counts line is unchanged: three integers and a source literal. A
    // findings count on the stream would be a number, but the names stay in the
    // file either way, and this asserts the stream did not grow a new surface.
    assert.match(report.summary, /^content: 4 discovered, 3 published, 1 dropped$/);
  });
});

test('a report with nothing to say still has a links array', () => {
  // Empty rather than omitted, for the same reason `dropped` is: a reader's
  // access must not depend on whether this run found anything, and
  // `jq '.links | length'` must be meaningful on every report.
  scratch2('tk27-report-empty-', (root) => {
    const report = openReport(root);
    // The stub, before anything has happened.
    assert.deepEqual(JSON.parse(readFileSync(report.destination, 'utf8')).links, []);
    // And after a discovery that recorded no findings at all.
    report.discovered({ discovered: 1, published: 1, dropped: 0 }, []);
    assert.deepEqual(JSON.parse(readFileSync(report.destination, 'utf8')).links, []);
  });
});

test('a linked image builds, which is the badge every README opens with', async () => {
  // Measured across three drafts of the link traversal, and each fixed one
  // defect by introducing the next:
  //
  // 1. Both nodes edited as whole-span replacements — `applyEdits` refused the
  //    overlap, `resolveCorpusLinks` turned it into a `BuildFailure`, and a
  //    repository containing one linked local image could not build at all.
  // 2. The nested node not visited — the build worked and the *leak* arrived:
  //    the standalone form degraded while the nested form shipped
  //    `[![logo](assets/diagram.png)](/notes-beta/)`, path and all.
  // 3. Each rewrite split into the two regions around the node's label, which
  //    is where a nested node writes. Both edits apply, neither overwrites the
  //    other, and the two forms of the same image agree.
  //
  // **Goal 0009 changes what the two forms agree *about*.** They used to agree
  // by both losing the image — the media pipeline did not exist, so an image was
  // a non-note file and the traversal degraded it. They now agree by both
  // publishing it: the badge keeps the anchor and the image, and the standalone
  // form keeps the image. The nesting property draft 3 established is what still
  // makes that possible, and it is asserted here on the same fixture.
  const result = await traverse('Badge: [![logo](assets/diagram.png)](notes/beta.md)');
  assert.equal(result.markdown, `Badge: [![logo](${DIAGRAM_URL})](/notes-beta/)`);
  assert.deepEqual(result.outgoing, ['notes-beta']);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.mediaFailures, []);

  // The two forms of the same image agree, which is the property draft 2 broke
  // and a gate on the badge alone cannot see.
  assert.equal((await traverse('![logo](assets/diagram.png)')).markdown, `![logo](${DIAGRAM_URL})`);

  // An external image inside a link keeps its markup, which is what proves the
  // fix did not simply strip every nested node.
  const external = await traverse('Badge: [![b](https://img.example/x)](notes/beta.md)');
  assert.equal(external.markdown, 'Badge: [![b](https://img.example/x)](/notes-beta/)');

  // An outer link that itself degrades still degrades — and does not throw,
  // which drafts 1 and 3 both did before the split reached this branch. The
  // nested image has already published; what the reader loses is the anchor.
  assert.equal((await traverse('[![logo](assets/diagram.png)](gone.md)')).markdown, `![logo](${DIAGRAM_URL})`);

  // Prose around a nested node survives. Draft 2's fix, applied naively,
  // deleted it.
  assert.equal(
    (await traverse('[text with ![i](assets/diagram.png) inside](notes/beta.md)')).markdown,
    `[text with ![i](${DIAGRAM_URL}) inside](/notes-beta/)`,
  );
});

test('every withheld link form is live, keeps its label, and ships no withheld body', async () => {
  // **Was "no withheld path reaches the body or the excerpt, in any link form",
  // and its central property was deleted on 2026-08-17.** That property read:
  //
  //     for (const path of withheld)
  //       for (const segment of path.split('/').slice(0, -1))
  //         assert.ok(!artifact.includes(segment), …)
  //
  // — every directory segment of every withheld file, absent from the whole
  // artifact. It protected the fact that a reader of the published site could
  // not learn *where in the author's tree* a withheld note lived. The owner
  // reversed that: the label survives whole, and a wikilink's label is its path,
  // so the artifact now carries it. The assertion is false and is gone rather
  // than weakened, because a weakened version would read as though something
  // were still being withheld.
  //
  // **The fixture is kept, and it is the reason this is a repurposing rather
  // than a deletion.** Eleven link forms over two withheld files is the most
  // hostile corpus in this tree for the `unpublished` branch, and the new rule
  // needs exactly that breadth: it has to hold for the bare wikilink, the
  // `/`-anchored one, the subpath, the embed, the percent-encoded href, and the
  // two nested forms alike. Rebuilding this fixture for the new rule would have
  // produced this fixture.
  await scratch('tk27-withheld-', async (root) => {
    // Every segment is a distinctive token, so an assertion that finds one has
    // found a real disclosure rather than an English word that happens to occur
    // in the fixture prose.
    const withheld = ['zzqclients/zzqacme/zzqrenewal.md', 'zzqprivate/zzqchart.png'];
    put(
      root,
      'zzqclients/zzqacme/zzqrenewal.md',
      '---\npublish: false\n---\n\n# Renewal\n\nzzqwithheldbody prose no reader may see\n\n' +
        '![a withheld chart](../../zzqprivate/zzqchart.png)\n',
    );
    // Referenced only by the withheld note, so the media pipeline never sees it.
    // Goal 0009's half of this fixture: a file a withheld note embeds must not
    // reach the artifact, which is asserted after the build.
    put(root, 'zzqprivate/zzqchart.png', 'not really a png\n');
    put(root, 'target.md', '# Target\n\nprose\n');

    // Every form that can name a file, including the two that leaked under the
    // old syntax-based rule and the nested one, written so each appears in a
    // body that also has ordinary prose around it.
    put(
      root,
      'src.md',
      [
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
        // **The four image forms this fixture used to carry were removed by
        // Goal 0009.** They asserted that a withheld *image* degrades to text or
        // to a `/private/` link, and the goal replaced exactly that: an image
        // reference is now the media pipeline's, and an excluded one stops the
        // build. Their replacement is in `tests/media-pipeline.test.ts` — with
        // real bytes, because the reason they can no longer share this fixture
        // is that an image is no longer a file the *link* resolver sees.
      ].join('\n'),
    );

    const discovery = await discover(root);
    const findings = await resolveCorpusLinks(discovery);
    await writeArtifact(discovery, join(root, 'out', 'content.json'));
    const artifact = readFileSync(join(root, 'out', 'content.json'), 'utf8');
    // The withheld note's image was never resolved, so nothing was staged for it
    // and the artifact declares no assets at all. Asserted after the write
    // because "no asset" is a fact about the output, not about the intent.
    assert.equal(existsSync(join(root, 'out', 'assets')), false, 'a withheld note staged image bytes');
    assert.equal(JSON.parse(artifact).assets, undefined, 'a withheld note declared an asset');

    // **Non-vacuity, and it is two halves.** The tokens must be present in the
    // *input* — otherwise an empty corpus passes the assertions below — and the
    // build must have seen them as real files, which the findings prove. Both
    // are asserted before anything else is.
    const source = readFileSync(join(root, 'src.md'), 'utf8');
    // `zzqprivate` is referenced from the *withheld* note, not from `src.md` —
    // that is the media half of this fixture: a file only a withheld note embeds
    // must never reach the output.
    const withheldSource = readFileSync(join(root, 'zzqclients/zzqacme/zzqrenewal.md'), 'utf8');
    assert.ok(source.includes('zzqclients'), 'the fixture never mentions zzqclients');
    assert.ok(withheldSource.includes('zzqprivate/zzqchart.png'), 'the withheld note embeds no image');
    assert.deepEqual(
      withheld.map((path) => path.split('/')[0]),
      ['zzqclients', 'zzqprivate'],
      'the fixture lost one of its withheld paths',
    );
    assert.ok(
      findings.filter((finding) => finding.outcome === 'unpublished').length >= 8,
      `the corpus reached ${findings.length} findings, so most forms resolved to nothing ` +
        'instead of to a withheld file and the assertions below prove little',
    );

    const entry = discovery.entries.find((candidate) => candidate.slug === 'src')!;

    // **The rule, one row per authored form, written out.**
    //
    // This replaced a count — `anchors === unpublished - nested` — that review
    // proved self-cancelling: both sides came from the same run, so a form
    // regressing from `unpublished` to `unresolved` decremented the finding
    // count *and* the anchor count together and the gate stayed green. Measured
    // on this fixture: sending the subpath form, the percent-encoded form, or
    // the embed to `unresolved` each took it from `12/10` to `11/9`, green every
    // time, and doing two at once reached `10/8` and still cleared the `>= 10`
    // non-vacuity check above. Nine of the eleven forms were protected by
    // nothing. That is lesson 3 of `docs/gate-reading.md` in its arithmetic
    // form: a comparison between two numbers the same defect moves is not a
    // comparison.
    //
    // So each form states what it must render as. A regression in any one of
    // them now names that one.
    const anchor = `(${WITHHELD_ROUTE})`;
    for (const [expected, what] of [
      [`[zzqclients/zzqacme/zzqrenewal]${anchor}`, 'the bare wikilink'],
      [`[/zzqclients/zzqacme/zzqrenewal]${anchor}`, 'the /-anchored wikilink'],
      [`[zzqclients/zzqacme/zzqrenewal#Some Heading]${anchor}`, 'the subpath wikilink'],
      // The embed and the label-equals-target form both reduce to the bare
      // spelling, so they are counted rather than merely found: three
      // occurrences of that exact string is what proves all three rendered.
      [`[text]${anchor}`, 'the markdown href and its percent-encoded twin'],
    ] as const) {
      assert.ok(entry.markdown.includes(expected), `${what} did not render as ${expected}`);
    }

    // The four forms whose output is the same string, counted. `includes`
    // cannot tell one occurrence from four, and these are four separately
    // authored links — the bare wikilink, the embed, the label-equals-target
    // spelling, and the label-equals-href one — that must each have rendered.
    // The number is measured against the fixture rather than reasoned about: an
    // earlier draft of this line said three, having forgotten that a Markdown
    // href whose label is its own target lands on the identical string.
    assert.equal(
      entry.markdown.split(`[zzqclients/zzqacme/zzqrenewal]${anchor}`).length - 1,
      4,
      'the bare wikilink, the embed, and the two label-equals-target forms do not all render ' +
        `alike: ${entry.markdown}`,
    );
    // And `[text](…)` is two: the plain markdown href and the percent-encoded
    // one, which resolve to the same file by different spellings.
    assert.equal(
      entry.markdown.split(`[text]${anchor}`).length - 1,
      2,
      `the percent-encoded href did not resolve to the same withheld file: ${entry.markdown}`,
    );

    // The nested *link* forms stay text, because an anchor may not open inside
    // a link. Asserted as its whole line: the withheld label survives as the
    // text the outer link leaves behind, which is what a build that deleted the
    // node would fail to produce.
    assert.ok(
      entry.markdown.includes('Nested [zzqclients/zzqacme/zzqrenewal](/target/) here.'),
      `a nested withheld link did not become the outer link's label: ${entry.markdown}`,
    );

    // **And the body is still withheld, which is the half the decision did not
    // touch.** A path in the artifact and a *note* in the artifact are different
    // facts, and this is the one that must stay false — it is the line between
    // "the link discloses where the note lives" and "the note was published".
    assert.ok(
      !artifact.includes('zzqwithheldbody'),
      "the withheld note's own prose reached the artifact",
    );
    assert.ok(
      !discovery.entries.some((candidate) => candidate.slug.includes('zzqrenewal')),
      'the withheld note became an entry',
    );

    // The author's surrounding prose is untouched.
    assert.ok(entry.markdown.includes('Bare wikilink'), "the author's prose was deleted");
    assert.ok(entry.markdown.includes('here.'), "the author's prose was truncated");
  });
});

test('every spelling of a withheld target renders as one live link, label intact', async () => {
  // **Replaces "an unpublished target path does not enter the body, even
  // undisplayed", which held the reduction the owner reversed on 2026-08-17.**
  // What that gate protected: the withheld note's *directory* never reached the
  // body, in any of the nine spellings below — so a reader could learn that a
  // note named `secret plan` existed and not where in the author's tree it sat.
  // Every one of its assertions is now false, and none is recoverable in a
  // weaker form: `!markdown.includes('drafts')` has no weaker version that still
  // says something.
  //
  // **The nine spellings are kept, and they are the reason this is a rewrite
  // rather than a deletion.** Each was added because a mutation removing its
  // handling stayed green — the `/`-anchored label, the percent-encoded one, the
  // label that equals its own target. Those are the spellings a rule about
  // withheld links has to be exercised over whichever direction the rule runs,
  // and they are asserted here as exact output so a partial rewrite of any one
  // of them is visible rather than absorbed.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 'drafts/secret plan.md', slug: undefined },
  ];
  const run = (body: string) =>
    resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher());

  // Exact output for every form, rather than a substring test. A substring test
  // ("the path is present") would be green on a rewrite that emitted the path
  // *and* mangled the anchor around it, which is precisely the failure mode of
  // an edit made to the label region.
  for (const [body, expected] of [
    ['A [[drafts/secret plan]] end', 'A [drafts/secret plan](/private/) end'],
    ['B ![[drafts/secret plan]] end', 'B [drafts/secret plan](/private/) end'],
    // The subpath survives *in the label* and points nowhere new: `/private/` is
    // one page with no heading of the withheld note on it. It is part of what
    // the author wrote, so removing it would be an edit to their prose.
    ['C [[drafts/secret plan#Some Heading]] end', 'C [drafts/secret plan#Some Heading](/private/) end'],
    ['D [[/drafts/secret plan]] end', 'D [/drafts/secret plan](/private/) end'],
    // The label that equals its own target, which is the spelling that leaked
    // past the first syntax-based rule and is now simply the ordinary case.
    [
      'E [[drafts/secret plan|drafts/secret plan]] end',
      'E [drafts/secret plan](/private/) end',
    ],
    ['F [drafts/secret plan](drafts/secret%20plan.md) end', 'F [drafts/secret plan](/private/) end'],
    // A label the author wrote that is *not* the path: untouched, which is what
    // proves the label is carried through rather than reconstructed from the
    // target. This is the one row whose expected value is the same under both
    // rules, and it is kept for that reason.
    ['G [see notes/the draft](drafts/secret%20plan.md) end', 'G [see notes/the draft](/private/) end'],
    [
      'H [[/drafts/secret plan|/drafts/secret plan]] end',
      'H [/drafts/secret plan](/private/) end',
    ],
    [
      'I [drafts/secret%20plan.md](drafts/secret%20plan.md) end',
      'I [drafts/secret%20plan.md](/private/) end',
    ],
  ] as const) {
    assert.equal((await run(body)).markdown, expected, `${body} did not render as one live withheld link`);
  }

  // And the destination is the constant the site reserves, not a literal spelled
  // twice. Without this the rows above would pin `/private/` as a string and a
  // rename of the route would leave nine green rows describing a page that no
  // longer exists.
  assert.ok(
    (await run('J [[drafts/secret plan]] end')).markdown.includes(`](${WITHHELD_ROUTE})`),
    'the withheld link does not point at the route the site reserves for it',
  );
});

test('a withheld node inside a reference link does not open an anchor inside one', async () => {
  // **The defect this exists for was shipped and found by review.** The nesting
  // set was filled by testing `node.type === 'link' || node.type === 'image'` —
  // the two types this walk *rewrites* — and mdast's reference-style link is
  // neither. So `[![build](badge.png)][ci]`, the badge idiom half of every
  // README uses, had its withheld image marked unnested, took the live branch,
  // and emitted an anchor inside a link. Measured through the shipped renderer:
  //
  //     <p>Badge: [<a href="/private/">build</a>]<a href="https://ci.example/">ci</a></p>
  //
  // — the outer reference link destroyed, a stray bracket in the prose, and its
  // label `ci` rendered as the anchor text. It is also the only way the withheld
  // rule could change a link that is *not* withheld.
  //
  // **Mutation watched fail:** removing `'linkReference'` from `CONTAINS_LINK`
  // in `scripts/resolve-links.ts` restores exactly the output above and turns
  // the first row red.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 'other.md', slug: 'other' },
    { path: 'assets/badge.png', slug: undefined },
    { path: 'drafts/secret.md', slug: undefined },
  ];
  const run = async (body: string) =>
    (await resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher())).markdown;

  const definition = '\n\n[ci]: https://ci.example/\n';
  for (const [body, expected, what] of [
    // The two withheld-inside-reference shapes. Each degrades to its own label
    // as text, which is what a node that may not open an anchor does.
    [
      `Badge: [![build](assets/badge.png)][ci]${definition}`,
      `Badge: [![build](/_assets/${'c'.repeat(64)}-badge.png)][ci]${definition}`,
      'an image inside a reference link publishes, and the reference link is untouched',
    ],
    // **Not nesting, and it is here because it looks like it.**
    // `[[[drafts/secret]]][ci]` reads as a wikilink *beside* a reference link
    // rather than inside one — measured on the parse tree: `link`, `text`,
    // `linkReference` as three siblings of one paragraph. So the wikilink is
    // unnested and correctly becomes an anchor, and the brackets around it are
    // the author's own text. Written down because the first version of this row
    // asserted the nested outcome, went red, and the tree is what settled it:
    // a shape that looks nested in the source is not necessarily nested in the
    // tree, and only the tree decides this branch.
    [
      `See [[[drafts/secret]]][ci]${definition}`,
      `See [[drafts/secret](${WITHHELD_ROUTE})][ci]${definition}`,
      'a withheld wikilink beside a reference link',
    ],
    // And the reference link itself is untouched in every case, withheld
    // content or not — the property the defect broke.
    [
      `A [text][ci] end${definition}`,
      `A [text][ci] end${definition}`,
      'an ordinary reference link',
    ],
    [
      `B [![ok](https://img.example/x)][ci] end${definition}`,
      `B [![ok](https://img.example/x)][ci] end${definition}`,
      'a reference link wrapping an external image',
    ],
  ] as const) {
    assert.equal(await run(body), expected, `${what} was rewritten wrongly`);
  }

  // Non-vacuity: the same image *outside* a reference link publishes too, so the
  // row above is a statement about the reference form rather than about a build
  // that stopped publishing images.
  assert.equal(
    await run('C ![build](assets/badge.png) end'),
    `C ![build](/_assets/${'c'.repeat(64)}-badge.png) end`,
    'the unnested form did not publish, so the row above proves nothing about the reference form',
  );
});

test('a withheld link with no label of its own still has an accessible name', async () => {
  // `[](note.md)` carries no label at all. Under the rule this replaced it
  // degraded to nothing and the shape did not exist; now it is an anchor, and an
  // anchor with no text is announced by a screen reader as its URL. Measured
  // before the fallback: `<a href="/private/"></a>`.
  //
  // **`![](chart.png)` used to be the second row and is gone with Goal 0009.** An
  // image is no longer a link: it publishes, and its empty label is the
  // `alt=""` the renderer writes for a decorative image — which is the correct
  // accessible treatment for an image, not the unnamed-anchor defect this row is
  // about.
  //
  // A withheld target has no slug — there is no published note — so the fallback
  // is what the destination says about itself.
  //
  // **Mutation watched fail:** dropping the third argument from the `rewrite`
  // call in the `unpublished` branch of `scripts/resolve-links.ts` turns the row
  // red with an empty label.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 'drafts/secret.md', slug: undefined },
  ];
  const run = async (body: string) =>
    (await resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher())).markdown;

  assert.equal(
    await run('[](drafts/secret.md) end'),
    `[${WITHHELD_LINK_TEXT}](${WITHHELD_ROUTE}) end`,
    'an unlabelled withheld link produced an anchor with no accessible name',
  );

  // And a label the author *did* write is never replaced by the fallback, which
  // is what stops this from being "always use the fixed text".
  assert.equal(
    await run('[their words](drafts/secret.md) end'),
    `[their words](${WITHHELD_ROUTE}) end`,
    "the author's own label was replaced by the fallback",
  );
});

test('the title and the excerpt carry a link\'s text, never its syntax', async () => {
  // Both fields are read as **plain text** — the excerpt lands verbatim in
  // the snapshot, `rss.xml`, and every `<meta name="description">`, and
  // the title in `<title>` and `og:title`. Neither goes through the Markdown
  // pipeline, and both are derived from the *rewritten* body, where every
  // internal link is already `[label](/route/)`. Measured before the fix, on a
  // corpus with one ordinary link in a heading and one in a paragraph:
  //
  //     <title>See [beta](/beta/) now · Notes</title>
  //     <meta name="description" content="See [beta](/beta/) for the numbers.">
  //
  // This is the same defect `aab694b` fixed for code spans, in the same
  // function; that fix stripped backticks and stopped.
  //
  // **Asserted over a corpus carrying every link form**, not one: the shapes
  // that break a naive strip are the ones a single-link fixture cannot contain —
  // a badge (a link whose label is an image, so one pass leaves the outer
  // construct), an escaped bracket in a label, and a reference link, which must
  // survive untouched because nothing here resolves one.
  //
  // **Mutation watched fail:** rendering a `link` node as its written source in
  // `scripts/markdown-plain.ts` turns the excerpt row red with `[beta](/beta/)`;
  // the same change in `inlineSegments` turns the title row red.
  await scratch('exc-syntax-', async (root) => {
    put(root, 'beta.md', '# Beta\n\nplain prose\n');
    put(root, 'drafts/secret.md', '---\npublish: false\n---\n\n# S\n\nhidden\n');
    // Real PNG bytes: Goal 0009 refuses a file whose bytes are not an image, and
    // this fixture has to *publish* the image for the excerpt row to be a
    // statement about stripping a published image's syntax.
    mkdirSync(join(root, 'assets'), { recursive: true });
    writeFileSync(join(root, 'assets/logo.png'), PNG_SECOND);
    put(
      root,
      'hub.md',
      [
        '# See [beta](beta.md) now',
        '',
        'See [[beta]], [[drafts/secret]] too, and ![alt](assets/logo.png).',
        'A badge [![logo](assets/logo.png)](beta.md) and a bracket [[beta|has ] bracket]].',
        'A ref [text][ci] and a bare https://example.invalid/p stay.',
        '',
        '[ci]: https://example.invalid/',
      ].join('\n'),
    );

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const hub = discovery.entries.find((entry) => entry.slug === 'hub')!;

    // The title, whose link is in the heading itself.
    assert.equal(hub.title, 'See beta now');

    // The excerpt, every form at once. Written as one expected string rather
    // than a set of `includes` checks: a substring test cannot see a construct
    // that was half-stripped, which is the failure mode of the badge.
    //
    // The corpus is kept under the projection's 200-character cap on purpose.
    // An earlier draft ran to 207 and the tail — the reference link, the one
    // form that must survive untouched — was replaced by an ellipsis, so the
    // gate would have measured truncation while claiming to measure stripping.
    //
    // **The bracket row was a known-broken output and is now repaired.** A
    // wikilink whose display half contains `]` was a producer defect for as long
    // as the split rewrite existed: the decoded-text serialiser escaped it in the whole-span
    // rewrite, and the split rewrite — the one a node with a label span takes —
    // copied the label's own bytes through unescaped. Measured on `2405cb2` and
    // still live at `ebd53ff`, `[[beta|has ] bracket]]` became
    // `[has ] bracket](/beta/)`, which is not link syntax and rendered as
    // literal text, so there was nothing here for a stripper to strip.
    //
    // `escapeLabelEdits` in `scripts/resolve-links.ts` closes it, and this row
    // is what changed: the body now carries `[has \] bracket](/beta/)`, a real
    // link, so the excerpt strips it to its text like every other form.
    assert.equal(
      hub.excerpt,
      'See beta, drafts/secret too, and alt. ' +
        'A badge logo and a bracket has ] bracket. ' +
        'A ref [text][ci] and a bare https://example.invalid/p stay. ' +
        '[ci]: https://example.invalid/',
    );
    // Under the cap, so the row above is a statement about stripping rather
    // than about the ellipsis.
    assert.ok(!hub.excerpt.endsWith('…'), 'the fixture crossed the 200-character cap');

    // Non-vacuity: the *body* still carries the syntax, so the two rows above
    // are a statement about these two fields rather than about a build that
    // stopped rewriting links at all.
    assert.ok(
      hub.markdown.includes('[beta](/beta/)'),
      `the rewritten body carries no link syntax, so stripping it proves nothing: ${hub.markdown}`,
    );
    // And the withheld path is still in both, which is the 2026-08-17 decision:
    // this strips *syntax*, never the author's words.
    assert.ok(hub.excerpt.includes('drafts/secret'), 'the withheld path was stripped from the excerpt');
  });

  // The escaped form, which the corpus above cannot reach: only the whole-span
  // rewrite escapes a bracket, and that path is taken by a node with no label
  // span — an image embed. Without this the `\]` branch of the strip is
  // unasserted, and a mutation deleting it stays green.
  await scratch('exc-escaped-', async (root) => {
    put(root, 'beta.md', '# Beta\n\nprose\n');
    put(root, 'hub.md', '# Hub\n\nAn embed ![[beta|has ] bracket]] here.\n');

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const hub = discovery.entries.find((entry) => entry.slug === 'hub')!;

    // The traversal wrote `[has \] bracket](/beta/)`; the reader gets the
    // bracket, not the backslash.
    assert.ok(
      hub.markdown.includes('[has \\] bracket](/beta/)'),
      `the fixture did not reach the escaping path, so the row below proves nothing: ${hub.markdown}`,
    );
    assert.equal(hub.excerpt, 'An embed has ] bracket here.');
  });
});

test('a bracket in a label cannot truncate the link it lands in', async () => {
  // Text moved from one construct into another has to be re-escaped for the one
  // it lands in. A wikilink's display half and an image's `alt` are not
  // link-label syntax, so a `[` or `]` inside either is ordinary text there and
  // a delimiter here. Measured before the decoded-text serialiser existed — the anchor ended
  // at the author's bracket and the rest became prose:
  //
  //     ![[t|before ] after]]  ->  [before ] after](/t/)
  //
  // **Both rewrite paths, because for a year only one of them escaped.** A node
  // the parser gives a label span — an ordinary wikilink — is rewritten as two
  // edits *around* its label so a nested node can write into the middle, and
  // that path copied the label's bytes through untouched. A node with no label
  // span — an image embed — is replaced whole and went through the decoded-text serialiser.
  // The two rows below are the same input in the two syntaxes, and the first
  // was the defect: measured at `ebd53ff`, `[[t|has ] bracket]]` produced
  // `[has ] bracket](/t/)` — no anchor at all — and `[[t|has [ bracket]]`
  // produced an anchor whose text was ` bracket`, silently losing half the
  // author's words.
  //
  // Asserted through the *renderer* as well as on the Markdown, because the
  // escape is only correct if it disappears again: a reader must see the
  // bracket, not a backslash.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 't.md', slug: 't' },
    // Published, so the nested-node rows below carry a node that is actually
    // rewritten. With it absent the image degrades to its alt text and the row
    // would measure degradation rather than the escape stepping around a span.
    { path: 'a.md', slug: 'a' },
  ];
  const run = async (body: string) =>
    (await resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher())).markdown;

  for (const [syntax, spell] of [
    ['wikilink, the split rewrite', (label: string) => `[[t|${label}]]`],
    ['embed, the whole-span rewrite', (label: string) => `![[t|${label}]]`],
  ] as const) {
    assert.equal(await run(spell('has ] bracket')), '[has \\] bracket](/t/)', syntax);
    assert.equal(await run(spell('has [ bracket')), '[has \\[ bracket](/t/)', syntax);
    assert.equal(await run(spell('has [x] bracket')), '[has \\[x\\] bracket](/t/)', syntax);
    // A label with no bracket gains no backslash, so the escape is not applied
    // indiscriminately — the constraint that an ordinary label must not change.
    assert.equal(await run(spell('plain label')), '[plain label](/t/)', syntax);
  }

  // **For the source-byte path the set is `[` and `]` and nothing else, and
  // that is measured rather than assumed.** The split rewrite copies the label's
  // own bytes and escapes only a bracket the author did not already escape; the
  // parser closes a label at its `]` before a destination begins, so a paren
  // cannot truncate one, and a lone backslash before ordinary text is literal.
  // A gate over the two that break would pass just as well if the escape were
  // widened to all six, which is why these must *not* change on that path.
  //
  // A backtick is the one input where the two paths disagree, and the reason is
  // the parser rather than the escape: the split path keeps the author's source
  // bytes, so a lone backtick stays byte-identical; the whole-span path re-emits
  // a decoded `alt`, where two raw backticks would form a code span and lose
  // their contents. The serialiser therefore escapes every backtick there, and
  // the embed row asserts the escape is present while the wikilink row asserts
  // the source-byte path is untouched.
  for (const label of ['has ( paren', 'has ) paren']) {
    assert.equal(await run(`[[t|${label}]]`), `[${label}](/t/)`, 'an ordinary label was escaped');
    assert.equal(await run(`![[t|${label}]]`), `[${label}](/t/)`, 'an ordinary label was escaped');
  }
  // A backslash differs by path. The source-byte split path copies the author's
  // one backslash through; the decoded whole-span path re-serialises it as two,
  // because a decoded backslash is data and `\\` is the only spelling that
  // decodes back to one. Both render `has \ backslash`.
  assert.equal(await run('[[t|has \\ backslash]]'), '[has \\ backslash](/t/)', 'the source-byte path changed a single backslash');
  assert.equal(await run('![[t|has \\ backslash]]'), '[has \\\\ backslash](/t/)', 'the decoded path did not double a backslash');
  assert.equal(await run('[[t|has ` backtick]]'), '[has ` backtick](/t/)', 'the source-byte path escaped a backtick');
  assert.equal(await run('![[t|has ` backtick]]'), '[has \\` backtick](/t/)', 'the decoded path did not escape a backtick');

  // **The invariant that actually matters on the source-byte path: a label with
  // no bracket comes out byte-identical to what the author wrote.** The
  // character rows above check the individual bytes; this checks the property,
  // and it is the one two successive versions of this fix violated in ways no
  // bracket-shaped gate could see. A decoded whole-span label cannot share it —
  // a lone backslash is data there and must be re-emitted as `\\` — so its
  // equivalent guarantee is the reparse property gated in
  // `tests/reference-links.test.ts`, not byte identity. Each row below was a
  // real regression, found by review:
  //
  // - a label ending in a backslash had its escape re-emitted raw, so the
  //   backslash escaped the label's own `]` and the link vanished entirely;
  // - `[the \*star\* file](t.md)` lost the author's escapes and rendered
  //   `the <em>star</em> file` — emphasis the author had deliberately suppressed;
  // - `&lt;img src="…"&gt;`, written by an author as *displayed text*, was
  //   decoded into a live `<img>` and shipped a third-party request out of a
  //   build whose subject is not making requests nobody asked for.
  //
  // All three came from escaping the parser's decoded `value` rather than the
  // source bytes: the predicate was "did the parser decode anything", which is a
  // far larger set than "does this need escaping".
  for (const label of [
    'the \\*star\\* file',
    'snake\\_case name',
    'label &lt;img src="https://tracker.invalid/p.gif"&gt; here',
    'a &amp; b',
    'a &#93; b',
    'plain label',
  ]) {
    assert.equal(await run(`[[t|${label}]]`), `[${label}](/t/)`, 'a bracket-free label was rewritten');
    assert.equal(await run(`[${label}](t.md)`), `[${label}](/t/)`, 'a bracket-free label was rewritten');
  }

  // **A trailing backslash, both spellings, because they differ.** One `\`
  // escapes the construct's own closing delimiter, so the parser hands back
  // prose and this module never sees a node — on base too. Two is an escaped
  // backslash: the link forms, the label ends with a literal `\`, and it must
  // come through untouched. The second is where the regression lived — escaping
  // the parser's decoded `value` re-emitted it as one raw backslash, which then
  // escaped the label's own `]` and the anchor vanished.
  assert.equal(await run('[[t|ends with \\]]'), '[[t|ends with \\]]', 'one backslash should not form a link');
  assert.equal(await run('[[t|ends with \\\\]]'), '[ends with \\\\](/t/)', 'a literal backslash was rewritten');
  assert.equal(await run('[ends with \\\\](t.md)'), '[ends with \\\\](/t/)', 'a literal backslash was rewritten');

  // The same property through the renderer, because two of those three
  // regressions were invisible in the Markdown and only showed as HTML: what
  // reached the reader was emphasis, or a request.
  // (Asserted in the rendering gate below.)

  // **The two paths differ on inline code, and it is the parser rather than the
  // escape.** A wikilink's label is parsed as inline content, so its backticks
  // reach this module as an `inlineCode` node and survive in the source bytes;
  // an embed's label becomes an image `alt`, which is plain text, so the parser
  // has already resolved the span and the backticks are gone before anything
  // here runs. Measured at `ebd53ff` and unchanged by this fix — asserted so a
  // later change to the escape cannot quietly move either one.
  assert.equal(await run('[[t|has (parens) and `code`]]'), '[has (parens) and `code`](/t/)');
  assert.equal(await run('![[t|has (parens) and `code`]]'), '[has (parens) and code](/t/)');

  // A `]` inside inline code cannot close a label, so escaping there would put
  // a visible backslash inside code the author wrote.
  assert.equal(await run('[[t|code `has ] bracket` here]]'), '[code `has ] bracket` here](/t/)');

  // **An author who escaped it correctly must not be escaped again.** The
  // parser resolves `\]` before this module sees it, so the node's `value` is
  // `has ] pre-escaped` while its source bytes still carry the backslash. A
  // first version of the fix escaped the *bytes*, producing `\\]` — a literal
  // backslash followed by an unescaped delimiter, which renders as a backslash
  // and then closes the label. That is worse than the defect, because the input
  // was already right. Both spellings must normalise to one output.
  assert.equal(await run('[[t|has \\] pre-escaped]]'), '[has \\] pre-escaped](/t/)');
  assert.equal(await run('![[t|has \\] pre-escaped]]'), '[has \\] pre-escaped](/t/)');

  // **An `unresolved` link degrades to plain text, where a bracket is not
  // syntax.** Escaping there would ship the author a visible backslash in
  // ordinary prose, so the escape is scoped to the branch that opens an anchor.
  assert.equal(await run('[[gone|has ] bracket]]'), 'has ] bracket');

  // **A nested node's own region is left alone.** An `![[embed]]` inside a
  // wikilink label is an image node whose span is where its own rewrite writes;
  // an escape reaching into it would be two edits over one span, which
  // `applyEdits` refuses with a build failure. The text *beside* it still
  // escapes, in both directions around the nested node.
  assert.equal(
    await run('[[t|a ] bracket ![logo](assets/diagram.png) here]]'),
    `[a \\] bracket ![logo](${DIAGRAM_URL}) here](/t/)`,
  );
  // **Only a wikilink can reach that shape, and it is worth saying why.** A
  // Markdown link's label cannot hold an unescaped `]` — the parser closes the
  // label there, so `[a ] bracket ![x](a.md) here](t.md)` is read as prose plus
  // a standalone image and never becomes an outer link at all. A wikilink label
  // closes at `]]`, so it is the one construct that arrives here carrying both a
  // nested node and a bracket. Measured; an earlier version of this row used the
  // Markdown spelling and was asserting a parse rather than an escape.
  assert.equal(
    await run('[a ] bracket ![logo](assets/diagram.png) here](t.md)'),
    `[a ] bracket ![logo](${DIAGRAM_URL}) here](t.md)`,
  );
});

test('an escaped bracket renders as one anchor, with the bracket in its text', async () => {
  // The other half of the escape, and the half that matters to a reader: the
  // backslash must disappear again. Asserted through the shipped renderer
  // rather than by inspecting Markdown, because "correctly escaped" is a claim
  // about what the next stage does with it — and the escape would be worse than
  // the defect if it shipped a visible backslash.
  //
  // **Every row is checked for anchor *count* as well as text**, because the
  // defect's signature is a link that silently stops being one: measured at
  // `ebd53ff`, `[[t|has ] bracket]]` rendered zero anchors and the whole
  // construct became literal prose. A gate asserting only "the text is there"
  // passes on that, since the text is indeed there — as prose.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: 't.md', slug: 't' },
  ];
  const run = async (body: string) =>
    (await resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher())).markdown;

  for (const [what, body, expected] of [
    ['a wikilink, right bracket', 'See [[t|has ] bracket]] here.', 'has ] bracket'],
    ['a wikilink, left bracket', 'See [[t|has [ bracket]] here.', 'has [ bracket'],
    ['a wikilink, both', 'See [[t|has [x] bracket]] here.', 'has [x] bracket'],
    ['an embed, right bracket', 'See ![[t|has ] bracket]] here.', 'has ] bracket'],
    ['an author escape', 'See [[t|has \\] pre-escaped]] here.', 'has ] pre-escaped'],
  ] as const) {
    const { html } = await renderMarkdown(await run(body));
    const anchors = html.match(/<a\b/g) ?? [];
    assert.equal(anchors.length, 1, `${what}: rendered ${anchors.length} anchors, not one: ${html}`);
    assert.match(html, new RegExp(`<a href="/t/">${expected.replaceAll(/[[\]]/g, '\\$&')}</a>`), what);
    assert.ok(!html.includes('\\'), `${what}: a backslash reached the reader: ${html}`);
  }

  // **What a bracket-free label renders as, which is where two regressions
  // showed and the Markdown did not.** Escaping the parser's decoded `value`
  // left these byte-plausible and reader-wrong: the first rendered emphasis the
  // author had escaped away, and the second turned text into a live request to a
  // third party. `!html.includes('\\')` cannot catch either, because both
  // *remove* backslashes.
  for (const [what, body, expected] of [
    ['an escaped asterisk stays literal', '[the \\*star\\* file](t.md)', 'the *star* file'],
    ['an escaped underscore stays literal', '[[t|a \\_b\\_ c]]', 'a _b_ c'],
    ['a trailing backslash keeps its link', '[[t|ends with \\\\]]', 'ends with \\'],
  ] as const) {
    const { html } = await renderMarkdown(await run(body));
    const anchors = html.match(/<a\b/g) ?? [];
    assert.equal(anchors.length, 1, `${what}: rendered ${anchors.length} anchors, not one: ${html}`);
    assert.ok(!/<em>|<strong>/.test(html), `${what}: an escaped marker became emphasis: ${html}`);
    assert.match(html, new RegExp(`<a href="/t/">${expected.replaceAll(/[*\\]/g, '\\$&')}</a>`), what);
  }

  // **An entity an author wrote as text stays text.** This is the one with a
  // consequence beyond appearance: `&lt;img src="…"&gt;` decoded into the body
  // becomes a real element, and the sanitizer allows a remote `<img>` — so a
  // build whose subject is not making requests nobody asked for would have
  // issued one. Asserted on the *absence of a live element*, not on the entity
  // spelling, because a renderer is free to re-encode.
  const entity = await renderMarkdown(
    await run('[label &lt;img src="https://tracker.invalid/p.gif"&gt; here](t.md)'),
  );
  assert.ok(!/<img\b/.test(entity.html), `an entity became a live element: ${entity.html}`);
  // The URL is *present* either way — it is the author's own text — so the
  // discriminator is whether it sits in an attribute the browser will fetch.
  // Measured on the regression: `<img src="https://tracker.invalid/p.gif" alt=""
  // />`. Now it survives only inside the escaped `&lt;…&gt;` the author typed,
  // which is why this asserts on the *element*, not on the URL: `src=` appears
  // in the anchor's own text in both cases and cannot discriminate.
  assert.match(entity.html, /&lt;img/, 'the author’s own text was dropped rather than kept inert');

  // **A trailing backslash through the renderer.** The escaped-backslash form
  // makes a link whose text ends in one literal `\`; the regression made it make
  // no link at all.
  const trailing = await renderMarkdown(await run('[[t|ends with \\\\]]'));
  assert.equal((trailing.html.match(/<a\b/g) ?? []).length, 1, trailing.html);
  assert.match(trailing.html, /<a href="\/t\/">ends with \\<\/a>/);

  // **A bracket inside an autolink is the nested node's own business.** A GFM
  // autolink is a `link` node *inside* the label's children, so an escape
  // reaching into it splices a backslash into somebody's URL: measured without
  // the nested guard, `href="https://x.invalid/p%5C%5Dq"`. With it, the URL
  // percent-encodes the bracket and nothing else, and the text beside it still
  // escapes.
  const autolink = await renderMarkdown(await run('[[t|a ] b <https://x.invalid/p]q> c]]'));
  assert.match(autolink.html, /href="https:\/\/x\.invalid\/p%5Dq"/);
  assert.ok(!autolink.html.includes('%5C'), `a backslash reached the URL: ${autolink.html}`);
});

test('a withheld link with a bracket in its label is still one anchor', async () => {
  // The 2026-08-17 reversal routes a withheld target through the same
  // live-anchor rewrite as a published one, so the label-escape defect surfaces
  // there too — and a withheld link is the case where a *silently broken* one
  // matters most, because the reader gets the author's private path as prose
  // with no anchor and no indication anything went wrong.
  //
  // Measured at `ebd53ff`: `[[drafts/secret|has ] bracket]]` produced
  // `[has ] bracket](/private/)` and rendered zero anchors.
  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    // No slug: present in the corpus, withheld from publication.
    { path: 'drafts/secret.md', slug: undefined },
  ];
  const run = (body: string) =>
    resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher());

  for (const [what, body, expected] of [
    ['a bracket in the label', 'See [[drafts/secret|has ] bracket]] here.', 'has ] bracket'],
    ['an open bracket', 'See [[drafts/secret|has [ bracket]] here.', 'has [ bracket'],
    ['no label at all', 'See [[drafts/secret]] here.', 'drafts/secret'],
  ] as const) {
    const result = await run(body);
    const { html } = await renderMarkdown(result.markdown);
    const anchors = html.match(/<a\b/g) ?? [];
    assert.equal(anchors.length, 1, `${what}: rendered ${anchors.length} anchors, not one: ${html}`);
    assert.match(
      html,
      new RegExp(`<a href="/private/">${expected.replaceAll(/[[\]]/g, '\\$&')}</a>`),
      what,
    );
    assert.ok(!html.includes('\\'), `${what}: a backslash reached the reader: ${html}`);
    // Non-vacuity: the target really was withheld rather than merely missing,
    // or these rows would be measuring the `unresolved` branch — which degrades
    // to text and would render zero anchors for a different reason.
    assert.equal(result.findings[0]?.outcome, 'unpublished', what);
  }
});

test('an NFC link finds an NFD filename in every segment, not only the last', async () => {
  // Obsidian normalises the link text and not the filename; this normalises
  // both, so the answer does not depend on which machine checked the repository
  // out. Measured when only the *key* was normalised: the single-segment form
  // resolved and every multi-segment form did not — which is the same
  // macOS-versus-Linux divergence the normalisation exists to remove, surviving
  // in the shape a real vault uses most.
  const nfc = 'café'; // precomposed
  const nfd = 'café'; // decomposed
  assert.notEqual(nfc, nfd, 'the two spellings are one string, so this gate proves nothing');

  const corpus: readonly CorpusFile[] = [
    { path: 'src.md', slug: 'src' },
    { path: `${nfd}/note.md`, slug: 'cafe-note' },
    { path: `dir/${nfd}.md`, slug: 'dir-cafe' },
  ];
  const run = (body: string) =>
    resolveLinksIn(body, 'src.md', indexCorpus(corpus), 'src', (slug) => `/${slug}/`, virtualPublisher());

  // A normalised directory segment, which the basename key never sees.
  assert.equal((await run(`A [[${nfc}/note]] end`)).markdown, 'A [café/note](/cafe-note/) end');
  // …and a normalised basename in a multi-segment path.
  assert.equal((await run(`B [[dir/${nfc}]] end`)).markdown, 'B [dir/café](/dir-cafe/) end');
});

test('resolving one discovery twice is refused rather than silently corrupting it', async () => {
  // Rewriting is not idempotent and cannot be — the output syntax is the input
  // syntax. Measured before the guard: a second pass read its own `[b](/b/)` as
  // a new link, resolved it to nothing, degraded it to the bare text `b`,
  // emptied `outgoing` and `backlinks`, and emitted a spurious `unresolved`
  // finding. All of it silent, and all of it in the artifact.
  await scratch('tk27-twice-', async (root) => {
    put(root, 'a.md', '# A\n\nSee [[b]].\n');
    put(root, 'b.md', '# B\n\nprose\n');

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const after = discovery.entries.find((entry) => entry.slug === 'a')!.markdown;

    const refusal = await resolveCorpusLinks(discovery).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    assert.ok(refusal, 'a second resolution pass was accepted');
    assert.match(refusal.message, /ran twice over one discovery/);
    // A plain `Error`, not a `BuildFailure`: the closed failure-code set is for
    // faults a user's repository can cause and a user can fix, and calling this
    // twice is neither.
    assert.equal(refusal.name, 'Error');

    // And it refused *before* touching anything, so the corpus still holds the
    // first pass's result rather than a half-applied second one.
    assert.equal(discovery.entries.find((entry) => entry.slug === 'a')!.markdown, after);
    assert.deepEqual(discovery.entries.find((entry) => entry.slug === 'a')!.outgoing, ['b']);
  });
});

test('a wikilink in prose cannot survive into the rendered page', async () => {
  // **The producer half of the residue scan's code-region exemption.**
  // `scripts/scan-residue.ts` exempts `[[` inside `<code>` and `<pre>`, and
  // that exemption is safe only because a note body cannot get a `[[` into
  // prose in the first place. It is worth stating why the obvious tightening is
  // wrong: `sanitize-html` allows `code` as a raw tag, so a body *can* wrap its
  // own prose in one — but requiring `class="language-…"` to exclude that
  // breaks inline code, which renders as a bare `<code>[[syntax]]</code>` with
  // no class, and documenting the syntax inline is as legitimate as a fence.
  //
  // So the exemption rests on this: the traversal parses with `wikilinks: true`
  // and every `[[…]]` in prose is a link node, resolved and degraded. A body
  // that opens a raw `<code>` tag around one gets the degraded text inside its
  // own tag, not a live marker. Asserted end to end, because a claim about what
  // reaches `dist/` is only worth what the whole chain does.
  await scratch('tk27-prose-', async (root) => {
    put(root, 'other.md', '# Other\n\nprose\n');
    put(
      root,
      'src.md',
      [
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
    );
    put(root, 'resolvable.md', '# Resolvable\n\nprose\n');

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const entry = discovery.entries.find((candidate) => candidate.slug === 'src')!;
    const { html } = await renderMarkdown(entry.markdown);

    // The fenced and inline forms survive as authored — that is the content
    // this whole exemption exists to allow.
    assert.match(html, /<code[^>]*>\[\[documented\]\]<\/code>/);
    assert.match(html, /<code>\[\[also documented\]\]<\/code>/);

    // And *outside* those, nothing. Asserted on the page with its code regions
    // removed, which is the same question the residue scan asks: a `[[` a
    // reader meets in prose means the degradation failed.
    const prose = html.replace(/<(pre|code)(\s[^>]*)?>[\s\S]*?<\/\1>/gi, '');
    assert.ok(
      !prose.includes('[['),
      `a wikilink survived into prose, so the residue scan's code exemption is unsound: ${prose}`,
    );
    // Non-vacuity: the stripper left real prose behind rather than blanking the
    // page. Deliberately not asserting on the text *after* the raw `<code>` —
    // the sanitizer closes that tag at the end of the paragraph, so the words
    // following it are genuinely inside a code element. That is the sanitizer's
    // behaviour and not this ticket's, and it is also why the exemption cannot
    // rest on where a body's own tags fall.
    assert.match(prose, /Text with a raw/);
    assert.match(prose, /<a href="\/resolvable\/">resolvable<\/a> one/);
    assert.match(prose, /missing one/);
  });
});

test('the traversal imports no package absent from the manifest', async () => {
  // The same rule `tests/discovery.test.ts` holds over the producer, applied to
  // the module that actually pulls the parser in. pnpm's symlinked
  // `node_modules` makes this a real failure mode: a module importing a
  // transitive dependency resolves here and fails in a consumer's install.
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { dependencies: Record<string, string> };

  const files = [
    fileURLToPath(new URL('../scripts/resolve-links.ts', import.meta.url)),
    fileURLToPath(new URL('../src/lib/markdown-span-edits.ts', import.meta.url)),
  ];
  const imports: string[] = [];
  let resolveLinksRuntimeImportsSatteri = false;

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const isResolveLinks = file === files[0];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        if (!specifier.startsWith('.') && !specifier.startsWith('node:')) {
          imports.push(specifier);
          const isTypeOnly = node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
          if (isResolveLinks && !isTypeOnly && specifier === 'satteri') {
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

  assert.ok(
    resolveLinksRuntimeImportsSatteri,
    'scripts/resolve-links.ts no longer has a runtime import of satteri',
  );
  for (const specifier of imports) {
    assert.ok(
      specifier in manifest.dependencies,
      `${specifier} is imported but is not a direct dependency`,
    );
  }
});

test('the walk itself loads without a parser, which the cross-platform gate needs', async () => {
  // `satteri`'s parser is a native binding installed per platform — a win32
  // install carries `@bruits/satteri-win32-x64-msvc` and nothing else. TK-26's
  // cross-platform gate loads `markdown-to-artifact.ts` under WSL to compare
  // the two walks against the same bytes, and a static import of the traversal
  // made that load throw `Cannot find native binding` before discovery ran —
  // turning a green gate red on a property this ticket does not touch.
  //
  // Asserted on the producer's source rather than by loading it, because the
  // failure is a *static* import and a successful load here proves nothing
  // about a platform whose binding is absent.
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
    const text = readFileSync(file, 'utf8');
    const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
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
            assert.ok(
              !Object.hasOwn(forbiddenFiles, resolved),
              `${file} statically imports ${target}, so loading discovery needs a native binding`,
            );
            if (existsSync(resolved)) pending.push(resolved);
          } else if (!target.startsWith('node:')) {
            const pkg = target.startsWith('@') ? target.split('/').slice(0, 2).join('/') : target.split('/')[0]!;
            assert.ok(
              !Object.hasOwn(forbiddenPackages, pkg),
              `${file} statically imports native package ${target}, so loading discovery fails cross-platform`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }

  // Non-vacuity: confirm the closure actually walked the split helper modules.
  assert.ok(
    visited.has(fileURLToPath(new URL('../scripts/artifact-media.ts', import.meta.url))),
    'the static import closure did not reach scripts/artifact-media.ts',
  );
  assert.ok(
    visited.has(fileURLToPath(new URL('../scripts/markdown-frontmatter.ts', import.meta.url))),
    'the static import closure did not reach scripts/markdown-frontmatter.ts',
  );
  const source = readFileSync(entry, 'utf8');
  assert.match(
    source,
    /await import\('\.\/resolve-links\.ts'\)/,
    'the traversal is no longer loaded dynamically, so this gate measures nothing',
  );
});

test('the title and the excerpt carry no TeX, on every surface that serves them', async () => {
  // **Three surfaces, and a gate on one of them would have passed.** An excerpt
  // is plain text in the snapshot, in `rss.xml`, and in every page's
  // `<meta name="description">`; a title reaches `<title>` and `og:title`.
  // Measured on `cabcc6a`, one note containing `$$\frac{a}{b} = \sqrt{c}$$`:
  // all three carried the TeX verbatim, and the heading form put it in the
  // browser tab.
  //
  // Same defect class as `aab694b` (backticks) and `4cae152` (link syntax) —
  // the excerpt strip removed what it had been taught to remove and nothing
  // else, and this was the third time. The title shared it, as it shared the
  // link one. The projection now reads a parsed document (`markdown-plain.ts`)
  // instead of enumerating constructs, and the fixtures below hold the rows the
  // parser must agree with the renderer about.
  //
  // Every fixture below is a `String.raw` literal. That is not style: a shell
  // heredoc ate one backslash from each of three CSP fixtures in the previous
  // ticket and the gate passed anyway, measuring Temml's error markup instead of
  // the matrices it named. TeX is nothing but backslashes.
  await scratch('tex-excerpt-', async (root) => {
    put(root, 'inline.md', ['# The identity', '', String.raw`The identity $$\frac{a}{b} = \sqrt{c}$$ holds for all cases.`, ''].join('\n'));
    // **Two spans in one sentence, which is the ordinary shape of a maths note
    // and the shape a one-span corpus cannot measure.** A version of the seam
    // repair that looked for the expression and its trailing punctuation in one
    // match backtracked past the first closing `$$` to find one, and ate
    // everything between: measured, this line produced `The bound is.` — eight
    // words of the author's prose gone. Every fixture here carried one span, so
    // the gate was byte-identical with the offending rule deleted.
    put(root, 'two-spans.md', ['# Two', '', String.raw`The bound is $$\alpha$$ and the limit is $$\beta$$.`, ''].join('\n'));
    // No math at all, and brackets the author wrote. The same repair deleted
    // `()` and `[]` across the whole string, so a shell-recipes note lost the
    // parens from every function name in its description — a regression for
    // users with no maths in their corpus at all.
    put(root, 'brackets.md', ['# Brackets', '', 'The function main() returns zero, and the [] literal is empty.', ''].join('\n'));
    // A backticked example in a heading. The renderer reads it as code, not
    // math; the old title strip had no code-span rule, so it ate the example and
    // shipped stray backticks into `<title>`.
    put(root, 'code-heading.md', ['# Writing `$$x$$` in a note', '', 'Prose.', ''].join('\n'));
    put(root, 'block.md', ['# Block', '', 'Prose before.', '', '$$', String.raw`\frac{\partial \mathcal{L}}{\partial \theta} = 0`, '$$', '', 'Prose after.', ''].join('\n'));
    put(root, 'fenced.md', ['# Fenced', '', 'Prose before.', '', '```math', String.raw`f:\mathbb{R} \to \mathbb{C}`, '```', '', 'Prose after.', ''].join('\n'));
    put(root, 'heading.md', [String.raw`# The $$\alpha$$ theorem`, '', 'Ordinary prose here.', ''].join('\n'));
    put(root, 'prices.md', ['# Prices', '', 'It costs $5 and then $10 later.', ''].join('\n'));
    // An odd number of `$$`. The renderer pairs left to right and leaves the
    // leftover as literal text, so the page itself shows a `$$` — that is a
    // separate defect and not a licence to ship the same byte into a
    // description. Without the unpaired-delimiter removal this excerpt reads
    // `A b y$$ done.`
    put(root, 'unpaired.md', ['# Unpaired', '', String.raw`A $$x$$ b $$ c, and $$y$$ done.`, ''].join('\n'));

    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const bySlug = new Map(discovery.entries.map((entry) => [entry.slug, entry]));

    // The fixtures reached the producer intact. Without this, a mangled fixture
    // carrying no backslash at all satisfies every assertion below by having no
    // TeX to strip — which is exactly how the previous ticket's corpus passed.
    assert.match(
      bySlug.get('inline')!.markdown,
      /\\frac\{a\}\{b\}/,
      'the fixture lost its backslashes before the producer saw them, so this gate strips nothing',
    );

    // Exact strings rather than `includes` checks: a substring test cannot see a
    // construct that was half-removed, and cannot see a seam left broken.
    assert.equal(bySlug.get('inline')!.excerpt, 'The identity holds for all cases.');
    assert.equal(bySlug.get('block')!.excerpt, 'Prose before. Prose after.');
    // The fenced form was already clean — fenced code is stripped a line above —
    // so this row is what makes the two delimiter forms agree rather than a
    // second copy of the same assertion.
    assert.equal(bySlug.get('fenced')!.excerpt, 'Prose before. Prose after.');
    assert.equal(bySlug.get('heading')!.title, 'The theorem');

    // **`singleDollarTextMath: false`, verified rather than trusted.** A single
    // `$` is not a delimiter, so ordinary prices must survive untouched — a
    // stripper wider than the renderer eats an author's prose.
    assert.equal(bySlug.get('prices')!.excerpt, 'It costs $5 and then $10 later.');

    // **The prose between two spans survives**, which is what the one-span
    // corpus above cannot state. Compare against what the page shows: the
    // renderer keeps `and the limit is`, so an excerpt that dropped it would
    // disagree with the note it summarises.
    assert.equal(bySlug.get('two-spans')!.excerpt, 'The bound is and the limit is.');

    // **A note with no math keeps its brackets.** The repair may only reach text
    // it just changed; a rule ranging over the whole string cannot tell an empty
    // pair it created from one the author typed.
    assert.equal(
      bySlug.get('brackets')!.excerpt,
      'The function main() returns zero, and the [] literal is empty.',
    );

    // **A backticked `$$` in a heading is code, not math** — the renderer says
    // so, and the title must agree. Both halves matter: the example survives and
    // no backtick reaches `<title>`.
    assert.equal(bySlug.get('code-heading')!.title, 'Writing in a note');

    // **No `$$` survives, even when the delimiters do not pair.** The `TeX`
    // sweep below would catch this too, but stating the expected string is what
    // distinguishes "the delimiter was removed" from "the whole sentence was".
    assert.equal(bySlug.get('unpaired')!.excerpt, 'A b y done.');

    // And no TeX command reaches any of the four, whatever shape it took.
    for (const [slug, entry] of bySlug) {
      for (const field of ['title', 'excerpt'] as const) {
        assert.doesNotMatch(entry[field], /\$\$|\\frac|\\sqrt|\\mathbb|\\alpha|\\partial/, `${slug}.${field}`);
      }
    }
  });
});
