/**
 * Content-addressed cache of passing verdicts, for local iteration only.
 *
 * A key is a digest of everything a check declares it reads. The rules that keep
 * a hit honest:
 *
 * - **Sound by default.** A check with no declared {@link InputSpec}, or an input
 *   this module cannot determine, is simply run.
 * - **Only PASS is stored**, and only when the inputs digest the same after the
 *   run as before it, so a file edited mid-run cannot inherit the verdict.
 * - **CI never reads or writes it**, and `--full` never reads it.
 * - It lives under the git directory, never in the working tree.
 *
 * Inputs are the tracked and untracked-but-not-ignored files, each with its
 * index entry and its working-tree bytes, plus the few ignored files the
 * toolchain reads anyway ({@link IGNORED_INPUTS}).
 */

import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { gitLsFiles } from './git.ts';
import { resolveExecutable, runCommand } from './process.ts';

/** Ignored files that builds and tools still read; absent ones contribute nothing. */
export const IGNORED_INPUTS: readonly string[] = [
  'src/data/content.json',
  '.env',
  '.env.local',
  '.env.production',
  '.env.production.local',
];

/** Environment variables that can change a verdict. Names and values both enter the key. */
const RELEVANT_ENV = /^(PUBLISH_|ANC_|ASTRO_|VITE_|NODE_|FONTCONFIG_|PLAYWRIGHT_|TZ$|LANG$|LC_|GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG))/i;

/** Variables that point at inputs no spec can declare; setting one turns the cache off. */
const POINTS_ELSEWHERE: readonly string[] = [
  'CONTENT_ARTIFACT',
  'SNAPSHOT_WORKSPACE',
  'PUBLISH_CONFIG_DIR',
  'ANC_BENCHMARK_TARBALL',
  'FONTCONFIG_FILE',
  'FONTCONFIG_PATH',
];

/** The harness itself decides verdicts, so it is an input to every key. */
const HARNESS_SOURCES = ['.harness/check.ts', '.harness/lib/**'] as const;

/** Entries kept per check, and passing keys kept per test file: enough to switch branches. */
export const KEPT_ENTRIES = 16;

export type ToolName = 'node' | 'bun' | 'pnpm' | 'git' | 'gitleaks' | 'chromium' | 'deps';

/** What a check reads. Globs are matched against repository-relative paths. */
export interface InputSpec {
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
  readonly tools: readonly ToolName[];
  /** Directories the check writes and later checks read; a hit requires them unchanged. */
  readonly outputs?: readonly string[];
}

/** Repository-relative path to a digest of its index entry and working-tree bytes. */
export type Snapshot = ReadonlyMap<string, string>;

export function digest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function fileDigest(path: string): string {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `link:${readlinkSync(path)}`;
    return stat.isFile() ? digest(readFileSync(path)) : 'not-a-file';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'deleted';
    throw error;
  }
}

/** What `--stage` puts before a tracked path; an untracked path is listed bare. */
const STAGE_ENTRY = /^(\d{6} [0-9a-f]+ \d)\t/;

export async function takeSnapshot(root: string, env: NodeJS.ProcessEnv): Promise<Snapshot> {
  // One listing for both kinds: process start-up dominates this function on Windows.
  const listing = await gitLsFiles(root, ['-z', '--stage', '--others', '--exclude-standard'], { env });
  const tracked = new Map<string, string>();
  const others: string[] = [];
  for (const entry of listing.split('\0').filter(Boolean)) {
    const staged = STAGE_ENTRY.exec(entry);
    if (staged === null) others.push(entry);
    else tracked.set(entry.slice(staged[0].length), staged[1]!);
  }
  const ignored = IGNORED_INPUTS.filter((path) => fileDigest(join(root, path)) !== 'deleted');
  const paths = [...tracked.keys(), ...others, ...ignored];
  return new Map(paths.map((path) => [path, `${tracked.get(path) ?? ''}:${fileDigest(join(root, path))}`]));
}

export function selectPaths(snapshot: Snapshot, include: readonly string[], exclude: readonly string[] = []): string[] {
  const matcher = (patterns: readonly string[]) => {
    const globs = patterns.map((pattern) => new Bun.Glob(pattern));
    return (path: string) => globs.some((glob) => glob.match(path));
  };
  const included = matcher(include);
  const excluded = matcher(exclude);
  return [...snapshot.keys()].filter((path) => included(path) && !excluded(path)).sort();
}

/** A digest of every file under `directory`, or `absent` (also while a concurrent build rewrites it). */
export function treeDigest(directory: string): string {
  try {
    const members = (readdirSync(directory, { recursive: true }) as string[])
      .filter((name) => statSync(join(directory, name)).isFile())
      .map((name) => [name.replaceAll('\\', '/'), digest(readFileSync(join(directory, name)))])
      .sort(([left], [right]) => (left! < right! ? -1 : 1));
    return digest(JSON.stringify(members));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  }
}

