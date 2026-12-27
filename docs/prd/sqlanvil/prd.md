---
prd: sqlanvil
version: 6.3.1
status: Approved
owner: Ivan Histand
updated: 2026-12-26
language: en
sql-dialect: duckdb
---

<!-- Format: references/prd-format.md, "prd.md sections". -->
<!-- The first approval goes through the prd-toolkit:authoring-prds skill (phase 7 gates); every later change and approval goes through prd-toolkit:changing-prds (step 5). -->

# sqlanvil

## 1. Metadata & stack

- Language: TypeScript 7.0.2, the native compiler, on Node.js 26.15.0 (the Node toolchain Bazel downloads, `MODULE.bazel`); the published CLI needs Node.js 24.15.0 or later (FR-043)
- Framework: Bazel 9.3.3 with bzlmod, rules_js 3.6.1 and rules_ts 3.10.1 over a pnpm 12.23.0 lockfile (its overrides and build allow-list in `pnpm-workspace.yaml`); protobuf for the compiled graph and the config schema (`protos/`)
- Database: none of its own. sqlanvil compiles to and runs against the user's warehouse: BigQuery, PostgreSQL (15 or newer; 15 is the version tested), Supabase or MySQL/MariaDB. DuckDB is bundled for file imports and exports and for the queryable artifacts under `target/`.
- Hosting: none. It ships as the npm packages `@sqlanvil/cli` and `@sqlanvil/core` and runs on the user's machine or runner.
- Build backend: Bazel; `bazel build //packages/@sqlanvil/cli:package_tar //packages/@sqlanvil/core:package_tar` builds the two npm tarballs.
- Package layout: `@sqlanvil/core` (the compiler and action types, from `core/`) and `@sqlanvil/cli` (the command-line interface, from `cli/`), both stamped with `SQLANVIL_VERSION` from `version.bzl`.
- Entry points: the `sqlanvil` binary of `@sqlanvil/cli`; in this repository `./scripts/run` (`bazel run //packages/@sqlanvil/cli:bin`).
- Install command: `npm install -g @sqlanvil/cli`
- Repository: https://github.com/SQLAnvil/sqlanvil
- Not used: npm `scripts` in `package.json` (everything runs through Bazel)
- Not applicable: `contracts/openapi.yaml` — sqlanvil has no HTTP API; its interface is the CLI and the `@sqlanvil/core` package
- Not applicable: `contracts/events.md` — sqlanvil publishes and consumes no events and runs no scheduled jobs of its own
- Not applicable: `contracts/permissions.yaml` — the CLI has no roles; it acts with the warehouse credentials the user gives it
- Not applicable: `contracts/config.yaml` — sqlanvil has no deployed settings per environment; a project's `workflow_settings.yaml` is user input, described by requirements

## 2. Summary & goals

sqlanvil is an open-source SQL workflow tool, a fork of Dataform OSS, that compiles a project of SQLX, YAML and JavaScript into a dependency graph of actions and runs it against BigQuery, PostgreSQL, Supabase or MySQL/MariaDB, generating each warehouse's own idiomatic SQL. Beyond transformation it validates the whole graph against the live warehouse without executing it, imports and exports files, reads other warehouses through named connections, runs Python script actions, and writes a queryable catalog of every compile and run.

Goals:

- Every release passes the integration specs of all four adapters (BigQuery, PostgreSQL, Supabase, MySQL/MariaDB) against a real warehouse, and no BigQuery construct (`OPTIONS(...)`, `PARTITION BY`/`CLUSTER BY` in BigQuery's form, `NOT ENFORCED`, BigQuery's `MERGE`) appears in PostgreSQL, Supabase or MySQL output (owner, 2026-11-22).

Personas: data engineers who build SQL pipelines on PostgreSQL, Supabase or MySQL/MariaDB and may never have used BigQuery, and BigQuery users of Dataform OSS (A-01, confirmed by the owner 2026-11-22).

