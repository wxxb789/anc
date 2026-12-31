import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { readFileSync, statSync, symlinkSync, utimesSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertExactEventCount,
  assertExactSampleCount,
  assertExactlyOneControl,
  fieldLengthDistribution,
} from '../scripts/benchmark-stats.ts';
import { assertCandidateIdentityStable, candidateIdentity } from '../scripts/benchmark-candidate.ts';
import { candidatePackageContext, runtimeDependencyClosure } from '../scripts/benchmark-package.ts';
import {
  compareGraphSelection,
  compareRenderedPreview,
  compareRenderedSelection,
  graphOracleSelection,
  selectionEdges,
  tagIdentityFailure,
} from '../scripts/benchmark-oracle.ts';
import {
  collectResources,
  measuredEventFailure,
  openMeasuredPage,
  startHeapPolling,
} from '../scripts/benchmark-page.ts';
import { dependencyFiles, dependencyTransferReports } from '../scripts/benchmark-transfer.ts';
import { measuredReplyFailure, tagWalkPageBound } from '../scripts/benchmark-driver.ts';
import { recordResponseCompletion, startStaticServer } from '../scripts/benchmark-server.ts';
import {
  captureCleanupFailure,
  WorkloadMeasurementError,
  type WorkloadReport,
} from '../scripts/benchmark-workload-report.ts';
import { parseSnapshotOptions } from '../scripts/benchmark-snapshot.ts';
import { repositoryIdentity, type RepositoryIdentity } from '../scripts/benchmark-identity.ts';
import { GLOBAL_NODE_LIMIT } from '../src/lib/graph-selection.ts';
import { packTarball, writePackage } from './support/meta-benchmark.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const scratch = useScratch('anc-benchmark-snapshot-');
afterEach(() => vi.unstubAllEnvs());

function secondsFromNanoseconds(value: bigint): string {
  const text = value.toString().padStart(10, '0');
  return `${text.slice(0, -9)}.${text.slice(-9)}`;
}

function fakeRepositoryIdentity(): RepositoryIdentity {
  return {
    sha256: 'a'.repeat(64),
    files: 1,
    scope: 'test repository',
    method: 'test digest',
    gitHead: 'b'.repeat(40),
    worktreeDirty: false,
  };
}

/** A built site with the given `_headers` text. */
function makeDist(headers: string, files: Readonly<Record<string, string>>): string {
  const dist = scratch();
  writeTree(dist, { _headers: headers, ...files });
  return dist;
}

/** An installation root holding `node_modules/anc` with its CLI. */
function installCandidate(manifest: Record<string, unknown> = {}): {
  root: string;
  packageDirectory: string;
  cli: string;
} {
  const root = scratch();
  const packageDirectory = writePackage(
    join(root, 'node_modules', 'anc'),
    { name: 'anc', version: '0.1.0', ...manifest },
    { 'bin/anc.mjs': '#!/usr/bin/env node\n' },
  );
  return { root, packageDirectory, cli: join(packageDirectory, 'bin', 'anc.mjs') };
}

/** An installed dependency with one module, so a content change is visible in the digest. */
function installDependency(
  directory: string,
  name: string,
  extra: Record<string, unknown> = {},
  version = '1.0.0',
): string {
  return writePackage(directory, { name, version, ...extra }, { 'index.js': `export const id = '${name}@${version}';\n` });
}

