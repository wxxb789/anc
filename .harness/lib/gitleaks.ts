/**
 * Repository source-tree Gitleaks check using committed `.gitleaks.toml`.
 *
 * Fails closed when `.gitleaks.toml` is missing. When `gitleaks` is absent
 * from PATH: returns `FAIL` under `CI=true`, and `SKIP` locally.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveExecutable, runCommand } from './process.ts';

export interface GitleaksOutcome {
  readonly status: 'PASS' | 'FAIL' | 'SKIP';
  readonly detail: string;
  readonly output?: string;
}

export function isCiEnvironment(env: NodeJS.ProcessEnv): boolean {
  const value = env['CI']?.trim().toLowerCase();
  return value === 'true' || value === '1';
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
  const outcome = await runCommand({
    command: [
      executable.path,
      'dir',
      '--no-banner',
      '--no-color',
      '--redact=100',
      '--log-level',
      'error',
      '--config',
      configPath,
      '.',
    ],
    cwd: root,
    timeoutMs,
    env,
  });
  if (outcome.timedOut) {
    return { status: 'FAIL', detail: `timed out after ${timeoutMs / 1000}s`, output: outcome.output };
  }
  if (outcome.status === 0) return { status: 'PASS', detail: '0 findings (.gitleaks.toml)' };
  return { status: 'FAIL', detail: `exit ${outcome.status ?? 'none'}`, output: outcome.output };
}
