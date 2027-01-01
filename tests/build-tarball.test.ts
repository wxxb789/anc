/**
 * The gates over the staged package: what `compilePackage` produces is exactly
 * the directory `npm pack` runs in, so what is measured here is what ships, with
 * no network. One type-checked compile serves every gate in this file.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, test } from 'vitest';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';

import { compilePackage } from '../scripts/compile-package.ts';
import { astroRegions, sourceFilesUnder } from './support/build-source.ts';
import { ROOT } from './support/cli.ts';
import { filesUnder } from './support/fs-tree.ts';
import { removeScratch } from './support/scratch.ts';

const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const staging = mkdtempSync(join(tmpdir(), 'anc-pack-'));
let compiled = 0;
let packed: string[] = [];

// A full type-checked compile competes with render-heavy gates for cores; the
// bound catches a hang, not a slow machine.
beforeAll(() => {
  ({ compiled } = compilePackage(staging));
  packed = filesUnder(staging);
}, 120_000);

afterAll(() => removeScratch(staging));

/**
 * The names a code file's template literals carry, read out of the parse.
 *
 * **Parsed rather than matched, for the reason {@link specifiersIn} states: a
 * regex has edges the language does not.** Widening the survivor scan's
 * character class to backticks was measured over the staged tree first, and it
 * reports 339 hits there — 309 of them the new backtick form, and 307 of those
 * comment prose naming a module between backticks: 282 in code and `.astro`
 * files (113 distinct literals) plus 25 in stylesheets, `README.md`,
 * `public/_headers` and `tsconfig.json`, which this helper never parses — 115
 * distinct literals over all 307.
 * The remaining 2 are template literals in code, one of which was the live
 * defect. An exemption table for the 307 is a taxonomy rather than an
 * instrument: every doc mention written afterwards would fail this gate until
 * it was added, and the failure would name a comment rather than a defect.
 *
 * A comment is not a node, so a name mentioned in prose is invisible here by
 * construction, and the only names that arrive are ones a template literal
 * would carry. A `TemplateExpression`'s holes are rendered `${…}`, so the
 * text of `` `src/scripts/${runtime}-disabled.ts` `` arrives as
 * `src/scripts/${…}-disabled.ts` — the form `astro.config.mjs` built its stub
 * path from before this gate was widened.
 *
 * **Only the carriers whose syntax has a template literal are read**, which is
 * the three extensions `compile-package.ts` rewrites over — measured on the
 * staged tree: 82 `.js`, 21 `.astro`, 2 `.mjs`, and no other file there is
 * code. The `.astro` regions are split by {@link astroRegions} for the
 * measured reason documented there.
 */
