/**
 * The media reading surface in a real browser: one built site, one Chromium,
 * **JavaScript disabled**, served under the shipped `_headers` policy.
 *
 * `naturalWidth` rather than a layout assertion alone, because it is the
 * browser's own answer to "did you decode this image": a broken `src`, a blocked
 * CSP directive, or a 404 all leave it at 0. Figure and loading-attribute rules
 * belong to the renderer (`tests/markdown-sanitization.test.ts`).
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, test } from 'vitest';
import sharp from 'sharp';
import type { BrowserContext, Page, Route } from 'playwright';

import { sniffImageFormat } from '../src/lib/media.ts';
import { prepareImage } from '../src/lib/media-codec.ts';
import { useBrowser } from './support/browser.ts';
import { collectPageErrors, serveDist, type ServedSite } from './support/browser-site.ts';
import { filesUnder } from './support/fs-tree.ts';
import { JPEG, PNG_SECOND } from './support/media.ts';
import { sha256 } from './support/media-r2.ts';
import { mediaSite, type MediaSite } from './support/media-site.ts';
import { BENIGN_SIZES } from './support/media-svg.ts';

const chromium = useBrowser();
let site: MediaSite;
let server: ServedSite;

beforeAll(async () => {
  site = await mediaSite();
  server = await serveDist(site.dist);
}, 300_000);

afterAll(async () => {
  await server?.close();
});

/** Published name suffix to displayed size, per note; the gallery embeds `portrait` twice. */
const PAGES: Readonly<Record<string, { images: number; sizes: Readonly<Record<string, readonly [number, number]>> }>> = {
  gallery: {
    images: 11,
    sizes: {
      'portrait.webp': [24, 72],
      'screenshot.webp': [480, 120],
      'transparent.webp': [96, 96],
      'photo.webp': [8, 6],
      'anim.gif': [4, 4],
      'anim.webp': [4, 4],
      'lossy.webp': [333, 47],
      'still.avif': [8, 6],
      'chart%23one.webp': [4, 4],
      '%E5%9B%BE%20%E8%A1%A8%20one.webp': [8, 6],
    },
  },
  quality: {
    images: 5,
    sizes: {
      'cjk.webp': [900, 600],
      'diagram.webp': [900, 450],
      // Its lossless WebP candidate is larger, so the PNG container is kept.
      'alpha.png': [600, 400],
      'grain.webp': [900, 600],
      // Coded 300x450 with Orientation 6.
      'oriented.webp': [450, 300],
    },
  },
  figures: {
    images: Object.keys(BENIGN_SIZES).length,
    sizes: Object.fromEntries(Object.entries(BENIGN_SIZES).map(([stem, size]) => [`${stem}.webp`, size.css])),
  },
};

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

async function newContext(deviceScaleFactor = 1): Promise<BrowserContext> {
  return chromium.get().newContext({ javaScriptEnabled: false, deviceScaleFactor, viewport: { width: 1000, height: 1600 } });
}

/** Scroll every lazy image into view and wait for all of them; page scripting stays off. */
async function loadImages(page: Page): Promise<void> {
  for (const image of await page.locator('article img').all()) await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('article img')].every((image) => (image as HTMLImageElement).complete),
  );
}

async function assertNoOverflow(page: Page, label: string): Promise<void> {
  await page.setViewportSize({ width: 320, height: 640 });
  const [article, root] = await page.evaluate(() =>
    [document.querySelector('article.prose') as HTMLElement, document.documentElement].map(
      (node) => [node.scrollWidth, node.clientWidth] as const,
    ),
  );
  assert.ok(article![0] <= article![1], `${label}: the article overflows at 320 px: ${article}`);
  assert.ok(root![0] <= root![1], `${label}: the page overflows at 320 px: ${root}`);
}

const imageSources = (note: string): string[] => [
  ...readFileSync(join(site.dist, 'notes', note, 'index.html'), 'utf8').matchAll(/<img src="(\/_assets\/[^"]+)"/g),
].map((match) => match[1]!);

test('the output carries one file per referenced image and none of the withheld one', async () => {
  const referenced = new Set(
    ['gallery', 'second', 'figures', 'quality'].flatMap(imageSources).map((url) => decodeURIComponent(url.slice('/_assets/'.length))),
  );
  const assets = filesUnder(join(site.dist, '_assets'));
  assert.equal(assets.length, Object.values(PAGES).reduce((sum, page) => sum + Object.keys(page.sizes).length, 0));
  assert.deepEqual(assets, [...referenced].sort());

  // The withheld PNG would have reached the build as its WebP candidate.
  const prepared = await Promise.all([PNG_SECOND, JPEG].map((bytes) => prepareImage(Buffer.from(bytes), sniffImageFormat(bytes)!)));
  const [withheld, shared] = prepared.map((result) => (result.ok ? result.image.bytes : assert.fail(result.reason)));
  const published = filesUnder(site.dist).map((file) => [file, readFileSync(join(site.dist, file))] as const);
  for (const [file, bytes] of published) {
    assert.ok(!bytes.equals(withheld!) && !bytes.equals(PNG_SECOND), `the withheld image reached ${file}`);
  }
  // Non-vacuity: the same comparison finds a published photograph.
  assert.ok(published.some(([, bytes]) => bytes.equals(shared!)), 'the byte comparison matches nothing at all');
});

