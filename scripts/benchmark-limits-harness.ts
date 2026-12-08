/**
 * Static HTTP site server with mutable fault-injection routes and browser
 * instrumentation probes for `scripts/benchmark-limits.ts`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import type { BrowserContext, Page, Worker as PlaywrightWorker } from 'playwright';

import { listenServer } from './benchmark-server.ts';
import { applyRules, headerRules, type HeaderRule } from '../tests/support/browser-site.ts';

/** Must match `OPEN_DELAY_MS` in `src/scripts/link-preview.ts`. */
export const HOVER_DELAY_MS = 120;
/** Extra wall-clock room past a deadline before a timeout is called unbounded. */
export const DEADLINE_MARGIN_MS = 2_000;
/** Pacing parameters so the browser peer can abort an oversized body at the cap. */
export const PACED_BODY_CHUNK_BYTES = 64 * 1024;
export const PACED_BODY_DELAY_MS = 4;
const PACED_BODY_ABORT_SLACK_BYTES = PACED_BODY_CHUNK_BYTES * 16;

export interface BodyDeliveryObservation {
  bodyBytes: number;
  bytesWritten: number;
  chunksWritten: number;
  peerAborted: boolean;
  completed: boolean;
}

export interface BodyDelivery extends BodyDeliveryObservation {
  settled: Promise<void>;
  settle: () => void;
}

export type RouteOverride =
  | { kind: 'stall' }
  | { kind: 'body'; body?: Buffer; contentType?: string; delivery?: BodyDelivery }
  | {
      kind: 'paced-body';
      bodyBytes: number;
      fill: number;
      contentType: string;
      pace: { chunkBytes: number; delayMs: number };
      delivery: BodyDelivery;
    };

export interface Site {
  origin: string;
  dist: string;
  headers: { source: string; sha256: string };
  routes: Map<string, RouteOverride>;
  hits: Map<string, number>;
  close(): Promise<void>;
}

export interface SiteHeaders {
  source: 'dist/_headers';
  sha256: string;
  rules: HeaderRule[];
}

export interface ProbeReply {
  id?: number;
  ok?: boolean;
  code?: string;
}

export interface ProbeIntent {
  type?: string;
  at: number;
  sentAt?: number;
  dropped?: boolean;
  held?: boolean;
}

export interface ProbeSnapshot {
  workers: number;
  terminations: number;
  replies: ProbeReply[];
  admitted: number;
  sent: number;
  dropped: number;
  held: number;
  pageWasmCalls: number;
  pageWasmPatched: boolean;
  intents: ProbeIntent[];
  terminationTimes: number[];
}

export interface ClientChunk {
  url: string;
  source: string;
}

export interface StaticFallback {
  panelHidden: boolean;
  ariaDescribedBy: string | null;
  hrefPreserved: boolean;
  articleCharsBefore: number;
  articleCharsAfter: number;
}

export interface Harness {
  site: Site;
  origin: string;
  hubSlug: string;
  publishedSlugs: Set<string>;
  tagMemberCounts: ReadonlyMap<string, number>;
  paths: {
    snapshot: string;
    wasm: string;
    worker: string;
  };
  client: ClientChunk | null;
  notePath(slug: string): string;
  newContext(): Promise<BrowserContext>;
  newPage(context: BrowserContext): Promise<Page>;
  pickLink(page: Page, currentPath: string): Promise<string>;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.sqlite': 'application/octet-stream',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
};

/** Read the headers emitted by the candidate build, never the checkout source. */
export function loadSiteHeaders(dist: string): SiteHeaders {
  const path = join(dist, '_headers');
  const bytes = readFileSync(path);
  return {
    source: 'dist/_headers',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    rules: headerRules(bytes.toString('utf8')),
  };
}

export function createBodyDelivery(bodyBytes: number): BodyDelivery {
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  return {
    bodyBytes,
    bytesWritten: 0,
    chunksWritten: 0,
    peerAborted: false,
    completed: false,
    settled,
    settle,
  };
}

/** Prove an over-limit body was stopped near the imported byte cap rather than downloaded in full. */
export function assertPacedBodyBound(delivery: BodyDeliveryObservation, capBytes: number): void {
  assert.ok(delivery.bodyBytes > capBytes, 'the synthetic body did not exceed the imported cap');
  assert.ok(delivery.bytesWritten >= capBytes, `the peer closed before reaching the imported cap: ${delivery.bytesWritten}`);
  assert.ok(delivery.bytesWritten < delivery.bodyBytes, 'the peer received the full oversized body');
  assert.equal(delivery.peerAborted, true, 'the peer did not observe the fetch cancellation');
  assert.equal(delivery.completed, false, 'the oversized response completed instead of being aborted');
  assert.ok(
    delivery.bytesWritten <= capBytes + PACED_BODY_ABORT_SLACK_BYTES,
    `the peer received too far past the imported cap: ${delivery.bytesWritten} > ${capBytes + PACED_BODY_ABORT_SLACK_BYTES}`,
  );
}

