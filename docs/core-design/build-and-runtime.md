# Build, artifact binding, and browser runtime

## Build sequence and private handoff

1. Use the existing configuration, exclusion, publication-review, link-resolution,
   and private-report boundaries to produce a validated IR.
2. Build SQLite in the private staging workspace, outside the public output tree.
   Validate the schema, all rows, and semantic equality to the published projection.
3. Finalize and close the DB. Compute full SHA-256 over its uncompressed bytes.
   Its published path is `/data/site.<64-lowercase-hex-digits>.sqlite`.
4. Write the private `binding.json` naming that exact same-origin path, and let
   `astro.config.mjs` inject it (plus the WASM binding) into the client bundles
   through `vite.define`. Build-time queries read the same finalized DB; there is
   no separate relation reconstruction and no generated TypeScript module.
5. Render HTML using the IR for page content and SQLite queries for relationship
   surfaces. Generate Pagefind from that HTML, plus existing feeds/routes/headers.
   When the configuration opts in, also emit the agent-facing projection —
   `llms.txt` and one `notes/<slug>.md` per published entry — from the validated
   artifact, after the HTML and before the scanners. The step writes nothing at
   all when the switch is absent or false.
6. Copy the exact hashed DB into the output after Astro's output cleanup, and
   include the bundled Worker and WASM in the output inventory.
7. Run complete inventory, DB, rendered-output, residue, and applicable release
   secret gates over the finished staging output. Only then report success and
   promote it to the requested output directory atomically: copy beside the
   destination on one device, move the previous directory aside, rename the new
   one into place, and remove what it replaced only after the rename succeeded.
   Failed builds must not replace a previously successful output with a partial
   one or leave a new partial directory that preview accepts as complete; a copy
   or swap failure restores the previous site.

The private workspace lives inside the package when that directory is writable.
A package installed read-only (a read-only `node_modules`, a store mount) must
still build: the workspace then lives in the OS temporary directory, holding a
copy of the project surface as Astro's root plus the package's ancestor
`node_modules` chain linked one level per ancestor. Astro therefore writes its
own `.astro/` state inside the scratch copy, not inside the package; nothing is
ever created in a non-writable package root, and both roots keep Astro's
prerender rename on one device. Astro's `cacheDir` is inside the private
workspace too: its content sync renames directories there, so builds sharing one
cache fail each other.

The private binding is a build seam, not a public manifest. It contains no local
path, content body, corpus index, count, or second copy of the DB schema. Its URL
flows into the hashed client artifact through `vite.define`. There is no cycle:
DB bytes depend on public data, not on the hash of the JS that subsequently
imports its URL.

Keep private `content.json` serialization while the real CLI/Astro process boundary
needs it. Pass the selected IR and finalized DB through the same build workspace;
do not let default fixture paths accidentally select another corpus. Local build,
packaged CLI, fixture build, and Action must use equivalent gates.

## Configuration schema and drift

`schema/publish-config.schema.json` is a build artifact of the *validator*, not a
document anyone edits. `scripts/config-schema.ts` imports the accepted key lists,
enums, patterns, and bounds from `scripts/config-validators.ts`,
`src/lib/themes.ts`, `src/lib/schema.ts`, and `src/lib/map-tiles.ts`, and renders
Draft 2020-12 JSON. A key the loader accepts with no schema entry fails
generation; a property the schema describes that the loader does not accept fails
it too. The file is committed, shipped in `files`, exported as
`./schema/publish-config.schema.json` for editor `$schema` use, and compared
byte-for-byte by `tests/config-schema.test.ts` inside `pnpm run test`, so
`pnpm run verify` fails on one byte of drift. `pnpm run generate:schema` and
`pnpm run check:schema` run the same generator by hand.

The schema states what JSON Schema can state: types, keys, enums, patterns,
bounds, `required`, `additionalProperties: false` at each level, and the two
conditional requirements (`media.provider: s3` needs `region`; `map` needs both
members). Predicates that need a URL parser or a cross-field comparison — a bare
origin, the `r2.dev` refusal, `addressing: virtual` against an IP endpoint, two
distinct credential variables, duplicate patterns, exactly one tile
placeholder — stay in the loader, and the parity gate drives both over one matrix
so neither can drift quietly.

An origin pattern therefore admits the spellings `new URL()` normalizes rather
than a canonical spelling only: an uppercase scheme, and an empty query or
fragment tail after the authority, both of which the loader accepts. Every
spelling whose *path* normalizes (`.`, `..`) stays a loader-only case, because a
regular expression cannot follow it.

## Why there is no manifest

| Information | Owner |
| --- | --- |
| Exact database URL | Private `binding.json`, injected by `vite.define` |
| Expected SHA-256 | Full digest within that bound URL |
| File kind and schema version | SQLite `application_id` and `user_version` |
| Node/edge counts | Queries when requested |
| Static fallback | Already-rendered HTML |
| Decoded DB size | Actual response bytes; build measurement |
| Transfer cost | HTTP/browser measurement, recorded with encoding/cache state |

