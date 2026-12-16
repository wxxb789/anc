/**
 * Lockfile hygiene guard for committed JS/TS lockfiles (`pnpm-lock.yaml`, `bun.lock`).
 *
 * Fails closed if no committed lockfile exists or if any entry references a
 * corporate mirror (`visualstudio.com`, `pkgs.dev.azure.com`, `dev.azure.com`,
 * `packagefeedproxy`, `ms-feed`), a legacy `sha1-` integrity hash, or a `tarball` URL
 * pointing outside `https://registry.npmjs.org/` (parsed via `Bun.YAML.parse`
 * for `pnpm-lock.yaml`, failing closed on invalid YAML).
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
  { label: 'corporate mirror (ms-feed)', pattern: /ms-feed/i },
  { label: 'SHA-1 integrity hash (sha1-)', pattern: /\bsha1-[A-Za-z0-9+/=]+/ },
];

const ALLOWED_TARBALL_PREFIX = 'https://registry.npmjs.org/';

function collectTarballViolations(
  name: string,
  node: unknown,
  path: string,
  violations: string[],
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index += 1) {
      collectTarballViolations(name, node[index], `${path}[${index}]`, violations);
    }
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const nextPath = path.length > 0 ? `${path}.${key}` : key;
    if (key === 'tarball' && typeof value === 'string') {
      const url = value.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
      if (!url.startsWith(ALLOWED_TARBALL_PREFIX)) {
        violations.push(`${name}: ${nextPath}: tarball URL outside ${ALLOWED_TARBALL_PREFIX} (${url})`);
      }
      continue;
    }
    collectTarballViolations(name, value, nextPath, violations);
  }
}

export function scanLockfileHygiene(root: string): LockfileScan {
  const present = LOCKFILES.filter((name) => existsSync(join(root, name)));
  if (present.length === 0) {
    throw new Error(`no committed lockfile found (${LOCKFILES.join(' or ')})`);
  }

  const violations: string[] = [];
  for (const name of present) {
    const content = readFileSync(join(root, name), 'utf8');
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      for (const { label, pattern } of FORBIDDEN_PATTERNS) {
        if (pattern.test(line)) violations.push(`${name}:${index + 1}: ${label}`);
      }
    }

    if (name.endsWith('.yaml')) {
      let parsed: unknown;
      try {
        parsed = Bun.YAML.parse(content);
      } catch (error) {
        throw new Error(
          `failed to parse ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`failed to parse ${name}: expected a YAML mapping`);
      }
      collectTarballViolations(name, parsed, '', violations);
    }
  }
  return { filesScanned: present.length, violations };
}
