/**
 * Browser, preview-server, and synthetic fixture checks for `.harness/smoke-tarball.ts`.
 *
 * Owns the Chromium verification passes over the packaged foreign output
 * (images, lazy SQLite loading + hover preview, tag enumeration, local graph,
 * static fallback, absolute R2 image delivery), the shipped `anc preview`
 * loopback check, and deterministic foreign-corpus seeding.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { chromium, type Browser } from 'playwright';
import {
  serveDist,
  sqliteAssetRequests,
  tabTo,
  workerScriptPath,
  type ServedSite,
} from '../tests/support/browser-site.ts';
import {
  GIF_ANIMATED,
  JPEG,
  PNG_PORTRAIT,
  PNG_SCREENSHOT,
  PNG_TRANSPARENT,
  PNG_UNICODE,
} from '../tests/support/media.ts';
import { killProcessTree, productNode, spawnManaged } from './lib/process.ts';

export function assertSmoke(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Launch Chromium, naming the install command when it is missing. */
async function launchSmokeBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (error) {
    throw new Error(
      'the smoke browser phase needs Chromium; install it with `pnpm exec playwright install chromium` ' +
        '(chromium.launch failed: ' + (error instanceof Error ? error.message : String(error)) + ')',
    );
  }
}

/** A deterministic photograph large enough to exercise a real q80 WebP candidate. */
async function representativePhotograph(width: number, height: number): Promise<Buffer> {
  let state = 0x51f15e;
  const random = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 3;
      const u = x / width;
      const v = y / height;
      const structure = Math.sin(u * 12.5) * 0.11 + Math.cos(v * 9.1) * 0.09;
      const grain = (random() - 0.5) * 0.05;
      const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(255 * value)));
      raw[index] = clamp(0.5 + 0.35 * v + structure + grain);
      raw[index + 1] = clamp(0.42 + 0.3 * (1 - v) + structure * 0.7 + grain);
      raw[index + 2] = clamp(0.28 + 0.4 * u + structure * 0.4 + grain);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
    .toBuffer();
}

