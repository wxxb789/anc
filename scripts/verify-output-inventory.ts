/**
 * Exact route inventory plus tightly-owned build namespaces for the final site.
 *
 * Notes publish as HTML routes only. Static package assets are byte-compared to
 * public/, Astro owns only flat hashed JS/CSS under _astro/, and Pagefind's
 * content-addressed members must be referenced by its own metadata. Everything
 * else is an unexpected publication surface and fails before copy-out.
 */

import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from '../src/lib/sqlite.ts';

import { loadArtifact } from '../src/lib/artifact-source.ts';
import { LLMS_PATH, agentNotePath, agentOutputEnabled } from '../src/lib/agent-output.ts';
import { noteRoute, WITHHELD_ROUTE } from '../src/lib/route-path.ts';
import {
  COLLECTIONS_SEGMENT,
  FIXED_ROUTES,
  TAGS_SEGMENT,
  collectionFacets,
  pageCount,
  pageRoute,
  tagFacets,
} from '../src/lib/routes.ts';
import { snapshotFileName } from '../src/lib/snapshot.ts';
import { readBuildBinding } from '../src/lib/snapshot-reader.ts';
import type { ContentArtifact } from '../src/lib/schema.ts';
import { BuildFailure } from './write-report.ts';
import { assertSnapshotRows } from '../src/lib/snapshot-contract.ts';
import { ASSET_DIRECTORY, imageExtension, parseAssetUrl, sniffImageFormat } from '../src/lib/media.ts';
import { isGzip, declaresWal, journalSidecar } from './snapshot-rows.ts';
import { readStagedWasm } from './copy-wasm.ts';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const PUBLIC = fileURLToPath(new URL('../public', import.meta.url));

const GENERATED_FILES = ['_redirects', 'robots.txt', 'rss.xml', 'sitemap.xml'] as const;
const PAGEFIND_RUNTIME = [
  'pagefind/pagefind-entry.json',
  'pagefind/pagefind-highlight.js',
  'pagefind/pagefind-worker.js',
  'pagefind/pagefind.js',
  'pagefind/pagefind-ui.css',
  'pagefind/pagefind-ui.js',
  'pagefind/pagefind-modular-ui.css',
  'pagefind/pagefind-modular-ui.js',
  'pagefind/pagefind-component-ui.css',
  'pagefind/pagefind-component-ui.js',
  'pagefind/wasm.unknown.pagefind',
] as const;

function posix(path: string): string {
  return path.split(sep).join('/');
}

function filesUnder(root: string): string[] {
  const files: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else files.push(path);
    }
  }
  return files.map((path) => posix(relative(root, path))).sort();
}

function htmlFile(route: string): string {
  if (route === '/') return 'index.html';
  if (route.startsWith('/') && route.endsWith('.html')) return route.slice(1);
  if (!route.startsWith('/') || !route.endsWith('/')) {
    throw new BuildFailure(
      'output-inventory-route-invalid',
      'output inventory could not derive one static route',
      'route has no static output shape: ' + JSON.stringify(route),
    );
  }
  return route.slice(1) + 'index.html';
}

function expectedHtml(artifact: ContentArtifact): Set<string> {
  const routes = new Set<string>([...FIXED_ROUTES, WITHHELD_ROUTE, '/404.html']);
  for (const entry of artifact.entries) routes.add(noteRoute(entry.slug));
  // Every corpus listing is bounded, so its continuations are exactly the routes
  // `pageRoute`/`pageCount` predict. Derived rather than read from `dist/`, which
  // is the point of the inventory: a page the build forgot to emit, or one it
  // emitted and nothing links, is a mismatch.
  const continuation = (base: string, total: number): void => {
    for (let page = 2; page <= pageCount(total); page += 1) routes.add(pageRoute(base, page));
  };
  for (const base of ['/', '/recent/']) continuation(base, artifact.entries.length);
  for (const facet of tagFacets(artifact.entries)) {
    const base = '/' + TAGS_SEGMENT + '/' + facet.key + '/';
    routes.add(base);
    continuation(base, facet.entries.length);
  }
  for (const facet of collectionFacets(artifact.entries)) {
    const base = '/' + COLLECTIONS_SEGMENT + '/' + facet.key + '/';
    routes.add(base);
    continuation(base, facet.entries.length);
  }
  return new Set([...routes].map(htmlFile));
}

/**
 * The opt-in agent-facing files, which exist exactly when the build opted in.
 *
 * Both directions matter and both are the generic loop's job: a missing member
 * is a build that lost a file, and an unexpected one is a stray `llms.txt` or a
 * Markdown copy of a note this build did not publish. Only
 * `artifact.entries` are named, so a `.md` for a withheld or excluded note is
 * never an expected member — it is an unexpected one, and the inventory fails.
 */
