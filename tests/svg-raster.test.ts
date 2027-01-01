/**
 * Goal 0012 SVG rasterization pipeline: hostile/benign fixture suites,
 * authorization ordering, sizing/downscaling, deduplication, determinism,
 * CSS URL/escape checks, font coverage, and unsupported-file classification.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import sharp from 'sharp';

import { imageDimensions, looksLikeSvg, parseAssetUrl, sniffImageFormat } from '../src/lib/media.ts';
import { coveredByCmap, missingCodePoints } from '../src/lib/font-coverage.ts';
import { inspectPresentationAttribute, inspectStyleAttribute, inspectStyleSheet } from '../src/lib/svg-css.ts';
import { inspectSvg, requiredCharacters } from '../src/lib/svg-policy.ts';
import { prepareSvg } from '../src/lib/svg-render.ts';
import type { SvgRefusalReason } from '../src/lib/svg-refusal.ts';
import { expectMediaRefusal, produceMedia, sha256Hex, withMediaWorkspace } from './support/media-pipeline.ts';
import { BENIGN_SIZES, svgFixture, svgFixtureNames } from './support/media-svg.ts';
import { writeBytes } from './support/scratch.ts';

const BENIGN = svgFixtureNames('benign');

const HOSTILE: Readonly<Record<string, SvgRefusalReason>> = {
  'doctype.svg': 'svg-doctype',
  'entity.svg': 'svg-doctype',
  'xinclude.svg': 'svg-xinclude',
  'script.svg': 'svg-script',
  'foreign-object.svg': 'svg-foreign',
  'event-handler.svg': 'svg-script',
  'animation.svg': 'svg-animation',
  'external-stylesheet.svg': 'svg-external',
  'css-import.svg': 'svg-css',
  'css-external-url.svg': 'svg-external',
  'css-data-url.svg': 'svg-data',
  'css-font-face.svg': 'svg-css',
  'nested-style.svg': 'svg-css',
  'style-attribute.svg': 'svg-external',
  'presentation-url.svg': 'svg-external',
  'xlink-network.svg': 'svg-external',
  'css-escaped-url.svg': 'svg-script',
  'local-file.svg': 'svg-external',
  'network.svg': 'svg-external',
  'data-asset.svg': 'svg-data',
  'invalid-xml.svg': 'svg-invalid',
  'foreign-namespace.svg': 'svg-foreign',
  'foreign-xhtml.svg': 'svg-foreign',
  'pixel-flood.svg': 'svg-workload',
  'filter-flood.svg': 'svg-workload',
  'filter-region.svg': 'svg-workload',
  'filter-region-exponent.svg': 'svg-workload',
  'filter-region-negative.svg': 'svg-workload',
  'filter-region-important.svg': 'svg-invalid',
  'filter-primitive-region.svg': 'svg-workload',
  'num-octaves.svg': 'svg-invalid',
  'filter-deviation.svg': 'svg-workload',
  'distant-light.svg': 'svg-unsafe',
  'empty.svg': 'svg-empty',
  'empty-root.svg': 'svg-empty',
  'missing-glyph.svg': 'svg-font',
  'metadata.svg': 'svg-unsafe',
  'no-namespace.svg': 'svg-unsafe',
  'xml-base.svg': 'svg-external',
};

const UTF16 = Buffer.concat([
  Buffer.from([0xff, 0xfe]),
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#8ad884"/></svg>', 'utf16le'),
]);

/** The policy's refusal of a document, or the renderer's when the policy lets it through. */
async function refusalOfDocument(name: string, bytes: Buffer): Promise<{ reason: string; detail: string }> {
  const inspection = inspectSvg(bytes);
  if (!inspection.ok) return inspection.refusal;
  const rendered = await prepareSvg(bytes);
  if (rendered.ok) return assert.fail(`${name}: policy and renderer accepted a hostile document`);
  assert.ok(rendered.detail !== undefined, `${name}: renderer refused without private detail`);
  return { reason: rendered.reason, detail: rendered.detail };
}

