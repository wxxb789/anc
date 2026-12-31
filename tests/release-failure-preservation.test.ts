/**
 * A failed build leaves the last good output exactly as it was.
 *
 * Goal 0006's "Failed-build preservation" row, asserted as a user experiences
 * it: run the shipped binary in a foreign git repository, fail the release build
 * on purpose, and read the output directory back byte for byte.
 *
 * `bin/anc.mjs`'s `buildInto` stages in a private workspace and reaches
 * `promote` only after the last scan passed, so two injections bound every
 * stage: malformed frontmatter fails at discovery, before anything is rendered;
 * an absolute home path fails the residue scan, **the last gate before
 * promotion**, so promoting before any earlier gate (the secret scan included,
 * whose refusal and non-echo are in `tests/publish-set-cli.test.ts`) reds that
 * row too. The stages with no command-line injection (snapshot copy, inventory)
 * are shown to fail in `tests/output-inventory.test.ts`; `promote`'s own copy
 * and swap failures in `tests/promote-output.test.ts`.
 *
 * The instrument is a whole-tree digest, and the reproducibility test requires
 * two release builds (the run's shared one and a fresh one) to agree on it:
 * comparing hashes of a nondeterministic build would measure noise, not
 * preservation (`docs/gate-reading.md`).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeAll, test } from 'vitest';

import { SNAPSHOT_DIRECTORY, SNAPSHOT_FILE_PATTERN } from '../src/lib/snapshot.ts';
import { resolveArtifactDirectory } from '../scripts/preview-site.ts';
import { buildCached, copyDist, corpusTree } from './support/build-cache.ts';
import { RELEASE_SITE } from './support/build-foreign.ts';
import { runAnc, runAncAsync, type CliResult } from './support/cli.ts';
import { treeDigest, type TreeDigest } from './support/fs-tree.ts';
import { gitEnv, templateRepo } from './support/git.ts';
import { useScratch, writeText, writeTree } from './support/scratch.ts';
import { snapshotMembers, snapshotPath } from './support/snapshot.ts';

const scratch = useScratch('anc-preserve-', 'all');

const releaseRepository = templateRepo(corpusTree(RELEASE_SITE), { reviewed: true });

/** Not in the publish set's way: the body changes, the set of slugs does not. */
const RESIDUE_NOTE = '# Trigger\n\nExported from /home/zzqplanted/ today.\n';

const releaseBuild = (root: string, out: string): Promise<CliResult> =>
  runAncAsync(root, ['build', '--release', '--out', out], { env: gitEnv(), timeoutMs: 540_000 });

let good = '';
let twin = '';
let firstOut = '';
let again: CliResult;
let failing = '';
let previous: TreeDigest;
let residueOverPrevious: CliResult;
let firstFailure: CliResult;

// Independent release builds at once, each in its own copy of one repository: a
// good one, and the late failure over an existing output and over none. The
// other good output is the shared cached build of the same repository.
beforeAll(async () => {
  good = releaseRepository(join(scratch(), 'good'));
  failing = releaseRepository(join(scratch(), 'failing'));
  twin = releaseRepository(join(scratch(), 'twin'));
  firstOut = releaseRepository(join(scratch(), 'first'));
  for (const root of [failing, firstOut]) writeText(root, 'trigger.md', RESIDUE_NOTE);
  // A stand-in for the last good site: what matters is that no byte of it moves.
  writeTree(join(failing, 'out'), { 'notes/alpha/index.html': 'previous alpha', 'data/marker': 'previous data' });
  previous = treeDigest(join(failing, 'out'));

  let shared: string;
  [shared, again, residueOverPrevious, firstFailure] = await Promise.all([
    buildCached(RELEASE_SITE),
    releaseBuild(twin, 'out'),
    releaseBuild(failing, 'out'),
    releaseBuild(firstOut, 'out'),
  ]);
  // Private: the pre-render failure below runs over it.
  copyDist(shared, join(good, 'out'));
}, 600_000);

