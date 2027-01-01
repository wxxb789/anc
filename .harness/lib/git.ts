/** The one `git ls-files` wrapper: an incomplete listing is an error, never a smaller clean scan. */

import { runCommand } from './process.ts';

export interface GitListOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export async function gitLsFiles(root: string, args: readonly string[], options: GitListOptions = {}): Promise<string> {
  const label = ['git', 'ls-files', ...args].join(' ');
  const outcome = await runCommand({
    command: ['git', 'ls-files', ...args],
    cwd: root,
    timeoutMs: options.timeoutMs ?? 60_000,
    env: options.env,
    maxOutputBytes: options.maxOutputBytes ?? Number.POSITIVE_INFINITY,
  });
  if (outcome.timedOut) throw new Error(`${label} timed out`);
  if (outcome.truncated) throw new Error(`${label} output was truncated; refusing incomplete scan`);
  if (outcome.status !== 0) {
    const reason = outcome.output.split('\n').find((line) => line.trim().length > 0) ?? 'no output';
    throw new Error(`${label} exited ${outcome.status ?? 'none'}: ${reason}`);
  }
  return outcome.output;
}
