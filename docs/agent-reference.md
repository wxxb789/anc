# Contributor & Verification Reference

On-demand detail split out from [`AGENTS.md`](../AGENTS.md). Read the relevant
section when working on workflow packaging, privacy/withheld-link rules,
verification gates, or release history.

## Privacy & withheld-link rationale (2026-08-17 reversal)

A link to a withheld note keeps the author's full path and resolves to
`/private/`, which states that the note is not published and will not be.
`publish: false` still withholds the note's own body, title, and excerpt.

**This reversed the 2026-08-14 rule with an owner-accepted trade-off on
2026-08-17.** The superseded rule reduced a withheld target to its last segment
(`[[clients/acme/2026-renewal]]` -> `2026-renewal`) so directory names never
left the host. Under the current rule, the authored link label may enter the
published article and its derived public text, while the SQLite projection
contains only published nodes and public metadata (downloaded lazily; never an
inventory of excluded paths). The reasoning behind the old rule is kept in the
superseded-gate notes of `tests/link-traversal.test.ts`,
`tests/link-traversal-labels.test.ts`, and `tests/backlink-surfaces.test.ts`.

Two invariants follow directly:

- The `private` slug is **reserved** (`src/lib/schema.ts`), because
  `markdown.ts` rewrites every single-segment `/<slug>/` href through
  `routeForSlug` and a user's `private.md` would otherwise capture every
  withheld link on their site.
- `/private/` is `noindex`: an indexed copy would be listed by search engines
  under the anchor text of every withheld link on the site, aggregating what is
  otherwise scattered.

The former two-surface rule is now a **one-surface rule**: a withheld name is
still a disclosure on a stream (`tests/disclosure.test.ts` gates stdout/stderr
by renaming the corpus and diffing streams; names go only to
`<git-dir>/publish-report/content-report.json`), while it is no longer withheld
from the rendered body.

## Workflow & packaging notes

- **`pnpm run preview` vs shipped `anc preview`**: `astro preview` serves this
  repository's own build. `scripts/preview-site.ts` records the measurement that
  a stranger installing under pnpm has no `node_modules/astro` at all, so the
  shipped preview is the binary's own `preview` subcommand.
- **Why `pack:tarball` shells `npm`**: it invokes `npm pack` inside the freshly
  built staging directory (outside this workspace), because npm is what a
  consumer installs the result with. This is a carve-out for producing a release
  artifact, not for managing repository dependencies.
- **Why the script is `pack:tarball`, not `pack`**: npm fires `pre`/`post` hooks
  around *any* script name. `package.json`'s `prepack` refuses a bare `npm pack`
  (which would ship `.ts` sources Node cannot strip under `node_modules`), and
  that hook also fires for `npm run pack` before reaching the script body.

## Verification matrix

### What runs where

| Gate | `pnpm run verify` | `pnpm run build` | CI | the shipped binary |
| --- | --- | --- | --- | --- |
| Oxlint | yes | — | yes | — |
| `astro check` | yes | — | yes | — |
| Content contract + derived-route validation | yes | yes | yes | yes |
| Astro build, redirects, Pagefind index | yes | yes | yes | yes |
| Exact output inventory: routes, package assets, `/_assets/` image bytes, Astro/Pagefind namespaces | yes | yes | yes | yes |
| Pinned Gitleaks over raw and inflated output | yes | — | yes | `build --release` |
| Residue scan over the output — markers, paths, schemes, source maps, the search index | yes | yes | yes | yes |
| Configuration schema drift (byte comparison with the generator) | yes (inside the test suite) | — | yes | — |
| Configuration parse: unknown key, wrong type, malformed YAML | — | — | — | yes |
| Exclusion: `publish: false`, globs, zero-match refusal | — | — | — | yes |
| Release qualification: public origin + committed exact publish set | — | — | — | `build --release` |
| Test suite | yes | — | yes | — |
| Rendered-browser gates (Playwright) | when Chromium is installed; preview and runtime gates fail without it | — | yes, always | — |

`bin/anc.mjs` runs the same generated-output chain `package.json`'s `build`
names, link for link. Secret scanning is the deliberate exception: repository
`verify` and packaged `build --release` run it, while an ordinary preview does
not require an external binary. Both relationships are gated. Cloudflare Pages
is one deployment target among several and builds nothing this repository owns;
see [`docs/adoption.md`](adoption.md) for hosting.

