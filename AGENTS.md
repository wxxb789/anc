# anc Agent Contract

> `AGENTS.md` is canonical. `CLAUDE.md` is a symlink to this file.

## Purpose

Build a static, privacy-preserving site from a git repository of Markdown, for a
user who is not this repository's owner. Every file publishes unless excluded.
**This repository is the tool, not anyone's site:** ship no personal content,
personal identity, or author-specific defaults (see
[`docs/adoption.md`](docs/adoption.md)).

## Read-first routing

- Architecture, schema, media, or runtime changes -> read
  [`docs/core-design/README.md`](docs/core-design/README.md) first (authoritative
  long-term design; supersedes conflicting plans/requirements).
  - Relational/preview DB: [`docs/core-design/sqlite-contract.md`](docs/core-design/sqlite-contract.md)
  - Publication, links, slugs, aliases, tags: [`docs/core-design/content-semantics.md`](docs/core-design/content-semantics.md)
  - Build handoff, Worker, loading, fallback: [`docs/core-design/build-and-runtime.md`](docs/core-design/build-and-runtime.md)
  - Media/SVG pipeline: [`docs/core-design/media-pipeline.md`](docs/core-design/media-pipeline.md)
  - Invariants, ablation, design changes: [`docs/core-design/verification-and-evolution.md`](docs/core-design/verification-and-evolution.md)
- Gate matrix, packaging rationale, withheld-link history, or release status ->
  read [`docs/agent-reference.md`](docs/agent-reference.md).
- Active development outcomes & completion evidence -> read
  [`docs/goals/README.md`](docs/goals/README.md) (completed outcomes live in
  [`docs/goals/archive/`](docs/goals/archive/)).
- Diagnosing a gate, mutation, or benchmark result -> read
  [`docs/gate-reading.md`](docs/gate-reading.md) (unifying rule: confirm the
  instrument actually inspected the target before trusting its verdict).

## Non-negotiable invariants

- **SQLite/WASM is required for 0.1.0**, alongside static HTML reading and
  accessible relationship HTML. Keep Markdown canonical, compiler IR private,
  one finalized hashed public DB (`data/site.<sha256>.sqlite`) queried at build
  time and lazily in a read-only Worker, and Pagefind for full-text search. No
  public `content-index.json`, `graph-manifest.json`, adjacency JSON, page
  bodies in SQLite, stored backlinks, speculative edge kinds, or SQLite FTS.
- **No backward compatibility:** ANC is pre-0.1.0. Replace affected producers,
  consumers, tests, and docs together; add no adapters, dual writes, migration
  code, or legacy format support. Every new structure needs a named consumer and
  ablation evidence.
- **Before implementing**, identify the governing core-design sections and
  invariants. **Before finishing**, review the diff against them and report
  evidence, remaining gaps, and any design changes. Raise genuinely unresolved
  product trade-offs; act directly on authorized work.
- **Public repo hygiene:** never commit personal notes, credentials, local
  identifiers, or host filesystem paths. Never hand-edit `src/data/content.json`
  to bypass a gate.
- **Privacy boundary:** privacy is enforced at the publication event, not read
  time. Precedence (`scripts/markdown-to-artifact.ts` `discover`): rank 1
  `publish: false` frontmatter (unconditional), rank 2 `publish.config.yaml`
  exclusion globs (zero-match patterns refused). `build --release` also requires
  a public origin and an unchanged committed `.publish-set.json` matching the
  exact computed slug set.
- **Disclosure split:** build counts go to stdout/stderr; withheld filenames go
  only to `<git-dir>/publish-report/content-report.json` (never committed, never
  in `dist/`, gated by `tests/disclosure.test.ts`).
- **Withheld links:** links to withheld notes keep the author's full path and
  resolve to `/private/` (reserved slug in `src/lib/schema.ts`, `noindex`); the
  withheld note's body, title, and excerpt reach no published file (details in
  [`docs/agent-reference.md`](docs/agent-reference.md)).
- **Static runtime & external side effects:** keep runtime static (D1, R2,
  Functions, analytics, comments require a separate design decision). Deployment
  and npm publication require explicit approval; a local build is not approval.
  Hosting contract is domain-root only (no GitHub Pages `/<repo>/` project
  sites).

## Goal-driven development

