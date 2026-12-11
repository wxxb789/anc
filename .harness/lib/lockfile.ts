/**
 * Lockfile hygiene guard for committed JS/TS lockfiles (`pnpm-lock.yaml`, `bun.lock`).
 *
 * Fails closed if no committed lockfile exists or if any entry references a
 * corporate mirror (`visualstudio.com`, `pkgs.dev.azure.com`, `dev.azure.com`,
 * `packagefeedproxy`) or a legacy `sha1-` integrity hash.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LockfileScan {
  readonly filesScanned: number;
  readonly violations: readonly string[];
}

const LOCKFILES = ['pnpm-lock.yaml', 'bun.lock'] as const;

const FORBIDDEN_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'corporate mirror (visualstudio.com)', pattern: /visualstudio\.com/i },
  { label: 'corporate mirror (pkgs.dev.azure.com)', pattern: /pkgs\.dev\.azure\.com/i },
  { label: 'corporate mirror (dev.azure.com)', pattern: /(?<!pkgs\.)dev\.azure\.com/i },
  { label: 'corporate mirror (packagefeedproxy)', pattern: /packagefeedproxy/i },
  { label: 'SHA-1 integrity hash (sha1-)', pattern: /\bsha1-[A-Za-z0-9+/=]+/ },
];

export function scanLockfileHygiene(root: string): LockfileScan {
  const present = LOCKFILES.filter((name) => existsSync(join(root, name)));
  if (present.length === 0) {
    throw new Error(`no committed lockfile found (${LOCKFILES.join(' or ')})`);
  }

  const violations: string[] = [];
  for (const name of present) {
    const lines = readFileSync(join(root, name), 'utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      for (const { label, pattern } of FORBIDDEN_PATTERNS) {
        if (pattern.test(line)) violations.push(`${name}:${index + 1}: ${label}`);
      }
    }
  }
  return { filesScanned: present.length, violations };
}
