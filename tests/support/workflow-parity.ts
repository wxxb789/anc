/**
 * The CI-parity proof: `verify.yml` calls the one alias once per shard, the
 * shards add up to the whole gate, one required job stands for all of them, and
 * nothing in it can turn a gate off.
 *
 * Parsed with `yaml` rather than pattern-matched, because the forms a workflow
 * can take — block scalars, flow mappings, a quoted key — are exactly the forms
 * a regex reader under-reads while still reporting a pass. The negative cases
 * live in `tests/verify.test.ts` and mutate the real workflow, so this reader
 * is measured against producer output rather than a fixture written to match it.
 */

import { isDeepStrictEqual } from 'node:util';

import { parse } from 'yaml';

export interface WorkflowStep {
  readonly job: string;
  readonly index: number;
  readonly step: Record<string, unknown>;
  readonly commands: readonly string[];
}

export interface WorkflowDocument {
  readonly name: string;
  readonly permissions: unknown;
  readonly jobs: readonly { readonly name: string; readonly job: Record<string, unknown> }[];
  readonly steps: readonly WorkflowStep[];
}

export interface VerifyOptions {
  readonly scripts: Readonly<Record<string, string>>;
  readonly checkIds: readonly string[];
  readonly alias: string;
}

export interface VerifyProof {
  readonly aliasCommands: readonly string[];
  readonly commands: number;
  readonly jobs: readonly string[];
  /** The shard indexes the matrix runs, which is all of `1..length`. */
  readonly shards: readonly number[];
}

/** The job that runs the gate, once per matrix entry. */
export const SHARD_JOB = 'verify-shard';
/** The job branch protection requires; its id is the check name it sees. */
export const AGGREGATE_JOB = 'verify';
const ALWAYS = '${{ always() }}';
const AGGREGATE_STEP = {
  env: { SHARDS: `\${{ needs.${SHARD_JOB}.result }}` },
  run: '[ "$SHARDS" = success ]',
};

/** What each shard job must run, given the alias it wraps. */
export function shardCommand(alias: string): string {
  return `${alias} --shard=\${{ matrix.shard }}/\${{ strategy.job-total }}`;
}

export function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${where}: is not a mapping`);
  return value as Record<string, unknown>;
}

function asArray(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${where}: is not a list`);
  return value;
}

/** Parse one workflow; every structural assumption a gate relies on is checked. */
export function parseWorkflow(text: string, path: string): WorkflowDocument {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (error) {
    throw new Error(`${path}: not valid YAML (${error instanceof Error ? error.message : String(error)})`);
  }
  const document = asRecord(parsed, path);
  if (typeof document['name'] !== 'string') throw new Error(`${path}: declares no name`);
  if (document['on'] === undefined) throw new Error(`${path}: declares no trigger, so it would never run`);

  const jobs: { name: string; job: Record<string, unknown> }[] = [];
  const steps: WorkflowStep[] = [];
  for (const [name, value] of Object.entries(asRecord(document['jobs'], `${path}: jobs`))) {
    const job = asRecord(value, `${path}: job ${name}`);
    jobs.push({ name, job });
    for (const [index, entry] of asArray(job['steps'], `${path}: job ${name} steps`).entries()) {
      const step = asRecord(entry, `${path}: job ${name} step ${index + 1}`);
      const run = step['run'];
      if (run === undefined) {
        if (step['uses'] === undefined) throw new Error(`${path}: job ${name} step ${index + 1} has neither run nor uses`);
        steps.push({ job: name, index, step, commands: [] });
        continue;
      }
      if (typeof run !== 'string') throw new Error(`${path}: job ${name} step ${index + 1} run is not a string`);
      const commands = run
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));
      steps.push({ job: name, index, step, commands });
    }
  }
  if (jobs.length === 0) throw new Error(`${path}: declares no jobs`);
  return { name: document['name'], permissions: document['permissions'], jobs, steps };
}

/**
 * Runtimes that only launch the command named after them.
 *
 * Excluding them is what keeps `gateTools` about the tools a gate is built
 * from: `bun` appearing in a script body would otherwise make every workflow
 * line mentioning Bun look like a gate, and `bun` is now the harness runner
 * rather than a tool any gate calls.
 */
const SCRIPT_RUNNERS: Readonly<Record<string, true>> = { pnpm: true, node: true, bun: true };

/** The executables this project's gates are built from, derived from the manifest. */
function gateTools(scripts: Readonly<Record<string, string>>): Set<string> {
  return new Set(
    Object.values(scripts)
      .flatMap((body) => body.split('&&'))
      .map((link) => link.trim().split(/\s+/)[0])
      .filter((tool): tool is string => tool !== undefined && tool !== '' && SCRIPT_RUNNERS[tool] !== true),
  );
}

/**
 * Whether one command line would run a gate.
 *
 * Deliberately errs toward yes: a false positive means someone routes the step
 * through the alias, while a false negative is the silent drift this proof
 * exists to prevent.
 */
