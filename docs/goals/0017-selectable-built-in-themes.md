# 0017 — Selectable built-in themes with a publisher default and WCAG 2.2 AA parity

Status: ready. Created: 2026-12-08. Source: 2026-12-08 architecture review of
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

- Governed by [`docs/core-design/README.md`](../core-design/README.md) and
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
