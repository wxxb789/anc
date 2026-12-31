import { createHash } from 'node:crypto';
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { beforeAll, test } from 'vitest';

import { loadArtifact } from '../src/lib/artifact-source.ts';
import type { ContentArtifact } from '../src/lib/schema.ts';
import { ASSET_DIRECTORY } from '../src/lib/media.ts';
import { PNG_UNICODE, NOT_AN_IMAGE, JPEG, GIF_ANIMATED, AVIF } from './support/media.ts';
import { readBuildBinding, snapshotWorkspace } from '../src/lib/snapshot-reader.ts';
import { snapshotFileName, snapshotRoute } from '../src/lib/snapshot.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { copySnapshotToOutput } from '../scripts/copy-snapshot.ts';
import { readStagedWasm } from '../scripts/copy-wasm.ts';
import { assertOutputInventory } from '../scripts/verify-output-inventory.ts';
import { expectBuildFailure, ROOT } from './support/cli.ts';
import { filesUnder } from './support/fs-tree.ts';
import { useScratch } from './support/scratch.ts';
import { stageBindings, snapshotPath } from './support/snapshot.ts';

const DIST = join(ROOT, 'dist');
const ARTIFACT = loadArtifact();

const scratch = useScratch('output-inventory-');
const fileScratch = useScratch('output-inventory-shared-', 'all');

/** The `BuildFailure` the inventory refused `root` with. */
function refused(root: string, { artifact = ARTIFACT, workspace }: { artifact?: ContentArtifact; workspace?: string } = {}) {
  return expectBuildFailure(
    () => assertOutputInventory(root, artifact, workspace),
    'expected output inventory to fail',
  );
}

function mismatch(root: string) {
  const error = refused(root);
  assert.equal(error.code, 'output-inventory-mismatch');
  return error;
}

/** Flip one byte away from the file's start, so the digest is what changed. */
function flipByte(path: string): void {
  const bytes = readFileSync(path);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  writeFileSync(path, bytes);
}

/**
 * One copy of `dist/` for the whole file. `mutated` changes members of it for
 * one case and puts every one back, so no case pays for a fresh copy.
 */
let shared = '';
beforeAll(() => {
  shared = fileScratch();
  cpSync(DIST, shared, { recursive: true });
});

/** Run `body` over the shared copy with each member written (bytes) or removed (null). */
function mutated(members: Readonly<Record<string, Uint8Array | string | null>>, body: (root: string) => void): void {
  const originals = Object.keys(members).map((member) => {
    const path = join(shared, ...member.split('/'));
    return [path, existsSync(path) ? readFileSync(path) : null] as const;
  });
  // The first directory a new member creates, so the whole chain is removed again.
  const created: string[] = [];
  try {
    for (const [member, bytes] of Object.entries(members)) {
      const path = join(shared, ...member.split('/'));
      if (bytes === null) {
        rmSync(path);
        continue;
      }
      const made = mkdirSync(dirname(path), { recursive: true });
      if (made !== undefined) created.push(made);
      writeFileSync(path, bytes);
    }
    body(shared);
  } finally {
    for (const directory of created) rmSync(directory, { recursive: true, force: true });
    for (const [path, bytes] of originals) {
      if (bytes === null) rmSync(path, { force: true });
      else writeFileSync(path, bytes);
    }
  }
}

function flipped(member: string): Buffer {
  const bytes = Buffer.from(readFileSync(join(shared, ...member.split('/'))));
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  return bytes;
}

/** Every file under a root with its byte size, for artifact-unchanged checks. */
function fileTree(root: string): string[] {
  return filesUnder(root).map((name) => `${name} ${statSync(join(root, name)).size}`);
}

