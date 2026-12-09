# 0021 — Unified dual-model S3/R2 image hosting and reversible media CLI

Status: completed 2026-12-09. Created: 2026-12-09. Source: the `v0.0.5`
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

- Governed by [`docs/core-design/media-pipeline.md`](../../core-design/media-pipeline.md),
  [`docs/core-design/architecture.md`](../../core-design/architecture.md),
  [`docs/core-design/content-semantics.md`](../../core-design/content-semantics.md),
  and [`docs/adoption.md`](../../adoption.md).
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
   SHA-256 and content type, refuses a public base URL that answers a `5xx`
   even when the bucket is empty, and prints the documented structured status.
5. `anc media pull` downloads only matching `public_base_url/_assets/`
   references, verifies SHA-256, writes
   `<content>/<assets-dir>/<sha256>-<name>.<ext>` idempotently, rewrites only
   those references to relative paths, leaves fenced/inline code and
   third-party URLs untouched, scans only visible directories (never a
   dot-directory, `node_modules`, or `dist`), refuses a hidden, empty, or
   dependency `--assets-dir`, verifies every asset in the corpus before
   rewriting any note, refuses an asset name the target filesystem cannot
   store, and makes `--dry-run` write nothing. After a pull, an ordinary
   `anc build` succeeds with zero network requests.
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
  credentials, a missing bucket, a redirect, a malformed numeric XML
  character reference, and a `5xx` public root.
- Pull controls assert dry-run writes nothing, tampered bytes, redirects, a
  `404` mid-corpus, and a Windows-reserved asset name do not rewrite any
  note, a transient `503` is retried, dot-directories/`node_modules`/`dist`
  are never scanned or rewritten, hidden and empty `--assets-dir` values are
  refused, an inline code span that starts with backticks does not open a
  fence, a blockquoted fence ends with its blockquote, a second pull reuses a
  local asset, and the subsequent offline build makes no fetch and imports no
  signer.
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
   outcomes, pull rewriting/dry-run/tamper/redirect, the CommonMark fence
   edge cases, corpus-atomic rewriting, retry and portable-name controls, the
   refused `--` positional arguments, and the path-style and virtual-hosted
   round-trips.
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
- Non-Pagefind CSS: **13,492 B gzip** across 11 built sheets, below the 40 KB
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

## Code review record (Stage 3)

An adversarial review of `origin/main..HEAD` at `35e4aef` against this goal,
`AGENTS.md`, and [`docs/core-design/media-pipeline.md`](../../core-design/media-pipeline.md)
found three defects. All three are fixed in one follow-up commit, each with a
regression test that fails on the old behaviour. The Stage 1 split survived
review unchanged: one preparation module, one request/verification core, one
pull scanner, one CLI module, and no second naming or encoding rule.

1. **A bucket listing returns the decoded key, so `anc media check` failed on
   every asset whose name needs percent-encoding.** Uploading `图 表.png`
   publishes `/_assets/<sha256>-%E5%9B%BE%20%E8%A1%A8.webp` and stores the key
   `/_assets/<sha256>-图 表.webp`; the check compared that decoded key to the
   canonical *encoded* URL form and refused it as "not a canonical
   content-addressed asset". A space, CJK character, `&`, `#`, `%`, `!`, `(`,
   `)`, `'`, or `*` in a source filename hit the same failure, which is the
   ordinary case for a CJK corpus. `parseStorageAssetKey`
   (`src/lib/media.ts`) now re-encodes a decoded key with the same
   `encodeAssetName` rule the producer uses, so there is still one spelling of
   a public asset URL, and the check fetches and hashes the object through it.
   Regression test: upload `图 表.png`, then `anc media check --json` reports
   `ok` with `existingAssetsChecked: 1` and reads `/_assets/<sha256>-图 表.webp`
   back through the encoded path; the same note also pulls back to a local
   file. Old behaviour: exit 1 with `media-storage-listing`.
2. **`addressing: virtual` over an IP-literal endpoint was accepted and then
   threw an uncaught `TypeError: Invalid URL`.** `https://<bucket>.127.0.0.1:9000`
   and `https://<bucket>.[::1]:9000` are not parseable URLs, so
   `storageObjectUrl` returned a string `fetch` refused and the only message a
   user saw was the generic `build failed`. Virtual-hosted addressing needs a
   DNS name, so the configuration validator refuses that combination with a
   closed-set reason (`"virtual" needs a DNS-name endpoint`) before a report
   exists or a request is made; path style over the same IP endpoint — the
   local MinIO case — still validates. Regression test: both IP forms refused,
   IPv4 path style accepted.
