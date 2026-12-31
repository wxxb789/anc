/**
 * The one command that says whether this tree passes.
 *
 * `package.json`'s `verify` is a pointer to this file, and CI runs that pointer
 * rather than a list of gates, so the two cannot drift. Every check runs from
 * the repository root this file resolves out of its own URL, which is why the
 * runner behaves the same from the root, a subdirectory, and `$TEMP`.
 *
 * Locally, a passing verdict is cached by the content of what the check reads
 * (`lib/cache.ts`), and the test suite runs only the files whose inputs changed
 * (`lib/test-selection.ts`). CI and `--full` run everything.
 *
 * The runner executes on Bun. The product does not: `scripts/`, `bin/anc.mjs`
 * and the tests it spawns stay on the Node version `.nvmrc` pins, so a check
 * that shells out to `node` is measuring the runtime the package promises.
 *
 * The shipped `anc` CLI is not built here: `scripts/` is product code that
 * `package.json:files` publishes, and this directory is repository harness that
 * the tarball must never carry.
 */

import { realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openCache, selectPaths, treeDigest, type InputSpec, type VerifyCache } from './lib/cache.ts';
import { DIST_TESTS } from './lib/dist-tests.ts';
import { findLineEndingViolations } from './lib/eol.ts';
import { isCiEnvironment, runRepoGitleaks } from './lib/gitleaks.ts';
import { findSourceLocViolations, MAX_SOURCE_LOC } from './lib/loc.ts';
import { scanLockfileHygiene } from './lib/lockfile.ts';
import { boundedLines, MissingExecutableError, runCommand } from './lib/process.ts';
import { BUILD_ROOT_FILES, PRODUCT_TREE, runSelectiveTests } from './lib/test-selection.ts';

export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP' | 'BOUNDARY';

export interface CheckResult {
  readonly id: string;
  readonly title: string;
  readonly status: CheckStatus;
  readonly detail: string;
  readonly ms: number;
  readonly output?: string;
  /** Key prefix of the cached verdict that answered instead of a run. */
  readonly cached?: string;
}

interface CheckOutcome {
  readonly status: CheckStatus;
  readonly detail: string;
  readonly output?: string;
  readonly cached?: string;
}

export interface CheckContext {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  /** Absent under CI and outside a git checkout. */
  readonly cache?: VerifyCache;
}

export interface CheckDefinition {
  readonly id: string;
  readonly title: string;
  /** Command this check spawns, when it delegates to the toolchain. */
  readonly command?: readonly string[];
  /** Checks that must pass first; each is listed earlier in the registry. */
  readonly needs?: readonly string[];
  readonly timeoutMs: number;
  /** Everything the verdict depends on; a check that declares nothing is never cached. */
  readonly inputs?: InputSpec;
  readonly run: (context: CheckContext) => Promise<CheckOutcome> | CheckOutcome;
}

