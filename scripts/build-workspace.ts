/** Where a packaged build keeps its private intermediates, and their retention. */

import { chmod, cp, lstat, mkdir, mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const STALE_BUILD_WORKSPACE_AGE_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_NAME = /^\.anc-build-[A-Za-z0-9]{6}$/;

/** One build's private root and workspace directory. */
export interface BuildRoot {
  /** The directory cwd is set to while Astro runs. */
  root: string;
  /** The private directory holding the artifact, snapshot, and staging output. */
  workspace: string;
  /** Whether `root` is a temporary directory rather than the package's own. */
  isolated: boolean;
  /** The outermost temporary directory to remove after an isolated build. */
  scratch?: string;
}

/** Filesystem errors that mean "this directory refuses the write", not a real fault. */
export function isReadOnlyFailure(error: unknown): boolean {
  return (
    error instanceof Error && ['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')
  );
}

/**
 * Every ancestor `node_modules`, outermost first.
 *
 * Astro emits prerender chunks under its own output directory and Node resolves
 * their bare imports by walking up from those files. A package installed with
 * its dependencies hoisted has one `node_modules` above it; npm also nests a
 * second, partial `node_modules` inside the package for version conflicts. The
 * fallback must mirror that whole chain: linking only the innermost would hide
 * every hoisted dependency, and linking only the outermost would resolve the
 * conflicting one to the wrong version.
 */
export function nodeModulesChain(start: string): string[] {
  const chain: string[] = [];
  for (let directory = start; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules');
    if (existsSync(candidate)) chain.unshift(candidate);
    if (dirname(directory) === directory) break;
  }
  return chain;
}

/**
 * Make a copied tree removable.
 *
 * `cp` preserves a source's permission bits, and a read-only package commonly
 * has `0444` files and `0555` directories (a store mount, `chmod -R a-w`). The
 * copy is this build's private scratch, so it is made writable before the
 * cleanup that removes it. Symlinks are never followed.
 */
async function grantWrites(target: string): Promise<void> {
  const info = await lstat(target);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(target, 0o755);
    for (const name of await readdir(target)) await grantWrites(join(target, name));
    return;
  }
  await chmod(target, 0o644);
}

/**
 * A private build root, inside the package when it is writable.
 *
 * Astro stages prerender output under cwd and renames it to the output
 * directory, and a rename cannot cross a device, so the package root is the
 * preferred home. A package installed read-only cannot host a workspace at all;
 * this falls back to the OS temporary directory, where a copy of the project is
 * Astro's root and the package's dependency chain is linked beside it. Nothing
 * is ever created inside a non-writable package root.
 */
export async function prepareBuildWorkspace(packageRoot: string): Promise<BuildRoot> {
  try {
    return {
      root: packageRoot,
      workspace: await mkdtemp(join(packageRoot, '.anc-build-')),
      isolated: false,
    };
  } catch (error) {
    if (!isReadOnlyFailure(error)) throw error;
  }

  return temporaryBuildRoot(packageRoot);
}

/**
 * The part of the package Astro needs as a project root.
 *
 * Copied rather than linked: Astro writes `<root>/.astro/` during content-type
 * sync and Vite's resolution would otherwise leave the copy through a symlink.
 * The tree is ~2 MB of source, so a copy costs far less than either problem.
 */
const PROJECT_SURFACE = ['src', 'scripts', 'public', 'astro.config.mjs', 'package.json', 'tsconfig.json'];

/**
 * A build root outside the package, for a package that cannot host a workspace.
 *
 * The copy is the project root Astro runs from. Each ancestor `node_modules` is
 * linked at one nested level, outermost at the top and the package's own at the
 * deepest level, so Node's upward walk sees exactly the precedence the package
 * itself had. The package is only read. Also the half a test can exercise on a
 * host whose directory permissions do not refuse a write: the branch that
 * chooses it is covered end to end by the read-only-package gate.
 */
export async function temporaryBuildRoot(packageRoot: string): Promise<BuildRoot> {
  const scratch = await mkdtemp(join(tmpdir(), 'anc-build-'));
  try {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let projectRoot = scratch;
    const chain = nodeModulesChain(packageRoot);
    for (const [index, modules] of chain.entries()) {
      if (index > 0) {
        projectRoot = join(projectRoot, `level-${index}`);
        await mkdir(projectRoot, { recursive: true });
      }
      await symlink(modules, join(projectRoot, 'node_modules'), linkType);
    }
    for (const name of PROJECT_SURFACE) {
      const destination = join(projectRoot, name);
      await cp(join(packageRoot, name), destination, { recursive: true });
      await grantWrites(destination);
    }
    return {
      root: projectRoot,
      workspace: await mkdtemp(join(projectRoot, 'workspace-')),
      isolated: true,
      scratch,
    };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    throw error;
  }
}

/** Remove one completed workspace without replacing the build result on failure. */
export async function removeBuildWorkspace(
  directory: string,
  remove: (target: string) => Promise<void> = (target) =>
    rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
): Promise<boolean> {
  try {
    await remove(directory);
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort removal of this tool's stale sibling workspaces.
 *
 * Workspaces must live beside the package so Astro's staging and output stay on
 * one device. A killed process never reaches its `finally`, and Windows may hold
 * a just-written file past the final retry, so a later run converges the state.
 * The 24-hour age bound keeps concurrent workspaces out of the candidate set.
 * Symlinks, junctions, files, and unfamiliar names are never traversed or removed.
 */
export async function pruneStaleBuildWorkspaces(root: string, now: number = Date.now()): Promise<number> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!WORKSPACE_NAME.test(entry.name) || !entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    try {
      const metadata = await stat(directory);
      if (now - metadata.mtimeMs <= STALE_BUILD_WORKSPACE_AGE_MS) continue;
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
    } catch {
      // Cleanup must never replace or prevent the build the user requested.
    }
  }
  return removed;
}
