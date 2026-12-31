/**
 * Scale and runtime-environment adoption gates: bounded explorer rail across
 * 60/400-note builds, browser fold visibility at 1280x720, and building from a
 * read-only package root.
 */

import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, test } from 'vitest';

import { GROUP_WINDOW } from '../src/lib/collection-navigation.ts';
import { pageCount } from '../src/lib/routes.ts';
import { generateCorpus } from '../scripts/generate-corpus.ts';
import { useBrowser } from './support/browser.ts';
import { serveDist } from './support/browser-site.ts';
import { buildCached } from './support/build-cache.ts';
import { ROOT } from './support/cli.ts';
import { filesUnder } from './support/fs-tree.ts';
import { useScratch, withScratch, writeText } from './support/scratch.ts';

/** The read-only `dist/` of a seed-7 synthetic corpus of `notes` notes. */
function corpusBuild(notes: number): Promise<string> {
  return withScratch(`tk36-corpus-${notes}-`, async (directory) => {
    await generateCorpus(directory, { notes, seed: 7 });
    const files = Object.fromEntries(
      filesUnder(directory).map((name) => [name, readFileSync(join(directory, name), 'utf8')]),
    );
    return buildCached({ files });
  });
}

function denyWrites(directory: string): () => void {
  if (process.platform !== 'win32') {
    chmodSync(directory, 0o555);
    return () => chmodSync(directory, 0o755);
  }
  const user = process.env.USERNAME ?? '';
  const applied = spawnSync('icacls', [directory, '/deny', `${user}:(W)`], { encoding: 'utf8' });
  assert.equal(applied.status, 0, `could not deny writes on ${directory}: ${applied.stdout}${applied.stderr}`);
  return () => {
    spawnSync('icacls', [directory, '/remove:d', user], { encoding: 'utf8' });
  };
}

interface ReadOnlyBuild {
  /** `undefined` when the platform does not refuse a directory write. */
  result?: { status: number; output: string };
  user: string;
  /** Dot entries left in the package root after the build. */
  left: string[];
}

const scratch = useScratch('anc-readonly-root-', 'all');