test('every hostile document is refused with its own reason, and authorization precedes parsing', async () => {
  assert.deepEqual(Object.keys(HOSTILE).sort(), svgFixtureNames('hostile'));

  const privateDetails: string[] = [];
  const expected: { name: string; line: string }[] = [];
  for (const [name, reason] of Object.entries(HOSTILE)) {
    const refusal = await refusalOfDocument(name, svgFixture('hostile', name));
    assert.equal(refusal.reason, reason, `${name}: ${refusal.detail}`);
    privateDetails.push(refusal.detail);
    expected.push({ name, line: `(${reason}: ${refusal.detail})` });
  }
  // A hostile document that is excluded is never parsed; UTF-16 is unsupported, not parsed.
  expected.push({ name: 'excluded.svg', line: '(excluded)' }, { name: 'utf16.svg', line: '(unsupported)' });
  assert.equal(looksLikeSvg(UTF16), false);
  assert.equal(inspectSvg(UTF16).ok, false);

  const files: Record<string, string | Uint8Array> = {
    'assets/excluded.svg': svgFixture('hostile', 'script.svg'),
    'assets/utf16.svg': UTF16,
  };
  for (const name of Object.keys(HOSTILE)) files[`assets/${name}`] = svgFixture('hostile', name);
  for (const { name } of expected) files[`${name.replace('.svg', '')}-note.md`] = `# Page\n\n![diagram](assets/${name})\n`;

  await withMediaWorkspace('svg-hostile-', files, async (workspace) => {
    const failure = await expectMediaRefusal(workspace, ['assets/excluded.svg']);
    const lines = failure.detail.split('\n');
    assert.equal(lines.length, expected.length, failure.detail);
    for (const { name, line } of expected) {
      const reported = lines.find((candidate) => candidate.startsWith(`${name.replace('.svg', '')}-note.md:`));
      assert.ok(reported?.includes(line), `${name}: expected ${line}, got ${reported}`);
    }
    for (const detail of privateDetails) assert.ok(!failure.message.includes(detail), `public message leaked ${detail}`);
    assert.ok(!failure.message.includes('U+'), failure.message);
  });
});

test('every benign fixture publishes one deterministic WebP at its declared layout size', async () => {
  assert.deepEqual(Object.keys(BENIGN_SIZES).map((stem) => `${stem}.svg`).sort(), BENIGN);

  const files: Record<string, string | Uint8Array> = {
    'gallery.md': ['# Gallery', '', ...BENIGN.map((n) => `![${n}](assets/${n})`), ''].join('\n'),
  };
  for (const name of BENIGN) files[`assets/${name}`] = svgFixture('benign', name);

  await withMediaWorkspace('svg-benign-', files, async (workspace) => {
    const produced = await produceMedia(workspace);
    const assets = produced.artifact.assets ?? [];
    assert.equal(assets.length, BENIGN.length);
    // A second clean render of every document, side by side in sharp's thread pool.
    const again = await Promise.all(BENIGN.map((name) => prepareSvg(svgFixture('benign', name))));

    for (const name of BENIGN) {
      const expectation = BENIGN_SIZES[name.replace('.svg', '')]!;
      const url = new RegExp(`!\\[${name}\\]\\((/[^)]+)\\)`).exec(produced.markdown.get('gallery')!)?.[1];
      assert.ok(url, `${name}: no published URL`);
      const declaration = assets.find((asset) => asset.url === url);
      assert.ok(declaration, `${name}: artifact does not declare ${url}`);
      const parsed = parseAssetUrl(url);
      assert.ok(parsed && parsed.fileName.endsWith('.webp'), `${name}: invalid published WebP URL ${url}`);

      const staged = produced.staged.get(`${parsed.digest}-${parsed.fileName}`);
      assert.ok(staged, `${name}: declared asset not staged`);
      assert.equal(parsed.digest, sha256Hex(staged), `${name}: digest mismatch`);
      assert.equal(sniffImageFormat(staged), 'webp');
      assert.deepEqual([declaration.width, declaration.height], expectation.css, name);
      assert.deepEqual(imageDimensions(staged, 'webp'), { width: expectation.pixels[0], height: expectation.pixels[1] }, name);

      const second = again[BENIGN.indexOf(name)]!;
      assert.ok(second.ok && staged.equals(second.image.bytes), `${name}: two renders disagreed`);
    }

    const serialized = JSON.stringify(produced.artifact);
    for (const name of BENIGN) assert.ok(!serialized.includes(`assets/${name}`), `${name}: source path leaked`);
  });
});

