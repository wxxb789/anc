/** Producer metadata must reach the routes and links readers receive. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';

import { routeKey, tagRoute } from '../src/lib/routes.ts';
import { buildCached } from './support/build-cache.ts';
import { runAncAsync } from './support/cli.ts';
import { filesUnder, readPublishedText } from './support/fs-tree.ts';
import { gitEnv, initRepo } from './support/git.ts';
import { previewCorpus } from './support/preview-site.ts';
import { useScratch, writeText } from './support/scratch.ts';
import { snapshotNotes } from './support/snapshot.ts';

const scratch = useScratch('producer-tag-route-');

/**
 * The first `element` of a page. The explorer rail and the breadcrumbs link
 * notes and collections from outside it, so a whole-page search for a route
 * passes whether or not the part under test links anything.
 */
function part(html: string, element: 'main' | 'article'): string {
  const found = new RegExp(`<${element}\\b[^>]*>[\\s\\S]*?</${element}>`).exec(html);
  assert.ok(found, `the page has no <${element}>`);
  return found[0];
}

test('frontmatter tags and the first folder reach their public routes', async () => {
  const dist = await buildCached({ files: previewCorpus() });

  const noteRoute = '/notes/custom-note/';
  const note = readFileSync(join(dist, 'notes', 'custom-note', 'index.html'), 'utf8');
  assert.match(note, /<html lang="zh-CN"/);
  assert.ok(note.includes('链出笔记'));
  assert.ok(note.includes('A concise public summary.'));
  assert.ok(note.includes('别名'));
  assert.ok(note.includes('<li>Earlier Note</li>'));
  assert.ok(note.includes('<li>旧标题</li>'));
  const snapshot = snapshotNotes(dist);
  const custom = snapshot.find((entry) => entry.slug === 'custom-note');
  assert.ok(custom, 'the snapshot carries no row for the custom note');
  assert.deepEqual(custom.aliases, ['Earlier Note', '旧标题']);
  const fragments = filesUnder(dist)
    .filter((name) => name.endsWith('.pf_fragment'))
    .map((name) => readPublishedText(join(dist, name)))
    .join('\n');
  assert.ok(fragments.includes('Earlier Note'));
  assert.ok(fragments.includes('旧标题'));
  const sourcePage = readFileSync(join(dist, 'notes', 'producer-source', 'index.html'), 'utf8');
  assert.ok(part(sourcePage, 'article').includes(`href="${noteRoute}"`));
  for (const label of ['Security', 'field notes']) {
    const route = tagRoute(routeKey(label));
    const page = readFileSync(
      join(dist, ...route.split('/').filter(Boolean), 'index.html'),
      'utf8',
    );
    assert.ok(note.includes(`href="${route}"`));
    assert.ok(part(page, 'main').includes(`href="${noteRoute}"`));
  }
  const collection = readFileSync(join(dist, 'collections', 'projects', 'index.html'), 'utf8');
  // The metadata entry, not the breadcrumb that names the same route.
  assert.match(note, /<dd\b[^>]*>\s*<a\b[^>]*href="\/collections\/projects\/"/);
  assert.ok(part(collection, 'main').includes(`href="${noteRoute}"`));
}, 120_000);

test('unroutable and colliding tags fail by public literal and private labels', async () => {
  await Promise.all(
    (
      [
        ['  - ---', ['---']],
        ['  - C++\n  - C#', ['C++', 'C#']],
      ] as const
    ).map(async ([yaml, labels]) => {
      const directory = scratch();
      initRepo(directory);
      writeText(directory, 'note.md', `---\ntags:\n${yaml}\n---\n\n# Note\n`);

      const { status, output } = await runAncAsync(directory, ['build'], { env: gitEnv() });
      assert.equal(status, 1, output);
      assert.ok(output.includes('generated content cannot pass schema and route validation'));

      const report = JSON.parse(
        readFileSync(join(directory, '.git', 'publish-report', 'content-report.json'), 'utf8'),
      ) as { failure?: { code?: string; detail?: string } };
      assert.equal(report.failure?.code, 'invalid-generated-content');
      for (const label of labels) {
        assert.ok(report.failure?.detail?.includes(label));
        assert.ok(!output.includes(label));
      }
    }),
  );
}, 120_000);
