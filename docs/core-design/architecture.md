# Architecture and ownership

This is the long-term architecture. See the [baseline](README.md) for authority,
goal separation, and the explicit absence of backward-compatibility commitments.

## Product boundary

ANC is a reusable publisher, not the author's site. It accepts another user's
repository without requiring Obsidian, a generator fork, or a personal exporter.
Default publication and explicit exclusions remain the content selection model.
The product offers initialization, publication-set review, local builds, qualified
release builds, preview, packaged distribution, and a GitHub Action. These
capabilities do not freeze the current CLI/API or internal implementation shape.

The deployed product is static: Astro HTML/CSS, small client scripts, Pagefind,
and a downloadable SQLite snapshot queried by WASM. No application server,
privileged browser credentials, D1, OPFS, Service Worker, synchronization engine,
browser editor, analytics, or comments are part of this architecture. A graph query
does not justify adding a hosted database.

## Data flow

```mermaid
flowchart TD
    S["Markdown and configuration"] --> P["Discover, filter, parse, resolve"]
    P --> I["Validated private compiler IR"]
    I --> D["Finalized site SQLite"]
    I --> H["Astro static HTML"]
    D -->|"Build-time relation queries"| H
    H --> F["Pagefind index"]
    D --> W["Lazy browser Worker"]
    W --> U["Previews and interactive graph"]
```

The IR is the producer/renderer boundary. It carries rewritten Markdown and
metadata needed by rendering, feeds, dates, language, collections, and routes.
It may be serialized privately while the CLI and Astro run in separate processes.
Keep serialization only while that process boundary actually needs it; it has no
compatibility entitlement. If an in-memory handoff removes the need, delete it.

Resolve link occurrences once. The resolved directed pairs are transient producer
data consumed by the DB builder. In the target, neither `outgoing` nor `backlinks`
is a long-lived field in serialized page entries. The renderer obtains relationship
results from SQLite; it does not resolve links again or maintain an inverse index.

An in-process query result, a batch used during one render, and accessible HTML are
allowed projections. They are not another independently maintained relation store.
Do not serialize those batches into a new public JSON file or corpus-sized JS object.

## Ownership of each capability

| Capability | Owner | Reason |
| --- | --- | --- |
| Publication selection and link resolution | Producer | Requires source and exclusion context unavailable to the browser |
| Referenced local media (shipped in Goals 0009–0014, optional hosting in 0021) | Producer, media CLI, and S3-compatible host | The producer authorizes and emits only referenced publishable bytes, strips camera/location metadata before publication, and the existing host serves them without a client runtime. `anc media` shares one pipeline for optional upload, preflight, and reversible pull; ordinary builds stay offline |
| Article body, headings, footnotes, page language | IR and Astro | One content rendering path; effective language is also projected for browser labels |
| Preview title, excerpt, author-ordered aliases and effective note language | SQLite | Shared lookup model including mixed-language accessibility |
| Outgoing, backlinks, local/global graph | SQLite queries | One edge set and one relationship meaning |
| Tag identity and membership | Producer normalization, then SQLite | Tag routes and tag queries must agree |
| Full-text and alias search | Pagefind over generated HTML | A specialized search index, not relational duplication |
| Collections, dates, previous/next, feed metadata | Private IR and static output | Build consumers; no accepted browser collection query requires DB columns |
| Related-note suggestions | Build query results plus IR where necessary | Preserve existing shared-tag ranking and collection tie-break; do not store synthetic graph edges |
| Publication report and reviewed slug ledger | Existing private/repository workflow | Approval and diagnostics are not public graph data |
| Sitemap, feed, CSP and caching headers | Static emitters/host | Distinct discovery and hosting protocols |
| Visual theme presets and polarity | `src/styles/tokens.css`, `src/lib/themes.ts`, `Layout.astro`, `theme-init.js`, `preferences.ts` | Seven closed built-in presets behind orthogonal `data-theme` / `data-scheme` in one same-origin stylesheet; publisher default from `publish.config.yaml` (`theme:`) rendered statically for no-JS readers; zero webfonts or external theme fetches |
| Corpus listing pages (home, recent, tag, collection) | Astro with `src/lib/routes.ts` | One bounded pagination derivation feeds the pages, head links, sitemap, and exact output inventory; no client runtime is needed to reach a note |
| Configuration schema (`schema/publish-config.schema.json`) | `scripts/config-schema.ts`, generated from `scripts/config-validators.ts` and the shared constants | One machine-readable description of the accepted file, derived from the module that enforces it; shipped and exported, never hand-maintained |
| Agent-facing projection (`/llms.txt`, `/notes/<slug>.md`) | Producer IR, then a post-build emitter (`scripts/emit-agent-output.ts`) | Opt-in; every byte comes from the validated artifact, and the exact file set is owned by the output inventory like every other generated namespace |