/**
 * A dist copy whose root is deep enough that SQLite refuses to open the member.
 *
 * The inventory's unreadable branch wraps the driver open, and measured,
 * `node:sqlite` does not reach it for non-database bytes: the constructor
 * returns lazily and the first `PRAGMA` raises "file is not a database", which
 * the inventory reports as the refused-schema code. A member path past
 * SQLite's own pathname cap is a driver-level open failure a readable file
 * tree can produce while `readFileSync` still reads the same path.
 */
function copyDistDeep(): string {
  const base = scratch();
  const segments: string[] = [];
  // Comfortably past SQLite's 512-byte cap and comfortably under the host's
  // PATH_MAX; the probe pattern only needs the same shape as the bound member.
  while (join(base, ...segments, ...snapshotFileName('0'.repeat(64)).split('/')).length <= 1024) {
    segments.push('d'.repeat(200));
  }
  const root = join(base, ...segments);
  mkdirSync(root, { recursive: true });
  cpSync(DIST, root, { recursive: true });
  return root;
}

/** A published asset's bytes, its digest, and the URL they name. */
const ASSET_BYTES = Buffer.from(PNG_UNICODE);
const ASSET_DIGEST = createHash('sha256').update(ASSET_BYTES).digest('hex');
const ASSET_NAME = `${ASSET_DIGEST}-chart.png`;
const ASSET_URL = `/_assets/${ASSET_NAME}`;

/**
 * The real artifact plus exactly one declared image.
 *
 * The asset list is *replaced*, not merged: `pnpm run build:fixture` runs this
 * file against a corpus that declares its own images, and a merged list would
 * make these rows measure the ambient fixture instead of the one asset each row
 * is about.
 */
const WITH_ASSET: ContentArtifact = { ...ARTIFACT, assets: [{ url: ASSET_URL }] };

/**
 * Run `body` with `_assets/` holding exactly `files`. The built output may carry
 * the fixture corpus's images under `build:fixture`; they are moved aside because
 * an undeclared file in the namespace is deliberately an unexpected member.
 */
function withAssets(files: Readonly<Record<string, Uint8Array>>, body: (root: string) => void): void {
  const namespace = join(shared, ASSET_DIRECTORY);
  const aside = join(fileScratch(), 'assets');
  const existed = existsSync(namespace);
  if (existed) cpSync(namespace, aside, { recursive: true });
  try {
    rmSync(namespace, { recursive: true, force: true });
    mkdirSync(namespace, { recursive: true });
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(namespace, name), bytes);
    body(shared);
  } finally {
    rmSync(namespace, { recursive: true, force: true });
    if (existed) cpSync(aside, namespace, { recursive: true });
  }
}

test('a declared image asset is exactly the inventory the artifact describes', () => {
  // The namespace is *owned*, not allowed: the declared file must be present and
  // must hash to the digest its URL names, and the count returned covers it.
  withAssets({ [ASSET_NAME]: ASSET_BYTES }, (root) => {
    assert.ok(assertOutputInventory(root, WITH_ASSET) > 0);
    assert.ok(existsSync(join(root, ASSET_DIRECTORY, ASSET_NAME)), 'the inventory accepted a build without the declared asset');
  });

  const gifName = `${ASSET_DIGEST}-chart.gif`;
  const cases: { what: string; files: Record<string, Uint8Array>; artifact: ContentArtifact; code: string; detail?: RegExp }[] = [
    // Absent: the build declared it, so it has its own code, not a generic mismatch.
    { what: 'absent', files: {}, artifact: WITH_ASSET, code: 'output-inventory-asset-missing', detail: new RegExp(ASSET_NAME) },
    // Altered bytes: a static host would cache the wrong image under an immutable name.
    {
      what: 'altered',
      files: { [ASSET_NAME]: Buffer.concat([ASSET_BYTES, Buffer.from('x')]) },
      artifact: WITH_ASSET,
      code: 'output-inventory-asset-digest',
    },
    // The right digest under the wrong extension would be served as the wrong content type.
    {
      what: 'a PNG under .gif',
      files: { [gifName]: ASSET_BYTES },
      artifact: { ...ARTIFACT, assets: [{ url: `/_assets/${gifName}` }] },
      code: 'output-inventory-asset-format',
    },
    // An undeclared file in the namespace is an unexpected member.
    {
      what: 'an undeclared file',
      files: { [ASSET_NAME]: ASSET_BYTES, [`${'f'.repeat(64)}-stray.png`]: NOT_AN_IMAGE },
      artifact: WITH_ASSET,
      code: 'output-inventory-mismatch',
      detail: /stray\.png/,
    },
  ];
  for (const { what, files, artifact, code, detail } of cases) {
    withAssets(files, (root) => {
      const error = refused(root, { artifact });
      assert.equal(error.code, code, what);
      assert.ok(!error.message.includes('stray'), 'the public message named the unexpected file');
      if (detail !== undefined) assert.match(error.detail, detail, `${what}: the detail does not name the file`);
    });
  }
});

