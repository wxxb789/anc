/**
 * Shared scratch-directory and corpus-writing helpers for filesystem-backed
 * test suites (discovery, config, link traversal, media, SVG, adoption).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, onTestFinished, type TestContext } from 'vitest';

import { RUN_ROOT_VARIABLE } from './build-cache-setup.ts';

/** Remove a tree, retrying while Windows still holds a handle from a child process. */
export function removeScratch(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

let processRoot: string | undefined;

/** A directory for per-run caches: the global setup's, else one owned by this process. */
export function runTempRoot(): string {
  const shared = process.env[RUN_ROOT_VARIABLE];
  if (shared !== undefined && shared !== '') return shared;
  if (processRoot === undefined) {
    const created = mkdtempSync(join(tmpdir(), 'anc-test-run-'));
    process.once('exit', () => removeScratch(created));
    processRoot = created;
  }
  return processRoot;
}

/**
 * Hand out scratch directories that are removed automatically: when the test
 * that made each one finishes, or after the file with `'all'` (for directories
 * made in `beforeAll`). Call at module or `describe` level.
 *
 * Per test, not `afterEach` over everything handed out: under `test.concurrent`
 * the first test to finish would remove its siblings' directories while they
 * still run. A concurrent test must also pass its context's `onTestFinished`:
 * the imported one binds to whichever test started last, not to the caller.
 * That deleted a live `report.json` in `tests/dist-overlap.test.ts`.
 */
export function useScratch(
  prefix: string,
  scope: 'each' | 'all' = 'each',
): (finished?: TestContext['onTestFinished']) => string {
  const owned: string[] = [];
  if (scope === 'all') {
    afterAll(() => {
      for (const directory of owned.splice(0)) removeScratch(directory);
    });
  }
  return (finished = onTestFinished) => {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    if (scope === 'each') finished(() => removeScratch(directory));
    else owned.push(directory);
    return directory;
  };
}

/** Run `body` inside an isolated temporary directory, cleaning up in `finally`. */
export async function withScratch<T>(
  prefix: string,
  body: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await body(directory);
  } finally {
    removeScratch(directory);
  }
}

/** Synchronous variant of {@link withScratch}. */
export function withScratchSync<T>(prefix: string, body: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    removeScratch(directory);
  }
}

/** Write UTF-8 text at `relativePath` under `root`, creating parent directories. */
export function writeText(root: string, relativePath: string, body: string): string {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body, 'utf8');
  return target;
}

/** Write raw bytes at `relativePath` under `root`, creating parent directories. */
export function writeBytes(root: string, relativePath: string, bytes: Uint8Array): string {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  return target;
}

/** Write a map of relative paths to UTF-8 text or raw bytes under `root`. */
export function writeTree(
  root: string,
  files: Readonly<Record<string, string | Uint8Array>>,
): void {
  for (const [relativePath, content] of Object.entries(files)) {
    if (typeof content === 'string') writeText(root, relativePath, content);
    else writeBytes(root, relativePath, content);
  }
}
