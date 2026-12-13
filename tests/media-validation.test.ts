/**
 * Media validation: unauthorized/corrupt/oversized/symlink refusals, disclosure
 * boundaries, documented-HTML inertness, fixture asset parity, header dimension
 * parsing, and upright emitted-dimension recording.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { ContentArtifact } from '../src/lib/schema.ts';
import { imageDimensions, imageExtension, sniffImageFormat } from '../src/lib/media.ts';
import { MEDIA_LIMITS } from '../src/lib/media-codec.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import {
  AVIF,
  AVIF_PRIMARY_ISPE_NOT_FIRST,
  AVIF_PRIMARY_ISPE_UNASSOCIATED,
  GIF_ANIMATED,
  JPEG,
  NOT_AN_IMAGE,
  ORIENTATION_1_JPEG,
  ORIENTED_AVIF,
  ORIENTED_AVIF_MIRROR,
  ORIENTED_JPEG,
  ORIENTED_PNG,
  ORIENTED_WEBP,
  PNG_SECOND,
  PNG_UNICODE,
  WEBP_ANIMATED,
  WEBP_LOSSLESS,
  WEBP_LOSSY,
  WEBP_LOSSY_WIDE,
} from './support/media.ts';
import {
  declaredAssets,
  expectMediaRefusal,
  produceMedia,
  sha256Hex,
  withMediaWorkspace,
} from './support/media-pipeline.ts';

test('every unauthorized local image is a build failure with its own reason', async () => {
  const oversized = new Uint8Array(MEDIA_LIMITS.maxSourceBytes + 1);
  oversized.set(PNG_UNICODE.subarray(0, 8));

  const rows: readonly {
    readonly name: string;
    readonly body: string;
    readonly files?: Record<string, Uint8Array>;
    readonly exclude?: string[];
    readonly label: string;
    readonly reason: string;
  }[] = [
    { name: 'missing', body: '![x](../assets/gone.png)', label: 'missing', reason: 'missing' },
    { name: 'missing-encoded', body: '![x](../assets/gone%23.png)', label: 'missing', reason: 'missing' },
    {
      name: 'encoded-separator',
      body: '![x](../assets/sub%2Fpic.png)',
      files: { 'assets/sub/pic.png': PNG_SECOND },
      label: 'missing',
      reason: 'missing',
    },
    {
      name: 'excluded',
      body: '![x](../assets/secret.png)',
      files: { 'assets/secret.png': PNG_SECOND },
      exclude: ['assets/secret.png'],
      label: 'excluded',
      reason: 'excluded',
    },
    {
      name: 'svg-named-text',
      body: '![x](../assets/vector.svg)',
      files: { 'assets/vector.svg': NOT_AN_IMAGE },
      label: 'unsupported file type',
      reason: 'unsupported',
    },
    {
      name: 'unsupported',
      body: '![x](../assets/notes.txt)',
      files: { 'assets/notes.txt': NOT_AN_IMAGE },
      label: 'unsupported file type',
      reason: 'unsupported',
    },
    {
      name: 'corrupt',
      body: '![x](../assets/broken.png)',
      files: { 'assets/broken.png': PNG_UNICODE.subarray(0, 8) },
      label: 'corrupt or undecodable',
      reason: 'corrupt',
    },
    {
      name: 'too-large',
      body: '![x](../assets/huge.png)',
      files: { 'assets/huge.png': oversized },
      label: 'over the size limit',
      reason: 'too-large',
    },
    { name: 'escape', body: '![x](../../outside.png)', label: 'outside the content root', reason: 'outside' },
    {
      name: 'html',
      body: '<img src="assets/chart.png" alt="handwritten">',
      files: { 'assets/chart.png': PNG_SECOND },
      label: 'unsupported HTML image form',
      reason: 'html-form',
    },
    {
      name: 'html-file',
      body: '<img src="file:///etc/passwd" alt="handwritten">',
      label: 'unsupported HTML image form',
      reason: 'html-form',
    },
    {
      name: 'html-javascript',
      body: '<img src="java\tscript:alert(1)" alt="handwritten">',
      label: 'unsupported HTML image form',
      reason: 'html-form',
    },
    {
      name: 'html-vbscript',
      body: '<img src="vbscript:msgbox(1)" alt="handwritten">',
      label: 'unsupported HTML image form',
      reason: 'html-form',
    },
    {
      name: 'html-whitespace',
      body: '<img src="   " alt="handwritten">',
      label: 'unsupported HTML image form',
      reason: 'html-form',
    },
    {
      name: 'html-no-src',
      body: '<img alt="handwritten">',
      label: 'unsupported HTML image form',
      reason: 'html-form',
    },
  ];

  for (const row of rows) {
    await withMediaWorkspace(
      `media-fail-${row.name}-`,
      { ...row.files, 'notes/a.md': `# A\n\n${row.body}\n` },
      async (workspace) => {
        const failure = await expectMediaRefusal(workspace, row.exclude ?? []);
        assert.equal(failure.code, 'image-not-publishable', `${row.name}: unexpected failure code`);
        assert.match(failure.message, new RegExp(row.label), `${row.name}: ${failure.message}`);
        assert.match(failure.detail, new RegExp(`\\(${row.reason}\\)`), `${row.name}: ${failure.detail}`);
        assert.ok(!failure.message.includes('a.md'), `${row.name}: the public message named the note file`);
        assert.equal(existsSync(join(workspace.out, 'assets')), false, `${row.name}: a failed build staged bytes`);
      },
    );
  }
});

test.skipIf(process.platform === 'win32' || (process.getuid?.() ?? 1) === 0)(
  'an oversized source is rejected from its size before it is read',
  async () => {
    await withMediaWorkspace(
      'media-too-large-stat-',
      { 'notes/a.md': '# A\n\n![x](../assets/huge.png)\n' },
      async (workspace) => {
        const path = join(workspace.content, 'assets', 'huge.png');
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '');
        truncateSync(path, MEDIA_LIMITS.maxSourceBytes + 1);
        chmodSync(path, 0o000);

        const failure = await expectMediaRefusal(workspace);
        assert.equal(failure.code, 'image-not-publishable');
        assert.match(failure.message, /over the size limit/, failure.message);
        assert.match(failure.detail, /\(too-large\)/, failure.detail);
        assert.ok(!failure.message.includes('huge'));
      },
    );
  },
);

test('the public failure breakdown keeps the documented reason order', async () => {
  await withMediaWorkspace(
    'media-reason-order-',
    {
      'assets/broken.png': PNG_UNICODE.subarray(0, 8),
      'notes/a.md': '# A\n\n![corrupt](../assets/broken.png)\n\n![gone](../assets/gone.png)\n',
    },
    async (workspace) => {
      const failure = await expectMediaRefusal(workspace);
      assert.match(failure.message, /1 missing, 1 corrupt or undecodable/, failure.message);
    },
  );
});

test('an <img> a note only documents is not a reference, and does not fail the build', async () => {
  await withMediaWorkspace(
    'media-documented-',
    {
      'a.md': [
        '# A',
        '',
        '<!-- <img src="assets/missing.png" alt="shown, never requested"> -->',
        '',
        'An inline `<img src="assets/missing.png">` span.',
        '',
        '```html',
        '<img src="assets/missing.png" alt="documented">',
        '```',
        '',
      ].join('\n'),
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      assert.deepEqual(produced.artifact.assets ?? [], []);
      const markdown = produced.markdown.get('a')!;
      assert.ok(markdown.includes('<!-- <img src="assets/missing.png"'));
      assert.ok(markdown.includes('`<img src="assets/missing.png">`'));
      assert.ok(markdown.includes('<img src="assets/missing.png" alt="documented">'));
    },
  );
});

test('a symlink whose target leaves the content root is refused without reading it', async () => {
  await withMediaWorkspace(
    'media-symlink-',
    {
      'inside/ok.png': PNG_SECOND,
      'notes/a.md': '# A\n\n![out](../escaping.png)\n\n![in](../inside/ok.png)\n',
    },
    async (workspace) => {
      const outside = join(workspace.root, 'outside.png');
      writeFileSync(outside, PNG_UNICODE);
      symlinkSync(outside, join(workspace.content, 'escaping.png'));

      const failure = await expectMediaRefusal(workspace);
      assert.match(failure.detail, /\(outside\)/, failure.detail);
      assert.match(failure.detail, /escaping\.png/);
    },
  );
});

test('media referenced only by a withheld note, and unreferenced media, never reach the output', async () => {
  await withMediaWorkspace(
    'media-withheld-',
    {
      'assets/only-withheld.png': PNG_UNICODE,
      'assets/unreferenced.png': PNG_SECOND,
      'a.md': '# A\n\nProse only.\n',
      'drafts/hidden.md': '---\npublish: false\n---\n\n# Hidden\n\n![x](../assets/only-withheld.png)\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      assert.deepEqual(produced.artifact.assets ?? [], []);
      assert.equal(existsSync(join(workspace.out, 'assets')), false);
      const artifactText = readFileSync(join(workspace.out, 'content.json'), 'utf8');
      assert.ok(!artifactText.includes('only-withheld'));
      assert.ok(!artifactText.includes('unreferenced'));
    },
  );
});

test('the committed fixture corpus declares exactly the assets it ships', async () => {
  const fixture = new URL('./fixtures/', import.meta.url);
  const artifact = JSON.parse(readFileSync(new URL('valid-corpus.json', fixture), 'utf8')) as ContentArtifact;
  const declared = declaredAssets(artifact);
  assert.ok(declared.length >= 2, 'the fixture corpus exercises no local images');

  const directory = new URL('assets/', fixture);
  assert.deepEqual(
    readdirSync(directory).sort(),
    declared.map((asset) => `${asset.digest}-${asset.fileName}`).sort(),
  );
  for (const asset of declared) {
    const bytes = readFileSync(new URL(`${asset.digest}-${asset.fileName}`, directory));
    assert.equal(sha256Hex(bytes), asset.digest);
    const format = sniffImageFormat(bytes);
    assert.ok(format);
    assert.equal(imageExtension(format), asset.fileName.slice(asset.fileName.lastIndexOf('.')));
    const dimensions = imageDimensions(bytes, format);
    assert.equal(asset.width, dimensions?.width);
    assert.equal(asset.height, dimensions?.height);
  }
  const references = artifact.entries.flatMap((entry) =>
    [...entry.markdown.matchAll(/\/_assets\/[^\s)"'<>]+/g)].map((match) => match[0]),
  );
  for (const { url } of artifact.assets ?? []) {
    assert.ok(references.includes(url), `${url} is declared but no entry references it`);
  }
});

test('every supported raster header yields its own pixel size, and a truncated one yields none', () => {
  const rows: readonly (readonly ['png' | 'jpeg' | 'gif' | 'webp' | 'avif', Uint8Array, { width: number; height: number }])[] = [
    ['png', PNG_UNICODE, { width: 8, height: 6 }],
    ['jpeg', JPEG, { width: 8, height: 6 }],
    ['gif', GIF_ANIMATED, { width: 4, height: 4 }],
    ['webp', WEBP_ANIMATED, { width: 4, height: 4 }],
    ['webp', WEBP_LOSSLESS, { width: 12, height: 20 }],
    ['webp', WEBP_LOSSY, { width: 12, height: 20 }],
    ['webp', WEBP_LOSSY_WIDE, { width: 333, height: 47 }],
    ['avif', AVIF, { width: 8, height: 6 }],
  ];
  for (const [format, bytes, expected] of rows) {
    assert.deepEqual(imageDimensions(bytes, format), expected);
    for (const length of [0, 4, 8]) {
      assert.equal(imageDimensions(bytes.subarray(0, Math.min(length, bytes.length)), format), undefined);
    }
  }
  for (const [format, bytes] of [
    ['jpeg', ORIENTED_JPEG],
    ['webp', ORIENTED_WEBP],
    ['png', ORIENTED_PNG],
    ['avif', ORIENTED_AVIF],
    ['avif', ORIENTED_AVIF_MIRROR],
  ] as const) {
    assert.equal(imageDimensions(bytes, format), undefined);
  }
  assert.deepEqual(imageDimensions(ORIENTATION_1_JPEG, 'jpeg'), { width: 8, height: 6 });
  assert.deepEqual(imageDimensions(AVIF_PRIMARY_ISPE_NOT_FIRST, 'avif'), { width: 8, height: 6 });
  assert.equal(imageDimensions(AVIF_PRIMARY_ISPE_UNASSOCIATED, 'avif'), undefined);

  const withTem = new Uint8Array([JPEG[0]!, JPEG[1]!, 0xff, 0x01, ...JPEG.subarray(2)]);
  assert.deepEqual(imageDimensions(withTem, 'jpeg'), { width: 8, height: 6 });
  const sosBeforeFrame = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, ...Array<number>(14).fill(0),
    0xff, 0xda, 0x00, 0x0c, ...Array<number>(10).fill(0),
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.equal(imageDimensions(sosBeforeFrame, 'jpeg'), undefined);
  assert.equal(imageDimensions(PNG_UNICODE.subarray(0, 8), 'png'), undefined);
});

test('the producer records dimensions from the emitted bytes, and an oriented transcode publishes upright', async () => {
  await withMediaWorkspace(
    'media-dimensions-',
    {
      'assets/one.png': PNG_UNICODE,
      'assets/photo.jpeg': JPEG,
      'assets/anim.gif': GIF_ANIMATED,
      'assets/anim.webp': WEBP_ANIMATED,
      'assets/lossless.webp': WEBP_LOSSLESS,
      'assets/still.avif': AVIF,
      'assets/oriented.jpg': ORIENTED_JPEG,
      'notes/a.md': [
        '# A',
        '',
        '![one](../assets/one.png)',
        '',
        '![two](../assets/photo.jpeg)',
        '',
        '![three](../assets/anim.gif)',
        '',
        '![four](../assets/anim.webp)',
        '',
        '![five](../assets/still.avif)',
        '',
        '![six](../assets/lossless.webp)',
        '',
        '![an oriented photograph](../assets/oriented.jpg)',
        '',
      ].join('\n'),
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const assets = declaredAssets(produced.artifact);
      const expected: readonly (readonly [string, number, number])[] = [
        ['one.webp', 8, 6],
        ['photo.webp', 8, 6],
        ['anim.gif', 4, 4],
        ['anim.webp', 4, 4],
        ['lossless.webp', 12, 20],
        ['still.avif', 8, 6],
        ['oriented.webp', 6, 8],
      ];
      for (const [fileName, width, height] of expected) {
        const asset = assets.find((candidate) => candidate.fileName === fileName);
        assert.ok(asset, `${fileName} published nothing`);
        assert.equal(asset.width, width, `${fileName}: width`);
        assert.equal(asset.height, height, `${fileName}: height`);
        const staged = produced.staged.get(`${asset.digest}-${asset.fileName}`)!;
        assert.deepEqual(imageDimensions(staged, sniffImageFormat(staged)!), { width, height });
      }

      const declared = produced.artifact.assets ?? [];
      const dimensions = new Map(
        declared.flatMap((asset) =>
          asset.width === undefined || asset.height === undefined
            ? []
            : [[asset.url, { width: asset.width, height: asset.height }] as const],
        ),
      );
      const rendered = await renderMarkdown(produced.markdown.get('notes-a')!, {
        publishedAssets: new Set(declared.map((asset) => asset.url)),
        assetDimensions: dimensions,
      });
      assert.match(rendered.html, /width="8" height="6"/, rendered.html);
      assert.match(rendered.html, /width="4" height="4"/, rendered.html);
      assert.match(rendered.html, /width="6" height="8"/, rendered.html);
    },
  );
});
