/**
 * Whose site a build produces.
 *
 * **The property is one sentence: a stranger's build carries nobody's identity
 * but their own.** This tool is not one person's website generator — any user
 * runs it on their own notes repository, which is plan decision D2 — and the
 * way that claim fails is silent. A site built with somebody else's name in the
 * browser tab, their origin in every canonical link, and their social card on
 * every share renders perfectly. Nothing about it looks wrong. It is simply
 * about the wrong person, and only a reader who already knew would notice.
 *
 * So the gates here are built from measurement rather than from reading, which
 * is how TK-24 found the social card: it built a package, looked at what came
 * out, and found a leak the manifest did not describe. Every assertion below
 * reads what `bin/anc.mjs` produced from a corpus that has nothing to do with
 * this repository (`support/build-foreign.ts`).
 *
 * ## Both halves, always
 *
 * An absence assertion is worth exactly as much as the evidence that it could
 * have failed. `assert(token not in dist)` passes identically when the token
 * was never in play — the "0 because none" versus "0 because I never looked"
 * ambiguity this repository has been bitten by more than once. So no absence is
 * claimed here without a companion measurement that the scan making the claim
 * can see what it is looking for, or that the configured value did arrive.
 *
 * **Getting that companion right is harder than it looks, and the first attempt
 * got it wrong.** It asserted the token appears somewhere under `src/` — which
 * it does, in remark plugin names and doc comments, none of which can reach
 * `dist/`. The guard was satisfied by a population that had no path to the
 * output at all, so it would have stayed green with every real identity
 * constant deleted. A positive *control* — plant the name, build, confirm the
 * same scan finds it — measures the instrument instead of a coincidence.
 *
 * ## Why over the binary rather than over the modules
 *
 * The identity a user gets is a property of the command they type. Every
 * constant read in-process here would be this repository's, evaluated with this
 * repository's working directory, which is the one configuration that cannot
 * reproduce a stranger's. The two leaks TK-24 measured — the shipped social
 * card and the `/about/` page — were both invisible to a module-level test and
 * obvious in a built site.
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, test } from 'vitest';
import { Window } from 'happy-dom';
import { SaxesParser } from 'saxes';

import { DEFAULT_SITE_TITLE } from '../src/lib/site.ts';
import { indexWithPagefind } from '../scripts/run-pagefind.ts';
import { buildCached } from './support/build-cache.ts';
import {
  CONFIGURED_ORIGIN as origin,
  CONFIGURED_SITE,
  CONFIGURED_TITLE as title,
  UNCONFIGURED_SITE,
} from './support/build-foreign.ts';
import { ROOT } from './support/cli.ts';
import { filesUnder, readPublishedText } from './support/fs-tree.ts';
import { useScratch, writeText } from './support/scratch.ts';

/**
 * This project's own name, read from the package manifest rather than spelled.
 *
 * Spelling it would make this file the very thing it forbids: a place the name
 * is written down, which a rename would leave stale while every gate here went
 * on passing against a token nothing uses. The manifest is the one place a
 * package's identity is unambiguous.
 *
 * **The basename, not the scope.** A scoped package is `@publisher/name`: the
 * scope identifies who publishes the package, and the basename is the project's
 * own name — the one that must never reach a stranger's site. `@wxxb789/anc` and
 * an unscoped `anc` both yield `anc`, so the gate follows the product rather
 * than the account that happens to own it.
 */
