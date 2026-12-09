# 0022 — Source-derived configuration schema and opt-in sanitized agent output

Status: completed 2026-12-09. Created: 2026-12-09.
Source: the `0.0.5` stranger-ready review's adoption and machine-reading gaps.

## Purpose and advance

Two gaps share one cause: the published site and its configuration are only
described by prose and by code a stranger never opens.

- **Configuration has no machine-readable contract.** `publish.config.yaml` is
  validated by `scripts/config-validators.ts`, and every accepted key, enum,
  pattern, bound, and cross-field requirement lives there. An editor cannot
  complete a key or mark a bad one, because nothing derives a JSON Schema from
  the validator, and a hand-written schema would be a second authority that
  drifts silently.
- **The site is HTML only.** An assistant asked to read a published site gets
  markup, navigation chrome, and script tags, or it gets the repository's raw
  Markdown — which is not what the site publishes: it still carries frontmatter,
  unresolved link syntax, and paths the producer withheld. There is no route for
  a machine reader that is both convenient and exactly the published content.

This goal adds one generated artifact and one opt-in output family:

1. `schema/publish-config.schema.json`, generated from the validator's own
   exported constants and committed, shipped in the npm package, exported for
   editors, and gated against drift.
2. `llms: true` in `publish.config.yaml`: `/llms.txt` plus one
   `/notes/<slug>.md` per published note, projected from the validated compiler
   IR and from nothing else. Off by default; when off, no such file exists.

## Prerequisite

Goals 0009–0021 are complete: the producer resolves links, publishes only
referenced images, strips frontmatter, and hands the renderer a validated
artifact; the config loader validates `title`, `origin`, `exclude`, `language`,
`theme`, `media`, and `map`; and the build chain already runs the output
inventory, residue scan, and pinned secret scan over the finished staging
output. No dependency is added.

## Material scope and constraints

- Governed by [`docs/core-design/architecture.md`](../../core-design/architecture.md),
  [`docs/core-design/content-semantics.md`](../../core-design/content-semantics.md),
  [`docs/core-design/build-and-runtime.md`](../../core-design/build-and-runtime.md),
  [`docs/core-design/verification-and-evolution.md`](../../core-design/verification-and-evolution.md),
  and [`docs/adoption.md`](../../adoption.md).
- **One source of truth for the schema.** Every key list (`KNOWN_KEYS`,
  `MEDIA_KEYS`, `MEDIA_REQUIRED_KEYS`, `MAP_KEYS`), enum (`THEME_PRESETS`,
  `MEDIA_PROVIDERS`, `MEDIA_ADDRESSING`), pattern (`BUCKET_NAME`, `REGION_NAME`,
  `ENVIRONMENT_NAME`, `LANGUAGE_PATTERN`), and bound (`FIELD_LIMITS`,
  `ENVIRONMENT_NAME_MAX`, `MAX_TEMPLATE_LENGTH`, `MAX_ATTRIBUTION_LENGTH`) is
  imported by `scripts/config-schema.ts` from the module that enforces it. A key
  accepted by the loader with no schema entry fails generation.
- **The schema states what JSON Schema can state.** Types, keys, enums,
  patterns, bounds, `required`, `additionalProperties: false`, and the two
  conditionals (`media.provider: s3` requires `region`; `map` requires `tiles`
  and `attribution` together) are derived. URL parsing, cross-field equality,
  duplicate detection, and the `r2.dev` refusal stay in the loader, and the
  parity gate records which cases each side owns.
- **Strict opt-in.** `llms` is a boolean, default `false`, validated as a strict
  boolean with the eaten-`!` AST check the other top-level keys already get. When
  it is false, the build writes neither `/llms.txt` nor `/notes/<slug>.md`, and
  the output inventory refuses either file if one appears.
- **Projection, never transcription.** `/notes/<slug>.md` is rendered from
  `ContentEntry`: `title`, `description`, `excerpt`, `created`, `updated`,
  `collection`, `language`, `tags`, `aliases`, and `markdown` — the producer's
  already-stripped, resolved body. No file outside the artifact is read, so
  frontmatter, withheld titles, and source paths cannot reach it by construction.
- **Public destinations.** A single-segment `/<slug>/` href becomes the note's
  `/notes/<slug>/` route (the same substitution `markdown-sanitize.ts` performs
  for HTML), a withheld link keeps `/private/`, a published `/_assets/` path
  becomes absolute at the configured delivery origin or the site origin, every
  other root-relative or relative destination becomes an absolute URL, and raw
  HTML is reduced to its text with document-context elements dropped whole.
- **All three publication gates.** The output inventory owns the exact file set
  in both states; the residue scan reads `.md` and `.txt` with Markdown's code
  regions exempted from the wikilink rule; the pinned secret scan reads them as
  ordinary files. None of the gates learns a new private namespace.
- **Stranger-clean surface.** Neither file may carry this package's own name;
  the title, description, and every note field come from the user's site.
- **Packaging.** `schema/publish-config.schema.json` is in `files`, exported as
  `./schema/publish-config.schema.json`, staged by `compile-package.ts`, and
  asserted present and parseable from the installed tarball.
- **A build's own output is not input.** Discovery skips any directory carrying
  this tool's finalized snapshot (`data/site.<64 hex>.sqlite`) — the same
  exclusivity marker preview recognition uses — so the second build of an
  opted-in repository does not re-discover `dist/notes/<slug>.md` as notes.
  Without it, the first build that writes Markdown output would make every later
  build duplicate its own slugs and change the publish set.
