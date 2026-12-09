/**
 * Code-region blanking for the residue scan's one carrier-dependent exemption.
 *
 * Built HTML has elements; a database row and a published `.md` file carry
 * Markdown. Both blankings preserve byte offsets so text either side of a
 * region cannot be joined into a marker neither half contains, and both leave
 * an ambiguous shape scanned rather than exempt.
 */

/**
 * The contents of every `<code>` and `<pre>` element blanked, plus a formula
 * card's `data-formula-tex`.
 *
 * Keyed on the tag alone rather than `class="language-…"`: the sanitizer lets a
 * body write a bare `<code>`, but such a body cannot carry a stray `[[` through
 * the producer, while inline code — which renders with no class — is a real and
 * legitimate place for the marker.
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
 * Markdown fenced, indented, and inline code spans blanked.
 *
 * Fences first (including ones inside a blockquote), then indented blocks, then
 * inline spans, so a backtick inside a fence cannot open a span that swallows
 * the prose after it. An unterminated fence and an unpaired backtick both leave
 * what follows scanned.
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
