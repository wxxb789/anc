/**
 * Shared fixture server, CLI runner, and corpus builders for
 * `tests/check-deployed-site*.test.ts`.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TAG_PAGE_SIZE, TAG_WINDOW_SIZE } from '../../src/lib/tag-browser-model.ts';
import { buildAndServe, buildIn, removeWorkspace, serveDist, type ServedSite } from './browser-site.ts';

export const SNAPSHOT = '65a6ea8ce3e2abd69f21f8e48dba0942f9b9b107afd48d782d4f116bb9f4e87e';
export const WASM = '2ee8f3dab694532afc8840e07703127287662d08b74e6ff50491ce63f00d5752';

export const ROOT_HTML = `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><title>Example &amp; notes</title>
<script src="/_astro/theme-init.CZu62CeA.js"></script>
<link rel="stylesheet" href="/_astro/Layout.B6lCtURH.css">
<script type="module" src="/_astro/Layout.astro_astro_type_script_index_0_lang.CSj7qfff.js"></script>
</head><body>
<a href="/notes/first-note/">First note</a>
<a href="/notes/second-note/">Second note</a>
<a href="/notes/first-note/">First note again</a>
<a href="/recent/">Recent</a>
</body></html>`;

export const LAYOUT_JS = `const worker = new Worker("/_astro/snapshot-worker-BVa-dMgA.js", { type: "module" });`;

export const WORKER_JS = `const snapshot = "/data/site.${SNAPSHOT}.sqlite";
const wasm = "/wasm/sqlite3.${WASM}.wasm";`;

export const TAG_INDEX_HTML = `<html><head><title>Tags</title></head><body>
<nav class="site-nav"><a href="/tags/">Tags</a><a href="/graph/">Graph</a></nav>
<ul class="facet-list">
<li><a href="/tags/agent/">agent</a><span class="facet-count">1 note</span></li>
<li><a href="/tags/windows/">windows</a><span class="facet-count">1 note</span></li>
</ul>
</body></html>`;

export const TAG_HTML = `<html><head><title>Tag: agent</title></head><body>
<div class="note-grid"><article class="note-card"><h2>First note</h2></article></div>
</body></html>`;

export const EMPTY_TAG_INDEX_HTML = `<html><head><title>Tags</title></head><body>
<div class="section-heading"><h1 id="tags-title">Tags</h1><span>0 tags</span></div>
<p class="empty-state">This site has no tags yet.</p>
</body></html>`;

export const STALL_TAG_INDEX_HTML = `<html><head><title>Tags</title></head><body>
<ul class="facet-list">
<li><a href="/tags/stalled/">stalled</a><span class="facet-count">30 notes</span></li>
</ul>
</body></html>`;

export const STALL_TAG_HTML = `<html><head><title>Tag: stalled</title></head><body>
<div class="note-grid"><article class="note-card"><h2>First note</h2></article></div>
<div id="tag-static-list"><a href="/notes/first-note/">First note</a></div>
<section id="tag-browser">
<p id="tag-browser-current">stalled</p>
<p id="tag-browser-status"></p>
<ol id="tag-browser-results">
<li aria-setsize="30" aria-posinset="1"><a href="/notes/first-note/">First note</a></li>
</ol>
<button id="tag-browse-more" type="button">Load more</button>
</section>
</body></html>`;

export const SLIDING_TAG_INDEX_HTML = `<html><head><title>Tags</title></head><body>
<ul class="facet-list">
<li><a href="/tags/sliding/">sliding</a><span class="facet-count">2 notes</span></li>
</ul>
</body></html>`;

export const SLIDING_TAG_HTML = `<html><head><title>Tag: sliding</title></head><body>
<div class="note-grid"><article class="note-card"><h2>First</h2></article></div>
<div id="tag-static-list"><a href="/notes/first/">First</a><a href="/notes/second/">Second</a></div>
<section id="tag-browser">
<p id="tag-browser-current">sliding</p>
<p id="tag-browser-status"></p>
<ol id="tag-browser-results"></ol>
<button id="tag-browse-more" type="button">Load more</button>
<script>
const results = document.getElementById('tag-browser-results');
const more = document.getElementById('tag-browse-more');
function row(position, href) {
  const li = document.createElement('li');
  li.setAttribute('aria-setsize', '2');
  li.setAttribute('aria-posinset', String(position));
  const link = document.createElement('a');
  link.setAttribute('href', href);
  link.textContent = href;
  li.appendChild(link);
  return li;
}
results.append(row(1, '/notes/first/'), row(2, '/notes/wrong-tag/'));
more.addEventListener('click', () => {
  results.replaceChildren(row(2, '/notes/second/'));
  more.hidden = true;
});
</script>
</section>
</body></html>`;

export const BIG_TAG_NOTES = TAG_WINDOW_SIZE + TAG_PAGE_SIZE + 5;
export const BIG_TAG_PAGES = Math.ceil(BIG_TAG_NOTES / TAG_PAGE_SIZE);

const SCRIPT = fileURLToPath(new URL('../../scripts/check-deployed-site.ts', import.meta.url));
const SQLITE_HEADER = new TextEncoder().encode('SQLite format 3\u0000');

export interface ServedFixture {
  contentType: string;
  body: string | Uint8Array;
}

export interface SiteOptions {
  scriptContentType?: string;
  workerContentType?: string;
  tagIndexHtml?: string;
  tagPages?: Record<string, string>;
  browser?: boolean;
  timeoutMs?: number;
  missing?: readonly string[];
}

export function siteRoutes(options: SiteOptions = {}): Record<string, ServedFixture> {
  const scriptContentType = options.scriptContentType ?? 'application/javascript; charset=utf-8';
  const routes: Record<string, ServedFixture> = {
    '/': { contentType: 'text/html; charset=utf-8', body: ROOT_HTML },
    '/_astro/Layout.B6lCtURH.css': { contentType: 'text/css; charset=utf-8', body: '/* layout */' },
    '/_astro/theme-init.CZu62CeA.js': { contentType: scriptContentType, body: '/* theme */' },
    '/_astro/Layout.astro_astro_type_script_index_0_lang.CSj7qfff.js': {
      contentType: scriptContentType,
      body: LAYOUT_JS,
    },
    '/_astro/snapshot-worker-BVa-dMgA.js': {
      contentType: options.workerContentType ?? scriptContentType,
      body: WORKER_JS,
    },
    [`/data/site.${SNAPSHOT}.sqlite`]: { contentType: 'application/octet-stream', body: SQLITE_HEADER },
    [`/wasm/sqlite3.${WASM}.wasm`]: {
      contentType: 'application/wasm',
      body: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    },
    '/tags/': { contentType: 'text/html; charset=utf-8', body: options.tagIndexHtml ?? TAG_INDEX_HTML },
    '/tags/agent/': { contentType: 'text/html; charset=utf-8', body: TAG_HTML },
    '/notes/first-note/': {
      contentType: 'text/html; charset=utf-8',
      body: '<html><head><title>First note</title></head><body></body></html>',
    },
  };
  for (const path of options.missing ?? []) delete routes[path];
  for (const [path, body] of Object.entries(options.tagPages ?? {})) {
    routes[path] = { contentType: 'text/html; charset=utf-8', body };
  }
  return routes;
}

