/**
 * Child-process plumbing for every harness check.
 *
 * Two properties are held here because each fails silently when it is wrong on
 * Windows: an executable is resolved through `PATHEXT` instead of by appending
 * `.exe`, and a check that overruns its deadline is terminated as a process
 * tree rather than left holding the pipes this runner reads.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

export interface ResolvedExecutable {
  readonly path: string;
  readonly kind: 'native' | 'shim';
}

export interface CommandOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CommandOutcome {
  readonly status: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

export class MissingExecutableError extends Error {
  constructor(name: string) {
    super(`missing executable on PATH: ${name}`);
    this.name = 'MissingExecutableError';
  }
}

export class UnsafeShimArgumentsError extends Error {
  constructor(argument: string) {
    super(
      `refusing to pass ${JSON.stringify(argument)} through cmd.exe: a .cmd/.bat shim cannot ` +
        'receive & | < > ^ % ! " or a newline without cmd.exe interpreting it',
    );
    this.name = 'UnsafeShimArgumentsError';
  }
}

export interface Invocation {
  readonly file: string;
  readonly args: readonly string[];
  /** Whether Node must hand the arguments to `cmd.exe` exactly as written. */
  readonly verbatim: boolean;
}

const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const SHIM_EXTENSIONS: Readonly<Record<string, true>> = { '.bat': true, '.cmd': true };
const CMD_METACHARACTERS = /[&|<>^%!"\r\n]/;
const CAPTURE_LIMIT = 256 * 1024;
const TERMINATION_GRACE_MS = 5_000;

/**
 * Look up an environment variable whose spelling a host may case differently.
 *
 * An exact-case entry wins, so a caller's `PATH` is not shadowed by the
 * `Path` Windows already had in `process.env`; otherwise the last
 * case-insensitive entry wins, matching what the Windows loader does.
 */
export function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  const wanted = name.toLowerCase();
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted) found = value;
  }
  return found;
}

