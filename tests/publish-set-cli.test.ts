/**
 * The release gate through the shipped binary. Ledger semantics are held at the
 * unit seam by `publish-set-review.test.ts`; this file holds the wiring, what
 * reaches the streams, and fail-closed behaviour around the secret scanner.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import assert from 'node:assert/strict';
import { describe, test } from 'vitest';

import { GITLEAKS_VERSION } from '../scripts/scan-secrets.ts';
import { buildCached, buildContent, copyDist, corpusTree } from './support/build-cache.ts';
import { RELEASE_SITE } from './support/build-foreign.ts';
import { runAncAsync, type CliResult } from './support/cli.ts';
import { commitReviewedPublishSet, git, gitEnv, initRepo } from './support/git.ts';
import { PAT_A } from './support/privacy-secrets.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const CONFIG = { 'publish.config.yaml': 'origin: https://notes.example.org/\n' };

// Concurrent tests share the file, so cleanup waits for all of them.
const scratch = useScratch('publish-set-cli-', 'all');

function repository(files: Readonly<Record<string, string | Uint8Array>>): string {
  const root = scratch();
  initRepo(root);
  writeTree(root, files);
  return root;
}

function run(root: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  return runAncAsync(root, args, { env: { ...gitEnv(), ...env } });
}

/** Every PATH directory holding a gitleaks executable removed, under each key spelling. */
function withoutGitleaksOnPath(): NodeJS.ProcessEnv {
  const keys = Object.keys(process.env).filter((key) => key.toUpperCase() === 'PATH');
  const names = ['gitleaks', 'gitleaks.exe', 'gitleaks.cmd', 'gitleaks.bat', 'gitleaks.com'];
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (process.env[key] ?? '')
        .split(delimiter)
        .filter((directory) => directory !== '' && !names.some((name) => existsSync(join(directory, name))))
        .join(delimiter),
    ]),
  );
}

function assertRefused(result: CliResult, message: RegExp, unnamed: readonly string[] = []): void {
  assert.equal(result.status, 1, result.output);
  assert.match(result.stderr, message);
  for (const name of unnamed) assert.ok(!result.output.includes(name), `a stream carried ${name}:\n${result.output}`);
}

describe.concurrent('release builds', () => {
  test('release mode requires a committed exact review and preserves the last good output', async () => {
    const root = repository(corpusTree(RELEASE_SITE));
    const release = (): Promise<CliResult> => run(root, ['build', '--release']);
    const page = join(root, 'dist', 'notes', 'alpha', 'index.html');

    assertRefused(await release(), /no reviewed publish set/);

    const review = await run(root, ['review']);
    assert.equal(review.status, 0, review.output);
    assert.equal(
      review.stdout,
      'publish set review written: 2 notes\ninspect and commit .publish-set.json before a release build\n',
    );
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.publish-set.json'), 'utf8')), {
      version: 1,
      slugs: ['alpha', 'trigger'],
    });
    assertRefused(await release(), /must be committed and unchanged/);

    git(root, 'add', '--', '.publish-set.json');
    git(root, 'commit', '--quiet', '-m', 'review publish set');
    // The accepted release is the run's shared build of these bytes, made by the
    // same review and commit; the ledger comparison ties the two together.
    const released = await buildCached(RELEASE_SITE);
    const ledger = (directory: string): string => readFileSync(join(directory, '.publish-set.json'), 'utf8');
    assert.equal(ledger(buildContent(released)), ledger(root));
    copyDist(released, join(root, 'dist'));
    assert.ok(existsSync(page));

    writeFileSync(join(root, 'unreviewed-addition.md'), '# Unreviewed Addition\n', 'utf8');
    assertRefused(await release(), /1 added, 0 removed/, ['unreviewed-addition']);
    assert.ok(existsSync(page), 'the failed release replaced the last good output');
  }, 240_000);

  test('release refuses a missing pinned scanner without naming a path or a secret', async () => {
    const root = repository({ ...CONFIG, 'alpha.md': '# Alpha Note\n\nAlpha body.\n' });
    // Only the ledger is committed: reaching the scanner also shows that the
    // review gate does not require the notes themselves to be tracked.
    const review = await run(root, ['review']);
    assert.equal(review.status, 0, review.output);
    git(root, 'add', '--', '.publish-set.json');
    git(root, 'commit', '--quiet', '-m', 'review publish set');
    const missing = await run(root, ['build', '--release'], withoutGitleaksOnPath());
    assertRefused(missing, /secret scan requires/, [root, 'alpha', 'ghp_']);
    assert.equal(missing.stderr, `secret scan requires Gitleaks ${GITLEAKS_VERSION}\n`);
    assert.ok(!existsSync(join(root, 'dist')), 'an unscanned build was promoted');
  }, 240_000);

  test('release reports only counts for a planted credential, never its value, name, digest, or host path', async () => {
    const root = repository({
      ...CONFIG,
      'planted-credential.md': `# Planted Credential\n\nHere is the token: ${PAT_A}\n`,
    });
    commitReviewedPublishSet(root);
    // Ten findings with Gitleaks 8.30.1: the note page, the two indexes, the
    // feed, the Pagefind members and the snapshot rows. Pinned so a change in
    // scanner coverage is visible instead of absorbed.
    const scanned = await run(root, ['build', '--release']);
    assertRefused(scanned, /secret scan found/, [PAT_A, 'ghp_', 'planted-credential', root]);
    assert.equal(scanned.stderr, 'secret scan found 10 findings\n');
    assert.doesNotMatch(scanned.output, /[0-9a-f]{64}/, 'a stream named a content digest');
  }, 240_000);
});

test('release mode refuses a loopback-only build with no configured origin', async () => {
  const root = repository({ 'note.md': '# Note\n' });
  const configs: Record<string, string>[] = [{}, { 'publish.config.yaml': 'origin: http://preview.localhost/\n' }];
  for (const config of configs) {
    writeTree(root, config);
    const result = await run(root, ['build', '--release']);
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /must declare a non-loopback public origin/);
  }
});

test('review output is identical when the public slug changes', async () => {
  const [short, long] = await Promise.all(
    ['alpha', 'clients-acme-renewal'].map(async (name) => {
      const result = await run(repository({ [`${name}.md`]: '# Public Note\n' }), ['review']);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    }),
  );
  assert.equal(short, long);
});

test('help exposes review and release without changing ordinary build options', async () => {
  const result = await run(scratch(), ['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /\banc review \[options\]/);
  assert.match(result.stdout, /--release\s+require a non-loopback origin/);
});
