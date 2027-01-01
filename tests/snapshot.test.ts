/**
 * The public snapshot contract.
 *
 * These gates exercise the writer and the emitted schema directly against the
 * repository fixture corpus, whose expected rows are computed from the authored
 * entries rather than from the SQL the writer runs. Schema and header acceptance
 * is `tests/snapshot-contract.test.ts`; byte identity is
 * `tests/snapshot-determinism.test.ts`; the batched tag read is
 * `tests/snapshot-hydration.test.ts`.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';

import { tagFacets } from '../src/lib/routes.ts';
import { compareSlugs } from '../src/lib/route-path.ts';
import { NAV_LANGUAGE } from '../src/lib/translations.ts';
import {
  SNAPSHOT_APPLICATION_ID,
  SNAPSHOT_USER_VERSION,
  readSnapshotBinding,
  snapshotRoute,
} from '../src/lib/snapshot.ts';
import { SNAPSHOT_QUERIES } from '../src/lib/snapshot-queries.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import { useScratch } from './support/scratch.ts';
import { openSyntheticSnapshot, type SyntheticSnapshot } from './support/snapshot-db.ts';
import { fixtureArtifact } from './support/snapshot-fixtures.ts';

const artifact = fixtureArtifact();
const scratch = useScratch('anc-snapshot-');

/** One written fixture snapshot, shared by the read-only tests. */
let snapshot: SyntheticSnapshot;
beforeAll(() => {
  snapshot = openSyntheticSnapshot(artifact.entries);
});
afterAll(() => snapshot.close());

/** Rows as plain objects: `node:sqlite` returns null-prototype ones, which strict equality rejects. */
function rows<T>(sql: string, ...params: (string | number)[]): T[] {
  return snapshot.database.prepare(sql).all(...params).map((row) => ({ ...row }) as T);
}

const byPair = (a: readonly [string, string], b: readonly [string, string]): number =>
  compareSlugs(a[0], b[0]) || compareSlugs(a[1], b[1]);

test('nodes, edges, aliases, and tags equal the authored corpus', () => {
  const entries = [...artifact.entries].sort((a, b) => compareSlugs(a.slug, b.slug));
  assert.deepEqual(
    rows('SELECT slug, title, excerpt, language FROM nodes ORDER BY slug'),
    entries.map(({ slug, title, excerpt, language }) => ({ slug, title, excerpt, language: language ?? NAV_LANGUAGE })),
  );
  assert.deepEqual(
    rows<{ source: string; target: string }>(
      `SELECT s.slug AS source, t.slug AS target FROM edges AS e
       JOIN nodes AS s ON s.id = e.source_id JOIN nodes AS t ON t.id = e.target_id
       ORDER BY source, target`,
    ).map((row) => [row.source, row.target]),
    entries.flatMap((entry) => entry.outgoing.map((target) => [entry.slug, target] as const)).sort(byPair),
  );
  assert.deepEqual(
    rows(
      `SELECT n.slug AS slug, a.ordinal AS ordinal, a.alias AS alias
       FROM aliases AS a JOIN nodes AS n ON n.id = a.node_id ORDER BY n.slug, a.ordinal`,
    ),
    entries.flatMap((entry) => (entry.aliases ?? []).map((alias, ordinal) => ({ slug: entry.slug, ordinal, alias }))),
  );

  // Tags in canonical key order, each with its members.
  const tags = rows<{ id: number; key: string; label: string }>('SELECT id, key, label FROM tags ORDER BY key');
  const memberships = rows<{ tag: number; slug: string }>(
    `SELECT nt.tag_id AS tag, n.slug AS slug FROM node_tags AS nt
     JOIN nodes AS n ON n.id = nt.node_id ORDER BY nt.tag_id, n.slug`,
  );
  assert.deepEqual(
    tags.map((tag) => ({
      key: tag.key,
      label: tag.label,
      members: memberships.filter((row) => row.tag === tag.id).map((row) => row.slug),
    })),
    tagFacets(artifact.entries).map((facet) => ({
      key: facet.key,
      label: facet.label,
      members: facet.entries.map((entry) => entry.slug).sort(),
    })),
  );
  assert.equal(
    memberships.length,
    tagFacets(artifact.entries).reduce((sum, facet) => sum + facet.entries.length, 0),
    'a membership row belongs to no tag',
  );
});

test('the binding names the digest of the bytes it wrote', () => {
  const path = join(scratch(), 'site.sqlite');
  const written = writeSnapshot(artifact, path);
  const { url, digest } = written;
  assert.equal(url, snapshotRoute(digest));
  assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), digest);
  assert.deepEqual(readSnapshotBinding({ url, digest }), {
    url,
    digest,
    applicationId: SNAPSHOT_APPLICATION_ID,
    userVersion: SNAPSHOT_USER_VERSION,
  });
  assert.equal(readSnapshotBinding({ url: '/data/site.zzz.sqlite', digest }), undefined);
  assert.equal(readSnapshotBinding({ url, digest: 'not-a-digest' }), undefined);
});