function agentOutputFiles(artifact: ContentArtifact): Set<string> {
  const files = new Set<string>([LLMS_PATH.slice(1)]);
  for (const entry of artifact.entries) files.add(agentNotePath(entry.slug).slice(1));
  return files;
}

function inflateIfGzip(bytes: Buffer): Buffer {
  return isGzip(bytes) ? gunzipSync(bytes) : bytes;
}

/**
 * The bound snapshot member, validated against its own filename and schema.
 *
 * An empty set when this build has no binding — a synthetic inventory fixture,
 * or a checkout that has not run the snapshot step. When a binding exists, the
 * exact digest-named file must be present: a misnamed or second `site.*.sqlite`
 * is an unexpected member, and a wrong digest or schema fails here rather than
 * after copy-out.
 */
function snapshotOutput(root: string, workspace?: string): Set<string> {
  const binding = readBuildBinding(workspace);
  if (binding === undefined) return new Set();

  const file = snapshotFileName(binding.digest);
  const path = join(root, ...file.split('/'));
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new BuildFailure(
      'output-inventory-snapshot-missing',
      'output inventory is missing its bound snapshot',
      file,
    );
  }

  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== binding.digest) {
    throw new BuildFailure(
      'output-inventory-snapshot-digest',
      'output inventory snapshot digest does not match its bound URL',
      file + ': expected ' + binding.digest + ', got ' + digest,
    );
  }

  // The accepted artifact is one rollback-journal file, and opening is not a
  // read-only operation when SQLite believes it has journal work to do: a
  // `-wal` sibling makes the driver recover, which fails on the read-only
  // connection and — measured — creates a `-shm` file inside the directory
  // being inspected. Refusing before the open is what keeps "scan the
  // immutable artifact" a statement about bytes rather than about the driver's
  // side effects. The enumerator's own WAL refusal covers the scanners; this
  // covers inventory, which reads the same bytes directly.
  if (declaresWal(bytes)) {
    throw new BuildFailure(
      'output-inventory-snapshot-format',
      'output inventory snapshot is not in the accepted rollback-journal format',
      file + ': WAL header',
    );
  }
  const sidecar = journalSidecar(path);
  if (sidecar !== undefined) {
    throw new BuildFailure(
      'output-inventory-snapshot-format',
      'output inventory snapshot carries a journal sidecar, which the accepted artifact does not',
      file + ': found ' + file.split('/').at(-1) + sidecar,
    );
  }

  let database: DatabaseSync;
  try {
    database = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    throw new BuildFailure(
      'output-inventory-snapshot-unreadable',
      'output inventory could not open its snapshot',
      file + ': ' + (error instanceof Error ? error.message : String(error)),
    );
  }
  try {
    assertSnapshotRows(
      (sql) => database.prepare(sql).all() as Record<string, unknown>[],
    );
  } catch (error) {
    throw new BuildFailure(
      'output-inventory-snapshot-schema',
      'output inventory snapshot does not carry the accepted schema',
      file + ': ' + (error instanceof Error ? error.message : String(error)),
    );
  } finally {
    database.close();
  }
  return new Set([file]);
}

/**
 * The image assets the artifact declares, validated against their own bytes.
 *
 * **Exactness in both directions.** The returned set is what the generic loop
 * accepts, so an asset file the artifact does not declare is an unexpected member
 * — a stale file, a second copy, or something a future step wrote — and a declared
 * file that is absent is a missing one. That is the difference between owning the
 * namespace and allowing a directory: a blanket `/_assets/` rule would pass any
 * bytes a build step dropped there.
 *
 * Each file is checked against the two things its URL claims: the digest prefix is
 * the SHA-256 of the **emitted** bytes (Goal 0011 may have replaced the source with
 * a WebP candidate), and the extension is the format those bytes actually are.
 * A static host infers `Content-Type` from the extension, so a URL that disagrees
 * with its own bytes would be served as the wrong type by every host that trusts
 * the name — which is all of them.
 *
 * Nothing here reads the content directory or a source filename: a published asset
 * is identified by its digest, and that is all this gate is given.
 */