test.for(Object.entries(PAGES))(
  '%s decodes every image at its declared size under the served CSP without overflow',
  async ([note, expected]) => {
    const context = await newContext();
    try {
      const page = await context.newPage();
      const pageErrors = collectPageErrors(page);
      const consoleErrors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      const foreign: string[] = [];
      const served = new Map<string, { status: number; type: string }>();
      page.on('response', (response) => {
        const url = new URL(response.url());
        if (url.origin !== server.origin) foreign.push(response.url());
        else if (url.pathname.startsWith('/_assets/')) {
          served.set(url.pathname, { status: response.status(), type: response.headers()['content-type'] ?? '' });
        }
      });

      const response = await page.goto(`${server.origin}/notes/${note}/`, { waitUntil: 'load' });
      assert.match(response?.headers()['content-security-policy'] ?? '', /img-src[^;]*'self'/);
      await loadImages(page);
      const images = await page.locator('article img').evaluateAll((nodes) =>
        (nodes as HTMLImageElement[]).map((image) => ({
          src: image.getAttribute('src') ?? '',
          natural: [image.naturalWidth, image.naturalHeight],
          attributes: [image.getAttribute('width'), image.getAttribute('height')],
          box: [image.getBoundingClientRect().width, image.getBoundingClientRect().height],
          alt: image.getAttribute('alt'),
          decoding: image.getAttribute('decoding'),
        })),
      );
      const articleWidth = await page.locator('article.prose').evaluate((article) => article.clientWidth);
      assert.equal(images.length, expected.images, JSON.stringify(images));

      for (const [suffix, css] of Object.entries(expected.sizes)) {
        const image = images.find((candidate) => candidate.src.endsWith(`-${suffix}`));
        assert.ok(image, `the page lost ${suffix}`);
        assert.ok(image.src.startsWith('/_assets/'), `an image points elsewhere: ${image.src}`);
        assert.equal(typeof image.alt, 'string', `${suffix}: lost its alt attribute`);
        assert.equal(image.decoding, 'async', `${suffix}: decoding hint missing`);
        // SVG figures publish a 2x raster laid out at the document's logical size.
        const pixels = note === 'figures' ? BENIGN_SIZES[suffix.replace('.webp', '')]!.pixels : css;
        assert.deepEqual(image.natural, pixels, `${suffix}: decoded size`);
        assert.deepEqual(image.attributes, css.map(String), `${suffix}: width/height attributes`);
        if (note === 'figures') {
          const displayed = Math.min(css[0], articleWidth);
          assert.ok(Math.abs(image.box[0]! - displayed) < 1.5, `${suffix}: displayed ${image.box[0]}px, expected ${displayed}`);
          const aspect = css[0] / css[1];
          assert.ok(Math.abs(image.box[0]! / image.box[1]! - aspect) / aspect < 0.01, `${suffix}: rendered aspect drifted`);
        }
      }

      for (const [url, entry] of served) {
        assert.equal(entry.status, 200, `${url} returned ${entry.status}`);
        assert.equal(entry.type, CONTENT_TYPES[url.slice(url.lastIndexOf('.'))], `${url} was served as ${entry.type}`);
      }
      assert.equal(served.size, Object.keys(expected.sizes).length, [...served.keys()].join(', '));
      assert.deepEqual(foreign, [], 'a page request left this origin');
      await assertNoOverflow(page, note);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
    } finally {
      await context.close();
    }
  },
);

test('width and height reserve the same layout space before the image bytes arrive', async () => {
  // Held rather than aborted: an aborted image becomes a broken-image alt box,
  // which is a different rendering question.
  const context = await newContext();
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 320, height: 640 });
    const pending: Route[] = [];
    let holding = true;
    await page.route('**/_assets/**', (route) => {
      if (holding) pending.push(route);
      else void route.continue();
    });
    await page.goto(`${server.origin}/notes/gallery/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const article = document.querySelector('article.prose');
      return article !== null && getComputedStyle(article).maxWidth.endsWith('px');
    });
    const headingOffset = (): Promise<number> =>
      page
        .locator('article h2', { hasText: 'After the figures' })
        .evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
    const before = await headingOffset();
    assert.ok(pending.length > 0, 'no image request was held open, so nothing was measured');

    holding = false;
    for (const route of pending) await route.continue();
    await loadImages(page);
    const after = await headingOffset();
    assert.ok(Math.abs(before - after) <= 1, `the reserved layout differs from the loaded one: ${before} vs ${after}`);
  } finally {
    await context.close();
  }
});

test('the served gallery bytes hash to their URL, and transcoded rows serve the candidate', async () => {
  const served = new Map<string, Buffer>();
  for (const url of new Set(imageSources('gallery'))) {
    const response = await fetch(`${server.origin}${url}`);
    assert.equal(response.status, 200, `${url} returned ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(bytes), url.slice('/_assets/'.length, '/_assets/'.length + 64), url);
    served.set(url, bytes);
  }
  for (const sourcePath of ['assets/photo.jpeg', 'assets/screenshot.png']) {
    const source = Buffer.from(site.media[sourcePath]!);
    const result = await prepareImage(source, sniffImageFormat(source)!);
    const candidate = result.ok ? result.image.bytes : assert.fail(result.reason);
    assert.equal(sniffImageFormat(candidate), 'webp');
    assert.ok([...served.values()].some((bytes) => bytes.equals(candidate)), `${sourcePath}: the candidate is not served`);
  }
});