Out of scope: OpenLineage emission (a standing won't-build, `version.bzl`); the hosted runner, which lives in the separate sqlanvil-cloud repository; column-level lineage and a graph view in `sqlanvil docs`; the VS Code extension, which lives in the separate SQLAnvil/vscode-sqlanvil-tools repository (A-02, confirmed by the owner 2026-11-22; upstream Dataform's copy under `vscode/` was removed in the 3.1.6–3.1.8 upstream sync, SQLAnvil/sqlanvil#67).

Principles:

- **Each warehouse gets its own SQL.** An adapter generates its warehouse's idiomatic DDL and DML; no BigQuery construct (`OPTIONS(...)`, `CLUSTER BY`, `NOT ENFORCED`) appears in PostgreSQL, Supabase or MySQL output.
- **Compile is hermetic.** Compiling a project never runs a Python script action, so a pinned release compiles the same project the same way wherever it runs.
- **Secrets stay out of project files.** Connection secrets live in the git-ignored `.df-credentials.json`, never in the committed `workflow_settings.yaml`.
- **SQLAnvil, not Dataform.** New code, packages and output carry the SQLAnvil name; Dataform appears only for history, upstream links and legal attribution.

## 3. Glossary

| Term | Meaning | Banned synonyms |
|---|---|---|
| SQLAnvil | This product: the `sqlanvil` CLI and the `@sqlanvil/*` packages | Dataform (the upstream it was forked from; the rename is mandatory, CLAUDE.md) |
| project | A directory of SQLX, YAML and JavaScript files with a `workflow_settings.yaml`, compiled and run by sqlanvil | none |
| action | One node of a project's graph: a table, incremental table, view, assertion, operation, declaration, import, export, script or one of the Supabase action types | none |
| SQLX | SQL with a `config { … }` block, the main authoring format for actions | none |
| warehouse | The database a project writes to, named by the flat `warehouse:` setting: `bigquery`, `postgres`, `supabase` or `mysql` | none |
| adapter | The code that turns compiled actions into one warehouse's SQL and runs it (`cli/api/dbadapters/`) | none |
| compiled graph | The protobuf output of `sqlanvil compile`: every action with its SQL and dependencies | none |
| named connection | A source warehouse declared under `connections:`, read through the FDW bridge or by runner-extract | none |
| shadow schema | The timestamped namespace `sqlanvil validate` builds empty stub tables in, dropped after the run | none |
| artifacts | The Parquet catalog and run history sqlanvil writes under `target/` | none |
| catalog | The three artifact files `target/catalog/actions.parquet`, `target/catalog/dependencies.parquet` and `target/catalog/columns.parquet`, rewritten by every compile and run that writes artifacts | none |
| run history | The artifact files `target/runs/run_<run id>.parquet`, one per run, kept until the user deletes them | none |
| named environment | A set of schema suffixes and variables chosen with `--environment` | none |
| package manifest | The `package.json` of a package sqlanvil builds, generated by gen_package_json | none |
| layer | One of the JSON files gen_package_json merges, in order, into a package manifest | none |
| tarball | The `package.tar.gz` a `package_tar` target builds, with the package's files under `package/` | none |
| whats-new | sqlanvil-com's `src/content/docs/docs/whats-new.md`, with one `## <version> ` section per release, which release_github reads | none |
| release notes | The notes of a GitHub release, which release_github takes from the version's whats-new section (AC-036.6) | none |
| release commit | The commit release_github tags `v<version>` (FR-038) | none |
| reference pages | The generated API and config pages that update_reference (`bazel run //docs:update_reference`) writes under sqlanvil-com's `src/content/docs/docs/reference/` | reference docs |

## 4. Architecture

A project's files are compiled by `@sqlanvil/core`, evaluated inside Node's `node:vm`, into the compiled graph. The CLI runs that graph through the adapter of the project's warehouse, which generates the warehouse's SQL and executes it. `validate` runs the same graph through the warehouse's planner in a shadow schema instead. DuckDB moves files in and out and writes the artifacts.

```mermaid
flowchart LR
  P[project: SQLX, YAML, JS] --> C["@sqlanvil/core compiler (node:vm)"]
  C --> G[compiled graph]
  G --> R[run / test]
  G --> V[validate]
  R --> A[adapter: BigQuery, Postgres, Supabase, MySQL]
  V --> A
  A --> W[(warehouse)]
  R --> D[DuckDB: import, export, artifacts]
  D --> T[target/ catalog and run history]
  S[named connections] --> R
```

## 5. Standards registry

| Object (glob) | Linter command | Rules live in | Applies to | Decision |
|---|---|---|---|---|
| `**/*.ts` | `scripts/bazel-ci run //:eslint -- '**/*.ts'` (run by `scripts/lint`, which first installs node_modules and builds the generated sources, locally and in the repository's own `lint` GitHub Actions workflow, added in the 3.1.6–3.1.8 upstream sync; not a prd-toolkit CI job, E-009) | `eslint.config.js`, `eslint-rules/` | code | declined |
| `**/*.ts` | `scripts/bazel-ci run //:prettier -- --ignore-path .prettierignore --check` (every tracked .ts file in CI; `scripts/lint` checks every .ts file too, since the 3.1.6–3.1.8 upstream sync; `.prettierignore` leaves out the generated characterization suites under `tests/prd/` and `tests/warehouse/`, E-010) | `.prettierrc`, `.prettierignore` | code | enforced |
| `cli/README.md` | `scripts/bazel-ci test //cli:readme_generated_test` (a unit-level target, so the unit level already runs it; not a separate CI job, E-011) | `cli/` command and option definitions | code | declined |

## 6. Skills registry

| Object or activity | Skill | Decision |
|---|---|---|
| planning a change | `superpowers:writing-plans` | required |
| writing code | `superpowers:test-driven-development` | required |
| diagnosing a failure | `superpowers:systematic-debugging` | required |
| reviewing a change | `code-review` | recommended |
| reviewing project-code evaluation and credential handling | `security-review` | recommended |
| writing or reviewing the SQL generated for Postgres and Supabase | `postgres-best-practices:supabase-postgres-best-practices` | recommended |

## 7. Contract types

| Type | Files (glob) | Validator |
|---|---|---|
| schema | `contracts/schema.sql` | built-in |
| errors | `contracts/errors.yaml` | built-in |
| classification | `contracts/data-classification.yaml` | built-in |
| dependencies | `contracts/dependencies/*.yaml` | built-in |
| fixtures | `contracts/fixtures/**` | built-in |

Each external service gets its `contracts/dependencies/` file when the area that calls it is adopted: the BigQuery API (bigquery, sources), PostgreSQL (postgres), MySQL/MariaDB (mysql, sources), the npm registry for the stateless core install (cli), S3 and GCS (files). The release area's own calls have theirs: `github.yaml` (the tag push and the GitHub release) and `npm-registry.yaml` (the `:package.publish` targets). `contracts/data-classification.yaml` stays: it classifies the artifact columns now, and the credentials in `.df-credentials.json` when an area that reads them is adopted (owner, 2026-11-22).

## 8. Adoption map

See adoption.md.

## 9. Versioning

- Version scheme: `SQLANVIL_VERSION` in `version.bzl` is sqlanvil's own SemVer line and the published `@sqlanvil/*` version; `DF_VERSION` is the upstream Dataform release the fork is synced to, shown as metadata (`sqlanvil --version`) only.
- Upstream citations: behaviour inherited unchanged from Dataform OSS is recorded as requirements whose `Source:` cites the upstream file in `dataform-co/dataform` at the tag named by `DF_VERSION` (today `3.3.0`), the release the fork is synced to; an upstream sync moves the cited tag with it (decided on SQLAnvil/sqlanvil#63, tag chosen by the owner 2026-11-22; moved from `3.1.5` to `3.1.8` by the sync on SQLAnvil/sqlanvil#67, to `3.1.9` by the sync on SQLAnvil/sqlanvil#72, to `3.2.0` by the sync on SQLAnvil/sqlanvil#73, and to `3.2.1` by the sync on SQLAnvil/sqlanvil#76).
- Compatibility: the CLI accepts any `@sqlanvil/core` from 1.0.0 up to, but not including, the CLI's next major version (owner, 2026-12-23).
- Breaking for the CLI: a removed or renamed command or flag, a changed exit code, or a changed field in `--json` output. Human-readable text output may change in a minor release (owner, 2026-11-22).
- Breaking for projects: a `workflow_settings.yaml` key, an action config key or an `actions.yaml` key that is removed or changes meaning, so a project that compiled before fails or behaves differently. A new optional key is not breaking (owner, 2026-11-22).
- Breaking for compiled SQL: a change that leaves different tables, columns or rows in the warehouse for the same project and data. A rewrite with the same results (formatting, an equivalent statement) is not breaking (owner, 2026-11-22).
- Compatibility window: a removed or changed behaviour first prints a deprecation warning for at least one minor release, and is removed no earlier than the next major (owner, 2026-11-22).
- Migration rule: each deprecation and each breaking change is named in the release notes (`docs/whats-new.md` in sqlanvil-com); `sqlanvil migrate-fix` rewrites what it can, and `sqlanvil migrate-dataform` brings projects over from Dataform (owner, 2026-11-22).

## 10. Design & UI

The CLI's interface is its commands, flags and output, documented in `cli/README.md` (generated from the definitions in `cli/`). `sqlanvil docs` renders a self-contained HTML catalog to `target/docs/index.html`. The VS Code extension is not specified by this PRD: the maintained extension is the separate SQLAnvil/vscode-sqlanvil-tools repository (owner, 2026-11-22). Upstream Dataform's extension under `vscode/`, once kept for upstream syncs, was removed in the 3.1.6–3.1.8 upstream sync (SQLAnvil/sqlanvil#67).

## 11. Requirement index

| ID | Title | Status | File | Since |
|---|---|---|---|---|
| UJ-01 | Explore a project's catalog and last run | live | features/artifacts.md | 1.0.0 |
| FR-001 | Write the catalog Parquet files | live | features/artifacts.md | 3.0.2 |
| FR-002 | Shape one catalog row per action | live | features/artifacts.md | 1.0.0 |
| FR-003 | Shape one dependency row per dependency edge | live | features/artifacts.md | 1.0.0 |
| FR-004 | Shape one column row per documented column | live | features/artifacts.md | 1.0.0 |
| FR-005 | Write a run-history Parquet file per run | live | features/artifacts.md | 3.0.2 |
| FR-006 | Keep the columns of an empty artifact file | live | features/artifacts.md | 3.0.2 |
| FR-007 | Remove the staging file after a Parquet write | live | features/artifacts.md | 1.0.0 |
| FR-008 | Never fail the caller when artifacts cannot be written | live | features/artifacts.md | 1.0.0 |
| FR-009 | Read the project's artifacts, and refuse without a catalog | live | features/artifacts.md | 1.0.0 |
| FR-010 | Expose the artifacts as DuckDB views | live | features/artifacts.md | 3.0.2 |
| FR-011 | Run SQL over the artifacts with the query command | live | features/artifacts.md | 3.0.2 |
| FR-012 | Print query results as JSON | live | features/artifacts.md | 1.0.0 |
| FR-013 | Require SQL for the query command | live | features/artifacts.md | 1.0.0 |
| FR-014 | Return 64-bit integers as JSON-safe values | live | features/artifacts.md | 1.0.0 |
| FR-015 | Open a fresh in-memory DuckDB for each artifact query | live | features/artifacts.md | 1.0.0 |
| FR-016 | Redirect DuckDB's home directory when HOME is unset | live | features/artifacts.md | 1.0.0 |
| FR-017 | Report a DuckDB binding that fails to load | live | features/artifacts.md | 1.0.0 |
| FR-018 | Summarize the artifacts with the inspect command | live | features/artifacts.md | 3.0.2 |
| FR-019 | Print the inspect summary as JSON | live | features/artifacts.md | 3.0.2 |
| FR-020 | Write the HTML catalog with the docs command | live | features/artifacts.md | 1.0.0 |
| FR-021 | Build the docs catalog model from the artifacts | live | features/artifacts.md | 3.0.2 |
| FR-022 | Render the docs catalog as one self-contained HTML page | live | features/artifacts.md | 1.0.0 |
| FR-023 | Run a warehouse query through an adapter | live | features/artifacts.md | 1.0.0 |
| FR-024 | Evaluate a query through an adapter | live | features/artifacts.md | 1.0.0 |
| FR-025 | Build the CLI npm tarball | live | features/release.md | 2.3.0 |
| FR-026 | Build the core npm tarball | approved | features/release.md |  |
| FR-027 | Stamp the CLI package manifest | live | features/release.md | 5.0.1 |
| FR-028 | Stamp the core package manifest | live | features/release.md | 2.3.0 |
| FR-029 | Carry the shared npm metadata in every package manifest | live | features/release.md | 3.0.2 |
| FR-030 | Generate a package manifest from layers | live | features/release.md | 3.0.2 |
| FR-031 | Bundle the CLI with rollup | live | features/release.md | 2.3.0 |
| FR-032 | Bundle core with webpack | live | features/release.md | 2.3.0 |
| FR-033 | Publish a package with its publish target | live | features/release.md | 2.3.0 |
| FR-034 | Run the CLI from source with the dev entry point | live | features/release.md | 2.3.0 |
| FR-035 | Build the sample extension package | approved | features/release.md |  |
| FR-036 | Build the GitHub release title and notes from whats-new | live | features/release.md | 3.0.2 |
| FR-037 | Preview a GitHub release with DRY_RUN | live | features/release.md | 2.3.0 |
| FR-038 | Tag the release commit and create or update the GitHub release | live | features/release.md | 3.0.2 |
| FR-039 | Bump DF_VERSION's patch with update_version | removed | features/release.md | 2.3.0 |
| FR-040 | Refuse to regenerate the reference pages outside bazel run or without the site | live | features/release.md | 3.0.2 |
| FR-041 | Regenerate the reference pages into sqlanvil-com | live | features/release.md | 3.0.2 |
| FR-042 | Ship no script that bumps DF_VERSION | live | features/release.md | 3.0.2 |
| FR-043 | Refuse to run the CLI on Node.js below 24.15.0 | live | features/release.md | 5.0.1 |
| FR-044 | Print the CLI version | live | features/cli.md | 5.1.0 |
| FR-045 | Show help for the CLI and for one command | live | features/cli.md | 5.1.0 |
| FR-046 | Reject unknown arguments and suggest a command | live | features/cli.md | 5.1.0 |
| FR-047 | Report a failed command on stderr and exit 1 | approved | features/cli.md |  |
| FR-048 | Flush output before exiting with the command's exit code | live | features/cli.md | 5.1.0 |
| FR-049 | Colour messages unless NO_COLOR is set, and send errors and warnings to stderr | approved | features/cli.md |  |
| FR-050 | Resolve the project directory and require a sqlanvil project | live | features/cli.md | 5.1.0 |
| FR-051 | Accept list selection flags as space- or comma-separated values | live | features/cli.md | 5.1.0 |
| FR-052 | Check the --filter flag before compiling | live | features/cli.md | 5.1.0 |
| FR-053 | Require a selection for --include-deps and --include-dependents | approved | features/cli.md |  |
| FR-054 | Bound compilation time with --timeout | live | features/cli.md | 5.1.0 |
| FR-055 | Override workflow_settings.yaml with the project-config flags | live | features/cli.md | 5.1.0 |
| FR-056 | Layer a named environment under the flags | live | features/cli.md | 5.1.0 |
| FR-057 | Choose the credentials file | approved | features/cli.md |  |
| FR-058 | Print the compile summary | approved | features/cli.md |  |
| FR-059 | Shorten the compile output with --quiet | approved | features/cli.md |  |
| FR-060 | Print the compiled graph as JSON | approved | features/cli.md |  |
| FR-061 | Print the dependency graph in Graphviz dot format | approved | features/cli.md |  |
| FR-062 | Print the dependency graph as a Mermaid flowchart | approved | features/cli.md |  |
| FR-063 | Allow one graph output format at a time | live | features/cli.md | 5.1.0 |
| FR-064 | Filter the printed graph with the selection flags | approved | features/cli.md |  |
| FR-065 | Report compilation errors from compile | approved | features/cli.md |  |
| FR-066 | Write the catalog after a clean compile | approved | features/cli.md |  |
| FR-067 | Recompile on change with --watch | live | features/cli.md | 5.1.0 |
| FR-068 | Refuse to compile without an installed @sqlanvil/core | live | features/cli.md | 5.1.0 |
| FR-069 | Check the installed @sqlanvil/core version | live | features/cli.md | 5.1.0 |
| FR-070 | Serve compile and JiT requests in the worker process | live | features/cli.md | 5.1.0 |
| FR-071 | Print each action's result during a run | approved | features/cli.md |  |
| FR-072 | Print the run result as JSON | live | features/cli.md | 5.1.0 |
| FR-073 | Report a run that selects no actions | live | features/cli.md | 5.1.0 |
| FR-074 | Run a stored compiled graph with --graph | live | features/cli.md | 5.1.0 |
| FR-075 | Stop a run on compilation errors | live | features/cli.md | 5.1.0 |
| FR-076 | Validate instead of dry-running on Postgres, Supabase and MySQL | live | features/cli.md | 5.1.0 |
| FR-077 | Build the execution graph only with --build-only | approved | features/cli.md |  |
| FR-078 | Rebuild protected incremental tables only with --full-refresh | live | features/cli.md | 5.1.0 |
| FR-079 | Run the unit tests before a run with --run-tests | live | features/cli.md | 5.1.0 |
| FR-080 | Pass BigQuery job options and warn about BigQuery locations | live | features/cli.md | 5.1.0 |
| FR-081 | Report a timed-out or cancelled run | approved | features/cli.md |  |
| FR-082 | Write the artifacts after a run | live | features/cli.md | 5.1.0 |
| FR-083 | Run the project's unit tests with the test command | live | features/cli.md | 5.1.0 |
| FR-084 | Validate the project with the validate command | live | features/cli.md | 5.1.0 |
| FR-085 | Create a project with init | live | features/cli.md | 5.1.0 |
| FR-086 | Prompt for an Iceberg configuration with init --iceberg | approved | features/cli.md |  |
| FR-087 | Answer prompts from DATAFORM_CLI_TEST_INPUTS | live | features/cli.md | 6.3.1 |
| FR-088 | Refuse interactive init without a terminal | live | features/cli.md | 5.1.0 |
| FR-089 | Start a fresh project with init --interactive | approved | features/cli.md |  |
| FR-090 | Convert a Dataform project with init --interactive | live | features/cli.md | 5.1.0 |
| FR-091 | Set up BigQuery authentication and a test environment in interactive init | live | features/cli.md | 5.1.0 |
| FR-092 | Write BigQuery credentials with init-creds | live | features/cli.md | 5.1.0 |
| FR-093 | Install a project's npm dependencies | live | features/cli.md | 5.1.0 |
| FR-094 | Format a project's files | approved | features/cli.md |  |
| FR-095 | Check formatting with format --check | approved | features/cli.md |  |
| FR-096 | Refuse to format files outside the project | approved | features/cli.md |  |
| FR-097 | Write a declaration from a source table with introspect | live | features/cli.md | 5.1.0 |
| FR-098 | Convert a Dataform project with migrate-dataform | live | features/cli.md | 5.1.0 |
| FR-099 | Finish a migration with migrate-fix | live | features/cli.md | 5.1.0 |
| FR-100 | Regenerate the CLI README from the command definitions | live | features/cli.md | 5.1.0 |
| FR-101 | Fail on the first bad Postgres connection | approved | features/postgres.md |  |
| FR-102 | Choose TLS from sslMode | approved | features/postgres.md |  |
| FR-103 | Cap the connections of one adapter | live | features/postgres.md | 5.2.0 |
| FR-104 | Run one statement and limit its rows | live | features/postgres.md | 6.3.1 |
| FR-105 | Report a failing statement | live | features/postgres.md | 5.2.0 |
| FR-106 | Reject a result with two columns of one name | live | features/postgres.md | 5.2.0 |
| FR-107 | Reject a cancelled statement | live | features/postgres.md | 6.3.1 |
| FR-108 | Run a raw statement | approved | features/postgres.md |  |
| FR-109 | Hold one connection, and survive losing one | live | features/postgres.md | 5.2.0 |
| FR-110 | Return bigint values without losing digits | approved | features/postgres.md |  |
| FR-111 | Evaluate SQL with EXPLAIN | live | features/postgres.md | 5.2.0 |
| FR-112 | List and create schemas | live | features/postgres.md | 6.3.1 |
| FR-113 | Describe one relation | approved | features/postgres.md |  |
| FR-114 | List relations | approved | features/postgres.md |  |
| FR-115 | Delete a relation by its own kind | live | features/postgres.md | 6.3.1 |
| FR-116 | Write descriptions as comments | live | features/postgres.md | 6.3.1 |
| FR-117 | Build a table | live | features/postgres.md | 6.3.1 |
| FR-118 | Create the configured indexes | live | features/postgres.md | 6.3.1 |
| FR-119 | Build a partitioned table | live | features/postgres.md | 6.3.1 |
| FR-120 | Build a view | approved | features/postgres.md |  |
| FR-121 | Build or refresh a materialized view | live | features/postgres.md | 6.3.1 |
| FR-122 | Decide between appending and rebuilding an incremental table | live | features/postgres.md | 6.3.1 |
| FR-123 | Build an incremental table in full | live | features/postgres.md | 6.3.1 |
| FR-124 | Append to an incremental table without a unique key | approved | features/postgres.md |  |
| FR-125 | Upsert into an incremental table by its unique key | approved | features/postgres.md |  |
| FR-126 | Place pre-operations and post-operations | approved | features/postgres.md |  |
| FR-127 | Run an assertion | live | features/postgres.md | 5.2.0 |
| FR-128 | Hand exports and imports to the runner | live | features/postgres.md | 5.2.0 |
| FR-129 | Generate the shadow objects of validate | approved | features/postgres.md |  |
| FR-130 | Accept Postgres options inside the supabase block | live | features/postgres.md | 6.3.1 |
| FR-131 | Apply the supabase block to a created table | live | features/postgres.md | 6.3.1 |
| FR-132 | Create the pgvector indexes of a table | live | features/postgres.md | 6.3.1 |
| FR-133 | Ship no unused Postgres or Supabase functions | approved | features/postgres.md |  |

## 12. Assumptions index

| ID | Assumption | Status |
|---|---|---|
| A-01 | Personas: data engineers on PostgreSQL, Supabase or MySQL/MariaDB who may never have used BigQuery, and BigQuery users of Dataform OSS | confirmed |
| A-02 | Out of scope: OpenLineage emission, the hosted runner (sqlanvil-cloud), column-level lineage and a graph view in `sqlanvil docs` | confirmed |
| A-03 | The characterization suite lives under `tests/prd/`, one directory per area, as `ts_test_suite` targets tagged `integration` | confirmed |
| A-04 | Artifact column classes: every column `internal`, except `runs.error_message`, which is `confidential` because warehouse error text can quote data values | confirmed |

## 13. Open questions

None.

## 14. Changelog

| Version | Date | Change | IDs |
|---|---|---|---|
| 0.1.0 | 2026-11-22 | Draft started | none |
| 1.0.0 | 2026-11-23 | Approved; artifacts area adopted; suite all 85 T-ids: 75 pass, T-001.4 and T-010.5 known-failing E-006, T-005.9, T-018.6, T-019.4 and T-021.8 known-failing E-002, T-006.1 known-failing E-003, T-018.5 and T-019.3 known-failing E-001, T-021.7 known-failing E-004; dry run T-001.2, T-020.3, T-019.1, T-014.1, T-008.2: 0 open questions, 1 dismissed by quote | UJ-01, FR-001, FR-002, FR-003, FR-004, FR-005, FR-006, FR-007, FR-008, FR-009, FR-010, FR-011, FR-012, FR-013, FR-014, FR-015, FR-016, FR-017, FR-018, FR-019, FR-020, FR-021, FR-022, FR-023, FR-024 |
| 1.0.1 | 2026-11-23 | Bazel commands in Levels and the standards rows run through scripts/bazel-ci, which creates a missing ~/.npmrc (E-008); no dry run (no T-id changed; harness and linter commands only) | - |
| 1.0.2 | 2026-11-23 | eslint and README rows declined for CI (E-009, E-011), tests/prd left out of prettier (E-010), warehouse level at the deploy gate with the CLI live-BigQuery test (E-012); no dry run (no T-id changed; registry rows and levels only) | - |
| 1.0.3 | 2026-11-24 | upstream 3.1.6-3.1.8 sync (#67): vscode/ removed, DF_VERSION tag 3.1.8, lint now in the repository lint workflow and over every .ts file; no dry run (wording only) | - |
| 1.0.4 | 2026-11-24 | regression test for E-007; dry run T-018.7, T-019.5, 0 open questions, 3 dismissed by quote | FR-018, FR-019, T-018.7, T-019.5 |
| 2.0.0 | 2026-11-25 | run-summary files and run_summary view so a run with no action results is recorded (E-002); dry run T-005.7, T-005.8, T-005.9, T-005.10, T-005.12, T-010.6, T-010.7, T-018.8, 0 open questions, 1 dismissed by quote | UJ-01, FR-005, FR-010, FR-018, FR-019, FR-021, AC-005.7, AC-005.8, AC-005.9, AC-005.10, AC-005.11, AC-010.6, AC-018.2, AC-018.4, AC-019.1, AC-019.2, AC-021.3, AC-021.4, T-005.7, T-005.8, T-005.9, T-005.10, T-005.12, T-010.6, T-010.7, T-018.8 |
| 2.0.1 | 2026-11-25 | test case T-021.8 and the Harness view globs corrected to match AC-021.3 (run_summary view); dry run T-021.8, 0 open questions, 0 dismissed by quote | FR-021, T-021.8 |
| 2.1.0 | 2026-11-25 | contracts/schema.sql (duckdb) declares the artifact views actions, dependencies, columns, runs and run_summary with the columns and types AC-001.2, AC-005.1 and AC-005.11 state, so a linked PRD can cite them; run_summary classified; catalog files named by full path in AC-001.2, AC-010.1, AC-010.4 and the glossary; no dry run (contract and wording only) | FR-001, FR-002, FR-003, FR-004, FR-005, FR-010, AC-001.2, AC-010.1, AC-010.4 |
| 2.2.0 | 2026-11-25 | the query command help names all five views it runs SQL over, as (views: actions, dependencies, columns, runs, run_summary) (AC-011.5; sqlanvil-com E-001); dry run T-011.5, 0 open questions, 2 dismissed by quote | FR-011, AC-011.5, T-011.5 |
| 2.2.1 | 2026-11-25 | format: links.md (prd-toolkit 0.7), consumer sqlanvil-com; no dry run (links.md only) | - |
| 2.3.0 | 2026-11-26 | release area adopted; suite all 62 T-ids: 56 pass, T-029.1 known-failing E-018, T-030.8 known-failing E-017, T-036.7 known-failing E-015, T-038.1 known-failing E-014, T-038.9 known-failing E-019, T-040.4 known-failing E-020; dry run T-032.1, T-026.2, T-035.4, T-027.4, T-030.1, 0 open questions, 1 dismissed by quote (after five harness-only rounds) | FR-025, FR-026, FR-027, FR-028, FR-029, FR-030, FR-031, FR-032, FR-033, FR-034, FR-035, FR-036, FR-037, FR-038, FR-039, FR-040, FR-041, AC-025.1, AC-025.2, AC-025.3, AC-026.1, AC-026.2, AC-027.1, AC-027.2, AC-027.3, AC-027.4, AC-028.1, AC-028.2, AC-029.1, AC-030.1, AC-030.2, AC-030.3, AC-030.4, AC-030.5, AC-030.6, AC-030.7, AC-030.8, AC-031.1, AC-031.2, AC-031.3, AC-031.4, AC-032.1, AC-032.2, AC-032.3, AC-032.4, AC-033.1, AC-034.1, AC-035.1, AC-035.2, AC-035.3, AC-035.4, AC-035.5, AC-036.1, AC-036.2, AC-036.3, AC-036.4, AC-036.5, AC-036.6, AC-036.7, AC-037.1, AC-037.2, AC-038.1, AC-038.2, AC-038.3, AC-038.4, AC-038.5, AC-038.6, AC-038.7, AC-038.8, AC-038.9, AC-039.1, AC-039.2, AC-040.1, AC-040.2, AC-040.3, AC-040.4, AC-041.1, AC-041.2, AC-041.3, AC-041.4, AC-041.5, T-025.1, T-025.2, T-025.3, T-026.1, T-026.2, T-027.1, T-027.2, T-027.3, T-027.4, T-028.1, T-028.2, T-029.1, T-030.1, T-030.2, T-030.3, T-030.4, T-030.5, T-030.6, T-030.7, T-030.8, T-031.1, T-031.2, T-031.3, T-031.4, T-032.1, T-032.2, T-032.3, T-032.4, T-033.1, T-034.1, T-035.1, T-035.2, T-035.3, T-035.4, T-035.5, T-036.1, T-036.2, T-036.3, T-036.4, T-036.5, T-036.6, T-036.7, T-037.1, T-037.2, T-038.1, T-038.2, T-038.3, T-038.4, T-038.5, T-038.6, T-038.7, T-038.8, T-038.9, T-040.1, T-040.2, T-040.3, T-040.4, T-041.1, T-041.2, T-041.3, T-041.4, T-041.5 |
| 2.3.1 | 2026-11-26 | E-013 closed as not a defect: FR-026 and FR-035 Edge cases no longer promise removing the unused //:version.bzl dep; no dry run (wording only) | FR-026, FR-035 |
| 2.4.0 | 2026-11-26 | FR-042: the repository ships no scripts/update_version (DF_VERSION is set by hand), for E-016; release Boundary drops scripts/update_version; dry run T-042.1, 0 open questions, 0 dismissed by quote | FR-042, AC-042.1, T-042.1 |
| 2.4.1 | 2026-11-28 | regression test for E-019 (T-038.9, already known-failing); FR-038 back to approved; Flow line matches AC-038.1, AC-038.8, AC-038.9; no dry run (wording only) | FR-038 |
| 2.4.2 | 2026-11-30 | upstream 3.1.9 sync (#72): DF_VERSION tag 3.1.9; no dry run (wording only) | - |
| 2.4.3 | 2026-12-01 | runbook step 5 Check corrected for E-021: compares the tag GitHub marks Latest with SQLANVIL_VERSION instead of gh release view vX.Y.Z --json isLatest; no dry run (runbook only) | - |
| 2.4.4 | 2026-12-02 | testing.md Layout states the import order of a test file for E-022 (the eslint ordered-imports rule); no dry run (wording only) | - |
| 3.0.0 | 2026-12-03 | upstream 3.2.0 sync (#73): FR-043 CLI refuses Node.js below 22.12.0 and AC-027.1 engines >=22.12.0 (upstream #2540); FR-040/FR-041 regenerate the reference pages with update_reference (bazel run //docs:update_reference, upstream tools/docs generators) in place of regenerate_docs, typedoc and protoc-gen-doc (upstream #2523, #2534); Bazel 7.7.3 wording; DF_VERSION tag 3.2.0; dry run T-027.1, T-040.1, T-040.4, T-040.5, T-040.6, T-041.1, T-041.2, T-041.3, T-041.6, T-041.7, T-041.8, T-043.1, T-043.2, T-043.3, 0 open questions, 1 dismissed by quote | FR-027, FR-040, FR-041, FR-043, AC-027.1, AC-040.1, AC-040.2, AC-040.3, AC-040.4, AC-040.5, AC-040.6, AC-041.1, AC-041.2, AC-041.3, AC-041.4, AC-041.5, AC-041.6, AC-041.7, AC-041.8, AC-043.1, AC-043.2, AC-043.3, T-027.1, T-040.1, T-040.2, T-040.3, T-040.4, T-040.5, T-040.6, T-041.1, T-041.2, T-041.3, T-041.4, T-041.5, T-041.6, T-041.7, T-041.8, T-043.1, T-043.2, T-043.3 |
| 3.0.1 | 2026-12-04 | testing.md Levels: One test command for the unit level, for the E-023 red run; no dry run (no T-ids: testing.md One test column only) | - |
| 3.0.2 | 2026-12-09 | testing.md Harness gains a Runner setup bullet: every CI job installs the root node_modules with corepack pnpm install --frozen-lockfile, for E-024; no dry run (harness only) | - |
| 3.0.3 | 2026-12-09 | upstream 3.2.1 sync (#76): wording only; the stack moves to TypeScript 6.0.3, Node.js 24.23.0, Bazel 9.3.3 and pnpm 12.21.0 (upstream #2567, #2551/#2562, #2528, #2532), the runner tools in testing.md with it, and the upstream citation tag to 3.2.1; no dry run (wording only) | - |
| 4.0.0 | 2026-12-21 | the CLI manifest drops typeid-js (upstream #2579 replaced it with crypto.randomUUID), for E-026: AC-027.2 and T-027.2 name 24 dependency keys; dry run T-027.2, 0 open questions, 0 dismissed by quote | FR-027, AC-027.2, T-027.2 |
| 5.0.0 | 2026-12-22 | upstream 3.3.0 sync (#78): FR-043 CLI refuses Node.js below 24.15.0 and AC-027.1 engines >=24.15.0 (upstream #2617); stack moves to TypeScript 7.0.2, Node.js 26.15.0 and pnpm 12.23.0 (upstream #2598, #2590, #2604), the runner tools in testing.md with it, and the upstream citation tag to 3.3.0; dry run T-027.1, T-043.1, T-043.2, T-043.3, 0 open questions, 0 dismissed by quote | FR-027, FR-043, AC-027.1, AC-043.1, AC-043.3, T-027.1, T-043.1, T-043.2, T-043.3 |
| 5.0.1 | 2026-12-22 | upstream 3.3.0 sync (#78): wording only; testing.md Runner setup names pnpm 12.23.0 from the packageManager field, the line 5.0.0 missed (upstream #2604); no dry run (wording only) | - |
| 5.1.0 | 2026-12-24 | cli area adopted; suite T-044.1 to T-100.4, 170 cases: 149 pass, 21 known-failing (T-047.2 E-030; T-053.2 E-027; T-057.4 E-028; T-058.3 E-040; T-059.4 E-031; T-066.4 E-036; T-071.5, T-071.6, T-071.7, T-071.8 E-035; T-077.4 E-034; T-081.3 E-038; T-086.4 E-041; T-087.2, T-087.4 E-033; T-087.3 E-032; T-089.6 E-039; T-094.4, T-096.1, T-096.2 E-037; T-095.3 E-042); dry run T-092.1, T-074.5, T-084.2, T-095.2, T-063.1, 0 open questions, 0 dismissed by quote | FR-044, FR-045, FR-046, FR-047, FR-048, FR-049, FR-050, FR-051, FR-052, FR-053, FR-054, FR-055, FR-056, FR-057, FR-058, FR-059, FR-060, FR-061, FR-062, FR-063, FR-064, FR-065, FR-066, FR-067, FR-068, FR-069, FR-070, FR-071, FR-072, FR-073, FR-074, FR-075, FR-076, FR-077, FR-078, FR-079, FR-080, FR-081, FR-082, FR-083, FR-084, FR-085, FR-086, FR-087, FR-088, FR-089, FR-090, FR-091, FR-092, FR-093, FR-094, FR-095, FR-096, FR-097, FR-098, FR-099, FR-100, AC-044.1, AC-045.1, AC-045.2, AC-045.3, AC-045.4, AC-046.1, AC-046.2, AC-047.1, AC-047.2, AC-048.1, AC-049.1, AC-049.2, AC-049.3, AC-050.1, AC-050.2, AC-050.3, AC-050.4, AC-051.1, AC-052.1, AC-052.2, AC-052.3, AC-053.1, AC-053.2, AC-054.1, AC-055.1, AC-055.2, AC-055.3, AC-056.1, AC-056.2, AC-057.1, AC-057.2, AC-057.3, AC-058.1, AC-059.1, AC-059.2, AC-059.3, AC-059.4, AC-060.1, AC-060.2, AC-061.1, AC-061.2, AC-062.1, AC-062.2, AC-062.3, AC-062.4, AC-063.1, AC-063.2, AC-064.1, AC-064.2, AC-064.3, AC-065.1, AC-066.1, AC-066.2, AC-066.3, AC-066.4, AC-067.1, AC-067.2, AC-067.3, AC-068.1, AC-069.1, AC-069.2, AC-070.1, AC-070.2, AC-070.3, AC-070.4, AC-070.5, AC-071.1, AC-071.2, AC-071.3, AC-071.4, AC-071.5, AC-071.6, AC-071.7, AC-071.8, AC-072.1, AC-073.1, AC-073.2, AC-074.1, AC-074.2, AC-074.3, AC-074.4, AC-074.5, AC-075.1, AC-076.1, AC-076.2, AC-076.3, AC-077.1, AC-077.2, AC-077.3, AC-078.1, AC-078.2, AC-079.1, AC-079.2, AC-080.1, AC-080.2, AC-080.3, AC-081.1, AC-081.2, AC-081.3, AC-082.1, AC-082.2, AC-083.1, AC-083.2, AC-083.3, AC-083.4, AC-084.1, AC-084.2, AC-084.3, AC-084.4, AC-084.5, AC-085.1, AC-085.2, AC-085.3, AC-085.4, AC-085.5, AC-086.1, AC-086.2, AC-086.3, AC-086.4, AC-087.1, AC-087.2, AC-087.3, AC-088.1, AC-089.1, AC-089.2, AC-089.3, AC-089.4, AC-089.5, AC-090.1, AC-090.2, AC-090.3, AC-091.1, AC-091.2, AC-091.3, AC-091.4, AC-092.1, AC-092.2, AC-092.3, AC-092.4, AC-092.5, AC-093.1, AC-093.2, AC-094.1, AC-094.2, AC-094.3, AC-094.4, AC-095.1, AC-095.2, AC-095.3, AC-096.1, AC-097.1, AC-097.2, AC-098.1, AC-098.2, AC-099.1, AC-099.2, AC-100.1, AC-100.2, AC-100.3, AC-100.4, T-044.1, T-045.1, T-045.2, T-045.3, T-045.4, T-046.1, T-046.2, T-047.1, T-047.2, T-048.1, T-049.1, T-049.2, T-049.3, T-050.1, T-050.2, T-050.3, T-050.4, T-050.5, T-051.1, T-052.1, T-052.2, T-052.3, T-053.1, T-053.2, T-054.1, T-055.1, T-055.2, T-055.3, T-056.1, T-056.2, T-057.1, T-057.2, T-057.3, T-057.4, T-058.1, T-058.2, T-058.3, T-059.1, T-059.2, T-059.3, T-059.4, T-060.1, T-060.2, T-061.1, T-061.2, T-062.1, T-062.2, T-062.3, T-062.4, T-063.1, T-063.2, T-064.1, T-064.2, T-064.3, T-064.4, T-065.1, T-066.1, T-066.2, T-066.3, T-066.4, T-067.1, T-067.2, T-067.3, T-068.1, T-069.1, T-069.2, T-069.3, T-070.1, T-070.2, T-070.3, T-070.4, T-070.5, T-071.1, T-071.2, T-071.3, T-071.4, T-071.5, T-071.6, T-071.7, T-071.8, T-072.1, T-073.1, T-073.2, T-074.1, T-074.2, T-074.3, T-074.4, T-074.5, T-075.1, T-076.1, T-076.2, T-076.3, T-077.1, T-077.2, T-077.3, T-077.4, T-078.1, T-078.2, T-079.1, T-079.2, T-080.1, T-080.2, T-080.3, T-081.1, T-081.2, T-081.3, T-082.1, T-082.2, T-083.1, T-083.2, T-083.3, T-083.4, T-084.1, T-084.2, T-084.3, T-084.4, T-084.5, T-085.1, T-085.2, T-085.3, T-085.4, T-085.5, T-086.1, T-086.2, T-086.3, T-086.4, T-087.1, T-087.2, T-087.3, T-087.4, T-088.1, T-089.1, T-089.2, T-089.3, T-089.4, T-089.5, T-089.6, T-090.1, T-090.2, T-090.3, T-091.1, T-091.2, T-091.3, T-091.4, T-092.1, T-092.2, T-092.3, T-092.4, T-092.5, T-093.1, T-093.2, T-094.1, T-094.2, T-094.3, T-094.4, T-095.1, T-095.2, T-095.3, T-096.1, T-096.2, T-097.1, T-097.2, T-098.1, T-098.2, T-099.1, T-099.2, T-100.1, T-100.2, T-100.3, T-100.4 |
| 5.2.0 | 2026-12-24 | postgres area adopted; suite T-101.1 to T-133.2, 139 cases: 107 pass, 32 known-failing (T-112.4, T-115.4, T-116.7, T-117.3 E-043; T-110.2 E-044; T-113.6 E-045; T-133.1 E-046; T-123.3, T-123.4 E-047; T-119.7 E-048; T-124.5 E-049; T-123.5 E-050; T-118.5, T-118.6, T-132.5 E-051; T-102.5 E-052; T-108.4 E-053; T-101.4 E-054; T-107.2, T-107.3 E-055; T-117.4 E-057; T-101.5 E-058; T-102.7 E-059; T-101.6 E-060; T-101.8 E-061; T-101.10 E-062; T-131.4 E-063; T-104.8 E-064; T-114.3 E-065; T-121.5 E-066; T-133.2 E-067; T-126.3 E-068); dry run T-116.1, T-113.1, T-107.3, T-109.5, T-101.2, 0 open questions, 0 dismissed by quote | FR-101, FR-102, FR-103, FR-104, FR-105, FR-106, FR-107, FR-108, FR-109, FR-110, FR-111, FR-112, FR-113, FR-114, FR-115, FR-116, FR-117, FR-118, FR-119, FR-120, FR-121, FR-122, FR-123, FR-124, FR-125, FR-126, FR-127, FR-128, FR-129, FR-130, FR-131, FR-132, FR-133, AC-101.1, AC-101.2, AC-101.3, AC-101.4, AC-101.5, AC-101.6, AC-101.7, AC-101.8, AC-101.9, AC-101.10, AC-102.1, AC-102.2, AC-102.3, AC-102.4, AC-102.5, AC-102.6, AC-102.7, AC-103.1, AC-103.2, AC-104.1, AC-104.2, AC-104.3, AC-104.4, AC-104.5, AC-104.6, AC-104.7, AC-104.8, AC-105.1, AC-105.2, AC-105.3, AC-106.1, AC-106.2, AC-107.1, AC-107.2, AC-107.3, AC-108.1, AC-108.2, AC-108.3, AC-108.4, AC-109.1, AC-109.2, AC-109.3, AC-109.4, AC-109.5, AC-110.1, AC-110.2, AC-111.1, AC-111.2, AC-111.3, AC-111.4, AC-112.1, AC-112.2, AC-112.3, AC-112.4, AC-113.1, AC-113.2, AC-113.3, AC-113.4, AC-113.5, AC-113.6, AC-114.1, AC-114.2, AC-114.3, AC-115.1, AC-115.2, AC-115.3, AC-115.4, AC-116.1, AC-116.2, AC-116.3, AC-116.4, AC-116.5, AC-116.6, AC-116.7, AC-117.1, AC-117.2, AC-117.3, AC-117.4, AC-117.5, AC-118.1, AC-118.2, AC-118.3, AC-118.4, AC-118.5, AC-118.6, AC-119.1, AC-119.2, AC-119.3, AC-119.4, AC-119.5, AC-119.6, AC-119.7, AC-120.1, AC-121.1, AC-121.2, AC-121.3, AC-121.4, AC-121.5, AC-122.1, AC-122.2, AC-122.3, AC-122.4, AC-122.5, AC-123.1, AC-123.2, AC-123.3, AC-123.4, AC-123.5, AC-124.1, AC-124.2, AC-124.3, AC-124.4, AC-124.5, AC-125.1, AC-125.2, AC-125.3, AC-125.4, AC-126.1, AC-126.2, AC-126.3, AC-127.1, AC-128.1, AC-128.2, AC-129.1, AC-129.2, AC-129.3, AC-130.1, AC-130.2, AC-131.1, AC-131.2, AC-131.3, AC-131.4, AC-132.1, AC-132.2, AC-132.3, AC-132.4, AC-132.5, AC-133.1, AC-133.2, T-101.1, T-101.2, T-101.3, T-101.4, T-101.5, T-101.6, T-101.7, T-101.8, T-101.9, T-101.10, T-102.1, T-102.2, T-102.3, T-102.4, T-102.5, T-102.6, T-102.7, T-103.1, T-103.2, T-104.1, T-104.2, T-104.3, T-104.4, T-104.5, T-104.6, T-104.7, T-104.8, T-105.1, T-105.2, T-105.3, T-106.1, T-106.2, T-107.1, T-107.2, T-107.3, T-108.1, T-108.2, T-108.3, T-108.4, T-109.1, T-109.2, T-109.3, T-109.4, T-109.5, T-110.1, T-110.2, T-111.1, T-111.2, T-111.3, T-111.4, T-112.1, T-112.2, T-112.3, T-112.4, T-113.1, T-113.2, T-113.3, T-113.4, T-113.5, T-113.6, T-114.1, T-114.2, T-114.3, T-115.1, T-115.2, T-115.3, T-115.4, T-116.1, T-116.2, T-116.3, T-116.4, T-116.5, T-116.6, T-116.7, T-117.1, T-117.2, T-117.3, T-117.4, T-117.5, T-118.1, T-118.2, T-118.3, T-118.4, T-118.5, T-118.6, T-119.1, T-119.2, T-119.3, T-119.4, T-119.5, T-119.6, T-119.7, T-120.1, T-121.1, T-121.2, T-121.3, T-121.4, T-121.5, T-122.1, T-122.2, T-122.3, T-122.4, T-122.5, T-123.1, T-123.2, T-123.3, T-123.4, T-123.5, T-124.1, T-124.2, T-124.3, T-124.4, T-124.5, T-125.1, T-125.2, T-125.3, T-125.4, T-126.1, T-126.2, T-126.3, T-127.1, T-128.1, T-128.2, T-129.1, T-129.2, T-129.3, T-130.1, T-130.2, T-131.1, T-131.2, T-131.3, T-131.4, T-132.1, T-132.2, T-132.3, T-132.4, T-132.5, T-133.1, T-133.2 |
| 5.3.0 | 2026-12-24 | best-practice sources S-01 to S-03, practices P-01 to P-04 and a recommended skill for the postgres area; no dry run (wording only) | - |
| 6.0.0 | 2026-12-24 | postgres: tables, partitioned tables and materialized views are built under temporary names and swapped in, in 1 transaction, so readers keep the old rows until the swap (E-057); long staging and partition names are shortened with a hash (E-070); dry run T-117.1, T-117.2, T-117.3, T-117.4, T-117.6, T-117.7, T-117.8, T-118.1, T-118.2, T-118.3, T-118.4, T-118.5, T-118.6, T-119.1, T-119.2, T-119.3, T-119.5, T-119.6, T-119.7, T-119.8, T-121.1, T-121.2, T-121.4, T-122.2, T-122.3, T-122.5, T-123.1, T-123.2, T-123.3, T-123.5, T-130.1, T-130.2, T-131.1, T-131.3, T-132.1, T-132.2, T-132.3, T-132.4, T-132.5, 0 open questions, 0 dismissed by quote (T-117.2 reworded after 1 question and run again) | FR-117, FR-118, FR-119, FR-121, FR-122, FR-123, FR-130, FR-131, FR-132, AC-117.1, AC-117.4, AC-117.6, AC-117.7, AC-117.8, AC-118.1, AC-119.1, AC-119.6, AC-119.8, AC-121.1, AC-121.4, AC-123.1, AC-123.2, AC-131.1, AC-132.1, T-117.1, T-117.2, T-117.3, T-117.4, T-117.6, T-117.7, T-117.8, T-118.1, T-118.2, T-118.3, T-118.4, T-118.5, T-118.6, T-119.1, T-119.2, T-119.3, T-119.5, T-119.6, T-119.7, T-119.8, T-121.1, T-121.2, T-121.4, T-122.2, T-122.3, T-122.5, T-123.1, T-123.2, T-123.3, T-123.5, T-130.1, T-130.2, T-131.1, T-131.3, T-132.1, T-132.2, T-132.3, T-132.4, T-132.5 |
| 6.1.0 | 2026-12-24 | postgres: a shortened index name gets a hash of its full name before `_idx` or `_key`, so that 2 long table names do not share one (E-051); regression tests for E-050 and E-051; dry run T-118.7, T-132.6, 0 open questions, 0 dismissed by quote (T-118.7 reworded after 1 question and run again) | FR-118, FR-123, FR-132, AC-118.7, AC-132.5, T-118.7, T-132.6 |
| 6.1.1 | 2026-12-24 | regression tests for E-047 and E-048: a partitioned incremental table with a uniqueKey (T-123.6), and the same settings inside the supabase block (T-123.7); dry run T-123.6, T-123.7, 0 open questions, 0 dismissed by quote | FR-119, FR-123, T-123.6, T-123.7 |
| 6.1.2 | 2026-12-25 | regression test for E-043: a double quote in the tablespace of a partitioned table and in a sub-partition column (T-117.9); FR-121 returns to approved for the fix of E-066; dry run T-117.9, 0 open questions, 0 dismissed by quote | FR-117, FR-121, T-117.9 |
| 6.2.0 | 2026-12-25 | postgres: a materialized view that was to be refreshed in place is built in full when an earlier action of the same run dropped it (E-074); dry run T-121.6, 0 open questions, 0 dismissed by quote | FR-121, AC-121.6, T-121.6 |
| 6.3.0 | 2026-12-26 | postgres: the statement of a pre-operation or a post-operation runs to its end, as the one of an operation does (E-075); dry run T-104.9, T-104.10, 0 open questions, 0 dismissed by quote | FR-104, AC-104.9, T-104.9, T-104.10 |
| 6.3.1 | 2026-12-26 | release runbook gains step 2, which runs the warehouse level before anything is built or published; step 1 also checks Docker and the BigQuery test key; no dry run (runbook only) | - |
