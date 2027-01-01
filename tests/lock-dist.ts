/**
 * Hold the `dist/` lock for the whole suite run, and own the scratch root that
 * `setup-state-directory.ts` creates each file's state directory under.
 *
 * `globalSetup` rather than `setupFiles`: setup files run once *per worker*, and
 * `isolate: true` gives every test file its own worker — so a lock taken there
 * would be taken thirty-one times and released whenever the first file finished.
 * This runs once in the parent process, before any worker starts, and its
 * teardown runs after the last one exits.
 *
 * `scripts/dist-lock.ts` records what actually collides and why this is a lock
 * rather than a second output directory.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LOCK_HELD_VARIABLE, lockDist } from '../scripts/dist-lock.ts';

export default async function setup(): Promise<() => void> {
  // The runner holds the lock from before its build until this suite exits.
  // Deleted either way, so no worker inherits a claim to a lock it does not hold.
  const held = process.env[LOCK_HELD_VARIABLE] === '1';
  delete process.env[LOCK_HELD_VARIABLE];
  const release = held ? () => {} : await lockDist('the test suite');
  // Workers are spawned after this returns, so they inherit the variable.
  const stateRoot = mkdtempSync(join(tmpdir(), 'publish-suite-state-'));
  process.env['ANC_SUITE_STATE_ROOT'] = stateRoot;
  return () => {
    try {
      rmSync(stateRoot, { recursive: true, force: true, maxRetries: 5 });
    } finally {
      release();
    }
  };
}
