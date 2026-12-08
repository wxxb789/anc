# 0015 — Linear 10,000-note build scaling, bounded index HTML, and atomic output promotion

Status: completed 2026-12-08. Created: 2026-12-08. Source: 2026-12-08 architecture review of
`v0.0.5` (§2 P0-1, P0-2, P1-1, P1-4). Owner approved on 2026-12-08.

## Purpose and advance

Goal 0008 proved that browser query and preview latency holds at 10,000
published notes, but its own campaign exposed three build-side scaling
bottlenecks:

1. **Quadratic build work (~260 s for 10,000 notes).** `Layout.astro` recomputes
   `collectionNavigation(entries, ...)` — including uncached
   `collectionFacets(entries)` and a full uncollected sort — on every rendered
   route, and related-note selection scans every facet linearly per note. The
   producer also processes per-note link/media pipelines strictly serially, and
   `gitDatesFor` silently drops every date when `git log` output exceeds its
   fixed 64 MiB buffer.
2. **Unbounded multi-megabyte HTML on corpus-listing routes.** `/`, `/recent/`,
   `/tags/[tag]/`, and `/collections/[slug]/` render every matching card into
   one document (~4+ MB and ~40,000 DOM nodes at 10,000 notes), violating the
   250 KB uncompressed page target in
   [`docs/public-knowledge-garden-requirements.md`](../../public-knowledge-garden-requirements.md)
   §18.
3. **Non-atomic final output swap and a read-only package-root hazard.**
   `bin/anc.mjs` deletes `outDirectory` before copying `staging`, leaving a
   window where an interrupted copy destroys the last good site, and it creates
   `.anc-build-*` inside `PACKAGE_ROOT` even when `node_modules` is read-only.

This goal makes large-vault builds scale nearly linearly, bounds every
generated HTML document without making any published note unreachable without
JavaScript, and makes output promotion atomic even under interruption or a
read-only package root.

## Prerequisite

None. Independent of `0014` and `0016`; may run in parallel.

## Material scope and constraints

- Governed by [`docs/core-design/architecture.md`](../../core-design/architecture.md),
  [`docs/core-design/content-semantics.md`](../../core-design/content-semantics.md),
  [`docs/core-design/build-and-runtime.md`](../../core-design/build-and-runtime.md),
  and [`docs/core-design/verification-and-evolution.md`](../../core-design/verification-and-evolution.md).
- Every published note, tag member, and collection member must remain 100%
  reachable through plain static `<a href>` navigation with JavaScript disabled
  (deterministic static pagination routes counted by
  `verify-output-inventory.ts` and listed in `sitemap.xml`), while
  `site.<sha256>.sqlite`, `/rss.xml`, and Pagefind retain full corpus coverage.
  Update `route-path.ts` / `routes.ts` and the owning core-design docs if
  paginated route segments are added.
- Determinism is non-negotiable: bounded concurrency in producer/media steps
  and cached facet structures must produce byte-identical `content.json`,
  `site.<sha256>.sqlite`, and HTML across repeat runs.
- Do not add a client runtime, public index, or stored adjacency to fix a build
  scaling problem. Cache within one build, keyed by the `entries` reference, and
  keep all relationship surfaces on the existing snapshot projection.
- A failure during staging or promotion preserves the previous valid output and
  leaves no partial directory that `preview` accepts as complete.

## Done when

1. Measured on the seeded 1,000-note and 10,000-note corpora from
   `scripts/generate-corpus.ts` (before and after recorded on one host),
   `collectionNavigation` and related-note selection perform no per-page
   full-corpus re-sorting. Exact before/after wall times are reported for the
   producer, snapshot, Astro prerender, Pagefind, and scanners.
2. At 10,000 published notes, no generated HTML file in `dist/` exceeds 250 KB
   uncompressed unless a single authored note body near the 200,000-character
   limit causes it, and every published note is reachable from `/` and
   `/recent/` (and every member from `/tags/<key>/` and `/collections/<key>/`)
   in Chromium with JavaScript disabled.
3. `verify-output-inventory.ts` accounts for every generated pagination route;
   `tag-browser.ts` still enumerates full tag membership cleanly over the
   bounded static baseline; the JavaScript-enabled browser suite stays green.
4. Promotion into `--out` preserves the previous valid site when staging copy or
   the final swap fails, and `bin/anc.mjs build` succeeds when `PACKAGE_ROOT`
   (`node_modules/@wxxb789/anc`) is mounted or chmodded read-only.
5. `gitDatesFor` streams or otherwise bounds git history without corpus-wide
   silent date loss, and a high-history fixture test drives the path that
   previously returned an empty map.
6. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
   pass. End with a paired evidence table naming each command and observation.

## Completion record

Implementation: branch `wxxb789/anc-0015` off `main` at `2979a2a`, implementation
commit `bd0dece7`, PR #75.

### What changed

