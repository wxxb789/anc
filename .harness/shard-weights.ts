/**
 * Rewrite `tests/support/shard-weights.ts` from the logs of a sharded CI run:
 * `bun .harness/shard-weights.ts <log>...` (see `.harness/README.md`, Sharding).
 *
 * It writes nothing unless every test file was timed, so a log that lacks a
 * shard cannot quietly demote that shard's files to the default weight.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderWeights, weigh, WEIGHTS_PATH } from './lib/shard-timings.ts';

export function main(
  logs: readonly string[],
  root: string = fileURLToPath(new URL('../', import.meta.url)),
  stderr: (line: string) => void = console.error,
): number {
  if (logs.length === 0) {
    stderr('usage: bun .harness/shard-weights.ts <log>...');
    return 2;
  }
  const testFiles = readdirSync(join(root, 'tests'), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `tests/${name.replaceAll('\\', '/')}`);
  const { rows, missing } = weigh(logs.map((path) => readFileSync(path, 'utf8')), testFiles);
  if (missing.length > 0) {
    stderr(`no timing for ${missing.length} of ${testFiles.length} test files; ${WEIGHTS_PATH} is unchanged:`);
    for (const file of missing) stderr(`  ${file}`);
    return 1;
  }
  writeFileSync(join(root, WEIGHTS_PATH), renderWeights(rows));
  stderr(`${WEIGHTS_PATH}: ${rows.length} weighted of ${testFiles.length} test files`);
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
