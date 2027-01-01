/**
 * Goal 0014 through the shipped binary: a stranger's words, bytes, and language.
 *
 * Three properties are only observable end to end:
 *
 * 1. A note discussing Mock Service Worker — in prose and in a fence — is
 *    published by a release build. The scanner used to carry the original
 *    vault's `msw/` directory as a privacy rule, so this exact content failed a
 *    build no author could override.
 * 2. A referenced JPEG/PNG/WebP/AVIF publishes under `/_assets/<sha256>-<name>`
 *    with no synthetic EXIF or XMP marker in the emitted bytes. The positive
 *    control reads the *source* file, so a fixture that never carried metadata
 *    cannot make the absence assertion pass.
 * 3. `/about/` and `/privacy/` follow `publish.config.yaml`'s `language`: the
 *    unconfigured build is English with `lang="en"`, and `zh-CN` serves Chinese
 *    with `lang="zh-CN"`.
 *
 * The content build is a release build because that is the gate that runs the
 * residue and secret scanners. The localized routes are read from the shared
 * `unicodeSite` build: their prose follows the language alone.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { buildContent } from './support/build-cache.ts';
import { runAncAsync } from './support/cli.ts';
import { commitReviewedPublishSet, gitEnv, initRepo } from './support/git.ts';
import { withScratch, writeTree } from './support/scratch.ts';
import { unicodeSite } from './support/snapshot-corpus.ts';
import {
  EXIF_MARKER,
  XMP_MARKER,
  taggedFixture,
  taggedLargerCandidateJpeg,
  taggedPassthroughPng,
} from './support/metadata.ts';

const CONFIG = 'title: Stranger Notes\norigin: https://notes.example.org/\n';

// What tells the two languages of each fixed route apart.
const FIXED_ROUTES = [
  { route: 'about', chinese: '页面如何来到这里', english: 'How pages get here' },
  { route: 'privacy', chinese: '这个站点不做什么', english: 'What this site does not do' },
] as const;

const MSW_NOTE = [
  '# Mocking the Network',
  '',
  "A test double replaces the network. In prose, `import { setupServer } from 'msw/node'` sets up a server.",
  '',
  '```js',
  "import { setupServer } from 'msw/node';",
  'const server = setupServer();',
  '```',
  '',
  'Mock Service Worker is a normal library, not a private path.',
  '',
].join('\n');

test('a stranger\'s msw content and metadata-bearing images survive a release build clean', async () => {
  await withScratch('goal-0014-stranger-', async (root) => {
    const sources = {
      'photo.jpg': await taggedLargerCandidateJpeg(),
      'station.png': await taggedPassthroughPng(),
      'logo.webp': await taggedFixture('webp'),
      'shot.avif': await taggedFixture('avif'),
    };
    const pictures = Object.keys(sources).map((name) => `![${name.split('.')[0]}](${name})`);

    initRepo(root);
    writeTree(root, {
      'msw.md': MSW_NOTE,
      'images.md': `# Pictures\n\n${pictures.join('\n\n')}\n`,
      'publish.config.yaml': CONFIG,
      ...sources,
    });
    commitReviewedPublishSet(root);

    const [release, localized] = await Promise.all([
      runAncAsync(root, ['build', '--release'], { env: gitEnv() }),
      // Configured as `language: zh-CN`. Fixed prose follows that alone, so any such corpus serves.
      unicodeSite(),
    ]);
    assert.equal(release.status, 0, `release build failed:\n${release.output}`);
    assert.match(release.output, /residue scan ok/, 'the build did not report a residue scan');
    assert.match(release.output, /secret scan ok/, 'the build did not report a secret scan');

    // The msw note published, in prose and in a fence. The HTML text is the
    // author's content; the absence of a build failure is the property, and
    // this is the non-vacuity check that the note was not silently withheld.
    const mswHtml = readFileSync(join(root, 'dist', 'notes', 'msw', 'index.html'), 'utf8');
    assert.ok(mswHtml.includes('msw/node'), 'the published note lost the msw import');
    assert.ok(mswHtml.includes('Mock Service Worker'), 'the published note lost its prose');

    // English is the default for an unconfigured build.
    const englishAbout = readFileSync(join(root, 'dist', 'about', 'index.html'), 'utf8');
    assert.match(englishAbout, /<html[^>]*lang="en"/);
    assert.ok(englishAbout.includes(FIXED_ROUTES[0].english), 'the default about page is not English');

    // Every declared asset exists, is content-addressed, and carries neither
    // marker. The source check is the positive control.
    const assetNames = readdirSync(join(root, 'dist', '_assets')).sort();
    assert.equal(assetNames.length, 4, `expected four published assets, got: ${assetNames.join(', ')}`);
    const extensions = new Set(assetNames.map((name) => name.slice(name.lastIndexOf('.'))));
    assert.deepEqual([...extensions].sort(), ['.avif', '.jpg', '.png', '.webp']);

    for (const name of assetNames) {
      const bytes = readFileSync(join(root, 'dist', '_assets', name));
      const digest = createHash('sha256').update(bytes).digest('hex');
      assert.ok(name.startsWith(`${digest}-`), `${name} is not named by the digest of its own bytes`);
      assert.ok(!bytes.includes(Buffer.from(EXIF_MARKER)), `${name} still contains the EXIF marker`);
      assert.ok(!bytes.includes(Buffer.from(XMP_MARKER)), `${name} still contains the XMP marker`);
    }

    for (const [name, markers] of [
      ['photo.jpg', [EXIF_MARKER, XMP_MARKER]],
      ['station.png', [EXIF_MARKER, XMP_MARKER]],
      ['logo.webp', [EXIF_MARKER]],
      ['shot.avif', [EXIF_MARKER]],
    ] as const) {
      for (const marker of markers) {
        assert.ok(sources[name].includes(Buffer.from(marker)), `the ${name} fixture lost its ${marker} marker`);
      }
    }

    // The build did not mutate the author's files.
    assert.ok(
      readFileSync(join(root, 'photo.jpg')).includes(Buffer.from(EXIF_MARKER)),
      'the build rewrote the source JPEG instead of the emitted copy',
    );

    // Configuration does not enter the publish set, so no second review is due.
    const ledger = readFileSync(join(root, '.publish-set.json'), 'utf8');
    writeTree(root, { 'publish.config.yaml': `${CONFIG}language: zh-CN\n` });
    const reviewed = await runAncAsync(root, ['review'], { env: gitEnv() });
    assert.equal(reviewed.status, 0, reviewed.output);
    assert.equal(readFileSync(join(root, '.publish-set.json'), 'utf8'), ledger);

    // The shared corpus is other tests' to grow. A note quoting either language's
    // marker could answer for the fixed prose below.
    const notes = buildContent(localized);
    const quoted = readdirSync(notes, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.md'))
      .map((name) => readFileSync(join(notes, name), 'utf8'));
    assert.ok(quoted.length > 0, 'the shared corpus has no notes to check');
    for (const marker of FIXED_ROUTES.flatMap(({ chinese, english }) => [chinese, english])) {
      assert.ok(!quoted.some((note) => note.includes(marker)), `a shared note quotes "${marker}"`);
    }

    // `language: zh-CN` localizes both fixed routes.
    for (const { route, chinese, english } of FIXED_ROUTES) {
      const html = readFileSync(join(localized, route, 'index.html'), 'utf8');
      assert.match(html, /<html[^>]*lang="zh-CN"/, `the ${route} page is not marked zh-CN`);
      assert.ok(html.includes(chinese), `the ${route} page did not localize`);
      assert.ok(!html.includes(english), `the ${route} page kept its English prose`);
    }
  });
}, 300_000);
