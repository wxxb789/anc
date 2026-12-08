# 0017 — Selectable built-in themes with a publisher default and WCAG 2.2 AA parity

Status: completed 2026-12-08. Created: 2026-12-08. Source: 2026-12-08 architecture review of
`v0.0.5` (§3). Owner approved on 2026-12-08: ship the curated built-in roster
of seven presets — `garden` (default), `songban`, `cyanotype`, `zettel`,
`marginalia`, `instrument`, and `interchange` — with orthogonal
`data-theme` / `data-scheme`, a `publish.config.yaml` `theme:` key, and a
reader-facing theme selector.

## Purpose and advance

Today `anc` ships a single visual palette and uses `data-theme="light|dark"` on
`<html>` to mean light/dark polarity. Publishers adopting `anc` for different
kinds of writing — technical notes, long-form bilingual/CJK essays, archival
notes, or high-contrast reading — cannot choose a site theme, and readers cannot
switch aesthetic themes without conflating theme identity with the operating
system's color-scheme preference.

This goal introduces a zero-FOUC, CSP-strict multi-theme seam by separating
**theme preset** (`data-theme="<id>"`) from **color-scheme polarity**
(`data-scheme="light|dark|system"`), shipping the curated built-in presets
(each defining both light and dark token palettes plus typography/radius
tokens), wiring the publisher default through `publish.config.yaml`, and adding
an accessible reader control whose labels the build translates — no client-side
locale table.

The roster, in the owner's order:

| Preset | Direction |
| --- | --- |
| `garden` (default) | Current warm paper and forest-green palette |
| `songban` | Editorial serif prose with a Songti/CJK serif stack |
| `cyanotype` | Cool blueprint blue with technical contrast |
| `zettel` | Compact index-card rhythm for atomic notes |
| `marginalia` | Book-margin composition with a narrow measure |
| `instrument` | Dense monospace-adjacent UI for tool-like notes |
| `interchange` | Neutral, high-legibility interchange palette |

## Prerequisite

`0014` recommended first so the localization and documentation baseline is
settled, though technically independent.

## Material scope and constraints

- Governed by [`docs/core-design/README.md`](../../core-design/README.md) and
  requirements §§16–17. No external theme packages, runtime CSS fetches, inline
  `<style>` tags, or arbitrary user CSS injection. `style-src 'self'` and
  `font-src 'self'` remain strict, and initial total CSS stays within the 40 KB
  gzip budget (`tests/built-output.test.ts`).
- `publish.config.yaml` accepts `theme: <preset-id>` from the closed roster,
  refuses unknown values and YAML eaten tags under `load-config.ts`'s disclosure
  rule, and defaults to `garden` when unset. `<html data-theme="<preset-id>">`
  is rendered at build time so JavaScript-disabled readers receive the
  publisher's chosen theme.
- `data-scheme` is absent while following `prefers-color-scheme`, and set to
  `light` or `dark` only when the reader overrides it. `theme-init.js` applies
  the stored preset and scheme before first paint with zero FOUC and zero
  console/CSP errors.
- The reader selector is a build-rendered control (native `<select>` or an
  equivalent accessible menu) inside `.site-nav`, labelled in the document's
  locale by Astro. Client JavaScript carries preset IDs, never locale strings.
- Every preset is a pure token block in one same-origin stylesheet; switching
  costs zero network requests. No preset may override component structure or
  bypass `code.css`, `diagram.css`, or `graph.css` token consumption.
- No backward-compatibility obligation for the pre-0.1.0 `localStorage` keys:
  update `theme-init.js`, `preferences.ts`, `Layout.astro`, `translations.ts`
  (`en` and `zh-CN`), the CSP-facing no-inline-style tests, and
  `tests/design-tokens.test.ts` together.

## Done when

1. `publish.config.yaml` accepts `theme: <preset-id>` and emits the matching
   `<html data-theme>` in every built page; an unknown value fails with a
   disclosure-checked error naming the closed roster (not the user's file
   contents); no configuration keeps `garden`.
2. The reader can choose any of the seven presets and `system`/`light`/`dark`
   independently; the choice persists in `localStorage`, applies before first
   paint with zero FOUC, and produces no CSP violation or console error in
   Chromium.
3. Every preset × polarity combination passes the automated WCAG 2.2 AA checks
   (≥ 4.5:1 for all text/background pairs and ≥ 3.0:1 for non-text pairs),
   CJK font-coverage checks, and real-Chromium rendering over prose, syntax
   highlighting, build-time diagrams, and `NoteGraph`. No preset is untested.
4. The no-JavaScript surface carries the publisher's default theme, and the
   selector itself is progressively enhanced rather than required.
5. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
   pass, with the CSS budget and per-preset contrast results recorded.

## Completion record

Implementation: branch `wxxb789/anc-0017` off `main` at `b422081`.

### What changed