/** Populate a synthetic foreign notes repository covering media, links, math, Mermaid, and exclusions. */
export async function seedForeignCorpus(scratch: string): Promise<void> {
  mkdirSync(join(scratch, 'drafts'), { recursive: true });
  writeFileSync(
    join(scratch, 'package.json'),
    JSON.stringify({ name: 'foreign-notes', version: '1.0.0', private: true }, null, 2) + '\n',
    'utf8',
  );

  mkdirSync(join(scratch, 'media'), { recursive: true });
  writeFileSync(join(scratch, 'media', '图 表 one.png'), PNG_UNICODE);
  writeFileSync(join(scratch, 'media', 'photo.jpeg'), JPEG);
  writeFileSync(join(scratch, 'media', 'anim.gif'), GIF_ANIMATED);
  writeFileSync(join(scratch, 'media', 'portrait.png'), PNG_PORTRAIT);
  writeFileSync(join(scratch, 'media', 'screenshot.png'), PNG_SCREENSHOT);
  writeFileSync(join(scratch, 'media', 'transparent.png'), PNG_TRANSPARENT);
  writeFileSync(join(scratch, 'media', 'photo-large.jpg'), await representativePhotograph(800, 600));
  writeFileSync(
    join(scratch, 'media', 'diagram.svg'),
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="160" viewBox="0 0 360 160">',
      '<rect width="360" height="160" fill="#ffffff"/>',
      '<rect x="16" y="16" width="328" height="128" rx="12" fill="#f4f7fa" stroke="#3c4652" stroke-width="2"/>',
      '<text x="40" y="94" font-family="DejaVu Sans, sans-serif" font-size="24" fill="#161b21">Packaged SVG</text>',
      '</svg>',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(scratch, 'welcome.md'),
    [
      '---',
      'tags: [garden]',
      '---',
      '',
      '# Welcome',
      '',
      'A public note linking to [[private]] and [[second]] with math $$x^2$$.',
      '',
      'INDEX-CONTROL-**JOINED**-TEXT',
      '',
      '![a chart with a space and CJK in its name](<media/图 表 one.png>)',
      '',
      'The same photograph as the second note: ![shared][shot]',
      '',
      'An Obsidian embed of an animation: ![[media/anim.gif]]',
      '',
      'A titled standalone image becomes a figure:',
      '',
      '![a narrow portrait gradient](media/portrait.png "A packaged portrait caption")',
      '',
      'An untitled wide screenshot stays a plain image:',
      '',
      '![a wide screenshot](media/screenshot.png)',
      '',
      'A representative photograph is not a tiny fixture:',
      '',
      '![a larger photograph](media/photo-large.jpg)',
      '',
      'A static SVG is rasterized to WebP at twice its logical size:',
      '',
      '![a static SVG diagram](media/diagram.svg "A packaged SVG caption")',
      '',
      'Decorative artwork keeps an empty alternative and no caption:',
      '',
      '![](media/transparent.png)',
      '',
      'An inline picture keeps its sentence: ![inline screenshot](media/screenshot.png) and the prose continues.',
      '',
      'A tight list item promotes a captioned image:',
      '',
      '- ![a tight-list portrait](media/portrait.png "A tight-list caption")',
      '',
      '[shot]: media/photo.jpeg',
      '',
      '~~~mermaid',
      'graph TD',
      '  A[Write] --> B[Publish]',
      '~~~',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(scratch, 'second.md'),
    [
      '---',
      'title: Second Note',
      'tags: [garden]',
      '---',
      '',
      '# Second Note',
      '',
      'A public note linking back to [[welcome]].',
      '',
      'SECOND-NOTE-BODY-MARKER',
      '',
      'The photograph the welcome note shows too: ![shared](media/photo.jpeg)',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(scratch, 'private.md'),
    '---\npublish: false\n---\n\n# Private\n\nPRIVATE-BODY-MUST-NOT-SHIP\n',
    'utf8',
  );
  writeFileSync(
    join(scratch, 'drafts', 'roadmap.md'),
    '# Draft\n\nDRAFT-BODY-MUST-NOT-SHIP\n',
    'utf8',
  );
}

/** Verify ordinary reading loads no SQLite assets and hover preview loads the built Worker/WASM/DB. */
async function checkReadingAndPreview(
  browser: Browser,
  server: ServedSite,
  workerChunk: string,
  secondTitle: string,
): Promise<void> {
  const readingPage = await browser.newPage();
  try {
    const runtimeRequests = sqliteAssetRequests(readingPage);
    const response = await readingPage.goto(`${server.origin}/notes/welcome/`, { waitUntil: 'load' });
    const servedPolicy = response?.headers()['content-security-policy'] ?? '';
    assertSmoke(
      servedPolicy.includes("worker-src 'self'") && servedPolicy.includes("connect-src 'self'"),
      'the foreign build was not served under its generated CSP: ' + JSON.stringify(servedPolicy),
    );
    assertSmoke(
      runtimeRequests.length === 0,
      'ordinary reading fetched SQLite assets before any intent: ' + runtimeRequests.join(', '),
    );
    await readingPage.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await readingPage.waitForTimeout(300);
    assertSmoke(
      runtimeRequests.length === 0,
      'scrolling the article fetched SQLite assets before any intent: ' + runtimeRequests.join(', '),
    );

    const link = readingPage.locator('article a[href="/notes/second/"]').first();
    assertSmoke(
      (await link.count()) === 1,
      'the welcome article has no link to the second note, so its preview was not measured',
    );
    await link.hover();
    const panel = readingPage.locator('#link-preview');
    await panel.waitFor({ state: 'visible', timeout: 15_000 });
    const preview = (await panel.textContent()) ?? '';
    assertSmoke(
      preview.includes(secondTitle),
      'the preview did not carry the snapshot title ' + JSON.stringify(secondTitle) + ': ' + JSON.stringify(preview),
    );
    assertSmoke(
      preview.includes('SECOND-NOTE-BODY-MARKER'),
      'the preview excerpt did not carry the second note body marker: ' + JSON.stringify(preview),
    );
    assertSmoke(
      runtimeRequests.some((url) => url.endsWith(workerChunk)),
      'the preview did not request the built Worker chunk at its own path: ' + runtimeRequests.join(', '),
    );
    assertSmoke(
      runtimeRequests.some((url) => url.endsWith('.wasm')),
      'the preview did not request the built WASM body: ' + runtimeRequests.join(', '),
    );
    assertSmoke(
      runtimeRequests.some((url) => url.includes('/data/site.')),
      'the preview did not request the built snapshot: ' + runtimeRequests.join(', '),
    );
  } finally {
    await readingPage.close();
  }
}

/** Verify the tag browser enumerates both published note titles from the snapshot. */
async function checkTagEnumeration(
  browser: Browser,
  server: ServedSite,
  publicNotes: readonly { slug: string; title: string }[],
): Promise<void> {
  const tagPage = await browser.newPage();
  try {
    await tagPage.goto(`${server.origin}/tags/`, { waitUntil: 'load' });
    await tagPage.selectOption('#tag-browser-select', 'garden');
    await tagPage.waitForSelector('#tag-browser-results a');
    const members = await tagPage.evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>('#tag-browser-results a[href^="/notes/"]')].map((anchor) => ({
        slug: anchor.getAttribute('href')!.replace(/^\/notes\/|\/$/g, ''),
        title: anchor.textContent ?? '',
      })),
    );
    assertSmoke(
      members.length === publicNotes.length &&
        publicNotes.every((note) => members.some((member) => member.slug === note.slug && member.title === note.title)),
      'the garden chooser did not enumerate both published note titles: ' + JSON.stringify(members),
    );
  } finally {
    await tagPage.close();
  }
}

