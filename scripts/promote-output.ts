/**
 * Atomic promotion of a qualified staging tree into the requested `--out`.
 *
 * The build's last step used to be `rm -rf out` followed by a recursive copy: an
 * interrupted copy left a half-written directory that `preview` could accept as
 * a complete site, and the previous good build was already gone. Promotion here
 * copies beside the destination first — same device, so the finishing step is a
 * rename — then moves the previous directory aside, renames the new one into
 * place, and only then removes what it replaced. A copy failure leaves the
 * previous site untouched; a swap failure puts it back.
 *
 * The failure controls are operations with defaults rather than closed-over
 * calls, so `tests/promote-output.test.ts` can fail the copy or the swap at the
 * exact point it needs and read the directory back.
 */

import { chmod, cp, lstat, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface PromoteOperations {
  copy: (source: string, destination: string) => Promise<void>;
  rename: (source: string, destination: string) => Promise<void>;
  remove: (target: string) => Promise<void>;
  makeTemporary: (parent: string, prefix: string) => Promise<string>;
}

/**
 * A rename that survives a transient Windows lock.
 *
 * Measured: the first promotion of a freshly written 136-note site failed with
 * `EPERM` renaming the completed candidate into place — a scanner or indexer
 * still holding one of the just-copied files. The previous site was still
 * there, which is the property above working; a bounded retry is what keeps a
 * healthy build from reporting as a failure. Other errors and the last attempt
 * propagate unchanged.
 */
async function renameWithRetry(source: string, destination: string, attempts = 5): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 100));
    }
  }
}

const DEFAULTS: PromoteOperations = {
  copy: (source, destination) => cp(source, destination, { recursive: true }),
  rename: renameWithRetry,
  remove: (target) => rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
  makeTemporary: (parent, prefix) => mkdtemp(join(parent, prefix)),
};

async function exists(path: string): Promise<boolean> {
  try {
    // `lstat`, not `stat`: a dangling symlink or junction at the destination is
    // still something the swap must move aside. Following it would report the
    // path absent and leave a rename that cannot succeed.
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace `outDirectory` with `staging`, preserving the last valid site on any
 * failure.
 *
 * The only moment `outDirectory` is absent is between the two renames, and in it
 * there is nothing at that path for `preview` to accept. A failed second rename
 * restores the moved directory; the temporary copy is removed either way.
 */
export async function promote(
  staging: string,
  outDirectory: string,
  operations: Partial<PromoteOperations> = {},
): Promise<void> {
  const ops = { ...DEFAULTS, ...operations };
  const parent = dirname(outDirectory);
  await mkdir(parent, { recursive: true });
  // A fixed prefix plus mkdtemp's random suffix: deriving it from the output
  // basename would make a legitimate long `--out` component overflow NAME_MAX
  // before the first rename.
  const prefix = '.anc-incoming-';
  const incoming = await ops.makeTemporary(parent, prefix);

  try {
    await ops.copy(staging, incoming);
    // `mkdtemp` creates `0700`, and `cp` does not apply the source mode to an
    // existing destination. Without this the promoted site would be readable by
    // its builder only, where the copy-into-place it replaced kept the staging
    // mode.
    await chmod(incoming, (await stat(staging)).mode & 0o777);
  } catch (error) {
    await ops.remove(incoming).catch(() => {});
    throw error;
  }

  // The backup name carries only the candidate's random suffix: deriving it
  // from the output basename too would double a long name and fail a second
  // build of an already-promoted directory with ENAMETOOLONG.
  const previous = join(parent, `.anc-previous-${basename(incoming).slice(-6)}`);
  let moved = false;
  try {
    if (await exists(outDirectory)) {
      await ops.rename(outDirectory, previous);
      moved = true;
    }
    await ops.rename(incoming, outDirectory);
  } catch (error) {
    let failure = error;
    if (moved) {
      await ops.rename(previous, outDirectory).catch((rollback) => {
        // The previous site is intact, just no longer at `--out`. Naming that
        // location is the only way the operator can recover it.
        failure = new AggregateError(
          [error, rollback],
          `the previous site could not be restored to ${outDirectory}; it remains at ${previous}`,
        );
      });
    }
    await ops.remove(incoming).catch(() => {});
    throw failure;
  }
  if (moved) await ops.remove(previous).catch(() => {});
}
