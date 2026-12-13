/**
 * Opt-in `--browser` leg coverage for `scripts/check-deployed-site.ts`:
 * preview panels, tag-list continuations and sliding windows, failure modes,
 * non-GET interception, and HTML title whitespace/entity normalization.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

import { TAG_WINDOW_SIZE } from '../src/lib/tag-browser-model.ts';
import { buildSite, removeWorkspace, serveDist } from './support/browser-site.ts';
import {
  BIG_TAG_NOTES,
  BIG_TAG_PAGES,
  SLIDING_TAG_HTML,
  SLIDING_TAG_INDEX_HTML,
  STALL_TAG_HTML,
  STALL_TAG_INDEX_HTML,
  checkConfiguredSite,
  checkSite,
  runCheck,
  serveFixture,
  siteRoutes,
  taggedCorpus,
  twoTagCorpus,
  withBuiltSite,
  withFileMutation,
} from './support/deployed-site.ts';

test('the browser leg passes a real build and takes a tag continuation', async () => {
  const corpus = taggedCorpus({
    count: 21,
    prefix: 'browser-note',
    tag: 'browser-tag',
    titlePrefix: 'Browser note',
    padWidth: 2,
    includeAliases: true,
  });
  await withBuiltSite(corpus, async (site) => {
    const result = await runCheck(site.origin, ['--browser']);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /PASS browser-root — status=200 title="[^"]+" served-title="[^"]+"/);
    assert.match(
      result.output,
      /PASS browser-preview — \/notes\/[A-Za-z0-9-]+\/ panel-title="[^"]+ \([A-Za-z0-9-]+\)" panel-title-base="[^"]+" describedby="link-preview" target-status=200 target-title=".*" runtime-requests=\[worker=1 snapshot=1 wasm=1\]/,
    );
    assert.match(
      result.output,
      /PASS browser-tags — \/tags\/browser-tag\/ label="[^"]+" rows=21 static-rows=21 loaded=21 pages=3 more-clicks=2/,
    );
    assert.match(result.output, /INFO browser-tags-continuation — \/tags\/browser-tag\/ continued 2 time\(s\), ending at 21 rows/);
    assert.match(result.output, /PASS browser-console — console-errors=0 page-errors=0/);
    assert.match(result.output, /PASS browser-requests — responses=\d+ failed=0 non-get=0/);
    assert.match(result.output, /14 passed, 0 failed/);
  });
}, 180_000);

test('the browser leg follows a tag larger than the client renders at once', async () => {
  const corpus = taggedCorpus({
    count: BIG_TAG_NOTES,
    prefix: 'big-note',
    tag: 'big-tag',
    titlePrefix: 'Big note',
    padWidth: 3,
  });
  await withBuiltSite(corpus, async (site) => {
    const result = await runCheck(site.origin, ['--browser']);
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      new RegExp(
        `PASS browser-tags — /tags/big-tag/ label="[^"]+" rows=${TAG_WINDOW_SIZE} ` +
          `static-rows=${BIG_TAG_NOTES} loaded=${BIG_TAG_NOTES} pages=${BIG_TAG_PAGES} ` +
          `more-clicks=${BIG_TAG_PAGES - 1} `,
      ),
    );
    assert.match(
      result.output,
      new RegExp(
        `INFO browser-tags-continuation — /tags/big-tag/ continued ${BIG_TAG_PAGES - 1} ` +
          `time\\(s\\), ending at ${BIG_TAG_NOTES} rows`,
      ),
    );
    assert.match(result.output, /PASS browser-console — console-errors=0 page-errors=0/);
    assert.match(result.output, /PASS browser-requests — responses=\d+ failed=0 non-get=0/);
    assert.match(result.output, /14 passed, 0 failed/);
  });
}, 300_000);

test('the browser leg fails a site with no client runtime that the HTTP pass calls green', async () => {
  const result = await checkSite({
    browser: true,
    timeoutMs: 2500,
    missing: ['/_astro/Layout.B6lCtURH.css'],
  });
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /PASS site-root —/);
  assert.match(result.output, /PASS asset-chain —/);
  assert.match(result.output, /PASS tag-route —/);
  assert.match(result.output, /PASS browser-root — status=200/);
  assert.match(result.output, /FAIL browser-preview — \/notes\/first-note\/ .*panel=absent/);
  assert.match(result.output, /FAIL browser-tags — \/tags\/agent\/: .*observed region=absent browser-rows=0/);
  assert.match(result.output, /FAIL browser-console — console-errors=1 page-errors=0/);
  assert.match(
    result.output,
    /FAIL browser-requests — responses=\d+ failed=2 non-get=0 first=\["404 .*_astro\/Layout\.B6lCtURH\.css"/,
  );
  assert.match(result.output, /10 passed, 4 failed/);
}, 120_000);

test('the browser leg fails a tag list that never loads past its first page', async () => {
  const result = await checkSite({
    browser: true,
    timeoutMs: 2500,
    tagIndexHtml: STALL_TAG_INDEX_HTML,
    tagPages: { '/tags/stalled/': STALL_TAG_HTML },
  });
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /PASS tag-route — \/tags\/stalled\//);
  assert.match(
    result.output,
    /FAIL browser-tags — \/tags\/stalled\/: did not load past row 1 on continuation 1 \(page\.waitForFunction: Timeout 2500ms exceeded\.\); observed region=visible browser-rows=1 loaded=1/,
  );
  assert.match(result.output, /PASS browser-console — console-errors=0 page-errors=0/);
  assert.match(result.output, /PASS browser-requests — responses=\d+ failed=0 non-get=0/);
  assert.match(result.output, /12 passed, 2 failed/);
}, 60_000);

test('a requested browser leg fails the run when no Chromium is installed', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'anc-no-browsers-'));
  const site = await serveFixture(siteRoutes({}));
  try {
    const result = await runCheck(site.origin, ['--browser'], { PLAYWRIGHT_BROWSERS_PATH: cache });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /PASS site-root —/);
    assert.match(result.output, /PASS asset-chain —/);
    assert.match(result.output, /PASS tag-route —/);
    assert.match(result.output, /FAIL browser-launch — Chromium did not launch/);
    assert.doesNotMatch(result.output, /PASS browser-root/);
    assert.match(result.output, /9 passed, 1 failed/);
  } finally {
    await site.close();
    rmSync(cache, { recursive: true, force: true });
  }
}, 60_000);

test('the browser leg examines and validates every tag route the index lists', async () => {
  await withBuiltSite(twoTagCorpus(), async (site) => {
    const result = await runCheck(site.origin, ['--browser']);
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /PASS browser-tags — \/tags\/aaa\/ label="[^"]+" rows=1 static-rows=1 loaded=1 pages=1 more-clicks=0 .*routes-examined=2 .*observed-rows=1/,
    );
    assert.match(result.output, /14 passed, 0 failed/);
  });
}, 120_000);

test('the browser leg validates a tag route it did not choose for the detail line', async () => {
  await withBuiltSite(twoTagCorpus(), async (site) => {
    await withFileMutation(
      join(site.dist, 'tags/bbb/index.html'),
      (original) => {
        const changed = original.replaceAll('href="/notes/second/"', 'href="/notes/first/"');
        assert.notEqual(changed, original, 'the static-list mutation must apply');
        assert.doesNotMatch(changed, /href="\/notes\/second\/"/);
        return changed;
      },
      async () => {
        const result = await runCheck(site.origin, ['--browser']);
        assert.notEqual(result.status, 0, result.output);
        assert.match(
          result.output,
          /FAIL browser-tags — \/tags\/bbb\/: window 1 rendered row\(s\) the static list does not name: \["\/notes\/second\/"\]/,
        );
        assert.match(result.output, /examined 2 of 2 routes/);
      },
    );
  });
}, 120_000);

test('the browser leg fails a tag list that renders fewer rows than its static list names', async () => {
  const corpus = {
    'first.md': '---\ntitle: First\ntags: [aaa]\n---\n\nFirst body.\n',
    'second.md': '---\ntitle: Second\n---\n\nSecond body.\n',
  };
  await withBuiltSite(corpus, async (site) => {
    await withFileMutation(
      join(site.dist, 'tags/aaa/index.html'),
      (original) => {
        const changed = original.replace(
          '<div id="tag-static-list">',
          '<div id="tag-static-list"><a href="/notes/second/">Second</a>',
        );
        assert.notEqual(changed, original, 'the static-list mutation must apply');
        return changed;
      },
      async () => {
        const result = await runCheck(site.origin, ['--browser']);
        assert.notEqual(result.status, 0, result.output);
        assert.match(
          result.output,
          /FAIL browser-tags — \/tags\/aaa\/: the enhanced list rendered 1 of the static list's 2 row\(s\) before it stopped offering continuations; never rendered \["\/notes\/second\/"\]/,
        );
      },
    );
  });
}, 120_000);

test('the browser leg validates each window before the list slides it out', async () => {
  const result = await checkSite({
    browser: true,
    timeoutMs: 2500,
    tagIndexHtml: SLIDING_TAG_INDEX_HTML,
    tagPages: { '/tags/sliding/': SLIDING_TAG_HTML },
  });
  assert.notEqual(result.status, 0, result.output);
  assert.match(
    result.output,
    /FAIL browser-tags — \/tags\/sliding\/: window 1 rendered row\(s\) the static list does not name: \["\/notes\/wrong-tag\/"\] \(the static list names 2 row\(s\)\)/,
  );
  assert.match(result.output, /PASS tag-route — \/tags\/sliding\//);
  assert.match(result.output, /12 passed, 2 failed/);
}, 60_000);

test('a validated empty tag index is not a failure in the browser leg', async () => {
  const untagged = {
    'first.md': '---\ntitle: First\n---\n\nFirst body.\n',
    'second.md': '---\ntitle: Second\n---\n\nSecond body.\n',
  };
  await withBuiltSite(untagged, async (site) => {
    const result = await runCheck(site.origin, ['--browser']);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /PASS tag-index — .*tag-routes=0, empty-state present/);
    assert.match(
      result.output,
      /PASS browser-tags — the served tag index has no tags \(validated empty state\); there is no \/tags\/<tag>\/ route to open/,
    );
    assert.match(result.output, /13 passed, 0 failed/);
  });
}, 120_000);

test('a tag index that is not the supported empty state still fails the browser leg', async () => {
  const untagged = {
    'first.md': '---\ntitle: First\n---\n\nFirst body.\n',
    'second.md': '---\ntitle: Second\n---\n\nSecond body.\n',
  };
  await withBuiltSite(untagged, async (site) => {
    await withFileMutation(
      join(site.dist, 'tags/index.html'),
      () => '<html><head><title>Tags</title></head><body><p class="notice">no facets rendered</p></body></html>',
      async () => {
        const result = await runCheck(site.origin, ['--browser']);
        assert.notEqual(result.status, 0, result.output);
        assert.match(result.output, /FAIL tag-index — .*tag-routes=0, empty-state absent/);
        assert.match(result.output, /FAIL browser-tags — the served tag index listed no \/tags\/<tag>\/ route to open/);
      },
    );
  });
}, 120_000);

test('the browser leg refuses a non-GET request before it reaches the origin', async () => {
  const built = buildSite({ 'home-note.md': '---\ntitle: Home note\ntags: [home]\n---\n\nHome body.\n' });
  const upstream = await serveDist(built.dist);
  let mutations = 0;
  const proxy = createServer(async (request, response) => {
    if (request.url === '/__method-probe') {
      if (request.method === 'POST') mutations += 1;
      request.resume();
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('synthetic local mutation');
      return;
    }
    if (request.url === '/method-probe.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(
        "fetch('/__method-probe', { method: 'POST', body: 'from-document' }).catch(() => {});\n" +
          "new Worker('/method-probe-worker.js', { type: 'module' });",
      );
      return;
    }
    if (request.url === '/method-probe-worker.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end("fetch('/__method-probe', { method: 'POST', body: 'from-worker' }).catch(() => {});");
      return;
    }
    const served = await fetch(upstream.origin + request.url);
    let bytes = Buffer.from(await served.arrayBuffer());
    const headers = Object.fromEntries(served.headers);
    delete headers['transfer-encoding'];
    if (request.url === '/') {
      bytes = Buffer.from(bytes.toString().replace('</body>', '<script src="/method-probe.js"></script></body>'));
    }
    headers['content-length'] = String(bytes.length);
    response.writeHead(served.status, headers);
    response.end(bytes);
  });
  const listening = Promise.withResolvers<void>();
  proxy.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const { port } = proxy.address() as AddressInfo;
  try {
    const result = await runCheck(`http://127.0.0.1:${port}`, ['--browser']);
    assert.notEqual(result.status, 0, result.output);
    assert.match(
      result.output,
      /FAIL browser-requests — responses=\d+ failed=0 non-get=2 first=\["POST http:\/\/127\.0\.0\.1:\d+\/__method-probe"/,
    );
    assert.match(result.output, /PASS browser-root — status=200/);
    assert.equal(mutations, 0, 'the refused POSTs never reached the destination');

    const control = await fetch(`http://127.0.0.1:${port}/__method-probe`, { method: 'POST', body: 'control' });
    assert.equal(control.status, 200);
    assert.equal(mutations, 1, 'the endpoint observes a POST that is not intercepted');
  } finally {
    const closing = Promise.withResolvers<void>();
    proxy.close(() => closing.resolve());
    await closing.promise;
    await upstream.close();
    removeWorkspace(built.workspace);
  }
}, 120_000);

test('the browser leg compares an authored title at the HTML whitespace boundary', async () => {
  const corpus = {
    'spaces.md': '---\ntitle: "Two  Spaces"\ntags: [spaces]\n---\n\nTwo spaces are valid authored title content.\n',
  };
  await withBuiltSite(corpus, async (site) => {
    const result = await runCheck(site.origin, ['--browser']);
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /PASS browser-preview — \/notes\/spaces\/ panel-title="Two  Spaces" panel-title-base="Two  Spaces" describedby="link-preview" target-status=200 target-title="Two Spaces · Notes" runtime-requests=\[worker=1 snapshot=1 wasm=1\]/,
    );
    assert.match(result.output, /PASS browser-root — status=200/);
    assert.match(result.output, /14 passed, 0 failed/);
  });
}, 120_000);

test('the browser leg reads a non-ASCII title boundary the way document.title reports it', async () => {
  const padded = '\u00a0Boundary  \u2003Sites\u00a0';
  const built = buildSite({ 'home-note.md': '---\ntitle: Home note\n---\n\nHome body.\n' });
  const indexPath = join(built.dist, 'index.html');
  const html = readFileSync(indexPath, 'utf8');
  const replaced = html.replace(/<title>[^<]*<\/title>/, `<title>${padded}</title>`);
  assert.notEqual(replaced, html, 'the built home page carries a <title> to replace');
  assert.match(replaced, /<title>\u00a0Boundary  \u2003Sites\u00a0<\/title>/);
  writeFileSync(indexPath, replaced);
  const site = await serveDist(built.dist);
  try {
    const result = await runCheck(site.origin, ['--browser']);
    assert.equal(result.status, 0, result.output);
    assert.match(
      result.output,
      /PASS browser-root — status=200 title="\u00a0Boundary \u2003Sites\u00a0" served-title="\u00a0Boundary \u2003Sites\u00a0"/,
    );
    assert.match(result.output, /PASS site-root — .*title="\u00a0Boundary \u2003Sites\u00a0"/);
    assert.match(result.output, /PASS site-root-title — title="\u00a0Boundary \u2003Sites\u00a0"/);
    assert.match(result.output, /13 passed, 0 failed/);
  } finally {
    await site.close();
    removeWorkspace(built.workspace);
  }
}, 120_000);

test('the browser leg compares the site title at the HTML whitespace boundary', async () => {
  const result = await checkConfiguredSite('title: Boundary\u00a0Sites  Name\n');
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.output,
    /PASS browser-root — status=200 title="Boundary\u00a0Sites Name" served-title="Boundary\u00a0Sites Name"/,
  );
  assert.match(result.output, /PASS site-root — .*title="Boundary\u00a0Sites Name"/);
  assert.match(result.output, /13 passed, 0 failed/);
}, 120_000);

test('the browser leg compares a site title that spells a reference literally', async () => {
  const result = await checkConfiguredSite('title: Escaping &lt; Sites\n');
  assert.equal(result.status, 0, result.output);
  assert.match(
    result.output,
    /PASS browser-root — status=200 title="Escaping &lt; Sites" served-title="Escaping &lt; Sites"/,
  );
  assert.match(result.output, /PASS site-root — .*title="Escaping &lt; Sites"/);
  assert.match(result.output, /PASS site-root-title — title="Escaping &lt; Sites"/);
  assert.match(result.output, /13 passed, 0 failed/);
}, 120_000);
