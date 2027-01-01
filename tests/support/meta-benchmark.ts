/** Fixtures for the benchmark gates: installed packages, their tarballs, and built dists. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { filesUnder } from './fs-tree.ts';
import { withScratchSync, writeTree } from './scratch.ts';

/** Write `<directory>/package.json` plus `files` under it. */
export function writePackage(
  directory: string,
  manifest: Record<string, unknown>,
  files: Readonly<Record<string, string>> = {},
): string {
  writeTree(directory, { 'package.json': `${JSON.stringify(manifest)}\n`, ...files });
  return directory;
}

/**
 * Pack a package directory into `<destination>/<name>` in npm's layout (file
 * members under `package/`), without paying for an `npm pack` process.
 *
 * The archive goes through stdout: GNU tar reads `C:\...` as a remote host.
 */
export function packTarball(packageDirectory: string, destination: string, name: string): string {
  const tarball = join(destination, name);
  withScratchSync('anc-pack-', (staging) => {
    cpSync(packageDirectory, join(staging, 'package'), {
      recursive: true,
      filter: (source) => basename(source) !== 'node_modules',
    });
    const members = filesUnder(staging);
    const result = spawnSync('tar', ['-czf', '-', ...members], { cwd: staging, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(result.status, 0, `tar failed: ${String(result.stderr)}${String(result.error)}`);
    writeFileSync(tarball, result.stdout);
  });
  return tarball;
}
