/**
 * The gates the report's own properties rest on, and the one surface every
 * `dist/` gate in this tree could not read.
 *
 * TK-25 built the report file and gated it; TK-26 filled `dropped`; TK-27 filled
 * `links`. Those three tickets each verified their own addition, and what was
 * left over is the seam between them — the properties that are true of the
 * report *as a whole* and belong to no single ticket. This file holds those,
 * plus the residue scan's blind spot, which is here rather than in
 * `tests/verify.test.ts` because it is a privacy property measured over a
 * stranger's build rather than over this repository's own `dist/`.
 *
 * ## Why a built site rather than a hand-written one
 *
 * The build gates run `bin/anc.mjs` twice — one corpus the
 * scan must refuse, one that exercises everything a successful run reports —
 * and read what landed on disk. `tests/verify.test.ts` already scans
 * hand-written scratch directories shaped like `dist/`, and that shape is the
 * right one for asking whether a *rule* fires. It is the wrong one for asking
 * whether a rule fires on *what this pipeline actually emits*, which is the
 * question here — and the difference is not academic. The leak in
 * {@link https://pagefind.app Pagefind}'s fragments below is invisible to a
 * hand-written fixture, because no hand-written fixture gzips anything.
 */

import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { beforeAll, describe, test } from 'vitest';

import { scanResidue } from '../scripts/scan-residue.ts';
import { projectMarkdown } from '../scripts/markdown-plain.ts';
import { STATE_REPORT_MAX_AGE_MS } from '../scripts/write-report.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { runAncAsync, type CliResult } from './support/cli.ts';
import { filesUnder } from './support/fs-tree.ts';
import { useScratch, writeTree } from './support/scratch.ts';
import { snapshotNotes } from './support/snapshot.ts';

const scratch = useScratch('tk29-');
const BUILD = ['build', '--content', 'notes', '--out', 'out'];

/**
 * Every drop reason at once, plus notes that publish: a partition is the claim
 * that no reason double-counts or misses against the others. `ZZQ__X.md` sorts
 * before `Zzq X.md`, so the capitals win the collision. `syntax.md` and
 * `inline.md` are the two authored spellings of documented wikilink syntax.
 */
const EVERY_REASON: Record<string, string> = {
  'publish.config.yaml': 'exclude:\n  - "drafts/**"\n',
  'README.md': '# Repo readme\n\nAddresses the repository.\n',
  'drafts/wip.md': '# WIP\n\nprose.\n',
  'private.md': '---\npublish: false\n---\n\n# Private\n\nprose.\n',
  'ZZQ__X.md': '# Winner\n\nprose.\n',
  'Zzq X.md': '# Loser\n\nprose.\n',
  '___.md': '# Nameless\n\nprose.\n',
  'asset.pdf': 'not markdown\n',
  'syntax.md': '# Syntax\n\nObsidian writes a link as:\n\n```text\n[[not a link]]\n```\n',
  'inline.md': '# Inline\n\nInline `[[syntax]]` is how you write it.\n',
};

/**
 * Markers split by `**strong**`, so no raw scan of a page can match them and
 * Pagefind stores them rejoined. Padded past the meta description and the
 * snapshot excerpt, both of which a raw scan reads.
 */
const SPLIT_MARKERS = [
  '# Planted',
  '',
  Array.from({ length: 40 }, (_, index) => `Filler sentence ${index} of ordinary prose.`).join(' '),
  '',
  'A marker fi**le:**//tmp/private here.',
  '',
  'A home /**h**ome/someone/vault/note.md here.',
  '',
  'A scheme java**scr**ipt:alert(1) here.',
  '',
  'A map source**Mapping**URL=app.js.map here.',
  '',
].join('\n');

/**
 * The search index is scanned, and what it carries no page does.
 *
 * `dist/pagefind/` was once excluded on the argument that it indexes only HTML
 * the scan already reads. False: a fragment stores **extracted text**, with
 * inline elements joined, so a build carrying four marker classes reported
 * `0 findings`.
 *
 * **Mutation watched fail:** restoring the blanket skip of `pagefind/`.
 */
