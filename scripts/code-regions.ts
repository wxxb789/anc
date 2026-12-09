/**
 * Code-region blanking for the residue scan's one carrier-dependent exemption.
 *
 * `scripts/scan-residue.ts` exempts a `[[` inside a code region from the
 * unresolved-wikilink rule, because a note documenting Obsidian syntax is
 * content. Which characters delimit a code region is a property of the carrier:
 * built HTML has elements, a database row and a published `.md` file carry
 * Markdown. Both blankings live here so the rule is stated once per carrier and
 * the scanner stays under its file-length budget.
 */

/**
 * The contents of every `<code>` and `<pre>` element blanked.
 *
 * Blanked rather than removed, so byte offsets are unchanged and the text either
 * side of a fence cannot be joined into a marker that neither half contains —
 * the same reason `normalizedForms` in the scanner refuses a whitespace-stripped
 * form.
 *
 * ## Why the tag alone, and not `class="language-…"` as well
 *
 * A `<code>` a *note body* wrote is exempted too, and that was tested rather
 * than assumed. `sanitize-html` allows `code` as a raw tag, so a body containing
 * `Text with a raw <code> tag then [[stray]] after.` renders as
 * `<p>Text with a raw <code> tag …</code></p>` — a `<code>` element wrapping
 * ordinary prose, with no language class. Requiring the class looked like the
 * safer rule and is measurably worse:
 *
 * - **The escape it closes is unreachable.** Put that exact body through the
 *   real producer and the traversal parses `[[stray]]` as a link node and
 *   degrades it, so the artifact reads `then stray after.` and the rendered page
 *   contains no `[[` at all. A note cannot carry a stray `[[` into prose in the
 *   first place — that is what this rule is checking for, and it is checking for
 *   a *producer* defect, not for anything a body can arrange.
 * - **It breaks a case that is real.** Inline code renders as a bare
 *   `<code>[[syntax]]</code>` with no class — measured — so requiring the class
 *   makes ``Inline `[[syntax]]` here`` fail the build. Documenting wikilink
 *   syntax inline is exactly as legitimate as documenting it in a fence.
 *
 * So the exemption is the tag, and the reason it is safe is not that a body
 * cannot write the tag: it is that a body cannot produce the *marker* this rule
 * looks for. If a future change lets one, this comment is where to start.
 *
 * Non-greedy, and tag-name-anchored on both ends: `<pre` matches `<pre>` and
 * `<pre tabindex="0">` alike, which is what this pipeline emits, while `</pre>`
 * closes only a `pre`. Nesting is not handled and does not need to be — `code`
 * inside `pre` is the only nesting that occurs here, and blanking the outer
 * covers the inner.
 *
 * **Every ambiguous shape fails closed**, measured: an unclosed `<code>`, a
 * `</code>` inside an attribute value, and a stray between two fences are all
 * still reported. That is the direction an exemption has to err in.
 *
 * A formula card's `data-formula-tex` is its TeX source — code by the same reading, so a legitimate
 * `[[` in it is blanked, on `<figure class="formula-card">` and on no other element.
 */
export function withoutCodeRegions(text: string): string {
  return text
    .replace(
      /<(pre|code)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi,
      (whole, tag: string, _attributes: string | undefined, body: string) =>
        whole.slice(0, whole.length - body.length - `</${tag}>`.length) +
        ' '.repeat(body.length) +
        `</${tag}>`,
    )
    .replace(/<figure\b[^>]*>/gi, (tag) =>
      /\bclass="[^"]*\bformula-card\b/.test(tag)
        ? tag.replace(/\bdata-formula-tex="([^"]*)"/gi, (attribute, value: string) =>
            attribute.slice(0, attribute.length - value.length - 1) + ' '.repeat(value.length) + '"')
        : tag,
    );
}

/**
 * Markdown fenced, indented, and inline code spans blanked, so a `[[` inside
 * them is exempt.
 *
 * The sibling of {@link withoutCodeRegions}, and it exists because that function
 * cannot serve a Markdown carrier: it keys on `<code>` and `<pre>` elements, and
 * a database row or a published `.md` file holds Markdown that has no elements
 * in it yet. Measured — the same note that builds clean today, whose page
 * carries `<code class="language-text">[[not a link]]</code>`, stores a body
 * that survives `withoutCodeRegions` untouched and trips the wikilink rule.
 *
 * **The reasoning the scanner states for its code exemption is what is being
 * carried across, not its implementation.** A note documenting Obsidian syntax
 * is content; the `[[` rule is the producer's self-check that link degradation
 * ran, and that reading is only true outside a code region. Which characters
 * delimit a code region is a property of the carrier, so the rule keeps its
 * meaning by changing its blanking to match. Dropping the rule instead — the
 * shape the search-index fragment takes — would be wrong here for the reason
 * stated there: a fragment's prose is scanned in full on the page it came from,
 * and a database row's or a `.md` file's is not scanned anywhere else.
 *
 * Blanked rather than removed, for {@link withoutCodeRegions}'s reason: offsets
 * are unchanged, so text either side of a fence cannot be joined into a marker
 * neither half contains.
 *
 * ## Which shapes count as code, and why the list is longer than fences
 *
 * Every shape below was checked **through the shipped renderer**, and each one
 * puts its content inside a `<code>` element on the page — so failing the build
 * on it fails on content the site publishes cleanly, with no escape available to
 * the author. That is the wall of false positives this exemption exists to
 * prevent, and an earlier version of this function produced it on four shapes at
 * once:
 *
 * - A **fenced block**, with up to three spaces of indent on either fence, which
 *   is what CommonMark permits.
 * - A **fence inside a blockquote**, where every line carries a `>` prefix.
 * - An **indented code block** — four spaces or a tab — which is ordinary
 *   Markdown and carries no fence at all.
 * - An **inline span**, between matched backtick runs.
 *
 * Fences first, then indented blocks, then inline spans, so a backtick inside a
 * fenced block cannot open a span that swallows the prose after it.
 *
 * **Every ambiguous shape fails closed** — an unterminated fence and an unpaired
 * backtick both leave the text after them scanned.
 */
export function withoutMarkdownCode(text: string): string {
  const blankLines = (block: string): string =>
    block.replace(/[^\n]/g, ' ');
  return text
    .replace(
      /(^|\n)([ \t]{0,3}(?:> ?)*)(```+|~~~+)([^\n]*\n)([\s\S]*?)(\n[ \t]{0,3}(?:> ?)*\3)/g,
      (_whole, lead: string, quote: string, fence: string, info: string, body: string, end: string) =>
        `${lead}${quote}${fence}${info}${blankLines(body)}${end}`,
    )
    // An indented code block: a run of lines each starting with four spaces or a
    // tab, after a blank line. The blank line is what separates it from the
    // continuation of a paragraph, which is not code.
    .replace(/(^|\n\s*?\n)((?:(?: {4}|\t)[^\n]*(?:\n|$))+)/g, (_whole, lead: string, block: string) =>
      `${lead}${blankLines(block)}`,
    )
    .replace(/(`+)([^\n]+?)\1/g, (_whole, ticks: string, body: string) =>
      `${ticks}${' '.repeat(body.length)}${ticks}`,
    );
}