- Every hand-written `.ts`/`.js`/`.mjs` file stays at or below 1,000 LOC — the
  residue scan's two code-region blankings moved to `scripts/code-regions.ts`
  rather than pushing `scripts/scan-residue.ts` over the line. SQLite schema and
  `SNAPSHOT_USER_VERSION` are untouched, CSP is unchanged, non-Pagefind CSS is
  unchanged and below 40 KB gzip, line endings are LF, and no host path,
  username, or narrative comment is added.

## Observable pass condition

With `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
green, and the focused gates green:

1. `schema/publish-config.schema.json` is byte-identical to
   `renderConfigSchema()`; `node scripts/config-schema.ts --check` exits non-zero
   with a drift message and a line/byte coordinate on any mutation, and
   `--write` regenerates it deterministically.
2. Every accepted top-level and nested key appears in the schema, in the
   loader's order; every enum, pattern, and bound equals its source constant;
   `additionalProperties` is false at the root and in both nested tables; and
   `media.provider: s3` without `region` is refused by both validators.
3. A matrix of valid and invalid configurations is accepted or refused
   identically by the schema and by `loadConfig`, and the loader-only rules are
   named and asserted separately.
4. With `llms` absent or false, a built `dist/` carries no `llms.txt` and no
   `notes/<slug>.md`; planting either makes the output inventory fail closed
   with the file named.
5. With `llms: true`, `dist/llms.txt` and exactly one `notes/<slug>.md` per
   published entry are written, a withheld or excluded note gets none and
   appears in neither file, a missing or extra copy fails the inventory, and the
   residue and secret scans both read the new files.
6. A note copy carries the published metadata, an absolute canonical URL, the
   published route for an internal link, `/private/` for a withheld link, the
   delivered asset URL for a local image, no frontmatter key, no raw `<script>`,
   no raw tag bytes, and the producer's fenced code unchanged.
7. `anc preview` serves `/llms.txt` and `/notes/<slug>.md` with `200` and the
   corresponding `text/plain` / `text/markdown` content types, and `404`s a
   copy that was never published.
8. The installed tarball carries the schema, and a foreign repository built
   from it with `llms: true` passes every gate and serves both files.
9. A second build of the same opted-in repository succeeds with the same
   published set: discovery skips the previous output by its snapshot marker
   rather than reading `dist/notes/<slug>.md` as source notes.
10. Non-Pagefind CSS gzip is unchanged and below 40 KB, `git ls-files --eol`
   reports `i/lf`, and every changed source file is at or below 1,000 LOC.

## Judging artifact

The generated schema, the packaged tarball, and a built site from a foreign
repository — not module source. Unit and integration gates live in
`tests/config-schema.test.ts`, `tests/agent-output.test.ts`,
`tests/output-inventory.test.ts`, and `tests/packaging.test.ts`. Release gates
are `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`,
the last exercising the installed package end to end.

## Failure control

- Schema controls: a one-byte mutation of the committed file fails `--check`
  with its coordinate; a key added to `KNOWN_KEYS` with no schema entry throws
  during generation; a loader-accepted configuration the schema refuses (and the
  reverse) fails the parity matrix.
- Opt-in controls: a stray `llms.txt` or `notes/a.md` fails the inventory when
  the switch is off; a missing copy fails it when the switch is on; a copy for a
  slug the artifact does not publish is unexpected, never merely extra.
- Projection controls: a custom frontmatter key, the withheld body and title, a
  raw `<script>`, a raw `<div>`, an unresolved `[[wikilink]]`, a `javascript:`
  URL, a `file://` URL, and a home path are each planted and must not reach an
  emitted copy; the hydrated artifact is the only input, so a source file the
  producer dropped cannot contribute.
- Scanner controls: a `javascript:` URL in `llms.txt` and a `[[wikilink]]` in
  `.md` prose are both findings; the same wikilink inside a fenced or inline code
  region is not; a canary credential planted in `llms.txt` and in a note copy is
  found by the pinned secret scan, and the finding detail names the routes
  without echo.
- Rebuild control: a second build over the first build's output completes with
  exactly the published note set; without the snapshot-marker prune it would
  discover its own copies and duplicate every slug.
- Packaging controls: a tarball without the schema fails the smoke; a foreign
  build with `llms: true` that leaked this package's name into either file fails
  the identity scan.
- Regression control: the default build's file set is unchanged, so every
  existing output-inventory and route gate keeps measuring the same `dist/`.

## Out of scope

- A second content representation for browsers, an SSR endpoint, a public JSON
  corpus index, or page bodies in SQLite.
- Any new configuration surface beyond the one boolean — no per-note opt-in, no
  alternate file names, no custom index template, no Markdown-to-HTML conversion
  in the `.md` output.
- Publishing the author's raw repository Markdown, the content directory, or
  withheld notes under any name.
- An editor extension, an LSP server, or schema hosting; the file ships and is
  exported, and the editor instruction is documented.
- Deployment, npm publication, and any change to the publication ledger.
- Backward compatibility for a pre-0.1.0 configuration or output shape.

## Evidence plan

