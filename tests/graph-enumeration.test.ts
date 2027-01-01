/**
 * Graph enumeration over a real written snapshot.
 *
 * This is the native half of goal 0005's "reach complete incoming/outgoing
 * lists beyond the drawn limit" and "unknown center ... do not masquerade as
 * runtime failure" evaluations. `writeSnapshot` writes a real SQLite file and
 * `edgePage`/`localGraph`/`globalGraph` read it through a `node:sqlite`
 * adapter, so the assertions are over the shipped row shape.
 *
 * The corpus is authored here, and every expected membership, page size,
 * cursor value, local node order, induced directed edge, and omitted count is
 * hand-written rather than read from the query result.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';

import type { ContentEntry } from '../src/lib/schema.ts';
import { localGraph as buildLocal } from '../src/lib/graph.ts';
import {
  edgePage,
  globalGraph,
  localGraph,
  type SnapshotDb,
} from '../src/lib/snapshot-operations.ts';
import type { NoteSummary } from '../src/lib/snapshot-queries.ts';
import { NAV_LANGUAGE } from '../src/lib/translations.ts';
import { contentEntry, withBacklinks } from './support/entry.ts';
import { openSyntheticSnapshot, type SyntheticSnapshot } from './support/snapshot-db.ts';
import { walkPages } from './support/snapshot-walk.ts';

/** Small enough that the hub's 15 members need four pages of 4/4/4/3. */
const PAGE_SIZE = 4;

/** The hub's outgoing targets, in canonical slug order, hand-written. */
const EXPECTED_OUTGOING = [
  'out-01',
  'out-02',
  'out-03',
  'out-04',
  'out-05',
  'out-06',
  'out-07',
  'out-08',
  'out-09',
  'out-10',
  'out-11',
  'out-12',
  'out-13',
  'out-14',
  'out-15',
];

/** The hub's backlink sources, in canonical slug order, hand-written. */
const EXPECTED_BACKLINKS = [
  'in-01',
  'in-02',
  'in-03',
  'in-04',
  'in-05',
  'in-06',
  'in-07',
  'in-08',
  'in-09',
  'in-10',
  'in-11',
  'in-12',
  'in-13',
  'in-14',
  'in-15',
];

/** The drawn neighbourhood of the hub: the first 12 titles, not slugs. */
const EXPECTED_LOCAL_NODES: NoteSummary[] = [
  { slug: 'in-01', title: 'In 01', language: NAV_LANGUAGE },
  { slug: 'in-02', title: 'In 02', language: NAV_LANGUAGE },
  { slug: 'in-03', title: 'In 03', language: NAV_LANGUAGE },
  { slug: 'in-04', title: 'In 04', language: NAV_LANGUAGE },
  { slug: 'in-05', title: 'In 05', language: NAV_LANGUAGE },
  { slug: 'in-06', title: 'In 06', language: NAV_LANGUAGE },
  { slug: 'in-07', title: 'In 07', language: NAV_LANGUAGE },
  { slug: 'in-08', title: 'In 08', language: NAV_LANGUAGE },
  { slug: 'in-09', title: 'In 09', language: NAV_LANGUAGE },
  { slug: 'in-10', title: 'In 10', language: NAV_LANGUAGE },
  { slug: 'in-11', title: 'In 11', language: NAV_LANGUAGE },
  { slug: 'in-12', title: 'In 12', language: NAV_LANGUAGE },
];

/**
 * The induced edges over `[hub, in-01..in-12]`, hand-written and directed.
 *
 * `in-01 <-> in-02` is a reciprocal pair, `in-01 -> in-02 -> in-03 -> in-01` is
 * a 3-cycle, and `in-10 -> in-12` is a chord touching no center. `in-13`,
 * `in-14`, `in-15`, and every `out-NN` are omitted, so their hub edges must not
 * appear either.
 */