**Corpus-keyed indexes (`src/lib/routes.ts`, `src/lib/collection-navigation.ts`,
`src/lib/relations.ts`).** `tagFacets` and `collectionFacets` are memoised per
entries array. The collection rail builds one index per corpus — `slug → entry`,
pre-sorted collection facets, the pre-sorted uncollected group, and `slug →
position` inside every group — and a page slices one window per group instead of
regrouping, sorting, and rescanning the corpus. Related-note selection indexes
`slug → Facet[]` once per facet array and fills a five-slot corpus-sized score
buffer instead of allocating a candidate map and sorting every candidate on
every page. `collectionNeighbours` uses the cached collection index.

**Bounded listings (`src/lib/routes.ts`, pages, `SiteMetadata.astro`,
`sitemap.xml`, `verify-output-inventory.ts`).** `LIST_PAGE_SIZE` bounds `/`,
`/recent/`, `/tags/<key>/`, and `/collections/<key>/`; continuations live at
`<base>page/<n>/` as real static documents. Its value is sized against the
artifact's content ceilings (300-character title, 1000-character excerpt,
worst-case six HTML bytes per character), not against the seeded corpus, so a
valid quote-heavy corpus cannot exceed the page target either. `pageCount`, `pageRoute`, and
`pageLinks` are the single derivation used by the page modules, the sitemap, and
the exact output inventory. Each pagination page declares itself canonical,
links its adjacent pages with `rel="prev"`/`rel="next"` in the head, and repeats
the link as a plain anchored pager in the body.

**Streaming history (`scripts/git-dates.ts`).** `gitDatesFor` spawns `git log`
and folds NUL-delimited records as they arrive; the 64 MiB `spawnSync` buffer
that turned an oversized history into a silent, corpus-wide date loss is gone.

**Atomic promotion and read-only package root (`scripts/promote-output.ts`,
`scripts/build-workspace.ts`, `bin/anc.mjs`).** Promotion copies beside `--out`
on one device, moves the previous directory aside, renames the candidate into
place, and removes the old copy only after the rename; a copy or swap failure
restores the previous site and leaves no candidate directory. When `PACKAGE_ROOT`
refuses a write, the workspace falls back to the OS temporary directory: a copy
of the project surface (source, scripts, public, config) is the Astro root and
the package's dependency tree is linked in, so Astro's own `.astro/` writes stay
inside the build's scratch tree and nothing is created in the package.

**Producer concurrency, evaluated and not added.** The producer (discovery,
link resolution, artifact write) measured 9.1–14.3 s at 10,000 notes across the
recorded runs — 2–4 % of the total build. Its per-note work is Markdown parsing
and frontmatter validation in one Node process, which `async` concurrency cannot
parallelize. The file reads it could overlap were measured directly: 10,500
files / 6.6 MB took 5.85 s serially and 3.64 s at bounded concurrency on this
host, so the whole available saving is ~2.2 s — under 1 % of a build — against
an ordered concurrent fold that would also change which invalid file the run
reports first. No bounded concurrency was added; the measured build contains no
per-page corpus re-sorting, which was the actual superlinear cost.

### Measurements

Same host, same generated corpora (`scripts/generate-corpus.ts`, seed 7,
`sparse`, `metadata: true`): 954 published / 1,050 files and 9,610 published /
10,500 files. Base `2979a2a` and the candidate ran the same phase-timed pipeline
(producer, snapshot, Astro prerender, Pagefind, scanners) over the same corpus
directories. Times are milliseconds; totals are marked in seconds.

1,000-note corpus (three interleaved warm runs each; median):

| Phase | Base `2979a2a` | Candidate |
| --- | --- | --- |
| Producer | 1,471 ms | 1,516 ms |
| Snapshot | 101 ms | 114 ms |
| Astro prerender | 6,737 ms | 6,080 ms |
| Pagefind | 3,882 ms | 4,733 ms |
| Scanners (inventory + residue) | 2,946 ms | 3,533 ms |
| Total | 17.24 s | 18.13 s |
| Largest HTML | 378,582 B | 44,037 B |
| HTML files | 969 | 1,250 |

The 1,000-note corpus is where the removed work is small — every page still
paid a 954-entry regroup, but 1,000 pages of it is seconds, not minutes — so the
total moves by ~5 % while the largest document drops 8.6×. The difference is the
281 extra continuation documents plus the larger inventory scan; Astro's own
prerender is 10 % faster. The base's largest documents were the unbounded listing
routes — `/` and the tag carrying every metadata note — each drawing one card per
note.

10,000-note corpus (two warm runs each on the same host; `run 1 / run 2 (median)`):

| Phase | Base `2979a2a` | Candidate |
| --- | --- | --- |
| Producer | 13,590 / 12,154 (12,872) ms | 14,333 / 10,708 (12,521) ms |
| Snapshot | 409 / 699 (554) ms | 401 / 373 (387) ms |
| Astro prerender, wall | 308,103 / 331,385 (319,744) ms | 103,241 / 90,853 (97,047) ms |
| Astro prerender, CPU (each run) | 322,126 / 338,515 (330,321) ms | 106,000 / 94,437 (100,219) ms |
| Pagefind | 56,193 / 64,969 (60,581) ms | 72,485 / 68,838 (70,662) ms |
| Scanners (inventory + residue) | 20,014 / 22,717 (21,366) ms | 23,823 / 23,421 (23,622) ms |
| Total wall | 402,200 / 436,427 (419,314) ms | 217,353 / 196,845 (207,099) ms |
| Largest HTML | 3,790,942 B | 21,690 B |
| HTML files | 9,625 | 12,505 |
| Output tree hash | identical across both base runs | identical across both candidate runs |

