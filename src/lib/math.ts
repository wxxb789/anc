/**
 * TeX to MathML at build time, with no client JavaScript.
 *
 * Owner decision 2 settles the engine: Temml, not KaTeX. Temml emits native
 * MathML, which every current browser lays out itself — MathML Core has been
 * Baseline widely available since January 2023 — so the page ships markup and a
 * ~9 KB stylesheet instead of a 23 KB stylesheet, a webfont set, and a script.
 * KaTeX's default HTML output additionally puts an inline `style` on nearly
 * every span, which `style-src 'self'` blocks.
 *
 * Three properties are load-bearing:
 *
 * 1. **Zero inline styles reach the page.** Temml writes a small, closed set of
 *    `style` attributes; `math-output.ts` rewrites the ones that affect layout
 *    into classes and drops the rest. See {@link MATH_STYLE_CLASSES}.
 * 2. **Rendering is deterministic.** Temml mints no ids, reads no clock, and
 *    calls no random source: the same TeX yields byte-identical MathML, verified
 *    across renders and across processes.
 * 3. **A rejected expression fails loudly.** `throwOnError` is on, so a
 *    malformed expression aborts the build rather than shipping Temml's own
 *    error markup — a red `<mtext>` whose colour this module refuses and whose
 *    presence no gate would mark as an error.
 */

import temml from 'temml';
import { createRequire } from 'node:module';
import { currentColorRules, extractStyles, MATH_STYLE_CLASSES } from './math-output.ts';

export { MATH_STYLE_CLASSES };

/*
 * mhchem is a CommonJS side-effect script that registers `\ce` and `\pu` on the
 * `temml` object it finds in scope. It is not an ES module and exports nothing,
 * so the package's own script is evaluated once here, at build time.
 */
const globalScope = globalThis as typeof globalThis & { temml?: typeof temml };
globalScope.temml = temml;
createRequire(import.meta.url)('temml/contrib/mhchem/mhchem.js');
delete globalScope.temml;


/**
 * TeX constructs rejected outright, each because it would put something in the
 * document that the projection cannot vouch for.
 *
 * Temml already refuses `\href`, `\url`, `\includegraphics`, `\class`,
 * `\cssId`, `\style`, and `\htmlData` under `trust: false` — verified, not
 * assumed — so the only rejection this module has to make itself is colour.
 *
 * **`\textcolor`, `\color`, and `\colorbox` are rejected rather than mapped.**
 * They are the one unbounded, author-chosen part of Temml's output: every other
 * inline declaration comes from a closed set, and these produce an arbitrary
 * `color:#rrggbb`. There is no correct thing to do with such a value on a site
 * with a light and a dark palette. Keeping it fails contrast in one theme —
 * `\textcolor{red}` on `#0d1013` is 3.9:1, below the 4.5:1 AA floor, and
 * `\textcolor{yellow}` on `#fbfaf7` is 1.1:1 in the other direction. Mapping it
 * onto a palette token silently renders something other than what the author
 * wrote. Dropping it silently — which is what the sanitizer does today — makes
 * the emphasis vanish with no signal, and colour was in all likelihood the only
 * thing distinguishing that term.
 *
 * So the build fails and names the expression. An author who wants emphasis
 * inside math has `\mathbf`, `\underline`, `\boxed`, and `\overbrace`, all of
 * which survive both themes and are not colour-alone distinctions (WCAG 1.4.1).
 * Requirements §15.2 permits exactly this: a construct that cannot be rendered
 * safely fails export rather than degrading silently.
 *
 * **The list is a courtesy, not the guarantee.** It exists to give an author a
 * message naming the command they wrote. What actually holds the property is
 * {@link assertNoAuthoredColour}, which inspects the rendered output — because
 * a name list cannot be complete, and was not: `\fcolorbox` is a fifth colour
 * command that this list originally missed, and it was *worse* than the four
 * here, because it emits `mathbackground="#FFFF00"` as an attribute rather than
 * a style, so the extraction pass never saw it and the zero-inline-styles gate
 * stayed green while an author-chosen yellow shipped at 1.1:1 on the light
 * palette. A blocklist in a module whose own policy is allowlists was the bug.
 */
const REJECTED_COMMANDS: readonly string[] = [
  '\\textcolor',
  '\\color',
  '\\colorbox',
  '\\fcolorbox',
  '\\pagecolor',
];

/**
 * MathML attributes that carry a colour, and the only value this projection
 * permits in one.
 *
 * `currentColor` resolves against the inherited text colour, which is
 * `--color-text` in both themes — so it is the one value that cannot fail
 * contrast, because it *is* the colour the surrounding prose already uses.
 * Anything else is a literal an author chose, and the whole argument above says
 * such a literal cannot hold contrast in both palettes.
 *
 * Checked over the rendered output rather than the source, which is what makes
 * it total: it does not matter which command produced the colour, whether that
 * command is named in {@link REJECTED_COMMANDS}, or whether a future Temml
 * version adds a sixth way to set one.
 */
