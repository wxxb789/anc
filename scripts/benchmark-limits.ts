/**
 * Goal 0008 overload-control runner: build a deterministic skewed corpus with
 * the candidate CLI, exercise all 7 browser limits against the real built site
 * in Chromium, run the module-level pending-bound gate, and emit a scrubbed
 * private report.
 *
 * Usage: `node scripts/benchmark-limits.ts [--cli <path>] [--browser chromium|chrome|edge]
 * [--device "Pixel 7"]`
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright';

import { generateCorpus, type CorpusTopology } from './generate-corpus.ts';
import {
  benchmarkBrowserOptionsFromValues,
  parseBenchmarkOptions,
  resolveBenchmarkBrowser,
  type ResolvedBenchmarkBrowser,
} from './benchmark-browser.ts';
import {
  assertCandidateCliPath,
  assertCandidateIdentityStable,
  candidateIdentity,
  type CandidateIdentity,
} from './benchmark-candidate.ts';
import { walkFiles } from './benchmark-files.ts';
import { ROOT } from './benchmark-host.ts';
import {
  assertRepositoryIdentityClean,
  benchmarkReportDirectory,
  BenchmarkIdentityDriftError,
  repositoryIdentity,
  sha256File,
  type RepositoryIdentity,
} from './benchmark-identity.ts';
import {
  assertPacedBodyBound,
  collectLink,
  elapsedFromIntent,
  findClientChunk,
  installProbe,
  loadSiteHeaders,
  startSite,
  type BodyDeliveryObservation,
  type Harness,
  type ProbeIntent,
  type ProbeSnapshot,
  type Site,
  type SiteHeaders,
} from './benchmark-limits-harness.ts';
import {
  REQUIRED_CONTROL_IDS,
  assertSaturatedPage,
  controlDecodedByteCap,
  controlPageSizeClamp,
  controlPendingBound,
  controlQueryDeadline,
  controlRenderingPolicy,
  controlStartupDeadline,
  discoverReadiness,
  readTagMemberCounts,
  runControl,
  type ControlOutcome,
  type ControlRecord,
} from './benchmark-limits-controls.ts';
import {
  benchmarkExitCode,
  createLimitsReportSkeleton,
  parseVitestJsonReportFile,
  parseVitestJsonResult,
  recordLimitsFailure,
  runClientBoundTest,
  scrubBenchmarkFailure,
  summarizeControl,
  writeAndSummarizeLimitsReport,
  type LimitAssetIdentity,
  type LimitAssets,
  type LimitsReport,
  type VitestJsonRun,
} from './benchmark-limits-report.ts';

export {
  REQUIRED_CONTROL_IDS,
  assertPacedBodyBound,
  assertSaturatedPage,
  benchmarkExitCode,
  createLimitsReportSkeleton,
  elapsedFromIntent,
  loadSiteHeaders,
  parseVitestJsonReportFile,
  parseVitestJsonResult,
  readTagMemberCounts,
  recordLimitsFailure,
  scrubBenchmarkFailure,
  startSite,
  type BodyDeliveryObservation,
  type LimitsReport,
  type ProbeIntent,
  type ProbeSnapshot,
  type SiteHeaders,
  type VitestJsonRun,
};

const BINARY = join(ROOT, 'bin', 'anc.mjs');
const CORPUS_NOTES = 600;
const CORPUS_SEED = 7;
const CORPUS_TOPOLOGY: CorpusTopology = 'skewed';
const CORPUS_METADATA = true;

export interface LimitsOptions {
  cli: string;
  browser: 'chromium' | 'chrome' | 'edge';
  device: string | undefined;
}

/** Parse the complete limits-runner argv, resolving exactly one candidate CLI. */
export function parseLimitsOptions(argv: readonly string[], cwd = process.cwd()): LimitsOptions {
  const values = parseBenchmarkOptions(argv, ['cli', 'browser', 'device']);
  const browser = benchmarkBrowserOptionsFromValues(values);
  const requestedCli = values.get('cli');
  const cli = requestedCli === undefined ? BINARY : isAbsolute(requestedCli) ? requestedCli : resolve(cwd, requestedCli);
  return { cli, browser: browser.browser, device: browser.device };
}

interface LimitsIdentity {
  repository: RepositoryIdentity;
  cliPath: string;
  candidate: CandidateIdentity;
  assets: LimitAssets | null;
}

interface BuiltWorkload {
  assets: LimitAssets;
  publishedSlugs: Set<string>;
  tagMemberCounts: Map<string, number>;
}