export function invokesGate(
  command: string,
  scripts: Readonly<Record<string, string>>,
  checkIds: readonly string[],
): boolean {
  // A harness or build entrypoint named at the source.
  if (/\b(?:node|bun)\s+(?:run\s+)?(?:\.harness|scripts)\//.test(command)) return true;
  // `bun test` takes the directory as an argument, so the self-test runner never
  // follows the runtime directly and the rule above cannot see it.
  if (/\bbun\s+test\b[^\n]*\.harness\//.test(command)) return true;
  // A package script launched by name. Both runners read the same manifest, so
  // `bun run lint` and `pnpm run lint` are the same restatement.
  const named = /\b(?:pnpm|bun)\s+(?:run\s+|exec\s+)?([\w:.-]+)/.exec(command)?.[1];
  if (named !== undefined && named !== 'verify' && Object.hasOwn(scripts, named)) return true;
  const tools = gateTools(scripts);
  return command
    .split(/[^\w:.-]+/)
    .some((word) => tools.has(word) || checkIds.includes(word));
}

/**
 * Refuse every key that could make a job or step pass without doing its work.
 *
 * Presence, not value: with a matrix, `if: matrix.shard != 3` is as much a
 * disabled gate as `if: false`, and no list of falsy spellings catches it.
 * `defaults` is here because a `shell` set there can replace every command.
 */
function refuseDisabling(container: Record<string, unknown>, where: string, allowedIf?: string): void {
  if (container['if'] !== undefined && container['if'] !== allowedIf) {
    throw new Error(`${where}: is conditional or disabled with \`if: ${String(container['if'])}\``);
  }
  if (container['continue-on-error'] !== undefined) {
    throw new Error(`${where}: sets continue-on-error, so its failure could pass`);
  }
  if (container['defaults'] !== undefined) throw new Error(`${where}: sets defaults, which can replace a step's shell`);
}

/** The matrix must be exactly `shard: [1..n]`, so `strategy.job-total` is n. */
function shardIndexes(job: Record<string, unknown>, where: string): number[] {
  const strategy = asRecord(job['strategy'], `${where} strategy`);
  if (strategy['fail-fast'] !== false) throw new Error(`${where}: must set fail-fast: false`);
  const matrix = asRecord(strategy['matrix'], `${where} matrix`);
  if (Object.keys(matrix).join() !== 'shard') {
    throw new Error(`${where}: matrix must hold only \`shard\`, not ${Object.keys(matrix).join(', ')}`);
  }
  const shards = asArray(matrix['shard'], `${where} matrix.shard`);
  if (shards.length < 2 || shards.some((shard, position) => shard !== position + 1)) {
    throw new Error(`${where}: matrix.shard must be 1..n in order, not [${shards.join(', ')}]`);
  }
  const group = String(asRecord(job['concurrency'], `${where} concurrency`)['group']);
  if (!group.includes('matrix.shard')) throw new Error(`${where}: shards share a concurrency group and cancel each other`);
  return shards as number[];
}

function requireAggregate(job: Record<string, unknown>, steps: readonly WorkflowStep[], where: string): void {
  if (job['if'] !== ALWAYS) {
    throw new Error(`${where}: must run \`if: ${ALWAYS}\`, or a failed shard skips it and a skipped check passes`);
  }
  if ([job['needs']].flat().join() !== SHARD_JOB) throw new Error(`${where}: must need exactly ${SHARD_JOB}`);
  if (job['name'] !== undefined) throw new Error(`${where}: a name would change the required check name`);
  if (job['strategy'] !== undefined) throw new Error(`${where}: a matrix would change the required check name`);
  if (!isDeepStrictEqual(steps.map((step) => step.step), [AGGREGATE_STEP])) {
    throw new Error(`${where}: its only step must fail unless every shard succeeded`);
  }
}

/**
 * Validate the workflow against the alias contract, or throw naming the step.
 *
 * The one gate command in the file is the shard job's `--shard` form of the
 * alias; every other command that would run a declared check, a gate tool, or a
 * harness/build entrypoint is a restatement.
 */
export function validateVerifyWorkflow(text: string, path: string, options: VerifyOptions): VerifyProof {
  const document = parseWorkflow(text, path);
  const names = document.jobs.map((job) => job.name);
  if ([...names].sort().join() !== [AGGREGATE_JOB, SHARD_JOB].sort().join()) {
    throw new Error(`${path}: must declare exactly the jobs ${SHARD_JOB} and ${AGGREGATE_JOB}, not ${names.join(', ')}`);
  }
  refuseDisabling(asRecord(parse(text), path), path);

  const expected = shardCommand(options.alias);
  const aliasCommands: string[] = [];
  const restated: string[] = [];
  let shards: number[] = [];
  let commands = 0;

  for (const { name, job } of document.jobs) {
    const where = `${path}: job ${name}`;
    const steps = document.steps.filter((candidate) => candidate.job === name);
    refuseDisabling(job, where, name === AGGREGATE_JOB ? ALWAYS : undefined);
    for (const step of steps) refuseDisabling(step.step, `${where} step ${step.index + 1}`);
    commands += steps.reduce((total, step) => total + step.commands.length, 0);

    if (name === AGGREGATE_JOB) {
      // Held to an exact shape instead of the restatement scan below.
      requireAggregate(job, steps, where);
      continue;
    }
    if (job['needs'] !== undefined) throw new Error(`${where}: a need could skip every shard`);
    shards = shardIndexes(job, where);
    for (const step of steps) {
      for (const command of step.commands) {
        if (command === expected) {
          aliasCommands.push(command);
          // A `shell` or `working-directory` could turn the gate into something else.
          if (Object.keys(step.step).some((key) => key !== 'run' && key !== 'name')) {
            throw new Error(`${where}: the alias step must be a bare run`);
          }
          // Any other spelling of the alias is a second run of the gate.
        } else if (/\bverify\b/.test(command) || invokesGate(command, options.scripts, options.checkIds)) {
          restated.push(`${name}: ${command}`);
        }
      }
    }
  }

  if (restated.length > 0) {
    throw new Error(`${path}: restates a gate instead of running the alias:\n  ${restated.join('\n  ')}`);
  }
  if (aliasCommands.length !== 1) {
    throw new Error(`${path}: runs \`${expected}\` ${aliasCommands.length} times, not exactly once`);
  }
  return { aliasCommands, commands, jobs: names, shards };
}