function assertPreserved(failed: CliResult, out: string, before: TreeDigest, what: string): void {
  assert.equal(failed.status, 1, `${what} did not fail the build:\n${failed.output}`);
  assert.deepEqual(treeDigest(out).files, before.files, `${what} changed the prior output`);
}

function assertResidueFailure(failed: CliResult): void {
  // The secret scan runs first and passed, which pins the failure to the scan after it.
  assert.match(failed.stdout, /secret scan ok: \d+ files, 0 findings/, 'this failure is not the residue scan');
  assert.match(failed.stderr, /residue scan: \d+ findings?/, 'the build did not fail at the residue scan');
  assert.match(failed.stderr, /absolute home-directory path/, 'the residue finding is not the planted one');
  assert.doesNotMatch(failed.stdout, /residue scan ok/);
  assert.ok(!failed.output.includes('zzqplanted'), 'the residue scanner echoed the matched bytes on a stream');
}

test('a successful release build is byte-stable across two builds', () => {
  assert.equal(again.status, 0, again.output);

  const snapshot = snapshotPath(join(good, 'out'));
  const digest = SNAPSHOT_FILE_PATTERN.exec(basename(snapshot))?.[1];
  assert.equal(createHash('sha256').update(readFileSync(snapshot)).digest('hex'), digest);

  const first = treeDigest(join(good, 'out'));
  // Non-vacuity: the digest has to have seen the artifact it claims to protect.
  assert.ok(first.files.length > 10, `the tree digest saw ${first.files.length} files, which is not a built site`);
  assert.ok(first.files.some((file) => file.path === `${SNAPSHOT_DIRECTORY}/${basename(snapshot)}`));
  assert.deepEqual(
    treeDigest(join(twin, 'out')).files,
    first.files,
    'two successful builds produced different bytes, so this instrument measures noise',
  );
});

test('a residue-scan failure leaves the prior output byte-identical', () => {
  assert.equal(residueOverPrevious.status, 1, residueOverPrevious.output);
  assertPreserved(residueOverPrevious, join(failing, 'out'), previous, 'a residue-scan build');
  assertResidueFailure(residueOverPrevious);
});

test('a pre-render content failure leaves the prior output byte-identical', async () => {
  const out = join(good, 'out');
  const before = treeDigest(out);
  // Malformed YAML in the block that may carry `publish: false`: the producer
  // refuses while discovery reads the corpus, so nothing later runs.
  writeText(good, 'trigger.md', '---\ntitle: [unclosed\n---\n\n# Trigger\n\nBody.\n');

  const failed = await runAncAsync(good, ['build', '--release', '--out', 'out'], { env: gitEnv() });
  assertPreserved(failed, out, before, 'a malformed-frontmatter build');
  assert.match(failed.stderr, /malformed YAML frontmatter/, 'the build did not fail at the frontmatter parse');
  assert.match(failed.stdout, /discovery did not finish/, 'the run reached past discovery');
  assert.doesNotMatch(failed.stdout, /secret scan ok|residue scan ok/);
});

test('a first failed build leaves no preview-acceptable output', () => {
  assert.equal(firstFailure.status, 1, firstFailure.output);
  assertResidueFailure(firstFailure);
  assert.deepEqual(snapshotMembers(join(firstOut, 'out')), [], 'a first failed build left a preview-acceptable snapshot');

  const refusal = runAnc(firstOut, ['preview', '--dist', 'out']);
  assert.equal(refusal.status, 1, `preview did not refuse the first failed build:\n${refusal.output}`);
  assert.doesNotMatch(refusal.stdout, /^preview: http:\/\//m);
  assert.match(refusal.stderr, /preview directory not found|not a built site/);

  assert.throws(
    () => resolveArtifactDirectory('out', firstOut),
    (error: Error & { code?: string }) =>
      error.code === 'preview-directory-not-found' || error.code === 'preview-directory-not-an-artifact',
    'a first failed build produced a directory preview would accept',
  );
});
