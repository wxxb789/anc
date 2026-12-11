# Repository harness

`pnpm run verify` is a pointer to `node .harness/check.ts`. CI
(`.github/workflows/verify.yml`) runs that alias once and restates no check;
`tests/verify.test.ts` parses the workflow with `yaml` and fails if a job or step
can be disabled, if `continue-on-error` is added, or if a check is spelled out
as a workflow step.

## Commands

| Command | Runs |
| --- | --- |
| `pnpm run verify` | every check below, in order (the `ci` group) |
| `node .harness/check.ts --group fast` | `lint`, `eol` — the loop for a small edit |
| `node .harness/check.ts --list` | check ids, titles, and groups |
| `node .harness/check.ts --json` | one JSON object: `schema_version`, `ok`, `partial`, `checks` |
| `node .harness/check.ts --help` | usage |

The root is resolved from `import.meta.url` and canonicalized with
`realpathSync.native()`, so every command works from the repository root, a
subdirectory, and `$TEMP`. Unknown flags, an unknown or repeated `--group`,
`--help` with other arguments, and `--list` combined with anything else print
usage to stderr and exit `2` without running a check.

## Checks

| id | What it proves |
| --- | --- |
| `lint` | `oxlint` reports nothing |
| `check` | `astro check` type-checks `src/`, `scripts/`, and `.harness/` |
| `scan-secrets` | `node scripts/build-site.ts --scan-secrets` builds and runs the pinned `gitleaks 8.30.1` scan before the suite |
| `test` | `vitest run` — including the harness self-tests |
| `eol` | `git ls-files --eol` reports no tracked file as `i/crlf` or `i/mixed` |

Order matters: the build precedes `test` because half the suite reads `dist/`.

## Verdict

Four statuses: `PASS`, `FAIL`, `SKIP`, `BOUNDARY`. Every check is required by
default, so a `SKIP`/`BOUNDARY` from a required check is rewritten to `FAIL`
before anything is counted; a run that executed nothing is `FAIL`. Optional
checks would render as `GATE: PASS (partial: <ids>)` — none are declared today.
Output is slowest-first timing, bounded failure text, and a final `GATE:` line.
Exit codes: `0` pass, `1` a required check failed, `2` usage error or the harness
cannot run — a missing required executable fails closed instead of skipping.

## Windows

No `shell: true`: every child gets an argv array. Executables resolve through
`PATHEXT` (case-insensitive `Path`/`PATHEXT`, quotes stripped) and never by
appending `.exe`; an extensionless shim is never chosen ahead of the `PATHEXT`
entry. A `.cmd`/`.bat` shim runs through `cmd.exe /d /s /c` with one quoted
command line and `windowsVerbatimArguments`, so a shim path or argument with
spaces survives; arguments carrying `& | < > ^ % ! "` or a newline are refused
first. Each check has a hard deadline, and a timeout terminates the whole tree
(`taskkill /PID <pid> /T /F`); output is normalized CRLF → LF. CI is Linux-only,
so Windows behavior rests on the portable fixtures in `tests/harness.test.ts`.

## Why `scripts/` stays

`package.json:files` publishes `scripts/`, and `bin/anc.mjs` imports compiled
modules from it (`validate-content.ts`, `scan-secrets.ts`, `scan-residue.ts`,
`verify-output-inventory.ts`, the build/snapshot steps). Those are product code:
moving them under `.harness/` would break the published `anc` CLI. The same
applies to build/release scripts (`build-site.ts`, `compile-package.ts`,
`dist-lock.ts`, `npm-command.ts`) and to `.github/scripts/install-gitleaks.sh`,
which installs the pinned scanner for the Linux CI runner.

Only repository-development harness code lives here: this runner, the packaged
tarball smoke (`smoke-tarball.ts`), and the release-note tool
(`release-changelog.ts`). `.harness/` is not a `files` entry; the packaging gates
assert the packed tarball carries no `.harness/` path and no `.ts` file. Runtime
dependencies: none — `yaml` and `vitest` are devDependencies used by the tests only.

## Tests

`tests/harness.test.ts` runs the runner from the root, a subdirectory, and
`$TEMP`; asserts the `--json` schema and exit `2` cases; and exercises `PATHEXT`
resolution, the `cmd.exe` metacharacter refusal, the required-set rewrite, the
zero-executed failure, and a must-fail CRLF fixture for `eol`.
