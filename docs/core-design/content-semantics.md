# Content and relationship semantics

These semantics apply to the IR, static output, and SQLite queries. They express
accepted product behavior, not backward compatibility with an old implementation.

## Publication and disclosure

Preserve discovery precedence: a note's `publish: false` is unconditional;
configuration exclusions apply next; `publish: true` cannot override exclusion.
Malformed configuration and zero-match exclusion patterns fail. Existing built-in
exclusions remain in force.

A directory carrying this tool's own finalized snapshot
(`data/site.<64 hex>.sqlite`) is skipped by discovery as build output, never
read as input — the same exclusivity marker preview recognition uses. That is
what keeps a rebuild stable now that an opted-in build writes Markdown copies
into its own output: without the prune, the second build would discover
`dist/notes/<slug>.md` as notes, duplicating every slug and changing the publish
set. A directory without the marker owns its ordinary meaning, so a stranger's
`data/` or `dist/` is unaffected.

Goal 0009 shipped the referenced-only image contract in
[media design](media-pipeline.md). A local image is published **because a
published note references it**, never because a file exists: the walk records
every non-Markdown file with its exclusion and symlink-escape verdict, the
resolver finds a reference note-relative then content-root-relative (with no
basename fallback), and only an `available` file is read. An excluded file is
never opened, so its pixels never enter the process. A reference that is missing,
excluded, escaping, an SVG, or not a supported raster **fails the build**; it is
never dropped from the HTML and never becomes a `/private/` link, because that
link is the withheld-note rule and an image is not a note. Non-Markdown files are
still not copied wholesale, and an unreferenced one still reaches nothing.

Publication reads only what lies inside the content root. A `.md` symbolic link
whose resolved target is outside it is dropped unread as `link-outside-content`,
after both exclusion ranks. A release ledger records slugs, and git does not see
an external target change, so following such a link would let an approved slug
carry different private text on each build. A link to a file inside the root
publishes under the link's own path. A leading `---` block that carries a
`publish:` key but has no closing delimiter fails the build, whatever its length.

`review` produces the exact public slug set. Release builds require the committed,
unchanged ledger to equal the newly computed set, including removals. A successful
build is not a deployment action. Reports retain names privately; stdout/stderr
carry sanitized counts and categories, including for SQLite failures.

The author-approved withheld-link behavior remains: a published article can retain
the author's full link label/path and link to `/private/`. This does not publish
the withheld target's body, title, aliases, or tags. The `/private/` helper remains
reserved, generic, and `noindex`.

Only published notes create `nodes` rows. No placeholder for a withheld, missing,
ambiguous, external, or helper-page target enters `nodes` or `edges`. In particular,
SQLite is not a directory of excluded files. Public titles/excerpts can still
contain words or paths the author wrote in published content, including retained
withheld-link labels. Do not claim that every withheld name is absent from every
public surface, or create a broader disclosure than this existing rule allows.

Search-engine discovery settings are not access control. A published static page
or DB is downloadable regardless of `robots.txt` or `noindex`; neither promises
deletion from a crawler, cache, or a visitor's previous download.

## Images

A local image is published only through the producer contract in
[media design](media-pipeline.md); the renderer's image rules are separate from
publication and must not be used to authorize one.

- An explicit Markdown title (`![alt](path "Caption")`, or a title on a
  reference definition) is a **human-visible caption** when the image is a
  standalone block. It becomes a `<figure class="image-figure">` containing the
  image and a `<figcaption>` with the authored text.
- `alt` remains the accessible alternative. Ordinary alt text is never promoted
  to a visible caption, and an image with no title gets no `<figcaption>` — not
  an empty one and not invented prose. Figure numbering does not exist.
- An image with `alt=""` keeps an empty alternative and, absent a title, gains
  no caption. An inline image, an image inside a link, and a table-cell image
  keep their existing markup.
- Intrinsic dimensions come from the emitted raster's own header and are
  recorded in the private artifact beside the public URL. A dimension header
  that cannot be read yields no `width`/`height` attribute; it is never a guess
  and never, by itself, a build failure. The image is still published only if
  its container is complete: a truncated or structurally invalid source is
  refused before publication, which is a separate check from the layout hint.
