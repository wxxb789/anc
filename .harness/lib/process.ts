/**
 * Child-process plumbing for harness checks and smoke scripts: `Bun.which` /
 * `PATHEXT` resolution (no `shell: true`), safe `cmd.exe /d /s /c` quoting,
 * temp-file stdio capture (no Windows pipe-inheritance hangs), and tree-kill.
 */

import { accessSync, closeSync, constants, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

export interface ResolvedExecutable { readonly path: string; readonly kind: 'native' | 'shim'; }
export interface CommandOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly inheritStdio?: boolean;
  /** Byte limit for captured stdout+stderr (`Infinity` preserves complete output). Default: 256 KiB. */
  readonly maxOutputBytes?: number;
}
export interface CommandOutcome { readonly status: number | null; readonly timedOut: boolean; readonly output: string; readonly truncated: boolean; }
export interface Invocation { readonly file: string; readonly args: readonly string[]; readonly verbatim: boolean; }

export class MissingExecutableError extends Error {
  constructor(name: string) { super(`missing executable on PATH: ${name}`); this.name = 'MissingExecutableError'; }
}
export class UnsafeShimArgumentsError extends Error {
  constructor(argument: string) {
    super(`refusing to pass ${JSON.stringify(argument)} through cmd.exe: unsafe metacharacter`);
    this.name = 'UnsafeShimArgumentsError';
  }
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const SHIM_EXTS: Readonly<Record<string, true>> = { '.bat': true, '.cmd': true };
const CMD_UNSAFE = /[&|<>^%!"\r\n\0]/;
const CAPTURE_LIMIT = 256 * 1024;
const TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

export function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  const wanted = name.toLowerCase();
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) if (key.toLowerCase() === wanted) found = value;
  return found;
}

export function splitSearchPath(value: string, platform: NodeJS.Platform = process.platform): string[] {
  return value.split(platform === 'win32' ? ';' : ':').map((e) => e.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
}

function isFile(path: string, requireExec: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (requireExec) accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/** Resolve an executable via `Bun.which` / `PATHEXT`; never picks an extensionless POSIX shim on Windows. */
export function resolveExecutable(
  name: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform } = {},
): ResolvedExecutable | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const windows = platform === 'win32';
  const explicit = name.includes('/') || name.includes('\\');
  const dirs = explicit ? [''] : splitSearchPath(environmentValue(env, 'PATH') ?? '', platform);

  if (platform === process.platform && !explicit && (!windows || environmentValue(env, 'PATHEXT') === undefined)) {
    const hit = dirs.length > 0 ? Bun.which(name, { PATH: dirs.join(windows ? ';' : ':') }) : null;
    if (hit !== null && isFile(hit, !windows)) {
      const ext = extname(hit).toLowerCase();
      if (!windows || ext.length > 0) return { path: hit, kind: SHIM_EXTS[ext] ? 'shim' : 'native' };
    }
  }

  const exts = windows
    ? (environmentValue(env, 'PATHEXT') ?? DEFAULT_PATHEXT).split(';').map((e) => e.trim().toLowerCase()).filter(Boolean).map((e) => (e.startsWith('.') ? e : `.${e}`))
    : [];
  const bases = windows && !exts.includes(extname(name).toLowerCase()) ? exts.map((e) => `${name}${e}`) : [name];
  const listings = new Map<string, string[] | undefined>();
  for (const dir of dirs) {
    for (const base of bases) {
      const candidate = explicit ? resolve(base) : join(dir, base);
      if (!windows) { if (isFile(candidate, true)) return { path: candidate, kind: 'native' }; continue; }
      const parent = dirname(candidate);
      if (!listings.has(parent)) { try { listings.set(parent, readdirSync(parent)); } catch { listings.set(parent, undefined); } }
      const entry = listings.get(parent)?.find((item) => item.toLowerCase() === basename(candidate).toLowerCase());
      if (entry === undefined) continue;
      const actual = join(parent, entry);
      if (isFile(actual, false)) return { path: actual, kind: SHIM_EXTS[extname(actual).toLowerCase()] ? 'shim' : 'native' };
    }
  }
  return undefined;
}

