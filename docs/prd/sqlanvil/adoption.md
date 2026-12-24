# Adoption map

| Area | State | Boundary |
|---|---|---|
| sqlx | not started | `sqlx/**` |
| compiler | not started | `core/*`, `core/compilation_sql/**` |
| actions | not started | `core/actions/**` |
| configs | not started | `protos/**` |
| cli | adopted | `cli/*`, `cli/vm/**`, `cli/commands/compile_command.ts`, `cli/commands/format_command.ts`, `cli/commands/help_command.ts`, `cli/commands/index.ts`, `cli/commands/init_command.ts`, `cli/commands/init_creds_command.ts`, `cli/commands/install_command.ts`, `cli/commands/introspect_command.ts`, `cli/commands/migrate_dataform_command.ts`, `cli/commands/migrate_fix_command.ts`, `cli/commands/run_command.ts`, `cli/commands/test_command.ts`, `cli/commands/validate_command.ts` |
| execution | not started | `cli/api/*`, `cli/api/goldens/**`, `cli/api/utils/BUILD`, `cli/api/utils/cancellable_promise.ts`, `cli/api/utils/constants.ts`, `cli/api/utils/dry_run_validation*`, `cli/api/utils/error_parsing*`, `cli/api/utils/graphs.ts`, `cli/api/utils/mysql.ts`, `cli/api/utils/query_transforms*`, `cli/api/utils/results.ts`, `cli/api/utils/timer.ts`, `cli/api/commands/base_worker.ts`, `cli/api/commands/build*`, `cli/api/commands/compile.ts`, `cli/api/commands/compile_copy_filter*`, `cli/api/commands/environments*`, `cli/api/commands/jit/**`, `cli/api/commands/prune*`, `cli/api/commands/run.ts`, `cli/api/commands/run_*`, `cli/api/commands/state.ts`, `cli/api/commands/test.ts`, `cli/api/commands/test_test.ts`, `cli/api/dbadapters/execution_sql.ts`, `cli/api/dbadapters/index.ts`, `cli/api/dbadapters/tasks.ts` |
| bigquery | not started | `cli/api/dbadapters/bigquery.ts`, `cli/api/dbadapters/bigquery_execution_sql.ts`, `cli/api/dbadapters/bigquery_test.ts`, `cli/api/commands/bigquery_residue*` |
| postgres | adopted | `cli/api/dbadapters/postgres*`, `cli/api/dbadapters/supabase*`, `cli/api/utils/postgres.ts` |
| mysql | not started | `cli/api/dbadapters/mysql.ts`, `cli/api/dbadapters/mysql_execution_sql.ts` |
| sources | not started | `cli/api/dbadapters/bigquery_extract*`, `cli/api/dbadapters/mysql_extract.ts`, `cli/api/dbadapters/extract_load*`, `cli/api/commands/connection_credentials*`, `cli/api/commands/introspect*` |
| files | not started | `cli/api/dbadapters/duckdb_export*`, `cli/api/dbadapters/duckdb_import*`, `cli/api/dbadapters/export_*`, `cli/api/dbadapters/import_*` |
| artifacts | adopted | `cli/commands/artifact_views.ts`, `cli/commands/docs_command.ts`, `cli/commands/inspect_command.ts`, `cli/commands/query_command.ts`, `cli/api/commands/artifact*`, `cli/api/commands/docs*`, `cli/api/commands/query.ts`, `cli/api/dbadapters/duckdb.ts`, `cli/api/dbadapters/duckdb_artifacts.ts` |
| validate | not started | `cli/api/commands/validate*` |
| scripts | not started | `cli/api/commands/script*` |
| project-setup | not started | `cli/api/commands/agents_md.ts`, `cli/api/commands/credentials*`, `cli/api/commands/init*`, `cli/api/commands/install.ts`, `cli/api/commands/migrate_*` |
| release | adopted | `packages/**`, `version.bzl`, `scripts/release_github`, `tools/docs/**`, `common/markdown_docs/**`, `docs/BUILD` |