describe('a build whose markers only the search index carries', () => {
  const planted = useScratch('tk29-fragment-', 'all');
  let run: CliResult;

  beforeAll(async () => {
    const root = planted();
    writeTree(join(root, 'notes'), { 'planted.md': SPLIT_MARKERS, 'beta.md': '# Beta\n\nThe second note.\n' });
    run = await runAncAsync(root, BUILD);
  }, 180_000);

  test('fails on every marker, and every finding names the index and no fragment file', () => {
    assert.equal(run.status, 1, `a build carrying four markers in its search index succeeded:\n${run.output}`);
    const findings = run.output.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('- '));
    for (const rule of ['file:// URL', 'absolute home-directory path', 'javascript: URL', 'source map reference']) {
      assert.ok(findings.some((finding) => finding.includes(rule)), `${rule} was not reported:\n${run.output}`);
    }
    // A finding naming a page would mean the marker was caught in the HTML and
    // this gate says nothing about the index.
    for (const finding of findings) assert.match(finding, /the search index \(pagefind\/\): contains /);
    // A fragment's filename is a digest of the note text in it.
    assert.ok(!run.output.includes('.pf_fragment'), `the stream named a fragment:\n${run.output}`);
  });
});

/**
 * One successful build with no repository, over the every-reason corpus, with
 * two expired fallback reports already in the state directory.
 */
describe('a successful build with no repository', () => {
  const nogit = useScratch('tk29-nogit-', 'all');
  const EXPIRED = ['0000000000000001', '0000000000000002'];
  let root: string;
  let state: string;
  let run: CliResult;
  let escapes = false;

  beforeAll(async () => {
    root = nogit();
    state = join(root, 'state');
    // A broken gitfile stops discovery borrowing a repository around the temp dir.
    writeTree(root, { '.git': 'not a gitdir\n', 'outside.md': '# Outside\n\nprose.\n' });
    writeTree(join(root, 'notes'), EVERY_REASON);
    try {
      // A file link out of the content root needs a privilege Windows may lack.
      symlinkSync(join(root, 'outside.md'), join(root, 'notes', 'escape.md'), 'file');
      escapes = true;
    } catch {
      // The other five reasons are still asserted.
    }
    const old = new Date(Date.now() - STATE_REPORT_MAX_AGE_MS - 60_000);
    for (const key of EXPIRED) {
      const expired = join(state, 'publish-report', key);
      mkdirSync(expired, { recursive: true });
      writeFileSync(join(expired, 'content-report.json'), '{}\n', 'utf8');
      utimesSync(join(expired, 'content-report.json'), old, old);
      utimesSync(expired, old, old);
    }
    run = await runAncAsync(root, BUILD, { env: { LOCALAPPDATA: state, XDG_STATE_HOME: state } });
    assert.equal(run.status, 0, `the fixture did not build:\n${run.output}`);
  }, 180_000);

  function report(): {
    status: string;
    counts: { discovered: number; published: number; dropped: number };
    dropped: { path: string; reason: string }[];
  } {
    const reports = filesUnder(state).filter((file) => file.endsWith('content-report.json'));
    assert.equal(reports.length, 1, `expected one report under the state directory, got ${reports.join(', ')}`);
    return JSON.parse(readFileSync(join(state, reports[0]!), 'utf8')) as never;
  }

  test('writes the report outside the invocation tree, prunes expired ones, and names no path', () => {
    for (const key of EXPIRED) {
      assert.ok(!existsSync(join(state, 'publish-report', key)), `the binary kept expired report ${key}`);
    }
    assert.match(run.output, /report: no git directory here; written under the user state directory/);
    assert.ok(!run.output.includes(state), `the stream named the state directory:\n${run.output}`);
    assert.ok(!run.output.includes(root), `the stream named the invocation directory:\n${run.output}`);
    // Walked rather than asked: a "convenience copy" satisfies every existence
    // check, and `git add -A` after a later `git init` would reach it.
    for (const tree of ['notes', 'out']) {
      assert.deepEqual(
        filesUnder(join(root, tree)).filter((file) => file.endsWith('content-report.json')),
        [],
      );
    }
    // `ZZQ__X`, `___`, `syntax` and `inline`: the report describes this build.
    assert.equal(report().counts.published, 4);
  });

  test('the report\u2019s counts partition every discovered file, whatever dropped it', () => {
    const { status, counts, dropped } = report();
    assert.equal(status, 'complete');
    assert.equal(counts.discovered, counts.published + counts.dropped, JSON.stringify(counts));
    // The rows agree with the count: a reason incrementing without a row is red.
    assert.equal(dropped.length, counts.dropped);
    assert.deepEqual(
      [...new Set(dropped.map((row) => row.reason))].sort(),
      [
        'excluded-by-frontmatter',
        'excluded-by-pattern',
        ...(escapes ? ['link-outside-content'] : []),
        'not-markdown',
        'repository-readme',
        'slug-collision',
      ],
      'the corpus no longer exercises every drop reason',
    );
    assert.ok(counts.published > 0, 'nothing was published, so the partition is trivial');
  });

  /**
   * `[[` is dropped for fragments, which carry no `<code>` to exempt it, and the
   * excerpt drops code spans, which `<meta>`, the snapshot and RSS cannot mark.
   *
   * **Mutation watched fail:** deleting the `FRAGMENT_EXEMPT` guard.
   */
  test('documented wikilink syntax publishes, fenced or inline', () => {
    const out = join(root, 'out');
    // Non-vacuity: the index really does carry the brackets.
    assert.ok(
      filesUnder(out)
        .filter((file) => file.endsWith('.pf_fragment'))
        .some((file) => gunzipSync(readFileSync(join(out, file))).toString('utf8').includes('[[')),
      'no search-index fragment carries `[[`, so the exemption is not exercised',
    );
    const inline = snapshotNotes(out).find((note) => note.slug === 'inline');
    assert.ok(inline, 'the inline note did not publish');
    assert.equal(inline.excerpt, 'Inline is how you write it.');
  });
});

