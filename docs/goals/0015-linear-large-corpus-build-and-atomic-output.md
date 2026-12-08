# 0015 — Linear 10,000-note build scaling, bounded index HTML, and atomic output promotion

Status: ready. Created: 2026-12-08. Source: 2026-12-08 architecture review of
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
   [`docs/public-knowledge-garden-requirements.md`](../public-knowledge-garden-requirements.md)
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

- Governed by [`docs/core-design/architecture.md`](../core-design/architecture.md),
  [`docs/core-design/content-semantics.md`](../core-design/content-semantics.md),
  [`docs/core-design/build-and-runtime.md`](../core-design/build-and-runtime.md),
  and [`docs/core-design/verification-and-evolution.md`](../core-design/verification-and-evolution.md).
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
