/**
 * Repository source-tree Gitleaks check using committed `.gitleaks.toml`.
 *
 * Enumerates tracked and non-ignored untracked files via `git ls-files`,
 * stages regular in-repo files into a temporary directory (skipping symlinks
 * and failing closed on symlinks escaping the repository root or on 0 staged
 * files), and scans that staged directory with `gitleaks dir -v --redact=100`.
 * Fails closed when `.gitleaks.toml` is missing. When `gitleaks` is absent:
 * returns `FAIL` under `CI=true`, and `SKIP` locally.
 */

import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { MissingExecutableError, resolveExecutable, runCommand } from './process.ts';

export interface GitleaksOutcome {
  readonly status: 'PASS' | 'FAIL' | 'SKIP';
  readonly detail: string;
  readonly output?: string;
}

export function isCiEnvironment(env: NodeJS.ProcessEnv): boolean {
  const value = env['CI']?.trim().toLowerCase();
  return value === 'true' || value === '1';
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Enumerate tracked + untracked non-ignored files and stage regular in-repo
 * files into `stageDir`. Reports symlinks escaping `root` so the caller fails closed.
 */
export async function stageRepoFilesForGitleaks(
  root: string,
  stageDir: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<{ readonly stagedCount: number; readonly escapedSymlinks: readonly string[] }> {
  const outcome = await runCommand({
    command: ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    cwd: root,
    timeoutMs: options.timeoutMs ?? 60_000,
    env: options.env,
    maxOutputBytes: Number.POSITIVE_INFINITY,
  });
  if (outcome.timedOut) throw new Error('git ls-files timed out');
  if (outcome.truncated) throw new Error('git ls-files output was truncated; refusing incomplete scan');
  if (outcome.status !== 0) {
    const reason = outcome.output.split('\n').find((line) => line.trim().length > 0) ?? 'no output';
    throw new Error(`git ls-files exited ${outcome.status ?? 'none'}: ${reason}`);
  }

  const realRoot = realpathSync.native(root);
  const paths = outcome.output.split('\0').filter((entry) => entry.length > 0);
  const escapedSymlinks: string[] = [];
  let stagedCount = 0;

  for (const relPath of paths) {
    const sourcePath = join(root, relPath);
    let stat;
    try {
      stat = lstatSync(sourcePath);
    } catch {
      // Deleted from working tree while still tracked in index.
      continue;
    }
    if (stat.isSymbolicLink()) {
      try {
        const target = realpathSync.native(sourcePath);
        if (!isInsideRoot(realRoot, target)) escapedSymlinks.push(relPath);
      } catch {
        // Dangling symlink cannot point to a regular file; skip without staging.
      }
      continue;
    }
    if (!stat.isFile()) continue;
    const realSource = realpathSync.native(sourcePath);
    if (!isInsideRoot(realRoot, realSource)) {
      escapedSymlinks.push(relPath);
      continue;
    }
    const destPath = join(stageDir, relPath);
    mkdirSync(dirname(destPath), { recursive: true });
    try {
      linkSync(realSource, destPath);
    } catch {
      copyFileSync(realSource, destPath);
    }
    stagedCount += 1;
  }
  return { stagedCount, escapedSymlinks };
}

export async function runRepoGitleaks(
  root: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<GitleaksOutcome> {
  const env = options.env ?? process.env;
  const configPath = join(root, '.gitleaks.toml');
  if (!existsSync(configPath)) {
    return { status: 'FAIL', detail: 'missing committed .gitleaks.toml' };
  }

  const executable = resolveExecutable('gitleaks', { env });
  if (executable === undefined) {
    if (isCiEnvironment(env)) {
      return { status: 'FAIL', detail: 'gitleaks missing on PATH under CI=true' };
    }
    return { status: 'SKIP', detail: 'gitleaks not on PATH (local run)' };
  }

  const timeoutMs = options.timeoutMs ?? 120_000;
  const stageDir = mkdtempSync(join(tmpdir(), 'anc-gitleaks-'));
  try {
    let staged: { readonly stagedCount: number; readonly escapedSymlinks: readonly string[] };
    try {
      staged = await stageRepoFilesForGitleaks(root, stageDir, { env, timeoutMs });
    } catch (error) {
      if (error instanceof MissingExecutableError) throw error;
      return { status: 'FAIL', detail: error instanceof Error ? error.message : String(error) };
    }
    if (staged.escapedSymlinks.length > 0) {
      return {
        status: 'FAIL',
        detail: `symlink(s) escape repository root: ${staged.escapedSymlinks.join(', ')}`,
      };
    }
    if (staged.stagedCount === 0) {
      return { status: 'FAIL', detail: 'git ls-files staged 0 files; refusing empty scan' };
    }

    const outcome = await runCommand({
      command: [
        executable.path,
        'dir',
        '--no-banner',
        '--no-color',
        '-v',
        '--redact=100',
        '--config',
        configPath,
        '.',
      ],
      cwd: stageDir,
      timeoutMs,
      env,
    });
    if (outcome.timedOut) {
      return { status: 'FAIL', detail: `timed out after ${timeoutMs / 1000}s`, output: outcome.output };
    }
    if (outcome.status === 0) {
      return { status: 'PASS', detail: `0 findings across ${staged.stagedCount} files (.gitleaks.toml)` };
    }
    return { status: 'FAIL', detail: `exit ${outcome.status ?? 'none'}`, output: outcome.output };
  } finally {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
