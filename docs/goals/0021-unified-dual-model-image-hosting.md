# 0021 — Unified dual-model S3/R2 image hosting and reversible media CLI

Status: active 2026-12-09. Created: 2026-12-09. Source: the `v0.0.5`
stranger-ready review's managed-media gap.

## Purpose and advance

A note repository can keep images local (Model B: same-origin `_assets/`
files served by the static host) or host them on an S3-compatible bucket
(Model A: absolute URLs written into Markdown by an editor hook). Today only
Cloudflare R2 is accepted, build-time publishing is the only entry point, and
hosted Markdown has no supported route back to an offline repository.

This goal generalizes the existing R2 publisher onto the one S3-compatible
pipeline already selected (`aws4fetch`, no AWS SDK), and exposes that same
pipeline through three commands:

- `anc media upload` for Typora, Obsidian, MarkTurbo, PicGo, and custom
  editor hooks, using the build's exact validation, metadata strip, WebP
  policy, SVG rasterization, content-addressed naming, conditional upload,
  and public readback.
- `anc media check` for a read-only endpoint/credential/public-domain
  preflight.
- `anc media pull` to download hosted assets, verify their SHA-256, and
  rewrite Markdown back to relative local paths so an ordinary offline build
  remains complete.

`provider: r2 | s3`, `region`, and `addressing: path | virtual` cover
Cloudflare R2, AWS S3, Alibaba OSS, Tencent COS, Backblaze B2, MinIO, and
Garage without a second encoder, storage SDK, image proxy, or browser
runtime. Ordinary builds remain offline and same-origin.

## Prerequisite

Goals 0009–0014 and 0020 are complete; the existing producer, WebP policy,
SVG policy, metadata strip, content-addressed namespace, and R2 publisher are
the baseline. No new dependency is added.

## Material scope and constraints

- Governed by [`docs/core-design/media-pipeline.md`](../core-design/media-pipeline.md),
  [`docs/core-design/architecture.md`](../core-design/architecture.md),
  [`docs/core-design/content-semantics.md`](../core-design/content-semantics.md),
  and [`docs/adoption.md`](../adoption.md).
- **One pipeline.** Build publication, `anc media upload`, `anc media check`
  readback, and `anc media pull` reuse the same local preparation and S3
  request/verification modules. No second metadata strip, WebP decision,
  naming rule, or signature implementation.
- **Strict credential and disclosure boundary.** Credentials are named only
  through `access_key_id_env` / `secret_access_key_env`; values never appear
  in YAML, stdout, stderr, JSON, reports, or `dist/`. Signed and public
  requests use `redirect: 'manual'`. Every body read is bounded by
  `maxObjectBytes`. Withheld or draft-only files never reach the bucket.
- **Offline default.** `anc build`, `anc preview`, and `anc build --release`
  without `--media` make no request and import no `aws4fetch`.
  `--media <r2|s3>` is refused without `--release`, must match
  `media.provider`, and is refused before a report opens.
- **Action security.** `action.yml` keeps the existing adoption guards: no
  package name, no `${{ inputs.* }}` inside `run:`, no called action. The new
  `media-provider` input is a closed set (`''`, `r2`, `s3`), reaches the build
  through `env:`, and an invalid value fails without echoing it.
- **Longevity.** `anc media pull` ignores fenced code blocks and inline code
  spans, refuses bytes whose SHA-256 is not the digest in the URL, stays
  inside the content directory, and leaves third-party URLs untouched.
- Every hand-written `.ts`/`.js`/`.mjs` file stays at or below 1,000 LOC
  (`bin/anc.mjs` stays below it by keeping media logic in `scripts/`).
  SQLite schema and `SNAPSHOT_USER_VERSION` are untouched; CSP is unchanged;
  total non-Pagefind CSS is unchanged and below 40 KB gzip; LF endings; no
  host paths or usernames in repository content.

## Observable pass condition

With `pnpm run verify`, `pnpm run build:fixture` and `pnpm run smoke:tarball`
green, and the focused media gates green:

1. `provider: r2` defaults `region` to `auto` and `addressing` to `path`;
   `provider: s3` requires a lowercase region; `addressing` is `path` or
   `virtual`; endpoint and public base URL stay bare HTTPS origins; `r2.dev`
   is refused; a region carrying an eaten `!` tag is refused without leaking
   the value.
2. The packaged CLI publishes through `r2` and `s3`, builds path-style and
   virtual-hosted URLs correctly, and refuses a `--media` value that does not
   match `media.provider`.
3. `anc media upload` accepts PNG/JPEG/GIF/WebP/AVIF and self-contained static
   SVG, strips EXIF/GPS/XMP/IPTC, applies the same WebP-first policy, refuses
   truncated containers and hostile SVGs, uses
   `/_assets/<sha256>-<name>.<ext>`, reuses existing objects on `412` and
   `409` only after hashing stored bytes, fails a public readback mismatch,
   and prints URL, `--markdown`, and `--json` output without credentials or
   host paths.
