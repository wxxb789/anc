/** Browser-gate plumbing shared by the markdown-domain suites. */

import { afterAll, beforeAll } from 'vitest';
import type { Page } from 'playwright';

import { serveDist, type ServedSite } from './browser-site.ts';
import { buildCached, type BuildRequest } from './build-cache.ts';

export interface CachedSite {
  readonly origin: string;
  /** The read-only cached `dist/`. */
  readonly dist: string;
}

/** Build each corpus once per run, concurrently, and serve it under the shipped policy for this file. */
export function useSites<const R extends readonly BuildRequest[]>(...requests: R): { [K in keyof R]: CachedSite } {
  const served: ServedSite[] = [];
  beforeAll(async () => {
    await Promise.all(
      requests.map(async (request, index) => {
        served[index] = await serveDist(await buildCached(request));
      }),
    );
  }, 300_000);
  afterAll(async () => {
    await Promise.all(served.map((site) => site.close()));
  });
  return requests.map((_, index) => ({
    get origin() {
      return served[index]!.origin;
    },
    get dist() {
      return served[index]!.dist;
    },
  })) as { [K in keyof R]: CachedSite };
}

export function useSite(request: BuildRequest): CachedSite {
  return useSites(request)[0];
}

type Recorded = { __violations?: string[] };

/** Record every CSP violation of the documents this page loads from now on. */
export async function recordCspViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as Recorded).__violations = violations;
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
}

/** The violations of the current document; `recordCspViolations` must have run first. */
export function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as Recorded).__violations ?? ['no recorder installed']);
}

/** The pathname of every request this page makes from now on. */
export function requestedPaths(page: Page): string[] {
  const paths: string[] = [];
  page.on('request', (request) => paths.push(new URL(request.url()).pathname));
  return paths;
}
