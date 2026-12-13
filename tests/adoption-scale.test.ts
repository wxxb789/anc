/**
 * Scale and runtime-environment adoption gates: bounded explorer rail across
 * 60/400-note builds, browser fold visibility at 1280x720, and building from a
 * read-only package root.
 */

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { describe, test } from 'vitest';

import { GROUP_WINDOW } from '../src/lib/collection-navigation.ts';
import { pageCount } from '../src/lib/routes.ts';
import { withScratchSync, writeText } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BINARY = join(ROOT, 'bin', 'anc.mjs');

function cli(cwd: string, ...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [BINARY, ...args], { cwd, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function generateSyntheticCorpus(destination: string, notes: number): void {
  mkdirSync(destination, { recursive: true });
  const generate = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { generateCorpus } from ${JSON.stringify(pathToFileURL(join(ROOT, 'scripts/generate-corpus.ts')).href)};` +
        `await generateCorpus(${JSON.stringify(destination)}, { notes: ${notes}, seed: 7 });`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(generate.status, 0, `corpus generation failed:\n${generate.stdout}${generate.stderr}`);
}

function denyWrites(directory: string): () => void {
  const user = process.env.USERNAME ?? '';
  const applied = spawnSync('icacls', [directory, '/deny', `${user}:(W)`], { encoding: 'utf8' });
  assert.equal(applied.status, 0, `could not deny writes on ${directory}: ${applied.stdout}${applied.stderr}`);
  return () => {
    spawnSync('icacls', [directory, '/remove:d', user], { encoding: 'utf8' });
  };
}

describe('rail scale', { concurrent: false }, () => {
  test('the explorer bounds every collection independently of corpus size', () => {
    const railOf = (html: string): { bytes: number; links: number; counts: number[] } | undefined => {
      const start = html.indexOf('<nav class="explorer"');
      if (start < 0) return undefined;
      const rail = html.slice(start, html.indexOf('</nav>', start) + '</nav>'.length);
      return {
        bytes: Buffer.byteLength(rail, 'utf8'),
        links: (rail.match(/<li><a href="\/notes\//g) ?? []).length,
        counts: [...rail.matchAll(/<span class="explorer-count">(\d+)<\/span>/g)].map(([, n]) => Number(n)),
      };
    };

    const measure = (notes: number) =>
      withScratchSync(`tk36-scale-${notes}-`, (root) => {
        generateSyntheticCorpus(join(root, 'notes'), notes);
        const build = cli(root, 'build', '--content', 'notes', '--out', 'dist');
        assert.equal(build.status, 0, `the ${notes}-note build failed:\n${build.output}`);

        const noteDirectory = join(root, 'dist', 'notes');
        const slugs = readdirSync(noteDirectory);
        const rail = railOf(readFileSync(join(noteDirectory, slugs[0]!, 'index.html'), 'utf8'));
        assert.ok(rail, `the ${notes}-note build renders no rail`);

        const visited = new Set<string>();
        let cards = 0;
        for (let route = '/'; ; ) {
          assert.ok(!visited.has(route), `home listing revisits ${route}`);
          visited.add(route);
          const html = readFileSync(join(root, 'dist', route.slice(1), 'index.html'), 'utf8');
          cards += (html.match(/<article class="note-card">/g) ?? []).length;
          const next = /<a class="pager-next" href="([^"]+)"/.exec(html)?.[1];
          if (next === undefined) break;
          route = next;
        }

        let largest = 0;
        const pending = [join(root, 'dist')];
        while (pending.length > 0) {
          const directory = pending.pop()!;
          for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) pending.push(path);
            else if (entry.name.endsWith('.html')) largest = Math.max(largest, statSync(path).size);
          }
        }
        const secondPath = join(root, 'dist', 'page', '2', 'index.html');
        return {
          ...rail,
          pages: slugs.length,
          cards,
          listingPages: visited.size,
          largest,
          second: existsSync(secondPath) ? readFileSync(secondPath, 'utf8') : '',
          sitemap: readFileSync(join(root, 'dist', 'sitemap.xml'), 'utf8'),
        };
      });

    const small = measure(60);
    const large = measure(400);
    assert.ok(large.pages > small.pages * 4);

    for (const [name, built] of [['small', small], ['large', large]] as const) {
      const expectedLinks = built.counts.reduce((sum, count) => sum + Math.min(count, GROUP_WINDOW), 0);
      assert.equal(built.links, expectedLinks, `${name}: rail links mismatch`);
      assert.equal(built.counts.reduce((a, b) => a + b, 0), built.pages, `${name}: rail counts != pages`);
      assert.equal(built.cards, built.pages, `${name}: home listing cards != pages`);
      assert.ok(built.largest <= 250 * 1024, `${name}: largest HTML ${built.largest} B > 250 KB`);
    }
    assert.ok(large.bytes < small.bytes * 1.5);
    assert.ok(large.counts.some((count) => count > GROUP_WINDOW));
    assert.ok(large.listingPages > small.listingPages);

    assert.match(large.second, /<link rel="canonical" href="[^"]*\/page\/2\/"/);
    assert.match(large.second, /<link rel="prev" href="[^"]*\/"/);
    assert.match(large.second, /<a class="pager-next" href="\/page\/3\/"/);

    const listingPages = pageCount(large.pages);
    assert.ok(listingPages > 1);
    for (const route of ['/page/2/', `/page/${listingPages}/`, '/recent/page/2/', `/recent/page/${listingPages}/`]) {
      assert.ok(large.sitemap.includes(`${route}</loc>`), `sitemap omits ${route}`);
    }
    assert.ok(!large.sitemap.includes(`/page/${listingPages + 1}/`));
  }, 600_000);

  test('the rail shows the reader their own position without scrolling', async (context) => {
    // Dynamic import keeps non-browser environments from loading Playwright unless invoked.
    const { chromium } = await import('playwright');
    let executable: string | undefined;
    try {
      executable = chromium.executablePath();
    } catch {
      executable = undefined;
    }
    if (executable === undefined || !existsSync(executable)) {
      return context.skip('run `pnpm exec playwright install chromium` for the rendered rail gate');
    }

    const directory = mkdtempSync(join(tmpdir(), 'tk36-rendered-'));
    const server = createServer((request, response) => {
      let path = join(directory, 'dist', decodeURIComponent((request.url ?? '/').split('?')[0]!));
      if (existsSync(path) && statSync(path).isDirectory()) path = join(path, 'index.html');
      if (!existsSync(path)) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, {
        'content-type': path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
      });
      response.end(readFileSync(path));
    });

    try {
      generateSyntheticCorpus(join(directory, 'notes'), 300);
      const build = cli(directory, 'build', '--content', 'notes', '--out', 'dist');
      assert.equal(build.status, 0, build.output);

      const { promise: listening, resolve: onListen } = Promise.withResolvers<void>();
      server.listen(0, '127.0.0.1', onListen);
      await listening;
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, javaScriptEnabled: false });
        const slugs = readdirSync(join(directory, 'dist', 'notes')).sort();
        const step = Math.max(1, Math.floor(slugs.length / 40));
        const tailRegression = 'notes-reference-marsh-cloud-129';
        assert.ok(slugs.includes(tailRegression));
        const sampled = [...new Set([...slugs.filter((_, i) => i % step === 0).slice(0, 40), tailRegression])];

        const hidden: string[] = [];
        let checked = 0;
        for (const slug of sampled) {
          await page.goto(`${origin}/notes/${slug}/`, { waitUntil: 'load' });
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
          checked += 1;
          if (state !== 'visible') hidden.push(slug);
        }
        assert.ok(checked >= 30);
        assert.deepEqual(hidden, [], `${hidden.length}/${checked} pages put aria-current below the rail fold`);
      } finally {
        await browser.close();
      }
    } finally {
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 600_000);
});

test('a read-only package root builds through a temporary workspace', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'anc-readonly-root-'));
  const pkg = join(root, 'package');
  const user = join(root, 'notes-repo');
  let restore = () => {};
  try {
    mkdirSync(pkg, { recursive: true });
    for (const name of ['bin', 'scripts', 'src', 'public', 'astro.config.mjs', 'package.json', 'tsconfig.json']) {
      cpSync(join(ROOT, name), join(pkg, name), { recursive: true });
    }
    symlinkSync(join(ROOT, 'node_modules'), join(pkg, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    writeText(user, 'notes/note.md', '# Note\n\nThe body.\n');

    restore = process.platform === 'win32' ? denyWrites(pkg) : (chmodSync(pkg, 0o555), () => chmodSync(pkg, 0o755));
    let enforced = false;
    try {
      const probe = mkdtempSync(join(pkg, '.probe-'));
      rmSync(probe, { recursive: true, force: true });
    } catch {
      enforced = true;
    }
    if (!enforced) return context.skip('this platform does not refuse a directory write');

    const result = spawnSync(
      process.execPath,
      [join(pkg, 'bin', 'anc.mjs'), 'build', '--content', 'notes', '--out', 'dist'],
      { cwd: user, encoding: 'utf8', timeout: 240_000 },
    );
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.ok(existsSync(join(user, 'dist', 'index.html')));
    assert.ok(existsSync(join(user, 'dist', 'notes', 'note', 'index.html')));
    restore();
    assert.deepEqual(readdirSync(pkg).filter((name) => name.startsWith('.')), []);
  } finally {
    restore();
    try {
      chmodSync(pkg, 0o755);
    } catch {
      // ignore if directory was never created
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 300_000);
