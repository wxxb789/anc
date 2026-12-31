/**
 * `--shard` runs every test file on exactly one shard.
 *
 * CI's green is the conjunction of its shards, so a file the assignment drops is
 * a gate that silently never runs.
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';

import { assignShards, WeightedSequencer } from './support/shard-sequencer.ts';
import { SHARD_WEIGHTS } from './support/shard-weights.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const TEST_FILES = readdirSync(join(ROOT, 'tests'), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.test.ts'))
  .map((name) => `tests/${name.replaceAll('\\', '/')}`)
  .sort();

const COUNTS = [1, 2, 4, 8, 9];

/** What one shard's sequencer returns when vitest hands it `files`. */
async function shardOf(files: readonly string[], index: number, count: number): Promise<string[]> {
  const ctx = { config: { root: ROOT, shard: { index, count } } } as unknown as Vitest;
  const specs = files.map((file) => ({ moduleId: join(ROOT, file) }) as unknown as TestSpecification);
  const sequencer = new WeightedSequencer(ctx);
  const selected = await sequencer.sort(await sequencer.shard(specs));
  return selected.map((spec) => files[specs.indexOf(spec)]!);
}

test.each(COUNTS)('%i shards cover every test file exactly once, whatever order vitest found them in', async (count) => {
  assert.ok(TEST_FILES.length > 100, `only ${TEST_FILES.length} test files were found`);
  const indexes = Array.from({ length: count }, (_, position) => position + 1);
  const shards = await Promise.all(indexes.map((index) => shardOf(TEST_FILES, index, count)));
  assert.deepEqual(shards.flat().sort(), TEST_FILES);
  const reversed = [...TEST_FILES].reverse();
  assert.deepEqual(await Promise.all(indexes.map((index) => shardOf(reversed, index, count))), shards);
});

test.each([
  ['the heaviest file sits alone against the rest', { a: 10, b: 4, c: 3, d: 3 }, [['a'], ['b', 'c', 'd']]],
  ['equal weights are dealt out by path', { a: 1, b: 1, c: 1, d: 1 }, [['a', 'c'], ['b', 'd']]],
  ['an unlisted file still lands on a shard', { a: 5 }, [['a'], ['b', 'c', 'd']]],
])('%s', (_, weights, expected) => {
  assert.deepEqual(assignShards(['d', 'c', 'b', 'a'], 2, weights), expected);
});

test('every weighted file exists', () => {
  // A renamed file keeps running at the default weight, so only this notices.
  const stale = Object.keys(SHARD_WEIGHTS).filter((file) => !existsSync(join(ROOT, file)));
  assert.deepEqual(stale, [], 'tests/support/shard-weights.ts names files that are gone');
});
