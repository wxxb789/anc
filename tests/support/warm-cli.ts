/**
 * The pool of warm CLI hosts (`warm-cli-host.ts`), and the socket through which
 * every test worker shares it.
 *
 * One pool per run rather than per worker: `isolate: true` gives each test file
 * a new worker, so a per-worker host would import Astro once per file again.
 * The pool lives in Vitest's main process (`warm-cli-setup.ts`).
 *
 * It grows with demand and never queues, so concurrency is what spawning gave;
 * it only keeps a bounded number of idle hosts. A host is retired after
 * {@link MAX_RUNS} runs because every run loads another copy of this package's
 * modules, and Node never unloads one.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect, createServer, type Server } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { HostReply, HostRequest } from './warm-cli-host.ts';

/** Where the run's pool listens; unset means every invocation spawns the binary. */
export const WARM_SOCKET_VARIABLE = 'ANC_TEST_WARM_CLI';

const HOST = fileURLToPath(new URL('warm-cli-host.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_RUNS = 12;

/**
 * Variables Node or a dependency reads once, at start or at import. A host is
 * reused only for a request that agrees on all of them.
 */
const FIXED_AT_START = [
  'CI',
  'FONTCONFIG_FILE',
  'FONTCONFIG_PATH',
  'FORCE_COLOR',
  'NODE_DISABLE_COLORS',
  'NODE_ENV',
  'NODE_NO_WARNINGS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NO_COLOR',
] as const;

export interface WarmRequest {
  cwd: string;
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface WarmResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Both streams, in arrival order. */
  output: string;
  /** The host that served it, so a test can prove two runs shared one process. */
  pid: number | undefined;
}

interface Host {
  key: string;
  child: ChildProcess;
  runs: number;
}

/**
 * The environment a spawned child would receive. Windows names are
 * case-insensitive and `spawn` keeps the first of a sorted pair, where assigning
 * them to `process.env` one by one would keep the last.
 */
function spawnedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const seen = new Set<string>();
  const result: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    const value = env[name];
    if (seen.has(key)) continue;
    seen.add(key);
    if (value !== undefined) result[name] = value;
  }
  return result;
}

export function createWarmPool(maxIdle = Math.max(2, Math.min(8, availableParallelism() >> 2))) {
  const idle: Host[] = [];
  const live = new Set<ChildProcess>();

  function acquire(env: Record<string, string>): Host {
    const key = JSON.stringify(FIXED_AT_START.map((name) => env[name] ?? null));
    const index = idle.findIndex((host) => host.key === key);
    if (index >= 0) return idle.splice(index, 1)[0]!;
    const child = spawn(process.execPath, [HOST], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    live.add(child);
    const host = { key, child, runs: 0 };
    child.once('close', () => {
      live.delete(child);
      const at = idle.indexOf(host);
      if (at >= 0) idle.splice(at, 1);
    });
    return host;
  }

  function release(host: Host): void {
    host.runs += 1;
    if (host.runs < MAX_RUNS && idle.length < maxIdle) idle.push(host);
    else host.child.disconnect();
  }

  function run({ cwd, argv, env, timeoutMs }: WarmRequest, signal?: AbortSignal): Promise<WarmResult> {
    const defined = spawnedEnvironment(env);
    const host = acquire(defined);
    const { child } = host;
    const marker = `\0anc-warm:${randomUUID()}\0`;
    const text = { stdout: '', stderr: '' };
    const ended = { stdout: false, stderr: false };
    // Arrival order as (stream, end offset) pairs. `output` is assembled from the
    // trimmed streams at the end, so a marker split across two chunks cannot leave
    // its first half in it.
    const arrivals: ['stdout' | 'stderr', number][] = [];
    let status: number | null | undefined;

    return new Promise((resolve) => {
      const kill = (): void => void child.kill('SIGKILL');
      const timer = setTimeout(kill, timeoutMs);
      signal?.addEventListener('abort', kill, { once: true });

      const finish = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', kill);
        child.stdout!.off('data', onStdout);
        child.stderr!.off('data', onStderr);
        child.off('message', onReply);
        child.off('close', onClose);
        child.off('error', onError);
        const offsets = { stdout: 0, stderr: 0 };
        let output = '';
        for (const [name, end] of arrivals) {
          output += text[name].slice(offsets[name], end);
          offsets[name] = Math.max(offsets[name], Math.min(end, text[name].length));
        }
        resolve({ status: status!, ...text, output, pid: child.pid });
      };
      const settle = (): void => {
        if (status === undefined || !ended.stdout || !ended.stderr) return;
        finish();
        release(host);
      };
      const collect = (name: 'stdout' | 'stderr') => (chunk: string) => {
        // The marker may straddle chunks, so it is searched in the whole stream.
        const before = text[name].length;
        text[name] += chunk;
        const at = text[name].indexOf(marker, Math.max(0, before - marker.length));
        arrivals.push([name, at < 0 ? text[name].length : at]);
        if (at < 0) return;
        text[name] = text[name].slice(0, at);
        ended[name] = true;
        settle();
      };
      const onStdout = collect('stdout');
      const onStderr = collect('stderr');
      const onReply = (reply: HostReply): void => {
        status = reply.status;
        settle();
      };
      // The host ended: `process.exit`, a crash, or a kill. Its status is the run's.
      const onClose = (code: number | null): void => {
        status = code;
        finish();
      };
      const onError = (error: Error): void => {
        text.stderr += `\n${error.message}`;
        arrivals.push(['stderr', text.stderr.length]);
        kill();
      };

      child.stdout!.on('data', onStdout);
      child.stderr!.on('data', onStderr);
      child.on('message', onReply);
      child.on('close', onClose);
      child.on('error', onError);
      child.send({ cwd, argv, env: defined, marker } satisfies HostRequest);
    });
  }

  return {
    run,
    close(): void {
      for (const child of live) child.kill('SIGKILL');
    },
  };
}

export type WarmPool = ReturnType<typeof createWarmPool>;

/** Serve `pool` on a fresh local socket: one request line in, one result out. */
export async function serveWarmPool(pool: WarmPool): Promise<{ address: string; server: Server }> {
  const name = `anc-warm-${randomUUID().slice(0, 13)}`;
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  const server = createServer((socket) => {
    const abandoned = new AbortController();
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (!received.endsWith('\n')) return;
      void pool.run(JSON.parse(received) as WarmRequest, abandoned.signal).then((result) => {
        if (!socket.destroyed) socket.end(JSON.stringify(result));
      });
    });
    socket.on('error', () => socket.destroy());
    // A client never closes first, so an early close is a worker that died, and
    // its build must not keep running.
    socket.on('close', () => abandoned.abort());
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(address, resolve));
  return { address, server };
}

/** Run one request on the pool listening at `address`. */
export function requestWarm(address: string, request: WarmRequest): Promise<WarmResult> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connect(address, () => socket.write(`${JSON.stringify(request)}\n`));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (received += chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      if (received === '') reject(new Error('the warm CLI pool closed the connection without a result'));
      else resolve(JSON.parse(received) as WarmResult);
    });
  });
}