3. **`anc media pull` wrote through a symbolic assets directory and reported
   success.** With `_assets` a symlink (to a shared directory, or out of the
   content root) the pull wrote the bytes through the link and rewrote the note
   to `_assets/<sha256>-<name>.<ext>`, while discovery walks real directories
   only and therefore never published that file: the later offline build failed
   on a missing image after a pull that claimed it had succeeded. Every
   existing component of `--assets-dir` must now be a real directory, and the
   refusal names no path. Regression test: a symlinked `_assets` exits 1, the
   link target stays empty, and the note is untouched. Old behaviour: exit 0
   with the asset written outside the content root.

Verified and left unchanged, by test, protocol fake, direct unit, or code
reading: no credential value or host path on any upload, check, pull, plain,
`--json`, or `--markdown` output, including every refusal; `redirect: 'manual'`,
request timeouts, and 32 MiB bounded reads on every signed and public fetch;
`412` and `409` reuse only after the stored bytes hash to the expected digest;
percent-encoded keys signing consistently through aws4fetch's
decode-then-re-encode path; the `prefix=_assets%2F&max-keys=1` listing and both
URL layouts' construction, with XML entities decoded and non-canonical keys
refused; upload refusals for symlinks, directories, missing, oversized,
truncated, hostile-SVG, and non-image inputs before any request; pull's fence,
blockquote-fence, code-span, and third-party-URL exclusions, title forms, angle
destinations, reference definitions, CRLF, nested relative paths, within-file
and across-file deduplication, local digest verification before reuse, dry run,
tampered bytes, redirects, and an escaping `--assets-dir`; and the Action's
closed set, `env:` pass-through, `shell: bash`, and unechoed invalid value.

Known limits, not fixed here: the pull scanner protects fenced blocks and inline
code spans as this goal specifies, not 4-space indented code blocks; and a
hosted URL inside a raw-HTML `<img src>` or `<a href>` is rewritten like any
other text match, after which the build refuses the `<img>` form (`html-form`) —
loud, attributable, and outside this goal's Markdown rewriting contract.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, on a
committed snapshot of the worktree.

- `pnpm run verify`: **113 files / 1,539 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 302 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 303 files; the published build
  wrote `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings` and
  `residue scan ok: 40 files, 0 findings`.