test('href and legacy xlink:href take the same check', () => {
  const value = 'https://example.invalid/sprite.svg#icon';
  const modern = inspectSvg(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><use href="${value}" width="40" height="40"/></svg>`));
  const legacy = inspectSvg(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="40"><use xlink:href="${value}" width="40" height="40"/></svg>`));
  if (modern.ok || legacy.ok) assert.fail('external href accepted');
  assert.equal(modern.refusal.reason, legacy.refusal.reason);
  assert.match(modern.refusal.detail, /@href/);
  assert.match(legacy.refusal.detail, /@xlink:href/);
});

test('an over-budget surface is downscaled proportionally, never cropped', async () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="4000">` +
    `<rect width="2000" height="4000" fill="#8ad884"/><rect x="2000" width="2000" height="4000" fill="#86c8e6"/></svg>`;
  const result = await prepareSvg(Buffer.from(svg));
  if (!result.ok) assert.fail(`${result.reason} ${result.detail ?? ''}`);
  const pixels = result.image.dimensions!;
  assert.ok(pixels.width * pixels.height <= 6_000_000 && Math.max(pixels.width, pixels.height) <= 8_000);
  assert.ok(Math.abs(pixels.width / pixels.height - 1) < 0.01);
  assert.deepEqual(result.image.displayDimensions, { width: 1225, height: 1225 });
});

test('a thin physical-unit diagram is rendered against its declared aspect', async () => {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="7.647mm" height="317.352mm">` +
    `<rect width="100%" height="100%" fill="#8ad884"/></svg>`;
  const result = await prepareSvg(Buffer.from(svg));
  if (!result.ok) assert.fail(`${result.reason} ${result.detail ?? ''}`);
  assert.deepEqual(result.image.dimensions, { width: 57, height: 2398 });
  assert.deepEqual(result.image.displayDimensions, { width: 29, height: 1199 });
});

test('a namespaced root and nested text keep their actual identity and content', () => {
  const namespaced = `<s:svg xmlns:s="http://www.w3.org/2000/svg" width="20" height="20"><s:text>A<s:text>CD</s:text></s:text></s:svg>`;
  assert.equal(looksLikeSvg(Buffer.from(namespaced)), true);
  const inspection = inspectSvg(Buffer.from(namespaced));
  if (!inspection.ok) assert.fail(inspection.refusal.detail);
  assert.deepEqual(inspection.source.text, ['ACD']);
  assert.deepEqual(requiredCharacters(inspection.source), ['A', 'C', 'D']);

  const pi = `<?php echo 1; ?><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>`;
  assert.equal(looksLikeSvg(Buffer.from(pi)), true);
  const refusedPi = inspectSvg(Buffer.from(pi));
  if (refusedPi.ok) assert.fail('accepted processing instruction');
  assert.equal(refusedPi.refusal.reason, 'svg-unsafe');

  assert.equal(looksLikeSvg(Buffer.from('<svg/>')), true);
  const refusedNs = inspectSvg(Buffer.from('<svg/>'));
  if (refusedNs.ok) assert.fail('accepted namespace-less root');
  assert.equal(refusedNs.refusal.reason, 'svg-unsafe');
});

test('only Unicode cmap records count as coverage', () => {
  const cmap = Buffer.alloc(12 + 6 + 256);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(1, 4);
  cmap.writeUInt16BE(0, 6);
  cmap.writeUInt32BE(12, 8);
  cmap.writeUInt16BE(0, 12);
  cmap.writeUInt16BE(6 + 256, 14);
  cmap.writeUInt16BE(0, 16);
  cmap[12 + 6 + 0xe9] = 1;
  assert.equal(coveredByCmap(cmap, 0xe9), false);
  cmap.writeUInt16BE(0, 4);
  assert.equal(coveredByCmap(cmap, 0xe9), true);
});

