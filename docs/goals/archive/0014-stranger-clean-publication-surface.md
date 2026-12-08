# 0014 — Stranger-clean publication and privacy surface

Status: completed 2026-12-08. Created: 2026-12-08. Source: 2026-12-08 architecture
review of `v0.0.5` (§2 P0-3, P1-3, P2-1, P2-2, §1.3).

## Purpose and advance

`anc` is a general-purpose publisher for a stranger's Markdown repository,
governed by [`docs/core-design/README.md`](../../core-design/README.md) and
[`AGENTS.md`](../../../AGENTS.md). Five gaps still expose a stranger or their
readers to rough edges on day one:

1. **Author-specific residue false positive.** `src/lib/schema.ts` and
   `scripts/scan-residue.ts` hardcode the legacy `msw/` path marker, so a note
   that discusses Mock Service Worker (`msw/node`, `msw/browser`) — even inside
   a fenced code block — fails the build with no override.
2. **Passthrough raster metadata exposure.** When a referenced JPEG, PNG,
   WebP, or AVIF is published unchanged, its camera EXIF, GPS, XMP, and IPTC
   metadata reaches the public `/_assets/` bytes. "Passthrough" chooses the
   container, not the author's privacy.
3. **Non-localized fixed prose routes.** `/about/` and `/privacy/` always render
   English prose with `lang="en"`, even when `publish.config.yaml` sets
   `language: zh-CN`, and `RESERVED_SLUGS` prevents an author from replacing
   them.
4. **Wide Markdown tables overflow at 320 px.** Unlike code fences, diagrams,
   display math, and the graph's table, an authored table has no focusable
   horizontal scroll container.
5. **Documentation and comment drift.** Core-design status text, the goals
   index, adoption/README configuration inventories, and stale "unwired"
   comments contradict shipped `0.0.5` behavior; the scanner still carries
   generic FTS5 recovery code with no current consumer; and `public/_headers`
   omits immutable caching that the design doc already claims for
   content-addressed `/_assets/*` and hashed `/wasm/*`.

This goal makes a stranger's default build clean of author-specific rules, safe
against accidental EXIF/GPS leakage on published images, readable on 320 px
viewports for wide tables, localized on `/about/` and `/privacy/`, and
accurately described by the repository's own docs.

## Prerequisite

None. Builds on the shipped `0.0.5` baseline (`0002`–`0013` completed). Owner
approved this goal and successors `0015`–`0017` on 2026-12-08.

## Material scope and constraints

- Governed by [`docs/core-design/README.md`](../../core-design/README.md),
  [`docs/core-design/content-semantics.md`](../../core-design/content-semantics.md),
  [`docs/core-design/media-pipeline.md`](../../core-design/media-pipeline.md), and
  [`docs/core-design/build-and-runtime.md`](../../core-design/build-and-runtime.md);
  update the owning sections in the same change.
- Removing hardcoded `msw/` must not weaken `scan-residue.ts` coverage of
  absolute local paths, home-directory paths, unsafe URL schemes, non-image
  `data:` URLs, unresolved prose wikilinks, or `sourceMappingURL`. No optional
  custom-marker configuration is added in this goal: the shipped rule set is
  general, and a per-author marker list has no current consumer.
- Published raster assets in `/_assets/` must strip camera/location metadata
  (`EXIF`, `GPS`, `XMP`, `IPTC`) while preserving displayed pixel orientation,
  sRGB/ICC color fidelity, and animation frames, or fail closed if a container
  cannot be safely sanitized. A container rewrite that removes metadata without
  re-encoding pixels is preferred; orientation that lives only in EXIF is baked
  into pixels rather than retained as metadata.
- Wide authored tables get a keyboard-focusable scroll container
  (`div.table-scroll[tabindex="0"]`), and the gate that records the known
  overflow exemption must be deleted in the same change.
- `/about/` and `/privacy/` render Simplified Chinese prose with
  `<html lang="zh-CN">` when the configured site language is `zh-CN` (or another
  Chinese tag); English and unconfigured builds keep English.