/** Verify keyboard-activated local graph rendering and its accessible table. */
async function checkGraph(browser: Browser, server: ServedSite): Promise<void> {
  const graphPage = await browser.newPage();
  try {
    await graphPage.goto(`${server.origin}/notes/welcome/`, { waitUntil: 'load' });
    assertSmoke(
      (await tabTo(graphPage, '[data-graph-activate]')) === true,
      'the local graph activation control was not reachable by Tab',
    );
    await graphPage.keyboard.press('Enter');
    await graphPage.waitForFunction(() => {
      const status = document.querySelector('[data-graph-status]')?.textContent ?? '';
      const controls = document.querySelector<HTMLElement>('[data-graph-controls]');
      return status !== '' && status !== controls?.dataset['graphLoading'] && !controls?.hasAttribute('aria-busy');
    });
    const region = graphPage.locator('[data-graph-region="note-graph"]');
    assertSmoke(
      (await region.locator('button[data-graph-recenter]').count()) === 2,
      'no live re-center controls, so the graph may still be the static baseline',
    );
    const drawn = await graphPage.evaluate(() =>
      [...document.querySelectorAll<Element>('[data-graph-region="note-graph"] .graph-nodes a.graph-node')].map(
        (anchor) => anchor.getAttribute('href')!.replace(/^\/notes\/|\/$/g, ''),
      ),
    );
    assertSmoke(
      drawn.length === 2 && drawn[0] === 'welcome' && drawn[1] === 'second',
      'the local graph did not draw the centre and its one neighbour in order: ' + JSON.stringify(drawn),
    );
    assertSmoke(
      (await region.locator('.graph-edges line').count()) === 1,
      'the local graph did not draw the single merged welcome <-> second edge',
    );
    assertSmoke(
      (await region.locator('.graph-table tbody tr').count()) === 2,
      'the equivalent graph table does not hold one row per drawn note',
    );
    assertSmoke(
      (await region.locator('.graph-table tbody th a[href="/notes/second/"]').count()) === 1,
      'the equivalent graph table has no row for the second note',
    );
  } finally {
    await graphPage.close();
  }
}

/** Verify a blocked snapshot leaves static article text and links intact without a preview panel. */
async function checkStaticFallback(browser: Browser, server: ServedSite): Promise<void> {
  const fallbackPage = await browser.newPage();
  try {
    await fallbackPage.route('**/data/site.*', (route) => route.abort());
    await fallbackPage.goto(`${server.origin}/notes/welcome/`, { waitUntil: 'load' });
    const link = fallbackPage.locator('article a[href="/notes/second/"]').first();
    assertSmoke(
      (await link.count()) === 1,
      'the welcome article has no link to the second note, so the fallback check is vacuous',
    );
    await link.hover();
    await fallbackPage.waitForTimeout(1_500);
    assertSmoke(
      await fallbackPage.locator('#link-preview').isHidden(),
      'a blocked snapshot still produced a preview panel',
    );
    assertSmoke(
      (await link.getAttribute('href')) === '/notes/second/',
      'static navigation was not intact after the blocked snapshot',
    );
    assertSmoke(
      ((await fallbackPage.locator('article').textContent()) ?? '').includes('A public note linking'),
      'the static article text did not survive the blocked snapshot',
    );
  } finally {
    await fallbackPage.close();
  }
}