async function buildFromReadOnlyPackage(): Promise<ReadOnlyBuild> {
  const root = scratch();
  const pkg = join(root, 'package');
  const user = join(root, 'notes-repo');
  mkdirSync(pkg, { recursive: true });
  for (const name of ['bin', 'scripts', 'src', 'public', 'astro.config.mjs', 'package.json', 'tsconfig.json']) {
    cpSync(join(ROOT, name), join(pkg, name), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(pkg, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  writeText(user, 'notes/note.md', '# Note\n\nThe body.\n');

  const restore = denyWrites(pkg);
  try {
    try {
      rmSync(mkdtempSync(join(pkg, '.probe-')), { recursive: true, force: true });
      return { user, left: [] };
    } catch {
      // Refused, as required.
    }
    const result = await new Promise<{ status: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [join(pkg, 'bin', 'anc.mjs'), 'build', '--content', 'notes', '--out', 'dist'],
        { cwd: user, encoding: 'utf8', timeout: 240_000 },
        (error, stdout, stderr) => resolve({ status: error === null ? 0 : 1, output: `${stdout}${stderr}` }),
      );
    });
    restore();
    return { result, user, left: readdirSync(pkg).filter((name) => name.startsWith('.')) };
  } finally {
    restore();
  }
}

let small = '';
let large = '';
let readOnly: ReadOnlyBuild;

// Three independent builds at once: the file costs its slowest one.
beforeAll(async () => {
  [small, large, readOnly] = await Promise.all([corpusBuild(60), corpusBuild(400), buildFromReadOnlyPackage()]);
}, 600_000);

/** What one built corpus shows about its rail and listings. */
function measure(dist: string) {
  const page = (route: string) => readFileSync(join(dist, route.slice(1), 'index.html'), 'utf8');
  const slugs = readdirSync(join(dist, 'notes'));
  const html = page(`/notes/${slugs[0]}/`);
  const start = html.indexOf('<nav class="explorer"');
  assert.ok(start >= 0, 'the build renders no rail');
  const rail = html.slice(start, html.indexOf('</nav>', start) + '</nav>'.length);

  const visited = new Set<string>();
  let cards = 0;
  for (let route: string | undefined = '/'; route !== undefined; ) {
    assert.ok(!visited.has(route), `home listing revisits ${route}`);
    visited.add(route);
    const listing = page(route);
    cards += (listing.match(/<article class="note-card">/g) ?? []).length;
    route = /<a class="pager-next" href="([^"]+)"/.exec(listing)?.[1];
  }

  return {
    bytes: Buffer.byteLength(rail, 'utf8'),
    links: (rail.match(/<li><a href="\/notes\//g) ?? []).length,
    counts: [...rail.matchAll(/<span class="explorer-count">(\d+)<\/span>/g)].map(([, n]) => Number(n)),
    pages: slugs.length,
    cards,
    listingPages: visited.size,
    largest: Math.max(
      ...filesUnder(dist)
        .filter((name) => name.endsWith('.html'))
        .map((name) => statSync(join(dist, name)).size),
    ),
  };
}

describe('rail scale', () => {
  test('the explorer bounds every collection independently of corpus size', () => {
    const builds = { small: measure(small), large: measure(large) };
    assert.ok(builds.large.pages > builds.small.pages * 4);

    for (const [name, built] of Object.entries(builds)) {
      const expectedLinks = built.counts.reduce((sum, count) => sum + Math.min(count, GROUP_WINDOW), 0);
      assert.equal(built.links, expectedLinks, `${name}: rail links mismatch`);
      assert.equal(built.counts.reduce((a, b) => a + b, 0), built.pages, `${name}: rail counts != pages`);
      assert.equal(built.cards, built.pages, `${name}: home listing cards != pages`);
      assert.ok(built.largest <= 250 * 1024, `${name}: largest HTML ${built.largest} B > 250 KB`);
    }
    assert.ok(builds.large.bytes < builds.small.bytes * 1.5);
    assert.ok(builds.large.counts.some((count) => count > GROUP_WINDOW));
    assert.ok(builds.large.listingPages > builds.small.listingPages);

    const second = readFileSync(join(large, 'page', '2', 'index.html'), 'utf8');
    assert.match(second, /<link rel="canonical" href="[^"]*\/page\/2\/"/);
    assert.match(second, /<link rel="prev" href="[^"]*\/"/);
    assert.match(second, /<a class="pager-next" href="\/page\/3\/"/);

    const sitemap = readFileSync(join(large, 'sitemap.xml'), 'utf8');
    const listingPages = pageCount(builds.large.pages);
    assert.ok(listingPages > 1);
    for (const route of ['/page/2/', `/page/${listingPages}/`, '/recent/page/2/', `/recent/page/${listingPages}/`]) {
      assert.ok(sitemap.includes(`${route}</loc>`), `sitemap omits ${route}`);
    }
    assert.ok(!sitemap.includes(`/page/${listingPages + 1}/`));
  });

  const browser = useBrowser();

  test('the rail shows the reader their own position without scrolling', async (context) => {
    const served = await serveDist(large);
    try {
      await browser.withPage(
        async (page) => {
          const slugs = readdirSync(join(large, 'notes')).sort();
          const step = Math.max(1, Math.floor(slugs.length / 40));
          // A note that once sat below the fold, pinned beside the even sample.
          const tailRegression = 'notes-reference-marsh-cloud-129';
          assert.ok(slugs.includes(tailRegression));
          const sampled = [...new Set([...slugs.filter((_, i) => i % step === 0).slice(0, 40), tailRegression])];
          assert.ok(sampled.length >= 30);

          const hidden: string[] = [];
          for (const slug of sampled) {
            await page.goto(`${served.origin}/notes/${slug}/`, { waitUntil: 'load' });
            const state = await page.evaluate(() => {
              const rail = document.querySelector('.explorer');
              if (rail === null) return 'no-rail';
              const current = rail.querySelector('[aria-current="page"]');
              if (current === null) return 'no-marker';
              const railBox = rail.getBoundingClientRect();
              const markerBox = current.getBoundingClientRect();
              return markerBox.top >= railBox.top && markerBox.bottom <= railBox.bottom ? 'visible' : 'below-the-fold';
            });
            assert.notEqual(state, 'no-rail', `${slug}: no rail`);
            assert.notEqual(state, 'no-marker', `${slug}: no current marker`);
            if (state !== 'visible') hidden.push(slug);
          }
          assert.deepEqual(hidden, [], `${hidden.length}/${sampled.length} pages put aria-current below the rail fold`);
        },
        { viewport: { width: 1280, height: 720 }, javaScriptEnabled: false },
        context,
      );
    } finally {
      await served.close();
    }
  }, 600_000);
});

test('a read-only package root builds through a temporary workspace', (context) => {
  const { result, user, left } = readOnly;
  if (result === undefined) return context.skip('this platform does not refuse a directory write');
  assert.equal(result.status, 0, result.output);
  assert.ok(existsSync(join(user, 'dist', 'index.html')));
  assert.ok(existsSync(join(user, 'dist', 'notes', 'note', 'index.html')));
  assert.deepEqual(left, []);
});
