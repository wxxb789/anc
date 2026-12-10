// @ts-check
import { defineConfig } from 'astro/config';
import { readFileSync } from 'node:fs';
import { wasmModuleUrl } from './src/lib/wasm-asset.ts';
import { configuredSnapshotWorkspace } from './src/lib/snapshot.ts';
import { resolve } from 'node:path';
import { configForBuild } from './scripts/load-config.ts';

/**
 * The private snapshot workspace this build staged into.
 *
 * The empty-as-unset choice lives in `configuredSnapshotWorkspace`, shared with
 * `snapshot-reader.ts`; the `??` this line used to carry resolved an empty
 * value to the working directory while the reader fell back to the default, so
 * the binding below was substituted as `null` and the Worker silently never
 * started.
 */
const SNAPSHOT_WORKSPACE = resolve(process.cwd(), configuredSnapshotWorkspace(process.env['SNAPSHOT_WORKSPACE']));

/** Read once: the binding and its module URL come from the same file. */
const STAGED_WASM = readStaged('wasm.json');

/**
 * Read one staged binding from the private snapshot workspace.
 *
 * The design calls for a private generated binding rather than a public manifest
 * (`docs/core-design/build-and-runtime.md`). `vite.define` substitutes the
 * digest-named same-origin URLs into the hashed client/worker bundles at build
 * time: it carries no local path and no corpus data, and a build with no staging
 * (dev, unit tests) substitutes `null`, so the Worker fails closed and fetches
 * nothing. A virtual module was tried first and rejected: Vite's worker
 * environment did not run the plugin's resolver for it.
 *
 * @param {string} name
 * @returns {Record<string, any> | null}
 */
