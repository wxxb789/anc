/**
 * Deterministic, cost-balanced `vitest --shard`.
 *
 * Vitest's own `shard()` orders files by a hash of their path and cuts the list
 * into equal *counts*. A few files here cost as much as dozens of others, so
 * equal counts left the slowest of four shards with about three times the work
 * of the fastest, and CI waits for the slowest.
 *
 * Every shard computes the whole assignment for itself from the same checkout,
 * so nothing is exchanged between machines. That makes determinism the coverage
 * property: two shards that disagreed about the order could both skip a file.
 * Paths are therefore compared by code unit, never by locale.
 */

import { relative } from 'node:path';

import { BaseSequencer, type TestSpecification } from 'vitest/node';

import { DEFAULT_WEIGHT, SHARD_WEIGHTS } from './shard-weights.ts';

const byPath = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function weightOf(file: string, weights: Readonly<Record<string, number>>): number {
  return weights[file] ?? DEFAULT_WEIGHT;
}

/** Heaviest first; the path breaks ties, so the input order never matters. */
function byCost(weights: Readonly<Record<string, number>>): (left: string, right: string) => number {
  return (left, right) => weightOf(right, weights) - weightOf(left, weights) || byPath(left, right);
}

/** Give each file, heaviest first, to the shard with the least work so far. */
export function assignShards(
  files: readonly string[],
  count: number,
  weights: Readonly<Record<string, number>> = SHARD_WEIGHTS,
): string[][] {
  const shards = Array.from({ length: count }, () => ({ load: 0, files: [] as string[] }));
  for (const file of [...files].sort(byCost(weights))) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best));
    lightest.files.push(file);
    lightest.load += weightOf(file, weights);
  }
  return shards.map((shard) => shard.files);
}

export class WeightedSequencer extends BaseSequencer {
  private pathOf(spec: TestSpecification): string {
    return relative(this.ctx.config.root, spec.moduleId).replaceAll('\\', '/');
  }

  override async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const mine = new Set(assignShards(specs.map((spec) => this.pathOf(spec)), count)[index - 1]);
    return specs.filter((spec) => mine.has(this.pathOf(spec)));
  }

  /**
   * A shard starts its heaviest files first, so none of them is left to run
   * alone at the end. A CI runner has no result cache to order by, and vitest's
   * fallback is file size, which says little about cost here.
   */
  override async sort(specs: TestSpecification[]): Promise<TestSpecification[]> {
    if (this.ctx.config.shard === undefined) return super.sort(specs);
    const compare = byCost(SHARD_WEIGHTS);
    return [...specs].sort((left, right) => compare(this.pathOf(left), this.pathOf(right)));
  }
}