export interface Evaluation {
  readonly checks: readonly CheckResult[];
  readonly ok: boolean;
  readonly partial: readonly string[];
  readonly executed: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const MODULE_PATH = realpathSync.native(fileURLToPath(import.meta.url));

/** The repository root, resolved from this file rather than from the caller's cwd. */
export const REPO_ROOT = dirname(dirname(MODULE_PATH));

/** Checks that may legally `SKIP`/`BOUNDARY` under `CI=true`; empty, so CI fails closed. */
export const OPTIONAL_CHECKS: readonly string[] = [];

/** Checks allowed to `SKIP` locally (never under `CI=true`), e.g. when `gitleaks` is absent. */
export function optionalChecksForEnv(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return isCiEnvironment(env) ? OPTIONAL_CHECKS : ['gitleaks'];
}

function commandCheck(
  id: string,
  title: string,
  timeoutMs: number,
  command: readonly string[],
  inputs?: InputSpec,
): CheckDefinition {
  return {
    id,
    title,
    command,
    timeoutMs,
    inputs,
    run: async (context) => {
      const outcome = await runCommand({ command, cwd: context.root, timeoutMs, env: context.env });
      if (outcome.timedOut) {
        return { status: 'FAIL', detail: `timed out after ${timeoutMs / 1000}s`, output: outcome.output };
      }
      if (outcome.status === 0) return { status: 'PASS', detail: 'exit 0', output: outcome.output };
      return { status: 'FAIL', detail: `exit ${outcome.status ?? 'none'}`, output: outcome.output };
    },
  };
}

/** A check that scans the tree and fails on whatever violations the scan lists. */
function violationCheck<Scan extends { readonly violations: readonly string[] }>(check: {
  readonly id: string;
  readonly title: string;
  readonly timeoutMs: number;
  readonly inputs: InputSpec;
  readonly scan: (context: CheckContext) => Scan | Promise<Scan>;
  readonly describeFail: (count: number) => string;
  readonly describePass: (scan: Scan) => string;
}): CheckDefinition {
  const { id, title, timeoutMs, inputs } = check;
  return {
    id,
    title,
    timeoutMs,
    inputs,
    run: async (context) => {
      const scan = await check.scan(context);
      const { violations } = scan;
      if (violations.length === 0) return { status: 'PASS', detail: check.describePass(scan) };
      return { status: 'FAIL', detail: check.describeFail(violations.length), output: violations.join('\n') };
    },
  };
}

/** Neither the linter nor the type checker reads Markdown. */
const PROSE: readonly string[] = ['**/*.md'];
const EVERYTHING: readonly string[] = ['**'];

const TEST_COMMAND: readonly string[] = ['pnpm', 'run', 'test'];
const TEST_TIMEOUT_MS = 1_800_000;

/** The suite, file-selected against the cache locally and whole wherever there is none. */
function testCheck(): CheckDefinition {
  const whole = commandCheck('test', 'Test suite', TEST_TIMEOUT_MS, TEST_COMMAND);
  return {
    ...whole,
    needs: ['scan-secrets'],
    run: (context) =>
      context.cache === undefined
        ? whole.run(context)
        : runSelectiveTests({
            root: context.root,
            env: context.env,
            cache: context.cache,
            command: TEST_COMMAND,
            timeoutMs: TEST_TIMEOUT_MS,
            distTests: DIST_TESTS,
          }),
  };
}

/**
 * Every gate, in report order. Checks run concurrently unless `needs` orders them.
 *
 * `test` needs the build: half the suite reads the `dist/` it writes, so running
 * earlier would measure the previous build. For the same reason a cached build
 * counts only while `dist/` is still the one it wrote.
 */
export const CHECKS: readonly CheckDefinition[] = [
  commandCheck('lint', 'Lint', 300_000, ['pnpm', 'run', 'lint'], {
    include: EVERYTHING,
    exclude: PROSE,
    tools: ['node', 'pnpm', 'deps'],
  }),
  commandCheck('check', 'Type check', 600_000, ['pnpm', 'run', 'check'], {
    include: EVERYTHING,
    exclude: PROSE,
    tools: ['node', 'pnpm', 'deps'],
  }),
  // `./.harness/tests`, not `.harness/tests`: Bun reads a leading-dot pattern
  // without `./` as a name filter, matches no file, and exits 1.
  commandCheck('harness-test', 'Harness self-tests', 600_000, ['bun', 'test', '--parallel', './.harness/tests'], {
    include: ['.harness/**', '.github/scripts/**', 'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'vitest.config.ts'],
    tools: ['node', 'bun', 'pnpm', 'git', 'gitleaks', 'deps'],
  }),
  commandCheck('scan-secrets', 'Build and secret scan', 1_200_000, ['node', 'scripts/build-site.ts', '--scan-secrets'], {
    include: [...PRODUCT_TREE, ...BUILD_ROOT_FILES],
    tools: ['node', 'pnpm', 'git', 'gitleaks', 'deps'],
    outputs: ['dist'],
  }),
  testCheck(),
  violationCheck({
    id: 'eol',
    title: 'Tracked files use LF endings',
    timeoutMs: 60_000,
    inputs: { include: EVERYTHING, tools: ['git'] },
    scan: ({ root, env }) => findLineEndingViolations(root, { env }),
    describeFail: (count) => `${count} tracked file(s) not LF`,
    describePass: ({ trackedFiles }) => `${trackedFiles} tracked files, all LF`,
  }),
  violationCheck({
    id: 'lockfile-hygiene',
    title: 'Lockfile hygiene',
    timeoutMs: 30_000,
    inputs: { include: ['pnpm-lock.yaml', 'bun.lock'], tools: ['bun'] },
    scan: ({ root }) => scanLockfileHygiene(root),
    describeFail: (count) => `${count} lockfile hygiene violation(s)`,
    describePass: ({ filesScanned }) => `${filesScanned} lockfile(s) clean`,
  }),
  violationCheck({
    id: 'source-loc',
    title: `Hand-written source files <= ${MAX_SOURCE_LOC} LOC`,
    timeoutMs: 60_000,
    inputs: { include: EVERYTHING, tools: ['git'] },
    scan: ({ root, env }) => findSourceLocViolations(root, { env }),
    describeFail: (count) => `${count} source file(s) exceed ${MAX_SOURCE_LOC} LOC`,
    describePass: ({ filesScanned }) => `${filesScanned} source file(s) <= ${MAX_SOURCE_LOC} LOC`,
  }),
  {
    id: 'gitleaks',
    title: 'Repository secret scan',
    timeoutMs: 120_000,
    inputs: { include: EVERYTHING, tools: ['git', 'gitleaks'] },
    run: (context) => runRepoGitleaks(context.root, { env: context.env, timeoutMs: 120_000 }),
  },
];

export const GROUPS: Readonly<Record<string, readonly string[]>> = {
  ci: CHECKS.map((check) => check.id),
  fast: ['lint', 'eol', 'lockfile-hygiene', 'source-loc'],
};

export const DEFAULT_GROUP = 'ci';

export const USAGE = `usage: bun run .harness/check.ts [--group <name>] [--json] [--full]
       bun run .harness/check.ts --list
       bun run .harness/check.ts --help

Groups: ${Object.keys(GROUPS).join(', ')} (default: ${DEFAULT_GROUP}).
--full reads no cached verdict; CI (environment variable CI) never does.`;

export interface RunOptions {
  readonly group: string;
  readonly json: boolean;
  readonly full: boolean;
}

export type ParsedArguments =
  | { readonly kind: 'run'; readonly options: RunOptions }
  | { readonly kind: 'list' }
  | { readonly kind: 'help' };

/** Parse one invocation; anything ambiguous is a usage error, never a guess. */
export function parseArguments(argv: readonly string[]): ParsedArguments {
  let json = false;
  let full = false;
  let list = false;
  let help = false;
  let group: string | undefined;
  const seen = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (seen.has(argument)) throw new UsageError(`duplicate option: ${argument}`);
    seen.add(argument);
    if (argument === '--json') {
      json = true;
    } else if (argument === '--full') {
      full = true;
    } else if (argument === '--list') {
      list = true;
    } else if (argument === '--help') {
      help = true;
    } else if (argument === '--group') {
      const name = argv[index + 1];
      if (name === undefined || name.startsWith('--')) throw new UsageError('--group needs a group name');
      if (!Object.hasOwn(GROUPS, name)) {
        throw new UsageError(`unknown group: ${name} (groups: ${Object.keys(GROUPS).join(', ')})`);
      }
      group = name;
      index += 1;
    } else {
      throw new UsageError(`unknown argument: ${argument}`);
    }
  }

  if (help) {
    if (argv.length !== 1) throw new UsageError('--help takes no other arguments');
    return { kind: 'help' };
  }
  if (list) {
    if (argv.length !== 1) throw new UsageError('--list cannot be combined with other arguments');
    return { kind: 'list' };
  }
  return { kind: 'run', options: { group: group ?? DEFAULT_GROUP, json, full } };
}

async function cacheKey(definition: CheckDefinition, context: CheckContext): Promise<string | undefined> {
  const { cache } = context;
  const { id, command, inputs } = definition;
  if (cache === undefined || inputs === undefined) return undefined;
  const snapshot = await cache.snapshot();
  const paths = selectPaths(snapshot, inputs.include, inputs.exclude);
  return cache.key(['check', id, command], snapshot, paths, inputs.tools);
}

interface CachedPass {
  readonly detail: string;
  readonly outputs: readonly string[];
}

/** Answer from a recorded pass with these inputs, else run and record a pass whose inputs held still. */
async function cachedRun(definition: CheckDefinition, context: CheckContext): Promise<CheckOutcome> {
  const { cache } = context;
  const outputs = () => (definition.inputs?.outputs ?? []).map((path) => treeDigest(join(context.root, path)));
  const key = await cacheKey(definition, context);
  if (cache === undefined || key === undefined) return definition.run(context);
  if (cache.read) {
    const hit = cache.get<CachedPass>(definition.id, key);
    if (hit !== undefined && JSON.stringify(hit.outputs) === JSON.stringify(outputs())) {
      return { status: 'PASS', detail: hit.detail, cached: key.slice(0, 8) };
    }
  }
  const outcome = await definition.run(context);
  if (outcome.status === 'PASS' && (await cacheKey(definition, context)) === key) {
    cache.put(definition.id, key, { detail: outcome.detail, outputs: outputs() } satisfies CachedPass);
  }
  return outcome;
}

async function runCheck(definition: CheckDefinition, context: CheckContext): Promise<CheckResult> {
  const { id, title } = definition;
  const started = performance.now();
  let outcome: CheckOutcome;
  try {
    outcome = await cachedRun(definition, context);
  } catch (error) {
    // A missing executable is the harness being unable to run, not a check
    // failing: reporting it as `FAIL` would exit 1 and hide the setup error.
    if (error instanceof MissingExecutableError) throw error;
    outcome = { status: 'FAIL', detail: error instanceof Error ? error.message : String(error) };
  }
  return { id, title, ...outcome, ms: performance.now() - started };
}

/**
 * Run the named checks, each as soon as its `needs` have passed, and report them
 * in the order named. A need must be named earlier, which rules out cycles (an
 * unsettled promise would let the process exit 0 without a verdict).
 */
export async function runChecks(
  ids: readonly string[],
  env: NodeJS.ProcessEnv,
  registry: readonly CheckDefinition[] = CHECKS,
  project: { readonly root?: string; readonly cache?: VerifyCache } = {},
): Promise<CheckResult[]> {
  const context: CheckContext = { root: project.root ?? REPO_ROOT, env, cache: project.cache };
  const scheduled = new Map<string, Promise<CheckResult>>();
  const plan = ids.map((id) => {
    const definition = registry.find((check) => check.id === id);
    if (definition === undefined) throw new Error(`unknown check: ${id}`);
    return definition;
  });
  plan.forEach((definition, index) => {
    for (const need of definition.needs ?? []) {
      if (!ids.slice(0, index).includes(need)) throw new Error(`${definition.id} needs ${need}, which is not run before it`);
    }
  });
  for (const definition of plan) {
    const needs = (definition.needs ?? []).map((need) => scheduled.get(need)!);
    scheduled.set(
      definition.id,
      Promise.all(needs).then((results) => {
        const blockers = results.filter((result) => result.status !== 'PASS').map((result) => result.id);
        if (blockers.length === 0) return runCheck(definition, context);
        const { id, title } = definition;
        return { id, title, status: 'FAIL' as const, detail: `blocked by ${blockers.join(', ')}`, ms: 0 };
      }),
    );
  }
  // Settle everything before rethrowing, so no check is left running unreported.
  const settled = await Promise.allSettled(scheduled.values());
  return settled.map((entry) => {
    if (entry.status === 'rejected') throw entry.reason;
    return entry.value;
  });
}

/**
 * Apply the verdict contract: every check is required unless listed as optional,
 * so a required `SKIP`/`BOUNDARY` becomes `FAIL` before anything counts it, and
 * a run that executed nothing fails rather than passing vacuously.
 */
export function evaluate(
  results: readonly CheckResult[],
  options: { readonly optional?: readonly string[] } = {},
): Evaluation {
  const optional = new Set(options.optional ?? OPTIONAL_CHECKS);
  const executed = results.filter((result) => result.status === 'PASS' || result.status === 'FAIL').length;
  const checks = results.map((result) =>
    !optional.has(result.id) && result.status !== 'PASS'
      ? { ...result, status: 'FAIL' as CheckStatus }
      : result,
  );
  const failed = checks.filter((check) => check.status === 'FAIL').length;
  return {
    checks,
    ok: executed > 0 && failed === 0,
    partial: checks
      .filter((check) => optional.has(check.id) && (check.status === 'SKIP' || check.status === 'BOUNDARY'))
      .map((check) => check.id),
    executed,
    passed: checks.filter((check) => check.status === 'PASS').length,
    failed,
    skipped: checks.filter((check) => check.status === 'SKIP' || check.status === 'BOUNDARY').length,
  };
}

export function formatHuman(evaluation: Evaluation): string {
  const lines = ['== anc verification'];
  for (const check of evaluation.checks) {
    const status = check.cached === undefined ? check.status : `${check.status} (cached ${check.cached})`;
    lines.push(`${status.padEnd(8)}  ${check.title} (${check.detail}) [${(check.ms / 1000).toFixed(1)}s]`);
    if (check.status === 'FAIL' && check.output !== undefined) {
      for (const line of boundedLines(check.output)) lines.push(`  ${line}`);
    }
  }
  lines.push('', 'Timing (slowest first):');
  for (const check of [...evaluation.checks].sort((left, right) => right.ms - left.ms)) {
    lines.push(`  ${(check.ms / 1000).toFixed(1).padStart(5)}s  ${check.id}`);
  }
  lines.push(
    `${evaluation.passed} passed, ${evaluation.failed} failed, ${evaluation.skipped} skipped`,
    gateLine(evaluation),
  );
  return lines.join('\n');
}

export function gateLine(evaluation: Evaluation): string {
  if (!evaluation.ok) return 'GATE: FAIL';
  return evaluation.partial.length > 0 ? `GATE: PASS (partial: ${evaluation.partial.join(', ')})` : 'GATE: PASS';
}

export function formatJson(evaluation: Evaluation): string {
  return JSON.stringify(
    {
      schema_version: 1,
      ok: evaluation.ok,
      partial: evaluation.partial,
      checks: evaluation.checks.map(({ id, status, detail, ms, cached }) => ({
        id,
        status,
        detail,
        ms,
        ...(cached === undefined ? {} : { cached }),
      })),
    },
    null,
    2,
  );
}

export function formatList(): string {
  const width = Math.max(...CHECKS.map((check) => check.id.length));
  const lines = ['checks:'];
  for (const check of CHECKS) lines.push(`  ${check.id.padEnd(width)}  ${check.title}`);
  lines.push('groups:');
  const groupWidth = Math.max(...Object.keys(GROUPS).map((name) => name.length));
  for (const [name, ids] of Object.entries(GROUPS)) {
    lines.push(`  ${name.padEnd(groupWidth)}  ${ids.join(', ')}`);
  }
  return lines.join('\n');
}

export interface MainIO {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  /** Stands in for this repository and its registry, so self-tests can drive `main` end to end. */
  readonly project?: { readonly root: string; readonly registry: readonly CheckDefinition[] };
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  io: MainIO = {},
): Promise<number> {
  const writeOut = io.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const writeErr = io.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  let parsed: ParsedArguments;
  try {
    parsed = parseArguments(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    writeErr(`${error.message}\n\n${USAGE}\n`);
    return 2;
  }

  if (parsed.kind === 'help') {
    writeOut(`${USAGE}\n`);
    return 0;
  }
  if (parsed.kind === 'list') {
    writeOut(`${formatList()}\n`);
    return 0;
  }

  let results: CheckResult[];
  try {
    const root = io.project?.root ?? REPO_ROOT;
    const registry = io.project?.registry ?? CHECKS;
    const ids = io.project === undefined ? (GROUPS[parsed.options.group] ?? []) : registry.map((check) => check.id);
    const cache = await openCache(root, env, { read: !parsed.options.full });
    results = await runChecks(ids, env, registry, { root, cache });
  } catch (error) {
    if (!(error instanceof MissingExecutableError)) throw error;
    writeErr(`harness cannot run: ${error.message}\n`);
    return 2;
  }
  const evaluation = evaluate(results, { optional: optionalChecksForEnv(env) });
  writeOut(`${parsed.options.json ? formatJson(evaluation) : formatHuman(evaluation)}\n`);
  return evaluation.ok ? 0 : 1;
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync.native(entry) === MODULE_PATH;
  } catch {
    return false;
  }
}

if (invokedDirectly()) process.exitCode = await main(process.argv.slice(2));
