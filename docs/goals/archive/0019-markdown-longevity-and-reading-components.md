# 0019 — Markdown longevity and the reading components

Status: completed 2026-12-09. Created: 2026-12-09. Source: the `v0.0.5` reading
experience review, which asked for richer reading surfaces that do not turn a
note into a framework artifact.

## Purpose and advance

ANC's first promise is that a note stays a Markdown file. A reader should be
able to open the same repository in a text editor, on GitHub, or in Obsidian and
still see the author's writing, not a dialect only ANC can read. The current
renderer already keeps code, math, diagrams, figures and tables as build-time
HTML with no runtime dependency, but four reading surfaces are missing:
collapsible callouts, a full-size image view, table reading controls, and a
timeline. Math is also limited to formulas written as TeX; chemistry notation
(`mhchem`) and a formula card with a title, a label and a copyable source are
not available.

This goal adds those surfaces under one constitution: **only GFM, Obsidian
callouts, and standard fenced code blocks**. A construct that ANC renders must
also be readable as plain text, on GitHub, and in Obsidian if ANC stops being
maintained. No shortcodes, no MDX, no component imports in a note.

## Prerequisite

None. 0016 (build-time MathML) and 0017 (theme presets) are the baseline this
work extends; both completed on 2026-12-08.

## Material scope and constraints

- Governed by [`docs/core-design/README.md`](../../core-design/README.md),
  [`architecture.md`](../../core-design/architecture.md) and
  [`content-semantics.md`](../../core-design/content-semantics.md). The
  Markdown Longevity and Built-in Components Constitution is recorded there.
- `style-src 'self'` and `script-src 'self' 'wasm-unsafe-eval'` stay unchanged.
  No inline `<style>`, no inline `<script>`, no `style="…"` attribute, and no
  `element.style.*` mutation anywhere in rendered HTML or client code.
- Zero webfonts: `local()` sources only; the existing Temml font handling is
  unchanged.
- Build-time rendering first, a readable JavaScript-disabled path for every
  construct, and capability-gated client enhancement. A note page links a
  feature stylesheet or loads a feature module only when its own body carries
  that construct; the feature module and sheet are zero network bytes on a page
  that has none.
- Total non-Pagefind initial CSS stays under 40 KB gzip, measured over every
  built stylesheet.
- No SQLite schema change, no `SNAPSHOT_USER_VERSION` change, and no new public
  structured artifact. No new runtime service, Web Worker, or dependency.
- Bilingual chrome (`en`, `zh-CN`): every control label lives in
  `src/lib/translations.ts` and reaches client code through build-time
  `data-*` attributes, so no client module carries a locale table.
- Every hand-written `.ts` file stays at or below 1,000 LOC. New behavior lives
  in deep modules (`table-data.ts`, `timeline.ts`) and per-feature stylesheets.

## Observable pass condition

With `pnpm run verify`, `pnpm run build:fixture` and `pnpm run smoke:tarball`
green, and one fresh build of a corpus containing every construct:

1. `> [!note]- Title` renders a closed native `<details class="callout
   callout-note" data-callout="note">` with a non-empty `<summary
   class="callout-title">`; `+` renders it open; a marker with no `-`/`+`
   remains the existing `<blockquote>`. With scripting disabled both types are
   operable, and print reveals a collapsed body.
2. A standalone described image is marked and opens a native `<dialog>` by
   click or Enter/Space, with its caption or alt text, a close control, Escape
   and backdrop close, focus restoration, and `beforeprint` close. A linked
   image, an inline image, an `alt=""` image and a table-cell image are not
   marked. An external `https:` image is marked too.
3. ` ```csv ` and ` ```tsv ` render semantic tables with quoted commas, escaped
   quotes, embedded newlines, CRLF and ragged rows handled deterministically;
   malformed input fails the build. On a page with a table, a capability-gated
   module adds expand, sort and filter controls; expanding moves the real
   `<table>` node into a native `<dialog>` over a placeholder, and every close
   path restores that same node. With scripting disabled the table is an
   ordinary focusable scroll region.
