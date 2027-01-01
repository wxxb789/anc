/**
 * The disclosure gates: what a build may say, and where it may write what it
 * may not say.
 *
 * The tool runs in somebody else's notes repository, under a GitHub Action whose
 * log is world-readable. Two clauses follow:
 *
 * 1. **No host filesystem path on a stream.**
 * 2. **No name of a file the build did not publish** — for a withheld note the
 *    leaf *is* the disclosure.
 *
 * ## The oracle is a differential, not a rule table
 *
 * `scanResidue` cannot be the gate: it has no rule for a repo-relative path, a
 * stem, or a slug, its path rules are platform-dependent, and it is red on a
 * correct ambiguity diagnostic. So the oracle is two corpora that differ only in
 * names, and byte-equality of each stream between them: output that varies with
 * a name discloses a name, with no token list. Nondeterminism would make that
 * equality red, never falsely green. The streams are compared one by one because
 * the order two pipes are read in is the scheduler's, not the build's.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import assert from 'node:assert/strict';
import { beforeAll, describe, test } from 'vitest';

import { openReport } from '../scripts/write-report.ts';
import { runAncAsync, type CliResult } from './support/cli.ts';
import { carries, filesUnder } from './support/fs-tree.ts';
import { gitEnv, initRepo } from './support/git.ts';
import { readReport, reportPath } from './support/privacy-report.ts';
import { useScratch, writeTree } from './support/scratch.ts';

/** The two names the corpora differ by. */
const TOKENS = ['zzqalpha', 'qqbeta'] as const;

/**
 * Every drop reason a clean build can report, each file named for the token,
 * plus `___.md`, which publishes under a hash slug and whose filename must reach
 * nothing public. The collision winner is whichever name sorts first: capitals.
 */
const cleanCorpus = (token: string): Record<string, string> => ({
  'alpha.md': '# Alpha\n\nprose.\n',
  '___.md': '# Nameless\n\nprose.\n',
  [`${token.toUpperCase()}__X.md`]: '# Winner\n\nprose.\n',
  [`${token} X.md`]: '# Loser\n\nprose.\n',
  [`${token}-plan.md`]: '---\npublish: false\n---\n\n# Held\n',
  [`${token}-terms.pdf`]: 'not markdown\n',
});

const oneNote = (body: string): Record<string, string> => ({ 'note-0.md': `# Note 0\n\n${body}\n` });

/**
 * The runs of the differential, named by what they plant. `contract` and
 * `residue` are two different walls: the content contract has a drive-letter
 * rule and no home-directory rule, the residue scan the reverse. `media` is the
 * producer's refusal of a missing image, whose private path may not be named.
 */
const RUNS = [
  { name: 'clean', status: 0, expect: /report: cat/, files: cleanCorpus },
  {
    name: 'contract',
    status: 1,
    expect: /content contract violation/,
    files: (token: string) => oneNote(`Exported from C:\\${token}planted\\x.md today.`),
  },
  {
    name: 'residue',
    status: 1,
    expect: /absolute home-directory path/,
    files: (token: string) => oneNote(`Exported from /home/${token}planted/ today.`),
  },
  {
    name: 'media',
    status: 1,
    expect: /image reference/,
    files: () => oneNote('A note with ![a chart](zzqprivate/zzqchart.png) embedded.'),
  },
] as const;

type RunName = (typeof RUNS)[number]['name'];

function build(cwd: string, content: string): Promise<CliResult> {
  // Cold: a warm host has already spent whatever a dependency prints once per
  // process, so which corpus landed on a fresh one would decide the comparison.
  return runAncAsync(cwd, ['build', '--content', content, '--out', 'elsewhere/out'], { env: gitEnv(), cold: true });
}

/**
 * Everything a one-off failure needs to explain itself. For an error nobody
 * composed the binary prints one literal on purpose, so the cause is only in the
 * report, which is gone with the scratch directory once the run ends.
 */
function describeRun(token: string, run: CliResult & { root: string }): string {
  let failure: string;
  try {
    failure = JSON.stringify(readReport(run.root).failure);
  } catch (error) {
    failure = `no readable report: ${String(error)}`;
  }
  return `--- ${token}: status ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nreport failure: ${failure}`;
}

