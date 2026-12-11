/**
 * Checksum-pinned Gitleaks installer for CI workflows and `action.yml`.
 *
 * Runs cleanly under both `bun run` (CI workflows) and `node` (`action.yml`,
 * which does not install Bun on stranger runners). Uses only Node stdlib so
 * zero dependencies are required before install.
 *
 * SHA-256 values come from the official release checksums asset:
 * https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '8.30.1';
const BASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}`;

export interface ReleaseTarget {
  readonly archive: string;
  readonly checksum: string;
  readonly binary: string;
}

export const TARGETS: Readonly<Record<string, ReleaseTarget>> = {
  'linux:x64': {
    archive: `gitleaks_${VERSION}_linux_x64.tar.gz`,
    checksum: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    binary: 'gitleaks',
  },
  'linux:arm64': {
    archive: `gitleaks_${VERSION}_linux_arm64.tar.gz`,
    checksum: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
    binary: 'gitleaks',
  },
  'win32:x64': {
    archive: `gitleaks_${VERSION}_windows_x64.zip`,
    checksum: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e',
    binary: 'gitleaks.exe',
  },
  'win32:arm64': {
    archive: `gitleaks_${VERSION}_windows_arm64.zip`,
    checksum: 'b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f',
    binary: 'gitleaks.exe',
  },
};

export function resolveTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseTarget {
  const target = TARGETS[`${platform}:${arch}`];
  if (target === undefined) {
    throw new Error(`Gitleaks setup does not support ${platform}/${arch}`);
  }
  return target;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyChecksum(archivePath: string, expectedSha256: string): void {
  const actual = sha256Hex(readFileSync(archivePath));
  if (actual !== expectedSha256) {
    throw new Error(`Gitleaks checksum mismatch: expected ${expectedSha256}, got ${actual}`);
  }
}

export function probeVersion(binaryPath: string): string | undefined {
  if (!existsSync(binaryPath)) return undefined;
  try {
    const result = spawnSync(binaryPath, ['version'], { encoding: 'utf8', windowsHide: true });
    if (result.error !== undefined || result.status !== 0) return undefined;
    return result.stdout.trim();
  } catch {
    return undefined;
  }
}

export function tarExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const systemRoot = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows';
    return join(systemRoot, 'System32', 'tar.exe');
  }
  return 'tar';
}

async function downloadWithRetries(url: string, destination: string, attempts = 3): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${url}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      writeFileSync(destination, bytes);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function extractBinary(archivePath: string, destination: string, target: ReleaseTarget): void {
  const tar = tarExecutable();
  const args =
    process.platform === 'win32'
      ? ['-xf', archivePath, '-C', destination, target.binary]
      : ['--extract', '--gzip', '--file', archivePath, '--directory', destination, target.binary];
  const result = spawnSync(tar, args, { encoding: 'utf8', windowsHide: true });
  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr || result.stdout).trim();
    throw new Error(`Gitleaks archive extraction failed (${tar}): ${detail}`);
  }
  if (process.platform !== 'win32') chmodSync(join(destination, target.binary), 0o755);
}

export async function installGitleaks(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const runnerTemp = env['RUNNER_TEMP'];
  if (!runnerTemp) throw new Error('RUNNER_TEMP is required');
  const githubPath = env['GITHUB_PATH'];
  if (!githubPath) throw new Error('GITHUB_PATH is required');

  const target = resolveTarget();
  const destination = join(runnerTemp, `anc-gitleaks-${VERSION}`);
  const binaryPath = join(destination, target.binary);
  mkdirSync(destination, { recursive: true });

  if (probeVersion(binaryPath) !== VERSION) {
    const archivePath = join(destination, target.archive);
    await downloadWithRetries(`${BASE_URL}/${target.archive}`, archivePath);
    verifyChecksum(archivePath, target.checksum);
    extractBinary(archivePath, destination, target);
  }

  const installedVersion = probeVersion(binaryPath);
  if (installedVersion !== VERSION) {
    throw new Error(`Gitleaks setup produced the wrong version (${installedVersion ?? 'none'})`);
  }

  appendFileSync(githubPath, `${destination}\n`, 'utf8');
  return destination;
}

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return realpathSync.native(invoked) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    await installGitleaks();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