const OWN_NAME = (
  JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string }
).name.replace(/^@[^/]+\//, '')!;

/**
 * The name as a **delimited token**, which is what this file searches for.
 *
 * **This is not the substring search it used to be, and the difference is the
 * whole reason the gate is still satisfiable.** A three-letter wordmark is a
 * substring of ordinary English and of ordinary minified JavaScript. Measured
 * over this repository's own `dist/` at the rename: the raw substring occurs in
 * **67 of 143 files** — every Mermaid chunk, the Pagefind runtime, and any page
 * whose prose says "balance" or "advanced" — while the same name delimited by
 * anything other than `[a-z0-9_]` occurs in **0 of 143**. A substring gate over
 * this name would not be a strict gate, it would be a permanently red one, and
 * a red that means "the word cancel exists" teaches a reader to ignore it.
 *
 * What the change costs, stated rather than discovered later: a leak that buries
 * the name inside a longer identifier — `ancsite`, `ancMathPlaceholder` — is no
 * longer caught. That is not hypothetical: the math and diagram substitution
 * tokens in `src/lib/markdown.ts` carried exactly that shape and were unbranded
 * in the same change (`renderedMathPlaceholder`). **A new identifier that
 * embeds this name is therefore outside this gate**; do not add one. A hyphen
 * counts as a delimiter, so `anc-build-`, `data-anc-`, and `/anc/` all still
 * fail.
 *
 * What it risks: a future dependency whose minifier emits `anc` as an
 * identifier would turn this red without anything having leaked. That is a false
 * alarm to diagnose by reading the named file, not a reason to widen the
 * delimiters — the alternative is a gate that cannot fail at all.
 *
 * Case-insensitive by the flag rather than by lowercasing the haystack, because
 * the caller now hands the text over unchanged.
 */
const OWN_NAME_TOKEN = new RegExp(
  `(?:^|[^a-z0-9_])${OWN_NAME.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}(?:[^a-z0-9_]|$)`,
  'i',
);

/** Whether one decoded body carries this project's name as its own word. */
const carriesOwnName = (text: string): boolean => OWN_NAME_TOKEN.test(text);

/**
 * The host an unconfigured build falls back to, read out of `astro.config.mjs`.
 *
 * Never spelled here. `tests/metadata.test.ts` fails on any file under `src/`,
 * `scripts/`, `tests/`, or `public/` that writes this host literally — the gate
 * that keeps the origin to exactly one home — so a copy in this file would break
 * it, and would additionally stop tracking the real default the moment it moved.
 */
const DEFAULT_HOST = (() => {
  const origin = /DEFAULT_ORIGIN = '([^']+)'/.exec(readFileSync(join(ROOT, 'astro.config.mjs'), 'utf8'))?.[1];
  assert.ok(origin, 'astro.config.mjs declares no default origin for these gates to read');
  return new URL(origin).hostname;
})();

/**
 * Read one HTML document with a real HTML parser, then close its window.
 *
 * The assertions below read what a browser reads: `document.title`, a `meta`
 * element's content, a link's `href`. A regex over the emitted bytes pins
 * attribute order and escaping the renderer is free to change, so a correct
 * build can fail it for reasons that are not the property under test.
 *
 * The window is closed in `finally`: `happy-dom` tracks asynchronous task
 * handles per window, and one window per file read would leave them for the
 * rest of the run. Every read is synchronous, so nothing touches the document
 * after `close()` starts.
 */
function withDocument<T>(html: string, inspect: (document: Window['document']) => T): T {
  const window = new Window();
  try {
    window.document.write(html);
    return inspect(window.document);
  } finally {
    void window.happyDOM.close();
  }
}

/** One XML element: its qualified name, its children, and its own text. */
interface XmlElement {
  readonly name: string;
  readonly children: XmlElement[];
  text: string;
}

/**
 * Parse an XML document into its element tree.
 *
 * `saxes` is the reader `src/lib/svg-policy.ts` already uses, and it refuses
 * malformed XML where a regex would happily match half a document. Namespaces
 * stay unresolved: every element this file reads is in its document's default
 * namespace, so the qualified name is the name a consumer asks for.
 */
function xmlRoot(xml: string): XmlElement {
  const root: XmlElement = { name: '#document', children: [], text: '' };
  const open: XmlElement[] = [root];
  const parser = new SaxesParser();
  parser.on('opentag', (tag) => {
    const element: XmlElement = { name: tag.name, children: [], text: '' };
    open.at(-1)!.children.push(element);
    open.push(element);
  });
  parser.on('text', (value) => {
    open.at(-1)!.text += value;
  });
  parser.on('closetag', () => {
    open.pop();
  });
  parser.write(xml).close();
  const [document] = root.children;
  assert.ok(document !== undefined, 'the document has no root element');
  return document;
}

/** One element's direct children with the given qualified name. */
const childrenNamed = (element: XmlElement, name: string): XmlElement[] =>
  element.children.filter((child) => child.name === name);

/**
 * The published files that carry this project's name, in their raw bytes **or
 * once inflated**: the search index stores the text a reader sees, so a name
 * split by markup is present there and in no file as written.
 */
function carriers(root: string): string[] {
  return filesUnder(root).filter((name) => {
    const file = join(root, name);
    return carriesOwnName(readFileSync(file, 'latin1')) || carriesOwnName(readPublishedText(file));
  });
}

const scratch = useScratch('tk31-');

let unconfigured = '';
let configured = '';
beforeAll(async () => {
  [unconfigured, configured] = await Promise.all([buildCached(UNCONFIGURED_SITE), buildCached(CONFIGURED_SITE)]);
}, 300_000);

/**
 * The site a user who has configured nothing gets carries nobody's name, over
 * **every file**: the measured leak surface included `robots.txt`, `rss.xml`,
 * `sitemap.xml`, and two JavaScript bundles, not only pages.
 *
 * **Mutations watched fail:** restoring `SITE_NAME = 'anc'` turned this red with
 * 11 files; restoring the `anc:` storage prefix turned it red with the two
 * bundles alone.
 */
test('a build of a foreign corpus with no configuration carries no occurrence of this project’s name', () => {
  assert.deepEqual(
    carriers(unconfigured),
    [],
    "a stranger's unconfigured build carries this project's name",
  );
});