`pnpm run verify` is a one-line pointer to `bun run .harness/check.ts`. The
harness owns the check ids and report order (`lint`, `check`, `harness-test`,
`scan-secrets`, `test`, `eol`, `lockfile-hygiene`, `source-loc`, `gitleaks`),
their ordering (`test` is gated by `scan-secrets`, which it runs beside), the verdict rules, `--list`, and `--json`;
[`.harness/README.md`](../.harness/README.md) documents its commands and Windows
behavior. `scripts/` remains product runtime and build code because
`package.json:files` publishes it and `bin/anc.mjs` imports it — only repository
harness code lives under `.harness/`.

Off CI the runner answers unchanged checks, and unchanged test files, from a
content-addressed cache under the git directory, marked `PASS (cached <key8>)`.
CI (any non-empty `CI`) and `--full` read no cached verdict. A cached local pass
is iteration feedback over a static dependency scan; the merge verdict is the CI
run, or `pnpm run verify --full`. See
[`.harness/README.md`](../.harness/README.md#local-verdict-cache).

CI (`.github/workflows/verify.yml`) runs `pnpm run verify` rather than restating
its steps so the two cannot drift. It splits the gate across a matrix: each
`verify-shard` job runs `pnpm run verify --shard=i/n` once, and the `verify` job
succeeds only if every shard did, so `verify` is the one check name to require.
Every shard builds `dist/` and runs a cost-balanced slice of the test files;
the other checks run on shard 1 ([`.harness/README.md`](../.harness/README.md)).
`tests/verify.test.ts` parses that workflow with `yaml` and mutates it to prove
every rule: a check restated, a shard missing from or repeated in the matrix, an
aggregate that could pass without every shard, and any `if:` (other than the
aggregate's `always()`), `continue-on-error`, or `defaults`. Inspect the actual
GitHub Actions run rather than assuming workflow presence proves CI passed.

The shard count trades runner minutes for wall time: every job repeats the
install, browser, and build steps, so shards beyond the current eight save little.

A second workflow, `.github/workflows/action-parity.yml`, builds a synthetic
notes repository with the shipped composite Action on its supported runner and
re-derives the artifact from the outside. It is adoption evidence (0007), not a
substitute for `verify`; `tests/action-parity.test.ts` holds it to the Action
and to no secret or deployment step.

### How the suite runs the CLI

`runAncAsync` (`tests/support/cli.ts`) sends a run to a warm host, a process that
has already imported Astro. Each run imports `bin/anc.mjs` and every other module
of this package afresh, and establishes its own environment, working directory,
and arguments; only `node_modules` stays loaded. The product has no code for
this. `tests/warm-cli.test.ts` compares warm runs with cold spawns (exit status,
both streams, every output byte), across consecutive runs in one host.

Pass `cold: true` when the fresh process is the subject: the real binary's exit
status, what two processes share, what a first run prints, or whether the CLI
exits at all. A warm host cannot see a leaked handle that would keep a real
build running for ever. `preload` and `preview` always spawn, as do the
synchronous `runAnc` and `spawnAnc`.

### Still manual

- **Deployment** (Requirements §21.1 stage 13): separately approved external
  action; CI cannot deploy and needs no secrets.
- **Post-deploy smoke tests** (stage 14): require a deployed origin.
- **`pnpm run build:fixture`**: 32-note corpus that un-skips multi-entry gates.
  It runs only the test files that read `dist/` or its corpus. Excluded from
  `verify` because it builds a second corpus; safe to run
  concurrently with the test suite via `scripts/dist-lock.ts`.
- **`pnpm run pack:tarball`**: compiles TypeScript to JS and packs the tarball.
  Excluded from `verify` as a release step, though compilation itself is gated
  by `tests/packaging.test.ts` (asserts no `.ts`, `.map`, `.d.ts`, or surviving
  `.ts` specifier in staged output).
- **`git diff --check`**: working-tree check at commit time, not build time.
  `verify`'s `eol` check is the committed counterpart: `git ls-files --eol`
  must report no tracked file as `i/crlf` or `i/mixed`.
- **`pnpm run smoke:tarball`**: end-to-end release gate that packs the tree,
  installs with npm into a synthetic foreign git repo, runs shipped `init`,
  `review`, and `build --release`, and verifies public output plus private
  report. Excluded from `verify` because full dependency install needs npm cache
  or network.

### Properties the gates assert

- **Output inventory**: generated routes match the route model exactly; package
  assets are byte-bound to `public/`; Astro owns only flat hashed JS/CSS;
  Pagefind has an exact runtime allowlist and metadata-bound content-addressed
  index members.
- **Configuration schema and agent output (goal 0022)**: the committed
  `schema/publish-config.schema.json` is byte-identical to the generator, which
  imports every key, enum, pattern, and bound from the validator; the schema is
  shipped and exported. `/llms.txt` and `/notes/<slug>.md` exist exactly when
  `llms: true`, are projected from the validated artifact only, are owned by the
  output inventory in both states, and are read by the residue and secret scans.
- **Bounded listings and atomic output (goal 0015)**: every corpus listing is
  paginated from one derivation (`LIST_PAGE_SIZE`), the output inventory and
  sitemap enumerate exactly the emitted continuation routes, and the head
  carries `prev`/`next` beside a self-canonical page URL. Promotion copies
  beside `--out` and swaps by rename, with injected copy and swap failures
  proving the previous site is restored and no candidate directory survives
  (`tests/promote-output.test.ts`). A read-only package root builds from a
  temporary workspace with no `.anc-build-*` created inside it
  (`tests/adoption-scale.test.ts`; skipped only where the platform ignores directory
  modes).
- **Published images & SVG** (goals 0009–0014):
  - Every `/_assets/` file is declared by the content artifact, hashes to the
    SHA-256 in its URL, and matches the format its extension names; undeclared
    files in `/_assets/` fail the build.
  - Under goal 0011, JPEG or 8-bit PNG may be replaced by a WebP candidate only
    after authorization, structural completeness validation, and only when the
    emitted candidate is smaller (identity becomes the emitted bytes' SHA-256).
    16-bit PNG, existing WebP/AVIF, and GIF/APNG/animation pass through
    unchanged.
  - Under goal 0012, local static SVG is build-only input: authorized first,
    validated by XML/CSS policy (`saxes` + `css-tree`), rasterized from bytes to
    lossless WebP at 2x logical size; only WebP bytes and logical layout size
    reach the artifact, and failed conversion never falls back to XML. Hostile
    corpus is refused by named reason; a build-host canary and listening socket
    prove no file read or egress; a failed rebuild leaves previous output
    byte-identical.
  - Every published raster is metadata-free (goal 0014): transcoded output is
    stripped by the encoder, and a passthrough container is rewritten to drop
    EXIF/XMP/IPTC/GPS while keeping its pixels, ICC colour and animation
    frames. Orientation is applied to pixels first; an oriented animation fails
    closed. Encoding is bounded by finite decoded-pixel, source-byte, and
    deadline limits. Residue and secret scans run over emitted bytes.
- **Secret scanning**: Gitleaks is exact-version pinned (`GITLEAKS_VERSION` in
  `scripts/scan-secrets.ts`), cannot inherit user config or allow comments,
  scans one decode layer plus raw and explicitly inflated gzip, and never
  preserves or prints matched secret values.
- **Release mode**: requires a public origin and a committed `.publish-set.json`
  exactly equal to the computed public slugs; missing, dirty, added, and removed
  states fail, and shrink-then-re-include fails as a new addition.
- **Removal**: deleting a note and rebuilding removes its route, SQLite node row
  and incident relations (including now-unused aliases/tags), feed/sitemap
  entry, and Pagefind record while retaining other notes.
- **Rendered browser**: no horizontal overflow, browser console error, or broken
  internal link; search opens and indexes published pages.
- **Selectable built-in themes (goal 0017)**: seven curated presets (`garden`
  default, `songban`, `cyanotype`, `zettel`, `marginalia`, `instrument`,
  `interchange`) behind orthogonal `data-theme` / `data-scheme` attributes,
  configured via `theme:` in `publish.config.yaml` and rendered statically on
  `<html>` for JS-disabled readers. All 14 preset × polarity palettes are
  verified for WCAG 2.2 AA contrast (`tests/design-tokens.test.ts`), component
  stylesheets are gated against raw hex colors outside `@media print`,
  `tokens.css` uses `local()`-only CJK Kai emphasis with zero `url()`/`data:`
  URIs, and real-Chromium tests verify all presets, storage reset on publisher
  default, print light-paper override, CJK IME `/` shortcut, and transient
  preview dismissal (`tests/themes-browser.test.ts`).
- **Build-time math**: every expression is sanitized MathML with no inline
  `style`, present with scripting disabled; no shipped script carries Temml;
  the Math root is `data-pagefind-ignore`, so Pagefind indexes the prose around
  an expression rather than symbols or TeX.
- **Backlinks & previews**: static backlinks carry only the linked note's title
  and route, checked against an allowlist of both text and attribute *values*
  (`tests/backlink-surfaces.test.ts`). Hover previews are gated in the browser
  suite.
- **Residue scan**: `dist/` carries no absolute local path, home-directory path,
  unsafe URL scheme, non-image `data:` URL, unresolved prose wikilink, or
  source-map reference — in raw, entity-decoded, invisible-character-stripped,
  or **gzip-inflated** form. The rule set is general: no author-specific folder
  prefix ships (Goal 0014 removed the legacy `msw/` marker, which made a
  stranger's Mock Service Worker prose fail an unoverridable build).
- **Wikilink degradation**: an unresolved `[[wikilink]]` in `dist/` outside
  `<code>` or `<pre>` fails the build as a producer self-check (not a privacy
  rule; no artifact-level ban because notes documenting Obsidian syntax are
  valid content).
- **Withheld-note isolation**: links to withheld notes land on `/private/` with
  the author's label whole, while the withheld note's own body reaches no
  published file (gated over all output files with gzip inflated).
- **Site identity**: a stranger's built site carries zero occurrences of this
  project's name (from `package.json`) across raw and gzip-inflated output, with
  a markup-split positive control (`tests/site-identity.test.ts`). Matched as a
  **delimited token, not a raw substring** (a three-letter name matched 67/143
  files raw vs 0/143 delimited; hyphens count as delimiters, so `anc-build-`,
  `data-anc-`, `/anc/` still fail). Consequence: names buried inside longer
  identifiers are not caught (do not introduce new identifiers spelling this
  name; `src/lib/markdown.ts` uses `renderedMathPlaceholder`), and a future
  minifier emitting `anc` as an identifier will flag until inspected.
- **Stream vs report split**: CLI stdout/stderr do not change when the corpus is
  renamed; counts go to the stream and names go to `content-report.json`.

## Release & implementation status (known-stale notes)

- **SQLite/WASM read model landed**: the five-table `data/site.<sha256>.sqlite`
  snapshot replaced the public content index; static relationships render from
  it and a lazy read-only Worker/WASM powers previews, tags, and graph
  exploration. [Goal 0008](goals/archive/0008-acceptable-browser-cost.md)
  completed on 2026-11-11 with maintainer acceptance. Neither 0.1.0 nor 1.0.0 is
  ready.
- **Build-time math**: [goal 0016](goals/archive/0016-build-time-mathml-unification.md)
  moved every expression onto sanitized, inline-style-free MathML rendered at
  build time. The client math mode, its scripts, the Vite stub redirect, the
  residue exemption and the vendored-chunk provenance manifest are gone; Temml
  is a build dependency only, and a JavaScript-disabled reader sees typeset
  mathematics.
- **Image & SVG pipeline (0.0.3)**: shipped [goal 0009](goals/archive/0009-zero-config-static-images.md)
  (local PNG/JPEG/GIF/WebP/AVIF under `/_assets/<sha256>-<name>`),
  [goal 0010](goals/archive/0010-readable-image-figures.md) (standalone title ->
  `<figcaption>`, CSS layout `width`/`height`, first surviving image eager and
  later ones deferred), [goal 0011](goals/archive/0011-webp-first-image-delivery.md)
  (WebP-first for JPEG/8-bit PNG when smaller; no resize/crop/responsive matrix,
  browser script, external host, image index, CDN requirement, or author quality
  setting), and [goal 0012](goals/archive/0012-safe-svg-rasterization.md)
  (build-only static SVG validated with `saxes` + `css-tree`, rasterized to 2x
  lossless WebP with half-raster CSS layout size, one-sided `width`/`height`
  derived from `viewBox`, finite `<use>` budget, fontconfig code-point coverage
  check, XML never published), [goal 0013](goals/archive/0013-optional-managed-image-hosting.md)
  (opt-in `--media r2|s3` upload with public read-back; `anc media` upload/check/pull on the same pipeline), and
  [goal 0014](goals/archive/0014-stranger-clean-publication-surface.md)
  (container-level EXIF/GPS/XMP/IPTC removal on every published raster,
  including passthrough bytes).
- **Hosting & releases**: GitHub Pages *project* sites at `/<repo>/` remain
  unsupported (domain-root contract). Deployment and post-deploy smoke tests are
  external actions; npm publication runs in `.github/workflows/release-npm.yml`
  triggered manually via `release.yml`. `0.0.1` reserved `@wxxb789/anc` by hand
  for trusted publishing, `0.0.2` was the first tag-cut release, and `0.0.3`
  shipped the image pipeline.
