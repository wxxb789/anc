/**
 * The CI-parity proof: `verify.yml` calls the one alias, and nothing in it can
 * turn a gate off.
 *
 * Parsed with `yaml` rather than pattern-matched, because the forms a workflow
 * can take — block scalars, flow mappings, a quoted key — are exactly the forms
 * a regex reader under-reads while still reporting a pass. The negative cases
 * live in `tests/verify.test.ts` and mutate the real workflow, so this reader
 * is measured against producer output rather than a fixture written to match it.
 */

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

/** Lowercase an expression's payload so `${{ False }}` reads as `false`. */
function normalizedCondition(value: string): string {
  return value
    .trim()
    .replace(/^\$\{\{/, '')
    .replace(/\}\}$/, '')
    .trim()
    .toLowerCase();
}

function refuseDisabled(container: Record<string, unknown>, where: string): void {
  const condition = container['if'];
  const falsy =
    condition === false ||
    condition === 0 ||
    (typeof condition === 'string' && ['false', '0'].includes(normalizedCondition(condition)));
  if (falsy) throw new Error(`${where}: is disabled with \`if: ${String(condition)}\``);

  const continueOnError = container['continue-on-error'];
  const truthy =
    continueOnError === true ||
    continueOnError === 1 ||
    (typeof continueOnError === 'string' && ['true', '1'].includes(normalizedCondition(continueOnError)));
  if (truthy) throw new Error(`${where}: sets continue-on-error (${String(continueOnError)}), so its failure passes`);
}

/**
 * Validate the workflow against the alias contract, or throw naming the step.
 *
 * Exactly one command in the file may be the alias; every other command that
 * would run a declared check, a gate tool, or a harness/build entrypoint is a
 * restatement.
 */
export function validateVerifyWorkflow(text: string, path: string, options: VerifyOptions): VerifyProof {
  const document = parseWorkflow(text, path);
  const aliasCommands: string[] = [];
  const restated: string[] = [];
  let commands = 0;

  for (const { name, job } of document.jobs) {
    refuseDisabled(job, `${path}: job ${name}`);
    for (const step of document.steps.filter((candidate) => candidate.job === name)) {
      refuseDisabled(step.step, `${path}: job ${name} step ${step.index + 1}`);
      for (const command of step.commands) {
        commands += 1;
        if (command === options.alias) {
          aliasCommands.push(command);
        } else if (invokesGate(command, options.scripts, options.checkIds)) {
          restated.push(`${name}: ${command}`);
        }
      }
    }
  }

  if (aliasCommands.length !== 1) {
    throw new Error(`${path}: runs \`${options.alias}\` ${aliasCommands.length} times, not exactly once`);
  }
  if (restated.length > 0) {
    throw new Error(`${path}: restates a gate instead of running the alias:\n  ${restated.join('\n  ')}`);
  }
  return { aliasCommands, commands, jobs: document.jobs.map((job) => job.name) };
}