The filename is not a checksum verification operation. Verify its digest against
the actual bytes at build time and after browser download. This detects mismatched
responses and corruption relative to the trusted page; it is not authentication
against a compromised origin that can replace both the page and the DB.

`Content-Length` can be absent and can differ from the decoded body length. It is
an optional early hint, not a correctness prerequisite. The reader enforces a
decoded-byte limit while streaming and aborts excess data before allocating WASM
memory. Record compressed transfer, decoded bytes, and peak memory separately.
[HTTP Content-Length](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Length)
documents the header's limitations.

## Preview recognition

Preview requires exactly one regular `data/site.<sha256>.sqlite` in the selected
output, matching SQLite magic, application ID, the reader's exact version, and file digest,
plus the expected entry HTML and static-output structure. Reject missing or
multiple DB candidates instead of choosing the newest file by directory order.
Preserve the existing path-containment and loopback-serving checks.

These checks prevent common wrong-directory and incomplete-artifact mistakes;
they are not proof that a directory was built by trusted code. Build success and
release qualification come from the full build gates, not a magic header. There
is no new “build completed” public manifest or browser claim of release approval.

## Lazy Worker lifecycle

On an ordinary article load, request zero SQLite JS, Worker, WASM, or DB bytes.
Reading and scrolling alone are not database intent. Start loading after the
existing hover-intent delay or keyboard focus on an eligible note link, or an
explicit graph/relationship action. A scroll past a graph does not start it.

An inline `graph` embed is the same kind of surface: its build-time SVG and
table are complete without scripting, and its "Explore interactively" control is
the explicit intent that starts the shared Worker. Several graphs on one page —
inline embeds and the note's own graph — each keep their own selection state but
share the one initialization promise, Worker, and imported snapshot.

Use one shared initialization promise and one Worker per document/snapshot for
preview, graph, and tag consumers. The small main-thread client dynamically loads
the Worker; the Worker owns DB download, validation, WASM allocation, and SQL.
Do not initialize an independent database for every feature.

The lifecycle is `idle → loading → ready`, with a recoverable `failed` state.
Concurrent requests share loading. If loading fails, reject waiting requests and
clear the failed promise. A later explicit intent may retry; no automatic retry
loop. Dismissing a preview invalidates its request generation so a late response
cannot attach to a different link. It need not abort initialization needed by
another consumer.

Retain the ready Worker for the document lifetime, and dispose on teardown or a
snapshot change. Do not add an arbitrary idle timer that repeatedly makes previews
cold; memory-driven reclamation needs evidence. Release DB handles and transferred
buffers when terminating or failing initialization.

## Read-only import and query boundary

Download from the bound same-origin URL and reject an unexpected redirect origin.
Check HTTP success, byte bounds, SQLite header, and SHA-256 before use. Import into
Worker memory through `sqlite3_deserialize` with `SQLITE_DESERIALIZE_READONLY` and
correct buffer ownership/lifetime. The pinned WASM package must expose this path;
prove it on the real packaged artifact. Set `PRAGMA query_only = ON` as an
additional guard, then verify the application ID and the reader's exact schema version.
Validate the exact schema once per imported snapshot before accepting named queries;
matching header constants alone do not establish that the query contract is present.