<!-- Seen while extracting artifacts (f4b3f49e), for the areas they belong to:
- cli: `compile` writes the catalog with safeWriteArtifacts only when the compiled graph has no errors, and not with `—no-artifacts`; warnings go to stdout (cli/commands/compile_command.ts:178-181).
- cli: `run` writes the catalog and a run-history file after every run, with runId Date.now(), unless `—no-artifacts`. The "Artifacts skipped" warning goes to stderr in `—json` mode and to stdout otherwise (cli/commands/run_command.ts:447-453).
- cli: the `—artifacts` boolean option defaults to true and `—no-artifacts` negates it (cli/common_options.ts:155-161).
- cli: the `project-dir` positional defaults to `.` and is resolved to an absolute path with `~` expanded (cli/common_options.ts:38-43, cli/util.ts:11-13). query, inspect and docs use the variant that does not check the directory exists.
- cli: the yargs fail handler prints `"sqlanvil encountered an error: <first line>"` and the stack, then exits 1. An unhandled rejection prints "Unhandled promise rejection: …" (cli/index.ts:7-34).
- cli: the command runner flushes stdout and stderr before process.exit, so large `query —json` output is not cut off (cli/yargswrapper.ts:70-78).
- cli: NO_COLOR=1/true/yes turns off the ANSI colours of printError, printSuccess and printWarning. printError and printWarning write to stderr, print and printSuccess to stdout (cli/console.ts:14-46, 169-183).
- files: withDuckdb, runAsync and allAsync in duckdb.ts are shared with duckdb_export.ts and duckdb_import.ts. FR-015, FR-016 and FR-017 therefore also hold for imports and exports (cli/api/dbadapters/duckdb_export.ts:1, duckdb_import.ts:1).
- compiler: the target_key format (JSON with sorted keys) and the readable-name format come from core/targets.ts:5-21 and common/strings/stringifier.ts:8-16.
- execution: SKIPPED and DISABLED action results carry no timing (cli/api/commands/run.ts:350-354, 396-401, 428-431). This is the source of E-001.
- execution: `sa/cli/api` exports the query module as part of the programmatic API (cli/api/index.ts:8, 20). Nothing in the CLI calls query.run or query.evaluate.
- cli/packaging: the README's query, inspect and docs sections are generated from the command definitions (cli/update_readme.ts, `//cli:readme_generated_test`). `@duckdb/node-api` is an external of the CLI package (packages/@sqlanvil/cli/BUILD:32).
-->