test('asset URLs with reserved characters name one file each and the inventory agrees', () => {
  // The producer percent-encodes the name in the URL while the staged and
  // emitted file keeps the raw bytes. The inventory is the step that has to undo
  // exactly one layer: a URL that stopped at `#` or `?`, or a decoded name that
  // did not match the file, would be refused here.
  const rows = [
    { bytes: PNG_UNICODE, raw: 'chart#one.png', encoded: 'chart%23one.png' },
    { bytes: JPEG, raw: 'amp&one.jpg', encoded: 'amp%26one.jpg' },
    { bytes: GIF_ANIMATED, raw: 'query?one.gif', encoded: 'query%3Fone.gif' },
    { bytes: AVIF, raw: 'percent%one.avif', encoded: 'percent%25one.avif' },
  ]
    // NTFS cannot create a name containing `?`; the ubuntu run keeps that row.
    .filter((row) => process.platform !== 'win32' || !row.raw.includes('?'))
    .map((row) => ({ ...row, digest: createHash('sha256').update(row.bytes).digest('hex') }));

  withAssets(Object.fromEntries(rows.map((row) => [`${row.digest}-${row.raw}`, row.bytes])), (root) => {
    const urls = rows.map((row) => {
      const url = `/_assets/${row.digest}-${row.encoded}`;
      const asUrl = new URL(url, 'https://example.test');
      assert.equal(asUrl.hash, '', `${row.raw}: the published URL carries a fragment`);
      assert.equal(asUrl.search, '', `${row.raw}: the published URL carries a query`);
      assert.equal(
        decodeURIComponent(asUrl.pathname),
        `/_assets/${row.digest}-${row.raw}`,
        `${row.raw}: the URL does not decode to the emitted name`,
      );
      return url;
    });

    assert.ok(
      assertOutputInventory(root, { ...ARTIFACT, assets: urls.sort().map((url) => ({ url })) }) > 0,
      'the inventory accepted nothing',
    );

    // A raw `#` spelling is a different URL (the rest is a fragment) and names no canonical asset.
    const raw = { ...ARTIFACT, assets: [{ url: `/_assets/${rows[0]!.digest}-chart#one.png` }] };
    assert.equal(refused(root, { artifact: raw }).code, 'output-inventory-asset-invalid');
  });
});

/**
 * Each planted member must be refused by count publicly and by name privately.
 *
 * The private-file rows are goal 0006's exact-output list: the hash-shaped map
 * proves the `.map` refusal is not just a shape rejection, and the root-level
 * `binding.json`, `content.json` and `content-report.json` prove the private
 * build surfaces never count as output members.
 */
const UNEXPECTED_MEMBERS: readonly string[] = [
  'surprise/index.html',
  'private-attachment.pdf',
  '_astro/unhashed.js',
  '_astro/nested/leak.js',
  'pagefind/fragment/zzq_unreferenced.pf_fragment',
  'wasm/sqlite3.unexpected.wasm',
  '_astro/unhashed.map',
  '_astro/app.0123456789abcdef.map',
  'content.json',
  'binding.json',
  'content-report.json',
];