Do not assume that opening `:memory:` with an `r` flag makes imported bytes
read-only. The SQLite API documents that memory database open-mode flags behave
differently. The published DB must be in rollback-journal format: a WAL database
cannot simply be deserialized as a standalone snapshot.
[SQLite deserialization](https://sqlite.org/c3ref/deserialize.html), its
[ownership flags](https://sqlite.org/c3ref/c_deserialize_freeonclose.html), and
[WASM DB constructor](https://sqlite.org/wasm/doc/trunk/api-oo1.md)
define those constraints.

The application exposes named operations, not an SQL console:

| Operation | Input | Result |
| --- | --- | --- |
| `preview` | `slug` | Bounded title, excerpt, author-ordered aliases and effective note language, or no match |
| `backlinks` / `outgoing` | `slug`, optional cursor and page size | Note summaries including effective language, and continuation |
| `byTag` | Canonical `tagKey`, cursor and page size | Tag identity, the tag's complete published membership count, note summaries including effective language, and continuation, or unknown tag |
| `localGraph` | Center `slug` | Bounded neighbors with effective language, induced directed edges, omitted count |
| `globalGraph` | Optional canonical `tagKey` | Ranked bounded nodes with effective language, induced directed edges, omitted count |

Selecting another graph node invokes `localGraph` again and enables successive
exploration. In a tag-filtered global graph, select matching nodes, rank within
that induced graph, and return only edges with both endpoints in the selected set.
Do not label the filtered result as the whole corpus.

Messages use a discriminated `type`, a request ID, and operation-specific validated
arguments; replies echo the request ID and carry either a typed result or a small
error code. A successful reply always carries the measured milliseconds the named
operation spent in the Worker after initialization settled — its queries and
selection work, never a cold start (a number for the performance goal, not a
data-model field). The measurement seam is explicitly opt-in: `measure` is an
optional request field, and only the literal boolean `true` arms it. An absent or
`false` flag is the ordinary client path and keeps the prior request and reply
behavior. A measured success may add only numeric telemetry: `sqlMs` and a
`phases` object whose load-phase members are numbers or `null` (`totalMs`,
`fetchMs`, `digestMs`, `wasmInitMs`, `importMs`, and `wasmMemoryBytes`); these
fields carry no SQL, URL, path, or corpus text. Goal 0008 is the named consumer:
it uses the opt-in fields to separate inner SQL and cold-load costs from
main-thread dispatch and rendering. Ablation of `measure`, `sqlMs`, and `phases`
leaves ordinary queries and replies working but removes that attribution, so the
instrumentation survives as evidence rather than as a runtime data-model field.
Results are structured-clone-safe values. IDs never cross snapshot boundaries.
Validate slug/key shape, cursor, and bounded page size in the Worker; SQL uses
bound parameters. No message accepts SQL text, arbitrary URLs, filesystem paths,
or a table/column name supplied by the UI.

Bound pending requests and apply a finite startup/query deadline. A main-thread
deadline may terminate an unresponsive Worker because a cancel message cannot
interrupt synchronous SQL already running there. Reject its pending requests and
allow reinitialization on subsequent intent. LIMIT bounds output, not CPU or
memory; named policies must bound download, execution, and rendering separately.
Choose and record numeric policies from measured workloads, not an invented
corpus-size assumption; the active goal names its benchmark corpus and gate.
Functional goals may establish finite provisional limits with their actual
correctness fixtures. The performance goal must validate and settle those limits
on its stated workloads before release; this does not require performance acceptance
before a functional implementation can be tested. Do not remove limits while waiting
for that evidence or mistake provisional values for proven product capacity.

## Failure, accessibility, and security

On fetch, integrity, schema, CSP, Worker, or WASM failure, preserve the static
article, complete relationship lists, graph SVG/table, and normal anchor navigation.
No JSON graph fallback. A graph action can show a concise retry state; a preview
failure leaves the link usable and does not display a stale panel.

Graph controls remain keyboard usable, communicate truncation, and respect reduced
motion. Render metadata as text, never raw `innerHTML`. Keep table/list access to
graph relationships. UI selection and layout state may live in memory; it is not a
second corpus data model.

Article content is final markup: math is sanitized MathML and diagrams are SVG,
both produced at build time. Neither carries a `style` attribute nor requests a
script, so both stay readable with scripting disabled and add no CSP surface.
The Math root is `data-pagefind-ignore`, so search indexes the prose around an
expression rather than its symbols; no math region contributes TeX source, a
math runtime, or a vendor-provenance manifest to the bundle.

Serve Worker, WASM, DB, and scripts from the site origin, with correct MIME types
and actual host CSP enforcement. SQLite adds no `unsafe-eval`, inline scripts, or
cross-origin isolation requirement. Test the already-existing
`script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'`, and `connect-src 'self'`
policy. The strict `style-src 'self'` does not authorize new script allowances.

Maps add no runtime database surface. `geojson` and `map` blocks are projected
to inline SVG at build time, and `src/scripts/map-viewer.ts` changes only the
SVG `viewBox` attribute and element geometry. The shipped `img-src 'self' data:
https:` policy already admits an HTTPS tile origin; configuring `map.tiles`
requires no `_headers` or `<meta>` change and unset configuration changes
neither. The config loader validates the template and attribution and passes
them through `PUBLISH_MAP_TILES` / `PUBLISH_MAP_ATTRIBUTION`; a page emits the
template only when a map asks for tiles. That is an explicit external image
request disclosed by the provider's attribution beside the map, not a default
network dependency. A viewport draws at most 64 tile images; zooming out lowers
the slippy-map level rather than multiplying requests for the same space.

## Deployment snapshots and withdrawal

Deploy HTML, JS, WASM, Pagefind, and the DB as one consistent release. Each HTML/JS
build binds its exact DB URL; never resolve “latest DB” at runtime. Immutable
caching belongs to content-addressed URLs only: Astro's `/_astro/*` output,
`/_assets/<sha256>-<name>` images, and the hashed `sqlite3.<sha256>.wasm`
runtime. The digest-named snapshot at `/data/` deliberately revalidates, because
a page that predates a redeploy must be told the snapshot is gone rather than
served a cached copy of a withdrawn one (`tests/host-snapshot-policy.test.ts`).
HTML, the stable-named WASM members, and Pagefind's stable-named files revalidate.
Do not apply an immutable rule indiscriminately to the Pagefind directory.

If a cached page requests a DB no longer available, fail to the static baseline.
Never substitute a different DB whose integer IDs or metadata could disagree.
This is snapshot consistency, not support for older product versions. The output
contains one DB and does not retain historical snapshots or compatibility assets.
Removal and rebuild eliminate the current DB row, incident
edges, unused tag metadata, HTML, and Pagefind records; previously downloaded
snapshots and third-party caches cannot be recalled by this architecture.