- **Orthogonal theme preset & polarity seam (`src/lib/themes.ts`,
  `scripts/load-config.ts`, `scripts/init-repository.ts`,
  `src/layouts/Layout.astro`, `src/scripts/theme-init.js`,
  `src/scripts/preferences.ts`):** Separated visual theme identity
  (`data-theme="<preset>"`) from color-scheme polarity (`data-scheme="light|dark"`,
  absent when following `prefers-color-scheme`). Added optional top-level
  `theme:` key to `publish.config.yaml` validated against the closed 7-preset
  roster with disclosure-checked refusals and YAML eaten-tag rejection,
  defaulting to `garden`. `Layout.astro` emits static
  `<html lang data-theme data-site-theme>` so JS-disabled readers receive the
  publisher's chosen theme, and renders build-translated `#theme-select` and
  `#scheme-toggle` controls from `src/lib/translations.ts` (`en` and `zh-CN`)
  carrying zero locale strings in client JS.
- **Seven curated built-in theme presets & typography polish
  (`src/styles/tokens.css`, `src/styles/global.css`):** Implemented pure token
  blocks (with non-`light-dark()` light fallbacks and semantic ornament tokens
  consumed by `global.css`) for `garden`, `songban`, `cyanotype`, `zettel`,
  `marginalia`, `instrument`, and `interchange`. Added `local()`-only CJK Kai
  emphasis (`@font-face` with zero `url()` or `data:` URIs), Windows/macOS/Linux
  CJK sans fallback in `--font-mono`, and light-paper `@media print` overrides
  that reset dark-scheme print output cleanly across all presets.
- **Reader UX polish (`src/scripts/preferences.ts`,
  `src/scripts/search-dialog.ts`, `src/scripts/link-preview.ts`,
  `src/scripts/surfaces.ts`):** Selecting back to `data-site-theme` deletes
  `publish:theme` from `localStorage`; preset/scheme switches briefly set
  `data-theme-switching` (suppressing transitions including `*::details-content`
  for one frame) and preserve the top visible reading block's viewport offset;
  search shortcut recognises `/`, full-width `／`, and non-composing IME
  `Process`/`Unidentified` + `Slash` while preserving `<select>` and text-input
  guards; opening search or changing appearance controls dismisses any active
  `#link-preview`.

### Measured CSS budget

- Total built non-Pagefind CSS (5 sheets): **10,225 bytes gzipped** (25.0% of
  the 40,960-byte / 40 KB gzip budget):
  - `Layout.*.css`: 6,805 B gzip (28,801 B raw)
  - `code.*.css`: 475 B gzip (1,131 B raw)
  - `diagram.*.css`: 558 B gzip (1,641 B raw)
  - `graph.*.css`: 706 B gzip (2,126 B raw)
  - `math.*.css`: 1,681 B gzip (5,117 B raw)

### Measured WCAG 2.2 AA contrast floors (14 palettes, 18 text + 6 non-text pairs each)

| Preset | Light min text | Light min non-text | Light body | Dark min text | Dark min non-text | Dark body |
| --- | --- | --- | --- | --- | --- | --- |
| `garden` | 5.42:1 | 3.65:1 | 15.87:1 | 7.27:1 | 3.32:1 | 16.23:1 |
| `songban` | 5.59:1 | 4.15:1 | 15.21:1 | 6.04:1 | 4.04:1 | 14.68:1 |
| `cyanotype` | 6.08:1 | 4.16:1 | 15.44:1 | 6.64:1 | 4.78:1 | 15.76:1 |
| `zettel` | 4.86:1 | 4.24:1 | 15.56:1 | 6.20:1 | 4.12:1 | 16.02:1 |
| `marginalia` | 5.96:1 | 3.72:1 | 14.55:1 | 6.57:1 | 3.95:1 | 14.42:1 |
| `instrument` | 5.34:1 | 3.74:1 | 16.53:1 | 5.98:1 | 3.91:1 | 15.30:1 |
| `interchange` | 5.05:1 | 3.86:1 | 17.36:1 | 6.66:1 | 3.73:1 | 16.97:1 |

### Verification (WSL Ubuntu-24.04, Node v24.18.1, pnpm 11.18.0, Gitleaks 8.30.1, Chromium 158.0.8127.18)

- `pnpm run verify`: **107 files / 1,431 passed / 38 skipped** (0 errors in oxlint and `astro check`; `output inventory ok: 50 files`; `secret scan ok: 50 files, 0 findings`; `residue scan ok: 30 files, 0 findings`).
- `pnpm run build:fixture`: **107 files / 1,464 passed / 5 skipped** (`output inventory ok: 136 files`; `secret scan ok: 136 files, 0 findings`; real Chromium verified all 14 preset × polarity palettes across prose, syntax highlighting, build-time `pele` diagrams, and `NoteGraph`, 320 px overflow, scroll-anchor preservation, pre-paint zero-FOUC, zero CSP/console errors, light-paper print, and no-JS publisher default).
- `pnpm run smoke:tarball`: **passed** (`tarball adoption smoke ok: 2 published notes, 2 withheld notes, 8 images`; `wxxb789-anc-0.0.5.tgz`).