<!-- Seen while extracting release (9cabe4e4), for the areas they belong to:
- compiler: core/BUILD:9-17 stamps core/version.ts from core/version.ts.tmpl with `version` = SQLANVIL_VERSION and `dataformVersion` = DF_VERSION; core/index.ts:42 exports `version`.
- cli: `--version` prints `sqlanvil <version> (Dataform core <dataformVersion>)` (cli/yargswrapper.ts:82).
- cli: cli/vm/compile.ts:125-133 reads the CLI's own version from the package.json beside the bundle ("0.0.0" when it cannot); its comment at :136 says the core floor is NOT derived from the CLI's version (since 1.33.1, upstream #2376), so prd.md section 9's "at least the CLI's major.minor.0" looks stale.
- cli: the stateless install of a pinned `@sqlanvil/core` from npm at compile time lives in cli/vm (compile.ts); its npm-registry dependency belongs to cli.
- cli: `scripts/run` wraps `bazel run //packages/@sqlanvil/cli:bin -- "$@"`; `testing/resolver-patch.js` resolves `sa/...` for the dev binary.
- cli/compiler: unit tests `cli/tests/package_test.ts` and `core/package_test.ts` already check the generated manifests and the bundle.d.ts imports.
- compiler: `core/utils.ts` nativeRequire loads `@duckdb/node-api` through a non-literal require, which the rollup config relies on (AC-031.4).
- docs tooling: `tools/typedoc/`, `tools/protoc-gen-doc/` and `typedoc.json` were removed with `scripts/regenerate_docs` (upstream #2534, 2026-12-03); their replacement, `tools/docs/`, is in the release area.
- process (no area): the release steps around the scripts live in SQLAnvil/docs `npm_publishing.md` (core alone first, then cli, then release_github, then the section 3.6 sync).
-->

<!-- Seen while extracting cli (c41031e8), for the areas they belong to:
- execution: compile API (cli/api/commands/compile.ts:42) throws MISSING_CORE_VERSION_ERROR "sqlanvilCoreVersion must be specified either in workflow_settings.yaml or via a package.json" when neither is present, and when sqlanvilCoreVersion is pinned it rejects an existing node_modules, package.json or package-lock.json (`'<path>' unexpected; remove it and try again`) and does the stateless npm install. So the npm-registry dependency of the pinned install belongs to execution, not to cli/vm as the release extract guessed.
- execution: cli/api/commands/base_worker.ts:38 owns the compile timeout message, and :70-77 "Worker exited with code …" / "Worker exited without sending a response message".
- execution: cli/api/commands/jit/compiler.ts:52 sends {type: "jit_compile", request, projectDir} and answers rpc_request with rpc_response.
- execution: resolveEnvironment, mergeProjectConfigOverride and resolveCredentials (cli/api/commands/environments.ts:56-65) hold the flag > environment > file precedence and the "default value means not given" rule (E-028).
- execution: prettyJsonStringify (cli/api/utils.ts:9) is JSON.stringify with 4-space indent plus "\n"; the CLI's writeStdOut adds a second "\n".
- execution: the run status and action statuses in `run —json` are numbers because Runner.result() returns a plain IRunResult object (cli/api/commands/run.ts:246, :325).
- no area: cli/api/commands/filter.ts (parseFilter, AIP-160 subset) is in no adopted boundary; FR-052 only calls it.
- no area: common/vm/vm_runner.ts and common/vm/module_resolver.ts make process.env empty inside the VM and confine module resolution to the project; node:vm is not a security boundary (commit e979a574 message).
- project-setup: init scaffolding, defaultSchemaFor (analytics for supabase, public for postgres, sqlanvil for bigquery and mysql, cli/api/commands/init.ts:83), the credentials templates and sqlanvilCoreVersion written by init (cli/api/commands/init.ts:118).
- project-setup: credentials.read/readConnections/readStorageCredentials/writeFile (mode 0600, temp-file rename; commit 2fd125eb) in cli/api/commands/credentials*.
- project-setup: install (`npm i —ignore-scripts`, cli/api/commands/install.ts:29), migrateDataform and migrateFix report contents.
- sources: introspectToSqlx and assertConnectionCredentialsAvailable (cli/api/commands/introspect*, connection_credentials*).
- validate: the validate orchestration, shadow suffix format, orphan sweep and PASS/FAILURE/BLOCKED/SKIPPED classification (cli/api/commands/validate*).
- sqlx: formatFile (sqlx/format.ts) decides what formatted text is.
- bigquery: job ID format `sqlanvil-<prefix>-<uuid>` and labels on jobs; the init-creds SELECT 1 test with impersonation goes through BigQueryDbAdapter.
- execution: setsDatasetId (cli/api/utils/query_transforms.ts) and buildDryRunValidationQueries (cli/api/utils/dry_run_validation.ts) feed FR-080 and FR-076.
- target_type: shortTypeLabel / isReplaceableTableType (cli/api/commands/target_type.ts) shape the —build-only state labels (cli/util.ts:285).
- docs: the CLI README body is mirrored into sqlanvil-com src/content/docs/docs/reference/cli.md by //cli:update_readme (FR-100); the release runbook should name it beside update_reference.
-->

<!-- Seen while extracting postgres (a3f9f10a), for the areas they belong to:
- execution: run.ts creates all schemas before a run on Postgres and Supabase (prepareAllSchemas); lazy creation is BigQuery only.
- execution: run.ts and target_type.ts look up each target's live type first, drop a conflicting table or view as a `delete_table` step, and fail the action on a foreign table.
- execution: run.ts runs each task with rowLimit 1 and turns an assertion's row count into `Assertion failed: query returned <n> row(s).`.
- execution: run.ts calls setMetadata only for actions of type table, unless disabled, and reports its failure on the last task.
- execution: ExecutionSql picks the generator by warehouse and returns no tasks for a disabled action; collectEvaluationQueries lists the queries evaluate runs.
- compiler: CompilationSql.resolveTarget quotes targets and fills in the default database and schema; it also builds the assertion queries.
- compiler: normalizePostgresOptions and normalizeSupabaseOptions turn enum names into values, default a vector index to HNSW, and reject `supabase: {}` on another warehouse.
- compiler: validateQueryString rejects a query that ends in a semicolon.
- cli (validate): pre- and post-operations are not checked on Postgres, operations are SKIPPED, a failed stub is ignored, and shadow schemas older than 1 hour are dropped.
- cli (credentials): only `host` is required for postgres and supabase.
- files: the DuckDB runner does the export and import that this area only marks as tasks.
- sources: extract_load.ts reads a Postgres source through PostgresDbAdapter with 1 connection.
- actions: rlsPolicy, realtimePublication, vectorIndex and wrapper generate their own SQL in core/actions.
- mysql: mysql.ts and mysql_execution_sql.ts share the shape of E-043 and E-053; to be checked when that area is adopted.
- docs: AGENTS.md:61-62 and examples/postgres_shop/README.md:42-43 give the direct Supabase host and port 6543, while cli/README.md and the public guide say to use the Session pooler.
- docs: sqlanvil-com guides/postgres.mdx:137 documents a `with_data` option; the option in protos/configs.proto is `no_data`.
- docs, decided by the owner on 2026-12-24 and still to be written in sqlanvil-com guides/postgres.mdx and guides/supabase.md: `allow` and `prefer` always require TLS (E-052); `NODE_EXTRA_CA_CERTS` for a private CA, not tried with sqlanvil yet (FR-102); adding `uniqueKey` needs a full refresh (FR-125); a rebuild drops with cascade and loses grants, which belong in post-operations (FR-117); PostgreSQL 15 and newer.
- sources: introspect uses no TLS when `sslMode` is absent (E-069).
- process (no area): a second warehouse run on PostgreSQL 17, the version Supabase also runs, is still to be added.
- postgres, with the fix of E-063: T-131.4 does not yet check the warning's text that the public API role can read and change the table (AC-131.4); the fix's change fixes the wording and adds the check.
-->
