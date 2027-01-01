/**
 * Whole-tree reads of build outputs: listing, digesting, and searching the text
 * a published file actually carries.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** Every file under `root` (dot entries included) as sorted `/`-separated relative paths. */
export function filesUnder(root: string): string[] {
  const walk = (prefix: string): string[] =>
    readdirSync(join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? walk(path) : [path];
    });
  return walk('').sort();
}

export interface TreeDigest {
  /** One digest over every path, size, and content hash. */
  digest: string;
  files: { path: string; sha256: string; size: number }[];
}

export function treeDigest(root: string): TreeDigest {
  const files = filesUnder(root).map((path) => {
    const bytes = readFileSync(join(root, path));
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength };
  });
  return { digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'), files };
}

/** Names that must be gzip members: failing to inflate one means the gate could not look inside. */
const COMPRESSED_NAME = /\.(gz|pf_fragment|pf_index|pf_meta|pagefind)$/;

/** A published file's text, inflated when it is gzipped. */
export function readPublishedText(file: string): string {
  const bytes = readFileSync(file);
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!gzipped && !COMPRESSED_NAME.test(file)) return bytes.toString('utf8');
  try {
    return gunzipSync(bytes).toString('utf8');
  } catch (error) {
    throw new Error(`${file} could not be inflated, so its content was not inspected`, { cause: error });
  }
}

/** Whether a published file states `needle`, in its raw bytes or once inflated. */
export function carries(file: string, needle: string): boolean {
  return readFileSync(file).includes(needle) || readPublishedText(file).includes(needle);
}
