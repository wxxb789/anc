/**
 * First and last commit dates for the corpus, from one streamed history scan.
 *
 * The producer needs this for `created`/`updated`, and the scan is the one place
 * a build reads history. It used to collect `git log` through `spawnSync` with a
 * fixed 64 MiB buffer: a repository whose history output crossed that ceiling
 * made `spawnSync` fail, and the caller read the failure as "no dates at all" —
 * every note on the site lost its dates silently, with no error and no count.
 * The scan now streams NUL-delimited records and folds them as they arrive, so
 * corpus size and history size bound memory rather than truncating it.
 *
 * Git emits newest commits first. The first date seen for a path is `updated`;
 * each older one replaces `created`. A shallow clone cannot establish creation,
 * so it emits only the latest visible update rather than asserting a false first
 * date. Dates use the committer timestamp, so a rebase may change them, and the
 * scan follows current path names rather than identities across renames. Merge
 * commits use Git's default no-diff view; their ordinary side commits still
 * count, while a resolution-only edit does not move `updated`. `-z` both keeps
 * non-ASCII names unquoted and uses NUL boundaries; names remain `/`-separated
 * on every platform, matching the walk. Outside git, for untracked files, or
 * after the deadline, the map is empty and the existing undated behaviour
 * remains.
 */

import { spawn, spawnSync } from 'node:child_process';

export interface GitDates {
  created?: string;
  updated: string;
}

/**
 * How long one history scan may run.
 *
 * A deadline rather than a byte cap: bytes were the truncation that produced a
 * silent, corpus-wide loss, while time bounds a pathological repository without
 * discarding a large but ordinary one.
 */
const GIT_LOG_DEADLINE_MS = 30_000;

/** A git object id, SHA-1 or SHA-256. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The strict ISO committer date `%cI` writes. */
const COMMIT_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/;

/**
 * The commit date of a header record, or `undefined` for a path record.
 *
 * NUL is the only byte a path cannot contain, so a path that begins with `\x1e`
 * is legal and must not be read as a header. A header is the sentinel, the
 * commit's object id, a `\x1f`, the strict ISO date, and a closing `\x1f`; a
 * bare timestamp or any other shape is a path. The object id is what keeps an
 * authored filename that happens to spell a timestamp from overwriting the
 * date later paths in its commit receive. A path forged to exactly this
 * four-field shape remains indistinguishable from a header, as it must be when
 * the only separator a path cannot contain already delimits records.
 */
function commitHeaderDate(record: string): string | undefined {
  if (!record.startsWith('\x1e') || !record.endsWith('\x1f')) return undefined;
  const fields = record.slice(1, -1).split('\x1f');
  if (fields.length !== 2) return undefined;
  const [id, value] = fields;
  if (id === undefined || value === undefined || !OBJECT_ID.test(id) || !COMMIT_DATE.test(value)) return undefined;
  return commitDate(value);
}

/** The committer timestamp, normalised to UTC. */
function commitDate(value: string): string | undefined {
  // `%cI` is strict ISO 8601 in the committer's own offset, and that offset is a
  // fact about where the author was, published on every page, in the feed, and
  // in the sitemap. Normalise to UTC `Z`: the same instant, no location, and
  // byte-stable across git versions. Second precision stays, because
  // `recentFirst` orders by it.
  const parsed = Date.parse(value.trim());
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString().replace(/\.000Z$/, 'Z');
}

/**
 * Fold a streamed `git log -z --format=%x1e%H%x1f%cI%x1f --name-only` output into dates.
 *
 * One record per NUL, with a commit timestamp record marked by the leading
 * `\x1e`. A chunk boundary may split a record or a multi-byte character; the
 * caller sets the stream encoding so chunks are decoded whole, and the parser
 * carries the trailing partial record into the next chunk. Nothing accumulates:
 * at most one record is buffered beyond the chunk being read.
 */
export async function collectGitDates(
  chunks: AsyncIterable<string>,
  paths: readonly string[],
  options: { shallow?: boolean } = {},
): Promise<Map<string, GitDates>> {
  const wanted = new Set(paths);
  const shallow = options.shallow === true;
  const dates = new Map<string, GitDates>();
  let latest: string | undefined;
  let carry = '';

  const consume = (raw: string): void => {
    const header = commitHeaderDate(raw);
    if (header !== undefined) {
      latest = header;
      return;
    }
    if (latest === undefined) return;
    const path = raw.startsWith('\r\n') ? raw.slice(2) : raw.startsWith('\n') ? raw.slice(1) : raw;
    if (path === '' || !wanted.has(path)) return;
    const previous = dates.get(path);
    dates.set(path, {
      updated: previous?.updated ?? latest,
      ...(shallow ? {} : { created: latest }),
    });
  };

  for await (const chunk of chunks) {
    const parts = (carry + chunk).split('\0');
    carry = parts.pop() ?? '';
    for (const part of parts) consume(part);
  }
  if (carry !== '') consume(carry);
  return dates;
}

/**
 * Resolve dates by streaming this repository's history.
 *
 * The shallow probe is a five-byte answer, so it stays synchronous; the history
 * scan runs as a child whose stdout is consumed record by record. A launch
 * failure, a non-zero exit, or the deadline all yield the empty map — the same
 * answer an untracked directory gets — rather than publishing partial history as
 * a note's `created` date.
 */
export async function gitDatesFor(
  contentDirectory: string,
  paths: readonly string[],
): Promise<ReadonlyMap<string, GitDates>> {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const shallowProbe = spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: contentDirectory,
    encoding: 'utf8',
    env,
    timeout: GIT_LOG_DEADLINE_MS,
    windowsHide: true,
  });
  if (shallowProbe.status !== 0) return new Map();
  const shallow = shallowProbe.stdout.trim() === 'true';

  const child = spawn(
    'git',
    ['--no-pager', 'log', '-z', '--format=%x1e%H%x1f%cI%x1f', '--name-only', '--relative', '--', '.'],
    { cwd: contentDirectory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exited = Promise.withResolvers<number | null>();
  child.once('error', () => {
    // A failed launch never writes stdout, so end the stream the reader awaits.
    child.stdout?.destroy();
    exited.resolve(null);
  });
  child.once('close', (code) => exited.resolve(code));
  const deadline = setTimeout(() => child.kill(), GIT_LOG_DEADLINE_MS);

  try {
    const dates =
      child.stdout === null
        ? new Map<string, GitDates>()
        : await collectGitDates(child.stdout.setEncoding('utf8'), paths, { shallow }).catch(
            () => new Map<string, GitDates>(),
          );
    return (await exited.promise) === 0 ? dates : new Map();
  } finally {
    clearTimeout(deadline);
  }
}