1. `tests/config-schema.test.ts`: byte equality with the generator, the negative
   mutation through both the function and the CLI, structural parity for every
   key/enum/pattern/bound, the valid and invalid matrices against both
   validators, and the explicitly loader-only rules.
2. `tests/agent-output.test.ts`: the switch's environment contract; index
   grouping, ordering, escaping, and percent-encoding; the note copy's metadata,
   route rewrites, media origin, relative resolution, raw-HTML neutralization,
   fenced-code preservation, and LF ending; inventory refusal in both states; the
   residue and secret positive/negative controls; and one real packaged-binary
   build whose site is scanned, previewed, and then built a second time.
3. `tests/output-inventory.test.ts` and `tests/packaging.test.ts`: the unchanged
   default file set and the shipped/exported schema.
4. `scripts/smoke-tarball.ts`: the installed package on a foreign repository with
   `llms: true` — files present, withheld copies absent, schema present, and the
   shipped preview serving both files with the right content types.
5. Repository gates: `pnpm run verify`, `pnpm run build:fixture`,
   `pnpm run smoke:tarball`, plus the CSS gzip and `git ls-files --eol` checks.

## Mergeable alone

This is one independently reviewable patch. It adds no dependency, no schema
change, no runtime service, and no default output. It changes the config
validator/loader and template, adds the schema generator and the agent-output
projection/emitter, threads one switch through the build chain, moves two
Markdown code-region helpers into their own module, updates the inventory and
the smoke, and updates the owning design and adoption documentation.

## Done when

1. `schema/publish-config.schema.json` is generated from the validator, gated
   against drift, shipped, and exported for editors.
2. `llms: true` emits `/llms.txt` and `/notes/<slug>.md` from the IR only, and
   `llms` absent or false emits neither.
3. The exact file set is owned by the output inventory in both states, and the
   residue and secret scans read the new members.
4. A foreign repository built from the installed tarball passes every gate and
   serves both files from `anc preview`.
5. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
   pass, and this file records the counts and measurements.

## Implementation record (Stage 1)

Implementation stage only: one local commit on `wxxb789/anc-0022`, no push,
no pull request, no merge, and this goal stays active outside `archive/`.

- Branch: `wxxb789/anc-0022`; one local commit
  (`feat(0022): source-derived config schema and opt-in sanitized agent output`),
  no push, no pull request, no merge.
- Schema: `scripts/config-schema.ts` (new) renders
  `schema/publish-config.schema.json` from `KNOWN_KEYS`, `MEDIA_KEYS`,
  `MEDIA_REQUIRED_KEYS`, `MAP_KEYS`, `MEDIA_PROVIDERS`, `MEDIA_ADDRESSING`,
  `THEME_PRESETS`, `FIELD_LIMITS`, `LANGUAGE_PATTERN`, `BUCKET_NAME`,
  `REGION_NAME`, `ENVIRONMENT_NAME`, `ENVIRONMENT_NAME_MAX`,
  `MAX_TEMPLATE_LENGTH`, and `MAX_ATTRIBUTION_LENGTH`; the missing constants
  (`MEDIA_REQUIRED_KEYS`, the three patterns, the two map limits) and
  `LANGUAGE_PATTERN` were exported from the modules that already owned them, and
  `checkTitle` now enforces the same `FIELD_LIMITS.strings.title` ceiling the
  schema states. `package.json` ships `schema`, exports
  `./schema/publish-config.schema.json`, and adds `generate:schema` /
  `check:schema`.
- Agent output: `src/lib/agent-output.ts` (new) is the projection and
  `scripts/emit-agent-output.ts` (new) is the post-build step; `llms` is the one
  new config key, validated by a new `checkBoolean`, defaulted to `false`,
  documented in the seeded template, and carried into the build environment by
  `applyBuildEnvironment` (the extracted half of `configForBuild`) from both
  `bin/anc.mjs` and `scripts/build-site.ts`. The step runs after
  `emit-redirects` and before Pagefind in `scripts/build-site.ts`,
  `scripts/build-fixture.ts`, and `bin/anc.mjs`, and writes nothing when the
  switch is off.
- Gates: `scripts/verify-output-inventory.ts` owns the exact set in both states
  (with an explicit `InventoryOptions` override for tests); `scripts/scan-residue.ts`
  now classifies `.md` as text and blanks Markdown code regions for the one
  wikilink rule; the pinned secret scan needed no change and is asserted with a
  planted credential.
- Rebuild safety: discovery (`scripts/markdown-to-artifact.ts`) skips any
  directory carrying this tool's finalized snapshot (`data/site.<64 hex>.sqlite`),
  because the first Markdown output a build writes made the second build
  discover its own `notes/<slug>.md` as notes. The marker is the same one
  preview recognition uses, so a stranger's ordinary `dist/` or `data/` is
  unaffected.
- Module moves, both for the 1,000-LOC and layering rules: the two code-region
  blankings moved from `scripts/scan-residue.ts` (999 LOC at the start) to
  `scripts/code-regions.ts`, and `scripts/markdown-span-edits.ts` moved to
  `src/lib/markdown-span-edits.ts` so the projection and the producer share one
  span editor instead of a second parser.
