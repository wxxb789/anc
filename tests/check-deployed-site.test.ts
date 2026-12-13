/**
 * Unit coverage for `scripts/deployed-site-inspect.ts` parsing, magic-byte/type
 * detection, HTML extraction, and HTTP-only CLI checks.
 *
 * The opt-in `--browser` leg lives in `tests/check-deployed-site-browser.test.ts`.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  DeployedCheckError,
  collectScriptUrls,
  findNoteRoutes,
  findSnapshotUrl,
  findTagRoutes,
  findTitle,
  findWasmUrl,
  findWorkerChunk,
  hasNonEmptyNoteList,
  hasSqliteMagic,
  hasWasmMagic,
  isPlausibleSnapshotContentType,
  isPlausibleWasmContentType,
  normalizeHeaders,
  normalizeTitleWhitespace,
  parseArguments,
  previewTitleBase,
  requireReference,
} from '../scripts/deployed-site-inspect.ts';
import { PREVIEW_TITLE_LIMIT, previewTitle } from '../src/lib/preview-model.ts';
import {
  EMPTY_TAG_INDEX_HTML,
  LAYOUT_JS,
  ROOT_HTML,
  SNAPSHOT,
  TAG_HTML,
  TAG_INDEX_HTML,
  WASM,
  WORKER_JS,
  checkSite,
} from './support/deployed-site.ts';

test('parseArguments accepts a bare origin and optional timeout', () => {
  assert.deepEqual(parseArguments(['--origin', 'https://example.org/']), {
    origin: 'https://example.org',
    timeoutMs: 15_000,
    browser: false,
  });
  assert.deepEqual(parseArguments(['--origin=https://example.org', '--timeout=2500']), {
    origin: 'https://example.org',
    timeoutMs: 2500,
    browser: false,
  });
});

test('parseArguments opts the browser leg in only when it is named', () => {
  assert.deepEqual(parseArguments(['--origin', 'https://example.org/', '--browser']), {
    origin: 'https://example.org',
    timeoutMs: 15_000,
    browser: true,
  });
  assert.throws(() => parseArguments(['--origin', 'https://example.org/', '--browser=false']), /unknown argument/);
});

test('previewTitleBase keeps the stored title and drops the alias group', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['Note title', 'Note title'],
    ['Note title (alpha, beta)', 'Note title'],
    ['Interval (half-open)', 'Interval'],
    ['  Spaced title  ', 'Spaced title'],
    ['…', '…'],
    ['Authored … (alpha, beta)', 'Authored …'],
    [`${'T'.repeat(PREVIEW_TITLE_LIMIT - 1)}…`, 'T'.repeat(PREVIEW_TITLE_LIMIT - 1)],
  ];
  for (const [input, expected] of cases) {
    assert.equal(previewTitleBase(input), expected);
  }
});

test('previewTitleBase keeps its prefix of the title previewTitle produces', () => {
  const cases = [
    { title: 'Note title', excerpt: '' },
    { title: 'Note title', excerpt: '', aliases: ['alpha', 'beta'] },
    { title: 'Interval (half-open)', excerpt: '', aliases: ['alias'] },
    { title: 'L'.repeat(PREVIEW_TITLE_LIMIT + 200), excerpt: '' },
    { title: 'L'.repeat(PREVIEW_TITLE_LIMIT + 200), excerpt: '', aliases: ['alpha', 'beta'] },
    { title: '…', excerpt: '' },
    { title: '…', excerpt: '', aliases: ['ellipsis-alias'] },
  ];
  for (const entry of cases) {
    const rendered = previewTitle(entry);
    const base = previewTitleBase(rendered);
    assert.ok(base !== '', `no base in ${JSON.stringify(entry.title.slice(0, 24))}`);
    assert.ok(entry.title.startsWith(base), `${JSON.stringify(base)} is not a prefix of the stored title`);
    assert.ok(rendered.length <= PREVIEW_TITLE_LIMIT, 'the producer bounded the panel title');
  }
  assert.equal(previewTitle(cases[5]), '…');
  assert.equal(previewTitleBase(previewTitle(cases[5])), '…');
  assert.equal(previewTitleBase(previewTitle(cases[6])), '…');
  assert.equal(previewTitleBase(previewTitle(cases[4])), 'L'.repeat(PREVIEW_TITLE_LIMIT - 1));
});

test('parseArguments rejects a missing, pathed, or unsupported origin', () => {
  assert.throws(() => parseArguments([]), DeployedCheckError);
  for (const [argv, pattern] of [
    [['--origin', 'https://example.org/notes/'], /no path/],
    [['--origin', 'ftp://example.org/'], /http or https/],
    [['--origin', 'not a url'], /not a URL/],
    [['--origin', 'https://example.org/', '--verbose'], /unknown argument/],
    [['--origin', 'https://example.org/', '--timeout', '0'], /positive number/],
  ] as const) {
    assert.throws(() => parseArguments([...argv]), pattern);
  }
});

test('normalizeHeaders lowercases names and keeps the last value', () => {
  const headers = normalizeHeaders([
    ['Content-Type', 'text/html; charset=utf-8'],
    ['Cache-Control', 'max-age=600'],
    ['content-type', 'application/octet-stream'],
  ]);
  assert.equal(headers.get('content-type'), 'application/octet-stream');
  assert.equal(headers.get('cache-control'), 'max-age=600');
  assert.equal(headers.get('missing'), undefined);
});

test('findTitle reads, trims, and entity-decodes a non-empty title', () => {
  assert.equal(findTitle(ROOT_HTML), 'Example & notes');
  assert.equal(findTitle('<title> Tag: agent · Notes </title>'), 'Tag: agent · Notes');
  assert.equal(findTitle('<title>   </title>'), undefined);
  assert.equal(findTitle('<html><body>no title</body></html>'), undefined);
});

test('findTitle decodes an escaped reference exactly once, as the HTML tokenizer does', () => {
  assert.equal(findTitle('<title>Escaping &amp;lt; Sites</title>'), 'Escaping &lt; Sites');
  assert.equal(findTitle('<title>&amp;amp;</title>'), '&amp;');
  assert.equal(findTitle('<title>&lt;b&gt;</title>'), '<b>');
});

test('findTitle collapses ASCII whitespace and preserves every other code point', () => {
  for (const [input, expected] of [
    ['a  b', 'a b'],
    ['a\t\n\f\rb', 'a b'],
    ['  a b  ', 'a b'],
    ['a\u00a0\u00a0b', 'a\u00a0\u00a0b'],
    ['a\u2003b', 'a\u2003b'],
  ] as const) {
    assert.equal(normalizeTitleWhitespace(input), expected);
  }
  assert.equal(findTitle('<title>Two  Spaces</title>'), 'Two Spaces');
  assert.equal(findTitle('<title>Two\u00a0\u00a0Spaces</title>'), 'Two\u00a0\u00a0Spaces');
  assert.equal(normalizeTitleWhitespace(normalizeTitleWhitespace('a  b')), 'a b');
});

test('normalizeTitleWhitespace strips ASCII whitespace only, never a non-ASCII space', () => {
  for (const [input, expected] of [
    ['\u00a0Title\u00a0', '\u00a0Title\u00a0'],
    ['\u2003Title\u2003', '\u2003Title\u2003'],
    ['\n\u00a0Title\u00a0\n', '\u00a0Title\u00a0'],
    [' \u00a0Title\u00a0 ', '\u00a0Title\u00a0'],
    ['\u00a0Boundary  \u2003Sites\u00a0', '\u00a0Boundary \u2003Sites\u00a0'],
    ['\u00a0\u2003\t\n', '\u00a0\u2003'],
    ['\u00a0', '\u00a0'],
    [' \t\n\f\r ', ''],
  ] as const) {
    assert.equal(normalizeTitleWhitespace(input), expected);
  }
  assert.equal(normalizeTitleWhitespace(normalizeTitleWhitespace('\u00a0Title\u00a0')), '\u00a0Title\u00a0');
  assert.equal(findTitle('<title>\u00a0Title\u00a0</title>'), '\u00a0Title\u00a0');
  assert.equal(findTitle('<title>\u2003Title\u2003</title>'), '\u2003Title\u2003');
});

test('collectScriptUrls keeps local scripts and skips stylesheets and external scripts', () => {
  assert.deepEqual(collectScriptUrls(ROOT_HTML), [
    '/_astro/theme-init.CZu62CeA.js',
    '/_astro/Layout.astro_astro_type_script_index_0_lang.CSj7qfff.js',
  ]);
  assert.deepEqual(
    collectScriptUrls('<script src="https://cdn.example.org/lib.js"></script><script src="/app.js"></script>'),
    ['/app.js'],
  );
});

test('findSnapshotUrl matches only the 64-hex content-addressed name', () => {
  assert.equal(findSnapshotUrl(WORKER_JS), `/data/site.${SNAPSHOT}.sqlite`);
  assert.equal(findSnapshotUrl(`/data/site.${SNAPSHOT.slice(1)}.sqlite`), undefined);
  assert.equal(findSnapshotUrl(`/data/site.${SNAPSHOT.toUpperCase()}.sqlite`), undefined);
  assert.equal(findSnapshotUrl('/data/site.sqlite'), undefined);
});

test('findWasmUrl matches only the 64-hex content-addressed name', () => {
  assert.equal(findWasmUrl(WORKER_JS), `/wasm/sqlite3.${WASM}.wasm`);
  assert.equal(findWasmUrl('/wasm/sqlite3.wasm'), undefined);
});

test('findWorkerChunk accepts the absolute and relative reference shapes', () => {
  assert.equal(findWorkerChunk(LAYOUT_JS), '/_astro/snapshot-worker-BVa-dMgA.js');
  assert.equal(
    findWorkerChunk('new URL("./snapshot-worker-BVa-dMgA.js", import.meta.url)'),
    './snapshot-worker-BVa-dMgA.js',
  );
  assert.equal(findWorkerChunk('no worker here'), undefined);
});

test('requireReference fails loudly when no served text names the asset', () => {
  assert.equal(
    requireReference('snapshot', findSnapshotUrl, [ROOT_HTML, LAYOUT_JS, WORKER_JS]),
    `/data/site.${SNAPSHOT}.sqlite`,
  );
  assert.throws(
    () => requireReference('snapshot', findSnapshotUrl, [ROOT_HTML, LAYOUT_JS]),
    (error: unknown) => error instanceof DeployedCheckError && /no snapshot reference found/.test(error.message),
  );
});

test('SQLite magic is the exact 16-byte header and nothing shorter', () => {
  const header = new TextEncoder().encode('SQLite format 3\u0000');
  assert.equal(header.length, 16);
  assert.equal(hasSqliteMagic(header), true);
  assert.equal(hasSqliteMagic(new TextEncoder().encode('SQLite format 3\u0000rest')), true);
  assert.equal(hasSqliteMagic(new TextEncoder().encode('SQLite format 3')), false);
  assert.equal(hasSqliteMagic(new Uint8Array(0)), false);
  assert.equal(hasSqliteMagic(new TextEncoder().encode('SQLite format 2\u0000')), false);
});

test('WASM magic is exactly \\0asm', () => {
  assert.equal(hasWasmMagic(new Uint8Array([0x00, 0x61, 0x73, 0x6d])), true);
  assert.equal(hasWasmMagic(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01])), true);
  assert.equal(hasWasmMagic(new Uint8Array([0x00, 0x61, 0x73])), false);
  assert.equal(hasWasmMagic(new TextEncoder().encode('asm')), false);
  assert.equal(hasWasmMagic(new Uint8Array(0)), false);
});

test('snapshot content types accept what static hosts honestly serve and reject HTML', () => {
  assert.equal(isPlausibleSnapshotContentType('application/octet-stream'), true);
  assert.equal(isPlausibleSnapshotContentType('application/vnd.sqlite3'), true);
  assert.equal(isPlausibleSnapshotContentType('application/octet-stream; charset=binary'), true);
  assert.equal(isPlausibleSnapshotContentType('text/html; charset=utf-8'), false);
  assert.equal(isPlausibleSnapshotContentType(undefined), false);
});

test('WASM content types accept application/wasm and reject HTML', () => {
  assert.equal(isPlausibleWasmContentType('application/wasm'), true);
  assert.equal(isPlausibleWasmContentType('application/octet-stream'), true);
  assert.equal(isPlausibleWasmContentType('text/html'), false);
  assert.equal(isPlausibleWasmContentType(undefined), false);
});

test('findTagRoutes reads only the facet list, not the surrounding navigation', () => {
  assert.deepEqual(findTagRoutes(TAG_INDEX_HTML), ['/tags/agent/', '/tags/windows/']);
  assert.deepEqual(findTagRoutes('<nav><a href="/tags/agent/">agent</a></nav>'), []);
});

test('hasNonEmptyNoteList requires both the grid and a card inside it', () => {
  assert.equal(hasNonEmptyNoteList(TAG_HTML), true);
  assert.equal(hasNonEmptyNoteList('<div class="note-grid"></div>'), false);
  assert.equal(hasNonEmptyNoteList('<article class="note-card"></article>'), false);
});

test('findNoteRoutes returns unique note routes and ignores other links', () => {
  assert.deepEqual(findNoteRoutes(ROOT_HTML), ['/notes/first-note/', '/notes/second-note/']);
});

test('a site serving JavaScript as text/javascript passes every asset check', async () => {
  const result = await checkSite({ scriptContentType: 'text/javascript; charset=utf-8' });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /PASS hashed-asset — .*content-type=text\/javascript/);
  assert.match(result.output, /PASS asset-chain — .*snapshot-worker-BVa-dMgA\.js/);
  assert.match(result.output, /9 passed, 0 failed/);
});

test('a worker served as text/plain fails the asset chain', async () => {
  const result = await checkSite({ workerContentType: 'text/plain; charset=utf-8' });
  assert.notEqual(result.status, 0, result.output);
  assert.match(
    result.output,
    /FAIL asset-chain — snapshot worker \/_astro\/snapshot-worker-BVa-dMgA\.js is not a JavaScript module: .*content-type=text\/plain/,
  );
});

test('a tag index with the supported empty state passes without a tag route', async () => {
  const result = await checkSite({ tagIndexHtml: EMPTY_TAG_INDEX_HTML });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /PASS tag-index — .*tag-routes=0, empty-state present/);
  assert.doesNotMatch(result.output, /FAIL tag-route —/);
  assert.match(result.output, /8 passed, 0 failed/);
});

test('the browser leg is opt-in: the default run reports no browser line', async () => {
  const result = await checkSite({});
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /browser/);
});