test('unexpected routes, assets, namespaces, and private build files fail by count only', () => {
  for (const member of UNEXPECTED_MEMBERS) {
    mutated({ [member]: 'unreviewed bytes' }, (root) => {
      const error = mismatch(root);
      assert.match(error.message, /1 unexpected, 0 missing, 0 altered/, member);
      assert.ok(!error.message.includes(member), 'public inventory message disclosed a path');
      assert.ok(error.detail.includes(member), 'private inventory detail omitted the unexpected path');
    });
  }
});

/**
 * Journal siblings of the bound snapshot are refused by name before the driver
 * opens the database: measured before that check existed, a `-wal` sibling made
 * the read-only open recover, fail, and leave a generated `-shm` file inside the
 * inspected directory. (The WAL header inside the database itself is held by
 * `tests/database-residue.test.ts` and `tests/secret-scan-database.test.ts`.)
 */
test('a snapshot journal sidecar is refused without touching the artifact', () => {
  const snapshotName = basename(snapshotPath(shared));
  const snapshotFile = join(shared, 'data', snapshotName);
  const snapshotBytes = readFileSync(snapshotFile);
  const membersBefore = readdirSync(join(shared, 'data'));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    mutated({ [`data/${snapshotName}${suffix}`]: 'journal bytes' }, (root) => {
      const error = refused(root);
      assert.equal(error.code, 'output-inventory-snapshot-format', `a ${suffix} sidecar`);
      assert.ok(!error.message.includes(snapshotName), 'public inventory message disclosed the snapshot name');
      assert.ok(error.detail.includes(snapshotName + suffix), 'private inventory detail omitted the sidecar name');
      assert.deepEqual(
        readdirSync(join(root, 'data')).sort(),
        [...membersBefore, snapshotName + suffix].sort(),
        'the refusal generated or removed a file in the artifact directory',
      );
      assert.ok(snapshotBytes.equals(readFileSync(snapshotFile)), 'the refusal changed the snapshot bytes');
    });
  }
});

test('Pagefind manifest failures are distinct and a null WASM uses its fixed fallback', () => {
  interface Entry {
    languages: Record<string, { hash: string; wasm?: string | null; page_count: number }>;
  }
  const manifest = 'pagefind/pagefind-entry.json';
  const edited = (edit: (entry: Entry) => void): string => {
    const entry = JSON.parse(readFileSync(join(shared, ...manifest.split('/')), 'utf8')) as Entry;
    edit(entry);
    return JSON.stringify(entry);
  };
  const first = (entry: Entry) => Object.values(entry.languages)[0]!;

  mutated({ [manifest]: '{' }, (root) => {
    const error = refused(root);
    assert.equal(error.code, 'output-inventory-pagefind-unreadable');
    assert.ok(!error.message.includes('pagefind-entry.json'));
  });
  const invalid = [
    '{"languages":[]}',
    edited((entry) => {
      delete first(entry).wasm;
    }),
  ];
  for (const text of invalid) {
    mutated({ [manifest]: text }, (root) => assert.equal(refused(root).code, 'output-inventory-pagefind-invalid'));
  }
  const fallback = edited((entry) => {
    entry.languages['fallback'] = { ...first(entry), wasm: null };
  });
  mutated({ [manifest]: fallback }, (root) => assert.ok(assertOutputInventory(root, ARTIFACT) > 0));

  let originalWasm = '';
  const renamed = edited((entry) => {
    const named = Object.values(entry.languages).find((language) => typeof language.wasm === 'string');
    assert.ok(named, 'the real Pagefind manifest has no named WASM branch to mutate');
    originalWasm = named.wasm!;
    named.wasm = 'zzq-missing';
  });
  mutated({ [manifest]: renamed }, (root) => {
    const error = mismatch(root);
    assert.match(error.message, /1 unexpected, 1 missing, 0 altered/);
    assert.match(error.detail, /wasm\.zzq-missing\.pagefind/);
    assert.ok(error.detail.includes(`wasm.${originalWasm}.pagefind`));
  });
});