/** Verify the installed `anc preview` command serves the built foreign output on loopback. */
export async function checkShippedPreview(binary: string, scratch: string): Promise<void> {
  const preview = spawnManaged({
    command: [productNode(), binary, 'preview', '--dist', 'dist', '--port', '0'],
    cwd: scratch,
  });
  let exited = false;
  const exitPromise = preview.exited.then((code) => {
    exited = true;
    return code;
  });
  try {
    let streams = '';
    const decoder = new TextDecoder();
    const port = await new Promise<number>((resolvePromise, rejectPromise) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(
        () => settle(() => rejectPromise(new Error('preview did not announce a URL within 30s: ' + streams))),
        30_000,
      );
      const pump = async (stream: ReadableStream<Uint8Array> | number | null, checkPort: boolean): Promise<void> => {
        if (stream === null || typeof stream === 'number') return;
        const reader = stream.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            streams += decoder.decode(value, { stream: true });
            if (checkPort) {
              const match = /^preview: http:\/\/localhost:(\d+)\/$/m.exec(streams);
              if (match) settle(() => resolvePromise(Number(match[1])));
            }
          }
        } finally {
          reader.releaseLock();
        }
      };
      void pump(preview.stdout, true);
      void pump(preview.stderr, false);
      void exitPromise.then((code) => {
        settle(() => rejectPromise(new Error('preview exited before announcing a URL (status ' + String(code) + '): ' + streams)));
      });
    });

    const previewed = await fetch(`http://127.0.0.1:${port}/notes/welcome/`);
    assertSmoke(previewed.status === 200, 'the shipped preview did not serve the foreign note route');
    assertSmoke(
      (await previewed.text()).includes('A public note linking'),
      'the shipped preview served a page without the foreign note body',
    );
    const withheld = await fetch(`http://127.0.0.1:${port}/private/`);
    assertSmoke(withheld.status === 200, 'the shipped preview did not serve the withheld-note page');
    await withheld.body?.cancel();

    const index = await fetch(`http://127.0.0.1:${port}/llms.txt`);
    assertSmoke(index.status === 200, 'the shipped preview did not serve the agent index');
    const indexType = index.headers.get('content-type') ?? '';
    assertSmoke(
      indexType.startsWith('text/plain'),
      'the shipped preview served the agent index as ' + indexType,
    );
    assertSmoke(
      (await index.text()).startsWith('# Foreign Garden'),
      'the shipped preview served an agent index without the configured title',
    );

    const copy = await fetch(`http://127.0.0.1:${port}/notes/welcome.md`);
    assertSmoke(copy.status === 200, 'the shipped preview did not serve a note copy');
    const copyType = copy.headers.get('content-type') ?? '';
    assertSmoke(copyType.startsWith('text/markdown'), 'the shipped preview served a note copy as ' + copyType);
    const copyBody = await copy.text();
    assertSmoke(copyBody.startsWith('# Welcome'), 'the shipped preview served a note copy without its title');
    assertSmoke(
      copyBody.includes('https://notes.example.org/notes/welcome/'),
      'the shipped preview served a note copy with no canonical URL',
    );

    const withheldCopy = await fetch(`http://127.0.0.1:${port}/notes/private.md`);
    assertSmoke(withheldCopy.status === 404, 'the shipped preview served a withheld note copy');
    await withheldCopy.body?.cancel();
  } finally {
    if (!exited) {
      killProcessTree(preview.pid);
      await exitPromise;
    }
  }
}

