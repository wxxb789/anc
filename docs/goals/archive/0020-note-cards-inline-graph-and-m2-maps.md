# 0020 — Built-in note cards, inline graph embeds, and M2 maps

Status: completed 2026-12-09. Created: 2026-12-09. Source: the `v0.0.5`
reading-experience review's next step — richer reading surfaces that stay plain
Markdown.

## Purpose and advance

A note should be able to show a reading list of other notes, a small induced
graph of its neighbourhood, and a map, without turning the note into a
framework artifact or making a reader's browser request a database it did not
ask for. ANC already renders callouts, tables, timelines, formulas and diagrams
from standard fenced blocks; this goal adds three more surfaces under the same
constitution: **only GFM, Obsidian callouts, and standard fenced code blocks**.

` ```cards ` projects published notes and external links at build time with no
client code. ` ```graph ` renders a bounded induced subgraph as build-time SVG
plus an equivalent table, sharing the existing lazy snapshot Worker only after
an explicit "Explore interactively" action. ` ```geojson ` and ` ```map `
render offline vector SVG with an accessible feature table and a local,
geometry-only pan/zoom viewer; an external tile layer exists only when a site
explicitly configures `map.tiles`.

## Prerequisite

None. Goal 0019 (Markdown longevity and the reading components) is the
constitution this extends; it completed on 2026-12-09 on `wxxb789/anc-0019`.

## Material scope and constraints

- Governed by [`docs/core-design/README.md`](../../core-design/README.md),
  [`architecture.md`](../../core-design/architecture.md) (Markdown longevity),
  [`content-semantics.md`](../../core-design/content-semantics.md) (embed
  semantics), and [`build-and-runtime.md`](../../core-design/build-and-runtime.md)
  (lazy Worker and tile disclosure).
- `style-src 'self'` and `script-src 'self' 'wasm-unsafe-eval'` stay unchanged.
  No inline `<style>`, no inline `<script>`, no `style="…"` attribute, and no
  `element.style.*` mutation anywhere in built HTML or client code.
- No SQLite schema change, no `SNAPSHOT_USER_VERSION` change, no new public
  structured artifact, no new Web Worker, and no new dependency.
- `public/_headers` and the `<meta>` CSP stay byte-identical when `map.tiles` is
  unset. The shipped `img-src 'self' data: https:` already admits a configured
  HTTPS tile origin, so a configured site needs no header relaxation either.
- Every hand-written `.ts`/`.js`/`.mjs` file stays at or below 1,000 LOC.
  `markdown-plugins.ts` (920 LOC at start) gained no new feature code; cards,
  graphs, maps and projection live in dedicated modules.
- Bilingual chrome (`en`, `zh-CN`) lives in `src/lib/translations.ts`; client
  modules carry no locale table. LF line endings.
- A page with no `cards`, `graph`, `geojson`, or `map` block requests no
  feature stylesheet and no feature client module.
- Total non-Pagefind CSS across every built sheet stays under 40 KB gzip.
- Withheld-note privacy: a `cards` reference that does not resolve to a
  published note links to `/private/` with only the author's written label and
  a generic notice; a `graph` reference never enters `nodes`, `edges`, SVG, or
  table. No withheld title, excerpt, tag, or backlink count can be emitted
  because no target object is read.

## Observable pass condition

With `pnpm run verify`, `pnpm run build:fixture` and `pnpm run smoke:tarball`
green, and one fresh build of a corpus containing every construct:

1. A `cards` block with a published note, a withheld/unresolved reference and
   an external URL renders three semantic cards. The published card carries the
   note's title, excerpt, tags, language attribute and exact snapshot-hydrated
   backlink count; the unresolved card links to `/private/` with only the
   authored label; the external card carries an `http:`/`https:` link; a
   `javascript:` or `data:` URL fails the build; an empty block stays a code
   block.
2. A `graph` block with `center`, `tag`, or `notes` renders a static SVG and an
   equivalent native disclosure table over published notes only. A withheld or
   missing reference is absent from the figure and table. No literal `[[`
   reaches output. A `center:` or `tag:` graph requests zero SQLite, Worker,
   WASM, and DB bytes until "Explore interactively" is activated, and that
   activation starts one Worker shared with the page's own graph; a `notes:`
   graph renders exactly its curated static figure and table with no explorer,
   because the Worker protocol has no arbitrary slug-list operation.
3. A `geojson` block with Points, LineStrings, and a Polygon with a hole renders
   inline SVG paths, markers and a feature table without scripting; a `map`
   block reads concise `[lat, lon]` coordinates and closes an open ring. Invalid
   coordinates, malformed YAML, excess positions, and a scheme-other-than-HTTPS
   tile template fail the build.