test('a symlinked output directory is unexpected and never traversed', () => {
  const link = join(shared, 'linked-notes');
  symlinkSync(join(shared, 'notes'), link, 'junction');
  try {
    const error = mismatch(shared);
    assert.match(error.message, /1 unexpected, 0 missing, 0 altered/);
    assert.match(error.detail, /linked-notes/);
  } finally {
    rmSync(link, { recursive: true, force: true });
  }
});

test('a missing route and an altered package asset fail in distinct directions', () => {
  const route = `notes/${ARTIFACT.entries[0]!.slug}/index.html`;
  mutated({ [route]: null }, (root) => {
    const error = mismatch(root);
    assert.match(error.message, /0 unexpected, 1 missing, 0 altered/);
    assert.ok(error.detail.includes(route));
  });
  mutated({ 'favicon.svg': `${readFileSync(join(shared, 'favicon.svg'), 'utf8')}\n<!-- changed -->\n` }, (root) => {
    const error = mismatch(root);
    assert.match(error.message, /0 unexpected, 0 missing, 1 altered/);
    assert.match(error.detail, /favicon\.svg/);
  });
});

/**
 * A corrupted or missing bound snapshot or wasm member fails by its own code.
 *
 * The inventory's digest claims over the two binding-driven members — the
 * digest-named snapshot and the digest-named WASM binary — are what the release
 * artifact's URL is supposed to be proven against, and until this gate the only
 * mutations the suite planted were to routes, package assets, and Pagefind
 * members, so deleting either comparison or either missing-member branch left
 * the suite green.
 *
 * **Measured, one mutation at a time:** replacing the snapshot digest
 * comparison with `false` reds the flipped-snapshot case because the corrupted
 * file is then accepted outright; renaming the missing-snapshot code reds the
 * deleted-member case at the code assertion; and the same two edits in
 * `wasmOutput` red the wasm cases. The fixture is the real build: the bindings
 * are copied byte for byte out of the staged workspace `bin/anc.mjs` passes to
 * `assertOutputInventory`, and each mutation changes exactly one member of a
 * copy of the real `dist/`.
 */
test('a corrupted or missing bound snapshot or wasm member fails by its own code', () => {
  const workspace = stageBindings(scratch());
  const binding = readBuildBinding(workspace);
  const wasm = readStagedWasm(workspace);
  assert.ok(binding, 'the staged workspace has no snapshot binding, so this gate would measure nothing');
  assert.ok(wasm, 'the staged workspace has no wasm binding, so this gate would measure nothing');
  const snapshotMember = snapshotFileName(binding.digest);
  const wasmMember = wasm.members.find((member) => member.endsWith('.wasm'));
  assert.ok(wasmMember, 'the staged wasm binding names no .wasm member, so this gate would measure nothing');

  // The control: the untouched copy is accepted through the same call with the
  // same workspace argument, so each refusal below is the mutation.
  assert.ok(assertOutputInventory(shared, ARTIFACT, workspace) > 0, 'the fixture was refused before it was mutated');

  for (const [member, bytes, code] of [
    [snapshotMember, flipped(snapshotMember), 'output-inventory-snapshot-digest'],
    [snapshotMember, null, 'output-inventory-snapshot-missing'],
    [wasmMember, flipped(wasmMember), 'output-inventory-wasm-digest'],
    [wasmMember, null, 'output-inventory-wasm-missing'],
  ] as const) {
    mutated({ [member]: bytes }, (root) => assert.equal(refused(root, { workspace }).code, code));
  }
});