export function observeBodyDelivery(delivery: BodyDelivery): BodyDeliveryObservation {
  return {
    bodyBytes: delivery.bodyBytes,
    bytesWritten: delivery.bytesWritten,
    chunksWritten: delivery.chunksWritten,
    peerAborted: delivery.peerAborted,
    completed: delivery.completed,
  };
}

export async function waitForBodyDelivery(delivery: BodyDelivery, timeoutMs = 30_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const { promise: deadline, reject } = Promise.withResolvers<void>();
    timer = setTimeout(() => reject(new Error('paced body delivery did not settle')), timeoutMs);
    await Promise.race([
      delivery.settled,
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForWritable(response: ServerResponse): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    response.off('drain', done);
    response.off('close', done);
    response.off('error', done);
    resolve();
  };
  response.once('drain', done);
  response.once('close', done);
  response.once('error', done);
  await promise;
}

async function writePacedBody(
  response: ServerResponse,
  bodyBytes: number,
  fill: number,
  headers: Record<string, string>,
  contentType: string,
  pace: { chunkBytes: number; delayMs: number },
  delivery: BodyDelivery,
): Promise<void> {
  try {
    response.writeHead(200, {
      ...headers,
      'Cache-Control': 'no-store',
      'Content-Type': contentType,
    });
    const reusableChunk = Buffer.alloc(Math.min(pace.chunkBytes, bodyBytes), fill);
    for (let offset = 0; offset < bodyBytes; offset += pace.chunkBytes) {
      if (response.destroyed || response.writableEnded) return;
      const chunkBytes = Math.min(pace.chunkBytes, bodyBytes - offset);
      const chunk = chunkBytes === reusableChunk.length ? reusableChunk : reusableChunk.subarray(0, chunkBytes);
      const ready = response.write(chunk);
      delivery.bytesWritten += chunk.length;
      delivery.chunksWritten += 1;
      if (!ready) await waitForWritable(response);
      if (response.destroyed || response.writableEnded) return;
      if (offset + chunk.length < bodyBytes) {
        await new Promise<void>((resolve) => setTimeout(resolve, pace.delayMs));
      }
    }
    if (!response.destroyed && !response.writableEnded) response.end();
  } catch {
    if (!response.destroyed && !response.writableEnded) response.destroy();
  }
}

/**
 * Serve a built site with its emitted `dist/_headers` plus mutable fault-injection
 * routes (`stall`, `body`, `paced-body`) without ever patching `dist/` on disk.
 */
export async function startSite(dist: string): Promise<Site> {
  const loadedHeaders = loadSiteHeaders(dist);
  const rules = loadedHeaders.rules;
  const routes = new Map<string, RouteOverride>();
  const hits = new Map<string, number>();
  const stalled = new Set<ServerResponse>();
  const server: Server = createServer((request, response) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    } catch {
      response.writeHead(400);
      response.end('bad request');
      return;
    }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const headers = applyRules(rules, pathname);
    if (headers['Cache-Control'] === undefined) {
      headers['Cache-Control'] = 'public, max-age=0, must-revalidate';
    }
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);

    const override = routes.get(pathname);
    if (override !== undefined && override.kind === 'stall') {
      stalled.add(response);
      response.on('close', () => stalled.delete(response));
      return;
    }
    if (override !== undefined && (override.kind === 'body' || override.kind === 'paced-body')) {
      const delivery = override.delivery;
      if (delivery !== undefined) {
        response.once('finish', () => {
          delivery.completed = true;
          delivery.settle();
        });
        response.once('close', () => {
          if (!delivery.completed) delivery.peerAborted = true;
          delivery.settle();
        });
      }
      if (override.kind === 'body') {
        const body = override.body ?? Buffer.alloc(0);
        response.writeHead(200, {
          ...headers,
          'Cache-Control': 'no-store',
          'Content-Type': override.contentType ?? 'application/octet-stream',
          'Content-Length': String(body.length),
        });
        response.end(body);
        if (delivery !== undefined) {
          delivery.bytesWritten = body.length;
          delivery.chunksWritten = body.length === 0 ? 0 : 1;
        }
      } else {
        void writePacedBody(
          response,
          override.bodyBytes,
          override.fill,
          headers,
          override.contentType,
          override.pace,
          override.delivery,
        );
      }
      return;
    }

    const root = resolve(dist);
    const file = resolve(root, `.${pathname}`);
    if (file !== root && !file.startsWith(root + sep)) {
      response.writeHead(403, headers);
      response.end();
      return;
    }
    try {
      const stat = statSync(file);
      if (!stat.isFile()) throw new Error('not a file');
      response.writeHead(200, {
        ...headers,
        'Content-Type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
        'Content-Length': String(stat.size),
      });
      response.end(readFileSync(file));
    } catch {
      response.writeHead(404, headers);
      response.end('not found');
    }
  });
  try {
    await listenServer(server, 0);
  } catch (error) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    throw error;
  }
  const { port } = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${port}`,
    dist,
    headers: { source: loadedHeaders.source, sha256: loadedHeaders.sha256 },
    routes,
    hits,
    close(): Promise<void> {
      server.closeAllConnections();
      return new Promise((done) => server.close(() => done()));
    },
  };
}

/** Compute a duration from the page-clock intent and termination timestamps. */
export function elapsedFromIntent(intentAt: number | undefined, terminationAt: number | undefined): number {
  assert.ok(Number.isFinite(intentAt), 'the probe did not record the intercepted request intent');
  assert.ok(Number.isFinite(terminationAt), 'the probe did not record the Worker termination');
  assert.ok(terminationAt! >= intentAt!, 'the page-clock termination preceded the request intent');
  return terminationAt! - intentAt!;
}

/** Install page-side Worker/WASM interception before any page script executes. */
export async function installProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    interface LimitsState {
      workers: number;
      terminations: number;
      replies: { id?: number; ok?: boolean; code?: string }[];
      intents: ProbeIntent[];
      admitted: number;
      sent: number;
      dropped: number;
      dropTypes: string[] | null;
      hold: boolean;
      held: { worker: Worker; message: unknown; transfer: unknown[]; intent: ProbeIntent }[];
      pageWasmCalls: number;
      pageWasmPatched: boolean;
      terminationTimes: number[];
    }
    const state: LimitsState = {
      workers: 0,
      terminations: 0,
      replies: [],
      intents: [],
      admitted: 0,
      sent: 0,
      dropped: 0,
      dropTypes: null,
      hold: false,
      held: [],
      pageWasmCalls: 0,
      pageWasmPatched: false,
      terminationTimes: [],
    };
    (window as unknown as { __limits: LimitsState }).__limits = state;

    const wasm = WebAssembly as unknown as Record<string, unknown>;
    for (const name of ['instantiate', 'compile', 'instantiateStreaming']) {
      const original = wasm[name];
      if (typeof original !== 'function') continue;
      wasm[name] = function (...args: unknown[]): unknown {
        state.pageWasmCalls += 1;
        return Reflect.apply(original as (...inner: unknown[]) => unknown, wasm, args);
      };
    }
    state.pageWasmPatched = true;

    const OriginalWorker = window.Worker;
    const workerPrototype = OriginalWorker.prototype;
    const wrappedWorker = function (scriptURL: string | URL, options?: WorkerOptions): Worker {
      const worker = new OriginalWorker(scriptURL, options);
      state.workers += 1;
      worker.addEventListener('message', (event: MessageEvent) => {
        const reply = event.data as { id?: number; ok?: boolean; code?: string } | null;
        if (reply !== null && reply !== undefined && typeof reply.ok === 'boolean') {
          state.replies.push({ id: reply.id, ok: reply.ok, code: reply.code });
        }
      });
      return worker;
    };
    window.Worker = wrappedWorker as unknown as typeof Worker;

    const realPostMessage = workerPrototype.postMessage;
    workerPrototype.postMessage = function (this: Worker, message: unknown, ...transfer: unknown[]): void {
      state.admitted += 1;
      const type = (message as { type?: string } | null)?.type;
      const intent: ProbeIntent = { type, at: performance.now() };
      state.intents.push(intent);
      if (state.dropTypes !== null && type !== undefined && state.dropTypes.includes(type)) {
        intent.dropped = true;
        state.dropped += 1;
        return;
      }
      if (state.hold) {
        intent.held = true;
        state.held.push({ worker: this, message, transfer, intent });
        return;
      }
      state.sent += 1;
      intent.sentAt = performance.now();
      (realPostMessage as (this: Worker, inner: unknown, ...rest: unknown[]) => void).call(
        this,
        message,
        ...transfer,
      );
    };
    const realTerminate = workerPrototype.terminate;
    workerPrototype.terminate = function (this: Worker): void {
      state.terminations += 1;
      state.terminationTimes.push(performance.now());
      realTerminate.call(this);
    };
    (window as unknown as { __limitsRelease: () => void }).__limitsRelease = () => {
      state.hold = false;
      for (const entry of state.held.splice(0)) {
        state.sent += 1;
        entry.intent.sentAt = performance.now();
        (realPostMessage as (this: Worker, inner: unknown, ...rest: unknown[]) => void).call(
          entry.worker,
          entry.message,
          ...entry.transfer,
        );
      }
    };
  });
}

export async function probeOf(page: Page): Promise<ProbeSnapshot> {
  return page.evaluate(() => {
    const state = (
      window as unknown as {
        __limits: {
          workers: number;
          terminations: number;
          replies: { id?: number; ok?: boolean; code?: string }[];
          intents: ProbeIntent[];
          admitted: number;
          sent: number;
          dropped: number;
          held: unknown[];
          pageWasmCalls: number;
          pageWasmPatched: boolean;
          terminationTimes: number[];
        };
      }
    ).__limits;
    return {
      workers: state.workers,
      terminations: state.terminations,
      replies: state.replies.slice(),
      intents: state.intents.map((intent) => ({ ...intent })),
      admitted: state.admitted,
      sent: state.sent,
      dropped: state.dropped,
      held: state.held.length,
      pageWasmCalls: state.pageWasmCalls,
      pageWasmPatched: state.pageWasmPatched,
      terminationTimes: state.terminationTimes.slice(),
    };
  });
}

export async function setHold(page: Page, hold: boolean): Promise<void> {
  await page.evaluate((value) => {
    (window as unknown as { __limits: { hold: boolean } }).__limits.hold = value;
  }, hold);
}

export async function setDropTypes(page: Page, types: string[] | null): Promise<void> {
  await page.evaluate((value) => {
    (window as unknown as { __limits: { dropTypes: string[] | null } }).__limits.dropTypes = value;
  }, types);
}

export async function releaseHeld(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __limitsRelease: () => void }).__limitsRelease());
}

export async function patchWorkerWasm(worker: PlaywrightWorker): Promise<void> {
  await worker.evaluate(() => {
    const scope = self as unknown as { __limitsWasmCalls: number; __limitsWasmPatched: boolean };
    scope.__limitsWasmCalls = 0;
    scope.__limitsWasmPatched = false;
    const wasm = WebAssembly as unknown as Record<string, unknown>;
    for (const name of ['instantiate', 'compile', 'instantiateStreaming']) {
      const original = wasm[name];
      if (typeof original !== 'function') continue;
      wasm[name] = function (...args: unknown[]): unknown {
        scope.__limitsWasmCalls += 1;
        return Reflect.apply(original as (...inner: unknown[]) => unknown, wasm, args);
      };
    }
    scope.__limitsWasmPatched = true;
  });
}

export async function readWorkerWasm(worker: PlaywrightWorker): Promise<{ calls: number; patched: boolean }> {
  return worker.evaluate(() => {
    const scope = self as unknown as { __limitsWasmCalls: number; __limitsWasmPatched: boolean };
    return { calls: scope.__limitsWasmCalls, patched: scope.__limitsWasmPatched };
  });
}

/** Send one message directly down the built Worker chunk without the client wrapper. */
export async function askWorker(
  page: Page,
  scriptPath: string,
  message: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  return page.evaluate(
    async ({ path, sent, timeout }) => {
      const worker = new Worker(path, { type: 'module' });
      try {
        return await new Promise<Record<string, unknown>>((done, failed) => {
          const timer = setTimeout(() => failed(new Error('direct worker timeout')), timeout);
          worker.addEventListener('message', (event: MessageEvent) => {
            const reply = event.data as { id?: number } | null;
            if (reply?.id === sent['id']) {
              clearTimeout(timer);
              done(reply as unknown as Record<string, unknown>);
            }
          });
          worker.addEventListener('error', () => {
            clearTimeout(timer);
            failed(new Error('direct worker error'));
          });
          worker.postMessage(sent);
        });
      } finally {
        worker.terminate();
      }
    },
    { path: scriptPath, sent: message, timeout: timeoutMs },
  );
}

/** Locate the unique built `_astro/*.js` chunk owning the shared snapshot client state. */
export function findClientChunk(dist: string): ClientChunk | null {
  const directory = join(dist, '_astro');
  const matches: string[] = [];
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.js')) continue;
    const source = readFileSync(join(directory, name), 'utf8');
    if (source.includes('busy') && source.includes('maxPendingRequests')) matches.push(name);
  }
  if (matches.length !== 1) return null;
  return { url: `/_astro/${matches[0]}`, source: readFileSync(join(directory, matches[0]!), 'utf8') };
}

