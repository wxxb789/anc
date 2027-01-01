/**
 * Vitest `globalSetup`: one temporary root per run for the shared build cache.
 * Imports no `vitest` hooks, because it runs outside any test worker.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RUN_ROOT_VARIABLE = 'ANC_TEST_BUILD_CACHE';

let root: string | undefined;

export function setup(): void {
  root = mkdtempSync(join(tmpdir(), 'anc-test-run-'));
  // Workers are spawned after global setup and inherit this.
  process.env[RUN_ROOT_VARIABLE] = root;
}

export function teardown(): void {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
