# Contributing to SQLAnvil

Thanks for your interest in SQLAnvil — an open-source SQL workflow tool for BigQuery, PostgreSQL, and Supabase. Contributions of all kinds are welcome: bug reports, docs, adapter improvements, and new features.

## How to contribute (no access request needed)

SQLAnvil follows the standard GitHub **fork-and-pull-request** model. You do **not** need to be granted access to contribute — anyone can fork the repo and open a PR.

1. **Fork** [`sqlanvil/sqlanvil`](https://github.com/sqlanvil/sqlanvil) to your account.
2. **Clone** your fork and branch off `main`:
   ```bash
   git clone git@github.com:<you>/sqlanvil.git
   cd sqlanvil
   git checkout -b my-change
   ```
3. **Make your change**, then build and test (see below).
4. **Push** to your fork and **open a Pull Request** against `sqlanvil/sqlanvil` `main`.

For anything larger than a small fix, **open an issue first** to discuss the approach before writing code.

### Want push access?

There is no self-serve access request — that is by design. The fork-and-PR flow above is the contribution path. If you become a regular contributor and want direct push access, open an issue asking, and reference your merged PRs.

## Build and test

SQLAnvil uses [Bazel](https://bazel.build) for all build and test targets. There are no `npm run` scripts — everything goes through Bazel.
The JavaScript side of the build is [rules_js](https://github.com/aspect-build/rules_js) + rules_ts
over a **pnpm** lockfile (`pnpm-lock.yaml`); Bazel downloads its own Node and pnpm, so neither needs
to be installed globally to build.

## Prerequisites

- [Bazelisk](https://github.com/bazelbuild/bazelisk) — `npm install -g @bazel/bazelisk`
- Docker (for the database integration-test containers; optionally for the hermetic build container)
- Node.js 24.15+ LTS (used by some tooling outside Bazel; the published CLI requires it too)

### Add new npm dependencies

Do not edit `pnpm-lock.yaml` by hand and do not use a global pnpm (its version must match
`MODULE.bazel`). Add through Bazel's pnpm, with `--dir` so it does not install into Bazel's
output tree:

```bash
bazel run -- @pnpm//:pnpm --dir "$PWD" add <package>
bazel run -- @pnpm//:pnpm --dir "$PWD" add -D <package>     # dev dependency
```

Then reference it from the `deps` of the `ts_library` that imports it as
`//:node_modules/<package>` (and `//:node_modules/@types/<package>` for its types). A package the
published CLI must install at runtime also goes in `externals` in `packages/@sqlanvil/cli/BUILD`.
Security pins live in `pnpm.overrides` in `package.json`; `scripts/check_upstream_resolutions`
compares them against upstream Dataform's.

Dependabot (`.github/dependabot.yml`) opens security-update PRs only, and with pnpm it can only
update direct dependencies. A vulnerable transitive dependency is fixed by adding or updating its
entry in `pnpm.overrides` and regenerating the lockfile:

```bash
bazel run -- @pnpm//:pnpm --dir "$PWD" install --lockfile-only
```

Prefer a range (`"^3.1.9"`) over an exact version in an override, so later compatible releases are
picked up without editing it. Use an exact version only when the override deliberately forces a
version outside the range the depending package asks for.

## macOS build note

Native Bazel works on macOS since the Bazel 7 + bzlmod migration (#41) — deliverables and
tests build with no flags; a full `bazel build //...` (which includes C++/abseil corners)
wants `--config=macos-cpp`. The Docker dev container remains available as an optional
hermetic environment (if you use it, reach test databases as `host.docker.internal`
instead of `127.0.0.1`):

```bash
# Optional: build inside the container
./scripts/docker-bazel build //protos:sqlanvil_proto

# Optional: interactive shell
./scripts/docker-bazel
```

## Run the CLI

```bash
# Via the wrapper script (builds first if needed)
./scripts/run help
./scripts/run compile path/to/project
./scripts/run run path/to/project

# Via Bazel directly
bazel run //packages/@sqlanvil/cli:bin -- help
```

## Run tests

```bash
# All tests
bazel test //...

# Core compiler tests only
bazel test //core/...

# Integration tests (requires warehouse credentials)
bazel test //tests/integration/...
```

### Integration test setup

**BigQuery:** Place a GCP service account key at `test_credentials/bigquery.json`.

**Postgres / Supabase:** these specs start their own Docker container
(`tools/postgres/postgres_fixture.ts`, image `pgvector/pgvector:0.8.7-pg15`), one per spec on its
own host port, so they can run in parallel. Ports 5432 (`postgres.spec`), 5433 (`supabase.spec`)
and 5434 (`supabase_rls.spec`) must be free:

```bash
bazel test //tests/integration/...
```

To run against a database you already have instead, set `PG_*` (or `SUPABASE_*`) and pass them
with `--test_env`; the fixture then skips Docker.

## Code style

- TypeScript throughout (no JavaScript in `core/` or `cli/`)
- `eslint.config.js` and `.prettierrc` at the repo root: `./scripts/lint` runs eslint over every
  `.ts` file (including the `core/` no-Node-built-ins guard and import ordering) and checks every
  `.ts` file with prettier; `./scripts/format` rewrites them. The `lint` GitHub Actions workflow
  runs `./scripts/lint` on every pull request.
- Run `bazel build //...` and `bazel test //...` before submitting a PR

### Changing CLI commands or flags

The command table, usage lines and argument/flag tables in [`cli/README.md`](cli/README.md) are
generated from the command and option definitions in `cli/` (e.g. a flag's `describe`), between
`<!-- BEGIN GENERATED: ... -->` and `<!-- END GENERATED: ... -->` markers. If you add, remove or
change a command, positional argument or flag:

1. Change the definition in `cli/`, not the generated blocks in the README (they are overwritten).
2. Regenerate: `bazel run //cli:update_readme`. This also copies the README body to the
   sqlanvil.com mirror (`../sqlanvil-com/src/content/docs/docs/reference/cli.md`) when that
   checkout sits next to this one. Commit the mirror in sqlanvil-com.
3. Update the hand-written parts of the README (command descriptions, notes, examples) if needed.

Descriptions are shown both in `sqlanvil help` and in the README, so keep them plain text (no
markdown) and put longer explanations in the README prose. `bazel test //cli:readme_generated_test`
fails when the README is out of date.

## Package names

All packages are scoped under `@sqlanvil/`:

- `@sqlanvil/core` — compiler and action types
- `@sqlanvil/cli` — command-line interface
- `@sqlanvil/sample-extension` — example extension package

## Pull request guidelines

- **One logical change per PR.** Keep diffs focused and reviewable.
- **Clear description** — what changed and why; link the related issue.
- **Match existing style** (see Code style above). Add or update tests for behavior changes.
- **Adapters generate idiomatic SQL.** The Postgres adapter is not a BigQuery adapter with translated SQL — it emits native Postgres DDL/DML (`INSERT ... ON CONFLICT`, native `CREATE INDEX`, `PARTITION BY RANGE/LIST/HASH`). Don't leak BigQuery quirks (`OPTIONS(...)`, `CLUSTER BY`, `NOT ENFORCED`) into Postgres output.
- **Rename is complete.** All packages are scoped under `@sqlanvil/`. Do not reintroduce `dataform` identifiers in new code.

## Branch strategy

Feature branches target `main`. Postgres/Supabase adapter work proceeds in sequence:

1. `rename/dataform-to-sqlanvil` — rename sweep (complete)
2. `adapter/postgres-first-class` — Postgres adapter, SQL generator, proto changes
3. `adapter/supabase-variant` — Supabase adapter and new action types

## Upstream sync

The `upstream` remote points at `github.com/dataform-co/dataform`. Pull upstream changes before starting new work:

```bash
git fetch upstream
git rebase upstream/main
```

The rename sweep is complete. Upstream merges/cherry-picks should be straightforward (resolve any remaining conflicts on a case-by-case basis).

Because we take upstream **selectively**, security pins in `package.json` → `resolutions` drift
without anything flagging it — upstream adds them via Dependabot PRs that land on their `main`
between tagged releases. Check on every sync:

```bash
./scripts/check_upstream_resolutions          # exit 1 lists what we are missing
```

The full sync procedure (conflict playbook, verification, clean-up) lives in the `SQLAnvil/docs`
repo: [`upstream_merge_guide.md`](https://github.com/SQLAnvil/docs/blob/main/upstream_merge_guide.md).
