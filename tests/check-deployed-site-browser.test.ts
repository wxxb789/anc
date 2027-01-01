/**
 * Opt-in `--browser` leg coverage for `scripts/check-deployed-site.ts`:
 * preview panels, tag-list continuations and sliding windows, failure modes,
 * non-GET interception, and HTML title whitespace/entity normalization.
 *
 * Each distinct corpus is built once; a case that rewrites output works on a
 * private copy. Cases run concurrently, each spawning the script as shipped.
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { beforeAll, test } from 'vitest';

import { TAG_WINDOW_SIZE } from '../src/lib/tag-browser-model.ts';
import { serveDist } from './support/browser-site.ts';
import { buildCached, copyDist } from './support/build-cache.ts';
import {
  BIG_TAG_NOTES,
  BIG_TAG_PAGES,
  SLIDING_TAG_HTML,
  SLIDING_TAG_INDEX_HTML,
  STALL_TAG_HTML,
  STALL_TAG_INDEX_HTML,
  checkSite,
  runCheck,
  serveFixture,
  siteRoutes,
  taggedCorpus,
  type CheckResult,
  type SiteOptions,
} from './support/deployed-site.ts';
import { useScratch } from './support/scratch.ts';

const scratch = useScratch('anc-deployed-', 'all');

const note = (title: string, extra = ''): string => `---\ntitle: ${title}\n${extra}---\n\n${title} body.\n`;

const CORPORA = {
  big: taggedCorpus({
    count: BIG_TAG_NOTES,
    prefix: 'big-note',
    tag: 'big-tag',
    titlePrefix: 'Big note',
    padWidth: 3,
    includeAliases: true,
  }),
  twoTags: { 'first.md': note('First', 'tags: [aaa]\n'), 'second.md': note('Second', 'tags: [bbb]\n') },
  untagged: { 'first.md': note('First'), 'second.md': note('Second') },
  home: { 'home-note.md': note('Home note', 'tags: [home]\n') },
  spaces: { 'spaces.md': note('"Two  Spaces"', 'tags: [spaces]\n') },
} satisfies Record<string, Record<string, string>>;

/** A configured site title with a non-ASCII space, a double space, and a literal reference. */
const CONFIGURED_TITLE = 'Boundary\u00a0Sites  &lt; Name';

const CONFIGS: Partial<Record<keyof typeof CORPORA, string>> = { home: `title: ${CONFIGURED_TITLE}\n` };

const built = (corpus: keyof typeof CORPORA): Promise<string> =>
  buildCached({ files: CORPORA[corpus], config: CONFIGS[corpus] });

/** The root title must be read identically by the HTTP pass and the browser. */
const rootTitle = (title: string): RegExp[] => [
  new RegExp(`PASS browser-root — status=200 title="${title}" served-title="${title}"`),
  new RegExp(`PASS site-root — .*title="${title}"`),
  new RegExp(`PASS site-root-title — title="${title}"`),
  /14 passed, 0 failed/,
];

/** Rewrite one built file, asserting the rewrite applied. */
interface Mutation {
  file: string;
  rewrite(original: string): string;
}

const replace =
  (from: string | RegExp, to: string) =>
  (original: string): string =>
    original.replace(from, to);

function assertOutput(result: CheckResult, status: 0 | 1, expected: readonly RegExp[], absent: readonly RegExp[] = []): void {
  assert.equal(result.status === 0 ? 0 : 1, status, result.output);
  for (const pattern of expected) assert.match(result.output, pattern);
  for (const pattern of absent) assert.doesNotMatch(result.output, pattern);
}

const CLEAN = [/PASS browser-console — console-errors=0 page-errors=0/, /PASS browser-requests — responses=\d+ failed=0 non-get=0/];

beforeAll(async () => {
  // One at a time. The builds share no cache (`astro-cache-isolation.test.ts`),
  // but with them in parallel, cases below timed out in two full `verify` runs;
  // the cause is not established.
  for (const corpus of Object.keys(CORPORA) as (keyof typeof CORPORA)[]) await built(corpus);
}, 600_000);