describe('snapshot benchmark correctness guards', () => {
  it('rejects the whole requested size matrix when any token is invalid', () => {
    for (const value of ['100,bad,1000', '100,,1000', '100,1.5', '100,0', '100,-1']) {
      expect(() => parseSnapshotOptions(['--sizes', value])).toThrow(/sizes accepts only positive integers/);
    }
    expect(parseSnapshotOptions(['--sizes', '100,1000']).sizes).toEqual([100, 1000]);
  });

  it('fails when a required render-event series is short', () => {
    expect(() => assertExactEventCount('local graph render', 1, 2)).toThrow(/expected 2 events, observed 1/);
    expect(() => assertExactEventCount('local graph render', 2, 2)).not.toThrow();
  });

  const phases = { totalMs: 10, fetchMs: 4, digestMs: 1, wasmInitMs: 3, importMs: 2, wasmMemoryBytes: 8 * 1024 * 1024 };
  const timing = { operationMs: 2, sqlMs: 3 };

  it.each([
    ['a missing SQL time', { operationMs: 2, sqlMs: undefined, phases: null }, false, /non-finite sqlMs/],
    ['absent cold phases', { ...timing, phases: null }, true, /no complete phases/],
    ['a text phase value', { ...timing, phases: { ...phases, totalMs: '10' } }, true, /no complete phases/],
    ['an extra text field', { ...timing, phases: { ...phases, path: 'C:\\private\\snapshot.sqlite' } }, true, /no complete phases/],
  ])('fails closed on measured telemetry with %s', (_, telemetry, requirePhases, expected) => {
    const reply = { dispatchMs: 1, ...telemetry } as never;
    const event = { type: 'preview', ms: 1, ...telemetry } as never;
    expect(measuredReplyFailure('preview', reply, requirePhases)).toMatch(expected);
    expect(measuredEventFailure('preview', event, requirePhases)).toMatch(expected);
  });

  it('fails a short sample summary', () => {
    expect(() => assertExactSampleCount('preview SQL', 2, 3)).toThrow(/expected 3 successful samples, observed 2/);
  });

  it('requires exactly one local graph control, including the duplicate and absent branches', () => {
    expect(() => assertExactlyOneControl('local graph activation control', 0)).toThrow(/observed 0/);
    expect(() => assertExactlyOneControl('local graph activation control', 2)).toThrow(/observed 2/);
    expect(() => assertExactlyOneControl('local graph activation control', 1)).not.toThrow();
  });

  it('captures cleanup failures without replacing populated workload failures', async () => {
    const failures = [{ phase: 'driver', message: 'partial evidence' }];
    await captureCleanupFailure(failures, 'cleanup-browser', async () => {
      throw new Error('browser close failed');
    });
    expect(failures).toEqual([
      { phase: 'driver', message: 'partial evidence' },
      { phase: 'cleanup-browser', message: 'browser close failed' },
    ]);
  });

  it('records a server response only when finish or close fires', () => {
    const response = new EventEmitter();
    const completions: string[] = [];
    recordResponseCompletion(response as never, (completion) => completions.push(completion));

    expect(completions).toEqual([]);
    response.emit('finish');
    expect(completions).toEqual(['finished']);
    response.emit('close');
    expect(completions).toEqual(['finished']);
  });

  it('preserves populated workload evidence and its original failure', () => {
    const workload = {
      id: '100-sparse',
      fixture: { sha256: 'fixture' },
      build: { seconds: 1 },
      database: { file: 'site.sqlite' },
      failures: [{ phase: 'database', message: 'partial evidence' }],
    } as unknown as WorkloadReport;
    const cause = new Error('late setup failed');
    const failure = new WorkloadMeasurementError(workload, cause);

    expect(failure.workload).toBe(workload);
    expect(failure.originalError).toBe(cause);
    expect(failure.workload.fixture).toEqual({ sha256: 'fixture' });
    expect(failure.workload.build).toEqual({ seconds: 1 });
    expect(failure.workload.database).toEqual({ file: 'site.sqlite' });
    expect(failure.workload.failures).toEqual([
      { phase: 'database', message: 'partial evidence' },
      { phase: 'workload', message: 'late setup failed' },
    ]);
  });

  const rejecting = (message: string) => async () => Promise.reject(new Error(message));

  it.each([
    [
      'page',
      { evaluate: rejecting('page probe failed'), workers: () => [] },
      /probe page resource timing failed: page probe failed/,
    ],
    [
      'Worker',
      { evaluate: async () => [], workers: () => [{ evaluate: rejecting('worker probe failed') }] },
      /probe worker 1 resource timing failed: worker probe failed/,
    ],
  ])('fails closed when %s resource telemetry cannot be read', async (_, page, expected) => {
    await expect(collectResources(page as never, 'probe', [])).rejects.toThrow(expected);
  });

  const heapSample = async () => ({ metrics: [{ name: 'JSHeapUsedSize', value: 1234 }] });

  it.each([
    ['a failing CDP call', rejecting('metrics failed'), /Performance.getMetrics failed: metrics failed/],
    ['no samples', async () => ({ metrics: [] }), /returned 0 usable JSHeapUsedSize samples; need at least 2/],
    ['one sample', heapSample, /returned 1 usable JSHeapUsedSize samples; need at least 2/],
  ])('fails closed on heap polling with %s', async (_, send, expected) => {
    await expect(startHeapPolling({ send } as never).stop()).rejects.toThrow(expected);
  });

  it('reports the steady heap once polling has collected enough samples', async () => {
    const polling = startHeapPolling({ send: heapSample } as never);
    await new Promise((resolve) => setTimeout(resolve, 110));
    await expect(polling.stop()).resolves.toMatchObject({ steadyJsHeapBytes: 1234, arrayBufferObserved: false });
  });

  it('configures the page target before a measured navigation can occur', async () => {
    const calls: string[] = [];
    const session = {
      send: async (method: string, params: unknown) => {
        calls.push(`${method}:${JSON.stringify(params)}`);
      },
    };
    const page = { close: async () => calls.push('close') };
    const context = {
      newPage: async () => {
        calls.push('newPage');
        return page;
      },
      newCDPSession: async () => {
        calls.push('newCDPSession');
        return session;
      },
    } as never;
    await openMeasuredPage(context, 4);
    expect(calls).toEqual(['newPage', 'newCDPSession', 'Emulation.setCPUThrottlingRate:{"rate":4}']);
  });

  it('derives a tag walk bound from the planned member count', () => {
    expect(tagWalkPageBound(10_000, 50)).toBe(200);
    expect(tagWalkPageBound(51, 50)).toBe(2);
    expect(tagWalkPageBound(0, 50)).toBe(1);
  });

  it('rejects a graph with a missing directed edge even when its node set is valid', () => {
    const expected = {
      nodes: [
        { slug: 'alpha', title: 'Alpha', language: 'en' },
        { slug: 'beta', title: 'Beta', language: 'en' },
      ],
      edges: [{ from: 'alpha', to: 'beta' }],
      omitted: 0,
    };
    const mismatch = compareGraphSelection(
      { nodes: expected.nodes, edges: [], omitted: 0 },
      expected,
      'globalGraph',
    );
    expect(mismatch).toMatch(/edges differ/);
  });

  it('binds rendered preview, node identities, and directed edges to exact oracle values', () => {
    const preview = {
      title: 'Alpha (A)',
      excerpt: 'Exact excerpt',
      fragment: '#section',
      titleLanguage: 'en',
      excerptLanguage: 'en',
    };
    expect(compareRenderedPreview(preview, preview, 'preview')).toBeNull();
    expect(compareRenderedPreview({ ...preview, excerpt: 'Stale excerpt' }, preview, 'preview')).toMatch(
      /rendered preview differs/,
    );

    const expected = {
      nodes: [
        { slug: 'alpha', title: 'Alpha', language: 'en' },
        { slug: 'beta', title: 'Beta', language: 'en' },
      ],
      edges: [{ from: 'alpha', to: 'beta' }],
    };
    expect(compareRenderedSelection(expected, expected, 'graph')).toBeNull();
    expect(
      compareRenderedSelection(
        { nodes: expected.nodes, edges: [{ from: 'beta', to: 'alpha' }] },
        expected,
        'graph',
      ),
    ).toMatch(/rendered edges differ/);
    expect(
      compareRenderedSelection(
        { nodes: [{ ...expected.nodes[0]!, slug: 'wrong' }, expected.nodes[1]!], edges: expected.edges },
        expected,
        'graph',
      ),
    ).toMatch(/rendered nodes differ/);
    expect(tagIdentityFailure({ key: 'garden', label: 'Garden' }, { key: 'garden', label: 'Garden' }, 'tag')).toBeNull();
    expect(tagIdentityFailure({ key: 'garden', label: 'Stale' }, { key: 'garden', label: 'Garden' }, 'tag')).toMatch(
      /tag identity differs/,
    );
  });

  it('derives ranked nodes and directed induced edges from the shared graph contract', () => {
    const oracle = graphOracleSelection(
      [
        { id: 1, slug: 'center', title: 'Center', language: 'en' },
        { id: 2, slug: 'alpha', title: 'Alpha', language: 'en' },
        { id: 3, slug: 'beta', title: 'Beta', language: 'en' },
      ],
      [
        { from: 'center', to: 'alpha' },
        { from: 'beta', to: 'center' },
        { from: 'alpha', to: 'beta' },
      ],
      { scope: 'local', centerSlug: 'center' },
    );
    expect(oracle.center).toBe('center');
    expect(oracle.selection.nodes.map((node) => node.slug)).toEqual(['alpha', 'beta']);
    expect(oracle.selection.edges).toEqual([
      { from: 'alpha', to: 'beta' },
      { from: 'beta', to: 'center' },
      { from: 'center', to: 'alpha' },
    ]);
  });

  it('derives a filtered global graph with deterministic ranking and directed edges', () => {
    const oracle = graphOracleSelection(
      [
        { id: 1, slug: 'alpha', title: 'Alpha', language: 'en' },
        { id: 2, slug: 'beta', title: 'Zulu', language: 'en' },
        { id: 3, slug: 'gamma', title: 'Beta', language: 'en' },
        { id: 4, slug: 'excluded', title: 'Excluded', language: 'en' },
      ],
      [
        { from: 'alpha', to: 'alpha' },
        { from: 'alpha', to: 'beta' },
        { from: 'beta', to: 'alpha' },
        { from: 'gamma', to: 'alpha' },
        { from: 'excluded', to: 'alpha' },
      ],
      { scope: 'global', candidateSlugs: new Set(['alpha', 'beta', 'gamma']) },
    );

    expect(oracle.center).toBeNull();
    expect(oracle.selection.nodes.map((node) => node.slug)).toEqual(['alpha', 'gamma', 'beta']);
    expect(oracle.selection.edges).toEqual([
      { from: 'alpha', to: 'beta' },
      { from: 'beta', to: 'alpha' },
      { from: 'gamma', to: 'alpha' },
    ]);
    expect(oracle.selection.omitted).toBe(0);
  });

  it('truncates the global graph at the shared limit and reports omitted nodes', () => {
    const nodes = Array.from({ length: GLOBAL_NODE_LIMIT + 1 }, (_, index) => ({
      id: index + 1,
      slug: `node-${String(index).padStart(2, '0')}`,
      title: 'Same title',
      language: 'en',
    }));

    const oracle = graphOracleSelection(nodes, [], { scope: 'global' });
    expect(oracle.selection.nodes).toHaveLength(GLOBAL_NODE_LIMIT);
    expect(oracle.selection.nodes.at(-1)?.slug).toBe(`node-${GLOBAL_NODE_LIMIT - 1}`);
    expect(oracle.selection.edges).toEqual([]);
    expect(oracle.selection.omitted).toBe(1);
  });

  it('reads directed edges without reserved-word SQL aliases', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE nodes (id INTEGER PRIMARY KEY, slug TEXT NOT NULL);
        CREATE TABLE edges (source_id INTEGER NOT NULL, target_id INTEGER NOT NULL);
        INSERT INTO nodes (id, slug) VALUES (1, 'beta'), (2, 'alpha');
        INSERT INTO edges (source_id, target_id) VALUES (1, 2);
      `);
      expect(selectionEdges(db)).toEqual([{ from: 'beta', to: 'alpha' }]);
    } finally {
      db.close();
    }
  });

  it('records absent and empty values in material field-length distributions', () => {
    expect(fieldLengthDistribution(['title', '', '中文', null, undefined])).toMatchObject({
      n: 3,
      min: 0,
      max: 5,
      absent: 2,
      empty: 1,
    });
  });

  it('includes the unique main-thread snapshot client in the dependency set', () => {
    const worker = 'new Worker(new URL("./snapshot-worker-test.js", import.meta.url), { type: "module" });';
    const dist = scratch();
    writeTree(dist, {
      [`data/site.${'a'.repeat(64)}.sqlite`]: 'db',
      'wasm/sqlite-wasm.js': 'export default {};',
      [`wasm/sqlite3.${'b'.repeat(64)}.wasm`]: 'wasm',
      '_astro/snapshot-worker-test.js': 'self.onmessage = () => {};',
      '_astro/preload-test.js': 'export const preload = true;',
      '_astro/layout-test.js': `import "./preload-test.js"; ${worker}`,
      'notes/alpha/index.html': '<script type="module" src="/_astro/layout-test.js"></script>',
    });
    const entryHtml = join(dist, 'notes', 'alpha', 'index.html');

    expect(dependencyFiles(dist, entryHtml).map(({ kind, path }) => ({ kind, path }))).toContainEqual({
      kind: 'snapshot-client',
      path: '/_astro/layout-test.js',
    });
    expect(dependencyFiles(dist, entryHtml).map(({ kind, path }) => ({ kind, path }))).toContainEqual({
      kind: 'snapshot-client',
      path: '/_astro/preload-test.js',
    });
    writeFileSync(
      join(dist, '_astro', 'duplicate-client.js'),
      'new Worker(new URL("./snapshot-worker-test.js", import.meta.url));',
      'utf8',
    );
    expect(dependencyFiles(dist, entryHtml).filter((dependency) => dependency.kind === 'snapshot-client')).toHaveLength(2);
    writeFileSync(
      join(dist, '_astro', 'layout-test.js'),
      'import "./preload-test.js"; import "./duplicate-client.js"; new Worker(new URL("./snapshot-worker-test.js", import.meta.url));',
      'utf8',
    );
    expect(() => dependencyFiles(dist, entryHtml)).toThrow(/expected one snapshot client chunk, found 2/);
  });

  it('requires finished network and resource observations for runtime dependencies', () => {
    const dependency = {
      kind: 'snapshot-client' as const,
      path: '/_astro/client.js',
      file: 'client.js',
      decodedBytes: 100,
      gzipBytes: 70,
    };
    const aborted = {
      path: dependency.path,
      method: 'GET',
      status: 200,
      completion: 'aborted' as const,
      cacheControl: 'public, max-age=31536000, immutable',
      contentEncoding: 'gzip',
      contentLength: '70',
      bytesServed: null,
      startedAtMs: 0,
      endedAtMs: 1,
    };
    const finished = { ...aborted, completion: 'finished' as const, bytesServed: 70, endedAtMs: 2 };
    const resource = {
      source: 'page' as const,
      page: 'reading-page',
      path: dependency.path,
      encodedBodySize: 70,
      decodedBodySize: 100,
      transferSize: 120,
      duration: 1,
      responseStatus: 200,
      initiatorType: 'script',
    };

    const complete = dependencyTransferReports([dependency], [aborted, finished], [resource]);
    expect(complete.failures).toEqual([]);
    expect(complete.dependencies[0]).toMatchObject({ http: finished, requests: 2, cacheState: 'network' });

    const unusedGlue = {
      kind: 'wasm-glue' as const,
      path: '/wasm/sqlite3-opfs-async-proxy.js',
      file: 'sqlite3-opfs-async-proxy.js',
      decodedBytes: 10,
      gzipBytes: 8,
    };
    expect(dependencyTransferReports([unusedGlue], [], []).failures).toEqual([]);

    const incomplete = dependencyTransferReports([dependency], [aborted], []);
    expect(incomplete.dependencies[0]?.http).toBeNull();
    expect(incomplete.failures).toEqual([
      'snapshot-client /_astro/client.js has no finished HTTP 200 response',
      'snapshot-client /_astro/client.js has no cold browser resource-timing observation',
    ]);
  });

  it('binds packaged identity to runtime dependency bytes, versions, and a nearby tarball', () => {
    const { root, packageDirectory, cli } = installCandidate({
      dependencies: { 'runtime-dependency': '1.0.0' },
      optionalDependencies: { 'optional-dependency': '1.0.0' },
      devDependencies: { 'dev-dependency': '1.0.0' },
    });
    writeTree(packageDirectory, { 'src/pages/collections/[slug].astro': '<h1>literal path</h1>\n' });
    const install = (name: string, extra?: Record<string, unknown>) =>
      installDependency(join(root, 'node_modules', name), name, extra);
    const runtime = install('runtime-dependency', {
      dependencies: { 'transitive-dependency': '1.0.0' },
      peerDependencies: { 'peer-dependency': '1.0.0' },
    });
    const transitive = install('transitive-dependency');
    install('optional-dependency');
    const peer = install('peer-dependency');
    const dev = install('dev-dependency');
    writeTree(root, { 'package-lock.json': '{"lockfileVersion":3}\n' });
    const tarball = packTarball(packageDirectory, root, 'anc-0.1.0.tgz');

    const dependencyFile = join(runtime, 'index.js');
    utimesSync(dependencyFile, '1700000000.000000000', '1700000000.000000000');
    // The real checkout's identity, because the drift checks below re-read it.
    const candidate = candidateIdentity(cli, repositoryIdentity(process.cwd()));
    expect(candidatePackageContext(cli.replaceAll('\\', '/')).installedPackage).toEqual({ name: 'anc', version: '0.1.0' });
    expect(candidate.runtime.node).toBe(process.version);
    expect(candidate.runtime.packageManager).not.toBeNull();
    expect(candidate.lockfile?.basename).toBe('package-lock.json');
    expect(candidate.tarball).toMatchObject({
      basename: 'anc-0.1.0.tgz',
      bytes: readFileSync(tarball).byteLength,
      sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex'),
    });
    expect(candidate.tarball?.state.method).toMatch(/mtimeNs/);
    expect(candidate.runtimeDependencyTree?.stateSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(candidate.runtimeDependencyTree?.stateMethod).toMatch(/mtimeNs/);

    writeTree(root, { 'node_modules/.vite/deps/generated.js': 'derived cache\n' });
    writeTree(packageDirectory, {
      '.astro/content.d.ts': 'generated types\n',
      '.vite/deps/generated.js': 'package cache\n',
      'node_modules/.vite/deps/nested.js': 'nested cache\n',
    });
    const withCaches = candidateIdentity(cli, fakeRepositoryIdentity());
    expect(withCaches.runtimeDependencyTree).toEqual(candidate.runtimeDependencyTree);
    expect(withCaches.installedPackageTree).toEqual(candidate.installedPackageTree);

    const originalDependency = readFileSync(dependencyFile);
    const originalState = statSync(dependencyFile, { bigint: true });
    const restoreMtime = () =>
      utimesSync(dependencyFile, secondsFromNanoseconds(originalState.atimeNs), secondsFromNanoseconds(originalState.mtimeNs));
    const mutatedDependency = Buffer.from(originalDependency);
    mutatedDependency[0] = mutatedDependency[0] === 0x65 ? 0x45 : 0x65;
    const stable = (boundary: string, check: 'state' | 'full') => () =>
      assertCandidateIdentityStable(candidate, cli, boundary, check);
    try {
      writeFileSync(dependencyFile, mutatedDependency);
      expect(stable('dependency state check', 'state')).toThrow(/benchmark identity drift detected at dependency state check/);
      restoreMtime();
      expect(stable('same-size state check', 'state')).not.toThrow();
      expect(stable('same-size full check', 'full')).toThrow(/benchmark identity drift detected at same-size full check/);
    } finally {
      writeFileSync(dependencyFile, originalDependency);
      restoreMtime();
    }

    // Which packages the closure reaches is the closure's own property; its
    // wiring into the identity is the equality asserted here.
    const closure = () => runtimeDependencyClosure(packageDirectory, root);
    let previous = closure();
    expect(candidate.runtimeDependencyTree).toEqual(previous);
    expect(previous.files).toBe(8);
    writeTree(dev, { 'index.js': 'export const changed = true;\n' });
    expect(closure()).toEqual(previous);
    for (const [kind, directory] of [['peer', peer], ['direct', runtime], ['transitive', transitive]] as const) {
      writeTree(directory, { 'index.js': 'export const changed = true;\n' });
      const next = closure();
      expect(next.sha256, `a ${kind} dependency change was not seen`).not.toBe(previous.sha256);
      previous = next;
    }
  });

  it('keeps duplicate installed versions in the runtime closure', () => {
    const { root, packageDirectory } = installCandidate({
      dependencies: { 'duplicate-dependency': '1.0.0', 'nested-parent': '1.0.0' },
    });
    const parent = join(root, 'node_modules', 'nested-parent');
    const second = join(parent, 'node_modules', 'duplicate-dependency');
    installDependency(join(root, 'node_modules', 'duplicate-dependency'), 'duplicate-dependency');
    installDependency(parent, 'nested-parent', { dependencies: { 'duplicate-dependency': '2.0.0' } });
    installDependency(second, 'duplicate-dependency', {}, '2.0.0');

    const before = runtimeDependencyClosure(packageDirectory, root);
    expect(before.files).toBe(6);
    writeTree(second, { 'index.js': 'export const changed = true;\n' });
    expect(runtimeDependencyClosure(packageDirectory, root).sha256).not.toBe(before.sha256);
  });

  it('follows pnpm-style package symlinks while hashing the real package root once', () => {
    const { root, packageDirectory } = installCandidate({ dependencies: { 'runtime-dependency': '1.0.0' } });
    const virtual = (name: string) => join(root, 'node_modules', '.pnpm', `${name}@1.0.0`, 'node_modules', name);
    const runtime = installDependency(virtual('runtime-dependency'), 'runtime-dependency', {
      dependencies: { 'transitive-dependency': '1.0.0' },
    });
    const transitive = installDependency(virtual('transitive-dependency'), 'transitive-dependency');
    mkdirSync(join(runtime, 'node_modules'), { recursive: true });
    symlinkSync(runtime, join(root, 'node_modules', 'runtime-dependency'), 'junction');
    symlinkSync(transitive, join(runtime, 'node_modules', 'transitive-dependency'), 'junction');

    const before = runtimeDependencyClosure(packageDirectory, root);
    expect(before.files).toBe(4);
    writeTree(runtime, { '.cache/generated.js': 'cache\n' });
    expect(runtimeDependencyClosure(packageDirectory, root)).toEqual(before);
  });

  it('fails closed when a required runtime dependency is missing', () => {
    const { cli } = installCandidate({
      dependencies: { 'missing-runtime': '1.0.0' },
      optionalDependencies: { 'missing-optional': '1.0.0' },
      peerDependencies: { 'missing-peer': '1.0.0' },
    });

    // The closure is walked before the tarball lookup, so no archive is needed.
    expect(() => candidateIdentity(cli, fakeRepositoryIdentity())).toThrow(
      /required runtime dependency is missing: missing-runtime/,
    );
  });

  it('rejects unrelated or missing packaged tarballs instead of binding false provenance', () => {
    const { root, cli } = installCandidate();
    const tarball = join(root, 'anc-0.1.0.tgz');
    vi.stubEnv('ANC_BENCHMARK_TARBALL', tarball);

    writeFileSync(tarball, 'unrelated archive bytes\n', 'utf8');
    expect(() => candidateIdentity(cli, fakeRepositoryIdentity())).toThrow(/could not inspect candidate tarball/);
    rmSync(tarball);
    expect(() => candidateIdentity(cli, fakeRepositoryIdentity())).toThrow(/requires tarball anc-0\.1\.0\.tgz/);
  });
});

describe('snapshot benchmark static server', () => {
  const REVALIDATE = '/*\n  Cache-Control: public, max-age=0\n';

  it('serves identity, gzip, and revalidation responses with matching records', async () => {
    const body = 'static server transfer semantics\n'.repeat(64);
    const dist = makeDist(
      '/*\n  Cache-Control: public, max-age=0\n/asset.txt\n  Cache-Control: public, max-age=31536000, immutable\n',
      { 'asset.txt': body },
    );

    const server = await startStaticServer(dist);
    try {
      expect(server.headersSource).toBe('dist/_headers');
      const identity = await fetch(`${server.origin}/asset.txt`, { headers: { 'Accept-Encoding': 'identity' } });
      const etag = identity.headers.get('etag');
      expect(identity.status).toBe(200);
      expect(identity.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(identity.headers.get('content-encoding')).toBeNull();
      expect(identity.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
      expect(etag).toBeTruthy();
      expect(await identity.text()).toBe(body);

      const gzip = await new Promise<{ status: number; headers: typeof identity.headers; body: Buffer }>((resolve, reject) => {
        const pending = request(
          `${server.origin}/asset.txt`,
          { headers: { 'Accept-Encoding': 'gzip' } },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 0,
                headers: new Headers(response.headers as Record<string, string>),
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        pending.once('error', reject);
        pending.end();
      });
      expect(gzip.status).toBe(200);
      expect(gzip.headers.get('content-encoding')).toBe('gzip');
      expect(gzip.headers.get('vary')).toBe('Accept-Encoding');
      expect(gzip.headers.get('content-length')).toBe(String(gzip.body.length));
      expect(gunzipSync(gzip.body).toString('utf8')).toBe(body);

      const revalidated = await fetch(`${server.origin}/asset.txt`, { headers: { 'If-None-Match': etag! } });
      expect(revalidated.status).toBe(304);
      expect(await revalidated.text()).toBe('');

      const records = server.records.filter((record) => record.path === '/asset.txt');
      expect(records).toHaveLength(3);
      expect(records[0]).toMatchObject({
        status: 200,
        completion: 'finished',
        cacheControl: 'public, max-age=31536000, immutable',
        contentEncoding: null,
        contentLength: String(Buffer.byteLength(body)),
        bytesServed: Buffer.byteLength(body),
      });
      expect(records[1]).toMatchObject({
        status: 200,
        completion: 'finished',
        cacheControl: 'public, max-age=31536000, immutable',
        contentEncoding: 'gzip',
        contentLength: String(gzip.body.length),
        bytesServed: gzip.body.length,
      });
      expect(records[2]).toMatchObject({
        status: 304,
        completion: 'finished',
        cacheControl: 'public, max-age=31536000, immutable',
        contentEncoding: null,
        contentLength: null,
        bytesServed: 0,
      });
    } finally {
      await server.close();
    }
  });

  it('preserves request start/end offsets and routes listen errors to rejection', async () => {
    const dist = makeDist(REVALIDATE, { 'index.html': '<!doctype html><title>ok</title>\n' });

    const server = await startStaticServer(dist, { port: 0, responseDelayMs: 20 });
    try {
      const response = await fetch(`${server.origin}/`);
      expect(response.status).toBe(200);
      const record = server.records.find((entry) => entry.path === '/index.html');
      expect(record).toBeDefined();
      expect(record!.completion).toBe('finished');
      expect(record!.startedAtMs).toBeLessThanOrEqual(record!.endedAtMs);
      expect(record!.endedAtMs - record!.startedAtMs).toBeGreaterThanOrEqual(10);

      const port = Number(new URL(server.origin).port);
      await expect(startStaticServer(dist, { port })).rejects.toThrow(/EADDRINUSE|listen/);
    } finally {
      await server.close();
    }
  });

  it('records an aborted close separately when finish never fires', async () => {
    const dist = makeDist(REVALIDATE, { 'index.html': '<!doctype html><title>slow</title>\n' });

    const server = await startStaticServer(dist, { port: 0, responseDelayMs: 100 });
    try {
      const controller = new AbortController();
      const pending = fetch(`${server.origin}/`, { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 25));
      controller.abort();
      await expect(pending).rejects.toThrow(/abort|cancel|fetch/i);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const record = server.records.find((entry) => entry.path === '/index.html');
      expect(record).toBeDefined();
      expect(record!.completion).toBe('aborted');
      expect(record!.status).toBeNull();
      expect(record!.bytesServed).toBeNull();
      expect(record!.endedAtMs).toBeGreaterThanOrEqual(record!.startedAtMs);

      const retry = await fetch(`${server.origin}/`, { headers: { 'Accept-Encoding': 'identity' } });
      expect(await retry.text()).toContain('<title>slow</title>');
      const attempts = server.records.filter((entry) => entry.path === '/index.html');
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({ completion: 'finished', status: 200 });
      expect(attempts[1]!.bytesServed).toBe(Buffer.byteLength('<!doctype html><title>slow</title>\n'));
    } finally {
      await server.close();
    }
  });
});