const EXPECTED_LOCAL_EDGES = [
  { from: 'in-01', to: 'hub' },
  { from: 'in-01', to: 'in-02' },
  { from: 'in-02', to: 'hub' },
  { from: 'in-02', to: 'in-01' },
  { from: 'in-02', to: 'in-03' },
  { from: 'in-03', to: 'hub' },
  { from: 'in-03', to: 'in-01' },
  { from: 'in-04', to: 'hub' },
  { from: 'in-05', to: 'hub' },
  { from: 'in-06', to: 'hub' },
  { from: 'in-07', to: 'hub' },
  { from: 'in-08', to: 'hub' },
  { from: 'in-09', to: 'hub' },
  { from: 'in-10', to: 'hub' },
  { from: 'in-10', to: 'in-12' },
  { from: 'in-11', to: 'hub' },
  { from: 'in-12', to: 'hub' },
];

const entry = (slug: string, overrides: Partial<ContentEntry> = {}): ContentEntry =>
  contentEntry(slug, { title: `Title ${slug}`, ...overrides });

/**
 * The authored corpus: a hub with 15 outgoing targets and 15 backlink sources,
 * plus chords among the backlink side so the drawn neighbourhood is not a star.
 */
const entries: ContentEntry[] = withBacklinks([
  entry('hub', {
    title: 'Hub',
    outgoing: Array.from({ length: 15 }, (_, index) => `out-${String(index + 1).padStart(2, '0')}`),
  }),
  ...Array.from({ length: 15 }, (_, index) => {
    const label = String(index + 1).padStart(2, '0');
    return entry(`out-${label}`, { title: `Out ${label}` });
  }),
  entry('in-01', { title: 'In 01', outgoing: ['hub', 'in-02'] }),
  entry('in-02', { title: 'In 02', outgoing: ['hub', 'in-01', 'in-03'] }),
  entry('in-03', { title: 'In 03', outgoing: ['hub', 'in-01'] }),
  ...Array.from({ length: 12 }, (_, index) => {
    const label = String(index + 4).padStart(2, '0');
    return entry(`in-${label}`, {
      title: `In ${label}`,
      outgoing: label === '10' ? ['hub', 'in-12'] : ['hub'],
    });
  }),
  // A known note with no relations at all: a no-match shape that must not read
  // as a runtime failure.
  entry('alone', { title: 'Alone' }),
]);

/** One written snapshot; every test only reads it. */
let snapshot: SyntheticSnapshot;
let db: SnapshotDb;
beforeAll(() => {
  snapshot = openSyntheticSnapshot(entries);
  ({ db } = snapshot);
});
afterAll(() => snapshot.close());

/** One page of a known subject's neighbours. */
function hubPage(direction: 'outgoing' | 'backlinks', cursor: string | null) {
  const result = edgePage(db, direction, 'hub', cursor, PAGE_SIZE);
  assert.ok(result.known, `${direction}: hub is a known subject in the authored corpus`);
  return result.page;
}

test.each([
  ['outgoing', EXPECTED_OUTGOING],
  ['backlinks', EXPECTED_BACKLINKS],
] as const)('the snapshot enumerates all 15 %s neighbours across cursor pages', (direction, expected) => {
  const { sizes, notes } = walkPages((cursor) => hubPage(direction, cursor));
  assert.deepEqual(sizes, [4, 4, 4, 3], 'the walk did not page as 4/4/4/3 at page size 4');
  // Exact order and membership; the hand list has no duplicates.
  assert.deepEqual(notes.map((note) => note.slug), expected);
  // A summary carries the target's own title and effective language.
  const label = `${direction === 'outgoing' ? 'Out' : 'In'} 01`;
  assert.deepEqual(notes[0], { slug: expected[0], title: label, language: NAV_LANGUAGE });

  const exhausted = { notes: [], nextCursor: null };
  assert.deepEqual(hubPage(direction, expected.at(-1)!), exhausted);
  assert.deepEqual(hubPage(direction, 'zzz-not-a-member'), exhausted);
});