- Active goals live in [`docs/goals/`](docs/goals/README.md) as
  `NNNN-short-name.md` (next unused number across `docs/goals/` and
  `docs/goals/archive/`). State one independently assessable outcome, observable
  pass condition, command/artifact/browser check, and failure control.
- Reference `docs/core-design/` instead of duplicating schemas. Move completed
  goals to `docs/goals/archive/` with recorded commit/PR and verification
  evidence. Record split `superseded` goals (linking all successors) in
  `docs/goals/archive/` under a separate superseded table (never in the
  completed table); never reuse numbers. Do not put new goals in `docs/plans/`.

## Workspace hygiene

- Keep the repository tree free of ephemeral scratch, temp, and worktree
  directories. Never create `.tmp/`, `tmp/`, `temp/`, `.scratch/`, `scratch/`,
  `.context/`, `.tmp-artifacts/`, or `.claude/worktrees/` inside the repo.
- Place ephemeral worktrees and scratch outside the repository following HOA's
  configurable workspace paths (`~/.config/hoa/workspace.yaml`): default
  worktree at `<repo-parent>/.wt/anc/<slug>`, scratch/temp under OS `$TEMP`.

## Workflow & verification

```bash
pnpm run build          # Astro + Pagefind + output inventory + residue scan
pnpm run verify         # fast local gate (cached); --full before a merge
pnpm run build:fixture  # 32-note corpus un-skipping multi-entry gates
pnpm run pack:tarball   # compile TS to JS and pack installable tarball
pnpm run smoke:tarball  # end-to-end foreign-repo install + release build gate
pnpm run preview        # astro preview over this repo's dist/ (not shipped CLI)
```

- **Harness:** repo-only checks live in [`.harness/`](.harness/README.md) and
  `pnpm run verify` is a one-line pointer to `bun run .harness/check.ts`. The
  runner owns the check order, the `PASS`/`FAIL`/`SKIP`/`BOUNDARY` verdict,
  `--list`, and `--json`. `scripts/` stays product runtime and build code that
  the published tarball ships (`bin/anc.mjs` imports it); do not move those
  modules, `scripts/scan-secrets.ts`, or `.github/scripts/install-gitleaks.ts`
  into `.harness/`.
- **Package manager:** `pnpm` only for this repository (`packageManager` in
  `package.json` pins the version; symlinked `node_modules` enforces declared
  dependencies). Only `pack:tarball` shells `npm pack` in its staging dir.
- **Secret scanner prerequisite:** `pnpm run verify`, `build:fixture`, and
  packaged `build --release` require the exact `GITLEAKS_VERSION` from
  `scripts/scan-secrets.ts` on `PATH` (ordinary preview builds do not).
- **Single merge gate:** run `pnpm run verify --full` before proposing a merge
  and report its pass count. Plain `pnpm run verify` is the fast local loop: it
  reuses cached passes and reruns only the test files whose inputs changed, so
  its verdict is iteration feedback only.
  `.github/workflows/verify.yml` runs `pnpm run verify --shard=i/n` once per
  matrix shard and never reads the cache, and `tests/verify.test.ts` parses that
  workflow with `yaml` and fails if a check is restated or a job/step can be
  disabled. Full gate matrix, manual checks, and asserted properties live in
  [`docs/agent-reference.md`](docs/agent-reference.md).

## Documentation index

- [`docs/core-design/README.md`](docs/core-design/README.md) — authoritative long-term design.
- [`docs/agent-reference.md`](docs/agent-reference.md) — gate matrix, packaging rationale, withheld-link history, status.
- [`docs/goals/README.md`](docs/goals/README.md) — active goals and archive lifecycle.
- [`docs/adoption.md`](docs/adoption.md) — stranger adoption and hosting guide.
- [`docs/gate-reading.md`](docs/gate-reading.md) — seven ways an instrument lies about itself.
- [`docs/public-knowledge-garden-requirements.md`](docs/public-knowledge-garden-requirements.md) — historical requirements (stable comment section numbers).
- [`docs/plans/ssg-generalisation-plan.md`](docs/plans/ssg-generalisation-plan.md) — historical generalisation plan.
- External docs: [Astro](https://docs.astro.build), [Pagefind](https://pagefind.app/docs/).