test('the browser decodes lossless conversions pixel-identically and keeps the photograph legible', async () => {
  const context = await newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${server.origin}/notes/quality/`, { waitUntil: 'load' });
    const assets = readdirSync(join(site.dist, '_assets'));
    for (const [source, sourceType, lossless] of [
      ['cjk.png', 'image/png', true],
      ['diagram.png', 'image/png', true],
      ['alpha.png', 'image/png', true],
      ['grain.jpg', 'image/jpeg', false],
    ] as const) {
      const name = assets.find((file) => file.includes(`-${source.replace(/\w+$/, '')}`));
      assert.ok(name, `${source}: nothing published`);
      const result = await page.evaluate(
        async ([published, original]) => {
          const decode = async ({ base64, type }: { base64: string; type: string }): Promise<ImageData> => {
            const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
            const bitmap = await createImageBitmap(new Blob([bytes], { type }));
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
            canvas.drawImage(bitmap, 0, 0);
            return canvas.getImageData(0, 0, bitmap.width, bitmap.height);
          };
          const [left, right] = await Promise.all([decode(published!), decode(original!)]);
          let alphaIdentical = true;
          let squared = 0;
          let samples = 0;
          for (let index = 0; index < left.data.length; index += 4) {
            if (left.data[index + 3] !== right.data[index + 3]) alphaIdentical = false;
            if (right.data[index + 3] === 0) continue;
            for (let channel = 0; channel < 3; channel++) {
              squared += (left.data[index + channel]! - right.data[index + channel]!) ** 2;
              samples += 1;
            }
          }
          return {
            sameSize: left.width === right.width && left.height === right.height,
            alphaIdentical,
            squared,
            psnr: 10 * Math.log10((255 * 255) / (squared / samples)),
          };
        },
        [
          { base64: readFileSync(join(site.dist, '_assets', name)).toString('base64'), type: CONTENT_TYPES[name.slice(name.lastIndexOf('.'))]! },
          { base64: Buffer.from(site.media[`assets/${source}`]!).toString('base64'), type: sourceType },
        ],
      );
      assert.ok(result.sameSize, `${name}: the browser decoded a different size`);
      assert.ok(result.alphaIdentical, `${name}: alpha changed`);
      if (lossless) assert.equal(result.squared, 0, `${name}: a visible pixel changed in a lossless conversion`);
      else assert.ok(result.psnr > 32, `${name}: PSNR ${result.psnr.toFixed(2)} dB is below the floor`);
    }
  } finally {
    await context.close();
  }
});

/** Strong adjacent-pixel luminance transitions in a screenshot region. */
async function edgeTransitions(screenshot: Buffer): Promise<number> {
  const { data, info } = await sharp(screenshot).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const luma = (at: number): number => 0.2126 * data[at]! + 0.7152 * data[at + 1]! + 0.0722 * data[at + 2]!;
  let transitions = 0;
  for (let y = 0; y < info.height; y++) {
    for (let x = 1; x < info.width; x++) {
      const at = (y * info.width + x) * info.channels;
      if (Math.abs(luma(at) - luma(at - info.channels)) >= 180) transitions += 1;
    }
  }
  return transitions;
}

test('SVG text is crisp at 2x', async () => {
  // At 1x the browser downsamples the 2x raster; at 2x it maps raster pixels to
  // device pixels, so resolved glyph edges outnumber the downsample's.
  const contexts = [await newContext(1), await newContext(2)];
  try {
    const pages = await Promise.all(
      contexts.map(async (context) => {
        const page = await context.newPage();
        await page.goto(`${server.origin}/notes/figures/`, { waitUntil: 'load' });
        await loadImages(page);
        return page;
      }),
    );
    for (const stem of ['cjk-text', 'small-text', 'latin-text']) {
      const [one, two] = await Promise.all(
        pages.map(async (page) => edgeTransitions(await page.locator(`article img[src*="-${stem}.webp"]`).screenshot())),
      );
      assert.ok(two! > one!, `${stem} lost edge contrast at 2x: ${one} -> ${two}`);
      assert.ok(two! >= 400, `${stem} has too few strong edges at 2x: ${two}`);
    }
  } finally {
    for (const context of contexts) await context.close();
  }
});