/** Split a search path, dropping the quotes a Windows installer may leave in it. */
export function splitSearchPath(value: string, platform: NodeJS.Platform = process.platform): string[] {
  return value
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => {
      const trimmed = entry.trim();
      return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
        ? trimmed.slice(1, -1)
        : trimmed;
    })
    .filter((entry) => entry.length > 0);
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const declared = environmentValue(env, 'PATHEXT') ?? WINDOWS_DEFAULT_PATHEXT;
  return declared
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension.length > 0)
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`));
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve one executable name to a real file.
 *
 * On Windows the bare extensionless name is never accepted: that file is a POSIX
 * shim for Git Bash, and running it from Node fails. `PATHEXT` order decides,
 * matched case-insensitively the way the Windows loader does — reading the
 * directory listing rather than guessing the spelling also lets these rules be
 * tested on a case-sensitive filesystem.
 */
export function resolveExecutable(
  name: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform } = {},
): ResolvedExecutable | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const windows = platform === 'win32';
  const extensions = windows ? windowsExtensions(env) : [];
  const named = extname(name).toLowerCase();
  const bases = windows && !extensions.includes(named) ? extensions.map((extension) => `${name}${extension}`) : [name];

  const listings = new Map<string, string[] | undefined>();
  const listing = (directory: string): string[] | undefined => {
    if (!listings.has(directory)) {
      try {
        listings.set(directory, readdirSync(directory));
      } catch {
        listings.set(directory, undefined);
      }
    }
    return listings.get(directory);
  };
  const existing = (candidate: string): string | undefined => {
    if (!windows) return isExecutableFile(candidate) ? candidate : undefined;
    const directory = dirname(candidate);
    const wanted = basename(candidate).toLowerCase();
    const entry = listing(directory)?.find((name) => name.toLowerCase() === wanted);
    if (entry === undefined) return undefined;
    // The listing carries the real casing, which is what must be executed;
    // `isFile` keeps a directory named `foo.cmd` from being run as one.
    const actual = join(directory, entry);
    return isFile(actual) ? actual : undefined;
  };

  const explicit = name.includes('/') || name.includes('\\');
  const directories = explicit ? [''] : splitSearchPath(environmentValue(env, 'PATH') ?? '', platform);
  for (const directory of directories) {
    for (const base of bases) {
      const candidate = explicit ? resolve(base) : join(directory, base);
      const found = existing(candidate);
      if (found === undefined) continue;
      return { path: found, kind: SHIM_EXTENSIONS[extname(found).toLowerCase()] ? 'shim' : 'native' };
    }
  }
  return undefined;
}

/**
 * The Node executable a child that runs *shipped* code must be spawned on.
 *
 * The harness runs under Bun, where `process.execPath` is Bun; a smoke child
 * spawned that way would exercise the package on a runtime it does not promise.
 * Resolve the Node on `PATH` instead, and refuse a `.cmd`/`.bat` shim because
 * `CreateProcess` cannot start one without the `cmd.exe` wrapper `runCommand`
 * builds, which these smoke call sites do not use.
 */
export function productNode(env: NodeJS.ProcessEnv = process.env): string {
  const resolved = resolveExecutable('node', { env });
  if (resolved === undefined) throw new MissingExecutableError('node');
  if (resolved.kind === 'shim') {
    throw new Error(`node resolved to a shim (${resolved.path}); put a native node on PATH before the packaged smoke`);
  }
  return resolved.path;
}

/** Refuse an argument `cmd.exe` would reinterpret before a `.cmd`/`.bat` shim ran. */
export function assertCmdSafeArguments(args: readonly string[]): void {
  for (const argument of args) if (CMD_METACHARACTERS.test(argument)) throw new UnsafeShimArgumentsError(argument);
}

/** Quote one argument for the cmd.exe command line a shim needs. */
export function quoteForCmd(value: string): string {
  return /[\s&|<>^]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function buildInvocation(
  resolved: ResolvedExecutable,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Invocation {
  if (platform !== 'win32' || resolved.kind === 'native') {
    return { file: resolved.path, args, verbatim: false };
  }
  assertCmdSafeArguments(args);
  const line = [quoteForCmd(resolved.path), ...args.map(quoteForCmd)].join(' ');
  // `/s` with one pair of outer quotes is the form cmd.exe strips back to the
  // command it should run; without both, a shim path or argument containing a
  // space is split. `windowsVerbatimArguments` stops Node quoting it again.
  return {
    file: environmentValue(env, 'ComSpec') ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
  };
}

function killProcessTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (platform === 'win32') {
    const taskkill = resolveExecutable('taskkill', { platform });
    if (taskkill !== undefined) {
      spawnSync(taskkill.path, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    }
  } else {
    try {
      // The child is spawned detached, so its pid is its process-group id.
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall through to the single-process kill.
    }
  }
  child.kill('SIGKILL');
}

const TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/**
 * Terminate the active child group when the runner itself is interrupted.
 *
 * `detached: true` on POSIX is what lets the timeout kill a whole group, and it
 * also means the child outlives its parent's signals: without this, Ctrl-C
 * leaves a build or test suite running after the runner exits. The disposer is
 * idempotent and removes every listener, so a normal run leaks none.
 */
function forwardTermination(child: ChildProcess, platform: NodeJS.Platform): () => void {
  const handlers = new Map<NodeJS.Signals, () => void>();
  const remove = (): void => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    handlers.clear();
  };
  for (const signal of TERMINATION_SIGNALS) {
    const handler = (): void => {
      killProcessTree(child, platform);
      remove();
      // Re-raise so the runner still exits with the signal's status instead of
      // swallowing the interrupt and continuing.
      process.kill(process.pid, signal);
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return remove;
}

/** Normalize a child's line endings before anything parses or prints them. */
export function normalizeNewlines(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

/** Keep failures printable: one noisy check must not bury the summary. */
export function boundedLines(output: string, limit = 12): string[] {
  const lines = normalizeNewlines(output)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return lines.length <= limit ? lines : [...lines.slice(0, limit), `... ${lines.length - limit} more lines`];
}

/** Run one check's command, capturing both streams and enforcing a hard deadline. */
export async function runCommand(options: CommandOptions): Promise<CommandOutcome> {
  const env = options.env ?? process.env;
  const platform = process.platform;
  const resolved = resolveExecutable(options.command[0]!, { env, platform });
  if (resolved === undefined) throw new MissingExecutableError(options.command[0]!);
  const invocation = buildInvocation(resolved, options.command.slice(1), env, platform);
  const { promise, resolve: settle } = Promise.withResolvers<CommandOutcome>();

  const child = spawn(invocation.file, [...invocation.args], {
    cwd: options.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: platform !== 'win32',
    windowsVerbatimArguments: invocation.verbatim,
  });
  const removeTerminationHandlers = forwardTermination(child, platform);

  let output = '';
  let timedOut = false;
  let finished = false;
  const timers: NodeJS.Timeout[] = [];
  const append = (chunk: string): void => {
    output += chunk;
    if (output.length > CAPTURE_LIMIT) output = output.slice(-CAPTURE_LIMIT);
  };
  const finish = (status: number | null): void => {
    if (finished) return;
    finished = true;
    for (const timer of timers) clearTimeout(timer);
    removeTerminationHandlers();
    settle({ status, timedOut, output: normalizeNewlines(output) });
  };

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.on('error', (error) => {
    append(`${error.message}\n`);
    finish(null);
  });
  child.on('close', (code) => finish(code));

  timers.push(
    setTimeout(() => {
      timedOut = true;
      killProcessTree(child, platform);
      // A grandchild that outlived taskkill /T can still hold the pipes open.
      timers.push(
        setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, TERMINATION_GRACE_MS),
      );
    }, options.timeoutMs),
  );

  return await promise;
}

/** Run a short command to completion; used for `git`, which spawns no grandchildren. */
export function runCommandSync(options: CommandOptions): CommandOutcome {
  const env = options.env ?? process.env;
  const platform = process.platform;
  const resolved = resolveExecutable(options.command[0]!, { env, platform });
  if (resolved === undefined) throw new MissingExecutableError(options.command[0]!);
  const invocation = buildInvocation(resolved, options.command.slice(1), env, platform);
  const result = spawnSync(invocation.file, [...invocation.args], {
    cwd: options.cwd,
    env,
    encoding: 'utf8',
    timeout: options.timeoutMs,
    maxBuffer: CAPTURE_LIMIT,
    windowsHide: true,
    windowsVerbatimArguments: invocation.verbatim,
  });
  const timedOut = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  return {
    status: result.status,
    timedOut,
    output: normalizeNewlines(`${result.stdout ?? ''}${result.stderr ?? ''}`),
  };
}
