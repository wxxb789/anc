/**
 * Under the runner the suite starts beside the build, and this is what stops a
 * dist-reading file from running early: `vitest.config.ts` loading
 * `support/dist-wait-setup.ts`. Driven through the real config, since a setup
 * file that was never wired in would pass any test of its functions.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

import { distGate, publishDistSignal, waitingMarker, withDistSignal } from '../.harness/lib/dist-signal.ts';
import { LOCK_HELD_VARIABLE } from '../scripts/dist-lock.ts';
import { useScratch } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const VITEST = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
/** Any cheap file will do: which files wait comes from the environment. */
const PROBE = 'tests/shard-sequencer.test.ts';
/** Long enough for a wait that returned early to start its tests before the signal. */
const HOLD_MS = 1_000;
const RUN_LIMIT_MS = 240_000;
const TEST_LIMIT_MS = 270_000;

interface Report {
  readonly testResults: readonly {
    readonly message: string;
    readonly assertionResults: readonly unknown[];
    readonly startTime: number;
  }[];
}

const scratch = useScratch('dist-overlap-');

const CASES = [
  { name: 'waits, then runs once dist/ is ready', listed: true, blockers: [], status: 0 },
  { name: 'does not run when the build failed', listed: true, blockers: ['scan-secrets'], status: 1 },
  { name: 'that reads no dist/ runs without waiting', listed: false, blockers: undefined, status: 0 },
] as const;

test.concurrent.for(CASES)('a test file $name', { timeout: TEST_LIMIT_MS }, async ({ listed, blockers, status }, { onTestFinished }) => {
  const report = join(scratch(onTestFinished), 'report.json');
  const never = new Promise<readonly string[]>(() => {});
  let publishedAt = 0;
  let waited = false;
  // The runner's own environment for the suite, with a signal this test publishes by hand.
  const run = async (env: NodeJS.ProcessEnv): Promise<{ status: number | null; output: string }> => {
    const child = spawn(process.execPath, [VITEST, 'run', PROBE, '--reporter=json', `--outputFile=${report}`], {
      cwd: ROOT,
      // The outer run holds the dist/ lock for all of this.
      env: { ...process.env, ...env, [LOCK_HELD_VARIABLE]: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: RUN_LIMIT_MS,
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    const { signal } = distGate(env)!;
    if (blockers !== undefined) {
      // Publish once the file is seen waiting. A run that ends without ever
      // waiting (the setup file not loaded) is left to fail the assertions.
      while (child.exitCode === null && !existsSync(waitingMarker(signal))) await sleep(100);
      await sleep(HOLD_MS);
      publishedAt = Date.now();
      publishDistSignal(signal, blockers);
    }
    const status = await exited;
    waited = existsSync(waitingMarker(signal));
    return { status, output };
  };
  // An unlisted file gets no signal at all, so waiting would never end.
  const outcome = await new Promise<{ status: number | null; output: string }>((resolve, reject) => {
    void withDistSignal(never, listed ? [PROBE] : [], async (env) => run(env).then(resolve, reject));
  });

  assert.equal(outcome.status, status, outcome.output);
  assert.equal(waited, listed, listed ? 'the listed file never waited' : 'an unlisted file waited');
  const [file] = (JSON.parse(readFileSync(report, 'utf8')) as Report).testResults;
  assert.ok(file, outcome.output);
  if (status === 0) {
    assert.ok(file.assertionResults.length > 0, 'the probe ran no test');
    // `startTime` is the file's first test, so it cannot precede the signal the file waited for.
    assert.ok(file.startTime >= publishedAt, `tests began ${publishedAt - file.startTime} ms before dist/ was ready`);
  } else {
    assert.equal(file.assertionResults.length, 0, 'a test of a blocked file ran');
    assert.match(file.message, /not run: scan-secrets did not pass/);
  }
});
