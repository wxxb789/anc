# Repository harness

`pnpm run verify` points to `bun run .harness/check.ts`. CI
(`.github/workflows/verify.yml`) runs that alias once per matrix shard;
`tests/verify.test.ts` parses the workflow with `yaml` and fails if any job/step
can be disabled, sets `continue-on-error`, or restates a gate.

## Sharding

CI runs the gate as a matrix: each `verify-shard` job runs
`pnpm run verify --shard=i/n`, and the `verify` job (the check name to require)
fails unless all of them succeeded. Without `--shard` nothing changes.

| Check | Under `--shard=i/n` |
| --- | --- |
| `scan-secrets` | every shard: each needs its own `dist/` |
| `test` | every shard, as `vitest run --shard=i/n` |
| all others | shard 1 only |

`sharding` on a check in `check.ts` declares the first two; a new check that
declares nothing runs on shard 1, so it cannot run nowhere. Test files are
assigned by cost rather than by vitest's path hash
(`tests/support/shard-sequencer.ts`, weights in `shard-weights.ts`).
`--list --shard=i/n` prints one shard's checks.

A sharded run reprints the reporter's line for every test file that passed, so a
green CI log says what each file cost. `shard-weights.ts` is generated from those
lines; refresh it when the shards' wall times drift apart:

```sh
gh run list --workflow verify.yml --branch main --status success --limit 1
gh run view <run-id> --log > "$TEMP/verify.log"
bun .harness/shard-weights.ts "$TEMP/verify.log"
```

It takes any number of logs (a file timed more than once costs its median), drops
files that are gone, and writes nothing unless every test file was timed.

The shard count is written once, as `matrix.shard` in `verify.yml`, and must be
`1..n`. A shard's verdict is partial by construction: its report says
`[shard i/n]`.

The harness runs on Bun (pinned by SHA and `bun-version` in workflows). The
product (`scripts/`, `bin/anc.mjs`, Astro build, Vitest suite) stays on the
Node `.nvmrc` pins under `pnpm`; packaged smoke resolves native `node` on PATH.

## Commands

| Command | Runs |
| --- | --- |
| `pnpm run verify` | all checks (`ci` group), concurrently unless ordered by `needs` |
| `pnpm run verify --shard=2/8` | one CI shard's part of the gate |
| `bun run .harness/check.ts --group fast` | `lint`, `eol`, `lockfile-hygiene`, `source-loc` |
| `bun test --parallel ./.harness/tests` | harness self-tests (`./` required by Bun) |
| `bun run .harness/check.ts --list` | check ids, titles, and groups |
| `bun run .harness/check.ts --json` | `{schema_version, ok, partial, checks}`; a cached check also carries `cached` |
| `bun run .harness/check.ts --full` | every check and test file, reading no cached verdict |
| `bun run .harness/check.ts --help` | usage |

Root resolves from `import.meta.url` via `realpathSync.native()`, working from
root, subdirs, and `$TEMP`. Malformed invocations print usage to stderr and
exit `2` without running checks.

The self-tests are bound by process start-up (`git`, stand-in runners), so the
process-heavy ones use `test.concurrent` from `bun:test` (`node:test` under Bun
has none). Keep a new one independent: copy a template repository with
`tests/repositories.ts`, never share a mutable one, and declare only the tools the assertion
is about, since each version probe is another process.

## Local verdict cache

Off CI, a passing verdict is remembered by the content of what produced it, so
an unchanged check is reported `PASS (cached <key8>)` instead of run again
(`lib/cache.ts`). It lives in `git rev-parse --git-path anc-verify-cache`; delete
that directory to forget everything.

- **CI never reads or writes it** (any non-empty `CI`), and `--full` never reads
  it. Use `--full` before trusting a result you have reason to doubt.
- Only `PASS` is stored, and only if the inputs digest the same after the run.
- A key covers the tracked and untracked-but-not-ignored files a check declares
  (index entry and working-tree bytes), the ignored files the toolchain reads
  (`src/data/content.json`, `.env*`), tool versions, the installed dependency
  lockfile, build-relevant environment variables, and the harness itself.
- A check with no declared inputs is never cached. Setting a variable that
  points at other inputs (`CONTENT_ARTIFACT`, `PUBLISH_CONFIG_DIR`,
  `SNAPSHOT_WORKSPACE`, `ANC_BENCHMARK_TARBALL`, `FONTCONFIG_*`) disables it.
- `scan-secrets` also requires `dist/` to be byte-for-byte what it wrote.

`test` is selected per file (`lib/test-selection.ts`): a file runs again when
anything it can depend on changed.

| The file's closure | Its key covers |
| --- | --- |
| imports only | its static imports, the Vitest setup imports, manifests, and repository paths it names |
| spawns a process or worker, drives a browser or bundler, imports by a computed name, or is in `lib/dist-tests.ts` | the above, root build files, `tests/fixtures/`, all of `src/`, `bin/`, `public/`, `schema/` and `astro.config.mjs`, and the `scripts/` modules reached by import from those sources, from `scripts/build-site.ts`, and from the test (following every source file a reached module names, such as a script it spawns). A reached module that imports by a computed name widens this to every product file |
| runs `git ls-files` itself | every file |

A file that failed, was not reported, or whose imports cannot be resolved has no
record and runs again. **Limit:** selection is a static scan; a path assembled at
run time out of parts that name nothing is invisible to it. CI runs every file.