test('a dangling or self edge is rejected rather than silently dropped', () => {
  const directory = scratch();
  for (const [name, target, refusal] of [
    ['dangling', 'zzq-not-published', /unpublished target/],
    ['self', artifact.entries[0]!.slug, /targets itself/],
  ] as const) {
    const content = fixtureArtifact();
    content.entries[0]!.outgoing = [target];
    assert.throws(() => writeSnapshot(content, join(directory, `${name}.sqlite`)), refusal);
  }
});

/**
 * The shipped statements themselves are planned, with parameters bound: a copy of
 * a statement's text here would keep reporting the plan of SQL that no longer
 * ships. `tag` in a parameter list stands for the first tag's id or key.
 *
 * The tag-degree distinct-neighbour semantics are gated by returned rows in
 * `tests/graph-selection.test.ts`, not by plan text: the planner's spelling of
 * `COUNT(DISTINCT ...)` differs across the SQLite versions Node ships.
 */
const PLANS: readonly {
  query: keyof typeof SNAPSHOT_QUERIES;
  params: readonly (number | 'tagId' | 'tagKey')[];
  must?: readonly RegExp[];
  mustNot?: readonly RegExp[];
}[] = [
  // Paginated statements order by the integer key; a temp B-tree means a statement kept sorting text.
  { query: 'outgoingFirst', params: [1, 10], must: [/USING (?:COVERING )?PRIMARY KEY/], mustNot: [/SCAN/, /TEMP B-TREE/] },
  { query: 'outgoingAfter', params: [1, 1, 10], mustNot: [/TEMP B-TREE/] },
  { query: 'backlinksFirst', params: [1, 10], must: [/edges_by_target/], mustNot: [/TEMP B-TREE/] },
  { query: 'backlinksAfter', params: [1, 1, 10], mustNot: [/TEMP B-TREE/] },
  {
    query: 'byTagFirst',
    params: ['tagId', 10],
    must: [/SEARCH nt USING PRIMARY KEY \(tag_id=\?\)/],
    mustNot: [/SCAN/, /TEMP B-TREE/],
  },
  { query: 'byTagAfter', params: ['tagId', 1, 10], mustNot: [/TEMP B-TREE/] },
  {
    query: 'tagNodes',
    params: ['tagKey'],
    must: [/SEARCH t USING COVERING INDEX sqlite_autoindex_tags_1/, /SEARCH nt USING PRIMARY KEY/],
    mustNot: [/SCAN/],
  },
  // Proportional to the tag's incident edges: a seek through each edge access
  // path plus a membership probe on the far endpoint, never a corpus scan.
  {
    query: 'tagNodeDegrees',
    params: ['tagId'],
    must: [
      /SEARCH e USING PRIMARY KEY/,
      /SEARCH e USING COVERING INDEX edges_by_target/,
      /SEARCH node_tags USING PRIMARY KEY \(tag_id=\? AND node_id=\?\)/,
    ],
    mustNot: [/SCAN (?:e|edges)\b/],
  },
  { query: 'allNodes', params: [], must: [/SCAN nodes USING (?:COVERING )?INDEX/], mustNot: [/TEMP B-TREE/] },
  { query: 'allEdges', params: [], must: [/SCAN edges(?: \||$)/], mustNot: [/TEMP B-TREE/] },
  // One joined scan grouped in memory: driving the join from `nodes` would scan
  // `node_tags` once per node.
  {
    query: 'allNodeTags',
    params: [],
    must: [/SCAN nt\b/, /SEARCH t USING INTEGER PRIMARY KEY/, /SEARCH n USING INTEGER PRIMARY KEY/],
    mustNot: [/SCAN (?:nodes|tags)\b/],
  },
  { query: 'nodeDegrees', params: [], must: [/edges_by_target/] },
];

test.each(PLANS)('$query uses its declared access structures', ({ query, params, must = [], mustNot = [] }) => {
  const tag = rows<{ id: number; key: string }>('SELECT id, key FROM tags ORDER BY key LIMIT 1')[0]!;
  const bound = params.map((param) => (param === 'tagId' ? tag.id : param === 'tagKey' ? tag.key : param));
  const plan = rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${SNAPSHOT_QUERIES[query]}`, ...bound)
    .map((row) => row.detail)
    .join(' | ');
  for (const pattern of must) assert.match(plan, pattern, `${query}: ${plan}`);
  for (const pattern of mustNot) assert.doesNotMatch(plan, pattern, `${query}: ${plan}`);
});

test('node ids follow the canonical slug order the cursor queries bind', () => {
  // Paginated statements order by the integer key to avoid a sort. That is exact
  // only while `nodes.id` follows SQLite's BINARY order of `slug`, which the
  // producer's `compareSlugs` must spell the same way.
  const ordered = rows<{ id: number; slug: string }>('SELECT id, slug FROM nodes ORDER BY slug');
  assert.ok(ordered.length > 1, 'the fixture corpus is too small to order');
  assert.deepEqual(
    ordered.map((row) => row.id),
    ordered.map((_, index) => index + 1),
    'an id is out of BINARY slug order',
  );
  const slugs = ordered.map((row) => row.slug);
  assert.deepEqual([...slugs].sort(compareSlugs), slugs, 'compareSlugs disagrees with SQLite BINARY order');
});