describe('two corpora that differ only in names', () => {
  const scratch = useScratch('tk25-diff-', 'all');
  const results = {} as Record<(typeof TOKENS)[number], Record<RunName, CliResult & { root: string }>>;

  beforeAll(async () => {
    const top = scratch();
    await Promise.all(
      TOKENS.map(async (token) => {
        results[token] = Object.fromEntries(
          await Promise.all(
            RUNS.map(async ({ name, files }) => {
              // A repository per run: the pointer line has a second spelling
              // without one, and that must not differ between the two corpora.
              const root = join(top, token, name);
              initRepo(root);
              writeTree(join(root, `${token}dir`), files(token));
              return [name, { ...(await build(root, `${token}dir`)), root }] as const;
            }),
          ),
        ) as Record<RunName, CliResult & { root: string }>;
      }),
    );
  }, 600_000);

  test.each(RUNS)('the $name run prints the same bytes for both, down its own path', ({ name, status, expect }) => {
    const [alpha, beta] = TOKENS.map((token) => results[token][name]);
    const evidence = TOKENS.map((token) => describeRun(token, results[token][name])).join('\n');
    // Both, not one: equal streams do not make equal exits.
    assert.deepEqual([alpha!.status, beta!.status], [status, status], `unexpected exit:\n${evidence}`);
    // Each run must take its own path, or two of them measure one rule.
    assert.match(alpha!.output, expect, evidence);
    assert.deepEqual(
      { stdout: beta!.stdout, stderr: beta!.stderr },
      { stdout: alpha!.stdout, stderr: alpha!.stderr },
      `the output changes with the corpus name, so it discloses one:\n${evidence}`,
    );
    assert.ok(!alpha!.output.includes('zzq'), `a private name reached the stream:\n${alpha!.output}`);
  });

  test('a dropped file is counted on the stream, named in the report, and nowhere in the site', () => {
    const { root, output } = results.zzqalpha.clean;
    // Non-vacuity for the differential: the reasons are on the compared line.
    assert.match(
      output,
      /content: 6 discovered, 3 published, 3 dropped \(1 excluded-by-frontmatter, 1 not-markdown, 1 slug-collision\)/,
    );
    assert.match(output, /report: cat "\$\(git rev-parse --git-path publish-report\/content-report\.json\)"/);

    const report = readReport(root);
    assert.equal(report.status, 'complete');
    assert.equal(report.failure, null, 'a successful build recorded a failure');
    assert.deepEqual(report.counts, { discovered: 6, published: 3, dropped: 3 });
    assert.deepEqual(report.dropped, [
      { path: 'zzqalpha X.md', reason: 'slug-collision', collidedWith: 'ZZQALPHA__X.md' },
      { path: 'zzqalpha-plan.md', reason: 'excluded-by-frontmatter' },
      { path: 'zzqalpha-terms.pdf', reason: 'not-markdown' },
    ]);

    const dist = join(root, 'elsewhere', 'out');
    const published = filesUnder(dist);
    // The loser's spelling, not the shared prefix: the winner's slug
    // `zzqalpha-x` legitimately appears throughout the site.
    for (const needle of ['zzqalpha X', '___.md', 'zzqalpha-terms', 'zzqalpha-plan']) {
      assert.deepEqual(
        published.filter((file) => carries(join(dist, file), needle)),
        [],
        `a dropped file's name (${needle}) reached the built site`,
      );
    }
    // Positive control: some member answers for the published slug only after
    // inflating, so the absence above read the compressed search index.
    assert.ok(
      published.some((file) => {
        const path = join(dist, file);
        return !readFileSync(path, 'utf8').includes('zzqalpha-x') && carries(path, 'zzqalpha-x');
      }),
      'no member needed inflating, so a dropped name could sit in the search index unseen',
    );
  });

  test('exactly one report exists, under the git directory', () => {
    // Walked, not asked of git: `git status` sees nothing under `.git/`, and a
    // convenience copy in the worktree passes every git-shaped assertion once
    // an ignore rule covers it.
    const { root } = results.zzqalpha.clean;
    assert.ok(existsSync(join(root, 'elsewhere', 'out', 'index.html')), 'no site was built');
    const found = filesUnder(root).filter((file) => file.endsWith('content-report.json'));
    assert.deepEqual(found, [relative(root, reportPath(root)).replaceAll('\\', '/')]);
    assert.ok(found[0]!.startsWith('.git/'), `the report is not under the git directory: ${found[0]}`);
    // And the build leaves nothing else in the worktree for `git add -A` to
    // pick up beyond its output directory.
    assert.deepEqual(
      filesUnder(root).filter((file) => !file.startsWith('.git/') && !file.startsWith('elsewhere/')),
      Object.keys(cleanCorpus('zzqalpha')).map((name) => `zzqalphadir/${name}`).sort(),
    );
  });

  test('a failed validation leaves a complete report naming the failure', () => {
    const report = readReport(results.zzqalpha.contract.root);
    assert.equal(report.status, 'complete', 'discovery finished, so the report must say so');
    assert.equal(report.counts.discovered, 1);
    assert.equal(report.failure?.code, 'content-contract-violation');
  });
});