/** Resolve native Node on PATH so packaged smoke checks measure Node rather than Bun. */
export function productNode(env: NodeJS.ProcessEnv = process.env): string {
  const resolved = resolveExecutable('node', { env });
  if (resolved === undefined) throw new MissingExecutableError('node');
  if (resolved.kind === 'shim') throw new Error(`node resolved to a shim (${resolved.path}); put a native node on PATH`);
  return resolved.path;
}

export function assertCmdSafeArguments(args: readonly string[]): void {
  for (const arg of args) if (CMD_UNSAFE.test(arg)) throw new UnsafeShimArgumentsError(arg);
}

/** Quote one argument for cmd.exe `/d /s /c`, including empty strings and `,`, `;`, `=` delimiters. */
export function quoteForCmd(value: string): string {
  if (value.length === 0) return '""';
  return /[\s,;=]/.test(value) ? `"${value}"` : value;
}

export function buildInvocation(resolved: ResolvedExecutable, args: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Invocation {
  if (platform !== 'win32' || resolved.kind === 'native') return { file: resolved.path, args, verbatim: false };
  assertCmdSafeArguments([resolved.path, ...args]);
  const line = [quoteForCmd(resolved.path), ...args.map(quoteForCmd)].join(' ');
  return { file: environmentValue(env, 'ComSpec') ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

export function killProcessTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    Bun.spawnSync([Bun.which('taskkill') ?? 'taskkill', '/PID', String(pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
}

function forwardTermination(pid: number, platform: NodeJS.Platform): () => void {
  const handlers = new Map<NodeJS.Signals, () => void>();
  const remove = (): void => { for (const [s, h] of handlers) process.off(s, h); handlers.clear(); };
  for (const signal of TERMINATION_SIGNALS) {
    const handler = (): void => { killProcessTree(pid, platform); remove(); process.kill(process.pid, signal); };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return remove;
}

export function normalizeNewlines(text: string): string { return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n'); }

/**
 * A failing check's output, cut to fit the report: the first lines say what ran
 * and the last say why it failed (a test runner prints its failures and summary
 * last), so both ends are kept and the middle is elided.
 */
export function boundedLines(output: string, head = 6, tail = 40): string[] {
  const lines = normalizeNewlines(output).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (lines.length <= head + tail) return lines;
  return [...lines.slice(0, head), `... ${lines.length - head - tail} more lines`, ...lines.slice(-tail)];
}

function resolveInvocation(options: CommandOptions): { invocation: Invocation; env: NodeJS.ProcessEnv } {
  const env = options.env ?? process.env;
  const resolved = resolveExecutable(options.command[0]!, { env, platform: process.platform });
  if (resolved === undefined) throw new MissingExecutableError(options.command[0]!);
  return { invocation: buildInvocation(resolved, options.command.slice(1), env, process.platform), env };
}

function openCapture(inherit?: boolean): { dir?: string; path?: string; fd?: number } {
  if (inherit) return {};
  const dir = mkdtempSync(join(tmpdir(), 'anc-proc-'));
  const path = join(dir, 'stdio.log');
  try {
    return { dir, path, fd: openSync(path, 'w') };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    throw error;
  }
}

function closeCapture(cap: { dir?: string; fd?: number }, removeDir: boolean): void {
  if (cap.fd !== undefined) { try { closeSync(cap.fd); } catch { /* closed */ } cap.fd = undefined; }
  if (removeDir && cap.dir !== undefined) rmSync(cap.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function readCapturedAsync(path: string | undefined, maxOutputBytes: number): Promise<{ output: string; truncated: boolean }> {
  if (path === undefined) return { output: '', truncated: false };
  const file = Bun.file(path);
  const truncated = Number.isFinite(maxOutputBytes) && file.size > maxOutputBytes;
  const raw = truncated ? await file.slice(file.size - maxOutputBytes).text() : await file.text();
  return { output: normalizeNewlines(raw), truncated };
}

/** Run a command asynchronously with temp-file stdio capture, hard timeout, and tree-kill. */
export async function runCommand(options: CommandOptions): Promise<CommandOutcome> {
  const { invocation, env } = resolveInvocation(options);
  const cap = openCapture(options.inheritStdio);
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  let removeSignals = (): void => {};
  try {
    const child = Bun.spawn([invocation.file, ...invocation.args], {
      cwd: options.cwd, env,
      stdin: options.inheritStdio ? 'inherit' : 'ignore',
      stdout: options.inheritStdio ? 'inherit' : cap.fd,
      stderr: options.inheritStdio ? 'inherit' : cap.fd,
      windowsHide: true, detached: process.platform !== 'win32', windowsVerbatimArguments: invocation.verbatim,
    });
    removeSignals = forwardTermination(child.pid, process.platform);
    timer = setTimeout(() => { timedOut = true; killProcessTree(child.pid, process.platform); }, options.timeoutMs);
    const status = await child.exited;
    clearTimeout(timer);
    removeSignals();
    closeCapture(cap, false);
    const { output, truncated } = await readCapturedAsync(cap.path, options.maxOutputBytes ?? CAPTURE_LIMIT);
    return { status: timedOut ? null : status, timedOut, output, truncated };
  } catch (error) {
    clearTimeout(timer);
    removeSignals();
    throw error;
  } finally {
    closeCapture(cap, true);
  }
}

/**
 * Run a short, non-timeout-sensitive command synchronously with temp-file stdio
 * capture and `windowsHide: true`. Callers needing guaranteed process-group
 * tree-kill on timeout should use async `runCommand()` instead.
 */
export function runCommandSync(options: CommandOptions): CommandOutcome {
  const { invocation, env } = resolveInvocation(options);
  const cap = openCapture(options.inheritStdio);
  try {
    const result = Bun.spawnSync([invocation.file, ...invocation.args], {
      cwd: options.cwd, env,
      stdin: options.inheritStdio ? 'inherit' : 'ignore',
      stdout: options.inheritStdio ? 'inherit' : cap.fd,
      stderr: options.inheritStdio ? 'inherit' : cap.fd,
      timeout: options.timeoutMs, windowsHide: true, windowsVerbatimArguments: invocation.verbatim,
    });
    closeCapture(cap, false);
    const timedOut = result.exitCode === null && result.signalCode === 'SIGTERM';
    const limit = options.maxOutputBytes ?? CAPTURE_LIMIT;
    if (cap.path === undefined) return { status: timedOut ? null : result.exitCode, timedOut, output: '', truncated: false };
    const size = statSync(cap.path).size;
    const truncated = Number.isFinite(limit) && size > limit;
    const buf = readFileSync(cap.path);
    const raw = (truncated ? buf.subarray(buf.length - limit) : buf).toString('utf8');
    return { status: timedOut ? null : result.exitCode, timedOut, output: normalizeNewlines(raw), truncated };
  } finally {
    closeCapture(cap, true);
  }
}

/** Spawn a long-lived child with piped stdio (for preview server smoke); caller owns shutdown via `killProcessTree`. */
export function spawnManaged(options: { readonly command: readonly string[]; readonly cwd: string; readonly env?: NodeJS.ProcessEnv }) {
  const { invocation, env } = resolveInvocation({ ...options, timeoutMs: 0 });
  return Bun.spawn([invocation.file, ...invocation.args], {
    cwd: options.cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    windowsHide: true, detached: process.platform !== 'win32', windowsVerbatimArguments: invocation.verbatim,
  });
}
