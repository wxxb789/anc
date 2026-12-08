# 0016 — Build-time MathML unification and client-runtime reduction

Status: completed 2026-12-08. Created: 2026-12-08. Source: 2026-12-08 architecture review of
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

- Governed by [`docs/core-design/architecture.md`](../../core-design/architecture.md),
  [`docs/core-design/build-and-runtime.md`](../../core-design/build-and-runtime.md),
  and [`docs/core-design/verification-and-evolution.md`](../../core-design/verification-and-evolution.md);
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

## Completion record

Implementation: branch `wxxb789/anc-0016` off `main` at `47dc8ef`; PR
[#76](https://github.com/wxxb789/anc/pull/76).

### What changed

**One render path (`src/lib/markdown.ts`, `src/lib/math.ts`,
`src/lib/math-output.ts`).** `mathPlugin` always records the expression and
splices `renderMath`'s sanitized MathML into the page after sanitization. The
span carrier, the display-math `tabindex`, the colour rejection, and the
`throwOnError` build failure are unchanged; only the client branch and its TeX
source carrier are gone. The Math root is written with `data-pagefind-ignore`
at the same post-sanitization step, so no author element can carry it and no
sanitizer allowlist grows.

**Client math, its runtime, and its exemptions deleted.** `MATH_MODE`,
`src/lib/math-mode.ts`, `src/scripts/math.ts`, `src/scripts/math-disabled.ts`,
the `clientRuntimePlugin` in `astro.config.mjs`, `scripts/vendor-provenance.ts`,
`MATH_EXEMPT`/`withoutMathRegions` in `scripts/scan-residue.ts`, and the
`code.language-math` Pagefind exclusion are removed. `src/lib/rendered-marker.ts`
and the `data-rendered` attribute go with them: its only two consumers were the
math residue exemption and the per-page client-runtime allowance, both deleted
here, so keeping the attribute would have left a renderer-owned marker that
nothing reads.

**Tests moved to the build-time surface.** `tests/client-marker.test.ts`,
`tests/vendor-provenance.test.ts`, and `tests/support/runtime-budget.ts` are
deleted with the machinery they measured. Math tests now assert MathML, the
carrier, the `data-pagefind-ignore` root, and the absence of TeX source; a new
Pagefind test indexes a rendered page and proves prose is searchable while
`\text{…}` and `k[[x]]` are not; a browser test loads every math page with
scripting disabled — routes derived from the corpus, not from the built output —
and measures inline and display MathML boxes, the focusable display container,
no TeX source, and a clean console under the shipped CSP. The Prism-split host
path control that lived in the deleted client-math file is retained beside it.

**Two follow-on defects the cutover exposed, fixed rather than carried.** A task
list item containing math put the substitution token in the checkbox's
`aria-label`, so the token appeared twice and aborted the build; a heading
containing math put the raw TeX in the anchor's accessible name. Derived text
(heading text, task label) now skips renderer input entirely, and the redundant
title-H1 rule no longer removes a heading whose text would match after its
expression was stripped. Temml's `\ref`,
`\eqref` and `\label` emit an empty anchor or an author-chosen `id` and expect a
client-side document pass; `renderMath` now rejects them and asserts a single
`<math>` root with no `id` or `<a>` so no future spelling bypasses the check.
The producer's link traversal (`scripts/resolve-links.ts`) now parses math too:
without it `$$k[[x]]$$` was resolved or degraded before the renderer saw it,
which is why the end-to-end fixture and scan controls, not only the renderer
rows, are the evidence.
The fixture's `math-and-diagrams` note now carries an inline expression and
current wording, so the browser gate measures both inline and display math.

**Owning docs.** `architecture.md`, `build-and-runtime.md`,
`verification-and-evolution.md`, and `agent-reference.md` now state the
build-time contract, the search exclusion, and the absence of a math runtime.

### Measurements

Same host, same synthetic artifact (one note, 6,079 characters of Markdown, 24
display and 48 inline expressions), built on base `47dc8ef` and this branch
with the identical artifact. Page length, gzip length, and DOM element count
were read from the emitted page; the DOM count and MathML boxes were confirmed
in Chromium with scripting disabled.

| Measurement on `/notes/formula-heavy/` | Base `47dc8ef` | This branch |
| --- | --- | --- |
| HTML bytes | 19,235 | 31,136 |
| HTML gzip bytes | 2,787 | 3,262 |
| DOM elements | 299 | 1,205 |
| MathML roots (`<math>`) | 0 | 72 |
| MathML roots with a laid-out box | — | 72 |
| TeX source elements | 72 | 0 |
| Initial scripts on the page | 14,710 B | 14,716 B |
| Deferred math runtime | 203,577 B raw / 59,733 B gzip | 0 |
| All `dist/_astro/*.js` | 257,647 B raw / 80,245 B gzip | 52,315 B raw / 19,308 B gzip |

The client runtime and its loader are gone: 205,332 B raw / 60,937 B gzip less
JavaScript, with the page's initial bytes effectively unchanged. The MathML the
reader receives instead costs 11,901 B raw / 475 B gzip of HTML and 906 DOM
elements on a page with 72 expressions, about 12 elements per expression. The
page still meets the repository's HTML/CSS/JS budgets; the per-page stylesheet
is the same 5,117 B file as before.

Pagefind fragments for the fixture corpus carry note prose and no expression
text: the title of the math note is indexed, while `sum`, `mathbb`, `leak`, and
`[[` are absent from every fragment.

### Gates

- `pnpm run verify` on Ubuntu 24.04 (Node 24.18.1, pnpm 11.18.0): 106 test
  files passed; 1,423 tests passed, 38 skipped; lint, `astro check`, locked
  build, secret scan, output inventory and residue scan clean.
- `pnpm run build:fixture`: 106 test files, 1,456 tests passed and 5 skipped;
  the 32-note fixture build, inventory (136 files), secret scan (136 files, 0
  findings), residue scan (30 files, 0 findings) and published-build restore
  passed.
- `pnpm run smoke:tarball`: the packed tarball (`wxxb789-anc-0.0.5.tgz`,
  522,116 B, sha256 `72fcbb4840204ee860679e877d295faf573f529fde4b03bd9f50c3d66e25dac1`)
  installed into a foreign repository and its release build published 2 notes,
  withheld 2, and emitted 8 images.
- Independent reviews: Gemini 4 Neon (`neon-reviewer`) and GPT-6.2 Sol xhigh
  (`sol-worker-xhigh`) reported the task-list/heading token leak, the heading
  label/id aliasing, Temml reference/label output, browser-gate vacuity, the
  producer's wikilink-in-math traversal, and stale comments; every valid finding
  is fixed above.

### Limitations

- MathML raises HTML bytes and DOM node count on expression-heavy pages. The
  trade is 12 elements per expression against roughly 60 KB gzip of script that
  no longer downloads; pages with no math are unchanged.
- Pagefind does not index expression text. Client math already excluded its TeX
  source from the index, so prose search coverage is unchanged, but a reader
  cannot search for a symbol or for words inside `\text{…}`.
- A literal `[[` or drive-path-shaped string written inside `\text{…}` /
  `\tag{…}` is published text and fails the residue scan exactly as the same
  string in prose would. Ordinary TeX spellings (`f:\mathbb{R}`, `k[[x]]`)
  render to symbols and do not trip a rule once they pass the content
  artifact's own privacy scan, which still treats a drive-letter-shaped source
  string as a path and is unchanged here.
- A task item whose entire visible text is an expression has no accessible name
  for its checkbox; the label is derived from prose, and the pipeline has none
  to use. An expression-bearing heading that duplicates the exported page title
  is kept rather than removed, because removal would delete the expression; that
  can leave the article `h1` beside the page `h1` in that one shape.
- Rendering relies on native MathML Core, Baseline since January 2023. No
  fallback engine or image is emitted; a browser without MathML support shows
  the expression's text content, not TeX.