- Files: `bin/anc.mjs`, `package.json`, `scripts/build-fixture.ts`,
  `scripts/build-site.ts`, `scripts/compile-package.ts`,
  `scripts/config-validators.ts`, `scripts/init-repository.ts`,
  `scripts/load-config.ts`, `scripts/markdown-to-artifact.ts`,
  `scripts/media-pull.ts`, `scripts/resolve-links.ts`, `scripts/scan-residue.ts`,
  `scripts/smoke-tarball-browser.ts`, `scripts/smoke-tarball.ts`,
  `scripts/verify-output-inventory.ts`, `src/lib/map-tiles.ts`,
  `src/lib/schema.ts`, `tests/adoption.test.ts`, `tests/link-traversal.test.ts`,
  `tests/packaging.test.ts`, plus the new `scripts/code-regions.ts`,
  `scripts/config-schema.ts`, `scripts/emit-agent-output.ts`,
  `src/lib/agent-output.ts`, `src/lib/markdown-span-edits.ts` (moved),
  `schema/publish-config.schema.json`, `tests/config-schema.test.ts`,
  `tests/agent-output.test.ts`, and the docs listed above.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, Gitleaks
8.30.1. The WSL copy is a committed snapshot so `git ls-files`-based gates run
against the same tree.

- `pnpm run verify`: **115 files / 1,569 passed / 38 skipped (1,607)**, exit 0.
  `oxlint` reported 0 warnings and 0 errors; `astro check` reported 0 errors,
  0 warnings and 2 hints over 309 files; the published build wrote
  `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings`, `residue scan ok: 40 files, 0
  findings` — the same 60-file inventory as the baseline, so the default build
  is unchanged.