/**
 * The copy step's digest comparison is what proves the public filename.
 *
 * `copySnapshotToOutput` copies the staged database under its bound digest name
 * and then re-reads the copied bytes against the binding; before this gate only
 * the inventory's comparison (a different file) was exercised, so deleting this
 * one left the suite green. **Measured:** mutating the digest comparison to
 * `false` accepts the flipped staged bytes and the `assert.throws` below is what
 * fails, so the gate names the comparison it exists for.
 */
test('the copy step refuses staged bytes that do not hash to the bound digest', () => {
  const workspace = stageBindings(scratch());
  copyFileSync(join(snapshotWorkspace(), 'snapshot.sqlite'), join(workspace, 'snapshot.sqlite'));
  const binding = readBuildBinding(workspace);
  assert.ok(binding, 'the staged workspace has no snapshot binding, so this gate would measure nothing');

  // The control: the untouched staged pair copies and reports its bound URL.
  const output = scratch();
  assert.equal(copySnapshotToOutput(output, workspace), binding.url);

  // The mutation: the same staged pair, with the source bytes altered.
  flipByte(join(workspace, 'snapshot.sqlite'));
  assert.throws(
    () => copySnapshotToOutput(output, workspace),
    /do not match the digest/,
    'the copy step accepted bytes that do not hash to the bound URL',
  );
});

/**
 * A second snapshot member is unexpected, whatever its name looks like.
 *
 * The bound digest is the only `data/site.<digest>.sqlite` the output may
 * carry; a differently named copy — still 64 lowercase hex, so nothing about
 * its shape is invalid — is a second publication surface and fails by count.
 * The name reaches the private detail only.
 */
test('a second digest-named snapshot member is unexpected and named only in the detail', () => {
  const binding = readBuildBinding(snapshotWorkspace());
  assert.ok(binding, 'the staged workspace has no snapshot binding, so this gate would measure nothing');
  const bound = snapshotFileName(binding.digest);
  // A real digest of different bytes: valid-looking and different from the
  // bound one, so the refusal is membership rather than naming.
  const planted = snapshotFileName(createHash('sha256').update(`second member of ${binding.digest}`).digest('hex'));
  assert.notEqual(planted, bound, 'the second name must differ from the bound member');

  mutated({ [planted]: readFileSync(join(shared, ...bound.split('/'))) }, (root) => {
    const error = mismatch(root);
    assert.match(error.message, /1 unexpected, 0 missing, 0 altered/);
    assert.ok(!error.message.includes(planted), 'public inventory message disclosed a path');
    assert.ok(error.detail.includes(planted), 'private inventory detail omitted the unexpected snapshot');
  });
});

/**
 * The inventory's snapshot-schema refusal, over bytes its binding names.
 *
 * The digest fixtures stop at the hash comparison above these branches; this
 * fixture rebinds a staged workspace to mutated bytes so the digest check
 * passes first and the row validator is what refuses. The mutation is
 * `DROP INDEX edges_by_target`: SQLite still opens the file, so only the
 * contract's explicit-index comparison can see it.
 */