So a documentation edit reruns only the few gates that read prose, and a test
edit reruns that test. A product source edit reruns most of the suite, except
an edit to a `scripts/` module no build imports (benchmark, packaging and
measurement scripts), which reruns only the tests that run it.

## Checks

Reported in table order. Checks run concurrently; none declares a `needs` edge.
`test` is `gatedBy` `scan-secrets`: it starts beside the build, and if that does
not pass, `test` is `FAIL` (`blocked by scan-secrets; …`) whatever its own files
did. See [Suite beside the build](#suite-beside-the-build).

| id | What it proves |
| --- | --- |
| `lint` | `oxlint` reports nothing |
| `check` | `astro check` type-checks `src/`, `scripts/`, and `.harness/`, with its own Astro cache (`astro-check.config.mjs`) because it runs beside the build |
| `harness-test` | `bun test --parallel ./.harness/tests` — runner & lib contracts |
| `scan-secrets` | `node scripts/build-site.ts --scan-secrets` (`gitleaks 8.30.1` over `dist/`) |
| `test` | `vitest run` — product suite (some files read the `dist/` built above), file-selected off CI |
| `eol` | `git ls-files --eol` reports no `i/crlf` or `i/mixed` tracked file |
| `lockfile-hygiene` | `pnpm-lock.yaml` has no corporate mirrors (`visualstudio.com`, `pkgs.dev.azure.com`, `dev.azure.com`, `packagefeedproxy`, `ms-feed`) or `sha1-` hashes |
| `source-loc` | tracked hand-written source files stay `<= 1,000` LOC (excluding generated, vendored, fixture, and build outputs) |
| `gitleaks` | `gitleaks dir` with committed `.gitleaks.toml` (`SKIP` locally if absent; `FAIL` under `CI=true`) |

Inside `test`, most `anc` invocations are served by warm processes that keep
Astro imported (`tests/support/warm-cli.ts`, started by Vitest's `globalSetup`);
`tests/warm-cli.test.ts` requires their status, streams, and output bytes to
match a cold spawn's. `ANC_TEST_COLD=1` spawns the binary for every invocation,
which is the first thing to try when a gate fails only in the warm path.

## Suite beside the build

The build takes tens of seconds and most test files never read `dist/`, so the
suite does not wait for it. Three pieces keep the ones that do honest:

- **Which files wait.** `lib/dist-tests.ts`, the list `tests/verify.test.ts`
  holds complete. The runner passes it, with a signal file, in the suite's
  environment (`lib/dist-signal.ts`).
- **How they wait.** `tests/support/dist-wait-setup.ts`, a Vitest setup file,
  holds a listed file before it is imported, outside every test timeout, until
  the runner publishes the signal. If the gate did not pass, the file errors
  without running, so no test reads a stale or half-written `dist/`.
- **Who holds `dist/`.** The runner takes the `scripts/dist-lock.ts` lock once,
  before the build, and releases it after the suite exits; both children get
  `PUBLISH_DIST_LOCK_HELD=1` and do not take it again.

While the build runs, `WeightedSequencer` starts files that need no build first,
so a waiting file does not idle a worker. There is still one Vitest process with
the same `maxWorkers` (`cores - 2`, capped at 12), so from four cores up two stay
free for what runs beside it. `pnpm test` on its own waits for nothing.

Vitest evaluates `astro.config.mjs` as it starts, so under the runner its
`__ANC_*_BINDING__` defines come from whatever `.astro/snapshot` held then
(nothing on a fresh checkout), not from the build beside it. No test reads them
from there; one that needs a binding must stage its own.

## Fixture build

`pnpm run build:fixture` builds the fixture corpus with
`scripts/build-site.ts --scan-secrets`, runs only the test files in
`lib/dist-tests.ts` (guarded by `tests/verify.test.ts`), and rebuilds the
published `dist/` unless `CI=true`.

## Verdict & waivers

Statuses: `PASS`, `FAIL`, `SKIP`, `BOUNDARY`. All checks are required under
`CI=true` (non-`PASS` rewrites to `FAIL`; 0 executed is `FAIL`); locally
`gitleaks` may `SKIP` as `GATE: PASS (partial: gitleaks)`. No waivers exist.
Output: slowest-first timing, bounded failure lines, `GATE:` line. Exit codes:
`0` pass, `1` failure, `2` usage or missing required executable.

## Windows & platform limits

No `shell: true`: `.harness/lib/process.ts` resolves via `Bun.which`/`PATHEXT`,
quotes `.cmd`/`.bat` shims for `cmd.exe /d /s /c` (refusing `&|<>^%!"\r\n`),
captures stdio via temp files (no pipe-inheritance hang), normalizes CRLF→LF,
and tree-kills (`taskkill /T /F` / POSIX process group) on timeout or signal.
CI is Linux-only; Windows rules are proven by `.harness/tests/lib.test.ts`.

## `scripts/` split & dependencies

`scripts/` ships in `package.json:files` (`bin/anc.mjs` imports it) alongside
build/release scripts and `.github/scripts/install-gitleaks.ts`. Only repo
harness code lives here (`check.ts`, `build-fixture.ts`, `smoke-tarball*.ts`,
`release-changelog.ts`, `shard-weights.ts`, `lib/`); packaging gates assert no
`.harness/` file ships.
Harness runtime deps: none (Bun built-ins + Node stdlib).
