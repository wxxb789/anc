/**
 * Behaviour of the residue scan (`scripts/scan-residue.ts`), the last step of
 * every build. Each rule is proven by planting its marker in a scratch
 * directory shaped like `dist/` and requiring the scan to name it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { scanResidue } from '../scripts/scan-residue.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const ROOT = new URL('../', import.meta.url);
const scratch = useScratch('anc-residue-');

/** A scratch `dist/` holding exactly `files`. */
function distOf(files: Readonly<Record<string, string>>): string {
  const directory = scratch();
  writeTree(directory, files);
  return directory;
}

/** Findings for a site whose only page is `page`. */
const scanPage = (page: string): string[] => scanResidue(distOf({ 'index.html': page })).findings;

const names = (findings: readonly string[], expected: string): boolean =>
  findings.some((finding) => finding.toLowerCase().includes(expected.toLowerCase()));

test('a scan of nothing throws rather than reporting clean or reporting a finding', () => {
  // **Both wrong answers are refused, and they are different wrong answers.**
  // Returning `{findings: []}` says "I looked and it was clean" about a
  // directory that does not exist. Returning a *finding* — which is what this
  // did until now — says "I looked and found residue", so every caller that
  // counts findings, tests `length`, or filters by rule name treats an unbuilt
  // directory as a dirty one. Neither is true; nothing was scanned.
  //
  // **Mutation watched fail:** restoring the old branch in
  // `scripts/scan-residue.ts` — `report(...)` then
  // `return { findings, detailed, scannedCount: 0, rowCount: 0 }` — turns this
  // red on the throw assertion, and the message check below is what stops a
  // future version from throwing something that reads like residue.
  const root = scratch();
  const missing = join(root, 'never-built');

  // Caught once and asserted outside, rather than asserting inside a `catch`
  // — `tests/preview-server.test.ts:374` uses the same shape. The obvious
  // version puts `assert.fail('did not throw')` in the `try` and the
  // assertions in the `catch`, where the `catch` swallows its own
  // `AssertionError`: still red, but red saying "the private half does not
  // name the directory" when the real regression is that nothing threw.
  let thrown: (Error & { detail?: string }) | undefined;
  try {
    scanResidue(missing);
  } catch (error) {
    thrown = error as Error & { detail?: string };
  }

  assert.ok(thrown, 'scanning a missing directory did not throw');
  assert.match(thrown.message, /missing or unreadable/, 'the refusal does not say what was wrong');
  // The public half carries no host path: this reaches a workflow log on a
  // public repository, which is the disclosure this module exists to prevent.
  assert.doesNotMatch(
    thrown.message,
    /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/,
    `the public message names an absolute path: ${thrown.message}`,
  );
  // And the *detail* does carry it, or the report a maintainer reads cannot
  // say which directory was missing.
  assert.ok(
    thrown.detail?.includes(missing),
    'the private half does not name the directory, so the report cannot say which one',
  );

  // Non-vacuity: the same call against a directory that *does* exist returns
  // normally. Without this every assertion above passes on a `scanResidue`
  // that throws unconditionally.
  writeTree(root, { 'index.html': '<!doctype html><p>ordinary</p>' });
  const clean = scanResidue(root);
  assert.deepEqual(clean.findings, [], 'a clean directory reported findings');
  assert.ok(clean.scannedCount > 0, 'the control scanned nothing, so it is not a control');
});

test('the third-party exclusion covers the bundle and nothing that merely looks like it', () => {
  // Pagefind's own bundle is excluded because it is third-party code containing
  // `javascript:void(0)` in its markup and `[[` inside compiled WebAssembly.
  // The exclusion must be anchored at the root of the built site: a published
  // note slugged `pagefind` builds to `dist/notes/pagefind/index.html`, and an
  // exclusion matching the word anywhere in the path would drop that page from
  // the scan, a false pass on a real published page.
  const { findings } = scanResidue(
    distOf({
      'index.html': '<h1>home</h1>',
      'notes/pagefind/index.html': 'leaked /home/someone/private',
      'pagefind/pagefind-ui.js': 'action:"javascript:void(0)"',
    }),
  );
  assert.equal(findings.length, 1, `expected exactly the note's finding, got: ${findings.join('; ')}`);
  assert.match(findings[0]!, /notes.pagefind.index\.html/, 'a note slugged `pagefind` was excluded from the scan');
});

/**
 * The one rule that does not apply inside a code region. `[[` is not a privacy
 * marker: it is a producer self-check, since TK-27 resolves every wikilink
 * node, so a `[[` reaching output from prose means the degradation failed. A
 * note documenting Obsidian syntax is content and must publish.
 *
 * The exemption is the tag, not a `class="language-…"`: inline code renders as
 * a bare `<code>`, so the stricter rule would fail the build on legitimate
 * input. A body cannot produce the marker in prose, which
 * `tests/link-traversal.test.ts` asserts over the producer.
 */
const page = (body: string): string => `<html><body>${body}</body></html>`;

