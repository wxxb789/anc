/**
 * Builds the site from the fixture corpus (`tests/fixtures/valid-corpus.json`)
 * through the same chain `verify` builds with, runs the gates that read it, and
 * restores the published `dist/` build outside CI.
 */

import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockDist } from '../scripts/dist-lock.ts';
import { LOCK_HELD_VARIABLE } from '../scripts/build-site.ts';
import { DIST_TESTS } from './lib/dist-tests.ts';
import { isCiEnvironment } from './lib/gitleaks.ts';
import { MissingExecutableError, runCommand } from './lib/process.ts';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURE_ARTIFACT = 'tests/fixtures/valid-corpus.json';
const STEP_TIMEOUT_MS = 1_800_000;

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

async function buildAndTest(): Promise<number> {
  const env = { ...process.env, CONTENT_ARTIFACT: FIXTURE_ARTIFACT };
  console.log(`building from ${FIXTURE_ARTIFACT}`);

  // Vitest's globalSetup takes the same lock to read `dist/`, so release before testing.
  const release = await lockDist('build:fixture (building)');
  try {
    const status = await runStep(['node', 'scripts/build-site.ts', '--scan-secrets'], {
      ...env,
      [LOCK_HELD_VARIABLE]: '1',
    });
    if (status !== 0) {
      console.error(`\nfixture build failed with status ${status}`);
      return status;
    }
  } finally {
    release();
  }

  const status = await runStep(['pnpm', 'exec', 'vitest', 'run', ...DIST_TESTS], env);
  if (status !== 0) console.error(`\nvitest run failed with status ${status}`);
  else console.log(`\nfixture build ok: every dist gate passed against ${FIXTURE_ARTIFACT}`);
  return status;
}

async function main(): Promise<number> {
  try {
    return await buildAndTest();
  } finally {
    // A CI runner is discarded, so there is no published build to protect.
    if (!isCiEnvironment(process.env)) await restorePublishedBuild();
  }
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