test('a digest-consistent snapshot whose schema is refused fails by its own code', () => {
  const workspace = stageBindings(scratch());
  copyFileSync(join(snapshotWorkspace(), 'snapshot.sqlite'), join(workspace, 'snapshot.sqlite'));
  const binding = readBuildBinding(workspace);
  assert.ok(binding, 'the staged workspace has no snapshot binding, so this gate would measure nothing');
  const bound = snapshotFileName(binding.digest);

  // The untouched output is accepted through the same call before the workspace
  // is mutated, so the refusal below is the mutation rather than the fixture.
  assert.ok(assertOutputInventory(shared, ARTIFACT, workspace) > 0, 'the fixture was refused before it was mutated');

  const database = new DatabaseSync(join(workspace, 'snapshot.sqlite'));
  try {
    database.exec('DROP INDEX edges_by_target');
  } finally {
    database.close();
  }
  const bytes = readFileSync(join(workspace, 'snapshot.sqlite'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const member = snapshotFileName(digest);
  writeFileSync(join(workspace, 'binding.json'), JSON.stringify({ url: snapshotRoute(digest), digest }), 'utf8');

  mutated({ [bound]: null, [member]: bytes }, (root) => {
    const error = refused(root, { workspace });
    assert.equal(error.code, 'output-inventory-snapshot-schema');
    assert.ok(error.detail.includes(member), 'the schema refusal did not name the member it inspected');
    assert.match(error.detail, /edges_by_target/, 'the refusal came from a check other than the dropped index');
    assert.ok(!error.message.includes(member), 'public schema message disclosed a path');
  });
});

/**
 * The inventory's snapshot-unreadable refusal and the artifact-unchanged
 * invariant, measured around the failed call.
 *
 * The requested fixture — non-SQLite bytes under their own bound digest — does
 * not reach the open refusal: measured, `node:sqlite` opens a non-database
 * lazily, the constructor returns, and the first `PRAGMA` raises "file is not a
 * database", which `snapshotOutput` reports as the refused-schema code. The
 * open refusal needs a driver-level failure, so the fixture that reaches it is
 * a copy of the real output under a root deep enough that SQLite's pathname cap
 * refuses the member while `readFileSync` reads the same path. Both fixtures
 * are kept, each asserted at the code it actually produces.
 */
test('an unopenable snapshot member fails unreadable without changing the artifact', () => {
  const workspace = stageBindings(scratch());
  copyFileSync(join(snapshotWorkspace(), 'snapshot.sqlite'), join(workspace, 'snapshot.sqlite'));
  const binding = readBuildBinding(workspace);
  assert.ok(binding, 'the staged workspace has no snapshot binding, so this gate would measure nothing');
  const bound = snapshotFileName(binding.digest);

  // The control: the untouched staged workspace against a normal-depth copy.
  assert.ok(assertOutputInventory(shared, ARTIFACT, workspace) > 0, 'the fixture was refused before it was mutated');

  const deepRoot = copyDistDeep();
  assert.ok(
    join(deepRoot, ...bound.split('/')).length > 512,
    'the deep fixture did not exceed SQLite pathname cap, so this gate would measure nothing',
  );
  const before = fileTree(deepRoot);
  const unreadable = refused(deepRoot, { workspace });
  assert.equal(unreadable.code, 'output-inventory-snapshot-unreadable');
  assert.match(unreadable.detail, /unable to open database file/, 'the refusal was not the driver open');
  assert.ok(unreadable.detail.includes(bound), 'the open refusal did not name the member it inspected');
  assert.ok(!unreadable.message.includes(bound), 'public open message disclosed a path');
  assert.deepEqual(fileTree(deepRoot), before, 'the refused call changed the artifact or left a sidecar');

  // Non-SQLite bytes, bound to their own digest: refused, but by the row
  // reader rather than the constructor, so the code is the schema refusal.
  const garbage = Buffer.from('not a sqlite database at all');
  const garbageDigest = createHash('sha256').update(garbage).digest('hex');
  writeFileSync(join(workspace, 'snapshot.sqlite'), garbage);
  writeFileSync(
    join(workspace, 'binding.json'),
    JSON.stringify({ url: snapshotRoute(garbageDigest), digest: garbageDigest }),
    'utf8',
  );
  mutated({ [bound]: null, [snapshotFileName(garbageDigest)]: garbage }, (root) => {
    const garbageBefore = fileTree(root);
    const error = refused(root, { workspace });
    assert.equal(error.code, 'output-inventory-snapshot-schema');
    assert.match(error.detail, /file is not a database/, 'the garbage refusal was not the driver header read');
    assert.deepEqual(fileTree(root), garbageBefore, 'the refused call changed the artifact or left a sidecar');
  });
});
