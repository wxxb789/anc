/**
 * The gate over the gates: CI parity for `.harness/check.ts`.
 *
 * `pnpm run verify` is a pointer to `bun run .harness/check.ts`, and the workflow
 * calls that alias rather than restating its checks — but a pointer and a
 * workflow can still drift silently. Someone adds a check to the harness and
 * CI keeps passing without it; someone spells a gate out in YAML "just to be
 * explicit" and now there are two lists.
 *
 * The workflow is parsed with `yaml`, never pattern-matched, and every rule is
 * proven by mutating the real workflow and requiring the validator to reject
 * the mutation. A reader that silently sees fewer steps, or a rule that passes
 * on a file it cannot parse, is exactly how this gate would report success
 * while measuring nothing.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';

import { CHECKS, DEFAULT_GROUP, GROUPS } from '../.harness/check.ts';
import { scanResidue } from '../scripts/scan-residue.ts';
import { parseWorkflow, validateVerifyWorkflow } from './support/workflow-parity.ts';

const ROOT = new URL('../', import.meta.url);
const WORKFLOW_PATH = '.github/workflows/verify.yml';

const WORKFLOW = readFileSync(new URL(WORKFLOW_PATH, ROOT), 'utf8');

const SCRIPTS = (
  JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts;

const CHECK_IDS = CHECKS.map((check) => check.id);
const ALIAS = 'pnpm run verify';
const VERIFY_OPTIONS = { alias: ALIAS, scripts: SCRIPTS, checkIds: CHECK_IDS } as const;
const WORKFLOW_DOCUMENT = parseWorkflow(WORKFLOW, WORKFLOW_PATH);
const COMMANDS = WORKFLOW_DOCUMENT.steps.flatMap((step) => step.commands);

test('the workflow parses, and runs the alias exactly once', () => {
  const proof = validateVerifyWorkflow(WORKFLOW, WORKFLOW_PATH, VERIFY_OPTIONS);
  assert.deepEqual(proof.aliasCommands, [ALIAS], `${WORKFLOW_PATH}: the alias is not the only gate step`);
  // Non-vacuity: a workflow the parser read as empty would satisfy every rule.
  assert.ok(proof.commands >= 4, `only ${proof.commands} run commands were parsed, so the workflow was under-read`);
  assert.ok(COMMANDS.includes('pnpm install --frozen-lockfile'), 'the install command was not parsed out of the workflow');
});

/**
 * Mutations of the real workflow, each proving one rule catches the shape of
 * the mistake. A rule without a mutation here is a rule nobody has seen fail.
 */
const MUTATIONS: readonly [string, (text: string) => string, RegExp][] = [
  [
    'a step disabled with if: false',
    (text) => `${text}\n      - name: skipped\n        if: false\n        run: pnpm install --frozen-lockfile`,
    /disabled/,
  ],
  [
    'a step disabled with if: ${{ false }}',
    (text) => `${text}\n      - name: skipped\n        if: \${{ false }}\n        run: pnpm install --frozen-lockfile`,
    /disabled/,
  ],
  [
    'a step disabled with a quoted uppercase FALSE',
    (text) => `${text}\n      - name: skipped\n        if: "FALSE"\n        run: pnpm install --frozen-lockfile`,
    /disabled/,
  ],
  [
    'a step disabled with if: 0',
    (text) => `${text}\n      - name: skipped\n        if: 0\n        run: pnpm install --frozen-lockfile`,
    /disabled/,
  ],
  [
    'a step disabled with a case-shifted expression',
    (text) => `${text}\n      - name: skipped\n        if: \${{ False }}\n        run: pnpm install --frozen-lockfile`,
    /disabled/,
  ],
  ['a job disabled with if: ${{ false }}', (text) => text.replace('  verify:\n', '  verify:\n    if: ${{ false }}\n'), /disabled/],
  ['a job that continues on error', (text) => text.replace('  verify:\n', '  verify:\n    continue-on-error: true\n'), /continue-on-error/],
  [
    'a step that continues on error through a case-shifted expression',
    (text) => `${text}\n      - name: tolerated\n        continue-on-error: '\${{ TRUE }}'\n        run: pnpm install --frozen-lockfile`,
    /continue-on-error/,
  ],
  [
    'a step that continues on error with 1',
    (text) => `${text}\n      - name: tolerated\n        continue-on-error: 1\n        run: pnpm install --frozen-lockfile`,
    /continue-on-error/,
  ],
  [
    'a step that continues on error',
    (text) => `${text}\n      - name: tolerated\n        continue-on-error: true\n        run: pnpm install --frozen-lockfile`,
    /continue-on-error/,
  ],
  ['a lint gate spelled out', (text) => `${text}\n      - run: pnpm run lint`, /restates a gate/],
  ['a type check spelled out through the toolchain', (text) => `${text}\n      - run: pnpm exec astro check`, /restates a gate/],
  ['a test gate spelled out through the toolchain', (text) => `${text}\n      - run: pnpm exec vitest run`, /restates a gate/],
  ['the runner invoked directly', (text) => `${text}\n      - run: node .harness/check.ts --group ci`, /restates a gate/],
  ['the Bun runner invoked directly', (text) => `${text}\n      - run: bun run .harness/check.ts --group ci`, /restates a gate/],
  ['the Bun self-tests spelled out', (text) => `${text}\n      - run: bun test ./.harness/tests`, /restates a gate/],
  ['a gate run through the Bun script runner', (text) => `${text}\n      - run: bun run lint`, /restates a gate/],
  ['the build and secret scan restated', (text) => `${text}\n      - run: node scripts/build-site.ts --scan-secrets`, /restates a gate/],
  ['a gate hidden in a block scalar', (text) => `${text}\n      - run: |\n          pnpm run check`, /restates a gate/],
  ['a second alias step', (text) => `${text}\n      - run: pnpm run verify`, /not exactly once/],
  [
    'no alias step at all',
    (text) => text.replace('      - run: pnpm run verify', '      - run: pnpm install --frozen-lockfile'),
    /not exactly once/,
  ],
];