export async function serveFixture(
  routes: Record<string, ServedFixture>,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0];
    const fixture = routes[path];
    if (fixture === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': fixture.contentType });
    response.end(fixture.body);
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      const closing = Promise.withResolvers<void>();
      server.close((error) => (error ? closing.reject(error) : closing.resolve()));
      await closing.promise;
    },
  };
}

export interface CheckResult {
  readonly status: number | null;
  readonly output: string;
}

export async function runCheck(
  origin: string,
  extra: readonly string[] = [],
  env: Record<string, string> = {},
): Promise<CheckResult> {
  const child = spawn(process.execPath, [SCRIPT, '--origin', origin, ...extra], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk;
  });
  const completion = Promise.withResolvers<number | null>();
  child.on('error', completion.reject);
  child.on('close', completion.resolve);
  return { status: await completion.promise, output };
}

export async function checkSite(options: SiteOptions): Promise<CheckResult> {
  const site = await serveFixture(siteRoutes(options));
  const extra = [
    ...(options.browser === true ? ['--browser'] : []),
    ...(options.timeoutMs === undefined ? [] : ['--timeout', String(options.timeoutMs)]),
  ];
  try {
    return await runCheck(site.origin, extra);
  } finally {
    await site.close();
  }
}

export function taggedCorpus(options: {
  count: number;
  prefix: string;
  tag: string;
  titlePrefix: string;
  padWidth: number;
  includeAliases?: boolean;
}): Record<string, string> {
  const files: Record<string, string> = {
    'home-note.md': '---\ntitle: "Home note"\naliases: ["home-alias"]\n---\n\n# Home note\n\nBody of the home note.\n',
  };
  for (let index = 1; index <= options.count; index += 1) {
    const id = String(index).padStart(options.padWidth, '0');
    const aliasLine = options.includeAliases ? `aliases: ["alias-${id}"]\n` : '';
    files[`${options.prefix}-${id}.md`] =
      `---\ntitle: "${options.titlePrefix} ${id}"\n${aliasLine}tags: [${options.tag}]\n---\n\n# ${options.titlePrefix} ${id}\n\nBody for ${options.titlePrefix.toLowerCase()} ${id}.\n`;
  }
  return files;
}

export function twoTagCorpus(): Record<string, string> {
  return {
    'first.md': '---\ntitle: First\ntags: [aaa]\n---\n\nFirst body.\n',
    'second.md': '---\ntitle: Second\ntags: [bbb]\n---\n\nSecond body.\n',
  };
}

/** Build and serve a corpus, run `body`, and always close and clean up. */
export async function withBuiltSite<T>(
  files: Record<string, string>,
  body: (site: ServedSite) => Promise<T>,
): Promise<T> {
  const site = await buildAndServe(files);
  try {
    return await body(site);
  } finally {
    await site.close();
    removeWorkspace(site.workspace);
  }
}

/** Temporarily mutate a file in `dist/`, run `body`, and restore the original bytes. */
export async function withFileMutation<T>(
  filePath: string,
  mutate: (original: string) => string,
  body: () => Promise<T>,
): Promise<T> {
  const original = readFileSync(filePath, 'utf8');
  writeFileSync(filePath, mutate(original));
  try {
    return await body();
  } finally {
    writeFileSync(filePath, original);
  }
}

/** Build a site with a custom `publish.config.yaml` and run `--browser` against it. */
export async function checkConfiguredSite(configYaml: string): Promise<CheckResult> {
  const workspace = mkdtempSync(join(tmpdir(), 'anc-site-title-'));
  mkdirSync(join(workspace, 'notes'), { recursive: true });
  writeFileSync(join(workspace, 'notes', 'publish.config.yaml'), configYaml);
  const built = buildIn(workspace, { 'note.md': '---\ntitle: Note\n---\n\nBody.\n' }, 'dist');
  const site = await serveDist(built.dist);
  try {
    return await runCheck(site.origin, ['--browser']);
  } finally {
    await site.close();
    removeWorkspace(workspace);
  }
}
