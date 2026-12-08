/**
 * Post-deployment check against a live origin.
 *
 * Discovers and verifies the served asset chain from a live origin using
 * read-only GET requests:
 *
 *   `/` HTML -> `/_astro/Layout*.js` -> `/_astro/snapshot-worker-*.js`
 *       -> `/data/site.<sha256>.sqlite` and `/wasm/sqlite3.<sha256>.wasm`
 *
 * Pure parsers/validators live in `./deployed-site-inspect.ts` and the opt-in
 * `--browser` Chromium leg lives in `./deployed-site-browser.ts`.
 *
 * Usage:
 *   node scripts/check-deployed-site.ts --origin https://example.org/
 *   node scripts/check-deployed-site.ts --origin https://example.org/ --browser
 *
 * Exits 0 when every assertion passes, 1 otherwise. Informational lines
 * (`INFO`) report measured host behaviour and never fail the run.
 */

import { fileURLToPath } from 'node:url';
import { runBrowserLeg } from './deployed-site-browser.ts';
import {
  DeployedCheckError,
  collectScriptUrls,
  findNoteRoutes,
  findSnapshotUrl,
  findTagRoutes,
  findTitle,
  findWasmUrl,
  findWorkerChunk,
  hasEmptyFacetState,
  hasNonEmptyNoteList,
  hasSqliteMagic,
  hasWasmMagic,
  isPlausibleJavaScriptContentType,
  isPlausibleSnapshotContentType,
  isPlausibleWasmContentType,
  normalizeHeaders,
  parseArguments,
  requireReference,
} from './deployed-site-inspect.ts';

interface Probe {
  requestUrl: string;
  finalUrl: string;
  status: number;
  headers: Map<string, string>;
  bytes: Uint8Array;
  text: string;
}

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

const BROWSER_ACCEPT_ENCODING = 'gzip, deflate, br';

function contentType(probe: Probe): string | undefined {
  return probe.headers.get('content-type');
}

function isHtml(probe: Probe): boolean {
  return /^text\/html\b/i.test(contentType(probe) ?? '');
}

function describe(probe: Probe): string {
  return [
    `status=${probe.status}`,
    `content-type=${contentType(probe) ?? '(none)'}`,
    `content-encoding=${probe.headers.get('content-encoding') ?? 'identity'}`,
    `cache-control=${probe.headers.get('cache-control') ?? '(none)'}`,
    `content-length=${probe.headers.get('content-length') ?? '(none)'}`,
    `decoded-bytes=${probe.bytes.length}`,
  ].join(' ');
}

async function probe(url: string, timeoutMs: number, acceptEncoding = BROWSER_ACCEPT_ENCODING): Promise<Probe> {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      accept: 'text/html,application/xhtml+xml,application/javascript,application/wasm,*/*;q=0.8',
      'accept-encoding': acceptEncoding,
      'user-agent': 'anc-check-deployed-site/1',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    requestUrl: url,
    finalUrl: response.url === '' ? url : response.url,
    status: response.status,
    headers: normalizeHeaders(response.headers),
    bytes,
    text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
  };
}

interface TextSource {
  sourceUrl: string;
  text: string;
}

interface Discovery {
  snapshotUrl: string;
  wasmUrl: string;
  chain: string[];
  scripts: Array<{ url: string; probe: Probe }>;
}