interface BuiltCase {
  name: string;
  corpus: keyof typeof CORPORA;
  mutation?: Mutation;
  status: 0 | 1;
  expected: readonly RegExp[];
}

const PADDED_TITLE = '\u00a0Boundary  \u2003Sites\u00a0';

const BUILT_CASES: readonly BuiltCase[] = [
  {
    name: 'passes a real build and follows a tag larger than the client renders at once',
    corpus: 'big',
    status: 0,
    expected: [
      /PASS browser-root — status=200 title="[^"]+" served-title="[^"]+"/,
      /PASS browser-preview — \/notes\/[A-Za-z0-9-]+\/ panel-title="[^"]+ \([A-Za-z0-9-]+\)" panel-title-base="[^"]+" describedby="link-preview" target-status=200 target-title=".*" runtime-requests=\[worker=1 snapshot=1 wasm=1\]/,
      new RegExp(
        `PASS browser-tags — /tags/big-tag/ label="[^"]+" rows=${TAG_WINDOW_SIZE} static-rows=${BIG_TAG_NOTES} ` +
          `loaded=${BIG_TAG_NOTES} pages=${BIG_TAG_PAGES} more-clicks=${BIG_TAG_PAGES - 1} `,
      ),
      new RegExp(
        `INFO browser-tags-continuation — /tags/big-tag/ continued ${BIG_TAG_PAGES - 1} time\\(s\\), ending at ${BIG_TAG_NOTES} rows`,
      ),
      ...CLEAN,
      /14 passed, 0 failed/,
    ],
  },
  {
    name: 'examines every tag route the index lists',
    corpus: 'twoTags',
    status: 0,
    expected: [
      /PASS browser-tags — \/tags\/aaa\/ label="[^"]+" rows=1 static-rows=1 loaded=1 pages=1 more-clicks=0 .*routes-examined=2 .*observed-rows=1/,
      /14 passed, 0 failed/,
    ],
  },
  {
    name: 'validates a tag route it did not choose for the detail line',
    corpus: 'twoTags',
    mutation: { file: 'tags/bbb/index.html', rewrite: (html) => html.replaceAll('href="/notes/second/"', 'href="/notes/first/"') },
    status: 1,
    expected: [
      /FAIL browser-tags — \/tags\/bbb\/: window 1 rendered row\(s\) the static list does not name: \["\/notes\/second\/"\]/,
      /examined 2 of 2 routes/,
    ],
  },
  {
    name: 'fails a tag list that renders fewer rows than its static list names',
    corpus: 'twoTags',
    mutation: {
      file: 'tags/aaa/index.html',
      rewrite: replace('<div id="tag-static-list">', '<div id="tag-static-list"><a href="/notes/second/">Second</a>'),
    },
    status: 1,
    expected: [
      /FAIL browser-tags — \/tags\/aaa\/: the enhanced list rendered 1 of the static list's 2 row\(s\) before it stopped offering continuations; never rendered \["\/notes\/second\/"\]/,
    ],
  },
  {
    name: 'accepts a validated empty tag index',
    corpus: 'untagged',
    status: 0,
    expected: [
      /PASS tag-index — .*tag-routes=0, empty-state present/,
      /PASS browser-tags — the served tag index has no tags \(validated empty state\); there is no \/tags\/<tag>\/ route to open/,
      /13 passed, 0 failed/,
    ],
  },
  {
    name: 'fails a tag index that is not the supported empty state',
    corpus: 'untagged',
    mutation: {
      file: 'tags/index.html',
      rewrite: () => '<html><head><title>Tags</title></head><body><p class="notice">no facets rendered</p></body></html>',
    },
    status: 1,
    expected: [
      /FAIL tag-index — .*tag-routes=0, empty-state absent/,
      /FAIL browser-tags — the served tag index listed no \/tags\/<tag>\/ route to open/,
    ],
  },
  {
    name: 'compares an authored title at the HTML whitespace boundary',
    corpus: 'spaces',
    status: 0,
    expected: [
      /PASS browser-preview — \/notes\/spaces\/ panel-title="Two  Spaces" panel-title-base="Two  Spaces" describedby="link-preview" target-status=200 target-title="Two Spaces · Notes" runtime-requests=\[worker=1 snapshot=1 wasm=1\]/,
      /PASS browser-root — status=200/,
      /14 passed, 0 failed/,
    ],
  },
  {
    name: 'compares the configured site title at the HTML whitespace boundary, decoding it once',
    corpus: 'home',
    status: 0,
    expected: rootTitle('Boundary\u00a0Sites &lt; Name'),
  },
  {
    name: 'reads a non-ASCII title boundary the way document.title reports it',
    corpus: 'home',
    mutation: { file: 'index.html', rewrite: replace(/<title>[^<]*<\/title>/, `<title>${PADDED_TITLE}</title>`) },
    status: 0,
    expected: rootTitle('\u00a0Boundary \u2003Sites\u00a0'),
  },
];