/** Verify the packaged R2 page decodes all absolute custom-domain images with JS disabled. */
async function checkAbsoluteImages(
  browser: Browser,
  server: ServedSite,
  objects: ReadonlyMap<string, { readonly bytes: Buffer; readonly contentType: string }>,
): Promise<void> {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.route('https://media.invalid/**', async (route) => {
      const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
      const object = objects.get(pathname);
      if (object === undefined) {
        await route.fulfill({ status: 404, body: '' });
        return;
      }
      await route.fulfill({ status: 200, contentType: object.contentType, body: object.bytes });
    });

    const response = await page.goto(`${server.origin}/notes/welcome/`, { waitUntil: 'load' });
    const policy = response?.headers()['content-security-policy'] ?? '';
    assertSmoke(
      /img-src[^;]*https:/.test(policy),
      'the packaged R2 output was not served under a policy that allows HTTPS images: ' +
        JSON.stringify(policy),
    );

    const count = await page.locator('article img').count();
    for (let index = 0; index < count; index += 1) {
      await page.locator('article img').nth(index).scrollIntoViewIfNeeded();
    }
    await page.waitForFunction(() =>
      [...document.querySelectorAll('article img')].every((image) => (image as HTMLImageElement).complete),
    );
    const images = await page.locator('article img').evaluateAll((nodes) =>
      (nodes as HTMLImageElement[]).map((image) => ({
        src: image.getAttribute('src') ?? '',
        width: image.naturalWidth,
      })),
    );
    assertSmoke(images.length === 10, 'the packaged R2 page rendered ' + images.length + ' images');
    assertSmoke(
      images.every((image) => image.src.startsWith('https://media.invalid/_assets/')),
      'a packaged R2 image did not use the custom-domain origin: ' + JSON.stringify(images),
    );
    assertSmoke(
      images.every((image) => image.width > 0),
      'the browser did not decode a packaged R2 image: ' + JSON.stringify(images),
    );
  } finally {
    await context.close();
  }
}