test.each([
  '<pre tabindex="0"><code class="language-text">[[not a link]]</code></pre>',
  '<p>See <code>[[inline]]</code> for the syntax.</p>',
])('a documented wikilink publishes: %s', (documented) => {
  assert.deepEqual(scanPage(page(documented)), []);
});

// Every other rule still applies inside code: an absolute path or a
// `javascript:` URL in a fence is as much of a disclosure as one in prose, and
// this is what a too-greedy stripper (or a grown exemption set) fails.
test.each([
  ['a stray wikilink in prose', '<p>A stray [[wikilink]] escaped.</p>', 'wikilink'],
  ['a stray wikilink beside a code region', '<code>[[documented]]</code><p>and a stray [[one]] too</p>', 'wikilink'],
  ['an absolute path inside code', '<pre><code>built from C:\\Users\\someone\\vault</code></pre>', 'absolute local path'],
  ['a javascript URL inside code', '<code>see javascript:alert(1)</code>', 'javascript'],
  ['a home directory inside code', '<pre><code>/home/someone/vault/note.md</code></pre>', 'home-directory'],
])('%s is still residue', (_, body, expected) => {
  const findings = scanPage(page(body));
  assert.ok(names(findings, expected), `${expected} was not reported: ${findings.join('; ')}`);
});

test.each([
  ['an unresolved [[wikilink]]', 'wikilink'],
  ['built from C:\\Users\\someone\\vault', 'absolute local path'],
  ['built from /home/someone/vault/note.md', 'home-directory'],
  ['<a href="javascript:alert(1)">x</a>', 'javascript'],
  ['<a href="file:///etc/passwd">x</a>', 'file://'],
  ['//# sourceMappingURL=app.js.map', 'source map'],
  // The encoded forms. These are the cases the first version of this scan
  // missed: it matched raw bytes only, on the mistaken argument that the
  // content schema had already rejected them — which it cannot do for a
  // file copied verbatim out of `public/`, the very kind this scan exists
  // to read.
  ['<p>&#x2F;home&#x2F;someone&#x2F;private</p>', 'home-directory'],
  // Without the trailing semicolon too. HTML5 treats that as a parse error
  // and decodes the character anyway, so this renders as the marker. The
  // scan required the semicolon until review caught that `decodeEntities`
  // in `src/lib/schema.ts` had always accepted it optional \u2014 the two
  // decoders differed by one character and this was the weaker one.
  ['<p>&#x2F;home&#x2F;someone&#x2F private</p>', 'home-directory'],
  ['<p>/hom\u200de/someone/private</p>', 'home-directory'],
  ['<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>', 'data:'],
  ['<a href="data:image/svg+xml;base64,PHN2Zz4=">x</a>', 'data:'],
  ['<a href="data:image/png,not-base64">x</a>', 'data:'],
] as const)('the residue scan names the marker in %j', (planted, expected) => {
  const findings = scanPage(planted);
  assert.ok(names(findings, expected), `the scan passed, or failed without naming ${expected}: ${findings.join('; ')}`);
});

// Raster data is the one allowed data: form. The second control is a
// first-party source line carrying the escaped-slash spelling a JavaScript
// regex writes (`SAFE_IMAGE_DATA_URI` escapes its slash as `\/`), read from
// the source so the fixture cannot drift from it.
test('allowed raster spellings are not residue', () => {
  const rasterGuard = readFileSync(new URL('src/lib/markdown-sanitize.ts', ROOT), 'utf8')
    .split('\n')
    .find((line) => line.includes('SAFE_IMAGE_DATA_URI = '));
  assert.ok(rasterGuard !== undefined, 'the source no longer carries the raster guard under test');
  assert.ok(rasterGuard.includes('data:image\\/'), 'the raster guard no longer escapes its slash');
  for (const allowed of ['data:image/png;base64,AA==', rasterGuard]) {
    assert.deepEqual(scanPage(allowed), [], `an allowed raster spelling was reported as residue: ${allowed}`);
  }
});

// `&amp;#x2F;` renders as the literal text `&#x2F;`, so treating it as a marker
// would invent one the reader never sees: the decoder's depth is exactly one.
test('a double-encoded entity is not decoded twice', () => {
  assert.deepEqual(scanPage('<p>&#x2F;home&amp;#x2F;someone&#x2F;private</p>'), []);
});

test.each([
  // A future build step emitting a new format cannot quietly opt out of being read.
  ['an undeclared file kind', { 'artifact.bin': '/home/someone/private' }, 'unscanned'],
  ['an empty dist/', {}, 'proved nothing'],
  // A partial build: one stray file satisfies a count, not an entry point.
  ['a dist/ with no entry point', { 'notes/index.html': '<h1>a note</h1>' }, 'index.html'],
])('%s fails the scan', (_, files, expected) => {
  const { findings } = scanResidue(distOf(files));
  assert.ok(names(findings, expected), `the scan did not report ${expected}: ${findings.join('; ')}`);
});
