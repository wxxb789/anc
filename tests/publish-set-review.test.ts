import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  assertPublishSetReviewed,
  PUBLISH_SET_REVIEW_FILE,
  writePublishSetReview,
} from '../scripts/publish-set-review.ts';
import type { BuildFailure } from '../scripts/write-report.ts';
import { expectBuildFailure } from './support/cli.ts';
import { git, initRepo } from './support/git.ts';
import { useScratch } from './support/scratch.ts';

const scratch = useScratch('publish-set-review-');

function repository(): string {
  const root = scratch();
  initRepo(root);
  return root;
}

function commitReview(root: string): void {
  git(root, 'add', '--', PUBLISH_SET_REVIEW_FILE);
  git(root, 'commit', '--quiet', '-m', 'review publish set');
}

const failure = (action: () => void): BuildFailure => expectBuildFailure(action, 'the publish-set review gate passed');

test('review writes one sorted public-slug ledger and a committed exact set passes', () => {
  const root = repository();
  assert.equal(writePublishSetReview(root, ['zeta', 'alpha', 'alpha']), 2);
  assert.deepEqual(JSON.parse(readFileSync(join(root, PUBLISH_SET_REVIEW_FILE), 'utf8')), {
    version: 1,
    slugs: ['alpha', 'zeta'],
  });
  assert.equal(failure(() => assertPublishSetReviewed(root, ['alpha', 'zeta'])).code, 'publish-set-review-uncommitted');
  commitReview(root);
  assert.doesNotThrow(() => assertPublishSetReviewed(root, ['zeta', 'alpha']));
});

test('the ledger accepts Unicode slugs and stores them in canonical code point order', () => {
  // Red against the ASCII-only ledger grammar: `日记-今天` was refused as an
  // invalid slug, so a CJK note could never pass release review.
  const root = repository();
  const astral = '\u{20000}';
  assert.equal(writePublishSetReview(root, ['日记-今天', 'ａ', astral, 'projects-观点', 'alpha']), 5);
  assert.deepEqual(JSON.parse(readFileSync(join(root, PUBLISH_SET_REVIEW_FILE), 'utf8')).slugs, [
    'alpha',
    'projects-观点',
    '日记-今天',
    'ａ',
    astral,
  ]);
  commitReview(root);
  assert.doesNotThrow(() => assertPublishSetReviewed(root, [astral, '日记-今天', 'ａ', 'projects-观点', 'alpha']));
});

test('release fails closed when the ledger is missing, untracked, staged, or modified', () => {
  const root = repository();
  assert.equal(failure(() => assertPublishSetReviewed(root, ['alpha'])).code, 'publish-set-review-missing');

  writePublishSetReview(root, ['alpha']);
  assert.equal(failure(() => assertPublishSetReviewed(root, ['alpha'])).code, 'publish-set-review-uncommitted');
  commitReview(root);

  writeFileSync(join(root, PUBLISH_SET_REVIEW_FILE), '{\n  "version": 1,\n  "slugs": ["alpha"]\n}\n\n', 'utf8');
  assert.equal(failure(() => assertPublishSetReviewed(root, ['alpha'])).code, 'publish-set-review-uncommitted');
  git(root, 'add', '--', PUBLISH_SET_REVIEW_FILE);
  assert.equal(failure(() => assertPublishSetReviewed(root, ['alpha'])).code, 'publish-set-review-uncommitted');
});

test('release reports only counts while private detail names additions and removals', () => {
  const root = repository();
  writePublishSetReview(root, ['alpha', 'formerly-public']);
  commitReview(root);

  const error = failure(() => assertPublishSetReviewed(root, ['alpha', 'newly-public']));
  assert.equal(error.code, 'publish-set-review-changed');
  assert.match(error.message, /1 added, 1 removed/);
  assert.ok(!error.message.includes('formerly-public'));
  assert.ok(!error.message.includes('newly-public'));
  assert.match(error.detail, /formerly-public/);
  assert.match(error.detail, /newly-public/);

  // A withdrawal alone blocks too, and shrinking the committed ledger makes a
  // later re-inclusion a new addition rather than stale approval.
  assert.match(failure(() => assertPublishSetReviewed(root, ['alpha'])).message, /0 added, 1 removed/);
  writePublishSetReview(root, ['alpha']);
  commitReview(root);
  assert.match(failure(() => assertPublishSetReviewed(root, ['alpha', 'formerly-public'])).message, /1 added, 0 removed/);
});

test('malformed ledgers fail as unreadable approval rather than as an empty set', () => {
  const root = repository();
  const invalid = [
    'not json',
    '{}',
    '{"version":2,"slugs":[]}',
    '{"version":1,"slugs":{},"extra":true}',
    '{"version":1,"slugs":["beta","alpha"]}',
    '{"version":1,"slugs":["alpha","alpha"]}',
    '{"version":1,"slugs":["Not-A-Slug"]}',
  ];
  for (const text of invalid) {
    writeFileSync(join(root, PUBLISH_SET_REVIEW_FILE), text, 'utf8');
    assert.equal(failure(() => assertPublishSetReviewed(root, [])).code, 'publish-set-review-invalid');
  }
});

test('review refuses an ignored ledger before claiming it was written', () => {
  const root = repository();
  writeFileSync(join(root, '.gitignore'), '*.json\n', 'utf8');
  const error = failure(() => writePublishSetReview(root, ['alpha']));
  assert.equal(error.code, 'publish-set-review-ignored');
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '*.json\n');
});

test('review refuses a directory where the ledger file must be', () => {
  const root = repository();
  mkdirSync(join(root, PUBLISH_SET_REVIEW_FILE));
  assert.equal(failure(() => writePublishSetReview(root, ['alpha'])).code, 'publish-set-review-invalid');
  assert.equal(failure(() => assertPublishSetReviewed(root, ['alpha'])).code, 'publish-set-review-invalid');
});

test('a review beside a nested content directory is tracked from the repository root', () => {
  const root = repository();
  const notes = join(root, 'notes');
  mkdirSync(notes);
  writePublishSetReview(notes, ['alpha']);
  git(root, 'add', '--', 'notes/' + PUBLISH_SET_REVIEW_FILE);
  git(root, 'commit', '--quiet', '-m', 'review nested publish set');
  assert.doesNotThrow(() => assertPublishSetReviewed(notes, ['alpha']));
});

test('review refuses a directory outside git because approval cannot be committed', () => {
  const root = scratch();
  // A broken local gitfile stops discovery from borrowing any repository that
  // happens to contain the host's temporary directory.
  writeFileSync(join(root, '.git'), 'not a gitdir\n', 'utf8');
  assert.equal(failure(() => writePublishSetReview(root, ['alpha'])).code, 'publish-set-review-needs-git');
});