async function versionOf(root: string, env: NodeJS.ProcessEnv, command: readonly string[]): Promise<string> {
  if (resolveExecutable(command[0]!, { env }) === undefined) return 'absent';
  const outcome = await runCommand({ command, cwd: root, env, timeoutMs: 60_000 });
  return `${outcome.status}:${outcome.output.trim()}`;
}

/** Whether the browser gates would run or skip; a skip must not answer for a run. */
const CHROMIUM_PROBE =
  "try{require('fs').existsSync(require('playwright').chromium.executablePath())}catch{false}";

const TOOL_PROBES: Readonly<
  Record<ToolName, (root: string, env: NodeJS.ProcessEnv) => Promise<string | undefined> | string | undefined>
> = {
  node: (root, env) => versionOf(root, env, ['node', '--version']),
  bun: () => Bun.version,
  pnpm: (root, env) => versionOf(root, env, ['pnpm', '--version']),
  git: (root, env) => versionOf(root, env, ['git', '--version']),
  gitleaks: (root, env) => versionOf(root, env, ['gitleaks', 'version']),
  chromium: (root, env) => versionOf(root, env, ['node', '-p', CHROMIUM_PROBE]),
  // What is installed, not what is declared: a pull without an install must miss.
  // Without it the dependency tree is unknown, so nothing that uses it is cached.
  deps: (root) => {
    const installed = fileDigest(join(root, 'node_modules/.pnpm/lock.yaml'));
    return installed === 'deleted' ? undefined : installed;
  },
};

export interface VerifyCache {
  /** False under `--full`: run everything, but still record what passed. */
  readonly read: boolean;
  snapshot(): Promise<Snapshot>;
  /** The key over `paths` of `snapshot`, or `undefined` when a tool input is unknown. */
  key(identity: unknown, snapshot: Snapshot, paths: readonly string[], tools: readonly ToolName[]): Promise<string | undefined>;
  get<Entry>(namespace: string, name: string): Entry | undefined;
  put(namespace: string, name: string, entry: unknown): void;
}

/** Open the cache, or `undefined` under CI, outside git, and when an input cannot be declared. */
export async function openCache(
  root: string,
  env: NodeJS.ProcessEnv,
  options: { readonly read: boolean },
): Promise<VerifyCache | undefined> {
  // Any non-empty `CI`, wider than `isCiEnvironment`: a doubtful case must run everything.
  if ((env['CI'] ?? '') !== '') return undefined;
  if (POINTS_ELSEWHERE.some((name) => (env[name] ?? '') !== '')) return undefined;
  if (resolveExecutable('git', { env }) === undefined) return undefined;
  const probe = await runCommand({
    command: ['git', 'rev-parse', '--git-path', 'anc-verify-cache'],
    cwd: root,
    env,
    timeoutMs: 60_000,
  });
  if (probe.status !== 0) return undefined;
  const directory = resolve(root, probe.output.trim());
  const versions = new Map<ToolName, Promise<string | undefined>>();
  const version = (tool: ToolName) => {
    let pending = versions.get(tool);
    if (pending === undefined) {
      pending = Promise.resolve(TOOL_PROBES[tool](root, env));
      versions.set(tool, pending);
    }
    return pending;
  };
  const environment = Object.entries(env)
    .filter(([name, value]) => value !== undefined && RELEVANT_ENV.test(name))
    .sort(([left], [right]) => (left < right ? -1 : 1));

  // Concurrent callers share one read. That is sound because contents are read
  // in one synchronous step at the end, after every caller sharing it has asked.
  let reading: Promise<Snapshot> | undefined;

  return {
    read: options.read,
    snapshot: () =>
      (reading ??= takeSnapshot(root, env).finally(() => {
        reading = undefined;
      })),
    async key(identity, snapshot, paths, tools) {
      const resolved = await Promise.all(tools.map(async (tool) => [tool, await version(tool)] as const));
      if (resolved.some(([, value]) => value === undefined)) return undefined;
      const members = [...new Set([...paths, ...selectPaths(snapshot, HARNESS_SOURCES)])]
        .sort()
        .map((path) => [path, snapshot.get(path) ?? 'absent']);
      return digest(JSON.stringify([process.platform, process.arch, identity, resolved, environment, members]));
    },
    get<Entry>(namespace: string, name: string): Entry | undefined {
      try {
        return JSON.parse(readFileSync(join(directory, namespace, `${name}.json`), 'utf8')) as Entry;
      } catch {
        // Missing or torn: a miss, never an error.
        return undefined;
      }
    },
    put(namespace, name, entry) {
      // A verdict that cannot be recorded costs a re-run, never a failed check.
      try {
        const folder = join(directory, namespace);
        mkdirSync(folder, { recursive: true });
        const staging = join(folder, `${name}.${process.pid}.tmp`);
        writeFileSync(staging, JSON.stringify(entry));
        renameSync(staging, join(folder, `${name}.json`));
        const entries = readdirSync(folder)
          .map((file) => ({ file, at: statSync(join(folder, file), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
          .sort((left, right) => right.at - left.at);
        for (const { file } of entries.slice(KEPT_ENTRIES)) rmSync(join(folder, file), { force: true });
      } catch (error) {
        console.error(`verify cache not written: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