4. Maps pan, zoom and reset through `viewBox` only, and a focused feature
   announces a bounded status sentence. No `style` attribute or CSP violation
   appears.
5. With no `map:` table, a map page carries no tile attribute, creates no
   `<image>` tile, and makes zero external requests. With `map.tiles` configured
   and a block opting in, aligned tiles render beneath the graticule and
   features with the configured attribution visible; a failed tile leaves the
   vector map readable.
6. A plain note requests no cards/map stylesheet, no map viewer, and no graph
   client. Every built stylesheet together stays under 40 KB gzip.

## Judging artifact

The artifact is a generated site served under the shipped `public/_headers`
policy and inspected in real Chromium, not the renderer's source. The unit gate
is `tests/cards-graph-map.test.ts`; the browser gate is
`tests/cards-graph-map-browser.test.ts`; the repository gates are
`pnpm run verify`, `pnpm run build:fixture` and `pnpm run smoke:tarball`.

## Failure control

- The cards control asserts the exact published title, excerpt, tag link and
  backlink count, then asserts the private card contains the written label and
  no withheld title, tag, backlink word, or literal `[[`.
- The graph control asserts the drawn node and table row sets, withholds a named
  note, compares the Worker request count before and after the inline and page
  graphs are activated, clicks a `tag:` inline graph's activation and re-center
  and reset controls, and requires a `notes:` graph to keep its exact curated
  set with no activation button.
- The map control reads `viewBox` before and after zoom, keyboard pan and reset,
  asserts the reset is byte-equal, and counts every non-origin request on the
  unconfigured map page.
- The tile control serves a local image for a configured HTTPS origin, then
  reads DOM order between background, tile layer and graticule. A second page
  aborts the same route and requires the vector features and table to remain.
- The budget control sums gzip bytes over every non-Pagefind built stylesheet
  and fails at 40 KB.
- The capability control records every request on a plain note and rejects any
  path naming a feature sheet or client module.

## Out of scope

- A client-side Markdown renderer, a second graph library, Leaflet, or a tile
  provider SDK.
- Editing or saving a graph/map from the browser.
- Real-time geocoding, geolocation, or a tile cache.
- SQLite columns for cards, maps, or embed selections.
- A second public structured artifact or a fetch of note bodies by the client.
- Backward compatibility for pre-0.1.0 markup shapes.

## Evidence plan

1. `tests/cards-graph-map.test.ts` over authored fixtures: cards projection and
   fail-closed references, malformed-bracket refusal and a residue scan over
   rendered cards, external scheme refusal, graph selection and withheld
   omission, curated `notes:` selection without controls, capability gating of
   the disclosure tables, GeoJSON geometry validation and bounds, concise map
   parsing, date-line meridians, tile zoom levels and opt-in, and `map:` config
   member-line/eaten-tag parity.
2. `tests/cards-graph-map-browser.test.ts` over two generated sites: CSP
   violations, JS-disabled reading, card metadata, shared Worker and zero SQLite
   bytes before intent, tag-graph activation/re-center/reset beside a curated
   `notes:` graph, no table sheet or enhancer on either embed page, map
   interactions, zero external requests when unconfigured, configured tile
   layer beneath vectors with attribution, failed tile fallback, capability
   gating, and the gzip CSS budget.
3. Repository gates: `pnpm run verify`, `pnpm run build:fixture`,
   `pnpm run smoke:tarball`.
4. Record the exact counts, CSS bytes, and any skipped test in this file.

## Mergeable alone

This is one independently reviewable patch. It adds no schema or runtime
service, and its only external side effect is opt-in configured tile images.
It changes the Markdown renderer, its sanitizer allowlist, the note page's
conditional assets, two client modules, the theme-token stylesheets, both
locale tables, the configuration validator/loader, and the tests and docs that
describe them.

## Done when

1. The core design documents cards, inline graphs, GeoJSON/map blocks and the
   `map.tiles` opt-in, and this goal is listed in the active goal index.
2. Cards, graphs, and maps render from plain fenced blocks with JS-disabled
   equivalents and per-page capability gating.
3. Withheld and missing references are absent from graph output and card
   metadata; literal `[[` never reaches a built page.
4. Inline graph exploration shares one Worker with the page graph and requests
   no database bytes before an explicit action.
5. An unconfigured site requests no tile and changes no header; a configured
   site validates its template and attribution and renders tiles beneath
   vectors with a failed-tile fallback.