function assetOutput(root: string, artifact: ContentArtifact): Set<string> {
  const expected = new Set<string>();
  for (const { url } of artifact.assets ?? []) {
    const parsed = parseAssetUrl(url);
    if (parsed === undefined) {
      throw new BuildFailure(
        'output-inventory-asset-invalid',
        'output inventory found an asset URL it cannot parse',
        url,
      );
    }
    const file = `${ASSET_DIRECTORY}/${parsed.digest}-${parsed.fileName}`;
    const path = join(root, ...file.split('/'));
    let bytes: Buffer;
    try {
      if (!lstatSync(path).isFile()) throw new Error('not a regular file');
      bytes = readFileSync(path);
    } catch (error) {
      throw new BuildFailure(
        'output-inventory-asset-missing',
        'output inventory is missing a declared image asset',
        `${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== parsed.digest) {
      throw new BuildFailure(
        'output-inventory-asset-digest',
        'an output image asset does not hash to the digest its URL names',
        `${file}: expected ${parsed.digest}, got ${digest}`,
      );
    }
    const format = sniffImageFormat(bytes);
    const extension = parsed.fileName.slice(parsed.fileName.lastIndexOf('.'));
    if (format === undefined || imageExtension(format) !== extension) {
      throw new BuildFailure(
        'output-inventory-asset-format',
        'an output image asset is not the format its URL extension names',
        `${file}: detected ${format ?? 'no supported image format'}, URL extension ${extension}`,
      );
    }
    expected.add(file);
  }
  return expected;
}

/**
 * The bound SQLite WASM member, validated against its own filename.
 *
 * An empty set when this build staged no WASM (synthetic inventories without a
 * browser runtime). When a binding exists, exactly the digest-named member must
 * be present; a second `sqlite3*.wasm` is unexpected.
 */
function wasmOutput(root: string, workspace?: string): Set<string> {
  const binding = readStagedWasm(workspace);
  if (binding === undefined) return new Set();
  for (const member of binding.members) {
    const path = join(root, ...member.split('/'));
    if (member.endsWith('.wasm')) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        throw new BuildFailure('output-inventory-wasm-missing', 'output inventory is missing a bound wasm member', member);
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== binding.digest) {
        throw new BuildFailure(
          'output-inventory-wasm-digest',
          'output inventory wasm digest does not match its bound URL',
          member + ': expected ' + binding.digest + ', got ' + digest,
        );
      }
    } else if (!statSync(path).isFile()) {
      throw new BuildFailure('output-inventory-wasm-missing', 'output inventory is missing a bound wasm member', member);
    }
  }
  return new Set(binding.members);
}

function pagefindFiles(root: string, actual: readonly string[]): Set<string> {
  // These are Pagefind's fixed runtime distribution. Content-addressed members
  // are added only from pagefind-entry.json and the gzip metadata it names.
  const allowed = new Set<string>(PAGEFIND_RUNTIME);
  const entryPath = join(root, 'pagefind', 'pagefind-entry.json');
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(entryPath, 'utf8'));
  } catch (error) {
    throw new BuildFailure(
      'output-inventory-pagefind-unreadable',
      'output inventory could not read the Pagefind manifest',
      error instanceof Error ? error.stack ?? error.message : String(error),
    );
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BuildFailure(
      'output-inventory-pagefind-invalid',
      'output inventory found an invalid Pagefind manifest',
      'pagefind-entry.json is not an object',
    );
  }
  const languagesValue = (value as Record<string, unknown>)['languages'];
  if (languagesValue === null || typeof languagesValue !== 'object' || Array.isArray(languagesValue) ||
      Object.keys(languagesValue).length === 0) {
    throw new BuildFailure(
      'output-inventory-pagefind-invalid',
      'output inventory found an invalid Pagefind manifest',
      'pagefind-entry.json languages must be a non-empty object',
    );
  }

  const metadata: Buffer[] = [];
  for (const [name, member] of Object.entries(languagesValue)) {
    if (member === null || typeof member !== 'object' || Array.isArray(member)) {
      throw new BuildFailure(
        'output-inventory-pagefind-invalid',
        'output inventory found an invalid Pagefind manifest',
        'invalid Pagefind language member: ' + JSON.stringify(name),
      );
    }
    const language = member as Record<string, unknown>;
    const wasm = language['wasm'];
    if (typeof language['hash'] !== 'string' || !/^[A-Za-z0-9_-]+$/.test(language['hash']) ||
        (wasm !== null && (typeof wasm !== 'string' || !/^[A-Za-z0-9_-]+$/.test(wasm)))) {
      throw new BuildFailure(
        'output-inventory-pagefind-invalid',
        'output inventory found an invalid Pagefind manifest',
        'invalid Pagefind language references: ' + JSON.stringify(name),
      );
    }
    const meta = 'pagefind/pagefind.' + language['hash'] + '.pf_meta';
    allowed.add(meta);
    // null is Pagefind's declaration that this language uses the fixed
    // wasm.unknown.pagefind runtime already in PAGEFIND_RUNTIME.
    if (typeof wasm === 'string') allowed.add('pagefind/wasm.' + wasm + '.pagefind');
    try {
      metadata.push(inflateIfGzip(readFileSync(join(root, ...meta.split('/')))));
    } catch (error) {
      throw new BuildFailure(
        'output-inventory-pagefind-unreadable',
        'output inventory could not read Pagefind metadata',
        meta + ': ' + (error instanceof Error ? error.stack ?? error.message : String(error)),
      );
    }
  }

  for (const file of actual) {
    const match = /^pagefind\/(?:fragment|index)\/([A-Za-z0-9_-]+)\.(?:pf_fragment|pf_index)$/.exec(file);
    if (match === null) continue;
    const reference = Buffer.from(match[1]!);
    if (metadata.some((bytes) => bytes.includes(reference))) allowed.add(file);
  }
  return allowed;
}

/** Options a caller already knows, rather than reading from the build environment. */
export interface InventoryOptions {
  /** Whether the build opted into `/llms.txt` and `/notes/<slug>.md`; defaults to the environment switch. */
  readonly agentOutput?: boolean;
}

/** Assert every final file belongs to one public route or one generated namespace. */
export function assertOutputInventory(
  root: string,
  artifact: ContentArtifact,
  workspace?: string,
  options: InventoryOptions = {},
): number {
  let actual: string[];
  try {
    actual = filesUnder(root);
  } catch (error) {
    throw new BuildFailure(
      'output-inventory-unreadable',
      'output inventory could not be read',
      error instanceof Error ? error.stack ?? error.message : String(error),
    );
  }

  let staticPublic: string[];
  try {
    const generatedFiles = new Set<string>(GENERATED_FILES);
    staticPublic = filesUnder(PUBLIC).filter((file) => !generatedFiles.has(file));
    if (staticPublic.length === 0) throw new Error('package public assets are empty');
    for (const file of staticPublic) {
      if (!lstatSync(join(PUBLIC, ...file.split('/'))).isFile()) {
        throw new Error('package public member is not a regular file: ' + file);
      }
    }
  } catch (error) {
    throw new BuildFailure(
      'output-inventory-source-unreadable',
      'output inventory could not read package public assets',
      error instanceof Error ? error.stack ?? error.message : String(error),
    );
  }

  const html = expectedHtml(artifact);
  const agentOutput = options.agentOutput ?? agentOutputEnabled();
  const exact = new Set<string>([
    ...html,
    ...staticPublic,
    ...GENERATED_FILES,
    ...PAGEFIND_RUNTIME,
    ...(agentOutput ? agentOutputFiles(artifact) : []),
    ...snapshotOutput(root, workspace),
    ...wasmOutput(root, workspace),
    ...assetOutput(root, artifact),
  ]);
  const pagefind = pagefindFiles(root, actual);
  const unexpected: string[] = [];
  const altered: string[] = [];

  for (const file of actual) {
    const path = join(root, ...file.split('/'));
    if (!lstatSync(path).isFile()) {
      unexpected.push(file);
      continue;
    }
    if (exact.has(file) || pagefind.has(file) || /^_astro\/[A-Za-z0-9._-]*[.-][A-Za-z0-9_-]{8,}\.(?:css|js)$/.test(file)) continue;
    unexpected.push(file);
  }

  for (const file of staticPublic) {
    if (!actual.includes(file)) continue;
    const built = readFileSync(join(root, ...file.split('/')));
    const source = readFileSync(join(PUBLIC, ...file.split('/')));
    if (!built.equals(source)) altered.push(file);
  }

  const expected = new Set([...exact, ...pagefind]);
  const actualSet = new Set(actual);
  const missing = [...expected].filter((file) => !actualSet.has(file));
  const uniqueMissing = [...new Set(missing)].sort();
  if (unexpected.length > 0 || uniqueMissing.length > 0 || altered.length > 0) {
    throw new BuildFailure(
      'output-inventory-mismatch',
      'output inventory mismatch: ' + unexpected.length + ' unexpected, ' + uniqueMissing.length +
        ' missing, ' + altered.length + ' altered',
      JSON.stringify({ unexpected: unexpected.sort(), missing: uniqueMissing, altered: altered.sort() }),
    );
  }
  return actual.length;
}

/**
 * This repository's own build may print private detail. The packaged binary
 * imports only assertOutputInventory and routes its BuildFailure message to the
 * public stream while the detail goes to the private build report.
 */
function main(): number {
  try {
    console.log('output inventory ok: ' + assertOutputInventory(DIST, loadArtifact()) + ' files');
    return 0;
  } catch (error) {
    console.error(error instanceof BuildFailure ? error.detail : error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main());
