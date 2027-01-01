/**
 * Build each distinct corpus with the real CLI once per test run, shared by
 * every isolated worker.
 *
 * A `--release` request is built in a committed repository whose publish set
 * `anc review` derived from the request's own bytes, so the key (corpus, config,
 * arguments) covers the ledger too.
 *
 * The returned `dist/` is **read-only**: other files serve and read the same
 * bytes. A test that mutates output takes {@link copyDist} first. The cache
 * lives only for the run, so a product change can never meet a stale build.
 */

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { threadId } from 'node:worker_threads';

import { runAncAsync } from './cli.ts';
import { commitReviewedPublishSet, gitEnv, initRepo } from './git.ts';
import { removeScratch, runTempRoot, writeTree } from './scratch.ts';

export interface BuildRequest {
  /** Corpus files by path relative to the content directory. */
  files: Readonly<Record<string, string>>;
  /** The same, for bytes. */
  media?: Readonly<Record<string, Uint8Array>>;
  /** `publish.config.yaml` text. */
  config?: string;
  /** Extra `anc build` arguments. */
  args?: readonly string[];
}

/** Build inside `workspace`, leaving `workspace/dist`; returns the build log. */
export type Builder = (workspace: string, request: BuildRequest) => Promise<string>;

const COMPLETE = '.complete';
const LOG = 'output.log';
const WAIT_LIMIT_MS = 600_000;

/** Every file of the request's content directory. */
export function corpusTree({ files, media, config }: BuildRequest): Record<string, string | Uint8Array> {
  return { ...files, ...media, ...(config === undefined ? {} : { 'publish.config.yaml': config }) };
}

export function buildKey(request: BuildRequest): string {
  const tree = corpusTree(request);
  const members = Object.keys(tree)
    .sort()
    .map((name) => [name, createHash('sha256').update(tree[name]!).digest('hex')]);
  return createHash('sha256')
    .update(JSON.stringify([members, request.args ?? []]))
    .digest('hex')
    .slice(0, 32);
}

const realBuild: Builder = async (workspace, request) => {
  const notes = join(workspace, 'notes');
  const args = request.args ?? [];
  const release = args.includes('--release');
  if (release) initRepo(notes);
  writeTree(notes, corpusTree(request));
  if (release) commitReviewedPublishSet(notes);
  // A release is gated on the repository it runs in, so it builds from there.
  const build = await runAncAsync(
    release ? notes : workspace,
    release ? ['build', '--out', '../dist', ...args] : ['build', '--content', 'notes', '--out', 'dist', ...args],
    { timeoutMs: WAIT_LIMIT_MS, ...(release ? { env: gitEnv() } : {}) },
  );
  if (build.status !== 0) throw new Error(`anc build failed (${build.status}):\n${build.output}`);
  return build.output;
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Take the build claim; `false` while another live process holds it. */
function claim(lock: string): boolean {
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let owner = '';
    try {
      owner = readFileSync(lock, 'utf8');
    } catch {
      // Released between the two calls; the next poll sees the result.
    }
    if (owner !== '' && !alive(Number(owner))) rmSync(lock, { force: true });
    return false;
  }
}

/** Atomically publish a finished build; a lost race discards this copy. */
async function publish(staging: string, entry: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(staging, entry);
      return;
    } catch (error) {
      if (existsSync(join(entry, COMPLETE))) return removeScratch(staging);
      // Windows refuses a rename while a scanner or exiting child holds a handle.
      if (attempt === 20) throw error;
      await sleep(100);
    }
  }
}

export function createBuildCache(root: () => string, builder: Builder = realBuild) {
  const inflight = new Map<string, Promise<string>>();

  async function produce(key: string, request: BuildRequest): Promise<string> {
    const entry = join(root(), 'builds', key);
    const lock = `${entry}.lock`;
    const failure = `${entry}.failed`;
    mkdirSync(dirname(entry), { recursive: true });
    const deadline = Date.now() + WAIT_LIMIT_MS;

    while (!existsSync(join(entry, COMPLETE))) {
      // A build is a pure function of its key, so one failure answers every waiter.
      if (existsSync(failure)) throw new Error(readFileSync(failure, 'utf8'));
      if (Date.now() > deadline) throw new Error(`timed out waiting for the build holding ${lock}`);
      if (!claim(lock)) {
        await sleep(100);
        continue;
      }
      const staging = `${entry}.tmp-${process.pid}-${threadId}`;
      try {
        // The previous owner may have finished between the check above and the claim.
        if (existsSync(join(entry, COMPLETE))) break;
        removeScratch(staging);
        mkdirSync(staging, { recursive: true });
        writeFileSync(join(staging, LOG), await builder(staging, request));
        writeFileSync(join(staging, COMPLETE), '');
        await publish(staging, entry);
      } catch (error) {
        writeFileSync(failure, error instanceof Error ? error.message : String(error));
        removeScratch(staging);
        throw error;
      } finally {
        rmSync(lock, { force: true });
      }
    }
    return join(entry, 'dist');
  }

  return (request: BuildRequest): Promise<string> => {
    const key = buildKey(request);
    let pending = inflight.get(key);
    if (pending === undefined) {
      pending = produce(key, request);
      inflight.set(key, pending);
    }
    return pending;
  };
}

/** The read-only `dist/` for this corpus, building it if no worker has yet. */
export const buildCached = createBuildCache(runTempRoot);

/** The CLI output of the build that produced `dist`. */
export function buildOutput(dist: string): string {
  return readFileSync(join(dist, '..', LOG), 'utf8');
}

/** The content directory `dist` was built from, committed and reviewed for a release. Read-only. */
export function buildContent(dist: string): string {
  return join(dist, '..', 'notes');
}

/** A private, mutable copy of a cached `dist/`. */
export function copyDist(dist: string, destination: string): string {
  cpSync(dist, destination, { recursive: true });
  return destination;
}