- Keep `style-src 'self'` and `script-src 'self' 'wasm-unsafe-eval'` unchanged.
  Keep workspace hygiene: no temporary directories inside the repository.

## Done when

1. A foreign notes repository containing `import { setupServer } from
   'msw/node'` in prose and in a fenced code block builds cleanly through
   `bin/anc.mjs build --release` and passes residue and secret scans. The
   scanned build's own output contains the words as author content, proving the
   rule is gone rather than the note being dropped.
2. A referenced JPEG, PNG, WebP, and AVIF carrying synthetic EXIF GPS
   coordinates and author XMP tags — including a JPEG and PNG whose WebP
   candidate is larger than the source — publishes under `/_assets/<sha256>-<name>`
   with zero surviving GPS/EXIF/XMP marker bytes, verified by automated test
   with a pre-strip positive control. Pixel orientation and visible color are
   preserved; animations keep their frame count and timing.
3. A published note containing a wide multi-column Markdown table exhibits zero
   page-level horizontal overflow at a `320px` viewport in real Chromium and
   exposes a keyboard-focusable scroll container. The two existing
   `KNOWN_OVERFLOW` exemptions in `tests/rendered-page.test.ts` are removed
   because the defect no longer exists.
4. A site configured with `language: zh-CN` serves `/about/` and `/privacy/` in
   Simplified Chinese with `<html lang="zh-CN">` (while `language: en` or
   unconfigured keeps English), verified in the built HTML and translation
   gates.
5. `docs/core-design/` (`architecture.md`, `build-and-runtime.md`,
   `media-pipeline.md`, `verification-and-evolution.md`), `docs/goals/README.md`,
   `docs/adoption.md`, `README.md`, `README_zh-cn.md`, `docs/agent-reference.md`,
   `bin/anc.mjs`, `scripts/load-config.ts`, and `public/_headers` are reconciled
   with live `0.0.5`+ code. Generic FTS5 recovery deadweight is removed from
   `scripts/snapshot-rows.ts` with its tests updated; content-addressed
   `/_assets/*` and hashed `/wasm/*` are immutable, `/data/` keeps its
   documented revalidation policy.
6. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
   pass on the final tree. End with a report pairing each item above with its
   command and test evidence.

## Completion record