The phrase “one public structured read model” refers to relational and preview
data. It does not forbid a feed, sitemap, Pagefind's own metadata, or a host config.
It does forbid a second corpus index with the same lookup or adjacency facts.

The agent-facing projection is deliberately not a second read model. It is a
linear copy of each published entry in a second syntax, written once at build
time and reaching no browser: there is no lookup, no adjacency, no query
surface, and no client consumer. Its only authority is the same private IR the
renderer reads, which is what makes "the Markdown copy and the page say the same
thing" a structural property rather than a promise to keep two paths in step.

## Technology boundaries

- Keep Astro static rendering and the existing TypeScript/vanilla browser stack.
  This change does not introduce a component framework or generic storage adapter.
- Use built-in `node:sqlite` for build-time creation and reads. Keep one narrow set
  of SQL queries usable with the native build driver and browser WASM driver.
- Use the official `@sqlite.org/sqlite-wasm` package in a dedicated module Worker.
  Pin the exact selected version in the implementation and lockfile, after proving
  packaging, read-only import, and CSP compatibility. Do not copy historical version
  examples as a claim about what is currently compatible.
- Use the toolchain pinned in `.nvmrc` and the lockfile; align package engine
  declarations, CLI, CI, and adoption docs with the chosen runtime. There is no
  obligation to preserve a historical Node minimum or add a fallback SQLite driver.
- Use the [media design](media-pipeline.md) for the local-image contract: no image host
  required, one pinned sharp-based build-time encoder for JPEG/PNG WebP candidates, and SVG
  converted to WebP only after SVG safety controls pass 0012. Goals 0009–0014 shipped the
  referenced-only, same-origin, content-addressed raster path; its caption/layout reading
  rules; the WebP-preferred policy; the SVG rasterizer; opt-in R2 publishing; and
  container-level EXIF/GPS/XMP/IPTC removal on every published raster. Goal 0021 generalizes
  the same pipeline to `r2 | s3`, adds read-only `anc media check`, writing-time
  `anc media upload`, and reversible `anc media pull`; ordinary builds remain offline and
  the optional host remains a deployment of one content-addressed namespace. Nothing here
  authorizes a resize matrix, an image index, a browser runtime, or a CDN requirement.
- Ship required JS/WASM within the package and generated site. A built site needs
  same-origin HTTP asset requests, not a CDN library import or runtime data service.

Math renders to sanitized, inline-style-free MathML at build time, and Mermaid
fences render to SVG at build time. Neither ships a client runtime: a
JavaScript-disabled reader gets typeset mathematics and diagrams, and
`style-src 'self'` / `script-src 'self' 'wasm-unsafe-eval'` stay unchanged.
Their CSP requirements remain separate from SQLite, which must not be used as a
reason to broaden script execution permissions or replace the article renderer.

## Markdown longevity and built-in reading components

The authoring format is permanent, not a renderer input contract. A note is
readable as plain text, on GitHub, and in Obsidian if ANC stops being
maintained, so the only syntax a built-in component may consume is GFM, the
Obsidian callout marker, and a standard fenced code block:

- No shortcodes, MDX, note-level component imports, HTML widget syntax, or a
  second container grammar. A construct that needs one does not become a
  built-in; it stays ordinary Markdown.
- The built-in fence languages are `csv` and `tsv` (RFC 4180 data, first row is
  the header), `timeline` (a YAML sequence, or `date: title` pairs), `math` and
  `chem` (TeX with optional `title`/`label` in the info string or leading
  `% title:` / `% label:` comments), `cards` (a YAML sequence of note or link
  cards), `graph` (a YAML mapping selecting a bounded induced subgraph),
  `geojson` (RFC 7946) and `map` (a concise YAML mapping projected to GeoJSON
  geometry), and the existing `mermaid`. An unknown fence remains a highlighted
  code block.
- A callout with `-` or `+` after its marker is a native `<details>`; every
  other callout remains a labelled `<blockquote>`. Both are build-time markup.
- Reading controls are enhancements, never the content: the MathML, diagram,
  table, timeline, callout body and figure are in the built HTML. JavaScript
  may add a disclosure, a dialog, sorting or a copy control, and a
  JavaScript-disabled reader still reads the note and can operate every native
  disclosure.
- Capability gating is per construct and per page. `RenderedNote` records
  `hasCode`, `hasMath`, `hasMermaid`, `hasTable`, `hasTimeline`,
  `hasZoomableImage`, `hasFormulaCard`, `hasCards`, `hasInlineGraph` and
  `hasMap`; the note page links only the matching stylesheets, and the shared
  client dispatcher requests a feature module only after finding that feature's
  marker in the document. A page with none of them requests no feature bytes.
- `style-src 'self'` is absolute: built markup carries no `style` attribute,
  client code never assigns one, and every appearance is a class rule over the
  theme tokens. Text fonts are `local()` sources; the one shipped font file is
  the existing MathML font, and no component adds another.
- Every component is styled through `src/styles/tokens.css`, so the seven
  presets, both colour schemes, and `@media print` carry the same semantic
  colours and rules. Print also reveals a collapsed callout body with
  `::details-content` where the engine supports it.
- The sanitizer allowlist, not a component's markup code, is the security exit.
  New elements (`details`, `summary`, `article`) and classes are admitted narrowly, and a
  client-created control carries its labels as build-time `data-*` attributes
  rather than a locale table.
- Cards and inline graphs read the finalized published corpus at build time; a
  reference that does not resolve to a published note never contributes a card
  title, excerpt, tag, backlink count, node, or edge. Graph nodes and card links
  are link *surfaces* over that projection, not new prose edges: the producer
  records no `edges` row for a fence, and the DB remains the authored-link
  truth. Inline graphs are static SVG plus an equivalent table, and their
  optional explorer shares the one lazy snapshot Worker with the page graph;
  no SQLite, Worker, WASM, or DB byte is requested before an explicit action.
- Maps are build-time vector SVG plus an equivalent feature table. No tile URL
  exists unless `publish.config.yaml` carries an explicitly validated `map:`
  table; an unconfigured site emits no tile attribute and makes no external
  request. A configured tile source is passed to pages that carry a map and is
  disclosed beside it, while vector features remain the complete readable
  artifact if a tile fails.

## Why page bodies stay out of SQLite

Reading already has static HTML; full-text search already has Pagefind; preview
uses a bounded excerpt. Full source Markdown or rendered HTML in SQLite adds bulk
to every first database download without an additional required consumer. It also
creates an attractive second rendering path that would need to duplicate link,
heading, math, sanitization, and accessibility behavior.

Fossil's repository stores canonical artifacts in SQLite, whereas ANC rebuilds a
public projection from Markdown. Learn the separation between durable source and
query projections, not the incidental placement of Fossil's source bytes.
[Fossil's data model](https://fossil-scm.org/home/doc/trunk/www/fossil-is-not-relational.md)
explains that distinction.