/**
 * The control that makes the absence above mean something: the same scan, over
 * an index the product's indexer wrote, finds a name **no file spells**. Split
 * with a tag inside the word, the shape a real note produces when it emphasises
 * part of a name. A plain occurrence is found by the raw read, so this is the
 * half that needs evidence; with the inflate removed, `carriers()` is empty.
 */
test('the name scan sees a name split by markup, which only the search index rejoins', async () => {
  const site = scratch();
  const [head, ...rest] = [...OWN_NAME];
  writeText(
    site,
    'index.html',
    `<!doctype html><html lang="en"><head><title>Split</title></head><body><main>` +
      `<p>Built with <strong>${head}</strong>${rest.join('')} here.</p></main></body></html>`,
  );
  writeText(site, 'plain.txt', `Built with ${OWN_NAME}.`);
  await indexWithPagefind(site);

  assert.deepEqual(
    filesUnder(site).filter((name) => carriesOwnName(readFileSync(join(site, name), 'latin1'))),
    ['plain.txt'],
    'a raw read must find the plain occurrence only, or this fixture does not exercise the tokenisation gap',
  );
  assert.ok(
    carriers(site).some((name) => name.endsWith('.pf_fragment')),
    'the scan cannot see a name that only the search index holds',
  );
});

/**
 * A configured title and origin reach every surface that once held a literal —
 * **through the command a user types, with nothing else set.**
 *
 * The complement of the gate above: proving the old identity is gone says
 * nothing about whether the user's own arrives. Both are needed, and this one is
 * what would catch a build that answered the first by shipping no identity at
 * all.
 *
 * **This is an end-to-end gate over the binary, and it has to be.** The unit
 * beneath it — `configForBuild()` reading `PUBLISH_CONFIG_DIR` — was correct and
 * fully tested for the whole interval in which a real configured build ignored
 * both values, because nothing called it: the CLI never set the variable, and
 * its `process.cwd()` fallback could not rescue it either, since the CLI
 * `chdir`s to the package root before Astro starts. Measured at the time: a
 * `publish.config.yaml` naming `title` and `origin` produced a site carrying
 * neither, and the build reported success. **A passing unit test for an unreached
 * unit is the shape this gate exists against**, which is why it runs the shipped
 * command and reads files off disk rather than calling anything.
 *
 * The surfaces are named individually rather than by searching `dist/` for the
 * value, because "the title appears somewhere" is satisfied by one page while
 * the feed and the sitemap still carry a default. Each row below was a hardcoded
 * literal before this ticket.
 *
 * **Mutations watched fail:** deleting
 * `process.env[CONFIG_DIRECTORY_VARIABLE] = contentDirectory` from
 * `bin/anc.mjs` turned this red on **every** row, title and
 * origin alike, with the placeholder half naming the leaked host; dropping
 * `process.env['PUBLISH_SITE_TITLE']` from `astro.config.mjs` turned it red on
 * the title rows alone; changing `site:` to ignore `config.origin` turned it red
 * on the origin rows alone. Three distinct mutations, three distinct signatures.
 */