test.concurrent.for<BuiltCase>(BUILT_CASES)(
  'the browser leg $name',
  { timeout: 120_000 },
  async ({ corpus, mutation, status, expected }) => {
    let dist = await built(corpus);
    if (mutation !== undefined) {
      dist = copyDist(dist, join(scratch(), 'dist'));
      const file = join(dist, mutation.file);
      const original = readFileSync(file, 'utf8');
      const changed = mutation.rewrite(original);
      assert.notEqual(changed, original, `the ${mutation.file} mutation must apply`);
      writeFileSync(file, changed);
    }
    const site = await serveDist(dist);
    try {
      const result = await runCheck(site.origin, ['--browser']);
      assert.equal(result.status === 0 ? 0 : 1, status, result.output);
      assertOutput(result, status, expected);
    } finally {
      await site.close();
    }
  },
);

/**
 * The browser leg's budget for every navigation and wait in these cases. Only
 * the stalled list waits it out; every other leg must finish inside it, so it
 * also bounds legs expected to PASS. At 2.5 s a passing leg turned FAIL while
 * the full suite saturated the host; 8 s leaves room for that and keeps the one
 * case that pays the budget short.
 */
const LEG_BUDGET_MS = 8_000;

interface FixtureCase {
  name: string;
  options: SiteOptions;
  expected: readonly RegExp[];
}