interface LimitsRun {
  report: LimitsReport;
  phase: string;
  exitCode: number;
  identityFailureRecorded: boolean;
  workspace: string | undefined;
  dist: string | undefined;
  site: Site | undefined;
  browser: Browser | undefined;
  expectedIdentity: LimitsIdentity | undefined;
}

function hashDirectory(directory: string): { sha256: string; files: number } {
  const hash = createHash('sha256');
  let files = 0;
  const walk = (current: string, prefix: string): void => {
    for (const name of [...readdirSync(current)].sort()) {
      const path = join(current, name);
      const stat = statSync(path);
      if (stat.isDirectory()) {
        walk(path, `${prefix}${name}/`);
      } else {
        files += 1;
        hash.update(`${prefix}${name}\0`);
        hash.update(readFileSync(path));
        hash.update('\0');
      }
    }
  };
  walk(directory, '');
  return { sha256: hash.digest('hex'), files };
}

function gitOutput(args: readonly string[]): string {
  const result = spawnSync('git', [...args], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? (result.stdout ?? '').trim() : '';
}

function assetIdentity(directory: string, matcher: (name: string) => boolean, label: string): LimitAssetIdentity {
  const names = readdirSync(directory).filter(matcher);
  assert.equal(names.length, 1, `the build produced ${names.length} ${label} assets instead of exactly one`);
  const name = names[0]!;
  const path = join(directory, name);
  return { name, sha256: sha256File(path), bytes: statSync(path).size };
}

function builtAssetIdentity(dist: string): LimitAssets {
  return {
    snapshot: assetIdentity(join(dist, 'data'), (name) => name.endsWith('.sqlite'), 'snapshot'),
    wasm: assetIdentity(join(dist, 'wasm'), (name) => name.endsWith('.wasm'), 'WASM'),
    worker: assetIdentity(
      join(dist, '_astro'),
      (name) => name.startsWith('snapshot-worker-') && name.endsWith('.js'),
      'Worker',
    ),
  };
}

function assertLimitsIdentityStable(
  expected: LimitsIdentity,
  dist: string | undefined,
  boundary: string,
  check: 'state' | 'full' = 'full',
): void {
  assertCandidateIdentityStable(expected.candidate, expected.cliPath, boundary, check);
  if (check === 'full' && expected.assets !== null) {
    if (dist === undefined) throw new BenchmarkIdentityDriftError(boundary);
    const actual = {
      snapshot: { ...expected.assets.snapshot, sha256: sha256File(join(dist, 'data', expected.assets.snapshot.name)) },
      wasm: { ...expected.assets.wasm, sha256: sha256File(join(dist, 'wasm', expected.assets.wasm.name)) },
      worker: { ...expected.assets.worker, sha256: sha256File(join(dist, '_astro', expected.assets.worker.name)) },
    };
    if (JSON.stringify(expected.assets) !== JSON.stringify(actual)) throw new BenchmarkIdentityDriftError(boundary);
  }
}

function identifyLimitsCandidate(run: LimitsRun, options: LimitsOptions): string {
  const { report } = run;
  const repository = repositoryIdentity(ROOT);
  const cliPath = options.cli;
  assertCandidateCliPath(cliPath, true);
  const candidate = candidateIdentity(cliPath, repository);
  const packageVersion =
    candidate.installedPackage?.version ??
    (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
  const changedFiles = gitOutput(['status', '--porcelain=v1', '--untracked-files=all'])
    .split('\n')
    .filter((line) => line.trim() !== '').length;
  report.instrument.repository = repository;
  const instrumentFiles = readdirSync(join(ROOT, 'scripts'))
    .filter((name) => /^benchmark-.*\.ts$/.test(name))
    .sort()
    .map((name) => `scripts/${name}`);
  report.instrument.sources = Object.fromEntries(
    [...instrumentFiles, 'scripts/generate-corpus.ts'].map((path) => [path, sha256File(join(ROOT, path))]),
  );
  report.candidate = {
    ...candidate,
    gitHead: repository.gitHead,
    worktreeDirty: repository.worktreeDirty,
    changedFiles,
    packageVersion,
    repository,
    assets: null,
  };
  run.expectedIdentity = { repository, cliPath, candidate, assets: null };
  assertRepositoryIdentityClean(repository);
  return cliPath;
}

async function generateLimitsCorpus(run: LimitsRun): Promise<string> {
  const workspace = mkdtempSync(join(tmpdir(), 'anc-bench-limits-'));
  run.workspace = workspace;
  const corpusDirectory = join(workspace, 'notes');
  const corpus = await generateCorpus(corpusDirectory, {
    notes: CORPUS_NOTES,
    seed: CORPUS_SEED,
    topology: CORPUS_TOPOLOGY,
    metadata: CORPUS_METADATA,
  });
  const corpusHash = hashDirectory(corpusDirectory);
  run.report.corpus = {
    generator: 'scripts/generate-corpus.ts',
    generatorSha256: run.report.instrument.sources['scripts/generate-corpus.ts']!,
    seed: CORPUS_SEED,
    requestedNotes: CORPUS_NOTES,
    topology: CORPUS_TOPOLOGY,
    metadata: CORPUS_METADATA,
    generated: corpus,
    contentSha256: corpusHash.sha256,
    hashedFiles: corpusHash.files,
  };
  return workspace;
}

function buildLimitsWorkload(run: LimitsRun, cliPath: string, workspace: string): BuiltWorkload {
  const buildStarted = Date.now();
  const build = spawnSync(process.execPath, [cliPath, 'build', '--content', 'notes', '--out', 'dist'], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 20 * 60_000,
  });
  if (build.status !== 0) {
    throw new Error(`the workload build failed (${build.status}): ${build.stdout}${build.stderr}`);
  }
  const buildMs = Date.now() - buildStarted;
  const dist = join(workspace, 'dist');
  run.dist = dist;
  const assets = builtAssetIdentity(dist);
  run.expectedIdentity!.assets = assets;
  run.report.candidate.assets = assets;
  assertLimitsIdentityStable(run.expectedIdentity!, dist, 'after build', 'state');

  const publishedSlugs = new Set(readdirSync(join(dist, 'notes')));
  const tagMemberCounts = readTagMemberCounts(join(dist, 'data', assets.snapshot.name));
  assert.ok(publishedSlugs.size > 0, 'the build published no note routes');
  run.report.workload = {
    buildCommand: `node ${basename(cliPath)} build --content notes --out dist`,
    buildMs,
    outputFiles: walkFiles(dist).length,
    publishedNoteRoutes: publishedSlugs.size,
    assets,
  };
  return { assets, publishedSlugs, tagMemberCounts };
}

function createHarness(
  site: Site,
  browser: Browser,
  browserSettings: ResolvedBenchmarkBrowser,
  dist: string,
  built: BuiltWorkload,
): Harness {
  const { assets, publishedSlugs, tagMemberCounts } = built;
  return {
    site,
    origin: site.origin,
    hubSlug: '',
    publishedSlugs,
    tagMemberCounts,
    paths: {
      snapshot: `/data/${assets.snapshot.name}`,
      wasm: `/wasm/${assets.wasm.name}`,
      worker: `/_astro/${assets.worker.name}`,
    },
    client: findClientChunk(dist),
    notePath: (slug) => `/notes/${slug}/`,
    newContext(): Promise<BrowserContext> {
      return browser.newContext(browserSettings.contextOptions);
    },
    newPage(context: BrowserContext): Promise<Page> {
      return (async () => {
        const page = await context.newPage();
        await installProbe(page);
        return page;
      })();
    },
    pickLink(page: Page, currentPath: string): Promise<string> {
      return collectLink(page, currentPath, publishedSlugs);
    },
  };
}

async function runControls(run: LimitsRun, harness: Harness): Promise<ControlRecord[]> {
  const controls: ControlRecord[] = [];
  const controlDefinitions: readonly [string, string, () => Promise<ControlOutcome>][] = [
    [REQUIRED_CONTROL_IDS[0], 'Decoded snapshot-byte cap', () => controlDecodedByteCap(harness, 'snapshot')],
    [REQUIRED_CONTROL_IDS[1], 'Decoded WASM-byte cap', () => controlDecodedByteCap(harness, 'wasm')],
    [REQUIRED_CONTROL_IDS[2], 'Worker startup deadline', () => controlStartupDeadline(harness)],
    [REQUIRED_CONTROL_IDS[3], 'Query deadline', () => controlQueryDeadline(harness)],
    [REQUIRED_CONTROL_IDS[4], 'Page-size clamp', () => controlPageSizeClamp(harness)],
    [REQUIRED_CONTROL_IDS[5], 'Rendering policy', () => controlRenderingPolicy(harness)],
    [REQUIRED_CONTROL_IDS[6], 'Pending request bound', () => controlPendingBound(harness)],
  ];
  for (const [id, name, body] of controlDefinitions) {
    run.phase = `control:${id}`;
    const control = await runControl(id, name, body);
    controls.push(control);
    run.report.controls = controls;
    assertLimitsIdentityStable(run.expectedIdentity!, run.dist, `after ${id}`, 'state');
  }
  return controls;
}

async function runLimits(run: LimitsRun): Promise<void> {
  const { report } = run;
  const options = parseLimitsOptions(process.argv.slice(2));
  report.browser.engine = options.browser;
  report.browser.requestedDevice = options.device ?? null;

  run.phase = 'resolve-browser';
  // Dynamic import keeps unit tests of helper exports free of Playwright load overhead.
  const { devices, chromium } = await import('playwright');
  const browserSettings = resolveBenchmarkBrowser(options.browser, options.device, devices);
  report.browser.profile = browserSettings.report;

  run.phase = 'identify-candidate';
  const cliPath = identifyLimitsCandidate(run, options);

  run.phase = 'generate-corpus';
  const workspace = await generateLimitsCorpus(run);

  run.phase = 'build';
  const built = buildLimitsWorkload(run, cliPath, workspace);
  const dist = run.dist!;

  run.phase = 'serve';
  const site = await startSite(dist);
  run.site = site;
  report.instrument.sources[site.headers.source] = site.headers.sha256;

  run.phase = 'browser-launch';
  const browser = await chromium.launch(browserSettings.launchOptions);
  run.browser = browser;
  report.browser.version = browser.version();
  const harness = createHarness(site, browser, browserSettings, dist, built);
  assertLimitsIdentityStable(run.expectedIdentity!, dist, 'before readiness', 'state');

  run.phase = 'readiness';
  const readiness = await discoverReadiness(harness);
  harness.hubSlug = readiness.hubSlug;
  report.readiness = readiness;

  const controls = await runControls(run, harness);

  run.phase = 'client-bound-test';
  const clientBoundTest = runClientBoundTest();
  report.clientBoundTest = clientBoundTest;
  assertLimitsIdentityStable(run.expectedIdentity!, dist, 'after client-bound test', 'state');

  report.limitations = [];
  report.controls = controls.map((control) => ({
    ...control,
    observations: { ...control.observations, summary: summarizeControl(control) },
  }));
  run.phase = 'identity-finalization';
  assertLimitsIdentityStable(run.expectedIdentity!, dist, 'report finalization', 'full');
  run.exitCode = benchmarkExitCode(controls, clientBoundTest);
}

async function releaseLimitsResources(run: LimitsRun): Promise<void> {
  const roots = run.workspace === undefined ? [] : [run.workspace];
  try {
    await run.browser?.close();
  } catch (error) {
    recordLimitsFailure(run.report, 'browser-close', error, roots);
    run.exitCode = 1;
  }
  try {
    await run.site?.close();
  } catch (error) {
    recordLimitsFailure(run.report, 'site-close', error, roots);
    run.exitCode = 1;
  }
  if (run.workspace !== undefined) {
    try {
      rmSync(run.workspace, { recursive: true, force: true });
    } catch (error) {
      recordLimitsFailure(run.report, 'workspace-cleanup', error, [run.workspace]);
      run.exitCode = 1;
    }
  }
}

async function main(): Promise<number> {
  const started = Date.now();
  const reportDirectory = benchmarkReportDirectory(ROOT);
  mkdirSync(reportDirectory, { recursive: true });
  const reportPath = join(reportDirectory, `benchmark-limits-${Date.now()}.json`);
  const run: LimitsRun = {
    report: createLimitsReportSkeleton(),
    phase: 'parse',
    exitCode: 1,
    identityFailureRecorded: false,
    workspace: undefined,
    dist: undefined,
    site: undefined,
    browser: undefined,
    expectedIdentity: undefined,
  };
  try {
    await runLimits(run);
  } catch (error) {
    if (error instanceof BenchmarkIdentityDriftError) run.identityFailureRecorded = true;
    const roots = run.workspace === undefined ? [] : [run.workspace];
    recordLimitsFailure(run.report, run.phase, error, roots);
    process.stderr.write(`benchmark: ${scrubBenchmarkFailure(error, roots)}\n`);
    run.exitCode = 1;
  } finally {
    await releaseLimitsResources(run);
    run.report.elapsedSeconds = Number(((Date.now() - started) / 1000).toFixed(2));
    try {
      if (!run.identityFailureRecorded && run.expectedIdentity !== undefined) {
        try {
          assertLimitsIdentityStable(run.expectedIdentity, undefined, 'report write', 'state');
        } catch (error) {
          run.identityFailureRecorded = true;
          recordLimitsFailure(run.report, 'identity-report-write', error);
          run.exitCode = 1;
        }
      }
      writeAndSummarizeLimitsReport(run.report, reportPath, run.workspace);
    } catch (error) {
      process.stderr.write(`benchmark: report write failed: ${scrubBenchmarkFailure(error)}\n`);
      run.exitCode = 1;
    }
  }
  return run.exitCode;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
