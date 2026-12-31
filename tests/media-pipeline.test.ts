/**
 * Media pipeline: asset resolution precedence, deduplication, deterministic
 * builds, format policy, URL encoding, and syntax forms over real bytes.
 *
 * Refusals, privacy/withholding, fixture integrity, and header/emitted
 * dimensions live in `tests/media-validation.test.ts`.
 */

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import sharp from 'sharp';

import { parseAssetUrl, sniffImageFormat, imageExtension } from '../src/lib/media.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import {
  AVIF,
  GIF_ANIMATED,
  JPEG,
  PNG_SCREENSHOT,
  PNG_SECOND,
  PNG_UNICODE,
  WEBP_ANIMATED,
} from './support/media.ts';
import { writeBytes } from './support/scratch.ts';
import {
  assetReferencesIn,
  declaredAssets,
  expectMediaRefusal,
  produceMedia,
  sha256Hex,
  withMediaWorkspace,
} from './support/media-pipeline.ts';

test('resolution is note-relative first, then content-root, and an explicit path does not fall through', async () => {
  await withMediaWorkspace(
    'media-precedence-',
    {
      'notes/pic.png': PNG_UNICODE,
      'pic.png': PNG_SECOND,
      'root-only.png': PNG_SECOND,
      'notes/a.md': [
        '# A',
        '',
        'Bare ![near](pic.png) here.',
        'Explicit ![explicit](./pic.png) here.',
        'Rooted ![root](root-only.png) here.',
        'Anchored ![anchored](/root-only.png) here.',
        '',
      ].join('\n'),
      'root.md': '# Root\n\nBare ![from-root](pic.png) here.\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const assets = declaredAssets(produced.artifact);
      assert.equal(assets.length, 2, 'the corpus produced an unexpected number of assets');

      const near = produced.markdown.get('notes-a')!;
      const dimsOf = (label: string): readonly [number, number] => {
        const match = new RegExp(`!\\[${label}\\]\\((/[^)]+)\\)`).exec(near);
        assert.ok(match, `${label}: no published URL`);
        const asset = produced.artifact.assets!.find((candidate) => candidate.url === match[1])!;
        assert.ok(asset, `${match[1]}: not declared`);
        return [asset.width ?? 0, asset.height ?? 0];
      };

      assert.deepEqual(dimsOf('near'), [8, 6], 'the note-relative file did not publish');
      assert.deepEqual(dimsOf('explicit'), [8, 6], 'the explicit note-relative file did not publish');
      assert.deepEqual(dimsOf('root'), [5, 5], 'the content-root file did not publish');
      assert.deepEqual(dimsOf('anchored'), [5, 5], 'the anchored root file did not publish');
      assert.match(produced.markdown.get('root')!, /!\[from-root\]\(\/_assets\//, 'a root note resolved somewhere else');
      assert.ok([...produced.staged.values()].every((bytes) => sniffImageFormat(bytes) === 'webp'));
    },
  );

  await withMediaWorkspace(
    'media-explicit-',
    {
      'root-file.png': PNG_SECOND,
      'notes/bare.md': '# Bare\n\n![bare](root-file.png)\n',
      'notes/explicit.md': '# Explicit\n\n![explicit](./root-file.png)\n',
    },
    async (workspace) => {
      const failure = await expectMediaRefusal(workspace);
      assert.match(failure.detail, /notes\/explicit\.md/, 'the report does not name the note that failed');
      assert.match(failure.detail, /\(missing\)/, 'the reported reason is not `missing`');
      assert.match(failure.message, /image reference/, 'the public message does not name the failure kind');
      assert.ok(!failure.message.includes('root-file'), 'the public message printed the private source path');
    },
  );
});

test('a reference that names no root or note file does not resolve by basename', async () => {
  await withMediaWorkspace(
    'media-basename-',
    { 'elsewhere/photo.png': PNG_SECOND, 'notes/a.md': '# A\n\n![unrelated](photo.png)\n' },
    async (workspace) => {
      const failure = await expectMediaRefusal(workspace);
      assert.match(failure.detail, /\(missing\)/, 'a basename elsewhere on disk was accepted');
    },
  );
});

test('identical bytes publish one asset, whatever name or how many references', async () => {
  await withMediaWorkspace(
    'media-dedupe-',
    {
      'assets/one.png': PNG_UNICODE,
      'assets/copy of one.png': PNG_UNICODE,
      'notes/shared.png': PNG_UNICODE,
      'notes/a.md': [
        '# A',
        '',
        'One ![one](../assets/one.png) here.',
        'Again ![again](../assets/one.png) here.',
        'Copy ![copy](../assets/copy%20of%20one.png) here.',
        'Beside ![beside](shared.png) here.',
        '',
      ].join('\n'),
      'notes/b.md': '# B\n\nElsewhere ![shared](shared.png) here.\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const assets = declaredAssets(produced.artifact);
      assert.equal(assets.length, 1, `identical bytes published ${assets.length} assets`);
      assert.equal(produced.staged.size, 1, 'the staged directory holds more than the one asset');
      const [asset] = assets;
      const stagedBytes = produced.staged.get(`${asset!.digest}-${asset!.fileName}`);
      assert.ok(stagedBytes, 'the declared asset was not staged under its own digest');
      assert.equal(asset!.digest, sha256Hex(stagedBytes), 'the URL digest does not hash the staged bytes');
      assert.equal(sniffImageFormat(stagedBytes), 'webp', 'the identical PNGs did not become one WebP candidate');
      assert.ok(stagedBytes.length < PNG_UNICODE.length, 'the accepted candidate is not smaller than the source');
      assert.match(asset!.fileName, /one\.webp$/, `the published name lost its identity: ${asset!.fileName}`);
      for (const slug of ['notes-a', 'notes-b']) {
        const urls = assetReferencesIn(produced.markdown.get(slug)!);
        assert.ok(urls.length > 0, `${slug} published no image`);
        for (const url of urls) assert.equal(url, asset!.url, `${slug} points at ${url}`);
      }
    },
  );
});

test('two unchanged builds produce identical artifact bytes, URLs, names and pixels', async () => {
  await withMediaWorkspace(
    'media-determinism-',
    {
      'assets/图 表 one.png': PNG_UNICODE,
      'assets/photo.jpeg': JPEG,
      'notes/a.md': '# A\n\n![one](../assets/%E5%9B%BE%20%E8%A1%A8%20one.png)\n\n![two](../assets/photo.jpeg)\n',
    },
    async (workspace) => {
      const first = await produceMedia(workspace);
      const firstArtifact = readFileSync(join(workspace.out, 'content.json'));
      const firstFiles = new Map(first.staged);
      rmSync(join(workspace.out, 'content.json'));
      rmSync(join(workspace.out, 'assets'), { recursive: true });

      const second = await produceMedia(workspace);
      assert.ok(firstArtifact.equals(readFileSync(join(workspace.out, 'content.json'))));
      assert.deepEqual([...second.staged.keys()].sort(), [...firstFiles.keys()].sort());
      for (const [name, bytes] of firstFiles) assert.ok(bytes.equals(second.staged.get(name)!));
      assert.deepEqual(second.artifact.assets, first.artifact.assets);
    },
  );
});

test('two sources that encode to identical bytes publish one asset', async () => {
  const one = await sharp(PNG_SCREENSHOT).jpeg({ quality: 92 }).toBuffer();
  const two = await sharp(PNG_SCREENSHOT).jpeg({ quality: 92 }).withExif({ IFD0: { Copyright: 'two' } }).toBuffer();
  assert.ok(!one.equals(two), 'the two sources are byte-identical, so this is the source-digest case');

  await withMediaWorkspace(
    'media-dedupe-emitted-',
    {
      'assets/one.jpg': one,
      'assets/two.jpg': two,
      'notes/a.md': '# A\n\n![one](../assets/one.jpg)\n\n![two](../assets/two.jpg)\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const assets = declaredAssets(produced.artifact);
      assert.equal(assets.length, 1, `${assets.length} emitted-identical sources published separately`);
      assert.equal(produced.staged.size, 1, 'the staging directory holds more than one copy');
      const [asset] = assets;
      assert.equal(asset!.fileName, 'one.webp', 'the first deterministic source name did not win');
      const references = assetReferencesIn(produced.markdown.get('notes-a')!);
      assert.equal(references.length, 2);
      for (const reference of references) assert.equal(reference, asset!.url);
      assert.notEqual(asset!.digest, sha256Hex(one));
      assert.notEqual(asset!.digest, sha256Hex(two));
    },
  );
});

test('every supported format publishes under the policy row it belongs to', async () => {
  const sources: readonly (readonly [string, Uint8Array])[] = [
    ['assets/one.png', PNG_UNICODE],
    ['assets/photo.jpeg', JPEG],
    ['assets/anim.gif', GIF_ANIMATED],
    ['assets/anim.webp', WEBP_ANIMATED],
    ['assets/still.avif', AVIF],
  ];
  const files: Record<string, string | Uint8Array> = Object.fromEntries(sources);
  files['notes/a.md'] = `# A\n\n${sources
    .map(([path]) => path.slice('assets/'.length))
    .map((name) => `![${name}](../assets/${name})`)
    .join('\n\n')}\n`;

  await withMediaWorkspace('media-formats-', files, async (workspace) => {
    const produced = await produceMedia(workspace);
    assert.equal(produced.staged.size, sources.length, 'a format did not publish');
    const assets = declaredAssets(produced.artifact);

    for (const [path, bytes] of sources) {
      const sourceFormat = sniffImageFormat(bytes);
      assert.ok(sourceFormat, `${path} is not a supported image by its bytes`);
      const emitted = sourceFormat === 'png' || sourceFormat === 'jpeg';
      const extension = emitted ? '.webp' : imageExtension(sourceFormat);
      const stem = path.slice('assets/'.length).replace(/\.[^.]+$/, '');
      const asset = assets.find((candidate) => candidate.fileName === `${stem}${extension}`);
      assert.ok(asset, `${path} did not publish under ${stem}${extension}`);
      const stagedBytes = produced.staged.get(`${asset.digest}-${asset.fileName}`);
      assert.ok(stagedBytes, `${path} staged under an unexpected name`);
      assert.equal(sha256Hex(stagedBytes), asset.digest);
      if (emitted) {
        assert.equal(sniffImageFormat(stagedBytes), 'webp', `${path} did not publish a WebP candidate`);
        assert.notEqual(asset.digest, sha256Hex(bytes), `${path} published its source under a WebP name`);
        assert.ok(stagedBytes.length < bytes.length, `${path}: a larger candidate was accepted`);
      } else {
        assert.equal(asset.digest, sha256Hex(bytes), `${path} was re-encoded`);
        assert.ok(stagedBytes.equals(Buffer.from(bytes)), `${path} was not copied byte-identically`);
      }
      assert.equal(asset.fileName.slice(asset.fileName.lastIndexOf('.')), extension);
    }

    const gifPages = (await sharp(Buffer.from(GIF_ANIMATED)).metadata()).pages ?? 1;
    assert.ok(gifPages >= 3, `the GIF fixture has ${gifPages} page(s), not a real animation`);
    assert.ok(Buffer.from(GIF_ANIMATED).includes(Buffer.from('NETSCAPE2.0')));
    assert.ok(Buffer.from(WEBP_ANIMATED).includes(Buffer.from('ANIM')));
  });
});

test('changing a source image changes the public reference and the published bytes', async () => {
  await withMediaWorkspace(
    'media-change-',
    {
      'assets/chart.png': PNG_SECOND,
      'notes/a.md': '# A\n\n![chart](../assets/chart.png)\n',
      'notes/b.md': '# B\n\n![the same chart](assets/chart.png)\n',
    },
    async (workspace) => {
      const first = await produceMedia(workspace);
      const [before] = declaredAssets(first.artifact);
      assert.ok(before);
      const beforeBytes = first.staged.get(`${before.digest}-${before.fileName}`);
      assert.ok(beforeBytes);
      assert.equal(sha256Hex(beforeBytes), before.digest);

      rmSync(join(workspace.out, 'content.json'));
      rmSync(join(workspace.out, 'assets'), { recursive: true, force: true });
      writeBytes(workspace.content, 'assets/chart.png', PNG_UNICODE);

      const second = await produceMedia(workspace);
      const [after] = declaredAssets(second.artifact);
      assert.ok(after);
      assert.notEqual(after.digest, before.digest, 'the published URL survived a source change');
      const afterBytes = second.staged.get(`${after.digest}-${after.fileName}`);
      assert.ok(afterBytes);
      assert.equal(sha256Hex(afterBytes), after.digest);
      assert.notEqual(after.digest, sha256Hex(PNG_UNICODE));
      assert.deepEqual([...second.staged.keys()], [`${after.digest}-${after.fileName}`]);
      for (const slug of ['notes-a', 'notes-b']) {
        assert.ok(second.markdown.get(slug)!.includes(after.url));
        assert.ok(!second.markdown.get(slug)!.includes(before.digest));
      }
    },
  );
});

test('a source named like another format publishes under the format its bytes are', async () => {
  await withMediaWorkspace(
    'media-misnamed-',
    { 'assets/diagram.jpg': PNG_SECOND, 'notes/a.md': '# A\n\n![diagram](../assets/diagram.jpg)\n' },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const [asset] = declaredAssets(produced.artifact);
      assert.ok(asset);
      assert.match(asset.fileName, /\.webp$/);
      assert.equal(sniffImageFormat(produced.staged.get(`${asset.digest}-${asset.fileName}`)!), 'webp');
    },
  );
});

test('spaces and Unicode in a path publish through both legal destination spellings', async () => {
  await withMediaWorkspace(
    'media-unicode-',
    {
      'assets/图 表 one.png': PNG_UNICODE,
      'notes/a.md': [
        '# A',
        '',
        'Angle brackets ![angle](<../assets/图 表 one.png>) here.',
        'Percent-encoded ![encoded](../assets/%E5%9B%BE%20%E8%A1%A8%20one.png) here.',
        '',
      ].join('\n'),
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const [asset] = declaredAssets(produced.artifact);
      assert.ok(asset);
      assert.equal(asset.fileName, '图 表 one.webp');
      assert.ok(asset.url.includes('%E5%9B%BE'), `the URL is not percent-encoded: ${asset.url}`);
      assert.ok(produced.staged.has(`${asset.digest}-${asset.fileName}`));
      assert.equal(produced.markdown.get('notes-a')!.split(asset.url).length - 1, 2);
    },
  );
});

test('a filename carrying a URL-reserved character resolves from its encoded destination', async () => {
  const rows: readonly {
    readonly label: string;
    readonly sourcePath: string;
    readonly linkPath: string;
    readonly bytes: Uint8Array;
    readonly fileName: string;
    readonly encoded: string;
    readonly passthrough: boolean;
  }[] = [
    { label: 'hash', sourcePath: 'assets/chart#one.png', linkPath: '../assets/chart%23one.png', bytes: PNG_UNICODE, fileName: 'chart#one.webp', encoded: 'chart%23one.webp', passthrough: false },
    { label: 'amp', sourcePath: 'assets/amp&one.png', linkPath: '../assets/amp%26one.png', bytes: PNG_SECOND, fileName: 'amp&one.webp', encoded: 'amp%26one.webp', passthrough: false },
    { label: 'query', sourcePath: 'assets/query?one.jpg', linkPath: '../assets/query%3Fone.jpg', bytes: JPEG, fileName: 'query?one.webp', encoded: 'query%3Fone.webp', passthrough: false },
    { label: 'percent', sourcePath: 'assets/percent%one.gif', linkPath: '../assets/percent%25one.gif', bytes: GIF_ANIMATED, fileName: 'percent%one.gif', encoded: 'percent%25one.gif', passthrough: true },
    { label: 'escape', sourcePath: 'assets/chart%23one.avif', linkPath: '../assets/chart%2523one.avif', bytes: AVIF, fileName: 'chart%23one.avif', encoded: 'chart%2523one.avif', passthrough: true },
  ];
  // Windows cannot create a file named `query?one.jpg`; the other rows are legal there.
  const expected = process.platform === 'win32' ? rows.filter((row) => row.label !== 'query') : rows;

  const files: Record<string, string | Uint8Array> = Object.fromEntries(
    expected.map((row) => [row.sourcePath, row.bytes]),
  );
  files['notes/a.md'] = [
    '# A',
    '',
    ...expected.flatMap((row) => [`${row.label} ![${row.label}](${row.linkPath})`, '']),
    'A real fragment ends the path: ![fragment](../assets/chart%23one.png#ignored)',
    '',
  ].join('\n');

  await withMediaWorkspace('media-reserved-', files, async (workspace) => {
    const produced = await produceMedia(workspace);
    const declared = produced.artifact.assets ?? [];
    assert.equal(declared.length, expected.length);
    const urlByFileName = new Map(declared.map((asset) => [parseAssetUrl(asset.url)!.fileName, asset.url]));
    assert.equal(urlByFileName.size, expected.length);
    const markdown = produced.markdown.get('notes-a')!;

    for (const row of expected) {
      const url = urlByFileName.get(row.fileName);
      assert.ok(url, `${row.label}: published nothing`);
      assert.ok(url.endsWith(`-${row.encoded}`), `${row.label}: ${url}`);
      assert.ok(!/[#?&]/.test(url), `${row.label}: a reserved character stayed raw in ${url}`);
      const asUrl = new URL(url, 'https://example.test');
      assert.equal(asUrl.hash, '');
      assert.equal(asUrl.search, '');
      const digest = parseAssetUrl(url)!.digest;
      const stagedName = `${digest}-${row.fileName}`;
      assert.equal(decodeURIComponent(asUrl.pathname), `/_assets/${stagedName}`);
      const staged = produced.staged.get(stagedName);
      assert.ok(staged, `${row.label}: ${stagedName} was not staged`);
      assert.equal(sha256Hex(staged), digest);
      if (row.passthrough) {
        assert.ok(staged.equals(Buffer.from(row.bytes)));
      } else {
        assert.equal(sniffImageFormat(staged), 'webp');
        assert.ok(staged.length < row.bytes.length);
      }
      assert.ok(markdown.includes(`![${row.label}](${url})`));
    }

    assert.ok(markdown.includes(`![fragment](${urlByFileName.get('chart#one.webp')!})`));

    const firstArtifact = readFileSync(join(workspace.out, 'content.json'));
    const firstNames = [...produced.staged.keys()].sort();
    rmSync(join(workspace.out, 'content.json'));
    rmSync(join(workspace.out, 'assets'), { recursive: true });
    const second = await produceMedia(workspace);
    assert.ok(firstArtifact.equals(readFileSync(join(workspace.out, 'content.json'))));
    assert.deepEqual(second.artifact.assets, produced.artifact.assets);
    assert.deepEqual([...second.staged.keys()].sort(), firstNames);
  });
});

test('reserved-character spellings of identical bytes still publish one asset', async () => {
  await withMediaWorkspace(
    'media-reserved-dedupe-',
    {
      'assets/pic#one.png': PNG_UNICODE,
      'assets/pic&one.png': PNG_UNICODE,
      'assets/pic%23one.png': PNG_UNICODE,
      'notes/a.md': '# A\n\n![hash](../assets/pic%23one.png)\n\n![amp](../assets/pic%26one.png)\n\n![escape](../assets/pic%2523one.png)\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const [asset] = declaredAssets(produced.artifact);
      assert.equal(declaredAssets(produced.artifact).length, 1);
      assert.equal(produced.staged.size, 1);
      const references = assetReferencesIn(produced.markdown.get('notes-a')!);
      assert.equal(references.length, 3);
      for (const reference of references) assert.equal(reference, asset!.url);
      assert.ok(produced.staged.has(`${asset!.digest}-${asset!.fileName}`));
    },
  );
});

test('reference-style images and image wikilinks publish through the same decision', async () => {
  await withMediaWorkspace(
    'media-syntax-',
    {
      'assets/chart.png': PNG_SECOND,
      'notes/a.md': '# A\n\nReference ![a chart][c] here.\n\nEmbed ![[assets/chart.png]] here.\n\n[c]: ../assets/chart.png\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      const [asset] = declaredAssets(produced.artifact);
      assert.ok(asset);
      const markdown = produced.markdown.get('notes-a')!;
      assert.ok(markdown.includes(`![a chart](${asset.url})`), markdown);
      assert.ok(markdown.includes(`[c]: ${asset.url}`), markdown);
      assert.deepEqual(
        markdown.split('\n').filter((line) => line.startsWith('[c]:')),
        [`[c]: ${asset.url}`],
      );
      assert.ok(markdown.includes(`![assets/chart.png](${asset.url})`), markdown);
      assert.equal(markdown.split(asset.url).length - 1, 3);
      const rendered = await renderMarkdown(markdown, { publishedAssets: new Set([asset.url]) });
      assert.doesNotMatch(rendered.html, /<figure|<figcaption/, rendered.html);
    },
  );
});

test('a title the author wrote survives republication', async () => {
  await withMediaWorkspace(
    'media-title-',
    { 'assets/photo.jpeg': JPEG, 'notes/a.md': '# A\n\n![P](../assets/photo.jpeg "A \\"quoted\\" caption")\n' },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      assert.match(produced.markdown.get('notes-a')!, /"A \\"quoted\\" caption"\)/);
    },
  );
});

test('remote and inline images are untouched, no asset is emitted, and nothing is fetched', async () => {
  await withMediaWorkspace(
    'media-remote-',
    {
      'notes/a.md': [
        '# A',
        '',
        'Remote ![r](https://example.test/pic.png) here.',
        'Inline ![i](data:image/png;base64,iVBORw0KGgo=) here.',
        '<img src="https://example.test/second.png" alt="raw remote">',
        '',
      ].join('\n'),
    },
    async (workspace) => {
      const original = globalThis.fetch;
      globalThis.fetch = () => {
        throw new Error('the build fetched a remote image');
      };
      try {
        const produced = await produceMedia(workspace);
        assert.deepEqual(produced.artifact.assets ?? [], []);
        assert.equal(produced.staged.size, 0);
        const markdown = produced.markdown.get('notes-a')!;
        assert.ok(markdown.includes('![r](https://example.test/pic.png)'));
        assert.ok(markdown.includes('data:image/png;base64,iVBORw0KGgo='));
        assert.ok(markdown.includes('<img src="https://example.test/second.png"'));
      } finally {
        globalThis.fetch = original;
      }
    },
  );
});

test('a raw remote image with ignored leading whitespace builds and keeps its src', async () => {
  const tags = [
    '<img src=" https://example.test/leading.png" alt="space">',
    '<img src="\thttps://example.test/tab.png" alt="tab">',
    '<img src="\nhttps://example.test/newline.png" alt="newline">',
    '<img src="HTTPS://EXAMPLE.TEST/UPPER.PNG" alt="upper">',
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">',
  ];

  await withMediaWorkspace(
    'media-html-remote-',
    { 'notes/a.md': `# A\n\n${tags.join('\n\n')}\n` },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      assert.deepEqual(produced.artifact.assets ?? [], []);
      assert.equal(produced.staged.size, 0);
      const markdown = produced.markdown.get('notes-a')!;
      const { html } = await renderMarkdown(markdown, { publishedAssets: new Set() });
      for (const src of [
        ' https://example.test/leading.png',
        '\thttps://example.test/tab.png',
        '\nhttps://example.test/newline.png',
        'HTTPS://EXAMPLE.TEST/UPPER.PNG',
        'data:image/png;base64,iVBORw0KGgo=',
      ]) {
        assert.ok(markdown.includes(`src="${src}"`), markdown);
        assert.ok(html.includes(`src="${src}"`), html);
      }
    },
  );
});

test('an image reference never becomes a note edge, and existing links keep theirs', async () => {
  await withMediaWorkspace(
    'media-edges-',
    {
      'assets/chart.png': PNG_SECOND,
      'beta.md': '# Beta\n',
      'a.md': '# A\n\n![chart](assets/chart.png)\n\nSee [beta](beta.md) and [[beta]].\n',
    },
    async (workspace) => {
      const produced = await produceMedia(workspace);
      assert.deepEqual(produced.outgoing.get('a'), ['beta']);
    },
  );
});