Wall times for the unchanged phases (Pagefind, scanners) still moved with host
load, so wall time is reported raw rather than presented as a precise ratio. The
load-independent number is the Astro phase's CPU time: **330.3 s before, 100.2 s
after** (3.3× less), which agrees with the in-process index measurements below.
Both runs of each tree produced byte-identical output (one tree hash each), and
the artifact hash was identical across trees (`sha256:709a5eb6…`). The base's
3,790,942 B largest document is its unbounded `/`; the candidate's largest is a
continuation listing.

Two in-process measurements isolate the removed page work from host variance:

| Work over the whole corpus | Base `2979a2a` | Candidate |
| --- | --- | --- |
| `collectionNavigation` for 957 routes, 954 notes | 1,196 ms | 16 ms |
| `collectionNavigation` for 9,612 routes, 9,610 notes | 115,260 ms | 148 ms |
| `relatedNotes` for all 9,610 notes, 10,000-note corpus | 66,174 ms | 19,670 ms |

The related-note runs selected the same 48,050 note titles in both versions.
Beyond timing, 1,160 outputs were compared against the base implementation over
40 synthetic corpora (50–323 notes, mixed collections, tags, languages and
paths): collection navigation, related notes, `hasTagPeer`, and collection
neighbours were deep-equal in every case.

The serialized artifact was byte-identical between the base and candidate runs
(`sha256:4adfa043…`), and the published snapshot was the same digest-named file
with the same bytes in both trees
(`data/site.673ae348…sqlite`, sha256 `673ae348…`). The candidate's output tree
gains the pagination documents the inventory and sitemap now both name; every
run of one tree produced an identical tree hash.

### Reachability and size

Chromium with JavaScript disabled crawled the candidate 10,000-note build by
following only the rendered pager anchors and read every `/notes/` link on each
page:

| Entry point | Static pages | Members | Reached | Missing |
| --- | --- | --- | --- | --- |
| `/` | 481 | 9,610 | 9,610 | 0 |
| `/recent/` | 481 | 9,610 | 9,610 | 0 |
| `/tags/field-notes/` (largest tag) | 241 | 4,806 | 4,813 (rail links included) | 0 |
| `/collections/notes/` (largest collection) | 481 | 9,610 | 9,610 | 0 |

The largest generated HTML document was 21,690 B, under the 250 KB target. A
note page whose authored body approaches the 200,000-character limit can exceed
that target by design; facet indexes and the rail's group list scale with facet
cardinality and are called out under Limitations.

### Gates

- `pnpm run verify`: on Windows x64, lint, `astro check`, the scanner build,
  secret scan, inventory and residue scan pass; 1,411 tests pass, 38 skip, and 19
  fail in the platform set this repository already reports on Windows
  (font-config 10 with no Linux fontconfig; media-r2-build 6 with a `Q:` child
  path parsed as a URL scheme; svg-security 2 with Windows `relative()`
  separators; output-inventory 1 with `?` in a filename). Ubuntu CI is the
  authoritative run.
- `pnpm run build:fixture`: the fixture build, inventory, secret scan, and
  published-build restore pass; 1,443 tests pass, 6 skip, and the same 19
  platform tests fail.
- `pnpm run smoke:tarball`: passes on Linux x64 (WSL Ubuntu 24.04, Node
  24.18.1, pnpm 11.18.0): the packed tarball installs into a foreign repository,
  publishes 2 notes, withholds 2, and emits 8 images through the release build.
- CI `verify` run
  [48008559874](https://github.com/wxxb789/anc/actions/runs/48008559874) green
  on `9c39180`; Codex review 0 findings and 0 unresolved threads before the
  squash merge into `main`.

### Limitations

- The only remaining superlinear-shaped cost is related-note selection reading
  the candidate set of the note's own tags. The benchmark corpus puts every note
  under one tag, so each page still reads that tag's membership once with a
  five-slot selection (~2 ms/page); no page sorts the corpus. A corpus shaped
  that way is the measured worst case, recorded rather than hidden.
- The scanner's cost is linear in output bytes but has a large constant
  (normalized forms of every file per rule); it is unchanged by this goal.
- A process killed in the two-rename window leaves the previous site under the
  hidden `.anc-previous-*` sibling rather than at `--out`; no partial directory
  is ever accepted by `preview`. Directory exchange is not portable, so the
  window cannot be removed while keeping one rename as the commit point. A swap
  whose rollback rename also fails reports the hidden sibling's path in the
  error.
- The sitewide collection rail renders one group per collection and the
  `/tags/` and `/collections/` indexes render one entry per facet, so those
  documents scale with facet cardinality rather than note count. The 250 KB
  bound here is over listing pages holding note cards, measured on the seeded
  corpus; bounding facet indexes and the rail's group list is a separate
  outcome, deliberately not smuggled into this change.
