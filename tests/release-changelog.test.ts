/**
 * `.harness/release-changelog.ts` rewrites the one file a release must change
 * besides the manifest, on the one click that cannot know its version ahead of
 * time. The property that matters is narrowness: a release commit should be one
 * heading and one link, so a reviewer reading the diff sees the notes that ship
 * and nothing else.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import { promoteUnreleased } from '../.harness/release-changelog.ts';

const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '### Changed',
  '',
  '- The release job writes this section.',
  '',
  '## [0.0.1] - 2026-01-02',
  '',
  '- First version.',
  '',
  '[Unreleased]: https://github.com/owner/repo/commits/main',
  '[0.0.1]: https://github.com/owner/repo/commit/abc1234',
  '',
].join('\n');

const PROMOTION = { version: '0.0.2', date: '2026-02-03', url: 'https://github.com/owner/repo' };

test('the released body is promoted in place: one heading and one compare link change', () => {
  const expected = CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n## [0.0.2] - 2026-02-03\n').replace(
    'commits/main\n',
    'commits/main\n[0.0.2]: https://github.com/owner/repo/compare/v0.0.1...v0.0.2\n',
  );

  assert.equal(promoteUnreleased(CHANGELOG, PROMOTION), expected);
});

test('the first release links to its tag rather than a comparison', () => {
  const first = [
    '## [Unreleased]',
    '',
    '- First release.',
    '',
    '[Unreleased]: https://github.com/owner/repo/commits/main',
    '',
  ].join('\n');

  assert.ok(
    promoteUnreleased(first, PROMOTION).includes(
      '[0.0.2]: https://github.com/owner/repo/releases/tag/v0.0.2',
    ),
    'a first release invented a previous version to compare against',
  );
});

test.each([
  ['no Unreleased heading', '## [Unreleased]', '## Notes', /no "## \[Unreleased\]" heading/],
  ['no entries', '- The release job writes this section.', 'Nothing to say.', /no entries/],
  ['an existing version section', '## [0.0.1]', '## [0.0.2]', /already has a section for 0\.0\.2/],
])('a CHANGELOG with %s fails rather than releasing nothing', (_, from, to, expected) => {
  assert.throws(() => promoteUnreleased(CHANGELOG.replace(from, to), PROMOTION), expected);
});
