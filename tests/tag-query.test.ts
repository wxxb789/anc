/**
 * Tag browsing over the real snapshot: identity, exhaustive cursor pagination,
 * and the page-boundary controls `docs/goals/archive/0004-complete-tag-browsing.md`
 * names.
 *
 * The corpus is authored here, and every expected membership list, page size,
 * label, and member count is hand-written rather than read from `tagFacets` or
 * from the query result. `writeSnapshot` writes a real SQLite file, and
 * `tagPage` reads it through a `node:sqlite` adapter, so these are the native
 * halves of the goal's Identity, Exhaustive pagination, and Subject changes
 * rows. The Worker boundary (argument rejection) and the browser surfaces are
 * gated elsewhere.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';

import type { ContentEntry } from '../src/lib/schema.ts';
import { tagPage, type SnapshotDb } from '../src/lib/snapshot-operations.ts';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, SNAPSHOT_QUERIES, type NoteSummary } from '../src/lib/snapshot-queries.ts';
import { NAV_LANGUAGE } from '../src/lib/translations.ts';
import { contentEntry } from './support/entry.ts';
import { openSyntheticSnapshot, type SyntheticSnapshot } from './support/snapshot-db.ts';
import { walkPages } from './support/snapshot-walk.ts';

/** Chosen below the corpus' gardening membership so three pages are required. */
const PAGE_SIZE = 7;

/**
 * The two canonical spellings of `café`, built from escapes so an editor, a
 * formatter, or git cannot normalize one into the other and leave the pair
 * asserting nothing.
 */
const NFC_CAFE = 'caf\u00e9';
const NFD_CAFE = 'cafe\u0301';

/**
 * The gardening membership in cursor order, hand-written from the authored
 * corpus rather than derived from `tagFacets` or SQL. 18 members at page size
 * 7 is exactly three pages: 7, 7, 4.
 */
const EXPECTED_GARDENING_SLUGS = [
  'both-case',
  'page-01',
  'page-02',
  'page-03',
  'page-04',
  'page-05',
  'page-06',
  'page-07',
  'page-08',
  'page-09',
  'page-10',
  'page-11',
  'page-12',
  'page-13',
  'page-14',
  'page-15',
  'page-16',
  'page-17',
];

const entry = (slug: string, overrides: Partial<ContentEntry> = {}): ContentEntry =>
  contentEntry(slug, { title: `Title ${slug}`, ...overrides });

/**
 * The authored corpus: 17 notes alternating the two spellings of one tag, one
 * note carrying both spellings, an NFC/NFD accent pair, CJK and emoji labels,
 * and one isolated untagged note. `page-07` declares a language; every other
 * page note must fall back to `NAV_LANGUAGE`.
 */
const entries: ContentEntry[] = [
  ...Array.from({ length: 17 }, (_, index): ContentEntry => {
    const label = String(index + 1).padStart(2, '0');
    return entry(`page-${label}`, {
      tags: [(index + 1) % 2 === 1 ? 'Gardening' : 'gardening'],
      ...(label === '07' ? { language: 'zh-CN' } : {}),
    });
  }),
  entry('both-case', { tags: ['Gardening', 'gardening'] }),
  entry('cafe-nfc', { tags: [NFC_CAFE] }),
  entry('cafe-nfd', { tags: [NFD_CAFE] }),
  entry('cjk-note', { tags: ['笔记'] }),
  entry('emoji-note', { tags: ['🌱 seedling'] }),
  entry('plain'),
];

/** One written snapshot; every test only reads it. */
let snapshot: SyntheticSnapshot;
let database: SyntheticSnapshot['database'];
let db: SnapshotDb;
beforeAll(() => {
  snapshot = openSyntheticSnapshot(entries);
  ({ database, db } = snapshot);
});
afterAll(() => snapshot.close());

/** One page of a tag the corpus is known to carry. */
function gardening(cursor: string | null = null, pageSize: number | undefined = PAGE_SIZE, from: SnapshotDb = db) {
  const page = tagPage(from, 'gardening', cursor, pageSize);
  if (!page.known) assert.fail('gardening is a known tag in the authored corpus');
  return page;
}

/**
 * The real adapter plus the parameters of every statement it was asked to run.
 *
 * Recording the bound values is what keeps the oversized-page control below
 * non-vacuous: the corpus is smaller than either page-size bound, so the
 * returned rows alone cannot tell a clamp at `MAX_PAGE_SIZE` from no clamp.
 */
function recordingAdapter(): { db: SnapshotDb; boundParams: unknown[][] } {
  const boundParams: unknown[][] = [];
  return {
    boundParams,
    db: {
      select: (sql, params) => {
        boundParams.push([...(params ?? [])]);
        return db.select(sql, params);
      },
    },
  };
}

