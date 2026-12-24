# CLAUDE.md

Guidance for Claude Code when working in the `sqlanvil/` project.

> **Writing a sqlanvil data *project*** (`.sqlx`, `workflow_settings.yaml`, `.df-credentials.json`
> for Postgres/Supabase) rather than hacking on this codebase? Follow [`AGENTS.md`](./AGENTS.md)
> (the cross-agent authoring guide) / the `sqlanvil-engineering-fundamentals` skill — it corrects
> the Dataform/BigQuery priors that otherwise produce broken sqlanvil code. This file is for work
> on the sqlanvil **codebase** (TypeScript, Bazel, protos).

## What This Is

**sqlanvil** is Ivan's fork of [`dataform-co/dataform`](https://github.com/dataform-co/dataform), fully renamed and repositioned as an open-source SQL workflow tool with first-class support for **BigQuery, PostgreSQL, Supabase, and MySQL/MariaDB** (upstream Dataform OSS dropped Postgres support after the Google acquisition).

- **Upstream**: `git@github.com:dataform-co/dataform.git` (Google's Dataform OSS — low activity; focus shifted to hosted BigQuery product)
- **Origin**: `git@github.com:sqlanvil/sqlanvil.git`
- **Marketing site**: sibling repo `../sqlanvil-com/` — static HTML on Vercel. (Vercel project/team IDs are in the gitignored `CLAUDE.local.md`.)

## Stack

- **Language**: TypeScript
- **Build**: Bazel 9 (9.3.3, via Bazelisk; upstream #2528, taken 2026-12-10) — **bzlmod** (`MODULE.bazel`, migrated in #41; workspace name `sa`). JS side is **rules_js + rules_ts over `pnpm-lock.yaml`** (upstream #2352, taken 2026-10-15): Bazel fetches its own Node (26.15; upstream #2590 — the published CLI requires Node.js 24.15+, upstream #2617, FR-043) and pnpm (12.23.0, from `packageManager`; pnpm 12 reads the overrides and build allow-list only from `pnpm-workspace.yaml`); `//:node_modules/<pkg>` labels replace the old `@npm//<pkg>`; `tools/ts_library.bzl` wraps `ts_project`; tests are `js_test`s with `testing/resolver-patch.js` resolving `sa/...` at runtime; the CLI/worker bundles are rollup 4 (upstream #2614; `packages/rollup.config.mjs`, commonjs plugin with `ignoreDynamicRequires` so `nativeRequire("@duckdb/node-api")` survives), core is a webpack bundle. TypeScript 7.0.2, the native compiler (upstream #2598; it ships no JS compiler API, so eslint and `tools/docs/ts_extractor.ts` use `@typescript/typescript6` — `eslint.config.js` redirects `typescript` for typescript-eslint; an implicit-`any` return is an error, so write `.catch((): void => undefined)`); tslint retired (eslint only, `eslint.config.js`). Add deps with `bazel run -- @pnpm//:pnpm --dir "$PWD" add <pkg>`, never a global pnpm. Native Bazel works on macOS: deliverables/tests build with no flags; full-tree `bazel build //...` wants `--config=macos-cpp` (plus the `DEVELOPER_DIR` pair in the build notes when Xcode is selected). `./scripts/docker-bazel` remains an optional hermetic container.
- **Protos**: protobuf (`protos/*.proto`) for core/configs/db_adapter/etc.
- **Target warehouses**: BigQuery, PostgreSQL, Supabase, and MySQL/MariaDB — all four adapters on `main` and integration-verified
- **No npm `scripts`** in `package.json` — everything runs through Bazel, the reference docs included: `bazel run //docs:update_reference` (`tools/docs/`, upstream #2523/#2534) rewrites the 12 reference pages in the sibling `../sqlanvil-com` checkout (`COM_REPO` overrides it), keeping each page's front matter.

## Layout

```
core/         Compiler + action types (table/view/incremental/assertion/operation/notebook/declaration)
cli/          CLI: cli/index.ts registers one module per command from cli/commands/ (shared flags in
              cli/common_options.ts, workflow_settings overrides in cli/project_config_options.ts);
              per-adapter glue in cli/api/dbadapters/ — bigquery, postgres, supabase, mysql
protos/       Protobuf definitions for core/configs/execution/db_adapter
tools/        Bazel rules + docker test fixtures (tools/postgres/, tools/supabase/, tools/mysql/)
tests/        Integration specs (bigquery + postgres + supabase + mysql/mariadb) against real warehouses
examples/     Sample SQLAnvil projects
scripts/      `./scripts/run` is the CLI entrypoint wrapper
```

## Common Commands

```bash
# One-time
npm i -g @bazel/bazelisk
sudo sysctl -w kern.maxfiles=65536   # Mac only — Bazel hits the default fd limit

# Run the CLI (`sqlanvil` binary)
./scripts/run help
./scripts/run compile path/to/project

# Tests
bazel test //...                     # everything
bazel test //core/...                # core only
bazel test //cli:index_test          # CLI integration (needs GCP creds — see contributing.md)
```

## Design Directive — Rename Is Mandatory

The rename from Dataform → SQLAnvil is complete in the implementation (proto packages, most internal references, CLI routing, and branding). A final documentation pass was performed to remove outdated statements.

Remaining references are intentional:
- Historical context and upstream links
- Legal attribution in NOTICE/README.md
- BigQuery documentation links in `configs.proto`

This satisfies the trademark requirement. No further code changes needed for rename.

## Design Directive — Postgres Is First-Class

The Postgres adapter is **not** a BigQuery adapter with translated SQL. It generates idiomatic Postgres DDL/DML. Typical sqlanvil users may never have touched BigQuery; they should never see BigQuery quirks like `CREATE PRIMARY KEY mykey NOT ENFORCED`, `OPTIONS(...)` table options, `PARTITION BY`/`CLUSTER BY` clauses, or BigQuery's `MERGE` dialect.

Two adapter variants ship:

- **`postgres`** — standard Postgres. Idiomatic DDL, `INSERT ... ON CONFLICT` for upserts, native `CREATE INDEX`, tablespaces, fillfactor, partitioning via `PARTITION BY RANGE/LIST/HASH`.
- **`supabase`** — extends `postgres` with Supabase-specific surface area: RLS policies in actions, Realtime publications, `pgvector` indexes, Supabase Wrappers (FDW) declarations. `pg_cron` jobs and `auth.users` references have no options of their own and none are planned: a project writes them as operations.

Implications for the Antigravity reintegration doc: Phase 3 ("Interface Alignment") is **under-scoped**. It frames the work as making the restored adapter implement BigQuery's `IDbAdapter` interface. Real work also includes:

- Postgres-specific action config blocks (e.g., `postgres: { tablespace, fillfactor, indexes, partition }` parallel to the existing `bigquery: { partitionBy, clusterBy, ... }`).
- A separate Postgres SQL generator path in `core/compilation_sql/` rather than reusing BigQuery's.
- Config schema additions in `protos/configs.proto` for both variants.

## Status — Postgres & Supabase Adapters (landed + integration-verified)

Both adapters are merged to `main` and **integration-verified** (2026-06-03): `//tests/integration:postgres.spec`, `:supabase.spec`, and `:supabase_rls.spec` pass against a local Docker Postgres + pgvector container — the last proves RLS is actually **enforced** (rows filtered for the `authenticated` role), not merely created. In place:

- **Adapters:** `cli/api/dbadapters/{postgres,supabase}.ts` + `{postgres,supabase}_execution_sql.ts` (Supabase extends Postgres). SQL gen so far: `create table`, `INSERT … ON CONFLICT` upsert, assertions.
- **Supabase action types** (`core/actions/`): `rls_policy`, `realtime_publication`, `wrapper`, `vector_index` — emit real DDL (`CREATE POLICY`, `ALTER PUBLICATION`, `CREATE FOREIGN TABLE`, vector index), unit-tested in `supabase_actions_test.ts`. RLS **enforcement** (a policy actually filtering rows by `auth.uid()`) is verified end-to-end in `tests/integration/supabase_rls.spec.ts`.
- **Config protos:** `PostgresOptions`, `SupabaseOptions`, and the nested `WarehouseConfig` / `{Postgres,Supabase,BigQuery}Connection` union in `protos/configs.proto`.
- **CLI:** `cli/commands/{run,test,validate}_command.ts` branch the adapter on `projectConfig.warehouse ∈ {bigquery, postgres, supabase}`; `credentials.ts` validates `PostgresConnection`.

**Remaining work** (authoritative plan: `postgres_first_class_design.md` in the [`sqlanvil/docs`](https://github.com/sqlanvil/docs) repo, §6):

1. **`PostgresOptions` DDL — generated.** ✅ Done (unit-tested in `cli/api/execution_sql_test.ts` + integration-tested in `tests/integration/postgres.spec.ts` against live Postgres): storage options (`unlogged`, `fillfactor`, `tablespace`); indexes (btree/hash/gin/gist/brin, `unique`, `INCLUDE`, partial `WHERE`, per-column **opclass**) for standard + incremental tables; **materialized views** (`view` + `materialized: true` → `CREATE MATERIALIZED VIEW`, drop+recreate each run); and native **partitioning** (RANGE/LIST/HASH) — bridged via a staging table (`CREATE UNLOGGED TABLE stage AS query WITH NO DATA` → `CREATE TABLE (LIKE stage) PARTITION BY …` → child partitions from `partition.partitions[]` bounds + optional DEFAULT → `INSERT … SELECT`), verified routing rows to the right child on real PG.

   **MV refinements also done**: `no_data` (→ `WITH NO DATA`) and `REFRESH`-on-rerun (opt in via `refresh_policy: "on_dependency_change"` — refreshes an existing matview in place instead of drop+recreate; default still drops+recreates, which also picks up definition changes). These are settable from a view's sqlx config: `ViewConfig` now carries a `postgres` block (field 22), wired in `core/actions/view.ts` and compile-tested in `core/actions/view_test.ts` — so `config { type: "view", materialized: true, postgres: { refreshPolicy, noData, indexes } }` flows through to the compiled `Table.postgres` the executor reads. This required teaching the adapter to **detect materialized views** — `table()`/`tables()` now union `pg_matviews`/`pg_attribute` since `information_schema` excludes matviews — and a `MATERIALIZED_VIEW` value on the `TableMetadata.Type` proto enum. All integration-tested on live PG (adapter detection, in-place refresh via oid stability, unpopulated `WITH NO DATA`).

   `#1 is effectively complete.` Remaining nice-to-have: opclasses on partitioned indexes. (Tablespace on partitioned parents + sub-partitioning landed in #21; fillfactor on a partitioned parent is invalid in Postgres, so it's not a gap.)
2. **`warehouse:` config shape — settled as FLAT (✅).** `workflow_settings.yaml` uses a flat `warehouse:` string (`bigquery`/`postgres`/`supabase`) + flat defaults; the connection (with secrets) stays in the gitignored `.df-credentials.json` (`PostgresConnection` shape). The design doc's earlier "nested `warehouse: { kind, connection }`" decision was overturned (it would have put secrets in committed config) — see `postgres_first_class_design.md` §8.2. Unknown `warehouse:` values are now rejected in `workflowSettingsAsProjectConfig` (unit-tested in `core/main_test.ts`) instead of silently defaulting to BigQuery. The proto `WarehouseConfig`/`*Connection` union remains the `.df-credentials.json` shape, not a workflow_settings block.
3. **Generator location — reconciled (✅).** Execution-time SQL gen lives in `cli/api/dbadapters/*_execution_sql.ts` (implementing `IExecutionSql`, parallel to `bigquery_execution_sql.ts`); `core/compilation_sql/` keeps only compile-time/warehouse-agnostic SQL. This is the intended layout — the design doc's earlier `core/compilation_sql/postgres/` location was corrected (see `postgres_first_class_design.md` §2 as-built note); no code relocation needed.

**Run the integration tests** — `./tools/postgres/run-postgres-db.sh` boots a Postgres+pgvector container; run the specs with **native bazel** against `127.0.0.1`, passing env with `--test_env` (the `:postgres.spec`/`:supabase.spec` targets are runnable; the `*_tests` suffixes are compile-only macros). Native runs validated for all five specs on 2026-07-04 — `docker-bazel` is no longer required (if you do use it, connect via `host.docker.internal` instead):

```bash
PG_HOST=127.0.0.1 PG_PORT=5432 PG_USER=postgres PG_PASSWORD=password PG_DATABASE=postgres \
  bazel test //tests/integration:postgres.spec \
  --test_env=PG_HOST --test_env=PG_PORT --test_env=PG_USER --test_env=PG_PASSWORD --test_env=PG_DATABASE
```

The same pattern runs `:supabase.spec` / `:supabase_rls.spec` with `SUPABASE_*` env (the bare-PG container is enough — the RLS spec seeds the auth primitives itself). For high-fidelity Supabase testing (real `anon`/`authenticated`/`service_role`, `auth` schema, Realtime), `./tools/supabase/run-supabase-stack.sh` boots the full local Supabase stack via the Supabase CLI on port 54322 and prints the matching test command.

## Nice-to-haves / roadmap

- **`sqlanvil validate` — feature complete (all four warehouses, live-verified).** Postgres/Supabase/MySQL via `EXPLAIN`, BigQuery via dry-run + a shadow *dataset* of `LIMIT 0` stub tables. Integration-tested on real Postgres, MySQL, **and live BigQuery** (`tests/integration/bigquery.spec.ts` validate suite, project `sqlanvil`). One small known gap: the **orphan-shadow sweep is a no-op on BigQuery** — `listSchemas` uses an unqualified `information_schema.schemata`, which BQ rejects (needs `` `project`.INFORMATION_SCHEMA.SCHEMATA ``); the sweep is best-effort/caught, and each run still drops its own shadow in `finally`, so this only matters for hard-killed BQ runs. Design + plan: `sqlanvil-private/planning/{specs,plans}/2026-06-24-validate-command-*`.

## Fork Hygiene

- Upstream changes still merge in cleanly today; the longer Ivan diverges (renames, Postgres adapter, future Supabase-specific features), the harder this gets. When pulling upstream, prefer rebasing feature branches onto `upstream/main` over merge commits to keep the history readable.
- The rename sweep (`rename/dataform-to-sqlanvil`) is complete. Future upstream merges should be straightforward.

## Things To Know

- **Cross-warehouse sources (named connections).** A postgres/supabase warehouse reads other
  warehouses via `connections:` — two mechanisms: the **FDW bridge** (`mode: fdw`, live foreign
  table via `wrappers`, `core/actions/{wrapper,foreign_table}.ts`) and **runner-extract**
  (`mode: runner-extract` — the CLI reads the source at run time and materializes a plain
  `<conn>_ext.<name>` table; `core/actions/extract.ts`, `cli/api/dbadapters/{bigquery,mysql}_extract.ts`
  + shared `extract_load.ts`; dispatched by `spec.platform` in `run.ts`). BigQuery supports both
  modes (+ `billingProject`, keyless `accessToken`, `impersonateServiceAccount`); **MySQL/MariaDB sources (1.18) are
  runner-extract only** (`mode: fdw` = compile error in `session.ts declare()`). `introspect` maps
  source types → PG types (`mapMysqlType` etc.). Gotcha: the `Declaration` constructor MUTATES its
  config (`schema` → `dataset`) — read both in `declare()` branches. Single write warehouse: a
  mysql warehouse can't read connections.
- **Python script actions (`python:` in actions.yaml, 1.20).** Execution-time user scripts as DAG
  nodes (file staging / glue before an `import`); compile NEVER runs Python (hermetic-compile
  invariant — Cloud pinned releases depend on it) and no warehouse credentials are injected
  (scripts stage files; `import` loads them). Language-neutral protos (`Script`/`ScriptSpec`/
  `ScriptConfig` with a `language` field — `python:` is yaml sugar normalized PRE-verification in
  `core/main.ts normalizeScriptSugar`); a second language = a CLI resolver + sugar entry, not a
  proto migration. Code: `core/actions/script.ts` (compile checks use compileConfig.filePaths —
  the CLI globs ALL project files; testing/run_core.ts now mirrors that), `cli/api/commands/
  script_run.ts` (spawn contract: cwd=projectDir, SA_VARS/SA_ACTION_NAME, tail-capped output,
  30-min default timeout; `scriptRun` seam in run.ts), `script_env.ts` (validate's embedded
  checker under the RESOLVED interpreter: version/requirements/syntax, offline — packaging or
  pip-vendored fallback; FAILURE blocks dependents). Hosted rejection lives in the CLOUD runner
  pre-flight (`assertNoScriptActions`), not the engine. Gotcha: `py_compile` refuses /dev/null
  as cfile — the checker uses builtin `compile()` instead. Integration: script→import chain in
  postgres.spec. Spec: `sqlanvil-private/planning/specs/2026-07-04-python-script-actions-design.md`.
- **File import (`type: "import"`).** The symmetric inverse of `type: "export"` (1.8.0): loads a
  Parquet/CSV/JSON file into a **table in the warehouse**, so it's `ref()`-able (a *producer*, unlike
  export's terminal sink). **Config-only** (no SQL body, like `declaration`) — `import: { location,
  format, overwrite }`; `location` is the verbatim source file/glob/URI (NOT a derived filename). On
  **BigQuery** it's native `LOAD DATA OVERWRITE|INTO … FROM FILES(…)` (gs:// only). On
  **Postgres/Supabase** the runner loads it via the DuckDB **bridge** (read-write `ATTACH`, then
  `CREATE TABLE pg."s"."t" AS SELECT * FROM read_parquet(…)` to replace, or `INSERT INTO … SELECT` to
  append). **MySQL** throws (not supported yet, like export). Data loads as-is (no transform — shape
  it downstream); `overwrite` defaults true (drop+create), `false` appends to an existing table.
  Honest framing: this is *file movement into your warehouse*, not "your warehouse reads Parquet
  live" — preserves the single-write-warehouse model. `validate` treats imports as SKIPPED (no
  planner query; file columns unknown pre-run), so a model reading an imported table is BLOCKED.
  Code: `core/actions/import.ts` (config-only `Import` builder), `cli/api/dbadapters/duckdb_import.ts`
  (`buildImportSql`/`runDuckdbImport`; shares `buildSecretSql`/`schemeOf`/`buildAttachSql` with
  `duckdb_export.ts` — `buildAttachSql(pg, {readOnly:false})` for the RW attach), per-warehouse
  `createImportTasks` on each `*_execution_sql.ts`, `run.ts` `task.type==="import"` dispatch
  (`duckdbImport` seam). Integration-tested in `postgres.spec` (live export→import round-trip,
  overwrite + append). Design/plan: `sqlanvil-private/planning/{specs/2026-06-24-duckdb-warehouse-adapter-design.md,plans/2026-06-26-duckdb-import-action-plan.md}`.
- **Queryable artifacts (`sqlanvil query` / `inspect`).** `compile` writes a catalog and `run` adds a run-history entry as **Parquet** under `<projectDir>/target/` (`catalog/{actions,dependencies,columns}.parquet`, `runs/run_<ts>.parquet`) — best-effort, never fails compile/run; `--no-artifacts` disables. `sqlanvil query "<sql>"` runs SQL over them (views: `actions`, `dependencies`, `columns`, `runs`) via the bundled DuckDB; `sqlanvil inspect` prints counts-by-type + latest-run summary + recent failures. **`sqlanvil docs`** renders a self-contained HTML catalog (models, types, tags, columns, object-level dependency edges, last-run status) to `target/docs/index.html` — no column-level lineage, no graph viz, no server/CDN (`cli/api/commands/docs.ts`: pure `renderDocsHtml` + `buildDocsModel`). Inline CTE preview (assessment §4.4) is deferred to the VS Code extension (needs a warehouse connection). Code: `cli/api/commands/artifact_rows.ts` (pure compiledGraph/runResult → rows) + `artifacts.ts` (`writeArtifacts`/`safeWriteArtifacts`), `cli/api/dbadapters/duckdb_artifacts.ts` (`writeParquet` rows→temp JSON→`COPY`; `queryParquet` over `read_parquet` views), shared DuckDB conn in `cli/api/dbadapters/duckdb.ts` (`withDuckdb`, used by exports too), CLI `cli/commands/{query,inspect,docs}_command.ts` (shared `artifact_views.ts`) + the compile/run hooks in `compile_command.ts`/`run_command.ts`. Warehouse-agnostic (no warehouse connection needed to query). Tell users to gitignore `target/`. Integration-tested via `cli/api/commands/artifacts_integration_test.ts` (DuckDB round-trip, incl. empty rowsets).
- **`sqlanvil validate`** (Postgres/Supabase/MySQL via `EXPLAIN`, + BigQuery via dry-run) walks the compiled DAG in topological order and validates each model against the warehouse planner (`EXPLAIN`) without executing. It compiles into a timestamped shadow namespace (a validation `schemaSuffix` composed onto the project/env suffix) and, after each model passes, materializes an **empty** stub (`CREATE TABLE … WITH NO DATA` on Postgres; wrapped `LIMIT 0` on MySQL; views via `CREATE VIEW`) so downstream `${ref()}`s resolve; the shadow schema(s)/database(s) are dropped in a `finally`. Per-action result is **PASS / FAILURE / BLOCKED** (a model whose only problem is an upstream failure) **/ SKIPPED** (operations — not validated); any FAILURE or BLOCKED exits non-zero. Code: `cli/api/commands/validate.ts` (orchestrator) + `validate_graph.ts` (topo + classification), builders on each `*_execution_sql.ts` (`validationStubSql`/`createSchemaSql`/`dropSchemaCascadeSql`), CLI in `cli/commands/validate_command.ts` (its exported `runValidate` backs both the `validate` command and the `run --dry-run` alias in `run_command.ts`). **`run --dry-run` on Postgres/Supabase/MySQL now validates instead of executing** — previously it was a no-op that still applied changes while printing "no changes". BigQuery keeps its native server-side dry-run on `run --dry-run`; the `validate` *command* additionally supports BigQuery (shadow dataset of `LIMIT 0` stubs), live-verified against project `sqlanvil` (see Nice-to-haves for the BQ sweep caveat). Each run first **sweeps orphaned shadows** — `*sqlanvil_validate_<ts>` schemas/databases older than 1h, left by killed runs (`sweepOrphanShadows`, matched by the `sqlanvil_validate_` marker so real schemas are never touched).
- **Metadata** (`description:` + `columns: {}` in a sqlx `config`) is fully supported on Postgres: compiled into the action descriptor (unit-tested in `core/actions/*_test.ts`), applied via `setMetadata` → `COMMENT ON TABLE|VIEW|MATERIALIZED VIEW … IS …` + `COMMENT ON COLUMN …` (single-quotes escaped), and read back through `table()` via `pg_description`. Integration-tested in `postgres.spec` for **tables, incremental tables, views, and materialized views** (matviews need `COMMENT ON MATERIALIZED VIEW`, keyed off the resolved metadata type — `COMMENT ON VIEW` errors on a matview).
- **Auto-assertions** from `config { assertions: { uniqueKey / uniqueKeys / nonNull / rowConditions } }` work on Postgres: the compiler (`core/actions/base.ts`) generates one assertion action per `uniqueKey` — `uniqueKey` (single key, single/multi-column) or `uniqueKeys` (one or more keys, each single/multi-column) — plus `nonNull`/`rowConditions`. The uniqueness SQL (`compilation_sql/index.ts` `indexAssertion`) double-quotes columns for postgres/supabase. Integration-tested in `postgres.spec` (single-column dup → assertion FAILS; multi-column + single-column unique keys → PASS).
- **pre_operations / post_operations** run before/after a table build on Postgres. For incremental tables the adapter selects `preOps`/`postOps` on create + full-refresh and `incrementalPreOps`/`incrementalPostOps` on incremental **appends** (`postgres_execution_sql.ts`, `shouldWriteIncrementally`). **Gotcha (verified end-to-end via `examples/postgres_shop`):** the compiler evaluates a single `post_operations` block in *both* contexts (`incremental_table.ts:602-612`), so an **unwrapped** op lands in both `postOps` *and* `incrementalPostOps` and runs on every append — a bare `ALTER TABLE … ADD PRIMARY KEY` then errors with "multiple primary keys". One-time DDL must be wrapped in `${when(!incremental(), \`…\`)}` so it only lands in the create-path ops. Caveat: on a **materialized view** post-ops re-run after every build, including an opt-in `REFRESH`, so keep matview post-ops idempotent (Postgres matviews can't have PKs/constraints anyway).
- **Operations** (`type: "operations"`) run arbitrary SQL and work on Postgres (the task generator is dialect-agnostic) — so stored **procedures/functions** (`CREATE PROCEDURE/FUNCTION`, `CALL`), triggers, `CREATE EXTENSION`, `GRANT`, etc. are all expressible via operations (no dedicated action type). sqlx splits operation statements on `---`, not `;`, so PL/pgSQL `$$ … ; … $$` bodies survive. Verified in `postgres.spec` ("operations run a stored PROCEDURE with a $$ body").
- The legacy root `api/` directory is **gone** — all adapter code lives under `cli/api/dbadapters/`. (The old reintegration assessment doc references `api/`; that relocation is done.)
- Integration tests need real warehouses: BigQuery creds in `test_credentials/bigquery.json` (a `{projectId, location, credentials}` wrapper, not a raw key — see contributing.md); Postgres/Supabase via the Docker container from `./tools/postgres/run-postgres-db.sh`, reached as `127.0.0.1` with native bazel (or `host.docker.internal` only if running inside `docker-bazel`).
- Rename audit (performed via grep): No active `@dataform/*` imports or `dataform.*` proto usages remain in code. All critical paths use `sqlanvil`. Remaining mentions are docs/comments/links.

<!-- prd-toolkit:start -->
## Product requirements (by prd_block.py; do not edit)

The PRD at `docs/prd/sqlanvil` (version 5.2.0) is the authority.

- To learn what an area does, run `/prd-toolkit:prd-context <area>` and work from its pack; read
  whole PRD files only to edit them. Build an approved change with
  `/prd-toolkit:prd-build <area> <IDs>`. Code implements the PRD; it never defines behaviour the PRD
  lacks.
- Every behaviour change in an adopted area starts with `/prd-toolkit:prd-change`, before code; one
  to a cited item, with `/prd-toolkit:prd-change-set`.
- Gap rule: if the PRD is silent on what you need, stop and raise it with
  `/prd-toolkit:prd-change`. Do not guess or read the code to fill the gap.
- Deploy with `/prd-toolkit:prd-deploy`; never run a runbook command yourself.
- A bug, a failing test, an error or a failed deploy goes to `/prd-toolkit:prd-error` (skill
  `prd-toolkit:handling-errors`) before any code changes.
- Commits cite IDs: `Refs: FR-012`.
- Install the hooks once per clone:
  `.prd-toolkit/prd hooks install docs/prd/sqlanvil`.
- Lint runs inside the prd-toolkit skills; after any PRD edit, finish through
  `/prd-toolkit:prd-change`.

Required skills:
- `superpowers:writing-plans` for planning a change
- `superpowers:test-driven-development` for writing code
- `superpowers:systematic-debugging` for diagnosing a failure

Adopted areas: cli, postgres, artifacts, release
<!-- prd-toolkit:end -->
