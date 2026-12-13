/**
 * Shared scratch-directory and corpus-writing helpers for filesystem-backed
 * test suites (discovery, config, link traversal, media, SVG, adoption).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Run `body` inside an isolated temporary directory, cleaning up in `finally`. */
export async function withScratch<T>(
  prefix: string,
  body: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Synchronous variant of {@link withScratch}. */
export function withScratchSync<T>(prefix: string, body: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Write UTF-8 text at `relativePath` under `root`, creating parent directories. */
export function writeText(root: string, relativePath: string, body: string): string {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body, 'utf8');
  return target;
}

/** Write raw bytes at `relativePath` under `root`, creating parent directories. */
export function writeBytes(root: string, relativePath: string, bytes: Uint8Array): string {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  return target;
}

/** Write a map of relative paths to UTF-8 text or raw bytes under `root`. */
export function writeTree(
  root: string,
  files: Readonly<Record<string, string | Uint8Array>>,
): void {
  for (const [relativePath, content] of Object.entries(files)) {
    if (typeof content === 'string') writeText(root, relativePath, content);
    else writeBytes(root, relativePath, content);
  }
}