/** The exact authored slugs in cursor order, each once. */
function assertEnumerates(actual: readonly NoteSummary[]): void {
  const slugs = actual.map((note) => note.slug);
  assert.equal(new Set(slugs).size, slugs.length, 'a slug was enumerated more than once');
  assert.deepEqual(slugs, EXPECTED_GARDENING_SLUGS);
}

test('the real snapshot reaches every gardening note across cursor pages', () => {
  const { sizes, notes } = walkPages((cursor) => gardening(cursor));
  assert.deepEqual(sizes, [7, 7, 4], 'the walk did not page as 7/7/4 at page size 7');
  assertEnumerates(notes);

  const authored = new Map(entries.map((candidate) => [candidate.slug, candidate]));
  for (const note of notes) {
    const source = authored.get(note.slug)!;
    assert.equal(note.title, source.title, `the title for ${note.slug} does not come from the authored corpus`);
    // The declared language, else the fallback the writer stored.
    assert.equal(note.language, source.language ?? NAV_LANGUAGE);
  }
  assert.equal(notes.find((note) => note.slug === 'page-07')?.language, 'zh-CN');
});

test('tag identity and membership at the table level match the authored corpus', () => {
  // Raw SQL, not `tagFacets` and not `tagPage`: the tables themselves must carry
  // one row per canonical tag, the representative label, and one membership per
  // note, including the note that carries two spellings of one tag.
  // Spread each row: `node:sqlite` returns null-prototype objects, which
  // strict deep equality compares by prototype.
  const rows = <T>(sql: string, params: readonly unknown[] = []): T[] =>
    (database.prepare(sql).all(...(params as never[])) as unknown as T[]).map((row) => ({ ...row }));

  // The surviving café label is the *decomposed* spelling. `facets` picks
  // the lexicographically smallest raw source label with `<`, and
  // 'cafe\u0301' < 'café' because U+0065 precedes U+00E9; the choice is
  // deterministic in either artifact order. The key is the NFC form,
  // because `routeKey` normalizes before slugifying and does not strip the
  // accent.
  assert.deepEqual(
    rows<{ key: string; label: string }>('SELECT key, label FROM tags ORDER BY key'),
    [
      { key: NFC_CAFE, label: NFD_CAFE },
      { key: 'gardening', label: 'Gardening' },
      { key: 'seedling', label: '🌱 seedling' },
      { key: '笔记', label: '笔记' },
    ],
    'the tag table does not carry exactly the canonical tags of the authored corpus',
  );

  const members = (key: string): string[] =>
    rows<{ slug: string }>(
      `SELECT n.slug AS slug
       FROM node_tags AS nt
       JOIN tags AS t ON t.id = nt.tag_id
       JOIN nodes AS n ON n.id = nt.node_id
       WHERE t.key = ?
       ORDER BY n.slug`,
      [key],
    ).map((row) => row.slug);

  const gardeningMembers = members('gardening');
  assert.deepEqual(gardeningMembers, EXPECTED_GARDENING_SLUGS);
  assert.equal(
    gardeningMembers.filter((slug) => slug === 'both-case').length,
    1,
    'the note carrying both spellings was recorded as two memberships',
  );
  assert.deepEqual(
    members(NFC_CAFE),
    ['cafe-nfc', 'cafe-nfd'],
    'the two café spellings did not collapse to one tag with two members',
  );
  assert.deepEqual(
    rows<{ key: string }>('SELECT key FROM tags WHERE key = ?', ['GARDENING']),
    [],
    'the tag table matched an uppercase key without the accepted Unicode lowercasing',
  );
});

test('the tag lookup is exact and the key column is BINARY, so NOCASE is not substituted', () => {
  // Unicode lowercasing happens once, in `routes.ts`; substituting SQLite
  // NOCASE for it would change which labels match and which collide. A change
  // to either the query or the column's declared collation must fail here.
  assert.deepEqual(
    tagPage(db, 'GARDENING', null, PAGE_SIZE),
    { known: false },
    'an uppercase key matched, so the lookup substituted a case-insensitive comparison',
  );

  const indexes = database.prepare('PRAGMA index_list(tags)').all() as unknown as {
    name: string;
    unique: number;
  }[];
  const unique = indexes.filter((index) => index.unique === 1);
  assert.equal(unique.length, 1, `tags does not carry exactly one unique index: ${JSON.stringify(indexes)}`);
  const indexName = unique[0]!.name;
  const columns = database
    .prepare(`PRAGMA index_xinfo('${indexName.replaceAll("'", "''")}')`)
    .all() as unknown as { name: string | null; coll: string }[];
  const key = columns.find((column) => column.name === 'key');
  assert.ok(key !== undefined, `the unique index does not index the key column: ${JSON.stringify(columns)}`);
  assert.equal(key.coll, 'BINARY', 'the tag key column carries a non-BINARY collation');
});