async function discover(
  origin: string,
  root: Probe,
  timeoutMs: number,
): Promise<Discovery> {
  const chain = ['/'];
  const sources: TextSource[] = [{ sourceUrl: `${origin}/`, text: root.text }];
  const scripts: Array<{ url: string; probe: Probe }> = [];

  for (const reference of collectScriptUrls(root.text)) {
    const url = new URL(reference, `${origin}/`).href;
    const asset = await probe(url, timeoutMs);
    scripts.push({ url, probe: asset });
    chain.push(new URL(url).pathname);
    sources.push({ sourceUrl: url, text: asset.text });
  }

  const findWithSource = (
    finder: (text: string) => string | undefined,
  ): { value: string; sourceUrl: string } | undefined => {
    for (const source of sources) {
      const value = finder(source.text);
      if (value !== undefined) return { value, sourceUrl: source.sourceUrl };
    }
    return undefined;
  };

  const worker = findWithSource(findWorkerChunk);
  if (worker !== undefined) {
    const workerUrl = new URL(worker.value, worker.sourceUrl).href;
    const asset = await probe(workerUrl, timeoutMs);
    chain.push(new URL(workerUrl).pathname);
    if (asset.status !== 200 || !isPlausibleJavaScriptContentType(contentType(asset))) {
      throw new DeployedCheckError(
        `snapshot worker ${new URL(workerUrl).pathname} is not a JavaScript module: ` +
          `${describe(asset)} (followed ${chain.join(' -> ')})`,
      );
    }
    sources.push({ sourceUrl: workerUrl, text: asset.text });
  }

  const texts = sources.map((source) => source.text);
  try {
    return {
      snapshotUrl: requireReference('snapshot', findSnapshotUrl, texts),
      wasmUrl: requireReference('WASM', findWasmUrl, texts),
      chain,
      scripts,
    };
  } catch (error) {
    throw new DeployedCheckError(
      `${error instanceof Error ? error.message : String(error)} (followed ${chain.join(' -> ')})`,
    );
  }
}