/** Verify same-origin images decode with JS disabled, carry dimensions/captions, and match their digests. */
async function checkImages(
  browser: Browser,
  server: ServedSite,
  expectedFiles: readonly string[],
): Promise<void> {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const response = await page.goto(`${server.origin}/notes/welcome/`, { waitUntil: 'load' });
    const policy = response?.headers()['content-security-policy'] ?? '';
    assertSmoke(
      /img-src[^;]*'self'/.test(policy),
      'the foreign build was not served under a policy that allows same-origin images: ' + JSON.stringify(policy),
    );

    const count = await page.locator('article img').count();
    for (let index = 0; index < count; index += 1) {
      await page.locator('article img').nth(index).scrollIntoViewIfNeeded();
    }
    await page.waitForFunction(() =>
      [...document.querySelectorAll('article img')].every((image) => (image as HTMLImageElement).complete),
    );
    const images = await page.locator('article img').evaluateAll((nodes) =>
      (nodes as HTMLImageElement[]).map((image) => ({
        src: image.getAttribute('src') ?? '',
        width: image.naturalWidth,
        height: image.naturalHeight,
        attributeWidth: image.getAttribute('width'),
        attributeHeight: image.getAttribute('height'),
        complete: image.complete,
        alt: image.getAttribute('alt'),
        loading: image.getAttribute('loading'),
        decoding: image.getAttribute('decoding'),
        caption: image.closest('figure')?.querySelector('figcaption')?.textContent ?? null,
      })),
    );
    assertSmoke(images.length >= 8, 'the foreign note rendered fewer images than it embeds: ' + JSON.stringify(images));
    for (const image of images) {
      assertSmoke(image.src.startsWith('/_assets/'), 'an image points outside the published assets: ' + image.src);
      assertSmoke(image.complete, 'an image never finished loading: ' + image.src);
      assertSmoke(image.width > 0, 'the browser decoded nothing for ' + image.src);
      assertSmoke(image.decoding === 'async', 'an image carries no async decoding hint: ' + image.src);
    }
    const diagram = images.find((image) => image.src.endsWith('-diagram.webp'));
    assertSmoke(diagram, 'the packaged page lost its rasterized SVG: ' + JSON.stringify(images.map((image) => image.src)));
    assertSmoke(
      diagram.attributeWidth === '360' && diagram.attributeHeight === '160',
      'the SVG was laid out at its raster size instead of its logical size: ' + JSON.stringify(diagram),
    );
    assertSmoke(
      diagram.width === 720 && diagram.height === 320,
      'the SVG did not decode at twice its logical size: ' + JSON.stringify(diagram),
    );
    assertSmoke(
      !images.some((image) => image.src.endsWith('.svg')),
      'an SVG source reached a served image URL: ' + JSON.stringify(images.map((image) => image.src)),
    );
    assertSmoke(images[0]!.loading === 'eager', 'the lead image does not load eagerly: ' + JSON.stringify(images[0]));
    for (const image of images.slice(1)) {
      assertSmoke(image.loading === 'lazy', 'a below-the-fold image is not lazy: ' + image.src);
    }
    const sized = Object.entries({
      'portrait.webp': [24, 72],
      'screenshot.webp': [480, 120],
      'transparent.webp': [96, 96],
      'photo-large.webp': [800, 600],
    } as const);
    for (const [suffix, [width, height]] of sized) {
      const image = images.find((candidate) => candidate.src.endsWith(`-${suffix}`));
      assertSmoke(image, 'the foreign page lost its ' + suffix);
      assertSmoke(
        image.attributeWidth === String(width) && image.attributeHeight === String(height),
        suffix + ' was emitted without its intrinsic dimensions: ' + JSON.stringify(image),
      );
      assertSmoke(
        image.width === width && image.height === height,
        suffix + ' decoded at a different size than its header declared',
      );
    }
    assertSmoke(
      images.some((image) => image.caption === 'A packaged portrait caption' && image.alt === 'a narrow portrait gradient'),
      'the packaged figure lost its caption or replaced its alt: ' + JSON.stringify(images),
    );
    assertSmoke(
      images.find((image) => image.src.endsWith('-transparent.webp'))?.alt === '',
      'the decorative image lost its empty alt',
    );

    const contentTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.avif': 'image/avif',
    };
    const served = new Set(images.map((image) => image.src));
    assertSmoke(served.size === expectedFiles.length, 'the page shows ' + served.size + ' assets, the output carries ' + expectedFiles.length);
    for (const url of served) {
      const asset = await fetch(server.origin + url);
      assertSmoke(asset.status === 200, url + ' returned ' + asset.status);
      const extension = url.slice(url.lastIndexOf('.'));
      assertSmoke(
        asset.headers.get('content-type') === contentTypes[extension],
        url + ' was served as ' + String(asset.headers.get('content-type')),
      );
      const bytes = Buffer.from(await asset.arrayBuffer());
      const digest = createHash('sha256').update(bytes).digest('hex');
      assertSmoke(
        digest === url.slice('/_assets/'.length, '/_assets/'.length + 64),
        url + ' served bytes that do not hash to its digest',
      );
    }
  } finally {
    await context.close();
  }
}

/**
 * Serve `dist` under its generated `_headers`, launch Chromium, and run all
 * same-origin browser checks (images, lazy reading + preview, tag enumeration,
 * local graph, static fallback), guaranteeing server teardown even if browser
 * launch throws.
 */
export async function verifySameOriginBrowserPhase(options: {
  dist: string;
  assetFiles: readonly string[];
  publicNotes: readonly { slug: string; title: string }[];
  secondTitle: string;
}): Promise<void> {
  const server = await serveDist(options.dist, { headersFile: join(options.dist, '_headers') });
  try {
    const workerChunk = workerScriptPath(options.dist);
    const browser = await launchSmokeBrowser();
    try {
      await checkImages(browser, server, options.assetFiles);
      await checkReadingAndPreview(browser, server, workerChunk, options.secondTitle);
      await checkTagEnumeration(browser, server, options.publicNotes);
      await checkGraph(browser, server);
      await checkStaticFallback(browser, server);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}

/**
 * Serve the packaged R2 `dist` under its generated `_headers`, launch Chromium,
 * and verify absolute custom-domain image decoding against `objects`,
 * guaranteeing server teardown even if browser launch throws.
 */
export async function verifyR2BrowserPhase(
  r2Dist: string,
  objects: ReadonlyMap<string, { readonly bytes: Buffer; readonly contentType: string }>,
): Promise<void> {
  const server = await serveDist(r2Dist, { headersFile: join(r2Dist, '_headers') });
  try {
    const browser = await launchSmokeBrowser();
    try {
      await checkAbsoluteImages(browser, server, objects);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}
