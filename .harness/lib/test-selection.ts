/**
 * Which test files can answer from the cache, and running the rest.
 *
 * Each file has its own key over the files its verdict can depend on. That set
 * starts from the static import closure and widens whenever the closure shows it
 * can read more than it imports:
 *
 * 1. every file: the imports of the Vitest config and its setup files, the
 *    manifests, and any repository path the closure names in a string literal
 *    (a named directory counts in full);
 * 2. a closure that spawns processes, drives a browser or bundler, imports by a
 *    computed specifier, or is listed as reading `dist/`: also what a build can
 *    load (`BUILD_SURFACE`), the build's root files, the test fixtures, and the
 *    import closure of every source file the test names (a script it spawns);
 *    `scripts/` counts only where the build or the test reaches it, so an edit
 *    to a benchmark or packaging script reruns only the tests that run it;
 * 3. test code that enumerates the repository (`git ls-files`): every file.
 *
 * What no scan can see is a path assembled at run time from parts that name
 * nothing; CI runs every file, so such a gap costs a local run, never a merge.
 *
 * The scan over-approximates on purpose. A relative import it cannot resolve, or
 * a module it cannot parse, leaves the file uncacheable, so it always runs.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative } from 'node:path';

import { digest, KEPT_ENTRIES, selectPaths, type Snapshot, type ToolName, type VerifyCache } from './cache.ts';
import { runCommand } from './process.ts';

/**
 * Product code a build loads whether or not an import shows it: Astro resolves
 * pages, layouts, styles and assets by convention, and the CLI is the entry to
 * everything else. Only `scripts/` is left to the import scan.
 */
const BUILD_SURFACE: readonly string[] = ['src/**', 'bin/**', 'public/**', 'schema/**', 'astro.config.mjs'];
/** The repository build's own entry; every other entry is a source file of the surface. */
const BUILD_ENTRIES: readonly string[] = ['scripts/build-site.ts'];

/**
 * Product code names `scripts` as a directory to copy, not to load:
 * `scripts/build-workspace.ts` copies it whole into the Astro project root, and
 * a build runs only what the import scan follows. A test that names it is still
 * widened to all of it, since a test may enumerate it.
 */
const LOADED_BY_IMPORT = 'scripts';
const isProductModule = (path: string) => /^(?:scripts|bin|src)\//.test(path) || path === 'astro.config.mjs';

/** What the site and the shipped CLI are built from. */
export const PRODUCT_TREE: readonly string[] = [
  'src/**',
  'scripts/**',
  'bin/**',
  'public/**',
  'schema/**',
  'astro.config.mjs',
  'tsconfig.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.env*',
];

/** Root files the repository's own `dist/` is built and gated from. */
export const BUILD_ROOT_FILES: readonly string[] = ['publish.config.yaml', '.publish-set.json', '.gitleaks.toml'];

const FIXTURES = 'tests/fixtures/**';
const MANIFESTS = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json'];
/** `vitest.config.ts`, the Astro config it loads, and what it names as `setupFiles`/`globalSetup`. */
export const SUITE_ENTRIES: readonly string[] = [
  'vitest.config.ts',
  'astro.config.mjs',
  'tests/setup-state-directory.ts',
  'tests/lock-dist.ts',
  'tests/support/build-cache-setup.ts',
  'tests/support/warm-cli-setup.ts',
  'tests/support/dist-wait-setup.ts',
  'tests/support/shard-sequencer.ts',
];
/** File filters past this length would not survive a Windows command line, so the whole suite runs. */
const MAX_FILTER_LENGTH = 6_000;
const TEST_TOOLS: readonly ToolName[] = ['node', 'pnpm', 'git', 'gitleaks', 'chromium', 'deps'];

