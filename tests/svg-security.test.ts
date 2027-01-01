/**
 * Goal 0012's security boundary, tested on both layers separately.
 *
 * The policy refuses every external reference, so a build-level test alone cannot
 * tell whether the *renderer* would have resolved one had the policy let it
 * through. librsvg is given a byte buffer with no base URI, so even a reference
 * the policy missed has no path to resolve. These gates therefore exercise:
 *
 * 1. the producer and the shipped binary over a hostile corpus, proving no host
 *    path is disclosed and no request leaves the process;
 * 2. the rasterizer called **directly**, bypassing the policy, with the same
 *    references, proving the buffer boundary holds on its own;
 * 3. a failed build leaving the previous `dist/` byte-identical, and a good one
 *    publishing no SVG source.
 */

import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import sharp from 'sharp';

import { copyDist } from './support/build-cache.ts';
import { runAncAsync } from './support/cli.ts';
import { filesUnder, readPublishedText, treeDigest } from './support/fs-tree.ts';
import { expectMediaRefusal, withMediaWorkspace } from './support/media-pipeline.ts';
import { mediaSite } from './support/media-site.ts';
import { svgFixture } from './support/media-svg.ts';
import { useScratch, writeBytes, writeText } from './support/scratch.ts';

const scratch = useScratch('svg-security-');

const svgDocument = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64">${body}</svg>`;

const note = (asset: string): string => `# Page\n\nA paragraph so the search index has text.\n\n![x](assets/${asset})\n`;

const magentaCanary = (path: string): Promise<unknown> =>
  sharp({ create: { width: 64, height: 64, channels: 3, background: '#ff00ff' } }).png().toFile(path);

async function magentaPixels(input: string | Buffer): Promise<number> {
  const { data, info } = await sharp(input, { density: 144 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  for (let index = 0; index < data.length; index += info.channels) {
    if (data[index]! > 200 && data[index + 1]! < 60 && data[index + 2]! > 200) count += 1;
  }
  return count;
}

test('a host canary cannot be read through any SVG reference, with or without the policy', async () => {
  const outside = scratch();
  const canary = join(outside, 'canary.png');
  await magentaCanary(canary);
  const root = scratch();
  const relativeCanary = relative(join(root, 'notes', 'assets'), canary).replaceAll('\\', '/');
  const url = pathToFileURL(canary).href;
  const hostile = svgDocument(
    [url, relativeCanary]
      .flatMap((href) => [`<image href="${href}" width="64" height="64"/>`, `<image xlink:href="${href}" width="64" height="64"/>`])
      .join('') + `<use href="${relativeCanary}#x" width="64" height="64"/>`,
  );
  writeText(root, 'notes/assets/leak.svg', hostile);
  writeText(root, 'notes/gallery.md', note('leak.svg'));

  // Layer 1, through the shipped binary: refused by name, disclosing no path.
  const failed = await runAncAsync(root, ['build', '--content', 'notes', '--out', 'out']);
  assert.notEqual(failed.status, 0, 'the build accepted an external file reference');
  assert.match(failed.output, /external SVG reference|SVG foreign content|unsupported SVG construct/);
  for (const secret of [canary, url, 'file://', relativeCanary]) {
    assert.ok(!failed.output.includes(secret), `the public stream printed ${secret}`);
  }

  // Layer 2: the renderer without the policy. The positive control renders a
  // sibling reference *by path*, which librsvg does resolve; the same bytes as a
  // buffer must not.
  const sibling = svgDocument('<image href="canary.png" width="64" height="64"/>');
  writeFileSync(join(outside, 'sibling.svg'), sibling);
  assert.ok((await magentaPixels(join(outside, 'sibling.svg'))) > 0, 'the detector cannot see a resolved canary');
  for (const document of [sibling, hostile]) {
    assert.equal(await magentaPixels(Buffer.from(document)), 0, 'the rasterizer resolved a reference to the canary');
    const { channels } = await sharp(await sharp(Buffer.from(document), { density: 144 }).png().toBuffer()).stats();
    assert.equal(channels[3]?.mean ?? 0, 0, 'the bypassed render produced visible pixels');
  }
});

test('no request leaves the process, observed at a listening socket', async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', 'the probe server did not bind');
  const origin = `http://127.0.0.1:${address.port}`;
  const hostile = svgDocument(
    `<image href="${origin}/probe.png" width="64" height="64"/>` +
      `<use xlink:href="${origin}/probe.svg#icon" width="16" height="16"/>` +
      `<style>rect { fill: url("${origin}/pattern.svg#tile"); }</style>`,
  );
  try {
    await withMediaWorkspace(
      'svg-network-',
      { 'assets/network.svg': hostile, 'gallery.md': note('network.svg') },
      async (workspace) => {
        const failure = await expectMediaRefusal(workspace);
        assert.ok(!failure.message.includes(origin), 'the public message printed the probe origin');
      },
    );
    // librsvg resolves resources during the render, not after it, so no timer is
    // needed to observe an egress attempt.
    await sharp(Buffer.from(hostile), { density: 144 }).png().toBuffer();
    assert.deepEqual(requests, [], 'the rasterizer made a request');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('a refused SVG leaves the previous output byte-identical and publishes nothing partial', async () => {
  const { dist } = await mediaSite();
  const root = scratch();
  const out = copyDist(dist, join(root, 'out'));
  const before = treeDigest(out);
  writeBytes(root, 'notes/assets/diagram.svg', svgFixture('hostile', 'script.svg'));
  writeText(root, 'notes/gallery.md', note('diagram.svg'));

  const failed = await runAncAsync(root, ['build', '--content', 'notes', '--out', 'out']);
  assert.notEqual(failed.status, 0, 'the build published a hostile SVG');
  assert.deepEqual(treeDigest(out), before, 'a failed build changed the previous output');
});

test('a good build carries no SVG source, no .svg asset, no embedded data: image', async () => {
  const { dist, media } = await mediaSite();
  const sources = Object.keys(media).filter((path) => path.endsWith('.svg')).map((path) => path.slice('assets/'.length));
  const files = filesUnder(dist);

  const indexed = files.filter((file) => file.startsWith('pagefind/'));
  assert.ok(indexed.length > 0, 'the build produced no Pagefind index to inspect');
  const databases = files.filter((file) => file.endsWith('.sqlite'));
  assert.equal(databases.length, 1, 'expected one public database');
  assert.deepEqual(files.filter((file) => file.startsWith('_assets/') && file.endsWith('.svg')), []);

  for (const file of files) {
    assert.ok(!sources.some((name) => file.endsWith(name)), `the source path reached dist: ${file}`);
  }
  for (const file of [...indexed, ...databases]) {
    const bytes = readFileSync(join(dist, file));
    const text = readPublishedText(join(dist, file));
    for (const name of sources) {
      assert.ok(!bytes.includes(name) && !text.includes(name), `${file} carries the source name ${name}`);
    }
  }
  for (const file of databases) {
    assert.ok(!readFileSync(join(dist, file)).includes('xmlns='), `${file}: the database carries SVG XML`);
  }
  // Pagefind's own stylesheet ships an inline SVG icon, so the data: check covers
  // published assets and rendered pages only.
  for (const file of files.filter((name) => name.endsWith('.html') || name.startsWith('_assets/'))) {
    assert.ok(!readFileSync(join(dist, file)).includes('data:image/svg'), `${file}: an SVG data: URL was emitted`);
  }
});