6. `pnpm run verify`, `pnpm run build:fixture` and `pnpm run smoke:tarball`
   pass, and this file records their counts.

## Completion record

Implementation: branch `wxxb789/anc-0020`; archived before the pull request
opened, on the completion record this file carries.

### What changed

- `src/lib/note-cards.ts` — YAML-sequence parser and semantic card grid;
  published title/excerpt/tags/backlink projection with the language attribute,
  the `/private/` fail-closed card, external HTTP(S) cards and scheme refusal.
- `src/lib/inline-graph.ts` — `graph` YAML mapping, selection through the
  existing `graph-selection.ts` / `graph-layout.ts`, static SVG through a
  trusted post-sanitization token, equivalent disclosure table, and the
  explorer's labelled controls.
- `src/lib/geo-map.ts`, `src/lib/geo-projection.ts` — RFC 7946 validation and
  bounds, concise `map` parsing, Web Mercator framing, date-line unwrapping,
  graticule, polygon holes, feature table, and SVG generation.
- `src/lib/embed-targets.ts`, `src/lib/map-tiles.ts` — the shared published
  reference table (slug, author-ordered alias, title) and the opt-in HTTPS tile
  template/attribution predicates and environment bridge.
- `src/lib/markdown.ts`, `src/lib/markdown-plugins.ts`,
  `src/lib/markdown-sanitize.ts` — plugin dispatch, capability flags, token
  splicing and the narrow class/attribute additions the new markup needs.
- `src/pages/notes/[slug].astro`, `src/layouts/Layout.astro`,
  `src/scripts/graph-client.ts` — per-page sheet gating, the map-viewer
  dispatcher, multi-region graph installation sharing one Worker, and
  inline-only global re-centering.
- `src/scripts/map-viewer.ts` — `viewBox`-only pan/zoom/reset, keyboard and
  Ctrl-wheel controls, feature status, and opt-in aligned tile images.
- `src/styles/cards.css`, `src/styles/map.css` — token-based card grid and map
  surface, including print rules.
- `scripts/config-validators.ts`, `scripts/load-config.ts`,
  `scripts/init-repository.ts` — the `map:` table, its validation and the
  environment bridge; the seeded template lists the key.
- `src/lib/translations.ts` — English and Chinese card, graph and map chrome.
- `tests/cards-graph-map.test.ts`, `tests/cards-graph-map-browser.test.ts` —
  the gates described above.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0.

- `pnpm run verify`: **112 files / 1,525 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 297 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 298 files; the published build
  wrote `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings` and `residue scan ok: 40 files, 0
  findings`.