const COLOUR_ATTRIBUTES: readonly string[] = ['mathbackground', 'mathcolor', 'color', 'background'];

function assertNoAuthoredColour(tex: string, html: string): void {
  for (const attribute of COLOUR_ATTRIBUTES) {
    for (const [, value] of html.matchAll(new RegExp(`\\s${attribute}="([^"]*)"`, 'g'))) {
      if (value !== 'currentColor') {
        throw new MathRejectedError(
          tex,
          `the expression sets an author-chosen colour (${attribute}="${value}"), which cannot ` +
            'hold contrast in both themes. Use \\mathbf, \\underline, \\boxed, or \\overbrace, ' +
            'which survive both.',
        );
      }
    }
  }
}

/**
 * Assert the renderer produced one self-contained MathML root.
 *
 * Checked over the output rather than the source for the same reason as
 * {@link assertNoAuthoredColour}: a future Temml spelling of a reference or a
 * label is still caught, and a valid `% \ref{…}` comment does not false-positive
 * the way a source scan would. `\ref`/`\eqref` emit an empty anchor Temml
 * expects `postProcess()` to fill, and `\label` emits an `id` this projection
 * does not own; both are caught here. A root that is not `<math>` also means
 * `data-pagefind-ignore` would have nowhere to go.
 */
function assertSingleMathRoot(tex: string, html: string): void {
  if (!/^<math\b/.test(html)) {
    throw new MathRejectedError(
      tex,
      'the expression did not render to a single <math> root; \\ref and \\eqref need a ' +
        'client-side document pass this build does not run. Write the equation number as text.',
    );
  }
  if (/\sid="|<a\b/.test(html)) {
    throw new MathRejectedError(
      tex,
      'the expression produces a document identifier or link, which this build-time projection ' +
        'does not resolve. Write the equation number as text, or link to the note directly.',
    );
  }
}

/**
 * Thrown when an expression uses a construct this projection rejects.
 *
 * Fields are assigned in the body rather than declared as parameter
 * properties: `node --experimental-strip-types` — which is how every script in
 * `scripts/` runs — rejects that syntax outright, because erasing the types
 * would change the runtime behaviour rather than only the annotations.
 */
export class MathRejectedError extends Error {
  readonly tex: string;
  readonly reason: string;

  constructor(tex: string, reason: string) {
    super(`math rejected: ${reason}\n  in: ${tex.trim().slice(0, 200)}`);
    this.name = 'MathRejectedError';
    this.tex = tex;
    this.reason = reason;
  }
}


/**
 * One expression's MathML.
 *
 * @param tex The expression body, without delimiters.
 * @param isDisplay Display math (`$$…$$`) rather than inline.
 * @throws {MathRejectedError} when the expression uses a rejected construct or
 *   Temml cannot parse it. Both abort the build; see the note on `throwOnError`.
 */
export function renderMath(tex: string, isDisplay: boolean): string {
  for (const command of REJECTED_COMMANDS) {
    // Word-boundary on the command name, so `\colorbox` does not match inside
    // `\colorboxes` and `\color` does not match inside `\colorbox` — the longer
    // name is listed and would be reported under its own entry either way.
    if (new RegExp(`${command.replace('\\', '\\\\')}(?![a-zA-Z])`).test(tex)) {
      throw new MathRejectedError(
        tex,
        `${command} sets an author-chosen colour, which cannot hold contrast in both themes. ` +
          'Use \\mathbf, \\underline, \\boxed, or \\overbrace, which survive both.',
      );
    }
  }
  let html: string;
  try {
    html = temml.renderToString(tex, {
      displayMode: isDisplay,
      // A parse failure must stop the build. Temml's fallback is markup carrying
      // an inline `color`, which the sanitizer strips — so the page would show
      // the broken source with nothing marking it as broken.
      throwOnError: true,
      // Refuses `\href`, `\url`, `\includegraphics`, `\class`, `\cssId`,
      // `\style`, and `\htmlData`: every command that would inject a URL, a
      // class, or an attribute of the author's choosing.
      trust: false,
      // Bounds the two expansion vectors a hostile or looping macro would use.
      // Temml's own defaults; restated because they are a security property
      // rather than a rendering preference.
      maxExpand: 1000,
      maxSize: [500, 500],
      // No `<annotation>` copy of the TeX source. It would double the byte cost
      // of every expression and put a second copy of the text into the Pagefind
      // index, where it reads as noise next to the rendered form.
      annotate: false,
    });
  } catch (error) {
    throw new MathRejectedError(tex, error instanceof Error ? error.message.split('\n')[0]! : String(error));
  }

  const extracted = currentColorRules(extractStyles(html));
  // Last, and over the *output*: whatever produced a colour, and whichever
  // command spelled it, it does not ship unless it is `currentColor`.
  assertNoAuthoredColour(tex, extracted);
  assertSingleMathRoot(tex, extracted);
  return extracted;
}