/**
 * A wikilink the producer failed to degrade still fails the build.
 *
 * The other half of the gate above, and the one that keeps the repair from
 * becoming a hole. `[[` over `dist/` is not a privacy marker — it is a producer
 * self-check, kept deliberately in `02b51c0`: the traversal resolves every
 * wikilink *node*, so a `[[` reaching output from prose means the degradation
 * failed. A fix for the documented-syntax false positive that also let a
 * genuinely unresolved link through would have closed one instance and opened
 * the class.
 *
 * **The fixture is a built page, not a note**, and that is forced rather than
 * chosen: there is no note body that produces this defect, because the producer
 * degrades every `[[…]]` in prose — measured, `A bare [[nowhere]] in prose`
 * becomes `A bare nowhere in prose` in both the excerpt and the body, while the
 * backticked span beside it survives. The defect this rule exists to catch is a
 * *producer regression*, so the only way to exhibit it is to present the
 * scanner with what a broken producer would have emitted.
 *
 * **The layer matters and was measured rather than assumed.** This gate was
 * first written against `scripts/validate-content.ts`, on the assumption that an
 * undegraded link is caught before a page is written. It is not: `02b51c0`
 * deleted the wikilink rule from the artifact schema deliberately, because at
 * that layer it cannot tell a documented syntax from a defect. The residue scan
 * over `dist/` is the only thing holding this property, which is exactly why
 * `02b51c0` kept it there — and why weakening it would leave nothing.
 *
 * **Mutation watched fail:** widening the projection's code-span rule from
 * `` `…` `` to anything that also removes bare brackets turns this red — which
 * is the outcome that matters, since that is precisely the "make the failure go
 * away" repair this gate exists to refuse.
 */
test('a wikilink that reached output from prose is still residue', () => {
  const directory = scratch();
  // Shaped like a built site, with the undegraded link in the two places the
  // excerpt reaches that carry no `<code>` element — a meta tag and the
  // public snapshot — plus a page whose body is correctly exempt. All
  // three in one fixture, because the property is that the exemption
  // distinguishes them rather than that it fires or does not.
  writeFileSync(
    join(directory, 'index.html'),
    '<html><head><meta name="description" content="A link: [[nowhere]] in prose."></head>' +
      '<body><p>Documented <code>[[syntax]]</code> here.</p></body></html>',
    'utf8',
  );
  // The snapshot carries the same excerpt in a `nodes` row, which is where a
  // reader meets it now that the public index is gone. Built with SQLite
  // directly, like `tests/database-residue.test.ts`: the carrier is what this
  // gate is about, not the schema, and the row pass is what has to see it.
  const snapshot = new DatabaseSync(join(directory, 'site.sqlite3'));
  snapshot.exec('CREATE TABLE nodes(slug TEXT, excerpt TEXT)');
  snapshot.prepare('INSERT INTO nodes VALUES(?, ?)').run('x', 'A link: [[nowhere]].');
  snapshot.close();

  const { findings } = scanResidue(directory);
  assert.equal(
    findings.filter((finding) => finding.includes('wikilink')).length,
    2,
    `both surfaces carrying an undegraded link must be reported, and the exempt body must not ` +
      `be:\n${findings.join('\n')}`,
  );

  // The discrimination, which is the whole point: the page's `<code>` span is
  // exempt, so a gate that simply reported every `[[` would give three.
  writeFileSync(
    join(directory, 'index.html'),
    '<html><body><p>Documented <code>[[syntax]]</code> here.</p></body></html>',
    'utf8',
  );
  assert.deepEqual(
    scanResidue(directory).findings.filter((finding) => finding.includes('index.html')),
    [],
    'a page whose only `[[` is inside a code element was reported, so documenting the syntax ' +
      'still cannot publish',
  );
});

