# 0018 — Exact related-note ranking at linear cost, and zero-schema pagination tuning

Status: in progress. Created: 2026-12-08. Source: the 2026-12-08 `v0.0.5`
performance review, after [0015](archive/0015-linear-large-corpus-build-and-atomic-output.md)
made the 10,000-note build linear. This record is the implementation stage; a
simplify stage, a review stage, and a read-only review stage follow before merge.

## Purpose and advance

Two costs remained measurable on the 10,000-note corpus, and neither is a schema
problem:

1. `relatedNotes` took **25.0 s** for one pass over the 9,612 published notes
   (2.60 ms per page). The rule itself is small — rank candidates by their rarest
   shared tag, then by shared-tag count, collection, title, and slug — but the
   implementation materialised a `Set<string>` of excluded slugs per call, walked
   every member of every tag the note carries, and compared candidates through
   `byTitleThenSlug` inside the hot loop.
2. Six paginated statements — `byTagFirst`, `byTagAfter`, `outgoingFirst`,
   `outgoingAfter`, `backlinksFirst`, `backlinksAfter` — ordered joined rows by
   `n.slug` and therefore planned with `USE TEMP B-TREE FOR ORDER BY`, although
   the membership primary key and the edge keys already hold canonical slug
   order. One tag walk of 193 pages measured **744 ms** natively and **566 ms**
   through the pinned WASM runtime.

This goal removes both costs without changing the SQLite schema by one byte and
without approximating the ranking. Exactness is the acceptance, not a recall
statistic: the same top five notes, in the same order, for every corpus.

## Material scope and constraints

- **Exact output.** `relatedNotes` must return exactly what the documented rule
  returns, including title-only ties, equal-frequency mega tags, custom facet
  arrays rebuilt from cloned entries, notes without collections, and heavy edge
  exclusions. Approximation, early pruning that is not proven safe, and
  tie-break changes are failures.
- **Zero schema change.** `SNAPSHOT_SCHEMA_SQL`, `SNAPSHOT_USER_VERSION = 1`,
  `SNAPSHOT_TABLE_SHAPES`, and `SNAPSHOT_EXPLICIT_INDEX` are unchanged: no new
  index, table, column, or stored sort key, and no growth of the snapshot file.
- **The integer order is an invariant, not an assumption.** `nodes.id` is
  assigned `1..N` by the producer in `compareSlugs` (`BINARY`) order, so
  `id` order and canonical `slug` order name one sequence. Pagination orders by
  the integer key and translates an exclusive string cursor once through the
  slug index; a cursor need not name an existing row. The contract documents the
  invariant, and the producer tests assert it.
- **Bounded Worker state.** The Worker caches prepared handles only for fixed
  `SNAPSHOT_QUERIES` texts; the request-shaped `IN (?, …)` statement falls back
  to object rows, so the cache is bounded in statements. Every use resets and
  clears bindings.
- **No public behavior change.** The ranking rule, its reader-facing derivation
  text, note summaries, tag totals, cursors, graph selections, and static
  fallback are unchanged. This is a cost rewrite.

## Done when

1. `relatedNotes` returns the identical top-five notes in identical order to the
   pre-change rule on the 9,612-note corpus, on adversarial mega-tag corpora, and
   across 100+ randomized synthetic corpora with rebuilt facets.
2. The six paginated statements plan with zero `USE TEMP B-TREE`; a cursor that
   names no existing row still resumes at the next slug.
3. The published `.sqlite` snapshot is byte-identical to the pre-change producer
   output for the same corpus, and the schema constants are unchanged.
4. Worker WASM pagination latency improves and returns exactly the enumeration
   the native order defines; `temp_store = MEMORY` is applied after `query_only`.
5. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball` pass,
   with the evidence recorded once here.

## Completion record

Implementation: branch `wxxb789/anc-0018` off `main` at `f4313a6`.

### What changed

- **`src/lib/relations.ts`** — dense integer index per corpus and per facet
  array: entries sorted once by `byTitleThenSlug` into canonical display order,
  collections mapped to dense ids with `-1` for no collection, facets sorted by
  membership size and turned into rank posts, per-note sorted tag ids. A call
  stamps exclusion and seen marks instead of building sets; it walks tags in
  non-decreasing size and stops once five discovered notes are strictly rarer
  than every unseen candidate. A mega tag (`> 64` members) that ends the note's
  tag list is read through its per-collection postings; a mega tag with later
  tags uses a memoised union of its whole equal-frequency tier, bucketed by how
  many remaining tags each member carries and by collection. Shared counts are
  completed once, for the candidates that can still enter the top five.
- **`src/lib/snapshot-queries.ts`, `src/lib/snapshot-operations.ts`** — the six
  paginated statements order by the integer key; a new `nodeIdAfterSlug`
  statement resolves any exclusive string cursor to an inclusive id bound, and
  no row resolves to an empty exhausted page. The tag pages bind the tag id the
  identity lookup already returned. `tagNodeDegrees` takes that id instead of
  re-joining `tags` inside every union branch.
- **`src/scripts/snapshot-worker.ts`** — `createSnapshotDb` prepares fixed
  statements once, binds arrays, reads rows in array mode with cached column
  names, and resets with cleared bindings in `finally`; a driver without
  `prepare` falls back to `selectObjects`. `importSnapshot` sets
  `PRAGMA temp_store = MEMORY` after `query_only`.
- **`docs/core-design/sqlite-contract.md`** — documents the `nodes.id` order
  invariant and the integer-key pagination it licenses.
- Tests: the exactness oracle and randomized matrix, the mega-tier/exclusion
  fixtures, the no-sort plans, the id/slug invariant, non-member cursors, the
  import's pragma order, and the adapter's parity, cache shape, and fallback.

### Exactness evidence

- The pre-change module produced a per-note slug list for all **9,612** notes of
  the generator corpus. The rewritten module produced the same lists; the
  serialized files have the same SHA-256 (`6fdf9c89…efc7d0`). The same holds for
  the two adversarial corpora (2,200 equal-frequency mega-tag notes; 12,001
  notes carrying 40 tags).
- `tests/relations.test.ts` restates the old rule as an independent oracle and
  compares the full top-five order for every note of 120 seeded random corpora,
  each evaluated twice — once with `tagFacets` and once with facets rebuilt from
  cloned entries in shuffled order — plus a 420-note equal-frequency mega-tier
  corpus and a rare peer, whose subject excludes almost every candidate. The
  matrix compares more than 1,000 subjects and every `hasTagPeer` answer.
- The tag walk, outgoing walk, and backlink walk over the 10,000-note snapshot
  digest the same slug sequences as direct `ORDER BY n.slug` SQL
  (`a1fc227f…`, `67feacdd…`, `e4aed357…`).

### Measurements

Host: Windows 11 (`10.0.26300`), Node v26.14.0 for the native benchmark; WASM
through the pinned `@sqlite.org/sqlite-wasm` 3.53.4-build2 Node entry, whose
`oo1` surface is the one the Worker loads. Corpus: `scripts/generate-corpus.ts`,
10,000 notes, seed 7, `metadata: true` → **9,612 published notes**. Each
`relatedNotes` pass visits every published note once; statement timings are
medians over 400 repetitions, walks over 100–200 repetitions.

`relatedNotes` over every note, milliseconds per pass:

| Corpus | Before (cold / warm) | After (cold / warm) | Improvement |
| --- | --- | --- | --- |
| 9,612-note generator | 25,021.5 / 25,998.8 | 128.3 / 36.7 | 195× / 708× |
| 2,200 equal-frequency mega tags | 822.6 / 750.8 | 25.6 / 6.3 | 32× / 119× |
| 12,001 notes, 40 tags, heavy exclusion | 418.5 / 360.0 | 62.5 / 19.5 | 6.7× / 18.5× |

Native `node:sqlite` pagination, milliseconds (median):

| Statement | Before | After |
| --- | --- | --- |
| `byTagFirst` | 5.3721 | 0.0984 |
| `byTagAfter` | 5.4373 | 0.0582 |
| `outgoingFirst` | 0.1272 | 0.0966 |
| `outgoingAfter` | 0.1279 | 0.0750 |
| `backlinksFirst` | 0.0952 | 0.0829 |
| `backlinksAfter` | 0.0942 | 0.0722 |
| Tag walk, 193 pages | 744.062 | 104.864 |
| Outgoing walk, 1 page | 0.192 | 0.232 |
| Backlink walk, 1 page | 0.171 | 0.197 |

WASM pagination through the Worker adapter, milliseconds (median):

| Statement | Before | After |
| --- | --- | --- |
| `byTagFirst` | 2.3079 | 0.3303 |
| `byTagAfter` | 2.2095 | 0.2421 |
| `outgoingFirst` | 0.2563 | 0.1871 |
| `outgoingAfter` | 0.1810 | 0.1082 |
| `backlinksFirst` | 0.1177 | 0.0613 |
| `backlinksAfter` | 0.0952 | 0.0438 |
| Tag walk, 193 pages | 565.832 | 159.546 |
| Outgoing walk, 1 page | 0.282 | 0.255 |
| Backlink walk, 1 page | 0.127 | 0.122 |
| Snapshot import | 35.83 | 36.89 |

The single-page edge walks stay dominated by the subject lookup and the tag
identity count, and their movement is within run-to-run noise; the multi-page
tag walk is the workload the sort removal affects.

### Query plans

`EXPLAIN QUERY PLAN` over a real 10,000-note snapshot:

```text
byTagFirst      SEARCH nt USING PRIMARY KEY (tag_id=?) | SEARCH n USING INTEGER PRIMARY KEY
byTagAfter      SEARCH nt USING PRIMARY KEY (tag_id=? AND node_id>?) | SEARCH n USING INTEGER PRIMARY KEY
outgoingFirst   SEARCH e USING PRIMARY KEY (source_id=?) | SEARCH n USING INTEGER PRIMARY KEY
outgoingAfter   SEARCH e USING PRIMARY KEY (source_id=? AND target_id>?) | SEARCH n USING INTEGER PRIMARY KEY
backlinksFirst  SEARCH e USING COVERING INDEX edges_by_target (target_id=?) | SEARCH n USING INTEGER PRIMARY KEY
backlinksAfter  SEARCH e USING COVERING INDEX edges_by_target (target_id=? AND source_id>?) | SEARCH n USING INTEGER PRIMARY KEY
cursor boundary SEARCH nodes USING COVERING INDEX sqlite_autoindex_nodes_1 (slug>?)
```

No plan carries `USE TEMP B-TREE`. `tests/snapshot.test.ts` asserts that over the
shipped statement texts with parameters bound, and asserts the id/slug invariant
the rewrite depends on.

### Unchanged snapshot

The producer was not touched. Rebuilding the same artifact before and after the
change produced the same file: SHA-256
`d0b05f79fd5c611cf4d5fe31107fd68c976d142f4626d5582d5ae0105badb3ec`,
3,809,280 bytes.

### Verification

- `pnpm run verify` (WSL Ubuntu-24.04, Node v24.18.1, pnpm 11.18.0, Gitleaks
  8.30.1): **108 files / 1,441 passed / 38 skipped**, exit 0. `oxlint` reported
  0 warnings and 0 errors; `astro check` 0 errors and 2 hints; output inventory
  ok with 50 files; secret scan ok with 50 files and 0 findings; residue scan ok
  with 30 files and 0 findings.
- `pnpm run build:fixture`: **108 files / 1,474 passed / 5 skipped**, exit 0;
  the 32-note fixture snapshot was written, output inventory ok with 136 files,
  secret scan ok with 136 files and 0 findings, every gate passed against
  `tests/fixtures/valid-corpus.json`, and the published build was restored.
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, `wxxb789-anc-0.0.5.tgz`.

### Limitations

- One host and one generator seed. Statement and relation numbers are medians;
  quantile method, repetition counts, and the corpus recipe are the ones stated
  above. The browser-side cost of the same operations remains
  [0008](archive/0008-acceptable-browser-cost.md)'s instrument and is not
  re-measured here.
- The WASM figures use the pinned package's Node entry, not a Chromium page. They
  prove runtime cost and result parity through the same `oo1` surface the Worker
  loads; they are not a browser-page latency claim.
- The exactness fast paths are exact for facet arrays whose members are unique
  per facet, which `Facet` construction guarantees; a hand-built facet repeating
  one slug compares duplicate memberships once rather than twice.
- `relatedNotes` now has a constant-factor and indexing improvement rather than a
  new asymptotic floor: a note whose own tags are all rare still visits those
  tags' memberships, but it never scans the corpus.
