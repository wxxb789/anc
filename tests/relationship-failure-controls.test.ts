/**
 * The relationship projection's failure controls, and the helper routes that
 * must not become relationships.
 *
 * `docs/goals/archive/0002-consistent-static-relationships.md`'s "Useful failure
 * controls" row requires that invalid self/dangling/duplicate rows, tag-key
 * collisions, unexpected schema members, and a deliberately inverted or omitted
 * authored relation are each rejected by a gate. Three of those are held
 * elsewhere and are deliberately not restated here: unexpected schema members in
 * `tests/snapshot-contract.test.ts`, inverted/omitted authoring in
 * `tests/content-contract.test.ts` and `tests/snapshot-hydration.test.ts`, and
 * tag-key collisions in `tests/route-model.test.ts` (alias collisions live in
 * `tests/discovery.test.ts`). This file closes the remaining two:
 *
 * 1. the SQLite constraints themselves, over a snapshot the real
 *    `writeSnapshot` wrote — a duplicate alias ordinal, a duplicate alias label,
 *    a duplicate edge, a self edge, a dangling edge, and a duplicate tag
 *    membership;
 * 2. helper-page targets, which `docs/core-design/content-semantics.md` (lines
 *    23-24) requires to produce no `nodes` row and no `edges` row — over both
 *    the pure traversal and a corpus carried through `discover`,
 *    `resolveCorpusLinks`, and `writeSnapshot`.
 *
 * Nothing here is a hand-built schema fixture: every assertion runs against the
 * producer's own output, so a green run is a statement about the shipped shape.
 */

import { renameSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { indexCorpus, type CorpusFile } from '../src/lib/link-resolution.ts';
import { validateArtifact, type ContentArtifact } from '../src/lib/schema.ts';
import { snapshotFileName } from '../src/lib/snapshot.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { resolveLinksIn } from '../scripts/resolve-links.ts';
import { discover, resolveCorpusLinks } from '../scripts/markdown-to-artifact.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import { useScratch, writeTree } from './support/scratch.ts';
import { fixtureArtifact } from './support/snapshot-fixtures.ts';
import { snapshotEdges, snapshotNotes } from './support/snapshot.ts';

const scratch = useScratch('rel-');

/**
 * Rows built from the projection's own first alias and edge, so each collides
 * with exactly one declared constraint of `docs/core-design/sqlite-contract.md`.
 * The error text names the constraint that fired, so none can pass for another.
 */
const VIOLATIONS: readonly { name: string; sql: string; refusal: RegExp }[] = [
  {
    name: 'a second alias at one ordinal',
    sql: `INSERT INTO aliases (node_id, ordinal, alias)
          SELECT node_id, ordinal, 'another label' FROM aliases LIMIT 1`,
    refusal: /UNIQUE constraint failed: aliases\.node_id, aliases\.ordinal/,
  },
  {
    name: 'one alias label twice for one note',
    sql: `INSERT INTO aliases (node_id, ordinal, alias)
          SELECT node_id, ordinal + 1000, alias FROM aliases LIMIT 1`,
    refusal: /UNIQUE constraint failed: aliases\.node_id, aliases\.alias/,
  },
  {
    name: 'one directed edge twice',
    sql: 'INSERT INTO edges (source_id, target_id) SELECT source_id, target_id FROM edges LIMIT 1',
    refusal: /UNIQUE constraint failed: edges\.source_id, edges\.target_id/,
  },
  {
    name: 'a self edge',
    sql: 'INSERT INTO edges (source_id, target_id) SELECT source_id, source_id FROM edges LIMIT 1',
    refusal: /CHECK constraint failed: source_id <> target_id/,
  },
  {
    // Enforced only because the connection turns `foreign_keys` on.
    name: 'a dangling edge',
    sql: 'INSERT INTO edges (source_id, target_id) SELECT source_id, 100000 FROM edges LIMIT 1',
    refusal: /FOREIGN KEY constraint failed/,
  },
  {
    name: 'a second membership of one note under one tag',
    sql: 'INSERT INTO node_tags (tag_id, node_id) SELECT tag_id, node_id FROM node_tags LIMIT 1',
    refusal: /UNIQUE constraint failed: node_tags\.tag_id, node_tags\.node_id/,
  },
];

test('the finalized snapshot refuses a duplicate, self, or dangling relationship row', () => {
  const written = writeSnapshot(fixtureArtifact(), join(scratch(), 'snapshot.sqlite'));
  const database = new DatabaseSync(written.path);
  try {
    database.exec('PRAGMA foreign_keys = ON');
    const count = (table: string): number =>
      Number(database.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()!['c']);
    const counts = () => ['nodes', 'edges', 'aliases', 'node_tags'].map(count);
    const before = counts();
    assert.ok(before.every((rows) => rows > 0), 'the fixture projection is empty, so no constraint below can fire');

    for (const { name, sql, refusal } of VIOLATIONS) {
      assert.throws(() => database.prepare(sql).run(), refusal, `${name} was accepted`);
    }
    assert.deepEqual(counts(), before, 'a rejected insert changed a table');

    // The positive control: this connection can insert a legal edge at all.
    database.exec('BEGIN IMMEDIATE');
    const inserted = database
      .prepare(
        `INSERT INTO edges (source_id, target_id)
         SELECT s.id, t.id FROM nodes AS s, nodes AS t
         WHERE s.id <> t.id AND NOT EXISTS (SELECT 1 FROM edges WHERE source_id = s.id AND target_id = t.id)
         LIMIT 1`,
      )
      .run();
    assert.equal(Number(inserted.changes), 1, 'a legal edge insert changed no row');
    database.exec('ROLLBACK');
  } finally {
    database.close();
  }
});

/** The corpus the pure-traversal gate resolves against. */
const CORPUS: readonly CorpusFile[] = [
  { path: 'index.md', slug: 'index' },
  { path: 'notes/beta.md', slug: 'notes-beta' },
];

/**
 * One helper route per line, each with a distinctive label.
 *
 * `404.html` is included because `404` is in `RESERVED_SLUGS`
 * (`src/lib/schema.ts`) and the artifact's own 404 page is `/404.html`. Every
 * entry is a route this site serves and therefore a target a note may
 * reasonably name, and the sentence in `content-semantics.md` is about all of
 * them: no helper-page target enters `nodes` or `edges`.
 */
const HELPER_LINKS = [
  ['private-index', '/private/'],
  ['tag-index', '/tags/some-tag/'],
  ['graph-index', '/graph/'],
  ['recent-index', '/recent/'],
  ['collection-index', '/collections/topic/'],
  ['404 page', '/404.html'],
] as const;

/** One body naming every helper route, with one real note as the control. */
const HELPER_BODY = [
  '# Index',
  '',
  ...HELPER_LINKS.map(([label, href]) => `Helper [${label}](${href}).`),
  'Control [beta](notes/beta.md).',
].join('\n');

test('a helper-route link resolves to no edge and degrades to its label', async () => {
  // The pure-traversal half, driven exactly as `tests/link-traversal.test.ts`
  // drives `resolveLinksIn`, with the producer's default route shape
  // (`/${slug}/`, later rewritten to the real route by the renderer).
  const result = await resolveLinksIn(HELPER_BODY, 'index.md', indexCorpus(CORPUS), 'index', (slug) => `/${slug}/`, {
    // The body carries no image, so this publisher is never consulted; it
    // exists because the traversal requires one.
    publish: async () => ({ kind: 'failed', reason: 'missing' }),
  });

  // By content, not by count: one wrong edge and the right one are the same
  // cardinality, and the property is *which* target the projection may name.
  assert.deepEqual(result.outgoing, ['notes-beta'], 'a helper route produced an edge, or the real link did not');

  // Exact output, measured against the shipped walk. Every helper link takes
  // the `unresolved` branch: a helper path carries no scheme, so `isExternal`
  // does not fire; it goes through the same tiers as a note link, matches no
  // corpus basename, and degrades to the label its author wrote. The
  // alternative a future route allowlist would choose — leaving the href live —
  // is a product decision this gate does not make; what it pins is that the
  // *relationship* projection and the resolver agree that no note is named.
  //
  // The whole string is asserted because a per-construct `includes` check
  // cannot see a rewrite that kept the label but mangled the sentence around
  // it.
  const rewritten = [
    '# Index',
    '',
    ...HELPER_LINKS.map(([label]) => `Helper ${label}.`),
    'Control [beta](/notes-beta/).',
  ].join('\n');
  assert.equal(result.markdown, rewritten, 'a helper link did not degrade to its label');

  // Non-vacuity: the walk really ran, over the real link, and rewrote it to its
  // route.
  assert.ok(
    result.markdown.includes('Control [beta](/notes-beta/).'),
    'the control link was not rewritten, so the traversal did not run',
  );

  // Each helper is *reported* as unresolved, so the author sees the degraded
  // link in the report rather than discovering a missing anchor. This is also
  // the non-vacuity for the degradation above: a walk that never visited these
  // nodes would have no findings here and would pass a bare output check.
  assert.deepEqual(
    result.findings.map((finding) => [finding.link, finding.outcome]),
    HELPER_LINKS.map(([label, href]) => [`[${label}](${href})`, 'unresolved']),
    'a helper link was not reported as unresolved',
  );
});

test('a built corpus with helper-route links has one node per note and one edge per real link', async () => {
  const root = scratch();
  writeTree(root, { 'index.md': `${HELPER_BODY}\n`, 'notes/beta.md': '# Beta\n\nprose\n' });

  const discovery = await discover(root);
  await resolveCorpusLinks(discovery);

  // The producer's IR first: one outgoing target, the real note, and no
  // helper-derived slug. The snapshot below must project exactly this.
  const index = discovery.entries.find((entry) => entry.slug === 'index')!;
  assert.deepEqual(index.outgoing, ['notes-beta'], 'the producer IR carries a helper edge');
  assert.equal(discovery.counts.published, 2, 'the fixture did not publish two notes, so the counts below prove nothing');

  const content: ContentArtifact = validateArtifact(
    { version: 1, entries: discovery.entries },
    'content directory',
  );

  // Write under a digest name, the shape `tests/support/snapshot.ts` reads,
  // so the assertions use the shipped reader rather than a second join.
  const out = join(root, 'out');
  const written = writeSnapshot(content, join(out, 'data', 'site.sqlite'));
  renameSync(join(out, 'data', 'site.sqlite'), join(out, snapshotFileName(written.digest)));

  // Nodes: exactly the published note files. A helper route that minted a
  // placeholder row would appear here by name.
  const notes = snapshotNotes(out);
  assert.deepEqual(
    notes.map((note) => note.slug),
    ['index', 'notes-beta'],
    'a helper route became a node, or a published note did not',
  );
  assert.equal(
    notes.length,
    discovery.counts.published,
    'the snapshot node count does not match the number of published note files',
  );

  // Edges: exactly the real control pair, asserted by content so a wrong edge
  // of the same cardinality fails here.
  assert.deepEqual(
    snapshotEdges(out),
    [['index', 'notes-beta']],
    'the snapshot carries an edge a helper route produced, or lost the real one',
  );
});