- Loading is decided by rendered document order: the first content image keeps
  eager loading and every later one is lazy; all use asynchronous decoding. No
  JavaScript, placeholder, second index, or SQLite image metadata participates.

## Reading components

The Markdown longevity rule in [architecture](architecture.md#markdown-longevity-and-built-in-reading-components)
governs these constructs: only GFM, the Obsidian callout marker, and standard
fenced blocks. Each one is rendered at build time, is readable with scripting
disabled, and is enhanced only on a page whose rendered note carries it.

### Callouts

`> [!kind] Title` is a labelled `<blockquote>` as before. `> [!kind]-` is a
native `<details class="callout callout-<kind>">` closed by default, and
`> [!kind]+` is the same element open. The title becomes the `<summary>`; a
marker with no title receives a title derived from its kind, translated by the
document's language, so the summary always has an accessible name. The body,
including lists and nested blocks, is ordinary rendered Markdown. A collapsed
body prints where `::details-content` is supported; no script opens it.

### Data tables

A ` ```csv ` fence is RFC 4180 comma-separated data and a ` ```tsv ` fence is
the tab-separated form. Quoted fields may contain the delimiter, `""` is a
literal quote, and a quoted field may contain newlines; CRLF and LF are read
identically. The first row is the header. Ragged rows are padded with empty
cells to the widest row, so the rendered table is one rectangle. An unterminated
quote, or content after a closing quote other than a delimiter or line break,
fails the build rather than publishing a truncated table. An empty fence, or
one whose every cell is empty, stays an ordinary code block. Every value is a
text node and reaches the sanitizer as text.

GFM tables and `csv`/`tsv` tables share one `<div class="table-scroll"
role="region" tabindex="0" aria-label="Table <n>">` wrapper, so both are
keyboard-scrollable scroll regions with an accessible name. A page carrying any
table sets `hasTable`; a capability-gated module adds expand, sort and filter
controls to each table that has body rows, while a header-only table keeps the
plain surface because it has nothing to sort or filter. Expanding moves the real
`<table>` node into a native `<dialog>` over a `.table-stand-in` placeholder;
close, Escape, backdrop and `beforeprint` return that same node to its wrapper.
Sorting cycles ascending, descending and original order through `aria-sort`;
filtering hides body rows with the `hidden` attribute and announces the visible
count. Scripting off leaves the semantic table and no controls.

### Timelines

` ```timeline ` contains a YAML sequence. A structured item has `date`,
`title`, an optional `description`/`body` and an optional `tag`/`status`; a
`- 2024-03: Title` item is the one-key shorthand. Any other field, a missing
date or title, and a non-sequence top level fail the build and name the item.
The renderer emits `<ol class="vertical-timeline">`, `<li
class="vertical-timeline-item">`, `<time class="vertical-timeline-date">` with
`datetime` when the date is ISO 8601, a `<strong
class="vertical-timeline-title">`, an optional `<span
class="vertical-timeline-tag">` and an optional `<p
class="vertical-timeline-body">`. It needs no script and is styled by the theme
tokens in `src/styles/timeline.css`.

### Formula cards and chemistry

A ` ```math ` or ` ```chem ` fence is a formula card. The fence info string may
carry `title="…"` and `label="…"`, and leading `% title:` / `% label:` lines
inside the body are equivalent TeX comments; the comments are consumed and do
not reach the page. The body is rendered to MathML at build time and inserted
inside `<figure class="formula-card" data-formula-kind="math|chem"
data-formula-tex="…">`, with an optional
`<figcaption class="formula-card-header">` and a
`<div class="formula-card-body" tabindex="0">`. The MathML root carries
`data-pagefind-ignore`, and the TeX source lives only in the data attribute, so
neither pollutes a search excerpt. A capability-gated copy control reads that
attribute when scripting runs.

`chem` content that does not already contain `\ce` or `\pu` is wrapped in
`\ce{…}`; authored mhchem commands are kept. The build-time renderer registers
mhchem once, rejects authored colours through the same output check as every
other expression, and emits inline-style-free MathML. `$$…$$` keeps its display
span and inline math stays inline.

### Cards

A ` ```cards ` fence contains a YAML sequence. A bare string is a note
reference, or an `http:`/`https:` URL; an object carries `note:` or `slug:` with
optional `label:`/`title:` and `description:`, or `url:` with optional `title:`,
`description:` and `tag:`/`tags:`/`badge:`. A bare `[[Note]]` is what an author
types and YAML reads as a flow sequence; the parser restores the single-string
wikilink, so both spellings are the same reference. Any other scheme, unknown
field, or malformed shape fails the build and names the item. A reference that
is neither one bare token nor one complete `[[target]]`/`[[target|label]]`
fails the build, and `label:`/`title:`, `description:`, and badge text refuse a
literal `[[`, so a malformed block cannot print brackets that would fail the
residue scan only at the end of the build.

A published reference is projected from the finalized artifact and the
snapshot-hydrated entry: title (an explicit `label:`/`title:`, else the
wikilink's written `|label`, else the target's title, so a bare `[[slug]]`
never prints the slug), excerpt (or the authored description), tag links through
the facet index, and the published backlink count from the entry's
snapshot-hydrated reverse edges. A reference resolves by exact slug, then
author-ordered alias, then title; matching is exact and then case-folded, and
the first entry in artifact order wins a duplicate. This is an embed-resolution
table, not a new prose-link tier.

An unresolved reference fails closed as `<article class="note-card
note-card-private">` linking to `/private/`: the author's written label and a
generic "not published" sentence, and nothing else. A withheld note's title,
excerpt, tags, and backlink count cannot enter the card because there is no
target object to read. An empty block stays an ordinary code block; an empty
sequence does too.

### Inline graphs

A ` ```graph ` fence is a YAML mapping with one of `center:`/`note:` (a note
reference; the current note when absent), `tag:` (a published tag key or any
case/NFC spelling of its display label, resolved through the canonical route
key), or `notes:` (a sequence of note references). Optional `title:` or
`caption:` names the figure and `limit:` is bounded by `GLOBAL_NODE_LIMIT` (60).
At most one selection mode is accepted.

The selection runs over published entries and their snapshot-hydrated
`outgoing` edges. A withheld, missing, or ambiguous reference is omitted before
selection, so it never enters `nodes`, `edges`, the SVG, or the table. A center
that does not resolve renders only the translated empty state. The static
figure is inline SVG with real anchors and the same solid/dashed/double-headed
direction shapes as the note graph, followed by a native `<details>` containing
the equivalent note, relationship, drawn-degree, and linked-to table, inside
its own `graph-table-scroll` region rather than a prose `table-scroll` (the
table never claims the prose-table capability or its enhancer). A `center:` or
`tag:` graph adds the explorer controls over the shared Worker;
`localGraph(slug)` and `globalGraph(tagKey)` are the only operations that
protocol names. A `notes:` graph renders exactly the curated induced subgraph
and its table with no controls, because the protocol has no arbitrary
slug-list query and a local re-center would silently replace the authored
set. Graph references are not prose links and record no `edges` row; the table
and figure are a projection, exactly like the static neighbour figure outside
the article. An empty block remains code; malformed YAML fails the build.

### Maps

A ` ```geojson ` fence is RFC 7946: `FeatureCollection`, `Feature`, `Point`,
`MultiPoint`, `LineString`, `MultiLineString`, `Polygon`, `MultiPolygon`, or
`GeometryCollection`. Positions are `[lon, lat]` and may carry an altitude
element; longitude is bounded to −180…180 and latitude to −90…90. Polygon rings
must be closed. Source bytes, feature count, total positions, and
`GeometryCollection` nesting are bounded, so hostile input fails with a named
reason rather than exhausting the build. `properties.name`/`title`,
`description`, and `category`/`group` become bounded text. A geometry with no
positions — an empty `MultiPoint`, `MultiLineString`, `Polygon`, or
`MultiPolygon` — contributes no feature.

A ` ```map ` fence is a YAML mapping: `title`, `projection` (the closed set is
`mercator`), `zoom` (0–18), `center` (`[lat, lon]`), `tiles` (boolean), and
`markers:`/`points:`, `lines:`/`routes:`, `polygons:`/`areas:`. Concise map
coordinates are `[lat, lon]` — the opposite of GeoJSON — and a polygon ring is
closed by repeating its first point. Markers carry `name`, numeric `lat` and
`lon`/`lng`, and optional `description`/`category`; lines and areas carry
`points`/`coords` and optional `name`/`description`. Unknown fields, missing
names, out-of-range coordinates, and excess item counts fail the build; names,
descriptions, and categories are bounded like GeoJSON properties.

Both syntaxes project through Web Mercator (EPSG:3857, clamped to
±85.05112878°) at build time. The SVG carries a background and graticule,
polygons with hole rings via `fill-rule="evenodd"`, lines, markers, labels, and
focusable feature groups; a native `<details>` holds the feature table (name,
geometry, coordinates, description) inside its own `map-table-scroll` region.
The map is complete with scripting disabled and carries no `style` attribute.
`src/scripts/map-viewer.ts` only changes `viewBox` and SVG geometry attributes
for local pan/zoom/reset and feature inspection. A press becomes a pan only
after the pointer moves past a small threshold, so an ordinary click keeps its
feature as the event target, focuses it and announces it.

`map.tiles` in `publish.config.yaml` is the only way a map emits an external
tile URL. Its HTTPS template must contain exactly one each of `{z}`, `{x}`, and
`{y}`, all three confined to the URL path so a placeholder cannot rewrite the
host the loopback check reads; no query, fragment, credentials, whitespace, or
loopback host; and it requires a non-empty attribution. With no `map:` table,
no map carries a tile attribute and no tile request is possible. With one, a
`map` block still opts in through `tiles: true` (and `tiles: true` without the
site table fails the build), while a `geojson` block uses the configured
source; the attribution is rendered visibly beside the map. Tiles paint beneath
the graticule and features, and a failed tile leaves the vector map readable.

## Notes, routes, and identity

- Preserve the validated slug grammar and reserved routes in `src/lib/schema.ts`,
  whose `isSlug` is `isNoteSlug` in `src/lib/route-path.ts` — the one definition
  the producer, the content contract, the renderer's href rewrite, the Worker's
  lookup guard, the browser's pathname parser, and the publish-set ledger share.
  Derive note URLs through `src/lib/route-path.ts` rather than storing another
  URL/path column.
- **Slugs are Unicode.** A slug is hyphen-separated runs of Unicode letters,
  numbers, and marks (`\p{L}\p{N}\p{M}`), lowercase under JavaScript
  `toLowerCase()`, NFC, with no Default_Ignorable code point, at least one letter
  or digit, and no leading, trailing, or doubled hyphen. Underscore is not a slug
  character (it is one in a tag key). The producer derives it per path segment —
  NFC, lowercase, strip invisible code points, replace each run of anything else
  with one hyphen, trim — and joins segments with `-`: `日记/今天.md` → `日记-今天`,
  `Projects/观点.md` → `projects-观点`. No transliteration. A folder segment that
  derives nothing is omitted; the first folder's derived key is the collection.
- **Hash fallback.** When the stem derives nothing (`___.md`, `🌱.md`, `---.md`) or
  the joined slug is not a valid slug (too long, marks only), the slug is `note-`
  plus the first ten hex digits of SHA-256 over the NFC repo-relative path. It is
  a pure function of that one path, so adding or removing another file never moves
  it. The former `empty-slug` drop is removed: under default-publish it silently
  lost a note the author never excluded. A frontmatter `slug:` override uses the
  same grammar after NFC and fails, rather than hashing, when invalid or too long.
- **Length.** At most 128 UTF-8 **bytes** (`SLUG_MAX_BYTES`), not UTF-16 units: a
  slug is an output directory name, and ext4/APFS cap a name at 255 bytes, which a
  128-character CJK slug (384 bytes) exceeds. 128 bytes is about 42 CJK characters.
- **Collisions.** Two distinct files deriving one slug keep the explicit behavior:
  the first in sorted walk order wins and the other is dropped with
  `slug-collision`, naming the winner in the private report. Stdout carries every
  drop reason as a nameless count, e.g. `content: 5 discovered, 3 published,
  2 dropped (1 not-markdown, 1 slug-collision)`; reasons are literals of the
  closed set, so the line is rename-invariant.
- **Encoding.** HTML hrefs carry the raw slug (`/notes/日记-今天/`). Canonical
  links, `og:url`, sitemap `<loc>`, and feed URLs are percent-encoded valid URIs
  (`new URL`). The Markdown renderer emits body hrefs percent-encoded, so the href
  rewrite and the browser's `noteSlugFromPath` decode first (a malformed escape is
  not a slug), NFC-normalize, then validate.
- **Order.** Canonical slug order is Unicode code point order (`compareSlugs`),
  which equals SQLite `BINARY` (UTF-8 byte) order. JavaScript `<` compares UTF-16
  units and disagrees for astral characters versus U+E000–U+FFFF, so it is not
  used for IDs, artifact edge lists, the sitemap, or the publish-set ledger.
  Title-then-slug presentation order is a display comparator and stays as it is.
  *Consumer:* `ORDER BY id` must equal `ORDER BY slug` and the cursor order.
  *Ablation:* with JS `<`, a corpus holding `𠀀` and `ａ` assigns IDs in one order
  and pages in the other (`tests/route-model.test.ts`).
  *Consumer and ablation for the grammar as a whole:* a CJK-named repository.
  Under the ASCII grammar its notes were dropped and links to them went to
  `/private/`; `tests/unicode-slugs.test.ts` builds one end to end.
- `nodes.id` is a positive integer assigned in canonical slug order within one
  snapshot. It is not a durable ID across builds or a public API identity.
- Lookup and navigation use slugs. Browser responses containing integer IDs belong
  to the DB URL that produced them and must be discarded when that snapshot changes.
- Renaming a slug changes a public URL. This design adds no redirect history,
  tombstone ledger, or cross-build identifier. There is no promise to preserve
  unreleased URL/API shapes; author-managed rename history needs its own use case.
- Keep field bounds and sanitization from the content contract. `excerpt` is plain
  text and may be empty; it is derived through the existing post-resolution summary
  path, not by copying raw Markdown into a browser payload.
- Store the effective note language in SQLite using the same bounded BCP 47
  validation and `entry.language ?? NAV_LANGUAGE` fallback as static rendering.
  Every browser result carrying note text includes that language. Apply the shared
  `partLanguage` semantics against the current page to title, excerpt, aliases and
  graph/list note labels; UI chrome keeps the surrounding page’s language.
- **Site language default.** `publish.config.yaml` may carry `language`, validated
  exactly as a note's. The producer writes it into every entry that declares none,
  so `<html lang>`, `nodes.language`, and the Pagefind index a page lands in read
  one effective value. It also becomes `NAV_LANGUAGE`, the chrome language of
  non-note routes (crossing into page modules on `PUBLISH_SITE_LANGUAGE`, like the
  title). Unconfigured, it is `en`. The English prose pages `/about/` and
  `/privacy/` keep `lang="en"`. *Consumer:* a Chinese site without per-note
  `language:` was indexed by Pagefind as English, one token per sentence.
  *Ablation:* remove the fallback and such a note renders `<html lang="en">` and
  lands in the `en` index (`tests/unicode-slugs.test.ts`).

## Agent-facing projection (opt-in)

`publish.config.yaml` may opt in with `llms: true`. The build then serves
`/llms.txt` — an index in the [llms.txt](https://llmstxt.org/) shape — and one
`/notes/<slug>.md` per **published** entry. Absent or false, the build emits
neither, and the output inventory refuses either name if it appears; the default
file set is unchanged, which is the point of the switch.

Both files are projections of the validated compiler IR, never of the author's
source files. A copy's header carries only published fields — title, description
or excerpt, canonical URL, `created`, `updated`, collection, language, tags, and
aliases — and its body is `entry.markdown`, which the producer already stripped
of frontmatter, resolved every wikilink in, and rewrote every published image
into. Frontmatter keys, withheld titles, withheld bodies, and source paths
cannot reach a copy because nothing outside the artifact is read.

The body is rewritten for a reader with no site around it:

- A single-segment `/<slug>/` href is the renderer's route shape for a published
  note, so it becomes `/notes/<slug>/` — the same substitution the HTML
  sanitizer performs — and is then made absolute against the site origin.
- A withheld link keeps `/private/`; it is the only destination a link to a
  withheld note may name, and it is not a note route.
- A published `/_assets/` path becomes the delivered media URL when a managed
  host is configured, and the site origin otherwise.
- Every other root-relative or relative destination becomes an absolute URL,
  resolved exactly as a browser would resolve it from the note's page.
- Raw HTML is reduced to its text, and an element the HTML policy treats as
  non-text is dropped with its body — `script`, `style`, `textarea`, `option`,
  `noscript`, `template`, `iframe`, `object`, `embed`, `form`, `svg`, `math`,
  `title`, plus the void `link`, `meta`, and `base` — whether it spans a block
  or sits inline in a paragraph, where the parser hands the opening tag, its
  literal body, and its closing tag over as siblings. The void `embed` and a
  self-closing foreign-content `<svg />` or `<math />` end at their own node,
  keeping the prose around them, while `<script/>` still opens a raw-text
  element as it does in HTML5; a tag boundary follows CommonMark's single-tag
  grammar, so a `<` inside a quoted attribute value does not hide the element.
  There is no sanitizer later in a `.md` reader's pipeline. A comment goes with
  its content, and the text a tag leaves behind is escaped: an HTML block's body
  is literal on the page, so `[gone](/x/)` written inside one must stay literal
  here rather than become a destination nothing rewrote.

Ordering is deterministic: collection sections follow the route model's own
collection keys, members are sorted by title then slug, and the files end with
one newline. The index lists exactly the artifact's entries, so it cannot
mention a withheld note, and it carries no product name.

*Consumers:* the output inventory (exact set in both opt-in states), the residue
scan (`.md` and `.txt` read as text, with Markdown's fenced and inline code
regions exempted from the one wikilink rule that a code region legitimately
contains), and the pinned secret scan (every regular file, as for any other
output). *Ablation:* clearing `llms` removes every byte of this surface and
changes no other public file.

## Corpus listings and bounded pagination

`/`, `/recent/`, `/tags/<key>/`, and `/collections/<key>/` are views of the whole
corpus, and each is bounded: at most `LIST_PAGE_SIZE` note cards per document
(`src/lib/routes.ts`). The count is sized against the artifact's content limits —
a 300-character title and a 1000-character excerpt, worst-case six HTML bytes per
character — so twenty cards cannot exceed the 250 KB page target however the
author writes them. Page one keeps the base route; continuations are real static
documents at `<base>page/<n>/`, each listing its adjacent pages with plain
anchors and declaring them in the document head as `rel="prev"`/`rel="next"`
beside a self-pointing canonical URL. No JavaScript is involved, so every
published note, tag member, and collection member stays reachable from `/` with
scripting disabled.

One derivation owns the page count and the route shape: `pageCount`, `pageRoute`,
and `pageLinks` feed the page modules, the sitemap, and the exact output
inventory, so a page the build emits and a page the sitemap advertises cannot
diverge. Pagination bounds a document's bytes; it never bounds a membership — a
tag's total shown on every page is the full count, and the snapshot-backed tag
browser still enumerates full membership. A single authored note body near its
content limit can still exceed the 250 KB page target on its own page; that is
one document the author wrote, not a corpus listing.

## Edges

One row `(source_id, target_id)` means at least one supported authored link in the
published source note resolves to a different published target note. Repeated links
collapse to one row. Reverse links are distinct rows: A→B and B→A are both stored.

Preserve producer link-resolution precedence for wikilinks, labelled links,
repository/relative paths, Markdown links, and downgraded note embeds. Ambiguity
warns and degrades according to the current resolver; do not choose by walk order.
Code fences, inline code, escaped syntax, and external links do not create edges.

A same-note heading link remains a real HTML anchor but creates no self-edge.
Cross-note heading links create the note-level edge; heading fragments stay on
the HTML link, not in the DB. Embeds currently downgrade to links and have no
distinct stored edge kind. Tags and collections are not synthetic `edges` rows.

The defining equality is: the distinct published cross-note destinations in an
article's authored links equal that note's outgoing DB query. Backlinks are the exact
reverse query. An anchor produced by a build-time embedded surface — a `cards` card,
a `graph` node — is a projection of the relation model, not an authored prose link,
so it neither adds nor removes an `edges` row.
Compare content anchors, excluding navigation, same-note links, and `/private/`.
Do not parse rendered chrome to reconstruct the graph.

## Aliases

Aliases remain bounded display, preview, and Pagefind search metadata. They are
not alternate resolver targets, routes, globally unique names, or graph nodes.
The same alias may belong to different notes. Preserve accepted YAML order in a
zero-based ordinal per note; it need not be alphabetical. The static page and
preview display the same sequence. If normalization deduplicates exact aliases,
keep the first occurrence and assign contiguous ordinals afterwards; this does not
relax the producer’s rejection of malformed duplicate frontmatter. No alias-search
B-tree is needed while Pagefind owns that search. The per-note uniqueness index in
the SQLite contract enforces distinct labels, not global alias search.

## Tags

A tag has a canonical route key and a display label, so it is an entity with a
many-to-many membership relation. Reuse the existing `routeKey`, label-equivalence,
collision, and representative-label behavior from `src/lib/routes.ts`:

1. Derive the key using the existing NFC normalization, `github-slugger`, invisible
   code-point removal, and separator cleanup. Reject an unaddressable key.
2. Labels equivalent under NFC followed by JavaScript `toLowerCase()` share a tag.
   This is Unicode lowercasing, not full Unicode case folding; `straße` and
   `STRASSE` are not required to merge. Do not substitute SQLite `NOCASE`.
3. Equivalent spellings use the lexicographically smallest source label as the
   deterministic display label, following the existing comparator. Different
   labels that collide on a key, such as `C++` and `C#`, fail the build.
4. A note carrying equivalent spellings has one `(tag_id, node_id)` membership.
   Emit only tags used by published notes. Assign tag IDs in canonical key order.
5. Static tag routes, tag labels, memberships, and browser tag queries use the same
   normalized model. Do not normalize independently in SQL or browser code.

Determinism does not mean a display label can never change when the corpus changes;
the selected representative may change while the canonical key stays the same.

## Graph presentation

The local neighborhood is the union of incoming and outgoing published neighbors.
The displayed graph is the induced subgraph over the selected nodes, including
links between neighbors. It is not merely a star drawn from the center.

Retain the current local limit of 12 neighbors and global limit of 60 nodes as
presentation defaults, not database/corpus limits. Show omitted counts and an
accessible path to complete relationship lists or further exploration. Reciprocal
edges may be drawn as one mutual link; that is presentation, not stored `edge_type`.

Compute ranking and degree from query results when requested. Distinguish degree
in the full corpus, degree in a filtered graph, and degree in the drawn subset.
Labels and accessible names must state the scope they actually describe.

The selection contract is explicit:

- Local: deduplicate incoming/outgoing neighbors, sort by the shared JavaScript
  title-then-slug comparator, then take up to 12 neighbors **plus** the center.
  An isolated center has no neighbors; an unknown center is a different result.
- Global: rank by the number of distinct adjacent notes in the candidate graph,
  descending, then the same title/slug comparator; take up to 60 nodes. Reciprocal
  directed edges contribute one neighbor, not two. With a tag filter, the candidate
  graph contains only matching notes and edges between them; rank before truncation.
- After selection, include every directed edge between selected nodes. Displayed
  degree counts distinct adjacent drawn notes; a reciprocal pair drawn once counts
  once. It is not in-degree plus out-degree or the rank used to select nodes.
- Local omitted counts exclude the center; global omitted counts use the candidate
  graph, including isolated matching notes. Limits never truncate complete static
  relationship/tag lists or paginated browser enumeration.

Static relationship and tag lists use title/slug presentation order. Browser
enumeration uses the slug cursor order in the SQLite contract; comparing these
surfaces means equality of membership and metadata, not necessarily row order.