4. `anc media check` performs a read-only signed bucket listing, rejects
   `401`/`403`, `404`, and redirects, verifies an existing public asset's
   SHA-256 and content type, and prints the documented structured status.
5. `anc media pull` downloads only matching `public_base_url/_assets/`
   references, verifies SHA-256, writes
   `<content>/<assets-dir>/<sha256>-<name>.<ext>` idempotently, rewrites only
   those references to relative paths, leaves fenced/inline code and
   third-party URLs untouched, and makes `--dry-run` write nothing. After a
   pull, an ordinary `anc build` succeeds with zero network requests.
6. A note mixing a Model B relative image and a Model A absolute hosted image
   renders both as `<figure class="image-figure">` with captions, opens both
   in the native `<dialog>` zoom by click and keyboard, produces zero CSP
   violations, and an excluded/draft local image is never uploaded by
   `anc build --release --media s3|r2`.

## Judging artifact

The artifact is the packaged CLI tarball and the generated static site, not
module source. Unit and integration gates live in
`tests/media-dual-model.test.ts`, `tests/media-r2.test.ts`,
`tests/media-r2-build.test.ts`, `tests/adoption.test.ts`, and the real
Chromium gate in `tests/reading-components-browser.test.ts`. Release gates are
`pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`,
with the latter exercising `anc media --help`, `upload`, `check`, and `pull`
from the installed tarball.

## Failure control

- Upload controls assert the stored object's SHA-256 and `Content-Type`, a
  `412` and a `409` reuse path, a mismatched stored object, a wrong public
  body, a refused truncated container, a refused hostile SVG, a symlink, a
  directory, an unsupported file, and missing credentials, all with zero
  leaked credentials or host paths.
- Check controls assert `ok/credentialsValid/existingAssetsChecked` for a
  valid bucket and an empty bucket, and non-zero exits for rejected
  credentials, a missing bucket, and a redirect.
- Pull controls assert dry-run writes nothing, tampered bytes and redirects
  do not rewrite the note, a second pull reuses a local asset, and the
  subsequent offline build makes no fetch and imports no signer.
- Build controls assert provider mismatch fails before any request, only one
  published local asset is uploaded from a mixed note, the external Model A
  image is not uploaded, and a draft-only image never reaches the bucket.
- CSS is measured with `gzipSync` over every non-Pagefind built stylesheet and
  fails at 40 KB.

## Out of scope

- AWS SDK, a second image encoder, an image proxy, a public upload manifest, a
  remote media dashboard, or an image-management application.
- Deleting remote objects on rollback or withdrawal; earlier deployed pages
  may reference them.
- ImageKit/Cloudinary or other non-S3 APIs.
- Browser-side uploads, credentials, SQLite media columns, or a new Worker.
- Backward compatibility for pre-0.1.0 media configuration.

## Evidence plan

1. `tests/media-dual-model.test.ts`: config defaults and refusals, URL
   construction, metadata-stripped WebP upload, `json`/`markdown`/plain
   output, `409`/`412` reuse, readback mismatch, input refusals, check
   outcomes, pull rewriting/dry-run/tamper/redirect, and the offline
   round-trip.
2. `tests/media-r2-build.test.ts`: provider mismatch, `--media s3` publishing
   one mixed-note asset, draft-only exclusion, and the unchanged offline
   default.
3. `tests/adoption.test.ts`: `media-provider` input, environment passing, and
   closed-set refusal executed through bash.
4. `tests/reading-components-browser.test.ts`: mixed Model A/B figures and
   dialog zoom under the shipped CSP.
5. Repository gates: `pnpm run verify`, `pnpm run build:fixture`,
   `pnpm run smoke:tarball`; the packaged smoke runs `anc media` from the
   compiled tarball.

## Mergeable alone

This is one independently reviewable patch. It adds no dependency, schema,
runtime service, or default network request. It changes the configuration
validator/loader, the publisher refactor, three new command modules, the
Action, the tests, the seeded template, and the media/adoption/core-design
documentation.

## Done when

1. `provider: r2 | s3`, `region`, and `addressing: path | virtual` are
   validated and documented, and `--media` must match `media.provider`.
2. Writing-time upload, build-time publication, preflight check, and
   reversible pull share one pipeline and one S3 request/verification core.
3. Hosted Markdown can be pulled back into an offline repository whose
   ordinary build needs no network.
4. Mixed Model A/B notes render figures and zoom correctly in real Chromium,
   and excluding a draft prevents its image from being uploaded.
5. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
   pass, and this file records the counts and measurements.

## Implementation record (Stage 1)

Implementation stage only: one local commit on `wxxb789/anc-0021`, no push,
no pull request, no merge, and this goal stays active outside `archive/`.
The final rows are recorded after the Linux ext4 gate run.

- Branch: `wxxb789/anc-0021`; one local commit
  (`feat(0021): unified dual-model S3/R2 image hosting and media CLI`), no
  push, no pull request, no merge.