function usage(): string {
  return [
    'Usage: node scripts/check-deployed-site.ts --origin <url> [--timeout <ms>] [--browser]',
    '',
    'Read-only post-deployment check: GET requests only, no credentials, no writes.',
    '--browser adds a Chromium leg (Playwright) asserting a hover preview, no console',
    'or request error, and tag browsing against the same origin.',
    'Exits 0 when every assertion passes, 1 otherwise.',
  ].join('\n');
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage());
    return 0;
  }

  const { origin, timeoutMs, browser: browserLeg } = parseArguments(argv);
  const checks: CheckResult[] = [];
  const record = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
  };
  const info = (name: string, detail: string): void => {
    console.log(`INFO ${name} — ${detail}`);
  };

  console.log(`origin: ${origin}`);

  const root = await probe(`${origin}/`, timeoutMs);
  record(
    'site-root',
    root.status === 200 && isHtml(root),
    `${describe(root)} title=${JSON.stringify(findTitle(root.text) ?? '')}`,
  );

  const title = findTitle(root.text);
  record('site-root-title', title !== undefined, `title=${JSON.stringify(title ?? '')}`);

  let discovery: Discovery | undefined;
  try {
    discovery = await discover(origin, root, timeoutMs);
    record(
      'asset-chain',
      true,
      `${discovery.chain.join(' -> ')} -> ${discovery.snapshotUrl} ; ${discovery.wasmUrl}`,
    );
  } catch (error) {
    record('asset-chain', false, error instanceof Error ? error.message : String(error));
  }

  if (discovery !== undefined) {
    const snapshot = await probe(`${origin}${discovery.snapshotUrl}`, timeoutMs);
    record(
      'snapshot',
      snapshot.status === 200 &&
        isPlausibleSnapshotContentType(contentType(snapshot)) &&
        snapshot.bytes.length > 0 &&
        hasSqliteMagic(snapshot.bytes),
      `${describe(snapshot)} magic=${JSON.stringify(
        new TextDecoder('latin1').decode(snapshot.bytes.slice(0, 16)),
      )}`,
    );

    const wasm = await probe(`${origin}${discovery.wasmUrl}`, timeoutMs);
    record(
      'wasm',
      wasm.status === 200 &&
        isPlausibleWasmContentType(contentType(wasm)) &&
        wasm.bytes.length > 0 &&
        hasWasmMagic(wasm.bytes),
      `${describe(wasm)} magic=${JSON.stringify(
        new TextDecoder('latin1').decode(wasm.bytes.slice(0, 4)),
      )}`,
    );

    const hashed = discovery.scripts.find((script) => /\/_astro\/Layout[^/]*\.js$/.test(script.url));
    if (hashed === undefined) {
      record('hashed-asset', false, 'no /_astro/Layout*.js was referenced by the served page');
    } else {
      const cache = hashed.probe.headers.get('cache-control') ?? '(none)';
      record(
        'hashed-asset',
        hashed.probe.status === 200 && isPlausibleJavaScriptContentType(contentType(hashed.probe)),
        `${describe(hashed.probe)} immutable=${/\bimmutable\b/i.test(cache) ? 'yes' : 'no'}`,
      );
    }
  }

  const tagIndex = await probe(`${origin}/tags/`, timeoutMs);
  const tagIndexOk = tagIndex.status === 200 && isHtml(tagIndex);
  const tagRoutes = tagIndexOk ? findTagRoutes(tagIndex.text) : [];
  // The validated empty state, carried into the browser leg rather than left to
  // be re-derived there: it is a healthy index that says the site has no tags,
  // which is a supported generated state and not a missing route.
  const tagEmpty = tagIndexOk && tagRoutes.length === 0 && hasEmptyFacetState(tagIndex.text);
  record(
    'tag-index',
    tagIndexOk && (tagRoutes.length > 0 || tagEmpty),
    `${describe(tagIndex)} tag-routes=${tagRoutes.length}${
      tagRoutes.length === 0 ? `, empty-state ${tagEmpty ? 'present' : 'absent'}` : ''
    }`,
  );

  if (tagRoutes.length > 0) {
    const route = tagRoutes[0];
    const tag = await probe(`${origin}${route}`, timeoutMs);
    record(
      'tag-route',
      tag.status === 200 && isHtml(tag) && hasNonEmptyNoteList(tag.text) && findTitle(tag.text) !== undefined,
      `${route} ${describe(tag)} title=${JSON.stringify(findTitle(tag.text) ?? '')} note-list=${
        hasNonEmptyNoteList(tag.text) ? 'non-empty' : 'empty-or-absent'
      }`,
    );
  }

  const noteRoutes = findNoteRoutes(root.text);
  if (noteRoutes.length > 0) {
    const route = noteRoutes[0];
    const note = await probe(`${origin}${route}`, timeoutMs);
    record(
      'note-route',
      note.status === 200 && isHtml(note) && findTitle(note.text) !== undefined,
      `${route} ${describe(note)} title=${JSON.stringify(findTitle(note.text) ?? '')}`,
    );
  } else {
    record('note-route', false, 'no /notes/<slug>/ link on / to follow');
  }

  const cspHeader = root.headers.get('content-security-policy');
  const cspMeta = /<meta\b[^>]*http-equiv="Content-Security-Policy"/i.test(root.text);
  info(
    '_headers',
    cspHeader !== undefined
      ? 'Content-Security-Policy response header is present (the host applied public/_headers)'
      : `no Content-Security-Policy response header${cspMeta ? '; only the page <meta> policy survives' : ''} (public/_headers is a Cloudflare Pages file; this host did not apply it)`,
  );

  const brotliOnly = await probe(`${origin}/`, timeoutMs, 'br');
  const brotliEncoding = brotliOnly.headers.get('content-encoding') ?? 'identity';
  info(
    'compression',
    `Accept-Encoding: br alone -> content-encoding=${brotliEncoding}; ` +
      `Accept-Encoding: ${BROWSER_ACCEPT_ENCODING} -> content-encoding=${root.headers.get('content-encoding') ?? 'identity'}` +
      `${brotliEncoding === 'br' ? '' : ' (brotli not negotiated)'}`,
  );

  // Last, so the HTTP pass a pipeline reads is unchanged and complete whether or
  // not a browser is available, and so a browser failure cannot hide a host
  // observation the earlier assertions already made.
  if (browserLeg) {
    await runBrowserLeg({ origin, timeoutMs, rootHtml: root.text, tagRoutes, tagEmpty, record, info });
  }

  const failed = checks.filter((check) => !check.ok).length;
  console.log(`\n${checks.length - failed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