- `pnpm run build:fixture`: **113 files / 1,572 passed / 5 skipped**, exit 0.
  The fixture build reported `search index ok: 56 pages indexed`,
  `output inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings`
  and `fixture build ok`, then restored the published build (10 pages, 60
  files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`, with the
  packaged `anc media upload`, `check`, `pull`, dry run, and the offline build
  after a pull all green.
- Negative controls: each of the three new regression tests was run against the
  pre-fix sources on the same snapshot and failed there (`parseConfig` accepted
  virtual addressing over both IP forms; `anc media check` exited 1 at
  `media-storage-listing`; `anc media pull` exited 0 with the asset written
  through the symlink), then passed with the fix restored.
- Hand-written LOC: `bin/anc.mjs` 961, `scripts/media-client.ts` 726,
  `scripts/media-pull.ts` 399, `scripts/media-cli.ts` 311,
  `scripts/media-preparation.ts` 93, `scripts/publish-media.ts` 151,
  `scripts/config-validators.ts` 582; every changed source file stays below
  1,000.
- Non-Pagefind CSS is untouched and the 40 KB gzip gate
  (`tests/built-output.test.ts`) passed; `git ls-files --eol` reports `i/lf`
  for the changed files.

## SOTA review fix record (Stage 4)

An independent SOTA review of `1cc6343..66bcecf` returned `REQUEST_CHANGES`
with 0 P0, 2 P1, 3 P2, and 3 P3 findings against the pull scanner, the media
CLI, and the check request core. All eight are fixed in one follow-up commit;
the module split and every documented command output shape are unchanged, and
no dependency, schema, or configuration key was added.

1. **P1 — pull walked hidden directories and `dist/`, and accepted an
   `--assets-dir` the later build cannot publish.**
   `markdownFiles` now skips every dot-directory, `node_modules`, and `dist`,
   which matches `discover()` plus its default output directory; `pullMedia`
   refuses an empty, `.`-relative, hidden, or `node_modules` destination
   segment before reading a note. Regression test: notes under `.obsidian/`,
   `.vscode/`, `dist/`, and `node_modules/` keep their hosted URLs while a
   visible note is rewritten, and `--assets-dir .assets`, `.`, and
   `node_modules` each exit 1 with `media-pull-target`.
2. **P1 — the fence scanner misread CommonMark.** A line that begins with
   three backticks and carries another backtick later is an inline code span,
   not a fence (CommonMark §4.5), so it now falls through to the image
   scanner; a fence opened under a blockquote also ends when a line drops
   below the fence's quote depth (§5.1), and closing fences must match that
   depth. Regression test: a paragraph opening with a backtick code span no
   longer hides the hosted image after it, and a quoted fence hides only the
   quoted image, not the unquoted one after the blockquote.
3. **P2 — a multi-note corpus was rewritten incrementally.** `pullMedia` now
   scans and downloads every unique asset and verifies each SHA-256 before it
   writes any collected note rewrite. Regression test: `a.md` holds a valid
   asset and `b.md` a `404`; the pull throws `media-pull-unreachable` and
   `a.md` stays byte-identical.
4. **P2 — `--` positional arguments were ignored, and a malformed numeric XML
   entity threw an uncaught `RangeError`.** `media check` and `media pull`
   refuse arguments after `--` with `unknown-option`; `decodeXmlText` rejects
   a numeric character reference outside `0..0x10FFFF` and leaves the text
   for the canonical-key check to refuse as `media-storage-listing`.
   Regression tests: both commands exit 1 on `-- extra`, and a listing key
   carrying an out-of-range entity exits 1 at `media-storage-listing` with no
   `RangeError`.
5. **P2 — pull did not retry transient failures, wrote assets in place, and
   could create an NTFS alternate data stream.** Downloads now retry
   `408/425/429/500/502/503/504` under the shared attempt budget, staged bytes
   land in a sibling `.pull-*.part` file renamed into place and removed on
   failure, and a name carrying `<>:"|?*`, a control character, or a trailing
   dot or space is refused as `media-pull-target` before any download.
   Regression tests: a `503` followed by `200` pulls once with two attempts,
   and `notes%3A1.webp` is refused with zero requests and no assets
   directory.
6. **P3 — `preflightMedia` accepted a `5xx` public root.** A `5xx` on
   `public_base_url/` is now `media-public-unreachable`, while `2xx`, `403`,
   and `404` bucket roots stay accepted for an empty bucket. Regression test:
   an empty bucket with a `502` root exits 1 naming the server error.
7. **P3 — `storageObjectUrl` omitted `/` before a virtual-hosted query.** The
   root is now `${objectPath || '/'}`, and the unit assertion pins
   `https://<bucket>.<host>/?list-type=2…`.
8. **P3 — virtual-hosted addressing had no end-to-end gate.** `R2Fake` now
   routes and records by the `Host` header, and `PublicAction` can answer a
   status. A new round-trip publishes, reads back, and lists over
   `http://my-images.localhost:<port>` through signed requests; a test-only
   resolver seam maps that name to loopback so the socket stays real. The test
   asserts the `PUT`, the signed object `GET`, and the `ListObjectsV2` request
   all carry the virtual host and a `Credential=` authorization.

The earlier known limits stand: the scanner does not model 4-space indented
code blocks, and a hosted URL inside raw-HTML `<img src>` or `<a href>` is
rewritten like any other text match.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, on a
committed snapshot of the worktree.

- `pnpm run verify`: **113 files / 1,548 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 302 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 303 files; the published
  build wrote `search index ok: 10 pages indexed`, `output inventory ok: 60
  files`, `secret scan ok: 60 files, 0 findings` and
  `residue scan ok: 40 files, 0 findings`.
- `pnpm run build:fixture`: **113 files / 1,581 passed / 5 skipped**, exit 0.
  The fixture build reported `search index ok: 56 pages indexed`,
  `output inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings`
  and `fixture build ok`, then restored the published build (10 pages, 60
  files, residue 40 files / 0 findings).
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`. The
  packaged `anc media upload`, `check`, `pull`, dry run, and the offline build
  after the pull all ran from the installed tarball.
- Focused gate: `tests/media-dual-model.test.ts` **20 tests** passed, up from
  10 before this stage.
- Negative controls: the nine new or changed focused tests failed against the
  pre-fix modules on the same snapshot (hidden-directory scan, both fence
  cases, corpus atomicity, transient retry, portable name, `--` arguments,
  malformed entity, `5xx` public root, and the virtual-root URL assertion),
  then passed with the fix restored.
- Hand-written LOC: `bin/anc.mjs` 961, `scripts/media-client.ts` 746,
  `scripts/media-pull.ts` 524, `scripts/media-cli.ts` 317,
  `scripts/media-preparation.ts` 93, `scripts/publish-media.ts` 151,
  `scripts/config-validators.ts` 582; every changed source file stays below
  1,000.
- Non-Pagefind CSS is untouched and the 40 KB gzip gate
  (`tests/built-output.test.ts`) passed; `git ls-files --eol` reports `i/lf`
  and `w/lf` for the changed files.

## Completion record (Stage 5)

Archived 2026-12-09 after a final Linux ext4 gate run of the committed tree.
The patch also passed an independent read-only SOTA review with
`VERDICT: APPROVE` and no P0/P1/P2 finding before the run; the automation
result lives on the pull request, so this record carries no live run
identifier.

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, on a
committed snapshot of the archived tree:

- `pnpm run verify`: **113 files / 1,548 passed / 38 skipped**, exit 0.
- `pnpm run build:fixture`: **113 files / 1,581 passed / 5 skipped**, exit 0.
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, with the packaged `anc media upload`,
  `check`, `pull`, dry run, and the offline build after a pull all green.
- Non-Pagefind CSS: **13,492 B gzip** across 11 built sheets, measured over
  `dist/`, below the 40 KB budget (this goal adds no stylesheet).
- No host path, username, or live CI/Codex run identifier appears in this
  record; `git ls-files --eol` reports `i/lf` for the changed files.

## PR review fix record (Stage 5b)

Codex's review of PR #84 at `37c41f3` raised two P2 findings in `anc media
pull`; both are fixed here without changing the CLI surface or the design's
other guarantees.

- **A code span that crosses a line ending was not protected.** `codeRanges`
  scanned each line alone, so a CommonMark code span whose closing backtick sat
  on the next line did not hide the hosted URL between them: pull downloaded
  and rewrote the example, and an unreachable example URL aborted the whole
  pull. Protected ranges now come from the same `satteri` parse the build uses
  (`codeSourceRanges`), so a span that crosses a line ending, a blockquoted
  fence, a fence whose info string carries a backtick, and indented code are
  all excluded, and an unmatched backtick never reaches the next paragraph.
- **The origin URL was matched as an unanchored substring.** A third-party
  proxy URL such as
  `![Proxy](https://proxy.example/image?url=https://media.example/_assets/<sha256>-pic.webp)`
  was downloaded and half-rewritten into a broken relative path. A hosted URL
  now counts only as a whole Markdown destination — the inline destination of a
  link or image, or a reference definition's destination, optionally
  `<>`-wrapped, starting right after `](` or `]:` and ending at whitespace,
  `)`, `>`, or the line end. A proxied URL and a destination with trailing
  query garbage stay byte-identical and are never requested.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, on a
committed snapshot of the final tree.

- `pnpm run verify`: **113 files / 1,550 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors; `astro check` reported 0 errors,
  0 warnings and 2 hints over 303 files; the published build wrote
  `search index ok: 10 pages indexed`, `output inventory ok: 60 files`,
  `secret scan ok: 60 files, 0 findings` and
  `residue scan ok: 40 files, 0 findings`.
- `pnpm run build:fixture`: **113 files / 1,583 passed / 5 skipped**, exit 0.
  The fixture build wrote `search index ok: 56 pages indexed`,
  `output inventory ok: 146 files`, `secret scan ok: 146 files, 0 findings`
  and `fixture build ok`, then restored the published build.
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, tarball `wxxb789-anc-0.0.5.tgz`.
- Focused gate: `tests/media-dual-model.test.ts` **22 tests** passed, up from
  20 before this fix.
- Negative controls: both new focused tests failed against the unmodified
  `37c41f3` `scripts/media-pull.ts` on the same snapshot — the multi-line code
  span aborted the pull with `media-pull-unreachable`, and the proxy note
  produced the wrong reference count — then passed with the fix restored.
- Hand-written LOC: `scripts/media-pull.ts` 468; every changed source file
  stays below 1,000.
- Non-Pagefind CSS is untouched and the 40 KB gzip gate
  (`tests/built-output.test.ts`) passed; `git ls-files --eol` reports `i/lf`
  and `w/lf` for the changed files.