4. ` ```timeline ` renders `<ol class="vertical-timeline">` from either structured
   YAML items or `- date: title` pairs, with `<time datetime>`, a title, an
   optional body and an optional tag; it is styled by theme tokens and needs
   no script.
5. `mhchem` renders `\ce{…}` and `\pu{…}` as sanitized, inline-style-free
   MathML; ` ```math ` and ` ```chem ` render formula cards with an optional
   title and label, build-time MathML excluded from the search index, and a
   copy-TeX control available only when scripting runs.
6. A page with none of these constructs requests no feature stylesheet and no
   feature module, emits no `style` attribute, and produces zero CSP
   violations in Chromium. Every built stylesheet together stays under 40 KB
   gzip.

## Judging artifact

The artifact is the generated site, not the renderer's source: `dist/` from a
corpus carrying all six constructs, served with the shipped `public/_headers`
policy, inspected in real Chromium. The by-hand checks are the unit and browser
suites added by this goal; the machine checks are the existing gates
`pnpm run verify`, `pnpm run build:fixture`, `pnpm run smoke:tarball`,
`scripts/verify-output-inventory.ts`, `scripts/scan-residue.ts` and
`scripts/scan-secrets.ts`.

## Failure control

Each capability has a control that fails when the property is removed:

- The callout control compares `details[open]` before and after a click and
  reads the computed `::details-content` visibility under
  `emulateMedia({ media: 'print' })`.
- The image control asserts the marked set exactly, then exercises click,
  Enter, Space, Escape, backdrop and `beforeprint`, and restores focus to the
  trigger; a click on the viewer's own padding must not dismiss it, and an
  image whose scheme the sanitizer strips must not opt the page in.
- The table control compares the `<table>` element identity across the move,
  verifies `aria-sort` on all three states, reads the filtered row count and
  the status sentence, requires the placeholder to disappear on restore, and
  keeps the header's inline `<code>`/`<strong>` inside the sort button. A real
  backdrop click dismisses the reader while a click inside its own box does
  not, and a header-only table gains no controls and no `<dialog>`.
- The timeline control counts items, requires at least two distinct theme
  border colours across the seven presets, and rejects duplicate aliases,
  non-scalar fields and impossible calendar dates.
- The sanitizer control feeds raw HTML: an arbitrary `role="alert"`, a
  5,000-character `aria-label`, an invalid `data-callout`, an orphan
  `<summary>`, and formula attributes on a non-formula `<figure>` must not
  reach the page as authored.
- The residue control renders a `math` and a `chem` card whose TeX contains
  `[[` and requires zero findings, then requires a finding for prose `[[`, a
  `javascript:` attribute, and the same attribute on a non-formula figure.
- The formula control reads the copied clipboard value against the card's
  `data-formula-tex`, and asserts every MathML root carries
  `data-pagefind-ignore` and no `style` attribute.
- The chemistry matrix renders the four named forms plus an isotope and rejects
  any `style` or literal colour attribute.
- The budget control sums gzip bytes over every non-Pagefind built stylesheet
  and fails at 40 KB.
- The zero-byte control records every request on a plain note and rejects any
  path naming a feature sheet or module.

## Out of scope

- Client-side Markdown rendering, a syntax-highlight editor, or a live preview.
- New callout kinds, icon sets, or colour-per-kind vocabulary.
- MDX, shortcodes, custom containers, or any note-level import of a component.
- A table column/row span editor, clipboard export of tables, or sticky
  headers beyond the dialog's own toolbar.
- Server-side search, an image CDN, or a database column for any new component.
- A new theme, a new math engine, or a change to Mermaid rendering.
- Preserving pre-0.1.0 markup shapes for fenced math; the renderer is
  pre-release and the card is the clean target.

## Evidence plan

1. Unit gates in `tests/reading-components.test.ts` over authored Markdown
   fixtures: callouts, CSV/TSV parsing and malformed input, timeline parsing,
   formula cards, the mhchem corpus, image-zoom eligibility, raw-HTML
   sanitizer negatives, and the residue scan over formula cards.
2. A real-Chromium gate in `tests/reading-components-browser.test.ts` over one
   generated corpus: CSP violations, native disclosures and print, image
   dialog behavior, table move/sort/filter/restore, timeline and formula theme
   tokens, clipboard, the JavaScript-disabled reading path, `zh-CN` control
   labels, header formatting and column alignment in the expanded reader,
   request accounting for a plain note, and the gzip CSS budget.
3. The repository gates: `pnpm run verify` (lint, check, locked build with
   secret scan, full suite), `pnpm run build:fixture`, and
   `pnpm run smoke:tarball`.
4. Record the exact counts, CSS bytes, and any skipped test in this file.

## Mergeable alone

This is one independently reviewable patch. It adds no schema, no public
artifact, no runtime service, and no dependency; it changes the Markdown
renderer, its sanitizer, the note page's conditional assets, the theme-token
stylesheets, the two locale tables, and the tests and docs that describe them.
It can be merged without a successor and without a release.

## Done when

1. The constitution is recorded in `architecture.md` and
   `content-semantics.md`, and this goal is listed in the active goal index.
2. Collapsible callouts render native `<details>`/`<summary>` markup, print
   their body, and keep plain callouts unchanged.
3. The capability-gated image dialog is exercised in Chromium for local and
   external images, keyboard, backdrop, `beforeprint`, focus restoration and
   every exclusion.
4. `csv`/`tsv` fences parse RFC 4180 data, render focusable semantic tables,
   and gain a capability-gated expand/sort/filter reader that moves the real
   table node and restores it.
5. `timeline` fences render a theme-token ordered list with no script.
6. `mhchem` is wired into the build-time renderer, formula cards render, and
   copy-TeX works only when scripting runs.
7. Every built stylesheet together is under 40 KB gzip; a page with no
   component requests no feature asset and emits no inline style.
8. `pnpm run verify`, `pnpm run build:fixture` and `pnpm run smoke:tarball`
   pass, and this file records their counts.

## Completion record

Implementation: branch `wxxb789/anc-0019`.

### What changed

- `src/lib/table-data.ts` — RFC 4180 CSV/TSV parser and semantic table
  builder; quoted delimiters, escaped quotes, embedded newlines, CRLF, ragged
  padding, fail-closed quoting, and an all-empty block kept as an ordinary
  code block.
- `src/lib/timeline.ts` — YAML-sequence timeline parser (structured or
  `date: title` items) and ordered-list builder.
- `src/lib/markdown-plugins.ts` — collapsible callout marker,
  `csv`/`tsv`/`timeline` fence handling, formula cards for `math`/`chem`,
  table regions, and the zoom eligibility scan.
- `src/lib/markdown-sanitize.ts` — the closed allowlist for
  `details`/`summary`, formula-card and timeline classes, and table region
  attributes.
- `src/lib/math.ts`, `src/lib/math-output.ts`, `src/styles/math.css` —
  mhchem registration and the prescript classes its isotope output needs.
- `src/lib/translations.ts` — bilingual labels for the image viewer, table
  controls, formula copy, callout defaults and table region names.
- `src/pages/notes/[slug].astro`, `src/layouts/Layout.astro` — conditional
  stylesheets and capability-gated feature modules.
- `src/scripts/image-zoom.ts`, `src/scripts/table-enhance.ts`,
  `src/scripts/formula-copy.ts` — client enhancements with no locale table and
  no inline style; only a click outside the image viewer dismisses it, and a
  header-only table is left unenhanced.
- `src/styles/zoom.css`, `src/styles/table.css`, `src/styles/timeline.css`,
  `src/styles/formula.css`, `src/styles/global.css` — token-based component
  styles and print rules.
- `tests/reading-components.test.ts`,
  `tests/reading-components-browser.test.ts` — the gates described below.

### Verification

Linux x64 (WSL Ubuntu 24.04 on ext4), Node v24.18.1, pnpm 11.18.0, Gitleaks
8.30.1.

- `pnpm run verify`: **110 files / 1,481 passed / 38 skipped**, exit 0.
  `oxlint` reported 0 warnings and 0 errors over 287 files; `astro check`
  reported 0 errors, 0 warnings and 2 hints over 288 files; the published build
  wrote `search index ok: 10 pages indexed`, `output inventory ok: 57 files`,
  `secret scan ok: 57 files, 0 findings` and `residue scan ok: 37 files, 0
  findings`.
- `pnpm run build:fixture`: **110 files / 1,514 passed / 5 skipped**, exit 0.
  The 32-note fixture build reported `search index ok: 56 pages indexed`,
  `output inventory ok: 143 files`, `secret scan ok: 143 files, 0 findings`
  and `fixture build ok`; the published build was then restored (10 pages, 57
  files, `residue scan ok: 37 files, 0 findings`).
- `pnpm run smoke:tarball`: passed — `tarball adoption smoke ok: 2 published
  notes, 2 withheld notes, 8 images`, `wxxb789-anc-0.0.5.tgz`.

The first ext4 run exposed two facts this record keeps: the `anc-timeline`
classes put this project's name into an emitted stylesheet, and a verification
copy without `.git` cannot serve `git ls-files` or `rev-parse`. The classes are
now `vertical-timeline*`, so `tests/site-identity.test.ts` passes in both
directions — the foreign corpus build carries no delimited occurrence of the
project's name, and the configured build carries none either — and the
verification tree is a committed Git repository, so
`tests/markdown-links.test.ts` and `tests/benchmark-snapshot.test.ts` run
against real tracked files.

### CSS budget

Measured with `gzipSync` over every `dist/_astro/*.css` file from that build
(Pagefind's own stylesheets are not part of the non-Pagefind budget):

| Sheet | Gzip bytes |
| --- | --- |
| `Layout.*.css` (global) | 6,879 |
| `code.*.css` | 475 |
| `diagram.*.css` | 558 |
| `graph.*.css` | 706 |
| `math.*.css` | 1,713 |
| `zoom.*.css` | 422 |
| `table.*.css` | 699 |
| `timeline.*.css` | 398 |
| `formula.*.css` | 398 |
| **Total** | **12,248** |

The four feature sheets add 1,917 B gzip in total and are linked only by a note
that carries their construct. The browser gate sums the same population over
the component corpus and fails at 40 KB; the measured total is 30% of the
budget.

### Limitations

- The print reveal uses the standardized `::details-content` pseudo-element,
  honoured by Chromium. An engine that does not support it keeps a closed
  native disclosure closed on paper, because CSS cannot otherwise force a
  `<details>` open.
- The table dialog restores focus and nodes through the native `close` event,
  which fires as a task after `close()`. Tests wait for restoration rather than
  for the `open` flag.
- The zoom eligibility rule is implemented twice by necessity — once over HAST
  at build time to decide whether a page opts in, once over the DOM to mark the
  actual images. The build half calls the sanitizer's own
  `imageSourceSurvivesPolicy`, so the scheme decision has one owner; the
  browser gate covers the runtime half and the unit gate the build half.