/**
 * The excerpt strips a code span and keeps a bare wikilink.
 *
 * The gate above holds the *scanner*; this holds the **producer**, and the two
 * are not the same property. A `dist/`-level gate plants its own marker, so it
 * stays green under a repair that stops the marker being produced at all —
 * measured: widening the projection to also drop `[[…]]` leaves every gate in
 * this file passing while `A bare [[nowhere]] in prose.` yields the excerpt
 * `A bare in prose.`, with the producer regression erased before anything can
 * scan for it.
 *
 * That is the shape this repository keeps meeting from a new angle: an
 * assertion cannot see a defect that its own fixture supplies. So this asserts
 * over the projection's real output, on the two inputs whose treatment must
 * differ, and it is the only gate here that would catch the tempting repair.
 *
 * Authored body rather than a discovered entry, deliberately: `discover()` no
 * longer projects text (that moved to the render stage, where `satteri` is
 * already loaded), and by the time link resolution has run a `[[…]]` in prose is
 * degraded to its label. So the state a producer regression leaves — an
 * unresolved link still in the body — is reachable only by handing the
 * projection the authored source.
 *
 * **Mutation watched fail:** adding `.replace(/\[\[[^\]]*\]\]/g, '')` to
 * `scripts/markdown-plain.ts` turns this red on the second assertion. Removing
 * the inline-code skip turns it red on the first.
 */
test('the excerpt drops a code span and keeps a bare wikilink', () => {
  const { excerpt } = projectMarkdown(
    '# A\n\nA bare [[nowhere]] in prose, and `[[documented]]` in code.\n',
  );

  // The code span is gone, which is the false positive this repair closed.
  assert.ok(
    !excerpt.includes('documented'),
    `the excerpt kept its code span, so a note documenting the syntax fails the build: ` +
      `${JSON.stringify(excerpt)}`,
  );
  // And the bare link is still there, which is the producer defect the residue
  // rule exists to catch. A repair that removed both would close the false
  // positive by destroying the evidence.
  assert.ok(
    excerpt.includes('[[nowhere]]'),
    `the excerpt swallowed an undegraded wikilink, so a producer regression now reaches ` +
      `dist/ with nothing left for the residue scan to find: ${JSON.stringify(excerpt)}`,
  );
});

/**
 * "I could not look" may not arrive as "it was clean", and only the bundle *and*
 * the extension make a file a fragment: anywhere else it is unclassified.
 *
 * **Mutations watched fail:** a bare `continue` in the inflate `catch`; testing
 * the extension alone.
 */
test.each([
  {
    name: 'a fragment that cannot be inflated is reported rather than skipped',
    path: 'pagefind/fragment/en_x.pf_fragment',
    // Gzip magic and nothing valid after it: a truncated write.
    bytes: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]),
    finding: /could not be inflated/,
    // The public half names the surface, never the content-digest filename.
    unnamed: '.pf_fragment',
  },
  {
    name: 'a fragment-named file outside the search index fails closed, by name',
    path: 'assets/note.pf_fragment',
    bytes: Buffer.from('ordinary bytes'),
    finding: /assets.*unscanned/,
    unnamed: 'the search index',
  },
])('$name', ({ path, bytes, finding, unnamed }) => {
  const directory = scratch();
  writeTree(directory, { 'index.html': '<h1>home</h1>', [path]: bytes });
  const { findings } = scanResidue(directory);
  assert.ok(findings.some((line) => finding.test(line)), `it shipped unscanned: ${findings.join('; ')}`);
  assert.ok(!findings.some((line) => line.includes(unnamed)), findings.join('; '));
});