test('Unicode format characters are not required glyphs', () => {
  const inspection = inspectSvg(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><text>a\u200eb</text></svg>`));
  if (!inspection.ok) assert.fail(inspection.refusal.detail);
  assert.deepEqual(requiredCharacters(inspection.source), ['a', 'b']);
});

test('the same SVG referenced twice publishes one asset, and editing it rebinds', async () => {
  const shared = svgFixture('benign', 'shared.svg');
  await withMediaWorkspace(
    'svg-dedupe-',
    {
      'assets/shared.svg': shared,
      'a.md': '# A\n\n![one](assets/shared.svg)\n',
      'b.md': '# B\n\nAgain ![two](assets/shared.svg)\n',
      'c.md': '# C\n\nAn Obsidian embed: ![[assets/shared.svg]]\n',
    },
    async (workspace) => {
      const first = await produceMedia(workspace);
      const assets = first.artifact.assets ?? [];
      assert.equal(assets.length, 1);
      assert.equal(first.staged.size, 1);
      const firstUrl = assets[0]!.url;
      for (const slug of ['a', 'b', 'c']) assert.ok(first.markdown.get(slug)!.includes(`](${firstUrl})`), slug);

      writeBytes(workspace.content, 'assets/shared.svg', Buffer.from(shared.toString('utf8').replace('#86c8e6', '#f08c8c')));
      const second = await produceMedia(workspace);
      const editedAssets = second.artifact.assets ?? [];
      assert.equal(editedAssets.length, 1);
      assert.notEqual(editedAssets[0]!.url, firstUrl);
      assert.ok(!second.staged.has(firstUrl.slice(firstUrl.lastIndexOf('/') + 1)), 'the stale asset stayed staged');
      assert.ok(second.markdown.get('a')!.includes(editedAssets[0]!.url));
    },
  );
});

test('the CSS checker reads escaped URLs as the parser decodes them', () => {
  const escaped = String.raw`rect { fill: url("\6a avascript:alert(1)"); }`;
  assert.ok(!escaped.includes('javascript:'));
  assert.equal(inspectStyleSheet(escaped)?.reason, 'svg-script');

  const escapedNetwork = String.raw`rect { fill: url(http\3a //example.invalid/x.png); }`;
  assert.ok(!escapedNetwork.includes('http://'));
  assert.equal(inspectStyleSheet(escapedNetwork)?.reason, 'svg-external');

  assert.equal(inspectStyleAttribute('fill: url(https://example.invalid/x.png)')?.reason, 'svg-external');
  assert.equal(inspectStyleAttribute('fill: url(#grad)')?.reason, undefined);
  assert.equal(inspectPresentationAttribute('fill', 'url(#grad)')?.reason, undefined);
  assert.equal(inspectPresentationAttribute('filter', 'url(../outside.svg#f)')?.reason, 'svg-external');
  assert.equal(inspectStyleSheet('rect { fill: url("data:image/png;base64,AAAA"); }')?.reason, 'svg-data');

  const inspection = inspectSvg(svgFixture('hostile', 'network.svg'));
  if (inspection.ok) assert.fail('accepted network reference');
  assert.match(inspection.refusal.detail, /image@href|use@xlink:href/);
});

test('CJK and small Latin text are rendered as ink, not as a blank or a hex box', async () => {
  for (const name of ['cjk-text.svg', 'small-text.svg', 'latin-text.svg']) {
    const result = await prepareSvg(svgFixture('benign', name));
    if (!result.ok) assert.fail(`${name}: ${result.reason} ${result.detail ?? ''}`);
    const { data, info } = await sharp(result.image.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let dark = 0;
    let light = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if ((info.channels === 4 ? data[i + 3]! : 255) === 0) continue;
      const lum = 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
      if (lum < 80) dark += 1;
      if (lum > 240) light += 1;
    }
    assert.ok(dark > 200 && light > 200, `${name}: dark=${dark}, light=${light}`);
  }
  const covered = missingCodePoints([0x6784]);
  assert.deepEqual(covered.missing, []);
  assert.ok(covered.fonts > 0);
});

test('a document using a code point the host cannot draw fails with its own diagnostic', async () => {
  const missing = missingCodePoints([0x10fffd, 0x10fffe, 0x10ffff]).missing;
  assert.ok(missing.length > 0, 'host covers all candidate code points');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><text x="8" y="48" font-size="24">&#x${missing[0]!.toString(16)};</text></svg>`;
  const result = await prepareSvg(Buffer.from(svg));
  if (result.ok) assert.fail('accepted undrawable text');
  assert.equal(result.reason, 'svg-font');
  assert.match(result.detail ?? '', /no installed font covers U\+[0-9A-F]+/i);
});

test('prose named like a picture is recognised as neither SVG nor a raster', () => {
  const bytes = Buffer.from('this is prose, not pixels\n');
  assert.equal(looksLikeSvg(bytes), false);
  assert.equal(inspectSvg(bytes).ok, false);
  assert.equal(sniffImageFormat(bytes), undefined);
});