- `pnpm run build:fixture`: **115 files / 1,602 passed / 5 skipped (1,607)**,
  exit 0. The fixture build reported `search index ok: 56 pages indexed`,
  `output inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings`,
  `fixture build ok`, and then restored the published build (10 pages, 60
  files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`. The
  installed package shipped and parsed `schema/publish-config.schema.json`,
  emitted `llms.txt` and `notes/welcome.md` for the two published notes, wrote
  no copy for the withheld note or the excluded draft, kept the withheld body
  out of every file, served `/llms.txt` as `text/plain` and `/notes/welcome.md`
  as `text/markdown` from the shipped preview (`404` for
  `/notes/private.md`), and completed the second build in the same repository —
  the R2 phase — with the publish set unchanged.
- Focused gates: `tests/config-schema.test.ts` 7 tests and
  `tests/agent-output.test.ts` 11 tests, both green; the latter includes the
  real packaged-binary build, the residue and secret positive controls, and the
  second build over the first build's output.
- Hand-written LOC: `bin/anc.mjs` 966, `scripts/scan-residue.ts` 879,
  `scripts/markdown-to-artifact.ts` 415, `src/lib/agent-output.ts` 290,
  `src/lib/markdown-span-edits.ts` 280, `scripts/config-schema.ts` 256,
  `scripts/code-regions.ts` 62, `scripts/emit-agent-output.ts` 109; every
  changed source file stays below 1,000.
- Non-Pagefind CSS: **13,492 B gzip** across 11 built sheets, unchanged and
  below the 40 KB budget (the goal adds no stylesheet).
- `git ls-files --eol` reports `i/lf` for every text file in the committed
  snapshot (`CLAUDE.md` is the pre-existing symlink entry).

## Review record (Stage 3)

Stage 3 only: adversarial review of `origin/main..20dc65f`, the fixes it found,
and one local commit (`fix(0022): address code review findings`) on
`wxxb789/anc-0022`. No push, no pull request, no merge; this goal stays active
outside `archive/`.

Two defects were reproduced with a failing control before the fix, and each
carries a focused regression test that fails against the pre-fix bytes.

1. **A stripped HTML tag left live Markdown behind.** `neutralizedHtml()` in
   `src/lib/agent-output.ts` deleted tags from a raw HTML node and kept the
   text, but an HTML block's body is literal on the page: a `<div>` wrapping
   `[gone](/beta/)` was emitted as a live root-relative destination the
   projection never rewrote — against this document's "every other
   root-relative or relative destination becomes an absolute URL", and against
   the existing `!text.includes('](/')` invariant. The same node also carried a
   comment's tail when the comment contained `>`: `<!-- a > b -->` emitted
   ` b -->`, which the page never shows. Fixed by removing a comment whole
   (`<!--…-->`, or to the end of the node when unclosed) and escaping
   backslashes and square brackets in the text a tag leaves behind, so a block
   stays as literal in the `.md` copy as it is on the page.
   Control: `tests/agent-output.test.ts`, "an HTML block leaves inert text, and
   a comment leaves nothing" — it fails on `[gone](` and on `-->` before the fix.
2. **The schema refused origin spellings the loader accepts.**
   `origin: HTTPS://notes.example.org/`, `origin: https://notes.example.org/#`,
   and `origin: https://notes.example.org/?` were refused by the published
   pattern while `checkOrigin` accepted them — `new URL()` reads the scheme
   case-insensitively and discards an empty query or fragment tail, so an editor
   reading the schema reported a valid configuration as invalid. Fixed by
   spelling the scheme case-insensitively in `ORIGIN_PATTERN` and
   `MEDIA_ORIGIN_PATTERN` and admitting the empty `?`/`#` tail; a tail carrying
   text is still refused by both sides, and every path-normalizing spelling
   (`.`, `..`) stays a loader-only case no pattern can follow.
   Control: the shared matrix in `tests/config-schema.test.ts` — the
   uppercase-scheme and empty-tail entries fail against the pre-fix pattern, and
   two text-carrying tails were added as the negative control for the loosening.

Checked and found sound, so unchanged: schema parity for every key, enum,
pattern, bound, `additionalProperties`, `required`, and both conditionals
(`media.provider: s3` needs `region`; `map` needs both members); the privacy
boundary, where `artifact.entries` is the only input, so a withheld note, a
draft title, a private frontmatter key, and a withheld slug cannot reach either
file; `javascript:`, `vbscript:`, `file://`, and non-image `data:` destinations,
which the artifact privacy gate refuses before the projection runs (asserted
against `validateArtifact`, not assumed); a CJK slug on disk, percent-encoded in
`llms.txt`, and served by `anc preview` as `text/markdown` with `404` for a copy
that was never published; a second build over the first build's output; the
output inventory in both switch states; and the one-byte drift gate.

### Verification in the final tree

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, Gitleaks
8.30.1. The WSL copy is a committed snapshot so `git ls-files`-based gates run
against the same tree.

- `pnpm run verify`: **115 files / 1,570 passed / 38 skipped (1,608)**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 308 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 309 files; the published build
  wrote `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings`, `residue scan ok: 40 files, 0
  findings` — the same 60-file inventory as the baseline, so the default build
  is unchanged.
- `pnpm run build:fixture`: **115 files / 1,603 passed / 5 skipped (1,608)**,
  exit 0. The fixture build reported `content ok: version=1 entries=32`,
  `search index ok: 56 pages indexed`, `output inventory ok: 146 files`,
  `secret scan ok: 146 files, 0 findings`, and `fixture build ok`, then restored
  the published build (10 pages, 60 files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: exit 0 — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`. The
  installed package's preview served `/llms.txt` as `text/plain` and
  `/notes/welcome.md` as `text/markdown`, and `404`ed `/notes/private.md`; those
  assertions run inside `checkShippedPreview`, which this pass executed.
- Focused gates: `tests/config-schema.test.ts` 7 tests and
  `tests/agent-output.test.ts` 12 tests, green; the added test and the two added
  matrix entries fail against the pre-fix files, which was run and watched.
- Hand-written LOC: `bin/anc.mjs` 966, `scripts/scan-residue.ts` 879,
  `scripts/markdown-to-artifact.ts` 415, `src/lib/agent-output.ts` 307,
  `src/lib/markdown-span-edits.ts` 280, `scripts/config-schema.ts` 260,
  `scripts/code-regions.ts` 62, `scripts/emit-agent-output.ts` 109; every
  changed source file stays below 1,000.
- Non-Pagefind CSS: no stylesheet changed, and the built-CSS budget assertion in
  `tests/built-output.test.ts` passed inside `pnpm run verify`.
- `git ls-files --eol` reports `i/lf` for every text file in the committed
  snapshot (`CLAUDE.md` is the pre-existing symlink entry).

## Review record (Stage 4)

Stage 4 only: fixes for an independent read-only SOTA review of `32a1a10`
(`VERDICT: REQUEST_CHANGES`; 0 P0, 0 P1, 3 P2, 3 P3), one local commit
(`fix(0022): address SOTA review findings`) on `wxxb789/anc-0022`. No push, no
pull request, no merge; this goal stays active outside `archive/`.

1. **Inline document-context HTML leaked its body into `/notes/<slug>.md`.**
   CommonMark forms a block `html` node only when `<script>`, `<style>`,
   `<iframe>`, or another document-context tag starts a block; inline in a
   paragraph, the opening tag, its literal body, and its closing tag arrive as
   three siblings, so the projection neutralized the two tags and kept
   `window.alert(1)`. `documentHostSpans()` now walks every container's
   children, pairs opening and closing tags through a stack — nested identical
   tags (`<svg><svg>…</svg></svg>`) and nested different ones
   (`<svg><script>…</script></svg>`) close correctly, and an unclosed element
   runs to its container's end — then emits one empty `SpanEdit` over the whole
   element and skips every link, definition, and raw-HTML edit that intersects
   it. `HTML_DOCUMENT_HOST` and the shared `NON_TEXT_TAGS` list now name the
   same twelve elements the HTML policy drops (`script`, `style`, `textarea`,
   `option`, `noscript`, `template`, `iframe`, `object`, `embed`, `form`,
   `svg`, `math`, `title`) plus the void `link`, `meta`, and `base`.
2. **`addDestinationEdit()` spliced the title instead of the destination.**
   With an angle-bracketed or space-padded destination whose title repeats the
   URL, the fallback `raw.lastIndexOf(written)` matched the title and left the
   destination root-relative. The destination is now searched forward from the
   `](` delimiter, past optional whitespace and an optional `<`, and only a
   match that starts in the destination slot is spliced:
   `[note](</beta/> "/beta/")` becomes
   `[note](<https://notes.example.org/notes/beta/> "/beta/")` with the title
   untouched, and `[tag]( /tags/foo/ "/tags/foo/")` likewise.
3. **The schema and the loader disagreed on `map.tiles` and `map.attribution`.**
   `TITLE_PATTERN` became the one `TEXT_PATTERN` shared with attribution, so a
   multi-line attribution is accepted and XML-invalid C0 controls are refused
   exactly as `attributionProblem()` refuses them. `TILES_PATTERN` now accepts
   the scheme in any case, confines `{z}`/`{x}`/`{y}` to the path, and refuses
   whitespace, C0/DEL controls, `?`, `#`, `@`, and braces in the authority,
   matching `tileTemplateProblem()`. The schema was regenerated from the
   generator, and six matrix entries were added: uppercase scheme and multi-line
   attribution as valid; a control character in the attribution, U+0001 and
   U+007F in the tile template, and a `{z}` in the host as invalid.
4. **Tag stripping moved from regexes to `sanitize-html`.** `plainText()` and
   `neutralizedHtml()` now parse with the same dependency and policy the HTML
   page uses (`allowedTags: []`, the shared `nonTextTags`) and read
   `&amp;`/`&lt;`/`&gt;` back, so an HTML comment (`<!-- a > b -->`), a quoted
   `>` inside an attribute, and a bare `a < b and c > d` are handled as the page
   handles them. The escaping of backslashes and brackets an HTML block leaves
   behind is unchanged.
5. **The `loaderOnly` origin case was mislabeled.** It passed an input already
   refused by `ORIGIN_PATTERN`. It is now a port beyond the URL range, which the
   pattern admits and `new URL()` refuses.
6. **Every reference definition is rewritten.** `projectBody()` iterates
   `definitions` rather than one node per identifier, so a duplicate dead
   definition can no longer keep a root-relative destination.

### Verification in the final tree

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, Gitleaks
8.30.1. The WSL copy is a committed snapshot so `git ls-files`-based gates run
against the same tree.

- `pnpm run check:schema`: `schema ok: schema/publish-config.schema.json`.
- `pnpm run verify`: **115 files / 1,573 passed / 38 skipped (1,611)**, exit 0.
  `oxlint` reported 0 warnings and 0 errors; `astro check` reported 0 errors,
  0 warnings and 2 hints; the published build wrote `search index ok: 10 pages
  indexed`, `output inventory ok: 60 files`, `secret scan ok: 60 files, 0
  findings`, `residue scan ok: 40 files, 0 findings` — the same 60-file
  inventory as the baseline, so the default build is unchanged.
- `pnpm run build:fixture`: **115 files / 1,606 passed / 5 skipped (1,611)**,
  exit 0. The fixture build reported `content ok: version=1 entries=32`,
  `search index ok: 56 pages indexed`, `output inventory ok: 146 files`,
  `secret scan ok: 146 files, 0 findings`, `fixture build ok`, then restored
  the published build (10 pages, 60 files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: exit 0 — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`. The
  installed package shipped and parsed `schema/publish-config.schema.json`,
  emitted `llms.txt` and `notes/welcome.md` for the two published notes, wrote
  no copy for the withheld note or the excluded draft, served `/llms.txt` as
  `text/plain` and `/notes/welcome.md` as `text/markdown` from the shipped
  preview (`404` for `/notes/private.md`), and completed the second build in
  the same repository with the publish set unchanged.
- Controls: the three new `tests/agent-output.test.ts` cases fail against
  `88ce168`'s `src/lib/agent-output.ts` — `window.alert` leaked, the
  angle-bracketed destination was not rewritten in place, and the comment tail
  survived — and both matrix tests in `tests/config-schema.test.ts` fail against
  the pre-fix generator (`the schema refused a configuration this matrix calls
  valid`; `the schema accepted an invalid configuration`). Each revert was
  restored before the gates above ran.
- Focused gates: `tests/config-schema.test.ts` 7 tests and
  `tests/agent-output.test.ts` 15 tests, green.
- Hand-written LOC: `src/lib/agent-output.ts` 421, `scripts/config-schema.ts`
  267, and every other touched source file below 1,000 (`bin/anc.mjs` 966,
  `scripts/scan-residue.ts` 879, `scripts/markdown-to-artifact.ts` 415,
  `src/lib/markdown-span-edits.ts` 280, `scripts/code-regions.ts` 62,
  `scripts/emit-agent-output.ts` 109).
- Non-Pagefind CSS: **13,492 B gzip** across 11 built sheets, unchanged and
  below the 40 KB budget.
- `git ls-files --eol` reports `i/lf` for every text file in the committed
  snapshot (`CLAUDE.md` is the pre-existing symlink entry).

## Review record (Stage 4 Fix Round 2)

Fix round only: `VERDICT: REQUEST_CHANGES` on `cbcbdf9` (0 P0, 0 P1, 2 P2,
2 P3), one local commit
(`fix(0022): handle void/self-closing tags and quoted attributes in agent
output`) on `wxxb789/anc-0022`. No push, no pull request, no merge; this goal
stays active outside `archive/`.

1. **A void `<embed>` and a self-closing `<svg />` or `<math />` deleted the
   prose after them.** `HTML_TAG_EDGE` saw no `/>`, so `documentHostSpans()`
   pushed an unclosable entry onto its stack and emitted a drop span to the end
   of the container — at block level, to the end of the document. `htmlTagEdge()`
   now reports whether one raw node is a whole element: the void `embed`
   always, and the foreign-content `svg`/`math` only in self-closing form. A
   raw-text element such as `<script/>` still opens one, which is what
   `sanitize-html` does with the same `nonTextTags` list, so its body stays
   dropped. Inline `Hello <embed src=…> world.` and `Hello <svg /> world.` keep
   `world.`, and a block-level `<embed>` keeps every paragraph after it.
2. **A quoted `<` inside an inline attribute hid the element's body.**
   `HTML_TAG_EDGE`'s `[^<]*` never matched `<script data-x="a < b">`, so the
   walk opened no dropped span and `alert(1)` / `frame-leak` reached the copy.
   The tag pattern is now CommonMark's single-tag grammar, where `<` and `>`
   are literal only inside quotes; the attribute alternatives are disjoint on
   their first character, so the scan stays linear.
3. **A `](` inside a link title hid the destination slot.**
   `addDestinationEdit()` used `raw.lastIndexOf('](')`, which found the
   delimiter inside the title. It now tries every `](` in source order and
   splices the first whose destination slot holds the link's spelling, so
   `[note](/beta/ "see ](x)")` rewrites `/beta/` and leaves the title alone.
4. **The tile pattern admitted an empty authority.** `TILES_PATTERN`'s
   authority class went from `*` to `+`, matching `ORIGIN_PATTERN`,
   `MEDIA_ORIGIN_PATTERN`, and the loader's own empty-host refusal. The schema
   was regenerated from the generator, and `https:///{z}/{x}/{y}.png` was added
   to the invalid matrix.

`docs/core-design/content-semantics.md` records the two tag-boundary rules the
projection now relies on: a node that is a whole element drops only itself, and
a `<` inside a quoted attribute does not end the tag.

### Verification in the final tree

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, Gitleaks
8.30.1. The WSL copy is a committed snapshot so `git ls-files`-based gates run
against the same tree.

- `pnpm run check:schema`: `schema ok: schema/publish-config.schema.json`.
- `pnpm run verify`: **115 files / 1,576 passed / 38 skipped (1,614)**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 308 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 309 files; the published build
  wrote `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings`, `residue scan ok: 40 files, 0
  findings` — the same 60-file inventory as the baseline, so the default build
  is unchanged.
- `pnpm run build:fixture`: **115 files / 1,609 passed / 5 skipped (1,614)**,
  exit 0. The fixture build reported `content ok: version=1 entries=32`,
  `search index ok: 56 pages indexed`, `output inventory ok: 146 files`,
  `secret scan ok: 146 files, 0 findings`, and `fixture build ok`, then
  restored the published build (10 pages, 60 files, residue 40 files / 0
  findings).
- `pnpm run smoke:tarball`: exit 0 — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`. The
  installed package shipped and parsed `schema/publish-config.schema.json`,
  emitted `llms.txt` and `notes/welcome.md` for the two published notes, served
  `/llms.txt` as `text/plain` and `/notes/welcome.md` as `text/markdown` from
  the shipped preview (`404` for `/notes/private.md`), and completed the second
  build in the same repository with the publish set unchanged.
- Controls: the pre-fix module (`cbcbdf9`'s `src/lib/agent-output.ts`) run over
  the new fixtures reproduced every defect — `Hello <embed …> world.` and
  `Hello <svg /> world.` ended at `Hello`, the block-level `<embed>` left an
  empty body, `alert(1)` and `frame-leak` leaked through the quoted attribute,
  and `[note](/beta/ "see ](x)")` stayed root-relative. The three new
  `tests/agent-output.test.ts` cases assert exactly those outputs, so each
  fails on the pre-fix bytes.
- Focused gates: `tests/config-schema.test.ts` 7 tests and
  `tests/agent-output.test.ts` 18 tests, green.
- Hand-written LOC: `src/lib/agent-output.ts` 444, `scripts/config-schema.ts`
  267, `tests/agent-output.test.ts` 666, and every other touched file below
  1,000 (`bin/anc.mjs` 966, `scripts/scan-residue.ts` 879,
  `scripts/markdown-to-artifact.ts` 415, `src/lib/markdown-span-edits.ts` 280,
  `scripts/code-regions.ts` 62, `scripts/emit-agent-output.ts` 109).
- Non-Pagefind CSS: **13,492 B gzip** across 11 built sheets, unchanged and
  below the 40 KB budget.
- `git ls-files --eol` reports `i/lf` for every text file in the committed
  snapshot (`CLAUDE.md` is the pre-existing symlink entry).

## Review record (Stage 4 Fix Round 3)

Fix round only: `VERDICT: REQUEST_CHANGES` on `5d72087` (0 P0, 0 P1, 2 P2,
0 P3), one local commit
(`fix(0022): eliminate HTML_TAG_EDGE backtracking and anchor link destination scan past label`)
on `wxxb789/anc-0022`. No push, no pull request, no merge; this goal stays
active outside `archive/`.

1. **Linear single-tag scanner with zero backtracking (`R3-P2-1`).**
   Replaced `HTML_TAG_EDGE` in `src/lib/agent-output.ts` with a single-pass
   character scanner inside `htmlTagEdge()` that handles leading/trailing ASCII
   whitespace, closing `/`, tag names, quoted attribute values containing `<`,
   `>`, or `/`, and trailing `/>` while rejecting multi-tag blocks and
   `<svg / >` in strict `O(n)` time. A 10,000-space non-matching `<script>`
   block completes in under 5 ms (gated at `< 100 ms` in
   `tests/agent-output.test.ts`).
2. **Anchor link and image destination scans past the label (`R3-P2-2`).**
   `addDestinationEdit()` now starts its `](` scan at `labelSpan(node).end` for
   `link` nodes and at `imageLabelEnd(raw)` (balanced bracket scan skipping
   backslash escapes and backtick code spans) for `image` nodes, rather than
   offset `0`. Clickable images pointing to the same asset or an internal note
   rewrite both destinations without span overlap, code-in-label links keep
   their literal code intact, link titles with `](` stay untouched, and image
   alt text carrying escaped or code-wrapped `](` leaves the alt intact while
   rewriting the image destination.

### Verification in the final tree

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, Gitleaks
8.30.1. The WSL copy is a committed snapshot so `git ls-files`-based gates run
against the same tree.

- `pnpm run check:schema`: `schema ok: schema/publish-config.schema.json`.
- `pnpm run verify`: **115 files / 1,578 passed / 38 skipped (1,616)**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 308 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 309 files; the published build
  wrote `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings`, `residue scan ok: 40 files, 0
  findings` — the same 60-file inventory as the baseline, so the default build
  is unchanged.
- `pnpm run build:fixture`: **115 files / 1,611 passed / 5 skipped (1,616)**,
  exit 0. The fixture build reported `content ok: version=1 entries=32`,
  `search index ok: 56 pages indexed`, `output inventory ok: 146 files`,
  `secret scan ok: 146 files, 0 findings`, and `fixture build ok`, then
  restored the published build (10 pages, 60 files, residue 40 files / 0
  findings).
- `pnpm run smoke:tarball`: exit 0 — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`.
- Focused gates: `tests/config-schema.test.ts` 7 tests and
  `tests/agent-output.test.ts` 20 tests, green.
- Hand-written LOC: `src/lib/agent-output.ts` 548, `tests/agent-output.test.ts`
  729, and every other touched file below 1,000 (`bin/anc.mjs` 966,
  `scripts/scan-residue.ts` 879, `scripts/markdown-to-artifact.ts` 415,
  `src/lib/markdown-span-edits.ts` 280, `scripts/config-schema.ts` 267,
  `scripts/code-regions.ts` 62, `scripts/emit-agent-output.ts` 109).
- Non-Pagefind CSS: unchanged and below the 40 KB budget.
- `git ls-files --eol` reports `i/lf` for every text file in the committed
  snapshot (`CLAUDE.md` is the pre-existing symlink entry).

## Completion record (Stage 5)

Archived 2026-12-09 after a final Linux ext4 gate run of the committed tree.
The patch also passed an independent read-only cross-family SOTA review with
`VERDICT: APPROVE` and no P0/P1/P2 finding before the run; the automation
result lives on the pull request, so this record carries no live run
identifier.

Stage 5b follow-up fixes on PR #85:

1. **Preserve surrounding prose around nested non-text HTML (`neutralizedHtml`).**
   Removed the unanchored `HTML_DOCUMENT_HOST` short-circuit in
   `src/lib/agent-output.ts` so `sanitize-html` (`allowedTags: []`,
   `nonTextTags: [...NON_TEXT_TAGS]`) strips only nested non-text subtrees
   (`<script>`, `<style>`, `<iframe>`, etc.) while keeping surrounding prose in
   benign wrapper elements (e.g. `<div>Important explanation<script>ignored()</script>More explanation</div>`),
   matching `sanitizeRenderedHtml()`; top-level non-text and void document-context
   elements still yield `''`.
2. **Selectively re-escape only markup-forming sequences (`htmlText`).**
   After `sanitize-html` strips tags and non-text subtrees, `htmlText()` decodes
   `&amp;`/`&lt;`/`&gt;` and re-escapes only entity-shaped `&`
   (`&(?=#?[A-Za-z0-9]+;)`) followed by tag/autolink-opening `<`
   (`<(?=[A-Za-z/!?])`). Extracted tags and autolinks
   (`&lt;iframe ...&gt;&lt;/iframe&gt;`, `&lt;script&gt;`, `&#x3C;script&#x3E;`,
   `&#60;script&#62;`, `&lt;https://evil.example&gt;`, `&amp;lt;b&amp;gt;`) stay
   inert with zero `satteri` `html` nodes, while query-string URLs (`?a=1&b=2`),
   code spans (`` `a && b` ``, `` `x < y && y > z` ``), loose comparisons
   (`a < b and c > d`), and ordinary `&` titles/tags (`Ops & SRE`) stay verbatim.

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, on a
committed snapshot of the archived tree:

- `pnpm run check:schema`: `schema ok: schema/publish-config.schema.json`.
- `pnpm run verify`: **115 files / 1,581 passed / 38 skipped**, exit 0, with
  `oxlint` 0 warnings and 0 errors, `astro check` 0 errors and 2 hints, and the
  published build unchanged at `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings`, `residue scan ok: 40 files, 0
  findings`.
- `pnpm run build:fixture`: **115 files / 1,614 passed / 5 skipped**, exit 0,
  with `content ok: version=1 entries=32`, `output inventory ok: 146 files`,
  `secret scan ok: 146 files, 0 findings` and `fixture build ok`.
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`, with the
  shipped preview serving `/llms.txt` as `text/plain` and `/notes/welcome.md` as
  `text/markdown` (`404` for `/notes/private.md`).
- Non-Pagefind CSS: **13,492 B gzip** across 11 built sheets, measured over
  `dist/`, below the 40 KB budget (this goal adds no stylesheet).
- No host path, username, or live CI/Codex run identifier appears in this
  record; `git ls-files --eol` reports `i/lf` for the changed files.