test('an unknown center is null, an isolated center is empty, and an unknown tag is an empty selection', () => {

  assert.equal(localGraph(db, 'ghost'), null, 'an unknown center returned a graph');
  assert.deepEqual(
    edgePage(db, 'outgoing', 'ghost', null, PAGE_SIZE),
    { known: false, page: { notes: [], nextCursor: null } },
    'an unknown subject is not a distinct no-match result',
  );
  assert.deepEqual(
    globalGraph(db, 'no-such-tag'),
    { nodes: [], edges: [], omitted: 0 },
    'an unknown tag is not an empty selection',
  );
  assert.deepEqual(
    localGraph(db, 'alone'),
    { center: { slug: 'alone', title: 'Alone', language: NAV_LANGUAGE }, nodes: [], edges: [], omitted: 0 },
    'a known isolated center is not an empty neighbourhood',
  );

  // The controls: the same calls are non-empty for known inputs, so the
  // shapes above are a no-match result rather than what every call returns.
  const knownLocal = localGraph(db, 'hub');
  assert.ok(knownLocal !== null && knownLocal.nodes.length === 12, 'the known hub did not return its drawn neighbourhood');
  const knownGlobal = globalGraph(db);
  assert.ok(
    knownGlobal.nodes.length > 0 && knownGlobal.edges.length > 0,
    'the unfiltered graph is empty, so the empty-tag result proves nothing',
  );
});

test('the hub local graph is the hand-listed induced neighbourhood with the center uncounted', () => {
  const worker = localGraph(db, 'hub');
  assert.deepEqual(
    worker,
    {
      center: { slug: 'hub', title: 'Hub', language: NAV_LANGUAGE },
      nodes: EXPECTED_LOCAL_NODES,
      edges: EXPECTED_LOCAL_EDGES,
      omitted: 18,
    },
    'the local selection is not the hand-listed neighbourhood',
  );
  if (worker === null) return;

  // The center is in neither number: 12 drawn + 18 omitted is the 30
  // neighbours. Counting the center would make the same pair sum to 31.
  assert.equal(worker.nodes.length, 12, 'the drawn count is not the neighbour bound');
  assert.equal(worker.nodes.length + worker.omitted, 30, 'drawn + omitted is not the neighbour total');
  assert.ok(!worker.nodes.some((node) => node.slug === 'hub'), 'the center was counted as its own neighbour');
  assert.ok(!worker.edges.some((edge) => edge.from === 'hub' && edge.to === 'hub'), 'a self-edge was induced');

  // The build's own local graph over the same authored entries must agree
  // with the hand lists, so the snapshot operation is not the only path.
  const lookup = new Map(entries.map((candidate) => [candidate.slug, candidate]));
  const built = buildLocal(entries[0]!, (slug) => lookup.get(slug));
  assert.deepEqual(
    built.nodes
      .filter((node) => !node.isSubject)
      .map((node) => ({ slug: node.entry.slug, title: node.entry.title, language: node.entry.language ?? NAV_LANGUAGE })),
    EXPECTED_LOCAL_NODES,
    'the build local selection differs from the hand-listed neighbourhood',
  );
  assert.equal(built.omitted, 18, 'the build omitted a different count');
});

test('a cursor that names no row still bounds the next page', () => {
  // `docs/core-design/sqlite-contract.md`: the cursor is an exclusive lower
  // bound, not a claim that the row exists. `out-05~` sorts after `out-05` and
  // before `out-06`, so the boundary is `out-06`'s id and the first page starts
  // there. A boundary query keyed on the cursor row existing would return the
  // wrong page or an empty one.
  const result = edgePage(db, 'outgoing', 'hub', 'out-05~', PAGE_SIZE);
  assert.ok(result.known, 'hub is a known subject');
  if (result.known) {
    assert.deepEqual(
      result.page.notes.map((note) => note.slug),
      EXPECTED_OUTGOING.slice(5, 5 + PAGE_SIZE),
      'a non-member cursor did not resume at the next existing slug',
    );
    assert.equal(result.page.nextCursor, 'out-09');
  }
});
