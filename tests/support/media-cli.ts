/**
 * `anc media` in process: the same entry point `bin/anc.mjs` calls, with the two
 * documentation hosts mapped to the protocol fake as `network-trace.mjs` does for
 * a child process.
 */

import { vi } from 'vitest';

import { runMediaCommand } from '../../scripts/media-cli.ts';
import { BuildFailure } from '../../scripts/write-report.ts';
import type { R2Fake } from './r2-fake.ts';

const MAPPED_HOSTS = new Set(['r2.invalid', 'media.invalid']);
const realFetch = globalThis.fetch;

/** Route `fetch` to the fake until `vi.unstubAllGlobals()`. */
export function mapHostsToFake(fake: R2Fake): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (!MAPPED_HOSTS.has(url.hostname)) {
      // In-process tests also reach the fake directly by its loopback origin.
      if (url.origin === fake.base) return realFetch(input, init);
      throw new TypeError(`network refused by the test stub: ${url.origin}`);
    }
    const bodiless = request.method === 'GET' || request.method === 'HEAD';
    return realFetch(`${fake.base}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      ...(bodiless ? {} : { body: new Uint8Array(await request.arrayBuffer()) }),
      redirect: init?.redirect ?? 'manual',
      signal: init?.signal,
    });
  });
}

/**
 * The exit status and the public stream `anc media …` would produce. Only a
 * disclosure-checked `BuildFailure` becomes a refusal; anything else is a crash
 * and propagates.
 */
export async function runMedia(
  cwd: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv = {},
): Promise<{ status: number; output: string }> {
  const lines: string[] = [];
  const write = (line: string): void => void lines.push(line);
  try {
    const status = await runMediaCommand(args, { cwd, environment, write });
    return { status, output: lines.join('\n') };
  } catch (error) {
    if (!(error instanceof BuildFailure)) throw error;
    return { status: 1, output: [...lines, error.message].join('\n') };
  }
}