const SOURCE = /\.(?:[cm]?[jt]s|astro)$/;
const EXTENSIONS = ['', '.ts', '.mjs', '.js', '.json', '/index.ts'];
const REACHES_BEYOND_IMPORTS = /^(?:node:)?(?:child_process|worker_threads)$|^(?:playwright|vite|astro)(?:[/:]|$)/;
const COMPUTED_IMPORT = /\bimport\(\s*(?:[^'"`\s)]|`[^`]*\$\{)/;
/** A path-like run opening a string or template literal. Needs no quote pairing, so a regex literal cannot derail it. */
const LITERAL = /(?<=["'`}])[\w.@/-]+(?=["'`$])/g;
/** `'.'` and `'/'` are separators far more often than directories. */
const NAMES_SOMETHING = /\w/;
/** `import(import.meta.resolve('astro'))`: computed in form, a declared dependency in fact. */
const PACKAGE_IMPORT = /\bimport\(\s*import\.meta\.resolve\(\s*['"][^.'"][^'"]*['"]\s*\)\s*\)/g;
const ASTRO_IMPORT = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

interface Module {
  /** Repository paths this module imports. */
  readonly imports: readonly string[];
  /** Repository paths it names in a literal without importing them. */
  readonly named: readonly string[];
  readonly reachesBeyondImports: boolean;
  /** Imports by a specifier no scan can read, so it may load any file. */
  readonly computesImports: boolean;
  readonly enumeratesRepository: boolean;
}

/** Listed in the index but gone from the working tree: an unstaged deletion. */
const isDeleted = (snapshot: Snapshot, path: string) => snapshot.get(path)?.endsWith(':deleted') ?? false;

function readModule(root: string, path: string, snapshot: Snapshot, directories: ReadonlySet<string>): Module | undefined {
  let source: string;
  let code: string;
  let specifiers: string[];
  try {
    // A module deleted (or replaced) since the snapshot cannot be scanned, so whatever imports it is uncacheable.
    // A shebang is legal only in an entry file, and the transpiler rejects it; blank it, keeping line numbers.
    source = readFileSync(join(root, path), 'utf8').replace(/^#![^\n]*/, '');
    code = source;
    if (path.endsWith('.astro')) {
      specifiers = [...source.matchAll(ASTRO_IMPORT)].map((match) => match[1]!);
    } else {
      const transpiler = new Bun.Transpiler({ loader: path.endsWith('ts') ? 'ts' : 'js' });
      // The transformed text carries no comments, so only real literals are read.
      code = transpiler.transformSync(source);
      specifiers = transpiler.scanImports(source).map((entry) => entry.path);
    }
  } catch {
    return undefined;
  }
  const from = posix.dirname(path);
  const imports: string[] = [];
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.')) continue;
    const target = posix.join(from, specifier.split('?')[0]!);
    const found = EXTENSIONS.map((extension) => `${target}${extension}`).find(
      (candidate) => snapshot.has(candidate) && !isDeleted(snapshot, candidate),
    );
    if (found === undefined) return undefined;
    imports.push(found);
  }
  const literals: readonly string[] = code.match(LITERAL) ?? [];
  const named = new Set<string>();
  for (const literal of literals.filter((text) => NAMES_SOMETHING.test(text))) {
    // Relative to the module (`new URL(…, import.meta.url)`) and to the root (`join(ROOT, …)`).
    for (const base of [from, '.']) {
      const target = posix.join(base, literal).replace(/\/$/, '');
      if (target === '.' || target === '..' || target.startsWith('../')) continue;
      if (snapshot.has(target) || directories.has(target)) named.add(target);
    }
  }
  return {
    imports,
    named: [...named],
    reachesBeyondImports: specifiers.some((s) => REACHES_BEYOND_IMPORTS.test(s)) || /\bBun\.spawn/.test(code) || COMPUTED_IMPORT.test(code),
    // `src/` is in the build surface whole, and a resolved bare package name is a dependency, not a repository file.
    // A computed import in a module that names a source file (`new URL('bin/anc.mjs', root)`) is read as loading
    // what it names, which then joins the scan; one that names none could load anything.
    computesImports:
      !path.startsWith('src/') &&
      COMPUTED_IMPORT.test(code.replace(PACKAGE_IMPORT, '')) &&
      ![...named].some((target) => SOURCE.test(target)),
    enumeratesRepository: path.startsWith('tests/') && literals.includes('ls-files'),
  };
}

export type InputTier = 'closure' | 'product' | 'repository';

export interface TestInputs {
  readonly tier: InputTier;
  readonly paths: readonly string[];
}

/** For each test file, what its verdict depends on; `undefined` when that cannot be known. */
export function testInputs(
  root: string,
  snapshot: Snapshot,
  distTests: readonly string[],
): Map<string, TestInputs | undefined> {
  const directories = new Set<string>();
  for (const path of snapshot.keys()) {
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) directories.add(parent);
  }
  const under = (directory: string) => [...snapshot.keys()].filter((path) => path.startsWith(`${directory}/`));
  const modules = new Map<string, Module | undefined>();
  const moduleAt = (path: string): Module | undefined => {
    if (!modules.has(path)) modules.set(path, readModule(root, path, snapshot, directories));
    return modules.get(path);
  };
  const wholeProduct = selectPaths(snapshot, [...PRODUCT_TREE, ...BUILD_ROOT_FILES, FIXTURES]);
  const surface = selectPaths(snapshot, [...BUILD_SURFACE, ...MANIFESTS, ...BUILD_ROOT_FILES, FIXTURES]);

  /** Every file reachable by import, with its parsed module when it is source. */
  function closureOf(entries: readonly string[]): Map<string, Module | undefined> | undefined {
    const reached = new Map<string, Module | undefined>();
    const pending = [...entries];
    while (pending.length > 0) {
      const path = pending.pop()!;
      if (reached.has(path)) continue;
      const module = SOURCE.test(path) ? moduleAt(path) : undefined;
      if (SOURCE.test(path) && module === undefined) return undefined;
      reached.set(path, module);
      pending.push(...(module?.imports ?? []));
    }
    return reached;
  }

  /**
   * What a product-tier test can load: the build surface plus the import closure
   * of the build entries and of the test's own closure, following every source
   * file a reached module names. A module in it that imports by a specifier no
   * scan can read, or one that cannot be scanned, widens it back to the whole
   * product tree.
   */
  const productInputs = (own: ReadonlyMap<string, Module | undefined>): string[] => {
    const reached = new Map<string, Module | undefined>();
    // Every source file of the surface is an entry: Astro loads pages, layouts and components by convention.
    const pending = [...BUILD_ENTRIES, ...surface.filter((path) => SOURCE.test(path)), ...own.keys()].filter((path) => snapshot.has(path));
    // To a fixed point: a source file a reached module names (a script it spawns) is scanned as if imported.
    while (pending.length > 0) {
      const closure = closureOf(pending.splice(0).filter((path) => !reached.has(path)));
      if (closure === undefined) return wholeProduct;
      for (const [path, module] of closure) {
        if (module?.computesImports) return wholeProduct;
        reached.set(path, module);
      }
      for (const module of closure.values()) {
        for (const named of module?.named ?? []) {
          if (SOURCE.test(named) && !reached.has(named) && !isDeleted(snapshot, named)) pending.push(named);
        }
      }
    }
    const named = [...reached].flatMap(([path, module]) =>
      (module?.named ?? []).filter((target) => !(target === LOADED_BY_IMPORT && isProductModule(path))),
    );
    const expanded = named.flatMap((path) => (directories.has(path) ? under(path) : [path]));
    return [...new Set([...surface, ...reached.keys(), ...expanded])];
  };

  function inputsOf(file: string): TestInputs | undefined {
    const own = closureOf([file]);
    const all = closureOf([file, ...SUITE_ENTRIES.filter((path) => snapshot.has(path))]);
    if (own === undefined || all === undefined) return undefined;
    const paths = new Set<string>([...MANIFESTS.filter((path) => snapshot.has(path)), ...all.keys()]);
    for (const named of [...all.values()].flatMap((module) => module?.named ?? [])) {
      if (directories.has(named)) for (const member of under(named)) paths.add(member);
      else paths.add(named);
    }
    // Only the test's own closure widens its tier: what every setup file reaches is shared, not read.
    const reached = [...own.values()].filter((module) => module !== undefined);
    if (reached.some((module) => module.enumeratesRepository)) {
      return { tier: 'repository', paths: [...snapshot.keys()] };
    }
    if (distTests.includes(file) || reached.some((module) => module.reachesBeyondImports)) {
      return { tier: 'product', paths: [...new Set([...paths, ...productInputs(own)])] };
    }
    return { tier: 'closure', paths: [...paths] };
  }

  // A deleted test file is no longer part of the suite: Vitest will not find it, so it is neither run nor keyed.
  const files = selectPaths(snapshot, ['tests/**/*.test.ts']).filter((file) => !isDeleted(snapshot, file));
  return new Map(files.map((file) => [file, inputsOf(file)]));
}

interface PassRecord {
  readonly keys: readonly string[];
}

/** The subset of Vitest's JSON reporter output read here. */
interface VitestReport {
  readonly testResults?: readonly { readonly name: string; readonly status: string }[];
}

export interface SelectiveRun {
  readonly status: 'PASS' | 'FAIL';
  readonly detail: string;
  readonly output?: string;
  /** Present when no file had to run. */
  readonly cached?: string;
}

export interface SelectiveOptions {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cache: VerifyCache;
  /** The full-suite command; reporter flags and file filters are appended. */
  readonly command: readonly string[];
  readonly timeoutMs: number;
  readonly distTests: readonly string[];
  /** Tool versions in every key; self-tests narrow them, since each probe is a process. */
  readonly tools?: readonly ToolName[];
}

async function testKeys(options: SelectiveOptions): Promise<Map<string, string | undefined>> {
  const snapshot = await options.cache.snapshot();
  const keys = new Map<string, string | undefined>();
  for (const [file, inputs] of testInputs(options.root, snapshot, options.distTests)) {
    const identity = ['test-file', file, options.command];
    keys.set(file, inputs && (await options.cache.key(identity, snapshot, inputs.paths, options.tools ?? TEST_TOOLS)));
  }
  return keys;
}

const recordName = (file: string) => digest(file).slice(0, 32);

/** Run the test files whose key has no recorded pass, and record the ones that pass. */
export async function runSelectiveTests(options: SelectiveOptions): Promise<SelectiveRun> {
  const { root, env, cache, command, timeoutMs } = options;
  const passedKeys = (file: string) => cache.get<PassRecord>(`tests/${recordName(file)}`, 'passes')?.keys ?? [];
  const keys = await testKeys(options);
  const stale = [...keys.keys()].filter((file) => {
    const key = keys.get(file);
    return !cache.read || key === undefined || !passedKeys(file).includes(key);
  });
  const selected = stale.join(' ').length > MAX_FILTER_LENGTH ? [...keys.keys()] : stale;
  const total = keys.size;
  if (total > 0 && selected.length === 0) {
    const combined = digest(JSON.stringify([...keys]));
    return { status: 'PASS', detail: `0 of ${total} test files run`, cached: combined.slice(0, 8) };
  }

  const scratch = mkdtempSync(join(tmpdir(), 'anc-verify-tests-'));
  const reportPath = join(scratch, 'report.json');
  try {
    // No filter when everything runs, so discovery stays Vitest's own.
    const files = selected.length === total ? [] : selected;
    const outcome = await runCommand({
      command: [...command, '--reporter=default', '--reporter=json', `--outputFile=${reportPath}`, ...files],
      cwd: root,
      env,
      timeoutMs,
    });
    const report: VitestReport = existsSync(reportPath) ? (JSON.parse(readFileSync(reportPath, 'utf8')) as VitestReport) : {};
    const results = report.testResults ?? [];
    const relativeName = (result: { readonly name: string }) => relative(root, result.name).replaceAll('\\', '/');
    const reported = new Set(results.map(relativeName));
    // A file that was asked for and never reported was not tested, whatever the exit status says.
    const unreported = selected.filter((file) => !reported.has(file));
    const passed = results.filter((result) => result.status === 'passed');
    // A failure no file owns (an unhandled error, a crashed run) discredits every file.
    const attributable =
      outcome.status === 0 || (passed.length < results.length && !/Unhandled (Error|Rejection)/.test(outcome.output));
    if (!outcome.timedOut && attributable) {
      const current = await testKeys(options);
      for (const result of passed) {
        const file = relativeName(result);
        const key = keys.get(file);
        if (key === undefined || current.get(file) !== key) continue;
        const kept = [key, ...passedKeys(file).filter((other) => other !== key)].slice(0, KEPT_ENTRIES);
        cache.put(`tests/${recordName(file)}`, 'passes', { keys: kept } satisfies PassRecord);
      }
    }
    const summary = `ran ${selected.length} of ${total} test files, ${total - selected.length} cached`;
    if (outcome.timedOut) return { status: 'FAIL', detail: `timed out after ${timeoutMs / 1000}s; ${summary}`, output: outcome.output };
    if (outcome.status === 0 && unreported.length > 0) {
      const detail = `${unreported.length} selected test file(s) missing from the report; ${summary}`;
      return { status: 'FAIL', detail, output: unreported.join('\n') };
    }
    return outcome.status === 0
      ? { status: 'PASS', detail: summary, output: outcome.output }
      : { status: 'FAIL', detail: `exit ${outcome.status ?? 'none'}; ${summary}`, output: outcome.output };
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