Implementation PR [#74](https://github.com/wxxb789/anc/pull/74), reviewed head
`f12c561` (code at `903af79`; the two later commits are archive evidence only),
squash-merged into `main`.

Implemented and verified on Linux x64 (WSL Ubuntu 24.04, Node 24.18.1, pnpm
11.18.0, Gitleaks 8.30.1) on 2026-12-08.

**Done-when 1 — the stranger's `msw/` content publishes.**
`tests/stranger-surface.test.ts` builds a committed foreign notes repository
through `bin/anc.mjs build --release`. The corpus contains `import { setupServer }
from 'msw/node'` in prose and in a `js` fence. The build exits 0, prints
`residue scan ok` (0 findings) and `secret scan ok` (0 findings), and
`/notes/msw/index.html` contains both the prose sentence and the fenced import —
the note was published, not withheld or stripped. The schema rule and scanner
rule were deleted together; every general rule (`javascript:`, `file://`,
absolute and home paths, non-image `data:`, `sourceMappingURL`, unresolved prose
`[[`) remains in `tests/verify.test.ts` and `tests/content-contract.test.ts`.

**Done-when 2 — no metadata survives a passthrough image.**
`tests/media-metadata.test.ts` strips synthetic EXIF and XMP markers from a
64×64 JPEG whose WebP candidate is 2,180 vs 1,276 source bytes (so the container
is retained), a 16-bit PNG (passthrough by depth), a WebP, and an AVIF. Every
row asserts the marker is present in the source first, then absent from the
emitted bytes; sharp's metadata read reports no EXIF/XMP/orientation, and
dimensions are unchanged. The release build in
`tests/stranger-surface.test.ts` repeats the assertion over all four
`dist/_assets/<sha256>-<name>` files and checks each name hashes its own bytes.
An animated WebP with EXIF orientation 6 is refused (`corrupt`) rather than
published unrotated; orientation 1 keeps frame count, delays, and loop count.
The container walker re-encodes an oriented still in its own container (16-bit
PNGs stay 16-bit) and keeps ICC colour profiles.

**Done-when 3 — wide tables at 320 px.** `src/lib/markdown.ts` wraps every
rendered `<table>` in `div.table-scroll[tabindex="0"]`; `global.css` gives it
`overflow-x: auto`. The two `KNOWN_OVERFLOW` entries in
`tests/rendered-page.test.ts` were deleted, not narrowed, so the page-level
overflow gate now covers both fixture routes. A new browser gate asserts the
wrapper is present, focusable, actually scrolls on the wide-table route, and
the document stays within the 320 px viewport. Executed by
`pnpm run build:fixture` (the published one-note corpus has no wide table).

**Done-when 4 — localized fixed routes.** `/about/` and `/privacy/` resolve
their prose from `src/lib/fixed-pages.ts` by the configured site language.
`tests/translations.test.ts` checks `zh`, `zh-CN`, `zh-cn`, `zh-Hans-CN`, and
`zho` select Chinese while `en`, `en-GB`, `fr`, and `de-AT` keep English, and
that the two locales have the same block shape.
`tests/stranger-surface.test.ts` builds once unconfigured (English
`<html lang="en">`) and once with `language: zh-CN` (Chinese prose,
`<html lang="zh-CN">` on both routes).

**Done-when 5 — drift, deadweight, and cache policy.** `architecture.md`,
`build-and-runtime.md`, `media-pipeline.md`, `verification-and-evolution.md`,
`docs/goals/README.md`, `docs/adoption.md`, `README.md`, `README_zh-cn.md`,
`docs/agent-reference.md`, `bin/anc.mjs`, and `scripts/load-config.ts` were
updated to shipped `0.0.5`+ behavior (goals 0009–0014, five config keys,
`binding.json` + `vite.define` instead of a generated module, orientation and
metadata rules). The FTS5 vocabulary/orphan pass was removed from
`scripts/snapshot-rows.ts`; a virtual table yielding rows and no text is still
reported unreadable. `public/_headers` grants immutable caching to `/_astro/*`,
`/_assets/*`, and `/wasm/sqlite3.*.wasm`; `/data/` still revalidates
deliberately, asserted by `tests/host-snapshot-policy.test.ts`. The CSP is
byte-identical: `style-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`.

**Done-when 6 — gates.** Linux x64 (WSL Ubuntu 24.04), final tree:

- `pnpm run verify` — exit 0; lint 0 warnings, `astro check` 0 errors, locked
  build with inventory/secret/residue scans; 107 test files, **1,412 passed,
  36 skipped**.
- `pnpm run build:fixture` — exit 0; 32-note corpus; 107 test files, **1,444
  passed, 4 skipped**, including the 320 px wide-table browser gate.
- `pnpm run smoke:tarball` — exit 0; tarball `wxxb789-anc-0.0.5.tgz`, 2
  published notes, 2 withheld notes, 8 images.

A Windows-host run surfaces pre-existing platform assumptions in unrelated
gates (fontconfig fixtures, path-separator assertions, a `?` filename); this
goal's own gates pass on the supported Linux host. The one Windows-specific skip
added is the `?` filename row in `tests/media-pipeline.test.ts`, guarded and
still executed on Linux.

**Disclosed limits.** sharp's libwebp/libheif writers discard `xmp` in test
fixtures, so the XMP marker is asserted on JPEG and PNG; WebP and AVIF prove the
EXIF channel, and the strip implementation removes XMP chunks/items there too.
The AVIF method-1 `idat` extent path zeroes extents before the meta rewrite, but
no fixture places metadata in `meta/idat`; that branch is covered by
construction rather than by an executed fixture.