/** Resolve the minified export name for one client dispatch operation from the built chunk. */
export function exportedDispatch(source: string, operation: string): string | undefined {
  const statement = /export\{([^}]*)\}/.exec(source);
  if (statement === null) return undefined;
  const exported = new Map<string, string>();
  for (const part of statement[1]!.split(',')) {
    const pair = /^\s*([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(part);
    if (pair !== null) exported.set(pair[1]!, pair[2]!);
  }
  for (const quoted of [`type:\`${operation}\``, `type:"${operation}"`, `type:'${operation}'`]) {
    const index = source.indexOf(quoted);
    if (index < 0) continue;
    const prefix = source.slice(0, index);
    const declarations = [...prefix.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)];
    const local = declarations.at(-1)?.[1];
    if (local === undefined) continue;
    const name = exported.get(local);
    if (name !== undefined) return name;
  }
  return undefined;
}

/** Call one exported client helper inside the browser page and return its settled result or error code. */
export async function clientCall(
  page: Page,
  url: string,
  exportName: string,
  args: unknown[],
): Promise<Record<string, unknown>> {
  return page.evaluate(
    async ({ moduleUrl, name, callArgs }) => {
      const module = (await import(moduleUrl)) as Record<string, unknown>;
      const fn = module[name];
      if (typeof fn !== 'function') return { error: 'missing-export' };
      try {
        const result = await (fn as (...inner: unknown[]) => Promise<unknown>).apply(module, callArgs);
        return { result };
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        return { error: failure.code ?? failure.message ?? 'unknown' };
      }
    },
    { moduleUrl: url, name: exportName, callArgs: args },
  );
}