test('a configured title and origin reach the title, feed, sitemap, and robots.txt', () => {
  const read = (relative: string): string => {
    const file = join(configured, relative);
    return readFileSync(file, 'utf8');
  };

  const home = withDocument(read('index.html'), (document) => ({
    title: document.title,
    siteName: document.querySelector('meta[property="og:site_name"]')?.getAttribute('content'),
    canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href'),
  }));
  assert.equal(
    home.title,
    title,
    'the home page title is not the configured one',
  );
  assert.equal(
    home.siteName,
    title,
    'the home page does not carry the configured site name',
  );
  assert.equal(
    withDocument(read('notes/alpha/index.html'), (document) => document.title),
    `Alpha · ${title}`,
    'a note page does not carry the configured site name as its title suffix',
  );

  // The origin, on each of the four artifacts that state it absolutely. These
  // are the ones a crawler and a feed reader consume, where a wrong value is
  // not a cosmetic defect but a link to somebody else's site.
  assert.equal(
    home.canonical,
    origin,
    'the canonical link is wrong',
  );
  // A plain line, not a flexible match: `robots.txt` is one directive per line
  // and the sitemap's absolute location is a single line a crawler reads
  // whole. A pattern would accept the origin in a comment or in the wrong
  // directive and call it correct.
  assert.ok(
    read('robots.txt').split(/\r?\n/).includes(`Sitemap: ${origin}sitemap.xml`),
    `robots.txt carries no "Sitemap: ${origin}sitemap.xml" line`,
  );
  const sitemap = xmlRoot(read('sitemap.xml'));
  const locations = childrenNamed(sitemap, 'url').map(
    (url) => childrenNamed(url, 'loc')[0]?.text,
  );
  assert.ok(
    locations.includes(origin),
    `the sitemap lists no ${origin} location:\n  ${locations.join('\n  ')}`,
  );

  const feed = xmlRoot(read('rss.xml'));
  assert.equal(
    childrenNamed(feed, 'id')[0]?.text,
    origin,
    'the feed id is wrong',
  );
  assert.equal(
    childrenNamed(feed, 'title')[0]?.text,
    title,
    'the feed title is not the configured one',
  );

  // **The other half: the defaults are gone, not merely joined.** Every
  // assertion above is a *presence* check, and presence is satisfied by a
  // build that emits the configured value somewhere while still carrying the
  // package's own placeholder elsewhere — which is precisely what a partially
  // wired config produces. The measured failure had `<title>Notes</title>`
  // beside `https://anc.invalid`, and a presence-only gate for a
  // *different* surface would have passed on it.
  //
  // Both defaults, because they arrive through different mechanisms and can
  // fail independently: the title crosses on `PUBLISH_SITE_TITLE`, the origin
  // through `site:`.
  //
  // `DEFAULT_SITE_TITLE` is deliberately **not** in this list, and the reason
  // is worth stating rather than leaving to be rediscovered: it is `Notes`,
  // which is also the English nav label and the home page's section heading.
  // A correct configured build renders both, so forbidding the string would
  // fail on working output — a gate that cannot distinguish the default site
  // name from an ordinary English word is measuring the word. The `<title>`
  // and feed-title rows above already pin that surface positively, which is
  // where a leaked default title would actually show.
  // The name is matched as a delimited token and the host as a plain
  // substring, for the reason `OWN_NAME_TOKEN` records: the host is
  // distinctive and the three-letter name is not.
  const defaults: readonly { value: string; carried: (text: string) => boolean }[] = [
    { value: OWN_NAME, carried: carriesOwnName },
    { value: DEFAULT_HOST, carried: (text) => text.includes(DEFAULT_HOST) },
  ];
  const residue = filesUnder(configured).flatMap((file) => {
    const text = readFileSync(join(configured, file), 'latin1');
    return defaults
      .filter((expected) => expected.carried(text))
      .map((expected) => `${file} carries ${JSON.stringify(expected.value)}`);
  });
  assert.deepEqual(
    residue,
    [],
    `a configured build still carries this package's own defaults, so the configuration is only ` +
      `partly wired:\n  ${residue.join('\n  ')}`,
  );
});

/**
 * The unconfigured default is legible rather than empty: a blank `<title>` or an
 * empty `atom:title` carries nobody's name and is also broken.
 *
 * **Mutation watched fail:** setting `DEFAULT_SITE_TITLE` to `''`.
 */
test('an unconfigured build still names itself, rather than shipping an empty title', () => {
  assert.notEqual(DEFAULT_SITE_TITLE.trim(), '', 'the default site title is empty');
  const read = (file: string) => readFileSync(join(unconfigured, file), 'utf8');
  assert.equal(
    withDocument(read('index.html'), (document) => document.title),
    DEFAULT_SITE_TITLE,
    'the unconfigured home page does not carry the default title',
  );
  assert.equal(
    childrenNamed(xmlRoot(read('rss.xml')), 'title')[0]?.text,
    DEFAULT_SITE_TITLE,
    'the feed carries no title, or not the default one',
  );
});

/**
 * No social card ships, and no page claims one. The card TK-24 found carried the
 * wordmark as *pixels*, which no text search sees; a nameless one would still be
 * this package's artefact on a stranger's site.
 *
 * **Mutations watched fail:** restoring `SOCIAL_CARD_PATH`, and putting any
 * `.png` back under `public/`.
 */
test('no social card ships, and no page claims one', () => {
  const shipped = readdirSync(join(ROOT, 'public')).filter((name) => /\.(png|jpe?g|webp|avif)$/i.test(name));
  assert.deepEqual(shipped, [], 'images ship inside the package and would appear on every site built with it');
  // It rendered the configured site name into a committed default card.
  assert.ok(!existsSync(join(ROOT, 'scripts/render-og-card.ts')), 'the card generator is back');

  const pages = filesUnder(unconfigured).filter((file) => file.endsWith('.html'));
  assert.ok(pages.length > 0, 'the build produced no page to inspect');
  const claimed = pages.flatMap((file) =>
    withDocument(readFileSync(join(unconfigured, file), 'utf8'), (document) =>
      ['og:image', 'og:image:alt', 'twitter:card']
        .filter((tag) => document.querySelector(`meta[property="${tag}"], meta[name="${tag}"]`) !== null)
        .map((tag) => `${file} declares ${tag}`),
    ),
  );
  assert.deepEqual(claimed, [], 'pages declare a social card while none is configured');
});
