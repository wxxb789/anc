/**
 * The line-ending invariant, read from git's index rather than from
 * `.gitattributes`: an attribute file says what git *would* do, while
 * `git ls-files --eol` reports what the committed bytes actually are.
 */

import { runCommand } from './process.ts';

export interface LineEndingScan {
  readonly trackedFiles: number;
  readonly violations: readonly string[];
}

/**
 * The three metadata columns end at the tab git puts before the path; the
 * `attr/` column itself contains spaces (`attr/text=auto eol=lf`). The index
 * mode is empty for an entry git does not read as text — a symlink, a binary —
 * and only `crlf`/`mixed` are violations.
 */
const EOL_METADATA = /^i\/(\S*)\s+w\/\S*\s+attr\//;

/**
 * Tracked files whose index entry carries CRLF or mixed endings.
 *
 * A repo with no tracked files throws instead of reporting clean: an empty
 * instrument is not a pass.
 */
export async function findLineEndingViolations(
  root: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number; readonly maxOutputBytes?: number } = {},
): Promise<LineEndingScan> {
  const outcome = await runCommand({
    command: ['git', 'ls-files', '--eol'],
    cwd: root,
    timeoutMs: options.timeoutMs ?? 60_000,
    env: options.env,
    maxOutputBytes: options.maxOutputBytes ?? Number.POSITIVE_INFINITY,
  });
  if (outcome.timedOut) throw new Error('git ls-files --eol timed out');
  if (outcome.truncated) throw new Error('git ls-files --eol output was truncated; refusing incomplete scan');
  if (outcome.status !== 0) {
    const reason = outcome.output.split('\n').find((line) => line.trim().length > 0) ?? 'no output';
    throw new Error(`git ls-files --eol exited ${outcome.status ?? 'none'}: ${reason}`);
  }

  const violations: string[] = [];
  let trackedFiles = 0;
  for (const line of outcome.output.split('\n')) {
    if (line.trim().length === 0) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) throw new Error(`unreadable git ls-files --eol line: ${line}`);
    const parsed = EOL_METADATA.exec(line.slice(0, tab));
    if (parsed === null) throw new Error(`unreadable git ls-files --eol line: ${line}`);
    trackedFiles += 1;
    const mode = parsed[1]!;
    if (mode === 'crlf' || mode === 'mixed') violations.push(`${line.slice(tab + 1)} (i/${mode})`);
  }
  if (trackedFiles === 0) throw new Error('git ls-files --eol listed no tracked files, so the scan proves nothing');
  return { trackedFiles, violations };
}