/** Hand-written sites the HTTP pass reads as healthy and only a browser can fail. */
const FIXTURE_CASES: readonly FixtureCase[] = [
  {
    name: 'a site with no client runtime that the HTTP pass calls green',
    options: { missing: ['/_astro/Layout.B6lCtURH.css'] },
    expected: [
      /PASS site-root —/,
      /PASS asset-chain —/,
      /PASS tag-route —/,
      /PASS browser-root — status=200/,
      /FAIL browser-preview — \/notes\/first-note\/ .*panel=absent/,
      /FAIL browser-tags — \/tags\/agent\/: .*observed region=absent browser-rows=0/,
      /FAIL browser-console — console-errors=1 page-errors=0/,
      /FAIL browser-requests — responses=\d+ failed=2 non-get=0 first=\["404 .*_astro\/Layout\.B6lCtURH\.css"/,
      /10 passed, 4 failed/,
    ],
  },
  {
    name: 'a tag list that never loads past its first page',
    options: { tagIndexHtml: STALL_TAG_INDEX_HTML, tagPages: { '/tags/stalled/': STALL_TAG_HTML } },
    expected: [
      /PASS tag-route — \/tags\/stalled\//,
      new RegExp(
        String.raw`FAIL browser-tags — /tags/stalled/: did not load past row 1 on continuation 1 ` +
          String.raw`\(page\.waitForFunction: Timeout ${LEG_BUDGET_MS}ms exceeded\.\); observed region=visible browser-rows=1 loaded=1`,
      ),
      ...CLEAN,
      /12 passed, 2 failed/,
    ],
  },
  {
    name: 'a window row the static list does not name, before the list slides it out',
    options: { tagIndexHtml: SLIDING_TAG_INDEX_HTML, tagPages: { '/tags/sliding/': SLIDING_TAG_HTML } },
    expected: [
      /FAIL browser-tags — \/tags\/sliding\/: window 1 rendered row\(s\) the static list does not name: \["\/notes\/wrong-tag\/"\] \(the static list names 2 row\(s\)\)/,
      /PASS tag-route — \/tags\/sliding\//,
      /12 passed, 2 failed/,
    ],
  },
];

test.concurrent.for<FixtureCase>(FIXTURE_CASES)(
  'the browser leg fails $name',
  { timeout: 120_000 },
  async ({ options, expected }) => {
    const result = await checkSite({ ...options, browser: true, timeoutMs: LEG_BUDGET_MS });
    assert.notEqual(result.status, 0, result.output);
    assertOutput(result, 1, expected);
  },
);

test.concurrent('a requested browser leg fails the run when no Chromium is installed', async () => {
  const site = await serveFixture(siteRoutes({}));
  try {
    const result = await runCheck(site.origin, ['--browser'], { PLAYWRIGHT_BROWSERS_PATH: scratch() });
    assert.notEqual(result.status, 0, result.output);
    assertOutput(
      result,
      1,
      [
        /PASS site-root —/,
        /PASS asset-chain —/,
        /PASS tag-route —/,
        /FAIL browser-launch — Chromium did not launch/,
        /9 passed, 1 failed/,
      ],
      [/PASS browser-root/],
    );
  } finally {
    await site.close();
  }
});

test.concurrent('the browser leg refuses a non-GET request before it reaches the origin', async () => {
  const upstream = await serveDist(await built('home'));
  let mutations = 0;
  const post = (from: string): string =>
    `fetch('/__method-probe', { method: 'POST', body: '${from}' }).catch(() => {});`;
  const scripts: Record<string, string> = {
    '/method-probe.js': `${post('from-document')}\nnew Worker('/method-probe-worker.js', { type: 'module' });`,
    '/method-probe-worker.js': post('from-worker'),
  };
  const proxy = createServer(async (request, response) => {
    const url = request.url ?? '/';
    if (url === '/__method-probe') {
      if (request.method === 'POST') mutations += 1;
      request.resume();
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('synthetic local mutation');
      return;
    }
    if (scripts[url] !== undefined) {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(scripts[url]);
      return;
    }
    const served = await fetch(upstream.origin + url);
    let bytes = Buffer.from(await served.arrayBuffer());
    const headers = Object.fromEntries(served.headers);
    delete headers['transfer-encoding'];
    if (url === '/') {
      bytes = Buffer.from(bytes.toString().replace('</body>', '<script src="/method-probe.js"></script></body>'));
    }
    headers['content-length'] = String(bytes.length);
    response.writeHead(served.status, headers);
    response.end(bytes);
  });
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  try {
    assertOutput(await runCheck(origin, ['--browser']), 1, [
      /FAIL browser-requests — responses=\d+ failed=0 non-get=2 first=\["POST http:\/\/127\.0\.0\.1:\d+\/__method-probe"/,
      /PASS browser-root — status=200/,
    ]);
    assert.equal(mutations, 0, 'the refused POSTs never reached the destination');

    const control = await fetch(`${origin}/__method-probe`, { method: 'POST', body: 'control' });
    assert.equal(control.status, 200);
    assert.equal(mutations, 1, 'the endpoint observes a POST that is not intercepted');
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((done) => proxy.close(() => done()));
    await upstream.close();
  }
}, 120_000);
