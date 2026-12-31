/**
 * The Content-Security-Policy reaches the reader, with or without `_headers`.
 *
 * `public/_headers` is Cloudflare Pages' format. GitHub Pages — the documented
 * zero-secret path — and any plain static server ignore it, so without a
 * `<meta http-equiv>` those hosts serve the site with no policy at all. This
 * file gates both halves of that fix, and then the host that does apply the file:
 *
 * 1. **Equality.** Every built page carries exactly one meta policy, placed
 *    before any script or stylesheet, equal to the `/*` rule's policy in
 *    `public/_headers` minus the directives CSP3 forbids in a meta element
 *    (`frame-ancestors`, `report-uri`, `report-to`, `sandbox`). The expected
 *    value is computed here from the file, not copied from the layout.
 * 2. **Enforcement.** The site is served with **no headers at all**, and the
 *    page still runs — theme init, the search dialog, a lazy preview through
 *    the Worker and WASM — with no CSP violation. A page with an inline script
 *    injected into its built HTML reports that script blocked, which is the
 *    control proving the meta element, not the server, is what enforces it.
 * 3. **Served header.** A server applying the built `_headers` sends each route
 *    the policy that file declares for it, and the page's resources load under
 *    it. The meta element cannot stand in here: it drops `frame-ancestors`.
 *    `anc preview` sends no headers (`scripts/preview-site.ts`), so the server
 *    is the test one.
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, test } from 'vitest';
import type { Page } from 'playwright';

import { applyRules, headerRules, serveDist, shippedHeaders } from './support/browser-site.ts';
import { useBrowser } from './support/browser.ts';
import { buildCached, copyDist } from './support/build-cache.ts';
import { filesUnder } from './support/fs-tree.ts';
import { runtimeCorpus } from './support/preview-site.ts';
import { useScratch } from './support/scratch.ts';

const META_UNSUPPORTED = ['frame-ancestors', 'report-uri', 'report-to', 'sandbox'];

const browser = useBrowser();
const scratch = useScratch('anc-csp-');
let dist = '';

beforeAll(async () => {
  dist = await buildCached({ files: runtimeCorpus() });
}, 600_000);

function expectedPolicy(): string {
  const header = shippedHeaders()['Content-Security-Policy'];
  assert.ok(header, 'public/_headers declares no site-wide Content-Security-Policy');
  const directives = header.split(';').map((directive) => directive.trim()).filter(Boolean);
  // The control that keeps the subtraction meaningful: the header has to carry
  // at least one directive a meta policy cannot, or "minus" subtracts nothing.
  assert.ok(
    directives.some((directive) => META_UNSUPPORTED.includes(directive.split(/\s+/)[0]!)),
    'the shipped header carries no meta-unsupported directive, so the subtraction is untested',
  );
  return directives.filter((directive) => !META_UNSUPPORTED.includes(directive.split(/\s+/)[0]!)).join('; ');
}

/** Collect every CSP violation the page reports, from before its first byte. */
async function recordViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = window as unknown as { __violations: string[] };
    state.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      state.__violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
}

async function violations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __violations: string[] }).__violations);
}