function readStaged(name) {
  try {
    return JSON.parse(readFileSync(resolve(SNAPSHOT_WORKSPACE, name), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * THE ONE PLACE A SITE'S PUBLIC ORIGIN IS WRITTEN DOWN.
 *
 * **`.localhost` rather than `.invalid`, and the change is the point of
 * TK-31.** RFC 6761 reserves `.localhost` and requires resolvers to map the
 * name *and all its subdomains* to loopback, so this is a name that cannot
 * resolve to anybody else's server — the property `.invalid` was chosen for —
 * and that additionally *works*: a preview build's canonical links, feed, and
 * sitemap all point at a local origin a browser can actually follow.
 *
 * The value it replaced was this project's own name under `.invalid`, which was safe and
 * was still one owner's name on every stranger's site. That is the whole of
 * plan decision D2. `.invalid` was never wrong about *safety* — TK-24's gate
 * was right that a reserved name cannot misdirect a crawler — it was wrong
 * about *whose*, and a default that belongs to nobody is what this ticket owes
 * every user who configures nothing.
 *
 * **Deliberately no port**, per plan §5.5: a canonical URL, a feed id, and a
 * `<loc>` should not carry a development port, and they are not deployable
 * anyway. `astro dev` serves `http://localhost:4321/` regardless; what this
 * governs is the absolute URLs written *into* the built documents.
 *
 * **This is a preview origin, not a publishable one, and nothing here can tell
 * the difference.** A site built with it is complete and correct and obviously
 * local at a glance — which is a property `.invalid` gave up by producing URLs
 * that looked plausible. Refusing to *deploy* it belongs to the deploy step,
 * which this repository does not have and does not perform.
 *
 * **A user's own `publish.config.yaml` overrides it, and this stays the
 * fallback rather than moving into the loader.** That is the point of the
 * arrangement rather than an accident of it: a build of *this* repository, and
 * a stranger's build before they have configured anything, both need an origin,
 * and there is exactly one place to read it from. `scripts/load-config.ts`
 * deliberately returns `undefined` for an unconfigured origin — a default there
 * would be a second home for this value. `tests/metadata.test.ts` fails if the
 * host appears in any file under `src/`, `scripts/`, `tests/`, or `public/`
 * other than this one.
 */
const DEFAULT_ORIGIN = 'http://publish.localhost/';

/**
 * The user's configuration, read once at config evaluation.
 *
 * `configForBuild` resolves the directory from `PUBLISH_CONFIG_DIR`, falling
 * back to the working directory. A packaged build has already changed its
 * working directory to the installed package by the time this runs, which is
 * why the variable exists at all; `bin/anc.mjs` documents the
 * same boundary for `CONTENT_ARTIFACT`. For a build of *this* repository the
 * fallback is the repository root — so a `publish.config.yaml` committed here
 * would reconfigure this repository's own build, which is the honest
 * description and not a bug: this repository is the tool, and there is no such
 * file in it.
 *
 * A malformed config stops the build before a single page is generated — the
 * ordering `docs/plans/ssg-generalisation-plan.md` §4.3 asks for, where a config
 * error cannot be masked by a build that otherwise succeeded.
 *
 * **Caught rather than thrown, because this module scope has no boundary above
 * it that knows how to print one.** `bin/anc.mjs` prints a
 * `BuildFailure`'s own message and nothing else; a `astro build` or `astro dev`
 * run directly has only Astro's config loader, which was measured printing the
 * composed message *plus* a stack trace carrying four absolute host paths —
 * `at refuse (Q:/…/scripts/load-config.ts:313:8)` and three more. TK-25 §2.3
 * forbids a discovered filesystem path on that stream, and `astro dev`
 * evaluates this same scope, so the leak is not confined to the packaged path.
 * Printing the message and exiting keeps the diagnostic and drops the trace.
 */
function loadUserConfig() {
  try {
    return configForBuild();
  } catch (error) {
    // Only a message composed under the disclosure rule may be printed. Anything
    // else is a string this project did not write, on a world-readable stream.
    if (error instanceof Error && error.name === 'BuildFailure') {
      console.error(error.message);
    } else {
      console.error('the configuration file could not be read');
    }
    process.exit(1);
  }
}

const config = loadUserConfig();

/**
 * Hand the configured title to the page modules.
 *
 * `src/lib/site.ts` reads it from here and cannot read it from anywhere else:
 * importing `scripts/load-config.ts` from `src/lib/` breaks the build, because
 * Astro evaluates that module out of `dist/.prerender/` and the loader's
 * dependency reads `../package.json` relative to its own URL — measured,
 * `ENOENT: … dist\.prerender\package.json` at "generating static routes". The
 * variable is the same seam `CONTENT_ARTIFACT` already uses across the same
 * boundary, and that module documents the mechanism at length.
 *
 * Set here rather than in `bin/anc.mjs` because this is the
 * one scope that runs for *every* way a build starts — the packaged binary,
 * `astro build` in a checkout, and `astro dev` — and each of them needs the
 * title. `config.title` always holds a value: `loadConfig` applies its own
 * default when the user configured nothing, which is why there is no `??` here
 * and why an unconfigured build still gets a legible name.
 *
 * **The name is spelled out rather than imported, deliberately.** Importing
 * `SITE_TITLE_VARIABLE` from `src/lib/site.ts` would evaluate that module here,
 * at config time, *before* this line runs — so its `SITE_NAME` would be
 * computed from an unset variable, giving one process two module instances that
 * disagree about the site's name. A literal has no such ordering. The cost is a
 * second copy of the spelling, and it is paid the way this repository already
 * pays it for `theme-init.js`: `tests/site-identity.test.ts` reads both files
 * and fails if they name different variables, so a rename cannot half-apply.
 */
process.env['PUBLISH_SITE_TITLE'] = config.title;

// https://astro.build/config
export default defineConfig({
  site: config.origin ?? DEFAULT_ORIGIN,
  output: 'static',
  trailingSlash: 'always',
  vite: {
    // Named so Vite hands its rolldown resolver an absolute path. Without it,
    // the programmatic `astro build()` this package runs — and the dev-server
    // app vitest starts — fail with `Tsconfig not found
    // astro/tsconfigs/strict` on Windows, while the CLI build resolves the same
    // file by discovery. Against the project root it names the one tsconfig the
    // build reads.
    tsconfig: 'tsconfig.json',
    define: {
      __ANC_SNAPSHOT_BINDING__: JSON.stringify(readStaged('binding.json')),
      __ANC_WASM_BINDING__: JSON.stringify(STAGED_WASM),
      __ANC_WASM_MODULE_URL__: JSON.stringify(STAGED_WASM?.['moduleUrl'] ?? wasmModuleUrl()),
    },
    build: {
      // Load-bearing for the CSP, not a size preference. Above 0, Vite inlines
      // a small `?url` asset as a `data:` URL — and `src/scripts/theme-init.js`
      // is exactly that, imported by `Layout.astro`. A `data:` script violates
      // `script-src 'self'`, so the theme would never apply. The
      // `every script is loaded from this origin` test in
      // `tests/built-output.test.ts` fails if this is ever raised.
      assetsInlineLimit: 0,
    },
  },
});
