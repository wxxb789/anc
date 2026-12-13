/**
 * Goal 0012 SVG rasterization pipeline: hostile/benign fixture suites,
 * authorization ordering, sizing/downscaling, deduplication, determinism,
 * CSS URL/escape checks, font coverage, and unsupported-file classification.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import sharp from 'sharp';

import { imageDimensions, looksLikeSvg, parseAssetUrl, sniffImageFormat } from '../src/lib/media.ts';
import { coveredByCmap, missingCodePoints } from '../src/lib/font-coverage.ts';
import { inspectPresentationAttribute, inspectStyleAttribute, inspectStyleSheet } from '../src/lib/svg-css.ts';
import { inspectSvg, requiredCharacters } from '../src/lib/svg-policy.ts';
import { prepareSvg } from '../src/lib/svg-render.ts';
import type { SvgRefusalReason } from '../src/lib/svg-refusal.ts';
import type { ContentArtifact } from '../src/lib/schema.ts';
import { discover, resolveCorpusLinks, writeArtifact } from '../scripts/markdown-to-artifact.ts';
import type { BuildFailure } from '../scripts/write-report.ts';
import { withScratch, writeBytes, writeText } from './support/scratch.ts';

const FIXTURE_ROOT = fileURLToPath(new URL('./fixtures/svg/', import.meta.url));
const fixture = (directory: 'benign' | 'hostile', name: string): Buffer =>
  readFileSync(join(FIXTURE_ROOT, directory, name));
const BENIGN = readdirSync(join(FIXTURE_ROOT, 'benign')).sort();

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

const EXPECTED: Readonly<Record<string, { readonly css: readonly [number, number]; readonly pixel: readonly [number, number] }>> = {
  'arrow-labels.svg': { css: [560, 220], pixel: [1120, 440] },
  'cjk-text.svg': { css: [560, 240], pixel: [1120, 480] },
  'clip-paths.svg': { css: [560, 320], pixel: [1120, 640] },
  'explicit-size.svg': { css: [640, 320], pixel: [1280, 640] },
  'filters.svg': { css: [640, 300], pixel: [1280, 600] },
  'gradients.svg': { css: [600, 300], pixel: [1200, 600] },
  'latin-text.svg': { css: [520, 200], pixel: [1040, 400] },
  'line-art.svg': { css: [480, 240], pixel: [960, 480] },
  'lighting.svg': { css: [400, 240], pixel: [800, 480] },
  'masks.svg': { css: [600, 300], pixel: [1200, 600] },
  'physical-mm.svg': { css: [378, 189], pixel: [755, 377] },
  'shared.svg': { css: [360, 160], pixel: [720, 320] },
  'small-text.svg': { css: [320, 140], pixel: [640, 280] },
  'stylesheet.svg': { css: [480, 240], pixel: [960, 480] },
  'symbols.svg': { css: [420, 120], pixel: [840, 240] },
  'transparent.svg': { css: [320, 320], pixel: [640, 640] },
  'viewbox-only.svg': { css: [720, 340], pixel: [1440, 680] },
};

interface SvgWorkspace {
  readonly content: string;
  readonly out: string;
}

async function withSvgWorkspace<T>(prefix: string, body: (ws: SvgWorkspace) => Promise<T>): Promise<T> {
  return withScratch(prefix, async (root) => {
    const content = join(root, 'content');
    const out = join(root, 'out');
    mkdirSync(content, { recursive: true });
    mkdirSync(out, { recursive: true });
    return body({ content, out });
  });
}

async function produce(ws: SvgWorkspace, exclude: string[] = []): Promise<{
  readonly artifact: ContentArtifact;
  readonly staged: ReadonlyMap<string, Buffer>;
  readonly markdown: ReadonlyMap<string, string>;
}> {
  const discovery = await discover(ws.content, { exclude });
  await resolveCorpusLinks(discovery);
  const destination = join(ws.out, 'content.json');
  await writeArtifact(discovery, destination, { includeEdges: false });
  const artifact = JSON.parse(readFileSync(destination, 'utf8')) as ContentArtifact;
  const staged = new Map<string, Buffer>();
  const assetsDir = join(ws.out, 'assets');
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) staged.set(name, readFileSync(join(assetsDir, name)));
  }
  return { artifact, staged, markdown: new Map(discovery.entries.map((e) => [e.slug, e.markdown])) };
}

async function refusalFrom(ws: SvgWorkspace, exclude: string[] = []): Promise<BuildFailure> {
  try {
    await produce(ws, exclude);
  } catch (error) {
    assert.equal((error as BuildFailure).name, 'BuildFailure', `not a BuildFailure: ${String(error)}`);
    return error as BuildFailure;
  }
  return assert.fail('the producer accepted an SVG it must refuse');
}

function digestOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('every hostile fixture is refused by the policy with its own reason', async () => {
  assert.deepEqual(Object.keys(HOSTILE).sort(), readdirSync(join(FIXTURE_ROOT, 'hostile')).sort());

  for (const [name, expectedReason] of Object.entries(HOSTILE)) {
    const bytes = fixture('hostile', name);
    const inspection = inspectSvg(bytes);
    let refusalReason: string;
    let privateDetail: string;
    if (inspection.ok) {
      const rendered = await prepareSvg(bytes);
      if (rendered.ok) assert.fail(`${name}: policy accepted a hostile document`);
      assert.ok(rendered.detail !== undefined, `${name}: renderer refused without private detail`);
      refusalReason = rendered.reason;
      privateDetail = rendered.detail;
    } else {
      refusalReason = inspection.refusal.reason;
      privateDetail = inspection.refusal.detail;
    }
    assert.equal(refusalReason, expectedReason, `${name}: expected ${expectedReason}, got ${refusalReason} — ${privateDetail}`);

    await withSvgWorkspace(`svg-hostile-${name.replace(/[^a-z]+/gi, '-')}-`, async (ws) => {
      writeBytes(ws.content, `assets/${name}`, bytes);
      writeText(ws.content, 'gallery.md', `# Page\n\n![diagram](assets/${name})\n`);
      const failure = await refusalFrom(ws);
      assert.match(failure.detail, new RegExp(`\\(${expectedReason}(?::|\\()`), `${name}: ${failure.detail}`);
      assert.ok(!failure.message.includes(privateDetail), `${name}: public message leaked private detail`);
    });
  }
});

test('every benign fixture publishes one WebP at its declared layout size', async () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), BENIGN);

  await withSvgWorkspace('svg-benign-', async (ws) => {
    for (const name of BENIGN) writeBytes(ws.content, `assets/${name}`, fixture('benign', name));
    writeText(ws.content, 'gallery.md', ['# Gallery', '', ...BENIGN.map((n) => `![${n}](assets/${n})`), ''].join('\n'));

    const produced = await produce(ws);
    const assets = produced.artifact.assets ?? [];
    assert.equal(assets.length, BENIGN.length);

    for (const name of BENIGN) {
      const expectation = EXPECTED[name]!;
      const url = new RegExp(`!\\[${name}\\]\\((/[^)]+)\\)`).exec(produced.markdown.get('gallery')!)?.[1];
      assert.ok(url, `${name}: no published URL`);
      const declaration = assets.find((asset) => asset.url === url);
      assert.ok(declaration, `${name}: artifact does not declare ${url}`);
      const parsed = parseAssetUrl(url);
      assert.ok(parsed && parsed.fileName.endsWith('.webp'), `${name}: invalid published WebP URL ${url}`);

      const staged = produced.staged.get(`${parsed.digest}-${parsed.fileName}`);
      assert.ok(staged, `${name}: declared asset not staged`);
      assert.equal(parsed.digest, digestOf(staged), `${name}: digest mismatch`);
      assert.equal(sniffImageFormat(staged), 'webp');
      assert.equal(staged.subarray(8, 12).toString('latin1'), 'WEBP');
      assert.equal(declaration.width, expectation.css[0]);
      assert.equal(declaration.height, expectation.css[1]);

      const emitted = imageDimensions(staged, 'webp');
      assert.deepEqual(emitted, { width: expectation.pixel[0], height: expectation.pixel[1] }, name);
      const cssAspect = expectation.css[0] / expectation.css[1];
      const pixelAspect = emitted!.width / emitted!.height;
      assert.ok(Math.abs(pixelAspect - cssAspect) / cssAspect < 0.01, `${name}: aspect ratio drift`);
    }

    const serialized = JSON.stringify(produced.artifact);
    for (const asset of assets) assert.ok(!asset.url.endsWith('.svg'), `published .svg URL: ${asset.url}`);
    for (const name of BENIGN) assert.ok(!serialized.includes(`assets/${name}`), `${name}: source path leaked`);
  });
});

test('an SVG is authorized before its bytes are parsed', async () => {
  await withSvgWorkspace('svg-authorized-', async (ws) => {
    writeBytes(ws.content, 'assets/script.svg', fixture('hostile', 'script.svg'));
    writeText(ws.content, 'gallery.md', '# Page\n\n![hidden](assets/script.svg)\n');
    assert.match((await refusalFrom(ws, ['assets/script.svg'])).detail, /\(excluded\)/);
  });
  await withSvgWorkspace('svg-missing-target-', async (ws) => {
    writeText(ws.content, 'gallery.md', '# Page\n\n![absent](assets/absent.svg)\n');
    assert.match((await refusalFrom(ws)).detail, /\(missing\)/);
  });
  await withSvgWorkspace('svg-outside-target-', async (ws) => {
    writeText(ws.content, 'gallery.md', '# Page\n\n![outside](../../outside.svg)\n');
    assert.match((await refusalFrom(ws)).detail, /\(outside\)/);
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
  await withSvgWorkspace('svg-dedupe-', async (ws) => {
    writeBytes(ws.content, 'assets/shared.svg', fixture('benign', 'shared.svg'));
    writeText(ws.content, 'a.md', '# A\n\n![one](assets/shared.svg)\n');
    writeText(ws.content, 'b.md', '# B\n\nAgain ![two](assets/shared.svg)\n');
    writeText(ws.content, 'c.md', '# C\n\nAn Obsidian embed: ![[assets/shared.svg]]\n');

    const first = await produce(ws);
    const assets = first.artifact.assets ?? [];
    assert.equal(assets.length, 1);
    assert.equal(first.staged.size, 1);
    const firstUrl = assets[0]!.url;
    for (const slug of ['a', 'b', 'c']) {
      assert.match(first.markdown.get(slug)!, new RegExp(`\\]\\(${firstUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
    }

    writeBytes(ws.content, 'assets/shared.svg', Buffer.from(fixture('benign', 'shared.svg').toString('utf8').replace('#86c8e6', '#f08c8c')));
    const second = await produce(ws);
    const editedAssets = second.artifact.assets ?? [];
    assert.equal(editedAssets.length, 1);
    assert.notEqual(editedAssets[0]!.url, firstUrl);
    assert.ok(!second.staged.has(firstUrl.slice(firstUrl.lastIndexOf('/') + 1)));
  });
});

test('two clean renders of one document emit identical bytes', async () => {
  for (const name of BENIGN) {
    const bytes = fixture('benign', name);
    const first = await prepareSvg(bytes);
    const second = await prepareSvg(bytes);
    if (!first.ok || !second.ok) assert.fail(`${name}: render failed`);
    assert.deepEqual(first.image.bytes, second.image.bytes, name);
    assert.deepEqual(first.image.dimensions, second.image.dimensions, name);
  }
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

  const inspection = inspectSvg(fixture('hostile', 'network.svg'));
  if (inspection.ok) assert.fail('accepted network reference');
  assert.match(inspection.refusal.detail, /image@href|use@xlink:href/);
});

test('CJK and small Latin text are rendered as ink, not as a blank or a hex box', async () => {
  for (const name of ['cjk-text.svg', 'small-text.svg', 'latin-text.svg']) {
    const result = await prepareSvg(fixture('benign', name));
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

test('an ink count cannot distinguish a hex box from a glyph', async () => {
  assert.ok(missingCodePoints([0x10fffd]).missing.length > 0, 'host covers U+10FFFD');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><text x="8" y="48" font-size="24">&#x10fffd;</text></svg>`;
  const { data, info } = await sharp(Buffer.from(svg), { density: 144 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let dark = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if ((info.channels === 4 ? data[i + 3]! : 255) === 0) continue;
    if (0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]! < 80) dark += 1;
  }
  assert.ok(dark > 0, 'tofu control drew no ink');
});

test('a document using a code point the host cannot draw fails with its own diagnostic', async () => {
  const missing = missingCodePoints([0x10fffd, 0x10fffe, 0x10ffff]).missing;
  assert.ok(missing.length > 0, 'host covers all candidate code points');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><text x="8" y="48" font-size="24">&#x${missing[0]!.toString(16)};</text></svg>`;
  const result = await prepareSvg(Buffer.from(svg));
  if (result.ok) assert.fail('accepted undrawable text');
  assert.equal(result.reason, 'svg-font');
  assert.match(result.detail ?? '', /no installed font covers U\+[0-9A-F]+/i);

  await withSvgWorkspace('svg-font-', async (ws) => {
    writeBytes(ws.content, 'assets/unknown.svg', Buffer.from(svg));
    writeText(ws.content, 'gallery.md', '# Page\n\n![label](assets/unknown.svg)\n');
    const failure = await refusalFrom(ws);
    assert.match(failure.detail, /svg-font: no installed font covers/);
    assert.ok(!failure.message.includes('U+'));
  });
});

test('a UTF-16 document is reported unsupported, not parsed', async () => {
  const bytes = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#8ad884"/></svg>', 'utf16le'),
  ]);
  assert.equal(looksLikeSvg(bytes), false);
  assert.equal(inspectSvg(bytes).ok, false);
  await withSvgWorkspace('svg-utf16-', async (ws) => {
    writeBytes(ws.content, 'assets/vector.svg', bytes);
    writeText(ws.content, 'gallery.md', '# Page\n\n![utf16](assets/vector.svg)\n');
    assert.match((await refusalFrom(ws)).detail, /\(unsupported\)/);
  });
});

test('a malformed document that is not recognisably SVG is still an unsupported file', async () => {
  const bytes = Buffer.from('this is prose, not pixels\n');
  assert.equal(looksLikeSvg(bytes), false);
  assert.equal(inspectSvg(bytes).ok, false);
  assert.equal(sniffImageFormat(bytes), undefined);
  await withSvgWorkspace('svg-unsupported-', async (ws) => {
    writeBytes(ws.content, 'assets/vector.svg', bytes);
    writeText(ws.content, 'gallery.md', '# Page\n\n![prose](assets/vector.svg)\n');
    assert.match((await refusalFrom(ws)).detail, /\(unsupported\)/);
  });
});
