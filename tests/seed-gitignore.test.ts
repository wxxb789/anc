/**
 * The `.gitignore` block `anc init` seeds into a stranger's repository.
 *
 * Every probe runs with the ambient ignore chain neutralised: with a global rule
 * for `dist/` on the host, a naked `check-ignore` stays green with the seeded
 * line deleted.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { SEEDED_ENTRIES, SEEDED_HEADER, ensureIgnored } from '../scripts/seed-gitignore.ts';
import { commitAll, git, gitEnv, gitResult, initRepo } from './support/git.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const scratch = useScratch('tk25-seed-');

// `ensureIgnored` spawns git with the process environment.
beforeEach(() => {
  for (const [key, value] of Object.entries(gitEnv())) {
    if (key.startsWith('GIT_') || key === 'XDG_CONFIG_HOME') vi.stubEnv(key, value);
  }
});
afterEach(() => vi.unstubAllEnvs());

function repository(files: Record<string, string> = {}): string {
  const root = scratch();
  initRepo(root);
  writeTree(root, files);
  return root;
}

const gitignore = (root: string): string => readFileSync(join(root, '.gitignore'), 'utf8');
const ignored = (root: string, path: string): boolean =>
  gitResult(root, ['check-ignore', '-q', '--', path]).status === 0;
const tracked = (root: string): string[] => git(root, 'ls-files').split('\n').filter(Boolean).sort();

test('the seeded block hides the generated output and only that', () => {
  const root = repository({ 'notes/alpha.md': '# Alpha\n\nprose.\n' });
  ensureIgnored(root);
  writeTree(root, { 'dist/index.html': 'x', 'dist/_astro/x.js': 'x', 'node_modules/x': 'x' });

  git(root, 'add', '-A');
  assert.deepEqual(tracked(root), ['.gitignore', 'notes/alpha.md']);

  // Anchoring, the silent-data-loss direction: a bare `dist` would ignore a
  // user's own `notes/dist/i.md`.
  writeTree(root, { 'notes/dist/i.md': '# I\n' });
  assert.ok(!ignored(root, 'notes/dist/i.md'), 'the seeded pattern is not root-anchored');
});

test('an entry already covered is not written again', () => {
  const root = repository({ '.gitignore': '/dist/\n' });
  const { outcomes } = ensureIgnored(root);
  assert.deepEqual(outcomes.map((outcome) => outcome.state), ['covered', 'seeded']);
  assert.equal(gitignore(root).match(/dist/g)?.length, 1, 'the probe is not deciding anything');
  assert.match(gitignore(root), /^\/dist\/\n/, 'the existing rule was not left first');
});

test('a deliberate negation is left alone', () => {
  const root = repository({ '.gitignore': '!dist/\n' });
  // A `dir/` pattern matches only directories, so git reports it only on disk.
  mkdirSync(join(root, 'dist'));
  const { outcomes } = ensureIgnored(root);
  // A `-q` probe cannot tell this from "no rule", and last-match-wins would
  // silently reverse it.
  assert.equal(outcomes[0]!.state, 'negated');
  assert.ok(!gitignore(root).includes('/dist/'), "the user's negation was overridden");
  assert.ok(!ignored(root, 'dist/index.html'), "the user's `!dist/` stopped taking effect");
});

/**
 * Windows only, and the condition is the subject: the defect is a `:` in the
 * *reported* path of an ignore file, and the only portable source of one is a
 * drive letter. On Linux the naive three-field parse is correct for this
 * fixture, and Windows cannot create a file whose name contains a colon.
 */
test.skipIf(process.platform !== 'win32')('a negation in an ignore file whose path has a colon is read', () => {
  const root = repository({ '.gitignore': '' });
  mkdirSync(join(root, 'dist'));
  const globalIgnore = join(root, 'global-ignore').replaceAll('\\', '/');
  writeFileSync(globalIgnore, '!dist/\n', 'utf8');
  writeFileSync(join(root, 'gitconfig'), `[core]\n\texcludesFile = ${globalIgnore}\n`, 'utf8');
  // Here the global file is the subject, so the command-line override goes.
  vi.stubEnv('GIT_CONFIG_COUNT', '0');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));

  // Non-vacuity: git reads this fixture's rule and reports it with the colon.
  const seen = spawnSync('git', ['check-ignore', '-v', '--', 'dist'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  assert.ok(seen.startsWith(globalIgnore), `git did not read the fixture's ignore file: ${JSON.stringify(seen)}`);
  assert.ok((seen.split('\t')[0] ?? '').split(':').length > 3, `no extra colon in: ${seen}`);

  const { outcomes } = ensureIgnored(root);
  assert.equal(outcomes[0]!.state, 'negated', 'the file field of `<file>:<line>:<pattern>` can contain colons');
  assert.ok(!gitignore(root).includes('/dist/'), "a rule was appended after the user's global negation");
});

test('an uncovered entry is seeded once, even after its header is edited', () => {
  const root = repository({ '.gitignore': '' });
  ensureIgnored(root);
  const first = gitignore(root);
  for (const line of [SEEDED_HEADER, ...SEEDED_ENTRIES]) assert.ok(first.includes(line), `${line} was not written`);

  const edited = first.replace(SEEDED_HEADER, '# my own note');
  writeFileSync(join(root, '.gitignore'), edited, 'utf8');
  ensureIgnored(root);
  assert.equal(gitignore(root), edited, 'idempotence depends on the marker rather than on what git says');
});

test('a tracked output is named as such, given the way out, and still gets the rule', () => {
  const root = repository({ 'dist/i.html': 'x' });
  commitAll(root, 'x');
  const { outcomes } = ensureIgnored(root);
  assert.equal(outcomes[0]!.state, 'tracked');
  assert.match(outcomes[0]!.advice ?? '', /git rm --cached/);
  // Without the rule, the advised command is undone by the next `git add -A`.
  assert.ok(gitignore(root).includes('/dist/'));
  git(root, 'rm', '--cached', '-r', '-q', 'dist');
  git(root, 'add', '-A');
  assert.deepEqual(tracked(root).filter((path) => path.startsWith('dist/')), []);
});

test('a missing trailing newline is repaired before appending', () => {
  const root = repository({ '.gitignore': 'node_modules/' });
  ensureIgnored(root);
  assert.ok(ignored(root, 'dist/index.html'), 'the append yielded the junk rule `node_modules//dist/`');
  assert.ok(ignored(root, 'node_modules/x'), 'the rule that already worked was broken by the append');
});

describe('with no repository', () => {
  test('the block is written unprobed', () => {
    const root = scratch();
    writeFileSync(join(root, '.git'), 'not a gitdir\n', 'utf8');
    const { outcomes, unprobed } = ensureIgnored(root);
    assert.equal(unprobed, true);
    assert.deepEqual(outcomes.map((outcome) => outcome.state), ['seeded', 'seeded']);
    assert.ok(existsSync(join(root, '.gitignore')));
    assert.equal(gitignore(root), `${SEEDED_HEADER}\n${SEEDED_ENTRIES.join('\n')}\n`);
  });
});