test('every built page carries the _headers policy as a meta element, minus what meta cannot carry', () => {
  const expected = expectedPolicy();
  const pages = filesUnder(dist)
    .filter((path) => path.endsWith('.html') && !path.startsWith('pagefind/'))
    .map((path) => join(dist, path));
  assert.ok(pages.length > 0, 'the build produced no HTML, so this gate read nothing');
  for (const file of pages) {
    const html = readFileSync(file, 'utf8');
    const metas = [...html.matchAll(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"\s*\/?>/gi)];
    assert.equal(metas.length, 1, `${file}: expected exactly one meta CSP, found ${metas.length}`);
    const content = metas[0]![1]!.replaceAll('&#39;', "'").replaceAll('&apos;', "'");
    assert.equal(content, expected, `${file}: the meta policy differs from public/_headers`);
    for (const directive of META_UNSUPPORTED) {
      assert.ok(!content.includes(directive), `${file}: the meta policy carries ${directive}, which meta ignores`);
    }
    // A meta policy governs only what the parser meets after it.
    const at = metas[0]!.index!;
    const firstResource = html.search(/<script\b|<link\b[^>]*rel="stylesheet"|<style\b/i);
    assert.ok(firstResource === -1 || at < firstResource, `${file}: a script or stylesheet precedes the meta CSP`);
  }
});

test('served with no headers, the page runs under the meta policy and blocks an injected inline script', async () => {
  // A host that ignores `_headers`: the server applies an empty rule file. A
  // private copy, because one page gets an injected script.
  const workspace = scratch();
  const served = copyDist(dist, join(workspace, 'dist'));
  const noHeaders = join(workspace, 'no-headers');
  writeFileSync(noHeaders, '', 'utf8');
  const file = join(served, 'notes', 'beta', 'index.html');
  const injected = readFileSync(file, 'utf8').replace('</head>', '<script>window.__inlineRan = true;</script></head>');
  writeFileSync(file, injected, 'utf8');
  const server = await serveDist(served, { headersFile: noHeaders });
  try {
    await browser.withPage(async (page) => {
      await recordViolations(page);
      const response = await page.goto(`${server.origin}/notes/alpha/`, { waitUntil: 'load' });
      assert.equal(response?.headers()['content-security-policy'], undefined, 'the server sent a CSP header');
      // Theme init is the render-blocking external script; it sets `data-js`.
      assert.equal(await page.evaluate(() => document.documentElement.dataset['js']), 'on', 'theme init did not run');
      // The Worker, WASM, and snapshot run under `worker-src`, `script-src
      // 'wasm-unsafe-eval'`, and `connect-src`: the directives most likely to bite.
      await page.locator('article a[href="/notes/beta/"]').first().hover();
      await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 30_000 });
      await page.keyboard.press('/');
      await page.locator('#search-dialog').waitFor({ state: 'visible', timeout: 30_000 });
      await page.fill('#search-input', 'Beta');
      await page.locator('#search-results a').first().waitFor({ state: 'visible', timeout: 30_000 });
      assert.deepEqual(await violations(page), [], 'the shipped site violates its own meta policy');

      // The control: an inline script after the meta element is blocked by it.
      await page.goto(`${server.origin}/notes/beta/`, { waitUntil: 'load' });
      assert.equal(
        await page.evaluate(() => (window as unknown as { __inlineRan?: boolean }).__inlineRan ?? false),
        false,
        'an inline script ran on a page served without headers, so the meta policy is not enforced',
      );
      assert.ok(
        (await violations(page)).some((entry) => entry.startsWith('script-src')),
        'the blocked inline script reported no script-src violation',
      );
    });
  } finally {
    await server.close();
  }
}, 120_000);

/** One route per page shell that loads its own scripts; `preview` also runs the lazy runtime. */
const ROUTES: readonly { route: string; preview?: string }[] = [
  { route: '/' },
  { route: '/notes/alpha/', preview: 'beta' },
  { route: '/graph/' },
  { route: '/tags/' },
];

test('served under the built _headers, each route carries its declared policy and loads under it', async () => {
  const headersFile = join(dist, '_headers');
  const rules = headerRules(readFileSync(headersFile, 'utf8'));
  const server = await serveDist(dist, { headersFile });
  try {
    await browser.withPage(async (page) => {
      await recordViolations(page);
      const broken: string[] = [];
      page.on('requestfailed', (request) => broken.push(`${request.url()} ${request.failure()?.errorText}`));
      page.on('response', (response) => {
        if (response.status() >= 400) broken.push(`${response.url()} ${response.status()}`);
      });
      for (const { route, preview } of ROUTES) {
        const declared = applyRules(rules, route)['Content-Security-Policy'];
        assert.ok(declared, `${route}: the built _headers declares no Content-Security-Policy`);
        // The build publishes `public/_headers` unchanged, so the two may not drift.
        assert.equal(declared, shippedHeaders()['Content-Security-Policy'], `${route}: the build changed the policy`);

        // Idle, so the next navigation cannot abort a late request and read as a failure.
        const response = await page.goto(`${server.origin}${route}`, { waitUntil: 'networkidle' });
        assert.equal(response?.status(), 200, `${route}: not served`);
        assert.equal(response.headers()['content-security-policy'], declared, `${route}: served another policy`);

        assert.equal(await page.evaluate(() => document.documentElement.dataset['js']), 'on', `${route}: no script ran`);
        assert.ok(await page.evaluate(() => document.styleSheets.length > 0), `${route}: no stylesheet applied`);
        if (preview !== undefined) {
          await page.locator(`article a[href="/notes/${preview}/"]`).first().hover();
          await page.locator('#link-preview').waitFor({ state: 'visible', timeout: 30_000 });
        }
        assert.deepEqual(await violations(page), [], `${route}: blocked by the served policy`);
        assert.deepEqual(broken, [], `${route}: a resource did not load`);
      }
    });
  } finally {
    await server.close();
  }
}, 120_000);
