/**
 * Lockfile hygiene guard for committed JS/TS lockfiles (`pnpm-lock.yaml`, `bun.lock`).
 *
 * Fails closed if no committed lockfile exists or if any entry references a
 * corporate mirror (`visualstudio.com`, `pkgs.dev.azure.com`, `dev.azure.com`,
 * `packagefeedproxy`) or a legacy `sha1-` integrity hash.
 * Also flags any `tarball:` URL pointing outside `https://registry.npmjs.org/`.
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

const ALLOWED_TARBALL_PREFIX = 'https://registry.npmjs.org/';
const TARBALL_INLINE = /^\s*(?:-\s+)?tarball\s*:\s*(.*)$/;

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

      const tarballMatch = TARBALL_INLINE.exec(line);
      if (tarballMatch !== null) {
        let url = tarballMatch[1]!.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
        // Handle YAML folded/literal/plain multi-line scalars where the URL sits on the next indented line.
        if (url === '' || url === '>' || url === '|-' || url === '>-' || url === '|') {
          let next = index + 1;
          while (next < lines.length && lines[next]!.trim().length === 0) next += 1;
          if (next < lines.length) {
            url = lines[next]!.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
          }
        }
        if (url.length > 0 && !url.startsWith(ALLOWED_TARBALL_PREFIX)) {
          violations.push(
            `${name}:${index + 1}: tarball URL outside ${ALLOWED_TARBALL_PREFIX} (${url})`,
          );
        }
      }
    }
  }
  return { filesScanned: present.length, violations };
}
