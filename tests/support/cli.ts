/**
 * Run the shipped `bin/anc.mjs` the way a user does, and capture the refusals
 * the in-process producers throw.
 *
 * {@link runAncAsync} is served by a warm host (`warm-cli-host.ts`) that keeps
 * Astro imported between runs; `tests/warm-cli.test.ts` holds it to a cold
 * spawn's bytes. It spawns the binary itself when the spawn is the subject:
 * `cold`, a `preload`, or `preview`, which never returns. {@link runAnc} and
 * {@link spawnAnc} always spawn, so build through {@link runAncAsync}.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { BuildFailure } from '../../scripts/write-report.ts';
import { requestWarm, WARM_SOCKET_VARIABLE } from './warm-cli.ts';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const BINARY = fileURLToPath(new URL('bin/anc.mjs', new URL('../../', import.meta.url)));
export const NETWORK_TRACE_PRELOAD = fileURLToPath(new URL('network-trace.mjs', import.meta.url));

export interface CliOptions {
  /** Merged over `process.env`; an `undefined` value removes the variable. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** A module file path loaded with `node --import` before the binary. */
  preload?: string;
  /** Spawn the binary: the gate is about a fresh process, not only its output. */
  cold?: boolean;
}

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Both streams; interleaved in arrival order for the async variant. */
  output: string;
}

const DEFAULT_TIMEOUT_MS = 180_000;

function invocation(args: readonly string[], { env, preload }: CliOptions): [string[], NodeJS.ProcessEnv] {
  // `--import` takes a specifier, not a path: a bare `C:\...` reads as a URL scheme.
  const flags = preload === undefined ? [] : ['--import', pathToFileURL(preload).href];
  return [[...flags, BINARY, ...args], { ...process.env, ...env }];
}

export function runAnc(cwd: string, args: readonly string[], options: CliOptions = {}): CliResult {
  const [argv, env] = invocation(args, options);
  const result = spawnSync(process.execPath, argv, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = result.stdout ?? '';
  // A spawn or timeout error has no stream of its own; keep it visible in failures.
  const stderr = `${result.stderr ?? ''}${result.error === undefined ? '' : `\n${result.error.message}`}`;
  return { status: result.status, stdout, stderr, output: `${stdout}${stderr}` };
}

/** A running child, for long-lived commands such as `preview`. */
export function spawnAnc(cwd: string, args: readonly string[], options: CliOptions = {}): ChildProcessWithoutNullStreams {
  const [argv, env] = invocation(args, options);
  return spawn(process.execPath, argv, { cwd, env });
}

/** {@link runAnc} without blocking the event loop, so in-process fakes keep serving. */
export async function runAncAsync(cwd: string, args: readonly string[], options: CliOptions = {}): Promise<CliResult> {
  const warm = process.env[WARM_SOCKET_VARIABLE];
  if (warm !== undefined && !options.cold && options.preload === undefined && args[0] !== 'preview') {
    const [, env] = invocation(args, options);
    const { status, stdout, stderr, output } = await requestWarm(warm, {
      cwd,
      argv: args,
      env,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    return { status, stdout, stderr, output };
  }
  const child = spawnAnc(cwd, args, options);
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const streams = { stdout: '', stderr: '', output: '' };
  for (const name of ['stdout', 'stderr'] as const) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk: string) => {
      streams[name] += chunk;
      streams.output += chunk;
    });
  }
  try {
    const [status] = (await once(child, 'close')) as [number | null];
    return { status, ...streams };
  } finally {
    clearTimeout(timer);
  }
}

function asBuildFailure(error: unknown): BuildFailure {
  // By name, not `instanceof`: the producer may be loaded as a second module instance.
  assert.ok(
    error instanceof Error && error.name === 'BuildFailure',
    `expected a BuildFailure, got ${String(error)}`,
  );
  return error as BuildFailure;
}

/** The `BuildFailure` a synchronous call threw, or a failed assertion. */
export function expectBuildFailure(run: () => unknown, accepted = 'the call was accepted'): BuildFailure {
  try {
    run();
  } catch (error) {
    return asBuildFailure(error);
  }
  return assert.fail(accepted);
}

/** The `BuildFailure` a promise (or async call) rejected with, or a failed assertion. */
export async function refusalOf(
  run: Promise<unknown> | (() => Promise<unknown>),
  accepted = 'the call was accepted',
): Promise<BuildFailure> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    return asBuildFailure(error);
  }
  return assert.fail(accepted);
}
