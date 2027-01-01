/**
 * How a running suite learns that `dist/` is ready to be read.
 *
 * The suite starts beside the build, so only the files that read `dist/` have
 * to wait. The runner puts their names and a signal file in the suite's
 * environment, and writes the file once the checks the suite is gated by have
 * settled; `tests/support/dist-wait-setup.ts` holds each named file until then.
 * Without the variables (`pnpm test`, `build:fixture`) nothing waits.
 *
 * The names travel in the environment rather than being imported from
 * `dist-tests.ts` on the suite's side: a setup file's imports are inputs of
 * every test file's cache key (`test-selection.ts`), and that list names every
 * dist-reading test, so editing any one of them would rerun the whole suite.
 */

import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SIGNAL_VARIABLE = 'ANC_DIST_SIGNAL';
const FILES_VARIABLE = 'ANC_DIST_FILES';

export interface DistGate {
  readonly signal: string;
  /** The test files that wait, as repository-relative paths. */
  readonly files: readonly string[];
}

/** What the runner asked of this suite, if anything. */
export function distGate(env: NodeJS.ProcessEnv): DistGate | undefined {
  const signal = env[SIGNAL_VARIABLE];
  if (signal === undefined) return undefined;
  return { signal, files: JSON.parse(env[FILES_VARIABLE]!) as string[] };
}

const POLL_MS = 100;
/** A runner that dies takes the suite with it; this bounds the case where it did not. */
const WAIT_LIMIT_MS = 1_800_000;

interface Signal {
  /** Checks that did not pass; empty when `dist/` is ready. */
  readonly blockers: readonly string[];
}

/** Written beside and renamed into place, so a reader never sees half of it. */
export function publishDistSignal(path: string, blockers: readonly string[]): void {
  writeFileSync(`${path}.tmp`, JSON.stringify({ blockers } satisfies Signal));
  renameSync(`${path}.tmp`, path);
}

function readSignal(path: string): Signal | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Signal;
  } catch {
    // Not written yet; Windows can also refuse a read in the instant of the rename.
    return undefined;
  }
}

/** Written by a waiter, so a test can publish only once one is really waiting. */
export const waitingMarker = (signal: string): string => `${signal}.waiting`;

/** Wait for the signal; throw unless it says `dist/` was built and passed its gates. */
export async function awaitDist(path: string, limitMs: number = WAIT_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  let signal = readSignal(path);
  if (signal === undefined) writeFileSync(waitingMarker(path), '');
  while (signal === undefined) {
    if (Date.now() >= deadline) throw new Error(`no word on dist/ after ${limitMs / 1000}s, so this file was not run`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    signal = readSignal(path);
  }
  if (signal.blockers.length > 0) {
    throw new Error(`not run: ${signal.blockers.join(', ')} did not pass, so dist/ cannot be trusted`);
  }
}

/**
 * Run `suite` with a signal file in its environment, published when `gate`
 * resolves. The file outlives both, whichever finishes first.
 */
export async function withDistSignal<Result>(
  gate: Promise<readonly string[]>,
  distTests: readonly string[],
  suite: (env: NodeJS.ProcessEnv) => Promise<Result>,
): Promise<Result> {
  const scratch = mkdtempSync(join(tmpdir(), 'anc-dist-signal-'));
  const path = join(scratch, 'signal.json');
  const published = gate.then((blockers) => publishDistSignal(path, blockers));
  try {
    return await suite({ [SIGNAL_VARIABLE]: path, [FILES_VARIABLE]: JSON.stringify(distTests) });
  } finally {
    await published;
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
