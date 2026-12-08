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
 * The build is a release build because that is the gate that runs the residue
 * and secret scanners; an ordinary build would prove less.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  EXIF_MARKER,
  XMP_MARKER,
  taggedFixture,
  taggedLargerCandidateJpeg,
  taggedPassthroughPng,
} from './support/metadata.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BINARY = join(ROOT, 'bin', 'anc.mjs');

const CONFIG = 'title: Stranger Notes\norigin: https://notes.example.org/\n';

/** A scratch repository removed however its callback returns. */
async function scratch<T>(prefix: string, body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', ['-c', 'core.excludesFile=', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
}

function put(root: string, relativePath: string, body: string | Uint8Array): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function cli(cwd: string, args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [BINARY, ...args], { cwd, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** A committed notes repository whose publish-set review is current. */
function repository(root: string, files: Record<string, string | Uint8Array>, config = CONFIG): void {
  for (const [relativePath, body] of Object.entries(files)) put(root, relativePath, body);
  put(root, 'publish.config.yaml', config);
  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'notes']);
  const review = cli(root, ['review']);
  assert.equal(review.status, 0, `review failed:\n${review.output}`);
  git(root, ['add', '.publish-set.json']);
  git(root, ['commit', '--quiet', '-m', 'publish set']);
}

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
  await scratch('goal-0014-stranger-', async (root) => {
    const sources = {
      'photo.jpg': await taggedLargerCandidateJpeg(),
      'station.png': await taggedPassthroughPng(),
      'logo.webp': await taggedFixture('webp'),
      'shot.avif': await taggedFixture('avif'),
    };

    repository(root, {
      'msw.md': MSW_NOTE,
      'images.md': [
        '# Pictures',
        '',
        '![photo](photo.jpg)',
        '',
        '![station](station.png)',
        '',
        '![logo](logo.webp)',
        '',
        '![shot](shot.avif)',
        '',
      ].join('\n'),
      ...sources,
    });

    const release = cli(root, ['build', '--release']);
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
    assert.ok(englishAbout.includes('How pages get here'), 'the default about page is not English');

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

    assert.ok(sources['photo.jpg'].includes(Buffer.from(EXIF_MARKER)), 'the JPEG fixture lost its marker');
    assert.ok(sources['photo.jpg'].includes(Buffer.from(XMP_MARKER)), 'the JPEG fixture lost its XMP marker');
    assert.ok(sources['station.png'].includes(Buffer.from(EXIF_MARKER)), 'the PNG fixture lost its marker');
    assert.ok(sources['station.png'].includes(Buffer.from(XMP_MARKER)), 'the PNG fixture lost its XMP marker');
    assert.ok(sources['logo.webp'].includes(Buffer.from(EXIF_MARKER)), 'the WebP fixture lost its marker');
    assert.ok(sources['shot.avif'].includes(Buffer.from(EXIF_MARKER)), 'the AVIF fixture lost its marker');

    // The build did not mutate the author's files.
    assert.ok(
      readFileSync(join(root, 'photo.jpg')).includes(Buffer.from(EXIF_MARKER)),
      'the build rewrote the source JPEG instead of the emitted copy',
    );

    // `language: zh-CN` localizes both fixed routes. The publish set is
    // unaffected by configuration, so no second review is required.
    put(root, 'publish.config.yaml', `${CONFIG}language: zh-CN\n`);
    const localized = cli(root, ['build', '--release']);
    assert.equal(localized.status, 0, `localized release build failed:\n${localized.output}`);
    const chineseAbout = readFileSync(join(root, 'dist', 'about', 'index.html'), 'utf8');
    const chinesePrivacy = readFileSync(join(root, 'dist', 'privacy', 'index.html'), 'utf8');
    assert.match(chineseAbout, /<html[^>]*lang="zh-CN"/);
    assert.match(chinesePrivacy, /<html[^>]*lang="zh-CN"/);
    assert.ok(chineseAbout.includes('页面如何来到这里'), 'the about page did not localize');
    assert.ok(chinesePrivacy.includes('这个站点不做什么'), 'the privacy page did not localize');
    assert.ok(!chineseAbout.includes('How pages get here'), 'the about page kept its English prose');
    assert.ok(!chinesePrivacy.includes('What this site does not do'), 'the privacy page kept its English prose');
  });
}, 300_000);
