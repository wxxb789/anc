/**
 * Builds the site from the fixture corpus (`tests/fixtures/valid-corpus.json`),
 * runs every gate against it, and restores the published `dist/` build.
 */

import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockDist } from '../scripts/dist-lock.ts';
import { LOCK_HELD_VARIABLE } from '../scripts/build-site.ts';
import { MissingExecutableError, runCommand } from './lib/process.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURE_ARTIFACT = 'tests/fixtures/valid-corpus.json';
const STEP_TIMEOUT_MS = 1_800_000;

/** The published build chain, in order; the test suite runs after it. */
const STEPS: readonly (readonly [string, ...string[]])[] = [
  ['node', 'scripts/validate-content.ts'],
  ['node', 'scripts/build-snapshot.ts'],
  ['node', 'scripts/build-wasm.ts'],
  ['pnpm', 'exec', 'astro', 'build'],
  ['node', 'scripts/copy-snapshot.ts'],
  ['node', 'scripts/copy-wasm.ts'],
  ['node', 'scripts/copy-assets.ts'],
  ['node', 'scripts/emit-redirects.ts'],
  ['node', 'scripts/emit-agent-output.ts'],
  ['node', 'scripts/run-pagefind.ts'],
];

async function runStep(command: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const outcome = await runCommand({
      command,
      cwd: ROOT,
      timeoutMs: STEP_TIMEOUT_MS,
      env,
      inheritStdio: true,
    });
    if (outcome.timedOut) {
      console.error(`${command[0]}: timed out after ${STEP_TIMEOUT_MS / 1000}s`);
      return 1;
    }
    return outcome.status ?? 1;
  } catch (error) {
    if (error instanceof MissingExecutableError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

async function main(): Promise<number> {
  const env = { ...process.env, CONTENT_ARTIFACT: FIXTURE_ARTIFACT };
  console.log(`building from ${FIXTURE_ARTIFACT}`);

  // Lock each phase that writes `dist/`; vitest's globalSetup takes the same lock to read it.
  const releaseBuild = await lockDist('build:fixture (building)');
  try {
    for (const step of STEPS) {
      const status = await runStep(step, env);
      if (status !== 0) {
        console.error(`\n${step.join(' ')} failed with status ${status}`);
        return status;
      }
    }
    const inventoryStatus = await runStep(['node', 'scripts/verify-output-inventory.ts'], env);
    if (inventoryStatus !== 0) {
      console.error('\noutput inventory failed with status ' + inventoryStatus);
      return inventoryStatus;
    }
    const secretStatus = await runStep(['node', 'scripts/scan-secrets.ts'], env);
    if (secretStatus !== 0) {
      console.error('\nsecret scan failed with status ' + secretStatus);
      return secretStatus;
    }
  } finally {
    releaseBuild();
  }

  const testStatus = await runStep(['pnpm', 'exec', 'vitest', 'run', '--maxWorkers=2'], env);
  if (testStatus !== 0) {
    console.error(`\nvitest run failed with status ${testStatus}`);
    await restorePublishedBuild();
    return testStatus;
  }

  console.log(`\nfixture build ok: every gate passed against ${FIXTURE_ARTIFACT}`);
  await restorePublishedBuild();
  return 0;
}

/** Restore the published `dist/` artifact so subsequent default commands see the published site. */
async function restorePublishedBuild(): Promise<void> {
  console.log('\nrestoring the published build in dist/');
  const release = await lockDist('build:fixture (restoring)');
  try {
    const status = await runStep(['pnpm', 'run', 'build'], {
      ...process.env,
      CONTENT_ARTIFACT: undefined,
      [LOCK_HELD_VARIABLE]: '1',
    });
    if (status !== 0) console.error('could not restore the published build — run `pnpm run build`');
  } finally {
    release();
  }
}

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return realpathSync.native(invoked) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isDirectRun()) {
  process.exit(await main());
}
