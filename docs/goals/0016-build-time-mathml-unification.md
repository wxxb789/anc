# 0016 — Build-time MathML unification and client-runtime reduction

Status: ready. Created: 2026-12-08. Source: 2026-12-08 architecture review of
`v0.0.5` (§2 P1-2). Owner approved on 2026-12-08: math moves to build-time
MathML, and `MATH_MODE = 'client'`, the client math scripts, and
`vendor-provenance.ts` are deleted rather than retained.

## Purpose and advance

In `v0.0.5`, Mermaid diagrams moved from client-side rendering to build-time SVG
(`pele`), allowing `public/_headers` to enforce strict `style-src 'self'` with
zero diagram client JavaScript. Math (`src/lib/math-mode.ts`) still defaults to
`MATH_MODE = 'client'`, which:

- runs Temml at build time anyway to validate TeX and check color rules, then
  discards the rendered MathML and ships raw TeX `<code class="language-math">`;
- leaves JavaScript-disabled readers with TeX source instead of typeset math;
- forces `scripts/run-pagefind.ts` to exclude math code regions so TeX such as
  `f:\mathbb{R}` does not trip the residue scanner's drive-path rule inside
  Pagefind fragments;
- ships a bundled `temml` client chunk on math pages and maintains
  `scripts/vendor-provenance.ts` plus `MATH_EXEMPT` in `scripts/scan-residue.ts`
  solely to exempt that chunk and marked TeX blocks.

`src/lib/math-output.ts` already produces inline-style-free native MathML that
satisfies `style-src 'self'`. Unifying math onto build-time MathML eliminates
the client bundle, restores no-JS reading, and deletes the provenance exemption
machinery — the same reduction the diagram cutover delivered.

## Prerequisite

None. Independent of `0014`, `0015`, and `0017`.

## Material scope and constraints

- Governed by [`docs/core-design/architecture.md`](../core-design/architecture.md),
  [`docs/core-design/build-and-runtime.md`](../core-design/build-and-runtime.md),
  and [`docs/core-design/verification-and-evolution.md`](../core-design/verification-and-evolution.md);
  update the owning sections in the same change.
- `MATH_MODE`, `src/scripts/math.ts`, `src/scripts/math-disabled.ts`, the
  client-runtime plugin path that exists only for Temml, `MATH_EXEMPT` in
  `scripts/scan-residue.ts`, and `scripts/vendor-provenance.ts` are deleted, with
  every producer, consumer, test, and doc migrated in the same change. No
  compatibility switch, dual mode, or fallback remains.
- No inline `style=` may reach emitted MathML. `style-src 'self'` and
  `script-src 'self' 'wasm-unsafe-eval'` stay exactly as they are.
- Accessibility is a hard property: MathML remains in the accessibility tree
  with its authored `alt`/`aria-label` behavior intact, and display math keeps
  its focusable scroll container where it scrolls.
- Pagefind must not regress into indexing TeX source, and no new residue
  finding may appear from rendered MathML. Math regions that carry no
  meaningful text are `data-pagefind-ignore`; prose search coverage is unchanged.
- Page weight is measured, not assumed: removal of the client chunk is reported
  against the added MathML markup on a formula-heavy note, and both stay within
  the existing HTML/CSS/JS budgets.

## Done when

1. Every inline and display math expression renders to sanitized,
   inline-style-free `<math>` markup at build time under `style-src 'self'`,
   with zero CSP violations and zero console errors in Chromium, and readable
   typeset mathematics when JavaScript is disabled.
2. `dist/_astro/` ships no `temml` client chunk; no page requests a math runtime;
   `scripts/vendor-provenance.ts` and `MATH_EXEMPT` no longer exist.
3. Pagefind indexes prose without TeX source fragments, and the residue and
   secret scans over the built output remain green. The page load and DOM-size
   comparison for a formula-heavy note is recorded.
4. `src/lib/math-mode.ts`, `src/scripts/math.ts`, `src/scripts/math-disabled.ts`,
   the client-runtime plugin, and every test that existed only for client math
   are removed; the remaining math tests exercise the build-time path.
5. `pnpm run verify`, `pnpm run build:fixture`, and `pnpm run smoke:tarball`
   pass on the final tree, with counts recorded.