function templateLiteralsIn(source: string, filename: string): string[] {
  if (!/\.(?:js|mjs|astro)$/.test(filename)) return [];
  const found: string[] = [];
  for (const region of filename.endsWith('.astro') ? astroRegions(source) : [source]) {
    const parsed = ts.createSourceFile(filename, region, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isNoSubstitutionTemplateLiteral(node)) {
        found.push(node.text);
      } else if (ts.isTemplateExpression(node)) {
        found.push(node.head.text + node.templateSpans.map((span) => `\${…}${span.literal.text}`).join(''));
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }
  return found;
}

/**
 * The template literals {@link templateLiteralsIn} reads out of the staged tree
 * that are not stale references, each with the reason it is not one.
 *
 * One member, measured over the staged tree at `25c95dc`: the body of a thrown
 * message in `scripts/scan-residue.ts:893` that names the module its reader
 * should edit. It is a sentence handed to a person, never resolved or loaded,
 * and it is the only template literal in the tree besides the stub path that
 * was `astro.config.mjs`'s latent defect (`astro.config.mjs:87` at `25c95dc`).
 *
 * **The set is asserted live rather than trusted.** Every entry has to match a
 * literal the staged tree still carries, so an exemption whose subject is
 * renamed or deleted fails this gate instead of lingering as a claim about a
 * file that has changed. The two structural exemptions beside it — a
 * `!`-prefixed `files` entry and a `.d.ts` reference — are deliberate *by
 * shape* and cannot decay; a literal-keyed entry can, which is why this one is
 * checked rather than declared.
 */
const TEMPLATE_LITERAL_EXEMPT: Readonly<Record<string, string>> = {
  'add its extension to TEXT_EXTENSIONS or BINARY_EXTENSIONS in scripts/scan-residue.ts':
    'the body of an error message, naming the module its reader should edit',
};

/**
 * A version specifier that resolves to more than one version.
 *
 * Anything that is not an exact `1.2.3` — a caret, a tilde, an `x`, a
 * comparator, a range, a dist-tag, `*`. Written as "not exact" rather than as a
 * list of range operators on purpose: `docs/gate-reading.md`'s corollary about
 * enumerations is that a list is true the day it is written and silently false
 * afterwards, and npm's specifier grammar has more spellings than anyone
 * remembers.
 *
 * The tails follow semver: a prerelease (`-rc.1`), then optional build metadata
 * (`+build.5`), in that order and both admitted — each still names exactly one
 * version. An earlier form allowed only one tail, so it rejected the valid
 * `1.2.3-rc.1+build.5` while accepting `1.2.3+x`: inconsistent rather than
 * conservative, and a gate that refuses correct input is one somebody deletes.
 */
const isExact = (specifier: string): boolean =>
  /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(specifier);

test('the tarball ships compiled JavaScript and no TypeScript, source maps, or declarations', () => {
  // The property TK-24a exists for. Node **refuses** to strip types from any
  // file under `node_modules`
  // (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so a `.ts` file in the
  // tarball is not untidy — it is a build that dies at its first import in
  // somebody else's repository. An earlier version worked around that with a
  // `registerHooks` loader; compiling removes the restriction from the path
  // instead of circumventing it.
  //
  // Staged rather than packed, so this gate needs no network and no `npm pack`:
  // `compilePackage` produces exactly the directory `npm pack` is run in, so
  // what is measured here is what ships. Three absences, each its own failure:
  //
  // - `.ts` — the package does not run at all.
  // - `.map` — this repository's absolute paths and original sources would be
  //   published into a stranger's `node_modules`. `scripts/scan-residue.ts:89`
  //   already treats a `sourceMappingURL` in *built output* as fatal residue;
  //   shipping maps from the package is the same defect one layer up.
  // - `.d.ts` — dead weight. Nothing consumes this package as a library, which
  //   is why `exports` exposes only `./package.json` and the configuration
  //   schema an editor reads by path.
  assert.ok(compiled > 0, 'nothing was compiled, so the absences below hold vacuously');

  // The MIT notice has to travel with every copy, and the staging step skips
  // an entry that is missing rather than failing, so its presence is asserted
  // here, byte for byte, instead of being assumed.
  assert.ok(existsSync(join(staging, 'LICENSE')), 'the tarball carries no LICENSE, which MIT requires');
  assert.equal(
    readFileSync(join(staging, 'LICENSE'), 'utf8'),
    readFileSync(join(ROOT, 'LICENSE'), 'utf8'),
    'the tarball LICENSE differs from the repository LICENSE',
  );

  const forbidden: Record<string, string[]> = { '.ts': [], '.map': [], '.d.ts': [] };
  for (const file of sourceFilesUnder(staging, () => true)) {
    const path = relative(staging, file).replaceAll('\\', '/');
    // `.d.ts` first: it also ends in `.ts`, and reporting it as both would
    // name one file twice under two different reasons.
    const kind = path.endsWith('.d.ts') ? '.d.ts' : path.endsWith('.ts') ? '.ts' : path.endsWith('.map') ? '.map' : undefined;
    if (kind !== undefined) forbidden[kind]!.push(path);
  }

  for (const [extension, found] of Object.entries(forbidden)) {
    assert.deepEqual(
      found,
      [],
      `the tarball carries ${found.length} ${extension} file(s), which it must not: ${found.slice(0, 5).join(', ')}`,
    );
  }

  // The repository harness is not product code. `.harness/` is not a `files`
  // root, and this asserts the staging step did not acquire one some other
  // way — a dot-directory a packer copies by accident is exactly the kind of
  // leak the allowlist is meant to make impossible.
  const harness = sourceFilesUnder(staging, () => true)
    .map((file) => relative(staging, file).replaceAll('\\', '/'))
    .filter((path) => path === '.harness' || path.startsWith('.harness/'));
  assert.deepEqual(harness, [], `the tarball carries repository harness files: ${harness.slice(0, 5).join(', ')}`);

  // Non-vacuity, and the other half of the property: the compiled output has
  // to actually be there. A staging directory that emitted nothing would
  // satisfy all three absences perfectly.
  const emitted = sourceFilesUnder(staging, (path) => path.endsWith('.js'));
  assert.ok(
    emitted.length >= compiled,
    `${compiled} TypeScript files were compiled but only ${emitted.length} .js files reached the ` +
      'package, so something was compiled and then lost',
  );

  // And **no file in the tarball** may still name a `.ts` file in a quoted
  // string or in a template literal. `tsc` rewrites
  // the specifiers in what it compiles; the `.astro` components and the two
  // `.mjs` files are rewritten by `compile-package.ts` because no compiler
  // sees them. Measured: with only a `.js` sibling present, Vite does *not*
  // fall back from a `.ts` specifier — the build fails outright — so an
  // unrewritten specifier is a broken packaged build rather than a cosmetic
  // inconsistency.
  //
  // Every file, not a list of extensions. An earlier version of this gate
  // filtered to `.astro|.mjs|.js` and so could not see `package.json`, whose
  // `scripts` named six `.ts` files the tarball does not carry — the exact
  // defect this gate exists to catch, sitting in the one file every consumer
  // reads, invisible because of the filter. A gate that measures a subset of
  // its stated property is worse than none, because it reports success.
  //
  // The quoted half is a raw pattern over every file, as it was. The template
  // half is read from the parse by {@link templateLiteralsIn}, and the reason
  // is that measurement rather than taste: over the staged tree at `25c95dc`
  // the raw widened pattern reports 339 hits, 309 of them backticked, 307 of
  // those comments — 115 distinct literals (113 in code and `.astro` files)
  // needed exemption entries, and the one that mattered was the stub path
  // (`astro.config.mjs:87` at `25c95dc`), the `TemplateExpression` case the
  // helper's doc names. Parsing removes the taxonomy and keeps the
  // subject: what can hide a path is a template literal, and only a file
  // whose syntax has one can carry it.
  //
  // Five forms stay outside both this gate and `compile-package.ts`'s rewrite,
  // named rather than implied. Two are deliberate — naming a `.ts` path is
  // their job: a `package.json` `files` entry that *excludes* a source
  // (`"!scripts/build-site.ts"`), and a `.d.ts` reference in `tsconfig.json`,
  // which resolves nothing at run time. The third is a `.ts` path no single
  // literal carries: concatenated pieces (`'src/x.' + 'ts'`) or a regex literal
  // — the historical defect `compile-package.ts` names (`/…diagram\.ts$/`).
  // The fourth is a template expression in an `.astro` *markup* body, which
  // the region split above leaves out — `src/pages/notes/[slug].astro`'s markup
  // carries one. The fifth is a backticked name in a file the template half
  // never parses (the 25 prose hits the helper's doc counts). One template
  // literal is exempt on top of those, in {@link TEMPLATE_LITERAL_EXEMPT},
  // asserted live — decayed entries fail this gate.
  const stale: string[] = [];
  const exemptedTemplateLiterals = new Set<string>();
  for (const file of sourceFilesUnder(staging, () => true)) {
    const path = relative(staging, file).replaceAll('\\', '/');
    const text = readFileSync(file, 'utf8');
    for (const [, specifier] of text.matchAll(/['"]([^'"`\n]*?\.ts)['"]/g)) {
      if (specifier.startsWith('!') || specifier.endsWith('.d.ts')) continue;
      stale.push(`${path} → ${specifier}`);
    }
    for (const literal of templateLiteralsIn(text, path)) {
      if (!literal.endsWith('.ts')) continue;
      if (Object.hasOwn(TEMPLATE_LITERAL_EXEMPT, literal)) {
        exemptedTemplateLiterals.add(literal);
        continue;
      }
      stale.push(`${path} → ${literal} (a template literal)`);
    }
  }
  const decayed = Object.entries(TEMPLATE_LITERAL_EXEMPT).filter(([literal]) => !exemptedTemplateLiterals.has(literal));
  assert.deepEqual(
    decayed,
    [],
    'these template-literal exemptions match nothing in the staged tree any more, so each is a claim ' +
      `about a file that has changed:\n  ${decayed.map(([literal, reason]) => `${literal} — ${reason}`).join('\n  ')}`,
  );
  assert.deepEqual(stale, [], `these specifiers still name a .ts file the tarball does not carry:\n  ${stale.join('\n  ')}`);

  // The published post-deploy checker ships outside `bin/anc.mjs`'s trace, so
  // invoke its compiled entrypoint directly in the staged package (which has
  // no `node_modules` / `devDependencies`) to prove neither sibling helper
  // eagerly loads `playwright` or dev-only modules before parsing arguments.
  const deployedCheck = spawnSync(
    process.execPath,
    [join(staging, 'scripts', 'check-deployed-site.js'), '--help'],
    { cwd: staging, encoding: 'utf8' },
  );
  assert.equal(
    deployedCheck.status,
    0,
    `compiled check-deployed-site.js --help failed in staged package:\n${deployedCheck.stdout}${deployedCheck.stderr}`,
  );
  assert.match(
    deployedCheck.stdout,
    /Usage: node scripts\/check-deployed-site\.(?:ts|js) --origin <url>/,
    `compiled check-deployed-site.js --help printed unexpected output:\n${deployedCheck.stdout}`,
  );
});

test('the packaged manifest pins every dependency to one exact version', () => {
  // The property, measured on the artifact rather than on the source: the
  // manifest that reaches a consumer must name one version per dependency, so
  // `npx <name>@<version>` twice resolves the same tree twice.
  //
  // Staged rather than packed, as the file header says:
  // `compilePackage` produces exactly the directory `npm pack` runs in, so what
  // is read here is what ships — no network and no registry needed. Verified
  // through the shipped path as well: the real tarball was packed, installed
  // into a scratch project with `npm install`, and all 11 dependencies resolved
  // to the exact declared version, drift 0.
  const manifest = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8')) as Record<
    string,
    Record<string, string> | undefined
  >;

  // **Every kind npm installs, not only `dependencies`.** A reviewer added an
  // `optionalDependencies` caret range and watched it ship verbatim while this
  // gate stayed green: npm installs optional dependencies by default, so a
  // range there is exactly the unpinned tree this ticket exists to remove,
  // with the gate reporting the hole as closed. `peerDependencies` is
  // deliberately not included — a peer range describes what a host must
  // provide, and pinning it would refuse hosts this package works with.
  const dependencies: Record<string, string> = {
    ...manifest['dependencies'],
    ...manifest['optionalDependencies'],
  };
  assert.ok(
    Object.keys(dependencies).length > 0,
    'the staged manifest declares no dependencies, so this scan looked at nothing',
  );

  const floating = Object.entries(dependencies)
    .filter(([, specifier]) => !isExact(specifier))
    .map(([name, specifier]) => `${name}: ${specifier}`);

  assert.deepEqual(
    floating,
    [],
    'these dependencies ship to a consumer as ranges, so two installs of the same published ' +
      `version can resolve two different trees:\n  ${floating.join('\n  ')}`,
  );

  // The pin must be the version this repository actually resolved, not merely
  // *some* exact version. A rewrite that pinned the wrong thing would satisfy
  // the shape check above perfectly.
  const lock = parseYaml(readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8')) as {
    importers?: Record<
      string,
      {
        dependencies?: Record<string, { version?: string }>;
        optionalDependencies?: Record<string, { version?: string }>;
      }
    >;
  };
  const importer = lock.importers?.['.'];
  const locked = { ...importer?.dependencies, ...importer?.optionalDependencies };
  const wrong = Object.entries(dependencies)
    .filter(([name, pinned]) => (locked[name]?.version ?? '').split('(')[0] !== pinned)
    .map(([name, pinned]) => `${name}: staged ${pinned}, lockfile ${locked[name]?.version}`);
  assert.deepEqual(
    wrong,
    [],
    `the staged manifest pins versions this repository never resolved:\n  ${wrong.join('\n  ')}`,
  );

  // Non-vacuity, and it is the assertion that keeps the rest honest: the
  // *source* manifest must still carry ranges. Every check above passes
  // trivially if `package.json` were pinned by hand — which is the shape this
  // ticket was told not to produce, since a hand-written list is stale the
  // first time somebody runs `pnpm update`. The rewrite has to be doing work.
  const ranges = Object.values({
    ...MANIFEST.dependencies,
    ...MANIFEST.optionalDependencies,
  }).filter((specifier) => !isExact(specifier));
  assert.ok(
    ranges.length > 0,
    'package.json declares no ranges at all, so the staging rewrite pins nothing and this gate ' +
      'would pass with the rewrite deleted',
  );
});

test('the tarball carries no lockfile, because npm would ignore it', () => {
  // Recorded as a gate rather than as a comment, because it is the reason the
  // manifest rewrite exists and it is a fact about *npm* that a future version
  // could change. npm 12's `package-lock-json.md` states `npm-shrinkwrap.json`
  // "is no longer read or written", and that one shipped inside a dependency's
  // tarball "is ignored"; `npm-packlist` force-excludes every lockfile spelling.
  //
  // Measured on npm 12.0.2: a probe package carrying `npm-shrinkwrap.json`
  // packed without it, with and without a `files` entry naming it. So a lockfile
  // staged here would be silently dropped — and if it were *not* dropped it
  // would be ignored at install, which is worse: a pin that looks present and
  // does nothing.
  //
  // **The staged tree is the subject, not the manifest's text.** An earlier
  // version asked whether `package.json` *mentioned* a lockfile spelling, and a
  // reviewer left it green by copying a real `pnpm-lock.yaml` into the staged
  // directory — the file present, the gate satisfied. `docs/gate-reading.md`
  // case 4: the instrument had its own private route to the answer and never
  // looked at the thing.
  assert.ok(packed.length > 0, 'the packer staged nothing, so this scan looked at no files');
  assert.ok(
    packed.includes('package.json'),
    'the staged tree has no package.json, so it is not the artifact this gate means to inspect',
  );

  const lockfiles = packed.filter((file) =>
    /(?:^|\/)(?:npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(file),
  );
  assert.deepEqual(
    lockfiles,
    [],
    'the tarball carries a lockfile, and npm ignores one shipped inside a package — so a pin ' +
      `resting on it would look present and do nothing:\n  ${lockfiles.join('\n  ')}`,
  );
});

test('action.yml is in no tarball this package produces', () => {
  assert.ok(packed.length > 0 && packed.includes('package.json'));
  assert.deepEqual(packed.filter((file) => file.endsWith('action.yml')), []);
});