- Files: `scripts/media-preparation.ts`, `scripts/media-client.ts`,
  `scripts/media-cli.ts`, `scripts/media-pull.ts`, `scripts/publish-media.ts`,
  `scripts/config-validators.ts`, `scripts/load-config.ts`,
  `scripts/init-repository.ts`, `scripts/artifact-media.ts`,
  `scripts/smoke-tarball.ts`, `bin/anc.mjs`, `action.yml`,
  `tests/media-dual-model.test.ts`, `tests/media-r2.test.ts`,
  `tests/media-r2-build.test.ts`, `tests/adoption.test.ts`,
  `tests/reading-components-browser.test.ts`, `tests/support/r2-fake.ts`,
  and the docs listed above.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0.
The WSL copy is a committed snapshot so `git ls-files`-based gates run against
the same tree.

- `pnpm run verify`: **113 files / 1,538 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors; `astro check` reported 0 errors,
  0 warnings and 2 hints over 303 files; the published build wrote
  `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings` and `residue scan ok: 40 files, 0 findings`.
- `pnpm run build:fixture`: **113 files / 1,571 passed / 5 skipped**, exit 0.
  The fixture build reported `search index ok: 56 pages indexed`,
  `output inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings`,
  `fixture build ok`, and then restored the published build (10 pages, 60
  files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`. The
  packaged `anc media --help`, `upload`, `check`, and `pull` ran from the
  installed tarball in an isolated repository, and the subsequent ordinary
  build published the pulled asset with zero traced `fetch` calls and no
  `aws4fetch` resolution.
- Focused gates: `tests/media-dual-model.test.ts` 10 tests,
  `tests/media-r2.test.ts` 31, `tests/media-r2-build.test.ts` 8,
  `tests/reading-components-browser.test.ts` 13, and the Action subset of
  `tests/adoption.test.ts` 11 passed.
- Hand-written LOC: `bin/anc.mjs` 957, `scripts/media-client.ts` 758,
  `scripts/media-pull.ts` 370, `scripts/media-cli.ts` 299,
  `scripts/media-preparation.ts` 95, `scripts/publish-media.ts` 154; every
  changed source file is below 1,000.
- Non-Pagefind CSS: **13,437 B gzip** across 11 built sheets, below the 40 KB
  budget (the goal adds no stylesheet).
- `git ls-files --eol` reports `i/lf` and `w/lf` for the changed files.

## Simplification record (Stage 2)

A reuse, quality, efficiency, and comment pass over `origin/main..HEAD` found
the Stage 1 split sound — one preparation module, one request core, one pull
module, one CLI module — and applied only changes that leave every output,
error string, exit code, and request sequence as it was. No test was removed,
weakened, or renamed. Stage boundary unchanged: one local commit on
`wxxb789/anc-0021`, no push, no pull request, no merge, goal stays active.

- `scripts/publish-media.ts`: the asset plan derives its deduplicated, sorted
  URL list from `Set` and the default string sort (code-unit order, the same
  order the removed comparator produced) instead of a seen-set beside a
  custom comparator.
- `scripts/media-cli.ts`: `runMediaCommand` now only parses, loads the
  configuration, and dispatches; `runUpload`, `runCheck`, and `runPull` each
  own one command. Upload stores one `StorageObject` per input and derives
  `url`, `path`, `sha256`, `bytes`, and `mime` from it instead of keeping a
  second copy of those fields.
- `scripts/media-client.ts`: the network preflight is renamed
  `preflightMedia`, ending its collision with the configuration validator's
  `checkMedia`; `readBoundedText` delegates to `readBoundedBytes` instead of
  repeating the retain path; `forEachLimited` carries one failure value
  rather than a flag beside a value.
- `scripts/media-pull.ts`: the reference `RegExp` is compiled once per
  document rather than once per line, and `rewriteMediaReferences` takes the
  scan `pullMedia` already made instead of scanning every note twice.
- Comments: declaration-restating one-liners left the new modules, and
  `bin/anc.mjs` regained the rationale Stage 1 dropped — why an unrecognised
  `--media` value is never echoed back.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, on a
committed snapshot of the worktree.

- `pnpm run verify`: **113 files / 1,538 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors; `astro check` reported 0 errors,
  0 warnings and 2 hints over 303 files; the published build wrote
  `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings` and
  `residue scan ok: 40 files, 0 findings`.
- `pnpm run build:fixture`: **113 files / 1,571 passed / 5 skipped**, exit 0.
  The fixture build reported `search index ok: 56 pages indexed`,
  `output inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings`,
  `fixture build ok`, and then restored the published build (10 pages, 60
  files, residue 40 files / 0 findings).
- Hand-written LOC: `bin/anc.mjs` 961, `scripts/media-client.ts` 741,
  `scripts/media-pull.ts` 370, `scripts/media-cli.ts` 311,
  `scripts/media-preparation.ts` 93, `scripts/publish-media.ts` 151; every
  changed source file stays below 1,000.
- Non-Pagefind CSS is untouched and the 40 KB gzip gate
  (`tests/built-output.test.ts`) passed; `git ls-files --eol` reports `i/lf`
  for the changed files.