test('every page announces the complete membership, agreeing with the ranking count', () => {
  // `tagByKey`'s aggregate feeds `aria-setsize`; `tagMemberCount` feeds a
  // tag-filtered ranking. Two spellings of one row set.
  const first = gardening();
  assert.equal(first.notes.length, PAGE_SIZE);
  assert.equal(first.total, EXPECTED_GARDENING_SLUGS.length, 'the page reported the loaded count as the total');
  // `page-14` is the cursor that yields the final three members.
  const tail = gardening('page-14');
  assert.equal(tail.notes.length, 3);
  assert.equal(tail.total, EXPECTED_GARDENING_SLUGS.length, 'the total changed between pages of one tag');
  const counted = Number(db.select(SNAPSHOT_QUERIES.tagMemberCount, ['gardening'])[0]?.['count']);
  assert.equal(counted, EXPECTED_GARDENING_SLUGS.length, 'the ranking count missed authored members');
});

test('an unknown tag is distinct from a known tag with no further results', () => {
  // `docs/core-design/sqlite-contract.md`: an unknown subject/tag is a distinct
  // no-match result, and a cursor is an exclusive lower bound within the
  // operation, not a requirement that the named row is still a member.
  assert.deepEqual(tagPage(db, 'zzq-not-a-tag', null, PAGE_SIZE), { known: false });

  const exhausted = {
    known: true as const,
    tag: { key: 'gardening', label: 'Gardening' },
    total: EXPECTED_GARDENING_SLUGS.length,
    notes: [],
    nextCursor: null,
  };
  assert.deepEqual(tagPage(db, 'gardening', 'page-17', PAGE_SIZE), exhausted);
  assert.deepEqual(
    tagPage(db, 'gardening', 'zzz-not-a-member', PAGE_SIZE),
    exhausted,
    'a cursor beyond every member must stay a known, exhausted tag',
  );
});

test('page size normalizes to the bounded default instead of unbounded work', () => {
  // Zero, a missing value, and an over-maximum value are all bounded by
  // `normalizePageSize`; argument *rejection* belongs to the Worker boundary
  // and is gated in `tests/worker-protocol.test.ts`.
  //
  // The corpus holds 18 gardening notes — fewer than either bound — so the
  // returned rows would look identical if `10_000` reached the statement
  // unclamped. The recorded bound is what makes that case fail here: the
  // membership query must be handed the clamped size plus one lookahead row.
  const cases: { requested: number | undefined; limit: number }[] = [
    { requested: 0, limit: DEFAULT_PAGE_SIZE + 1 },
    { requested: undefined, limit: DEFAULT_PAGE_SIZE + 1 },
    { requested: 10_000, limit: MAX_PAGE_SIZE + 1 },
  ];
  for (const { requested, limit } of cases) {
    const recorder = recordingAdapter();
    const page = tagPage(recorder.db, 'gardening', null, requested);
    if (!page.known) assert.fail('gardening is a known tag in the authored corpus');
    assertEnumerates(page.notes);
    assert.equal(page.nextCursor, null, `pageSize ${String(requested)} did not exhaust the tag`);
    assert.equal(
      // The lookahead limit is the trailing bound parameter of both
      // `byTagFirst` and `byTagAfter`; asserting the position would break on
      // a behavior-preserving unification of the two statements.
      recorder.boundParams.at(-1)?.at(-1),
      limit,
      `pageSize ${String(requested)} did not bind the clamped lookahead limit`,
    );
  }
});

test('a tag cursor that names no member resumes at the next existing slug', () => {
  // The same contract on the membership path: `page-05~` lies between
  // `page-05` and `page-06`, so the page starts at `page-06` although no note
  // has that cursor slug.
  const page = tagPage(db, 'gardening', 'page-05~', PAGE_SIZE);
  if (!page.known) assert.fail('gardening is a known tag in the authored corpus');
  assert.deepEqual(
    page.notes.map((note) => note.slug),
    EXPECTED_GARDENING_SLUGS.slice(6, 6 + PAGE_SIZE),
    'a non-member tag cursor did not resume at the next existing member',
  );
  assert.equal(page.nextCursor, 'page-12');
  assert.equal(page.total, EXPECTED_GARDENING_SLUGS.length);
});