describe('the report survives the run it describes', () => {
  const scratch = useScratch('tk25-report-');

  function repository(files: Record<string, string>): string {
    const root = scratch();
    initRepo(root);
    writeTree(root, files);
    return root;
  }

  test('a stub is on disk before anything else happens', () => {
    // In process, because this is the only place the property is visible:
    // `failed()` also flushes, so every end-to-end run ends with a file. The
    // window the stub protects is a SIGINT or a CI timeout.
    const root = repository({});
    const { pointer } = openReport(root);
    const { generator, ...stub } = readReport(root);
    assert.ok(generator, 'the report does not name the tool that wrote it');
    assert.deepEqual(stub, {
      version: 1,
      status: 'aborted',
      counts: { discovered: 0, published: 0, dropped: 0 },
      dropped: [],
      links: [],
      failure: null,
    });
    assert.match(pointer, /^report: cat "\$\(git rev-parse/);
  });

  test('an abort mid-discovery says aborted and prints no host path', async () => {
    // `--content` at a file makes `readdir` throw with the path in its message.
    const root = repository({ 'a-file.md': '# x\n' });
    const aborted = await build(root, 'a-file.md');
    assert.equal(aborted.status, 1);
    const report = readReport(root);
    assert.equal(report.status, 'aborted', 'a run that never finished discovery claims a complete report');
    assert.deepEqual(report.counts, { discovered: 0, published: 0, dropped: 0 });
    assert.ok(report.failure, 'the aborted run left no failure in the report');
    assert.ok(!aborted.output.includes(root), `the abort path printed a host path:\n${aborted.output}`);
  });

  test('a corpus where everything was dropped is reported as complete, with every file', async () => {
    const root = repository({
      'barren/zzq-terms.pdf': 'not markdown\n',
      'barren/zzq-plan.md': '---\npublish: false\n---\n\n# Nameless\n',
    });
    const empty = await build(root, 'barren');
    assert.equal(empty.status, 1, `a corpus with no publishable note did not fail:\n${empty.output}`);
    const report = readReport(root);
    assert.equal(report.status, 'complete', 'discovery finished, so the report must say complete');
    assert.deepEqual(report.counts, { discovered: 2, published: 0, dropped: 2 });
    assert.deepEqual(report.dropped.map((row) => row.reason).sort(), ['excluded-by-frontmatter', 'not-markdown']);
    assert.equal(report.failure?.code, 'no-markdown-found');
    assert.ok(!empty.output.includes('zzq'), `the refusal named a dropped file:\n${empty.output}`);
  });
});

/**
 * An argv token not byte-equal to a spelling this tool declares may not be
 * printed. A shape test admitted `--zzq-layoff-list`, a withheld stem in flag's
 * clothing, so the rows name the shapes. Command and option positions are two
 * different code paths.
 */
describe('a rejected argument is never echoed', () => {
  const scratch = useScratch('tk25-argv-', 'all');
  let root: string;
  beforeAll(() => {
    root = scratch();
    initRepo(root);
  });

  const UNRECOGNISED = /unrecognised|needs a directory/;
  test.concurrent.each([
    ['a path in the command position', ['zzqclients/acme/2026-renewal'], UNRECOGNISED],
    ['a stem in the command position', ['deploy-to-zzq-clients'], UNRECOGNISED],
    ['a stem wearing two dashes', ['build', '--zzq-layoff-list'], UNRECOGNISED],
    ['a path where a flag was expected', ['build', 'zzqclients/acme/2026-renewal'], UNRECOGNISED],
    ['the ordinary typo', ['build', '--zzqoutdir'], UNRECOGNISED],
    ['a flag whose value is missing', ['build', '--content'], UNRECOGNISED],
    ['a build flag with a value on review', ['review', '--out', 'zzq-acme-renewal'], /review does not accept --out/],
    ['a build switch on review', ['review', '--release'], /review does not accept --release/],
  ] as const)('%s', async (_what, argv, refusal) => {
    const result = await runAncAsync(root, argv, { env: gitEnv() });
    assert.notEqual(result.status, 0, `accepted: ${argv.join(' ')}`);
    assert.ok(!result.output.includes('zzq'), `the rejection echoed it back:\n${result.output}`);
    // Non-vacuity: an empty stream would satisfy the absence above.
    assert.match(result.output, refusal);
    assert.ok(result.output.includes('--content'), 'the refusal did not print the usage text');
  });
});
