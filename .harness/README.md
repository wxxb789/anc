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
| `bun run .harness/check.ts --json` | `{schema_version, ok, partial, checks}` |
| `bun run .harness/check.ts --help` | usage |

Root resolves from `import.meta.url` via `realpathSync.native()`, working from
root, subdirs, and `$TEMP`. Malformed invocations print usage to stderr and
exit `2` without running checks.

## Checks

Reported in table order. Only `test` declares a need (`scan-secrets`); if that
fails, `test` is `FAIL` (`blocked by scan-secrets`).

| id | What it proves |
| --- | --- |
| `lint` | `oxlint` reports nothing |
| `check` | `astro check` type-checks `src/`, `scripts/`, and `.harness/` |
| `harness-test` | `bun test --parallel ./.harness/tests` — runner & lib contracts |
| `scan-secrets` | `node scripts/build-site.ts --scan-secrets` (`gitleaks 8.30.1` over `dist/`) |
| `test` | `vitest run` — product suite (reads `dist/` built above) |
| `eol` | `git ls-files --eol` reports no `i/crlf` or `i/mixed` tracked file |
| `lockfile-hygiene` | `pnpm-lock.yaml` has no corporate mirrors (`visualstudio.com`, `pkgs.dev.azure.com`, `dev.azure.com`, `packagefeedproxy`, `ms-feed`) or `sha1-` hashes |
| `source-loc` | tracked hand-written source files stay `<= 1,000` LOC (excluding generated, vendored, fixture, and build outputs) |
| `gitleaks` | `gitleaks dir` with committed `.gitleaks.toml` (`SKIP` locally if absent; `FAIL` under `CI=true`) |

Inside `test`, most `anc` invocations are served by warm processes that keep
Astro imported (`tests/support/warm-cli.ts`, started by Vitest's `globalSetup`);
`tests/warm-cli.test.ts` requires their status, streams, and output bytes to
match a cold spawn's. `ANC_TEST_COLD=1` spawns the binary for every invocation,
which is the first thing to try when a gate fails only in the warm path.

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
CI is Linux-only; Windows rules are proven by `.harness/tests/check.test.ts`.

## `scripts/` split & dependencies

`scripts/` ships in `package.json:files` (`bin/anc.mjs` imports it) alongside
build/release scripts and `.github/scripts/install-gitleaks.ts`. Only repo
harness code lives here (`check.ts`, `build-fixture.ts`, `smoke-tarball*.ts`,
`release-changelog.ts`, `lib/`); packaging gates assert no `.harness/` file ships.
Harness runtime deps: none (Bun built-ins + Node stdlib).
