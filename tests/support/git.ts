/**
 * Hermetic git for fixtures: no system or user configuration, no ambient ignore
 * file, and a fixed identity and date, so a fixture repository is the same on
 * every host.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

import { runAnc } from './cli.ts';
import { removeScratch, runTempRoot, writeTree } from './scratch.ts';

export const FIXTURE_DATE = '2020-01-01T00:00:00Z';

let emptyHome: { directory: string; file: string } | undefined;

function neutralHome(): { directory: string; file: string } {
  if (emptyHome === undefined) {
    // A real empty file: git on Windows does not accept `os.devNull` everywhere.
    const directory = join(runTempRoot(), `git-home-${process.pid}-${threadId}`);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'empty');
    writeFileSync(file, '');
    emptyHome = { directory, file };
  }
  return emptyHome;
}

/** The environment git (or an `anc` run that shells out to git) should see. */
export function gitEnv(date: string = FIXTURE_DATE): NodeJS.ProcessEnv {
  const { directory, file } = neutralHome();
  return {
    ...process.env,
    // Inherited from a surrounding hook, these would redirect every command.
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: file,
    GIT_CONFIG_GLOBAL: file,
    // `~/.config/git/ignore` applies even without any config file.
    XDG_CONFIG_HOME: directory,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.excludesFile',
    GIT_CONFIG_VALUE_0: file,
    GIT_CONFIG_KEY_1: 'init.defaultBranch',
    GIT_CONFIG_VALUE_1: 'main',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}

/** Run git and report the outcome, for probes where a nonzero status is an answer. */
export function gitResult(cwd: string, args: readonly string[], date?: string): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(date) });
  return { status, stdout: stdout ?? '', stderr: stderr ?? '' };
}

function gitAt(cwd: string, args: readonly string[], date?: string): string {
  const result = gitResult(cwd, args, date);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

/** Run git, asserting success; returns stdout. */
export function git(cwd: string, ...args: string[]): string {
  return gitAt(cwd, args);
}

/**
 * The `.git` of one empty repository per run. Fixtures copy it rather than spawn
 * `git init`: on Windows the process costs several times the copy. Nothing in it
 * depends on where it lives.
 */
function emptyGitDirectory(): string {
  const shared = join(runTempRoot(), 'git-empty');
  if (!existsSync(shared)) {
    const staging = `${shared}.tmp-${process.pid}-${threadId}`;
    git(runTempRoot(), 'init', '--quiet', staging);
    // Sample hooks are most of the files a copy would otherwise move.
    removeScratch(join(staging, '.git', 'hooks'));
    try {
      // Atomic, so another worker never copies a half-initialised repository.
      renameSync(staging, shared);
    } catch {
      // Another worker won, or Windows still holds a handle. Either directory
      // is a finished repository, and the run root's removal takes the spare.
      return join(existsSync(shared) ? shared : staging, '.git');
    }
  }
  return join(shared, '.git');
}

export function initRepo(directory: string, options: { origin?: string } = {}): void {
  // Unlike `git init`, a copy over an existing repository would reset it.
  cpSync(emptyGitDirectory(), join(directory, '.git'), { recursive: true, force: false, errorOnExist: true });
  if (options.origin !== undefined) git(directory, 'remote', 'add', 'origin', options.origin);
}

export function commitAll(directory: string, message: string, isoDate?: string): void {
  git(directory, 'add', '-A');
  gitAt(directory, ['commit', '--quiet', '-m', message], isoDate);
}

/** Commit the tree, run `anc review`, and commit the resulting publish set. */
export function commitReviewedPublishSet(directory: string): void {
  commitAll(directory, 'notes');
  const review = runAnc(directory, ['review'], { env: gitEnv() });
  assert.equal(review.status, 0, `review failed:\n${review.output}`);
  git(directory, 'add', '.publish-set.json');
  git(directory, 'commit', '--quiet', '-m', 'publish set');
}

export interface TemplateRepoOptions {
  origin?: string;
  /** Also commit a current `.publish-set.json`. */
  reviewed?: boolean;
}

const templates = new Map<string, string>();

/**
 * A committed repository built once per process and copied per test. Returns a
 * function that copies it into `destination` and returns `destination`.
 */
export function templateRepo(
  files: Readonly<Record<string, string | Uint8Array>>,
  options: TemplateRepoOptions = {},
): (destination: string) => string {
  const hash = createHash('sha256').update(JSON.stringify(options));
  for (const name of Object.keys(files).sort()) hash.update(`\0${name}\0`).update(files[name]!);
  const key = hash.digest('hex').slice(0, 16);

  return (destination) => {
    let template = templates.get(key);
    if (template === undefined || !existsSync(template)) {
      template = join(runTempRoot(), `repo-${process.pid}-${threadId}-${templates.size}-${key}`);
      initRepo(template, options);
      writeTree(template, files);
      if (options.reviewed === true) commitReviewedPublishSet(template);
      else commitAll(template, 'notes');
      templates.set(key, template);
    }
    cpSync(template, destination, { recursive: true });
    return destination;
  };
}
