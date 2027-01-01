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

import { distGate } from '../../.harness/lib/dist-signal.ts';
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

/** What the build and secret scan take beside the suite, in {@link SHARD_WEIGHTS} units. */
const BUILD_WEIGHT = 30;

/**
 * The order while the build runs beside the suite. A dist-reading file holds its
 * worker idle until the build is done, so other files go first, until they are
 * `lead` work: enough to keep every worker busy for the build. The rest follow
 * by cost. Only speed depends on this; `dist-wait-setup.ts` does the waiting.
 */
export function overlapOrder(
  files: readonly string[],
  lead: number,
  distTests: readonly string[],
  weights: Readonly<Record<string, number>> = SHARD_WEIGHTS,
): string[] {
  const compare = byCost(weights);
  const first: string[] = [];
  let load = 0;
  for (const file of files.filter((candidate) => !distTests.includes(candidate)).sort(compare)) {
    if (load >= lead) break;
    first.push(file);
    load += weightOf(file, weights);
  }
  const taken = new Set(first);
  return [...first, ...files.filter((file) => !taken.has(file)).sort(compare)];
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
    const gate = distGate(process.env);
    if (gate !== undefined) {
      const byFile = new Map(specs.map((spec) => [this.pathOf(spec), spec]));
      const lead = BUILD_WEIGHT * this.ctx.config.maxWorkers;
      return overlapOrder([...byFile.keys()], lead, gate.files).map((file) => byFile.get(file)!);
    }
    if (this.ctx.config.shard === undefined) return super.sort(specs);
    const compare = byCost(SHARD_WEIGHTS);
    return [...specs].sort((left, right) => compare(this.pathOf(left), this.pathOf(right)));
  }
}