/** Collect the first published cross-note link on a page. */
export function collectLink(page: Page, currentPath: string, published: Set<string>): Promise<string> {
  return page
    .$$eval('a[href^="/notes/"]', (anchors) => anchors.map((anchor) => anchor.getAttribute('href')))
    .then((hrefs) => {
      const href = hrefs.find((candidate): candidate is string => {
        if (typeof candidate !== 'string' || candidate === currentPath) return false;
        const match = /^\/notes\/([a-z0-9-]+)\/$/.exec(candidate);
        return match !== null && published.has(match[1]!);
      });
      assert.ok(href !== undefined, 'the page exposed no published cross-note link to preview');
      return href;
    });
}

export async function hoverLink(page: Page, href: string): Promise<void> {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(HOVER_DELAY_MS + 130);
  await page.locator(`a[href="${href}"]`).first().hover();
}

export async function articleChars(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelector('article')?.textContent?.length ?? 0);
}

/** Assert the static fallback invariant after a blocked or failed preview attempt. */
export async function staticFallbackRecord(
  page: Page,
  href: string,
  articleCharsBefore: number,
): Promise<StaticFallback> {
  const state = await page.evaluate((expected) => {
    const link = [...document.querySelectorAll('a[href]')].find(
      (anchor) => anchor.getAttribute('href') === expected,
    );
    const panel = document.querySelector('#link-preview') as HTMLElement | null;
    return {
      panelHidden: Boolean(panel?.hidden),
      ariaDescribedBy: link?.getAttribute('aria-describedby') ?? null,
      href: link?.getAttribute('href') ?? null,
      articleChars: document.querySelector('article')?.textContent?.length ?? 0,
    };
  }, href);
  const record: StaticFallback = {
    panelHidden: state.panelHidden,
    ariaDescribedBy: state.ariaDescribedBy,
    hrefPreserved: state.href === href,
    articleCharsBefore,
    articleCharsAfter: state.articleChars,
  };
  assert.equal(record.panelHidden, true, 'a failed preview left the panel visible');
  assert.equal(record.ariaDescribedBy, null, 'a hidden panel still described the link');
  assert.equal(record.hrefPreserved, true, 'the anchor lost its static href');
  assert.ok(record.articleCharsBefore > 0, 'the baseline article had no text to preserve');
  assert.ok(
    record.articleCharsAfter >= record.articleCharsBefore,
    `the static article text shrank across a failed preview: ${record.articleCharsBefore} -> ${record.articleCharsAfter}`,
  );
  return record;
}