- `pnpm run build:fixture`: **112 files / 1,558 passed / 5 skipped**, exit 0.
  The fixture build reported `search index ok: 56 pages indexed`, `output
  inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings` and
  `fixture build ok`; the published build was then restored (10 pages, 60
  files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, `wxxb789-anc-0.0.5.tgz`.
- `tests/cards-graph-map.test.ts`: 29 tests; `tests/cards-graph-map-browser.test.ts`:
  14 tests, including the JS-disabled path, zero SQLite bytes before intent,
  one shared Worker across two graphs, tag-graph activation/re-center/reset
  beside a curated `notes:` graph, no table sheet on an embed page, zero
  external requests when unconfigured, configured tiles beneath the vectors,
  failed-tile fallback, a real marker click that keeps focus and announces its
  description, and a thresholded pointer drag that still pans.

### CSS budget

Measured with `gzipSync` over every `dist/_astro/*.css` file; Pagefind's own
stylesheets are outside the non-Pagefind budget.

| Sheet | Gzip bytes |
| --- | --- |
| `Layout.*.css` (global) | 6,879 |
| `code.*.css` | 475 |
| `diagram.*.css` | 558 |
| `graph.*.css` | 711 |
| `math.*.css` | 1,713 |
| `zoom.*.css` | 422 |
| `table.*.css` | 699 |
| `timeline.*.css` | 398 |
| `formula.*.css` | 398 |
| `cards.*.css` | 544 |
| `map.*.css` | 695 |
| **Total** | **13,492** |

The two new sheets add 1,239 B gzip and are linked only where their construct
exists. The total is 33% of the 40 KB budget.

### Stage 2 simplification (`ce-simplify-code`)

One behavior-preserving pass over the stage-1 diff, plus the renderer defect it
found:

- Shared `escapeXml`, the HAST `element`/`text` builders and the `ElementNode`
  type live in `embed-targets.ts`; cards, graphs and maps carried three copies
  of the same escaping table.
- `asClassList`/`fenceLanguage` are exported from `markdown-plugins.ts` and
  reused by the three fence plugins instead of three hand-rolled class/data
  reads.
- Inline-graph relation labels are one table feeding both the node label and
  the explorer's `data-graph-relation-*` attributes.
- Map geometry projects each position once, not twice; the concise `map` parser
  reads each optional field once; `checkMap` reuses `tileOrigin`; the note page
  passes its already-computed `lang` into the embed context.
- Deleted dead surface: `tileWorldSize`, the `MERCATOR_MAX_LATITUDE` re-export,
  an always-true `2 ** 20` tile clamp, six declaration-restating comments and
  one repeated `figcaption` assertion (no coverage removed).
- `map.css` dropped `:focus-visible` selectors already covered by `:focus`.
- **Defect fixed:** `map-viewer.ts` created tile `<g>`/`<image>` elements in a
  non-SVG namespace (`http://www.w3.org/2000/mapSvg`), so a configured tile
  layer could never paint. Both now use the SVG namespace; the browser gate's
  DOM-order, failed-tile and zero-request assertions are unchanged.

Gates after the pass: `pnpm run verify` — 112 files / 1,507 passed / 38 skipped,
exit 0; `pnpm run build:fixture` — 112 files / 1,540 passed / 5 skipped, exit 0.

### Stage 3 review (`ce-code-review`) and fixes

An adversarial review of `origin/main..HEAD` reproduced each behavior defect
below before fixing it. The projection, tile, loopback, card-language and
panning fixes carry focused regression tests; the remaining changes are
exercised by the type, lint and browser gates.

- Concise `map` markers validated only the YAML type of `lat`/`lon`, so `.inf`,
  `.nan`, latitude 95, and longitude 200 reached the projection and emitted
  `NaN` or out-of-world SVG geometry. Markers now pass the same `pair()` check
  as every other concise coordinate, and marker text is bounded (300/1000/80)
  so an accessible name or feature status cannot grow without limit.
- A `MultiPoint` or `MultiPolygon` with no coordinates was added as a feature
  with no positions and crashed the projection with a `TypeError`; the empty
  forms of `MultiLineString` and `Polygon` threw instead of contributing
  nothing. An empty geometry now contributes no feature, and a document with
  none renders the translated empty state.
- `map-viewer.ts` raised the slippy-map level when a viewport held more than 64
  tiles. Raising the level makes tiles smaller, so zooming out multiplied
  images and requests—a tall map at level 18 could ask for millions of tile
  positions. `src/lib/tile-grid.ts` now plans the visible grid and lowers the
  level until it fits `MAX_TILES` (64).
- `localhost.` and `*.localhost.` passed the tile loopback check because the
  trailing dot was not normalized; it now is.
- A foreign-language card marked its page-language backlink sentence with the
  card's language. `p lang` is now admitted, the note's title and excerpt keep
  the note language, and the count sentence carries the page language.
- Feature status substituted `{name}` and then `{kind}`, so a feature literally
  named `{kind}` was re-substituted; both now resolve in one pass.
- The map canvas received `is-panning` on the `<svg>` while `map.css` matched
  `.map-canvas.is-panning`, and the inline graph figure kept the UA inline
  margin. Both now match their selectors; the browser gate drags the canvas and
  checks the panning class.
- Removed dead surface introduced by the branch: `geo-projection.round`,
  `MapTilesConfig.origin`/`tileOrigin`, and `RenderedMap.width`/`height` had no
  consumer.

Gates after the fixes: `pnpm run verify` — 112 files / 1,512 passed / 38
skipped, exit 0; `pnpm run build:fixture` — 112 files / 1,545 passed / 5
skipped, exit 0; `pnpm run smoke:tarball` — passed.

### Stage 4 independent SOTA review (`REQUEST_CHANGES` on `f7d7a81`)

An independent adversarial review reported 0 P0, 4 P1, 3 P2, and 3 P3 findings.
Every finding is addressed in the same patch:

- Inline `graph` and `map` disclosure tables now sit in their own
  `graph-table-scroll`/`map-table-scroll` regions with a `<caption
  class="sr-only">`, and `tablePlugin` skips a table whose parent carries
  either class. Neither embed sets `hasTable`, links `table.*.css`, loads
  `table-enhance.ts`, or lets the enhancer's build-time row snapshot replace a
  live graph table. The 320 px overflow is handled by the wrappers' own
  horizontal scroll.
- Tile zoom no longer clamps to level 8: the level floor is the level-18 tile
  size, so city/street frames (world span 0.001–0.1) request levels 12–18 while
  the `MAX_TILES` step-down still lowers tall frames.
- Cards refuse malformed wikilinks and a literal `[[` in labels, titles,
  descriptions, badges, and URLs. The shared `referenceProblem` also gates
  `center:`/`note:`/`tag:`/`notes:` references and graph captions, and a
  residue scan over rendered card HTML reports zero findings.
- A `notes:` inline graph renders its exact curated induced subgraph and table
  with no explorer controls, because the Worker protocol exposes only
  `localGraph(slug)` and `globalGraph(tagKey)`; a local re-center would silently
  replace the authored set. `center:`/`tag:` graphs keep the explorer. The
  browser gate activates a `tag:` graph, re-centers it, resets it, and requires
  the `notes:` figure to stay static.
- A tile template whose authority carries `{` or `}` is refused, so `{z}`,
  `{x}`, and `{y}` must live in the pathname and the loopback check reads the
  real host.
- Meridians project in the frame's already-unwrapped space, so a
  date-line-shifted map keeps its negative-longitude lines on the left.
- `checkMap` consumes the same per-member line and eaten-`!`-tag inspection as
  `checkMedia` through a shared `inspectTableNodes`, and `.map-polygon` uses the
  defined `--color-accent` token at `fill-opacity: 0.22`.
- `map-viewer.ts` lost its dead button list; inline-graph table links carry
  `lang`, and the sanitizer admits `lang` on `<a>` only after `isLanguageTag`
  validation.

Gates after Stage 4: `pnpm run verify` — 112 files / 1,522 passed / 38 skipped,
exit 0; `pnpm run build:fixture` — 112 files / 1,555 passed / 5 skipped, exit 0;
`pnpm run smoke:tarball` — passed. `tests/cards-graph-map.test.ts` has 27 tests
and `tests/cards-graph-map-browser.test.ts` has 13.

### Stage 5b review (`REQUEST_CHANGES` on `7dd3c14`): three P2 fixes

An independent Codex re-review of PR #83 reported three real P2 findings; each
fix carries a regression test.

- `src/scripts/map-viewer.ts` captured the pointer and cancelled `pointerdown`,
  which retargeted `pointerup`/`click` to the `<svg>` and blocked click-to-focus,
  so clicking a marker, line, or polygon announced nothing. A press now only
  records a pending drag; a pan starts — capture, `is-panning`, `viewBox` — once
  the pointer moves more than 4 px. The browser gate clicks a feature's marker
  and requires its description in `.map-status` and focus on the feature, and it
  requires a 2 px move to neither pan nor claim the canvas while a 40 px drag
  still pans and releases.
- `src/lib/embed-targets.ts` indexed tag facets by exact label, so a `tag:`
  graph or card tag in a case/NFC variant of the surviving label resolved to
  nothing. Facets are now looked up by exact key and then by `routeKey`, the
  same NFC plus case folding that groups tag facets, so `ops & sre` reaches the
  `Ops & SRE` facet. The unit gate resolves the case variant and a
  decomposed-NFC tag, requires both to draw the same induced subgraph, and
  requires the card tag link to point at `/tags/ops-sre/`.
- `src/lib/note-cards.ts` dropped an authored `[[alpha|Custom label]]` text when
  `alpha` was published, because `noteReference` returned the target as the
  label when no bar was written. `NoteReference.label` is now absent without a
  bar, and a published card's title is the explicit YAML label, then the written
  pipe label, then the entry title. The unit gate requires
  `[[alpha|Custom label]]` to render "Custom label", bare `[[alpha]]` to render
  `Alpha Note`, an explicit `label:` to win over a pipe label, and both
  foreign-language cards to keep `lang="zh-CN"`.

Gates after Stage 5b: `pnpm run verify` — 112 files / 1,525 passed / 38 skipped,
exit 0; `pnpm run build:fixture` — 112 files / 1,558 passed / 5 skipped, exit 0;
`pnpm run smoke:tarball` — passed. `tests/cards-graph-map.test.ts` has 29 tests
and `tests/cards-graph-map-browser.test.ts` has 14.

### Limitations

- The concise `map` projection is a closed set with one member, `mercator`.
  Other projections would need a real consumer before they earn a second path.
- A `map` block with `tiles: true` and no site `map.tiles` fails the build
  rather than silently dropping the opt-in. A `geojson` block uses the site
  source when one exists, because RFC 7946 has no place for that toggle.
- Card and graph note references are embed projections, not prose links: they
  create no `edges` row and therefore no backlink, which the design records.
- Tile removal on load failure depends on the browser firing an `error` event on
  an SVG `<image>`; the vector map and table are independent of that event and
  remain the complete readable artifact either way.