test('every way of disabling or restating a gate is rejected', () => {
  for (const [what, mutate, expected] of MUTATIONS) {
    const mutated = mutate(WORKFLOW);
    assert.notEqual(mutated, WORKFLOW, `${what}: the mutation did not change the workflow, so it proves nothing`);
    assert.throws(
      () => validateVerifyWorkflow(mutated, WORKFLOW_PATH, VERIFY_OPTIONS),
      expected,
      `${what} was accepted; the parity proof has a hole`,
    );
  }
});

test('the workflow deploys nothing and needs no secret', () => {
  // Requirements section 21.1 stage 13: deployment is a separately approved
  // action. A workflow that could deploy would turn a green build into
  // publication authority, which the agent contract forbids.
  //
  // The load-bearing guards are the first two: no secret reference, and a
  // narrowed `permissions` block. A deployment needs credentials, so a workflow
  // that can read none and holds a read-only token cannot publish regardless of
  // what any step is named.
  assert.doesNotMatch(WORKFLOW, /\$\{\{\s*secrets\./, `${WORKFLOW_PATH}: reads a secret`);
  assert.deepEqual(
    WORKFLOW_DOCUMENT.permissions,
    { contents: 'read' },
    `${WORKFLOW_PATH}: does not narrow permissions to \`contents: read\``,
  );

  // The name check is a tripwire on top of those, not the guarantee — a step
  // could always deploy under some name this list does not know. It reads only
  // non-comment lines, so the file stays free to *explain* that it does not
  // deploy; an earlier version scanned comments too and survived only because
  // the word it used happened to be "deploys".
  const instructions = WORKFLOW.split('\n').filter((line) => !line.trimStart().startsWith('#'));
  for (const forbidden of [/wrangler/i, /cloudflare/i, /pages[- ]deploy/i, /\bdeploy\b/i, /npm publish/]) {
    for (const line of instructions) {
      assert.doesNotMatch(line, forbidden, `${WORKFLOW_PATH}: step matches ${forbidden}, and CI must not deploy`);
    }
  }
});

test('the workflow pins Node and pnpm to the files that already pin them', () => {
  // Two pins for one version is how they disagree. `.nvmrc` and
  // `packageManager` are the existing ones — `tests/deployment.test.ts` gates
  // `.nvmrc` against `engines.node` — so the workflow must read them rather
  // than name a version of its own.
  const nodePins = WORKFLOW_DOCUMENT.steps
    .map((step) => step.step['with'] as Record<string, unknown> | undefined)
    .filter((input) => input !== undefined && ('node-version-file' in input || 'node-version' in input));
  assert.equal(nodePins.length, 1, `${WORKFLOW_PATH}: pins Node nowhere, or pins two versions`);
  assert.equal(nodePins[0]?.['node-version-file'], '.nvmrc', `${WORKFLOW_PATH}: does not pin Node from .nvmrc`);
  assert.ok(
    !WORKFLOW_DOCUMENT.steps.some((step) => (step.step['with'] as Record<string, unknown> | undefined)?.['version'] !== undefined),
    `${WORKFLOW_PATH}: pins a literal pnpm version, which can disagree with packageManager in package.json`,
  );
  assert.ok(
    COMMANDS.includes('pnpm install --frozen-lockfile'),
    `${WORKFLOW_PATH}: installs without --frozen-lockfile, so CI could resolve versions the lockfile does not name`,
  );
});

test('CI runs the browser gates rather than letting them skip', () => {
  // `tests/rendered-page.test.ts` skips its four gates when Chromium is
  // absent, which is right for a fresh clone and wrong for CI: the whole point
  // of this ticket is that a gate nothing guarantees runs is not a gate. A
  // green CI run that silently skipped them would be worse than no CI.
  assert.ok(
    COMMANDS.some((command) => /playwright install\b.*\bchromium\b/.test(command)),
    `${WORKFLOW_PATH}: does not install Chromium, so the rendered gates would skip and CI would report green`,
  );
});

test('verify runs every gate, and the build it measures happens before the tests', () => {
  // One pointer, never an `&&` chain: a second spelling of the check list is
  // the drift this file exists to prevent.
  assert.equal(
    SCRIPTS['verify'],
    'bun run .harness/check.ts',
    'package.json `verify` is not the one-line Bun pointer at the harness runner',
  );
  assert.doesNotMatch(SCRIPTS['verify']!, /&&|;/, 'the verify alias chains commands again');

  // Named individually rather than as a count: a count stays satisfied while
  // one check is swapped for another.
  assert.deepEqual(
    CHECK_IDS,
    ['lint', 'check', 'harness-test', 'scan-secrets', 'test', 'eol', 'lockfile-hygiene', 'source-loc', 'gitleaks'],
    'the harness registry lost, renamed, or reordered a gate',
  );

  // Ordering is a real defect class here, not pedantry. Half the suite reads
  // `dist/` — the CSP gates, the residue-adjacent page scans, the byte budget —
  // and a suite that runs before the build measures the *previous* build, so a
  // change that breaks the output would pass on stale files.
  const scan = CHECKS.find((check) => check.id === 'scan-secrets');
  assert.deepEqual(
    scan?.command,
    ['node', 'scripts/build-site.ts', '--scan-secrets'],
    'the build and secret scan is not the command the release path runs',
  );
  assert.ok(
    CHECK_IDS.indexOf('scan-secrets') < CHECK_IDS.indexOf('test'),
    'the harness runs the tests before the build, so they would measure the previous build',
  );

  // The default group is the set CI gets by calling the alias with no
  // arguments; every check must be in it.
  assert.equal(DEFAULT_GROUP, 'ci');
  assert.deepEqual(GROUPS[DEFAULT_GROUP], CHECK_IDS, 'the default group does not cover every check');
});

test('the residue scan is a blocking link of the build, not an advisory step', () => {
  const build = SCRIPTS['build'];
  assert.ok(build, 'package.json declares no `build` script');

  // In `build` rather than only in `verify`: any host invoking the build chain
  // must receive a residue-gated artifact. The external secret scanner differs:
  // it gates repository `verify` and packaged release qualification while an
  // ordinary preview remains usable without an extra host tool.
  //
  // **The chain moved out of `package.json` and into `scripts/build-site.ts`**,
  // a wrapper that holds the `dist/` lock across every step — which no single
  // step can do, since the six are separate processes and writing spans three
  // of them. So the property is read where the chain now lives. It is a stronger
  // form than the string match it replaces: the steps are an ordered array, so
  // "last" is a position rather than a regex anchor, and "blocking" is a
  // non-zero return rather than an `&&`.
  assert.match(build, /scripts\/build-site\.ts/, '`build` no longer runs the chain wrapper');

  const wrapper = readFileSync(new URL('../scripts/build-site.ts', import.meta.url), 'utf8');
  const previewSteps = /const STEPS[^=]*= \[([\s\S]*?)\n\];/.exec(wrapper)?.[1] ?? '';
  assert.ok(previewSteps, 'the build wrapper preview step array is unreadable');
  const steps = [...previewSteps.matchAll(/\['node', 'scripts\/([\w-]+)\.ts'\]|\['pnpm', 'exec', '(astro)'/g)].map(
    (match) => match[1] ?? match[2]!,
  );
  assert.ok(steps.length >= 4, `the wrapper declares only ${steps.length} steps`);
  assert.equal(
    steps.at(-1),
    'scan-residue',
    `the residue scan is not the last step of the build chain (${steps.join(' -> ')}), so a build ` +
      'could ship an unscanned dist/',
  );
  // And a failing step stops the chain, which is what `&&` used to buy.
  assert.match(
    wrapper,
    /if \(result\.status !== 0\) return/,
    'the wrapper does not stop on a failing step, so a later gate could measure a half-written dist/',
  );
  assert.ok(SCRIPTS['scan:residue'], 'package.json declares no `scan:residue` script');
});

test('a scan of nothing throws rather than reporting clean or reporting a finding', () => {
  // **Both wrong answers are refused, and they are different wrong answers.**
  // Returning `{findings: []}` says "I looked and it was clean" about a
  // directory that does not exist. Returning a *finding* — which is what this
  // did until now — says "I looked and found residue", so every caller that
  // counts findings, tests `length`, or filters by rule name treats an unbuilt
  // directory as a dirty one. Neither is true; nothing was scanned.
  //
  // **Mutation watched fail:** restoring the old branch in
  // `scripts/scan-residue.ts` — `report(...)` then
  // `return { findings, detailed, scannedCount: 0, rowCount: 0 }` — turns this
  // red on the throw assertion, and the message check below is what stops a
  // future version from throwing something that reads like residue.
  const root = mkdtempSync(join(tmpdir(), 'vacuity-'));
  try {
    const missing = join(root, 'never-built');

    // Caught once and asserted outside, rather than asserting inside a `catch`
    // — `tests/preview-server.test.ts:374` uses the same shape. The obvious
    // version puts `assert.fail('did not throw')` in the `try` and the
    // assertions in the `catch`, where the `catch` swallows its own
    // `AssertionError`: still red, but red saying "the private half does not
    // name the directory" when the real regression is that nothing threw.
    let thrown: (Error & { detail?: string }) | undefined;
    try {
      scanResidue(missing);
    } catch (error) {
      thrown = error as Error & { detail?: string };
    }

    assert.ok(thrown, 'scanning a missing directory did not throw');
    assert.match(thrown.message, /missing or unreadable/, 'the refusal does not say what was wrong');
    // The public half carries no host path: this reaches a workflow log on a
    // public repository, which is the disclosure this module exists to prevent.
    assert.doesNotMatch(
      thrown.message,
      /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/,
      `the public message names an absolute path: ${thrown.message}`,
    );
    // And the *detail* does carry it, or the report a maintainer reads cannot
    // say which directory was missing.
    assert.ok(
      thrown.detail?.includes(missing),
      'the private half does not name the directory, so the report cannot say which one',
    );

    // Non-vacuity: the same call against a directory that *does* exist returns
    // normally. Without this every assertion above passes on a `scanResidue`
    // that throws unconditionally.
    writeFileSync(join(root, 'index.html'), '<!doctype html><p>ordinary</p>', 'utf8');
    const clean = scanResidue(root);
    assert.deepEqual(clean.findings, [], 'a clean directory reported findings');
    assert.ok(clean.scannedCount > 0, 'the control scanned nothing, so it is not a control');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the residue scan reads the built site and finds nothing in it', () => {
  const { findings, scannedCount } = scanResidue();
  assert.deepEqual(findings, [], 'the residue scan found something in dist/');
  // Non-vacuity: a scan that read no files reports no findings, and the two are
  // indistinguishable from the outside.
  assert.ok(scannedCount > 0, 'the residue scan read no files, so its clean result proves nothing');
});

test('the third-party exclusion covers the bundle and nothing that merely looks like it', () => {
  // Pagefind's own bundle is excluded because it is third-party code containing
  // `javascript:void(0)` in its markup and `[[` inside compiled WebAssembly.
  // The exclusion must be anchored at the root of the built site: a published
  // note slugged `pagefind` builds to `dist/notes/pagefind/index.html`, and an
  // exclusion matching the word anywhere in the path would drop that page from
  // the scan. That is a false pass on a real published page, which is the one
  // failure mode this gate cannot have.
  const scratch = mkdtempSync(join(tmpdir(), 'tk14-thirdparty-'));
  try {
    // Shaped like a real built site, so the entry-point guard is satisfied and
    // the only finding left is the one under test.
    writeFileSync(join(scratch, 'index.html'), '<h1>home</h1>', 'utf8');
    mkdirSync(join(scratch, 'notes', 'pagefind'), { recursive: true });
    writeFileSync(join(scratch, 'notes', 'pagefind', 'index.html'), 'leaked /home/someone/private', 'utf8');
    mkdirSync(join(scratch, 'pagefind'), { recursive: true });
    writeFileSync(join(scratch, 'pagefind', 'pagefind-ui.js'), 'action:"javascript:void(0)"', 'utf8');

    const { findings } = scanResidue(scratch);
    assert.equal(findings.length, 1, `expected exactly the note's finding, got: ${findings.join('; ')}`);
    assert.match(findings[0]!, /notes.pagefind.index\.html/, 'a note slugged `pagefind` was excluded from the scan');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a documented wikilink publishes, and a stray one is still residue', () => {
  // The one rule that does not apply inside a code region, and both halves of
  // why. `[[` is not a privacy marker — it discloses nothing — it is a producer
  // self-check: TK-27 resolves every wikilink *node*, so a `[[` reaching output
  // from prose means the degradation failed. The artifact-level version of this
  // rule was deleted for the same reason, because a note documenting Obsidian
  // syntax is content and its fence renders as
  // `<code class="language-text">[[not a link]]</code>` — measured through the
  // shipped renderer, brackets intact and unescaped.
  //
  // Narrowing a rule is exactly where a coverage illusion gets in, so this
  // asserts three things rather than one: the exempt case passes, the
  // non-exempt case still fails, and **every other rule still fires inside a
  // code region**. A stripper that blanked too much would satisfy the first and
  // quietly break the other two.
  const scratch = mkdtempSync(join(tmpdir(), 'tk27-coderegion-'));
  try {
    const page = (body: string) => `<html><body>${body}</body></html>`;

    // Exempt: the two shapes this pipeline emits for authored code.
    for (const documented of [
      '<pre tabindex="0"><code class="language-text">[[not a link]]</code></pre>',
      '<p>See <code>[[inline]]</code> for the syntax.</p>',
    ]) {
      writeFileSync(join(scratch, 'index.html'), page(documented), 'utf8');
      assert.deepEqual(
        scanResidue(scratch).findings,
        [],
        `a documented wikilink in ${documented} was reported as residue, so a note about ` +
          'Obsidian syntax cannot publish',
      );
    }

    // Not exempt, and this is the half that keeps the rule worth having: a `[[`
    // in prose means the traversal failed to degrade a link, which is a
    // producer defect the user cannot see any other way.
    writeFileSync(join(scratch, 'index.html'), page('<p>A stray [[wikilink]] escaped.</p>'), 'utf8');
    assert.ok(
      scanResidue(scratch).findings.some((finding) => finding.includes('wikilink')),
      'a stray wikilink in prose was not reported, so the narrowed rule catches nothing',
    );

    // And the same page with both: the exemption must not swallow the prose
    // occurrence merely because a code region exists elsewhere in the file.
    writeFileSync(
      join(scratch, 'index.html'),
      page('<code>[[documented]]</code><p>and a stray [[one]] too</p>'),
      'utf8',
    );
    assert.ok(
      scanResidue(scratch).findings.some((finding) => finding.includes('wikilink')),
      'a stray wikilink went unreported because the same file also had a code region',
    );

    // **The exemption is the tag, and the reason it is safe is not that a body
    // cannot write the tag.** `sanitize-html` allows `code` as a raw tag, so a
    // note body *can* wrap its own prose in one — and requiring
    // `class="language-…"` to exclude that was tried and is measurably worse:
    // inline code renders as a bare `<code>[[syntax]]</code>` with no class, so
    // the stricter rule fails the build on ``Inline `[[syntax]]` here``, which
    // is exactly as legitimate as a fence.
    //
    // What makes the loose exemption safe is that a body cannot produce the
    // *marker*: the traversal parses every `[[…]]` in prose as a link node and
    // degrades it, so there is nothing for a self-claimed exemption to hide.
    // That property is asserted in `tests/link-traversal.test.ts`, over the
    // producer, which is where it lives — this file scans built output and
    // cannot see the producer. Named here so the two halves are findable from
    // each other.

    // **Every other rule still applies inside code.** An absolute path or a
    // `javascript:` URL in a fence is as much of a disclosure as one in a
    // paragraph — more, since a reader is likelier to copy it. This is the
    // assertion that a too-greedy stripper fails.
    for (const [planted, expected] of [
      ['<pre><code>built from C:\\Users\\someone\\vault</code></pre>', 'absolute local path'],
      ['<code>see javascript:alert(1)</code>', 'javascript'],
      ['<pre><code>/home/someone/vault/note.md</code></pre>', 'home-directory'],
    ] as const) {
      writeFileSync(join(scratch, 'index.html'), page(planted), 'utf8');
      assert.ok(
        scanResidue(scratch).findings.some((finding) =>
          finding.toLowerCase().includes(expected.toLowerCase()),
        ),
        `${expected} inside a code region was not reported: the exemption is too wide`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('the residue scan fails on each marker it exists to catch', () => {
  // A gate that has never failed is not evidence. Each marker is planted in a
  // scratch directory shaped like `dist/` and the scan is required to name it.
  const scratch = mkdtempSync(join(tmpdir(), 'tk14-residue-'));
  try {
    for (const [planted, expected] of [
      ['an unresolved [[wikilink]]', 'wikilink'],
      ['built from C:\\Users\\someone\\vault', 'absolute local path'],
      ['built from /home/someone/vault/note.md', 'home-directory'],
      ['<a href="javascript:alert(1)">x</a>', 'javascript'],
      ['<a href="file:///etc/passwd">x</a>', 'file://'],
      ['//# sourceMappingURL=app.js.map', 'source map'],
      // The encoded forms. These are the cases the first version of this scan
      // missed: it matched raw bytes only, on the mistaken argument that the
      // content schema had already rejected them — which it cannot do for a
      // file copied verbatim out of `public/`, the very kind this scan exists
      // to read.
      ['<p>&#x2F;home&#x2F;someone&#x2F;private</p>', 'home-directory'],
      // Without the trailing semicolon too. HTML5 treats that as a parse error
      // and decodes the character anyway, so this renders as the marker. The
      // scan required the semicolon until review caught that `decodeEntities`
      // in `src/lib/schema.ts` had always accepted it optional \u2014 the two
      // decoders differed by one character and this was the weaker one.
      ['<p>&#x2F;home&#x2F;someone&#x2F private</p>', 'home-directory'],
      ['<p>/hom\u200de/someone/private</p>', 'home-directory'],
      ['<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>', 'data:'],
      ['<a href="data:image/svg+xml;base64,PHN2Zz4=">x</a>', 'data:'],
      ['<a href="data:image/png,not-base64">x</a>', 'data:'],
    ] as const) {
      writeFileSync(join(scratch, 'index.html'), planted, 'utf8');
      const { findings } = scanResidue(scratch);
      assert.ok(
        findings.some((finding) => finding.toLowerCase().includes(expected.toLowerCase())),
        `the scan passed ${JSON.stringify(planted)}, or failed without naming ${expected}: ${findings.join('; ')}`,
      );
    }

    // Raster data is the one allowed data: form. The second control is a
    // first-party source line carrying the same escaped-slash spelling a
    // JavaScript regex writes: `SAFE_IMAGE_DATA_URI` in `src/lib/markdown-sanitize.ts`
    // escapes its slash as `\/`, which must not turn the same allowlist into a
    // false positive. (The line this control read before P3 —
    // `src/scripts/diagram.ts`'s `isInlineRaster` — was deleted with the client
    // diagram runtime.) Read the actual line so this cannot pass on a fixture
    // that drifted away from the source.
    const rasterSource = readFileSync(new URL('src/lib/markdown-sanitize.ts', ROOT), 'utf8');
    const rasterGuard = rasterSource.split('\n').find((line) => line.includes('SAFE_IMAGE_DATA_URI = '));
    assert.ok(rasterGuard !== undefined, 'the source no longer carries the raster guard under test');
    assert.ok(rasterGuard.includes('data:image\\/'), 'the raster guard no longer escapes its slash');
    for (const allowed of ['data:image/png;base64,AA==', rasterGuard]) {
      writeFileSync(join(scratch, 'index.html'), allowed, 'utf8');
      assert.deepEqual(
        scanResidue(scratch).findings,
        [],
        `an allowed raster spelling was reported as residue: ${allowed}`,
      );
    }

    // Double encoding must NOT fire: `&amp;#x2F;` renders as the literal text
    // `&#x2F;` in a browser, so treating it as a marker would invent one the
    // reader never sees. This pins the decoder's depth at exactly one pass.
    writeFileSync(
      join(scratch, 'index.html'),
      '<p>&#x2F;home&amp;#x2F;someone&#x2F;private</p>',
      'utf8',
    );
    assert.deepEqual(
      scanResidue(scratch).findings,
      [],
      'a double-encoded entity was decoded twice and reported as a marker it never renders as',
    );

    // An unrecognised file kind must fail rather than ship unscanned. This is
    // the property that keeps the scan honest as the build grows: a future step
    // emitting a new format cannot quietly opt out of being read.
    rmSync(join(scratch, 'index.html'));
    writeFileSync(join(scratch, 'artifact.bin'), '/home/someone/private', 'utf8');
    const unclassified = scanResidue(scratch).findings;
    assert.ok(
      unclassified.some((finding) => finding.includes('unscanned')),
      `an undeclared file kind did not fail the scan: ${unclassified.join('; ')}`,
    );

    // And an empty artifact must fail rather than report a clean scan.
    rmSync(join(scratch, 'artifact.bin'));
    assert.ok(
      scanResidue(scratch).findings.some((finding) => finding.includes('proved nothing')),
      'an empty dist/ passed the scan',
    );

    // A `dist/` with files but no entry point is a partial build, and a partial
    // build must not produce a clean scan. The count alone cannot see this: one
    // stray file satisfies it.
    mkdirSync(join(scratch, 'notes'), { recursive: true });
    writeFileSync(join(scratch, 'notes', 'index.html'), '<h1>a note</h1>', 'utf8');
    assert.ok(
      scanResidue(scratch).findings.some((finding) => finding.includes('index.html')),
      'a dist/ with no entry point passed the scan',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const GLOBAL_TEST_TIMEOUT = 90_000;

interface SupportHelperBudget {
  /** 0-based index of the helper's `timeout` parameter, when it has one. */
  timeoutParameter: number | undefined;
  /** Budget when the call omits that parameter (or the helper has no parameter). */
  defaultBudget: number;
  /** Largest wait inside the helper that its `timeout` parameter cannot change. */
  fixedBudget: number;
}

interface InnerWait {
  value: number;
  line: number;
  kind: string;
}

interface TimeoutBudgetScan {
  parsed: number;
  examined: { option: number; setTimeout: number; supportHelper: number; callSiteOverride: number };
  offenders: string[];
}

const createTimeoutBudgetScanner = () => {
  const supportCache = new Map<string, Map<string, SupportHelperBudget>>();
  const examined = { option: 0, setTimeout: 0, supportHelper: 0, callSiteOverride: 0 };
  const offenders: string[] = [];
  let parsed = 0;
  const numericValue = (node: ts.Node | undefined, constants: ReadonlyMap<string, number>): number | undefined => {
    if (node === undefined) return undefined;
    if (ts.isNumericLiteral(node)) return Number(node.getText().replaceAll('_', ''));
    if (ts.isParenthesizedExpression(node)) return numericValue(node.expression, constants);
    if (ts.isIdentifier(node)) return constants.get(node.text);
    return undefined;
  };
  const readConstants = (sourceFile: ts.SourceFile): Map<string, number> => {
    const constants = new Map<string, number>();
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        const value = numericValue(declaration.initializer, constants);
        if (value !== undefined) constants.set(declaration.name.text, value);
      }
    }
    return constants;
  };
  const propertyName = (name: ts.PropertyName): string | undefined =>
    ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;
  const isSetTimeoutCall = (node: ts.CallExpression): boolean => {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text === 'setTimeout';
    return ts.isPropertyAccessExpression(callee) && callee.name.text === 'setTimeout';
  };

  const isTestCallee = (expression: ts.Expression): boolean => {
    if (ts.isIdentifier(expression)) return expression.text === 'test';
    if (ts.isPropertyAccessExpression(expression)) return isTestCallee(expression.expression);
    if (ts.isCallExpression(expression)) return isTestCallee(expression.expression);
    return false;
  };
  const readSupportHelpers = (supportFile: string): Map<string, SupportHelperBudget> => {
    const cached = supportCache.get(supportFile);
    if (cached !== undefined) return cached;
    const sourceFile = ts.createSourceFile(
      supportFile,
      readFileSync(new URL(supportFile, ROOT), 'utf8'),
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );
    const constants = readConstants(sourceFile);
    const helpers = new Map<string, SupportHelperBudget>();

    const addHelper = (
      name: string,
      parameters: readonly ts.ParameterDeclaration[],
      body: ts.Node | undefined,
    ): void => {
      let timeoutParameter: number | undefined;
      let timeoutName: string | undefined;
      let defaultTimeout: number | undefined;
      parameters.forEach((parameter, index) => {
        if (!ts.isIdentifier(parameter.name) || parameter.name.text !== 'timeout') return;
        timeoutParameter = index;
        timeoutName = parameter.name.text;
        if (parameter.initializer !== undefined) defaultTimeout = numericValue(parameter.initializer, constants);
      });
      let fixedBudget = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'timeout') {
          const parameterized =
            timeoutName !== undefined && ts.isIdentifier(node.initializer) && node.initializer.text === timeoutName;
          if (!parameterized) {
            const value = numericValue(node.initializer, constants);
            if (value !== undefined) fixedBudget = Math.max(fixedBudget, value);
          }
        } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'timeout' && timeoutName === undefined) {
          const value = constants.get(node.name.text);
          if (value !== undefined) fixedBudget = Math.max(fixedBudget, value);
        } else if (ts.isCallExpression(node) && isSetTimeoutCall(node)) {
          const value = numericValue(node.arguments[1], constants);
          if (value !== undefined && value >= 1_000) fixedBudget = Math.max(fixedBudget, value);
        }
        ts.forEachChild(node, visit);
      };
      if (body !== undefined) visit(body);
      if (timeoutParameter === undefined && fixedBudget === 0) return;
      helpers.set(name, {
        timeoutParameter,
        defaultBudget: Math.max(defaultTimeout ?? 0, fixedBudget),
        fixedBudget,
      });
    };

    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
        addHelper(statement.name.text, statement.parameters, statement.body);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
          const initializer = declaration.initializer;
          if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
            addHelper(declaration.name.text, initializer.parameters, initializer.body);
          }
        }
      }
    }
    supportCache.set(supportFile, helpers);
    return helpers;
  };

  const importedSupportHelpers = (file: string, sourceFile: ts.SourceFile): Map<string, SupportHelperBudget> => {
    const imported = new Map<string, SupportHelperBudget>();
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue;
      if (statement.importClause.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier;
      if (!ts.isStringLiteral(specifier)) continue;
      const spec = specifier.text;
      if (!spec.startsWith('.') || !spec.includes('support/')) continue;
      const resolved = new URL(spec, new URL(file, ROOT));
      if (!resolved.href.startsWith(ROOT.href)) continue;
      const supportFile = decodeURIComponent(resolved.href.slice(ROOT.href.length));
      const named = statement.importClause.namedBindings;
      if (named === undefined || !ts.isNamedImports(named)) continue;
      const available = readSupportHelpers(supportFile);
      for (const element of named.elements) {
        if (element.isTypeOnly) continue;
        const original = (element.propertyName ?? element.name).text;
        const local = element.name.text;
        const budget = available.get(original);
        if (budget !== undefined) imported.set(local, budget);
      }
    }
    return imported;
  };

  const scanFile = (file: string, source: string): void => {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const constants = readConstants(sourceFile);
    const supportHelpers = importedSupportHelpers(file, sourceFile);
    const lineOf = (node: ts.Node): number =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const scanTest = (
      call: ts.CallExpression,
      name: string,
      callback: ts.ArrowFunction | ts.FunctionExpression,
    ): void => {
      let outer: number | undefined;
      for (const argument of call.arguments.slice(1)) {
        if (argument === callback) continue;
        if (ts.isObjectLiteralExpression(argument)) {
          for (const property of argument.properties) {
            if (!ts.isPropertyAssignment(property) || propertyName(property.name) !== 'timeout') continue;
            const value = numericValue(property.initializer, constants);
            if (value !== undefined) outer = value;
          }
        } else {
          const value = numericValue(argument, constants);
          if (value !== undefined) outer = value;
        }
      }
      const outerBudget = outer ?? GLOBAL_TEST_TIMEOUT;
      const inner: InnerWait[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'timeout') {
          const value = numericValue(node.initializer, constants);
          if (value !== undefined) {
            inner.push({ value, line: lineOf(node), kind: '`timeout:` option' });
            examined.option += 1;
          }
        } else if (ts.isCallExpression(node) && isSetTimeoutCall(node)) {
          const value = numericValue(node.arguments[1], constants);
          if (value !== undefined && value >= 1_000) {
            inner.push({ value, line: lineOf(node), kind: '`setTimeout` bound' });
            examined.setTimeout += 1;
          }
        } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const helper = supportHelpers.get(node.expression.text);
          if (helper !== undefined) {
            const argument =
              helper.timeoutParameter === undefined ? undefined : node.arguments[helper.timeoutParameter];
            const explicit = numericValue(argument, constants);
            if (explicit !== undefined) examined.callSiteOverride += 1;
            const value = Math.max(explicit ?? helper.defaultBudget, helper.fixedBudget);
            if (value > 0) {
              inner.push({
                value,
                line: lineOf(node),
                kind:
                  explicit === undefined
                    ? `support helper \`${node.expression.text}\``
                    : `support helper \`${node.expression.text}\` call-site timeout`,
              });
              examined.supportHelper += 1;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(callback.body);
      if (inner.length === 0) return;
      const largest = inner.reduce((current, candidate) => (candidate.value > current.value ? candidate : current));
      if (largest.value >= outerBudget) {
        offenders.push(
          `${file}:${largest.line} > ${name}: ${largest.kind} waits ${largest.value} ms inside a ${outerBudget} ms budget`,
        );
      }
    };

    const findTests = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isTestCallee(node.expression)) {
        const first = node.arguments[0];
        const isName = first !== undefined && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
        const callback = node.arguments.find(
          (argument): argument is ts.ArrowFunction | ts.FunctionExpression =>
            ts.isArrowFunction(argument) || ts.isFunctionExpression(argument),
        );
        if (isName && callback !== undefined) {
          parsed += 1;
          scanTest(node, first.text, callback);
          return;
        }
      }
      ts.forEachChild(node, findTests);
    };
    findTests(sourceFile);
  };

  return { addFile: scanFile, finish: (): TimeoutBudgetScan => ({ parsed, examined, offenders }) };
};

/**
 * A gate's own clock cannot beat the clock it delegates to.
 *
 * Three gates in this repository have shipped with an inner budget larger than
 * the outer one that contains it, and each was found the same way: as a red run
 * whose message named the wrong thing. `tests/math-and-diagrams.test.ts`'s
 * across-processes gate once gave each of two children 120 s under a 90 s outer,
 * so a hung child reported as "the test was slow". `tests/preview-server.test.ts`'s
 * announce gate waited 25 s under a 40 s outer, which left no room for the
 * command it spawns to be slow *and* fail with its own message.
 *
 * The shape is mechanical, so the TypeScript compiler parses each file as AST
 * rather than matching text. For every `test(...)` in every test file — the
 * vitest suite under `tests/` and the Bun-run harness self-tests under
 * `.harness/tests/` — the outer budget is the trailing argument, the
 * `{ timeout }` option, or the global `testTimeout` when neither is declared;
 * the inner budgets are the `timeout:` options and `setTimeout(…, N)` bounds in
 * its body. A test whose largest inner budget meets or exceeds its outer one
 * is the defect.
 *
 * **Not a sum, a maximum**, and that is a deliberate weakening: two sequential
 * children of 60 s each under a 100 s outer is a real hazard this will not
 * catch. Summing would demand knowing which inner waits are sequential and which
 * are alternatives on one path, which needs the control flow rather than the
 * text. The property asserted is the one that can be read honestly: no single
 * delegated wait may outlive the gate waiting on it.
 *
 * ### Support helpers and remaining blind spots
 *
 * Helper functions imported from `tests/support/*.ts` (such as
 * `tests/support/search.ts`'s `openSearch`/`waitStatusEquals`/`waitStatusNot`
 * and `tests/support/graph-runtime.ts`'s `waitForStatus`/`waitForAnswer`/
 * `waitForCenter`/`waitForReplyCount`) are parsed from their TypeScript
 * signatures and scanned for `timeout:` options, `timeout = N` parameter
 * defaults, and `setTimeout(…, N)` bounds. Each call inside a test body is
 * measured at the helper's `timeout` parameter position: a numeric-literal or
 * file-level-constant override replaces the helper's default, so an oversized
 * `waitForStatus(page, loc, 200_000)` cannot hide behind the helper's default
 * budget. Calls without an override contribute the helper's maximum inner
 * budget.
 *
 * Remaining blind spots: file-local module helpers (e.g.
 * `preview-server.test.ts`'s `fetchPath` or `.harness/tests/check.test.ts`'s
 * `harness()`), `page.waitForTimeout(N)`, timeout expressions other than
 * numeric literals and file-level constants (including shorthand `{ timeout }`
 * options in test bodies), helper-to-helper calls inside `tests/support/*.ts`,
 * and hook `timeout:` options remain outside this window.
 */
test('no gate budgets an inner wait longer than its own', () => {
  // Recursive, because `vitest.config.ts` includes `tests/**/*.test.ts` and a
  // flat `readdirSync` missed `tests/support/css-cascade.test.ts` — one file of
  // 33, read by the suite and not by this gate.
  const files: string[] = [];
  const collect = (directory: string, relative: string): void => {
    for (const entry of readdirSync(new URL(`${directory}/${relative}`, ROOT), { withFileTypes: true })) {
      if (entry.isDirectory()) collect(directory, `${relative}${entry.name}/`);
      else if (entry.name.endsWith('.test.ts')) files.push(`${directory}/${relative}${entry.name}`);
    }
  };
  // `.harness/tests/` runs under Bun rather than vitest, but the budget rule is
  // the same: a test that spawns the runner must outlive the child it delegates to.
  for (const directory of ['tests', '.harness/tests']) collect(directory, '');
  assert.ok(files.length > 30, `only ${files.length} test files were found, so this gate read almost nothing`);
  assert.ok(
    files.some((file) => file.startsWith('.harness/tests/')),
    'the harness self-tests were not read, so their budgets went unmeasured',
  );

  const scanner = createTimeoutBudgetScanner();
  for (const file of files) scanner.addFile(file, readFileSync(new URL(file, ROOT), 'utf8'));
  const scan = scanner.finish();

  // Non-vacuity, and it has to be **per extractor**. The first version asserted
  // one count over both, and measured, deleting the whole `setTimeout` half left
  // 17 of 19 — green. A planted regression that only that half could see was
  // then missed with the control still passing, which is exactly
  // `docs/gate-reading.md` case 4: a control that cannot distinguish an intact
  // instrument from a half-blinded one is measuring neither.
  //
  // Measured on the tree that wrote this: 133 files, 1485 tests parsed, 86
  // `timeout:` options, 3 `setTimeout` bounds, 49 support-helper calls, and 14
  // call-site timeout overrides read. The thresholds sit below those so a gate
  // added tomorrow does not redden them, and far enough above zero that a
  // broken extractor cannot satisfy one.
  assert.ok(scan.parsed > 500, `only ${scan.parsed} tests were parsed at all, so the window never closed properly`);
  assert.ok(scan.examined.option >= 20, `only ${scan.examined.option} \`timeout:\` options were read`);
  assert.ok(scan.examined.setTimeout >= 2, `only ${scan.examined.setTimeout} \`setTimeout\` bounds were read`);
  assert.ok(scan.examined.supportHelper >= 20, `only ${scan.examined.supportHelper} support-helper timeout calls were read`);
  assert.ok(
    scan.examined.callSiteOverride >= 7,
    `only ${scan.examined.callSiteOverride} support-helper call-site timeout overrides were read`,
  );
  assert.deepEqual(scan.offenders, [], `a gate cannot fail with its own message:\n${scan.offenders.join('\n')}`);
});

test('a support-helper call-site timeout override larger than its test budget is rejected', () => {
  const scanner = createTimeoutBudgetScanner();
  scanner.addFile(
    'tests/__timeout_override_probe__.test.ts',
    [
      "import { waitForStatus } from './support/graph-runtime.ts';",
      '',
      "test('oversized wait', async ({ page }) => {",
      "  await waitForStatus(page, 'loading', 200_000);",
      '}, 120_000);',
    ].join('\n'),
  );
  const scan = scanner.finish();
  assert.equal(scan.offenders.length, 1);
  assert.match(scan.offenders[0]!, /^tests\/__timeout_override_probe__\.test\.ts:4\b/);
  assert.match(scan.offenders[0]!, /waitForStatus/);
  assert.match(scan.offenders[0]!, /waits 200000 ms inside a 120000 ms budget/);
});

/**
 * The one code-region exemption, and the limit it must not grow past.
 *
 * `CODE_EXEMPT` drops only the unresolved-wikilink rule, because a note may
 * document Obsidian syntax inside a fence. Adding `absolute local path` there
 * was measured taking a real host path in a pasted shell transcript with it.
 * Math no longer needs its own exemption: every expression is MathML at build
 * time, so no TeX source and no path-shaped backslash reaches the page.
 */
test('the code exemption does not grow the absolute-path rule', () => {
  const source = readFileSync(new URL('scripts/scan-residue.ts', ROOT), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  // `CODE_EXEMPT` must not have grown the path rule, which is the wider fix that
  // was measured taking a real bash-fence path with it.
  const codeExempt = /CODE_EXEMPT\b[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(code)?.[1] ?? '';
  assert.ok(
    codeExempt.includes("'unresolved [[wikilink]]'"),
    'the CODE_EXEMPT extraction matched no set, so its forbidden-member assertion would pass vacuously',
  );
  assert.ok(
    !codeExempt.includes('absolute local path'),
    'CODE_EXEMPT now exempts absolute paths in every code region — a pasted shell transcript ' +
      'carrying a real host path would stop being reported',
  );
});

test('every workflow job is bounded, deduplicated, and calls third-party actions by commit SHA', () => {
  // A tag on a third-party action can be moved to different code after review;
  // a 40-character SHA cannot. Local actions (`./…`) are this repository's own
  // code at the checked-out commit and need no pin. Every job also carries a
  // timeout, so a hang fails in bounded time instead of the six-hour default,
  // and a concurrency group, so superseded pull-request runs are cancelled.
  const directory = new URL('.github/workflows/', ROOT);
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length >= 3, `only ${files.length} workflow files found, so this gate is reading the wrong place`);
  let usesSeen = 0;
  for (const file of files) {
    const text = readFileSync(new URL(file, directory), 'utf8');
    const workflow = parseYaml(text) as {
      jobs?: Record<string, { 'timeout-minutes'?: unknown; concurrency?: unknown; steps?: { uses?: string }[] }>;
    };
    const jobs = Object.entries(workflow.jobs ?? {});
    assert.ok(jobs.length > 0, `${file}: declares no jobs`);
    for (const [name, job] of jobs) {
      assert.equal(typeof job['timeout-minutes'], 'number', `${file}: job ${name} has no timeout-minutes`);
      assert.ok(job.concurrency, `${file}: job ${name} has no concurrency group`);
      // Spelled per job rather than through `github.job`, which job-level
      // `concurrency` cannot read: measured on PR #12, both action-parity jobs
      // resolved one group and `shallow-clone-refusal` was cancelled at 0 steps
      // by its sibling. The job's own name in the group is what keeps them apart.
      const group = (job.concurrency as { group?: string }).group ?? '';
      assert.ok(!group.includes('github.job'), `${file}: job ${name} keys its concurrency group on github.job`);
      assert.ok(group.includes(name), `${file}: job ${name}'s concurrency group does not name the job`);
      for (const step of job.steps ?? []) {
        if (step.uses === undefined || step.uses.startsWith('./')) continue;
        usesSeen += 1;
        assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${file}: ${step.uses} is not pinned to a commit SHA`);
      }
    }
    // The resolved release travels as a trailing comment, which is what
    // Dependabot rewrites alongside the SHA and what a reviewer reads.
    for (const line of text.split('\n')) {
      if (/^\s*-?\s*uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}/.test(line)) {
        assert.match(line, /# v\d+\.\d+\.\d+\s*$/, `${file}: a pinned action carries no # vX.Y.Z comment: ${line.trim()}`);
      }
    }
  }
  assert.ok(usesSeen > 0, 'no third-party action was read, so the pin rule held vacuously');
});
