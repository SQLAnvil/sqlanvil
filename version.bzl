# SQLANVIL_VERSION is the published @sqlanvil/* package version (sqlanvil's own
# SemVer line). DF_VERSION is the upstream dataform-co/dataform release this fork
# is synced to — surfaced as metadata (e.g. `sqlanvil --version`), not the package
# version. Bump SQLANVIL_VERSION for sqlanvil releases; bump DF_VERSION on upstream syncs.
SQLANVIL_VERSION = "2.0.0"
# 3.0.64 reviewed; taken selectively. Four upstream commits:
#
#   * #2228 protobufjs 7.6.3 -> 7.6.5. TAKEN (we were on 7.6.4 for the direct dep and 7.5.8 for
#     the `**/protobufjs` resolution; both now unify on 7.6.5, which also drops the
#     @protobufjs/inquire dynamic-require chain).
#
#   * #2235 lineage.enabled on WorkflowSettings/ProjectConfig. NOT TAKEN. It gates OpenLineage
#     emission to Google's Knowledge Catalog, read only by their hosted runner — inert in OSS —
#     and lineage is a standing won't-build for sqlanvil. It also could not be taken verbatim:
#     upstream assigns ProjectConfig.lineage_enabled = 25, which we already ship as
#     preserve_governance_controls (itself renumbered off upstream's 24; see the note above it),
#     and WorkflowSettings.lineage = 19, which we already ship as environments. Any future take
#     needs 26 / 21.
#
#   * #2211 "Integrate JiT compilation into CLI runtime". NOT TAKEN. This is the one that looks
#     like a straight merge and isn't. Its run.ts refactor drops the `withClientLock` wrapper
#     around an action's tasks and passes the adapter itself where a leased client was used.
#     That is free for upstream because BigQuery's withClientLock is `callback(this)` — a no-op
#     passthrough over a stateless REST API. Ours is not: the postgres and mysql executors lease
#     ONE pooled connection for the duration of an action, so every task in that action shares a
#     session. Taking the refactor would demote that to a fresh lease per statement and silently
#     break anything depending on session state across an action's tasks — temp tables,
#     SET/session GUCs, and transactions spanning pre_operations -> main -> post_operations.
#     Note this leaves sqlanvil exposing .jitCode()/jitData() (inherited from #2109/#2170/#2182)
#     with NO runtime that executes them: build.ts never copies jitCode onto the ExecutionAction
#     and run.ts has no JiT path. Closing that gap — either by wiring a JiT runtime written
#     against our leased-connection model, or by rejecting .jitCode() at compile time — is
#     tracked separately; it is not a merge of #2211.
#
#   * #2240 version bump only.
#
# Also taken, adapted: #2211 touches printExecutedActionErrors, which we shared a bug with —
# it indexed executionAction.tasks by the *filtered* failing-task position, so a failure after a
# passing pre_operation printed the wrong SQL. Upstream's `?.` only silences the crash; ours is
# fixed to index by true task position.
#
# 3.0.65 reviewed; one commit taken. Six upstream commits:
#
#   * #2227 `format --ignore-js-files`. TAKEN (adapted to our inline `option(...)` idiom rather
#     than upstream's INamedOption const). Restricts the default formatter glob to `*.sqlx`, which
#     matters more here than upstream — sqlanvil projects lean on `includes/*.js`.
#
#   * #2243 / #2246 / #2249 PropertyGraph (proto surface, action class, review follow-up).
#     NOT TAKEN. Two hard field-number collisions: upstream assigns ActionConfig.property_graph = 9
#     (we ship rls_policy = 9; next free is 16) and CompiledGraph.property_graphs = 16 (we ship
#     `repeated Import imports = 16`; next free is 19). Renumbering isn't worth it: SQL/PGQ property
#     graphs are BigQuery-only with no Postgres or MySQL equivalent, so it would be dead weight in
#     three of four adapters. And upstream hasn't finished it — at tag 3.0.65 nothing in
#     session.ts / actions/index.ts / main.ts / build.ts / run.ts constructs a PropertyGraph, so
#     it is unreachable from a project. Revisit only if it lands wired AND a target warehouse
#     other than BigQuery grows SQL/PGQ. (3.0.66 wired it — see below — the second condition
#     still doesn't hold.)
#
#   * #2223 "Wire assertion actions into the JiT compilation runtime" and #2185 "JiT test suite".
#     NOT TAKEN — both are downstream of #2211, declined above; there is no JiT runtime here to
#     wire into (no `jit` reference exists in run.ts, cli/index.ts, or the dbadapters). Note
#     protos/jit.proto is UNCHANGED in 3.0.65 and we already carry
#     JIT_COMPILATION_TARGET_TYPE_ASSERTION = 4 and JitAssertionResult, so proto parity costs
#     nothing and there is no numbering debt to pay later.
#
#     3.0.65 also finishes what #2211 started: it DELETES withClientLock from the IDbAdapter
#     interface (cli/api/dbadapters/index.ts) and from the BigQuery adapter, and strips the
#     corresponding stubs from tests/api/api.spec.ts. Explicitly NOT TAKEN — that is free upstream
#     (theirs was `callback(this)`) but we have six real implementation sites (postgres.ts,
#     mysql.ts, utils/postgres.ts, utils/mysql.ts, the interface, and bigquery.ts) and run.ts
#     leases one pooled connection per action through it. See the note at core/utils.ts:331.
#
#   * #2250 version bump only.
#
# Divergence watch: upstream's Runner has now moved far enough that their own tests call
# `Runner.resume(...)`, a static factory we do not have. Expect every future upstream run.ts
# change to conflict. When taking any future run.ts / cli index.ts change, preserve our
# `--timeout` semantics: it is COMPILE-ONLY here (all four commands pass it solely to
# compile(); the run command's RunConfig never carries timeoutMillis). #2211 silently
# redefined it upstream as a whole-command deadline that cancels in-flight work with no
# message — reported as upstream issue #2247 ("breaking existing runs without any error
# output"). Do not import that redefinition.
#
# 3.0.66 reviewed; four commits taken, one of them partially. Ten upstream commits:
#
#   * #2236 incremental table + metadata.extraProperties. TAKEN, adapted. Reproduced here first:
#     `type: "incremental", onSchemaChange: "IGNORE", metadata: { extraProperties: {...} }` failed
#     with `Unexpected property "priority"` (a plain `table` with the same block compiled fine).
#     protobufjs's verify() returns at its FIRST error — the enum-as-string — so the nested
#     Struct never got normalized. Upstream replaced its verify() call with fromObject(); we KEEP
#     our verify() call (it backs the object-in-scalar-field guard, see common/protos/index.ts)
#     and add the fromObject() normalization pass after it, plus a Struct.fromObject monkey-patch
#     mirroring Struct.verify. Their view/assertion tests taken verbatim; the incremental one
#     rewritten against our expected shape.
#
#   * #2252 `--dot` emitted `"x" [label="x";` for operations (missing `]`). TAKEN — reproduced.
#
#   * #2245 vm2 3.11.4 -> 3.11.6. TAKEN.
#
#   * #2256 "Restore --timeout as compile-only; add --execution-timeout" — upstream's fix for our
#     issue #2247. TAKEN in part. The *restore* is a no-op here: --timeout never changed. Taken:
#     `run --execution-timeout` (wired to RunConfig.timeoutMillis, which Runner already honoured
#     but nothing set), the top-level "Run timed out / Run cancelled." stderr line so exit 1 is
#     never silent, and the `(reason)` suffix on per-action SKIPPED lines. NOT taken: the
#     "--timeout only bounds compilation" advisory (there was no semantics change to warn about
#     here) and the JiT-timeout wording.
#
#   * #2251 / #2253 / #2255 PropertyGraph wired into compile, build and DDL execution. NOT TAKEN.
#     This trips the "lands wired" half of the 3.0.65 revisit condition, but not the other half:
#     SQL/PGQ is still BigQuery-only, and the field-number collisions (ActionConfig 9,
#     CompiledGraph 16) are unchanged. Still declined.
#
#   * #2248 / #2254 OpenLineage RunEvents to Knowledge Catalog Lineage (new cli/api/lineage/,
#     ~1,500 lines incl. tests, GCP-only sink). NOT TAKEN — lineage is a standing won't-build.
#
#   * #2257 version bump only.
#
# JiT — DECIDED (3.0.65): sqlanvil does not build a JiT runtime, and JiT commits stay declined as
# a standing policy rather than a per-release judgement call. The open question from the 3.0.64
# note ("wire a runtime, or reject at compile time") is resolved in favour of rejecting — and the
# guard is already in place: rejectJitCompilation (core/utils.ts, landed in 1.30.0) throws at
# compile time from .jitCode() on all five action classes and from jitData(), with the error
# attributed to the right file/target by Session.compile(). Tested in the per-action tests and
# main_test.ts. Nothing mechanical remains; future JiT upstream commits are declined on sight.
# 3.0.67 reviewed; one commit taken, extended. Seven upstream commits:
#
#   * #2260 LegacyConfigConverter mutated caller-shared configs. TAKEN, and extended. A JS
#     `const shared = {type: "table", bigquery: {...}, assertions: {...}}` reused across
#     `publish("t1", shared); publish("t2", shared)` left t2/t3 with an EMPTY bigquery block:
#     Session.publish spreads the config into a fresh top-level object per call, but the nested
#     `bigquery` / `assertions` objects stay shared, and the converter's hoist-then-delete loop
#     stripped them on the first pass. Regression from upstream #1780 (3.0.10) — present here
#     too. Upstream's fix (shallow-clone both nested objects before mutating) applied cleanly,
#     test taken verbatim. EXTENDED: upstream missed core/actions/view.ts, which has its own
#     hoist-then-delete loop over `bigquery` (labels/additionalOptions/partitionBy/clusterBy)
#     outside the converter, so a shared materialized-view config still lost its partitioning
#     on the second publish. Same one-line clone added there, with a mirrored view test.
#     Reported upstream as #2267; fixed by #2273 (post-3.0.68, identical one-line clone +
#     view_test). Already carried here — expect a no-op when 3.0.69 is reviewed.
#
#   * #2259 / #2261 / #2262 / #2263 / #2264 OpenLineage emitter hardening (endpoint routing,
#     retry, structured errors, DATAFORM_LINEAGE_DEBUG, UNAUTHENTICATED skip, tests). NOT TAKEN —
#     all land in cli/api/lineage/, which does not exist here; lineage is a standing won't-build.
#
#   * #2265 version bump only.
#
# Nothing else in the release touches core/, cli/index.ts, run.ts, or the dbadapters.
# 3.0.68 reviewed; one commit taken. Four upstream commits:
#
#   * #2271 ref()/resolve() compilation errors blamed on "index.js". TAKEN, verbatim. Reproduced
#     here first: `SELECT 1 FROM ${ref("FOO")}` in definitions/mytable.sqlx produced a
#     CompilationError with fileName "index.js" (their regression test went red against our
#     tree before the fix). Session.resolve calls compileError() with no explicit path, so it
#     fell through to getCallerFile(); under vm2 >= 3.11.3 the sandbox strips CallSite file
#     paths, and our __sqlanvil_current_file getter (cli/vm/compile.ts) is a module-LOAD stack —
#     by the time an action's callback runs inside Session.compile() the sqlx module has already
#     exited, so the top of the stack is the index.js entry. Fix tracks the current action's file
#     on the Session around action.compile() in compileGraphChunk and lets compileError() prefer
#     it over the caller-file fallback. Explicit-path callers are unchanged.
#
#   * #2258 PropertyGraph ref()/DAG dependencies and #2268 PropertyGraph CLI/E2E coverage. NOT
#     TAKEN — PropertyGraph is a standing decline (BigQuery-only; proto field-number collisions,
#     see the 3.0.65 note). #2258's `Session.resolveTarget` extraction is a refactor of resolve()
#     that exists only to serve PropertyGraph.resolveRefIntoDataSource; nothing else calls it, so
#     it is not carried. #2268's prune.ts / graphs.ts / console.ts hunks are all propertyGraphs
#     plumbing. #2268's new prune_test.ts is PropertyGraph-shaped throughout; not taken either.
#
#   * #2276 version bump only.
#
# Nothing in the release touches core/actions/, cli/index.ts, run.ts, or the dbadapters. The
# view.ts shared-config gap noted under 3.0.67 (our #2267) is fixed upstream by #2273, which
# is after 3.0.68 and will show up in 3.0.69.
#
# Carried ahead of 3.0.69 (2026-09-06): Session.declare passed the caller's config object straight
# into Declaration, whose verifyConfig renames database/schema -> project/dataset and replaces
# `columns` with protos IN PLACE — so a shared sources object in includes/ read back
# `undefined.undefined.orders` after declare(). publish()/operate()/assert() already spread theirs.
# Reported upstream as #2280; fixed by #2283 (shallow-clone in declare() + declaration_test).
# Same clone applied here at the top of declare() so the connection (FDW / runner-extract) paths
# keep reading the caller's untouched object; the two "constructor MUTATES config" comments in
# those paths are gone. Test taken verbatim (red here before the fix). Expect a no-op when
# 3.0.69 is reviewed.
#
# 3.0.69 reviewed (2026-09-07); one commit taken. Six upstream commits:
#
#   * #2273 View.verifyConfig shallow-clones `bigquery` before its hoist-then-delete loop.
#     ALREADY HERE — this is upstream's fix for our #2267, carried under 3.0.67 (same one-line
#     clone in view.ts, same test "a shared config object can be reused across publish()
#     calls without losing fields"). No-op.
#
#   * #2283 Session.declare shallow-clones its config. ALREADY HERE — carried ahead on
#     2026-09-06 (see above); our clone sits at the top of declare() so both Declaration call
#     sites and the connection paths share it. Upstream's declaration_test is the one we took
#     verbatim. No-op.
#
#   * #2163 dependabot: fast-xml-parser 5.5.6 -> 5.7.3 (transitive, via @google-cloud/storage).
#     TAKEN. Our yarn.lock had diverged (fast-xml-builder 1.1.4, no path-expression-matcher
#     ^1.5.0 / xml-naming), so the hunk didn't apply; the four replaced entries and three new
#     ones (@nodable/entities, anynum, xml-naming) were lifted from 3.0.69's lockfile instead
#     and verified with `yarn install --frozen-lockfile` under Bazel's yarn 1.13. Dev-tree
#     hygiene only: nothing in core/ or cli/ imports @google-cloud/storage and it is not in
#     either published package layer.
#
#   * #2275 tags on PropertyGraph actions and #2281 includeDependentAssertions=false on
#     PropertyGraph refs. NOT TAKEN — PropertyGraph is a standing decline (BigQuery-only; proto
#     field-number collisions, see the 3.0.65 note); core/actions/property_graph.ts does not
#     exist here. #2275's prune.ts hunk drops the `"tags" in action` guard purely so
#     propertyGraphs pass through; not carried.
#
#   * #2284 version bump only.
#
# Nothing else in the release touches core/, cli/index.ts, run.ts, or the dbadapters.
#
# Carried ahead of 3.0.70 (2026-09-08): upstream #2286 decomposes the monolithic cli/index.ts
# into cli/commands/<name>_command.ts + cli/common_options.ts + cli/project_config_options.ts,
# with index.ts only registering commands. Pure refactor, no behaviour change. Could NOT be
# applied as a patch — our index.ts had 15 commands to upstream's 9 and ~1,100 divergent lines —
# so the same split was redone by hand on our file, mirroring upstream's layout and file names
# so future upstream CLI commits land against matching files. Deviations from upstream's cut:
# the selection flags (actions/tags/include-*) and credentials/json/timeout/quiet/no-artifacts
# live in common_options.ts because validate/run/compile/format share them here (upstream keeps
# most of them private to run_command.ts); the environment helpers
# (projectConfigOverrideWithEnvironment, credentialsPathWithEnvironment) sit alongside; the
# artifact commands share cli/commands/artifact_views.ts; runValidate is exported from
# validate_command.ts for run --dry-run. Exported option consts gained explicit
# INamedOption<yargs.Options, "<flag>"> annotations (Bazel's declaration emit rejects the
# inferred yargs types — TS2742). Verified: `help` output for all 15 commands is byte-identical
# to the published 1.32.4 CLI; all //cli tests pass (incl. compile + run_e2e); smoke project
# compile/query/inspect/docs/run --dry-run behave identically. When 3.0.70 is reviewed, expect
# #2286 to be a no-op and later cli/commands/* commits to apply with path-only fuzz.
#
# Carried from an UNMERGED upstream PR (2026-09-08): #1846 (open since 2024-09) — a numeric
# `defaultProject`/`defaultDataset` in workflow_settings.yaml crashed much later in the proto
# encoder ("The \"string\" argument must be of type string ... Received type number"). Reproduced
# here first. Taken in spirit, not verbatim: upstream checks `typeof !== "string"` inside
# Session.compile(), which would also reject an ABSENT value; ours sits in
# workflowSettingsAsProjectConfig, fires only when the key is present and not a string, and
# names the YAML key ("Workflow settings error: defaultDataset must be a string (got 12345)").
# Both upstream tests adapted into core/main_test.ts. If #1846 ever merges, expect a conflict
# in session.ts to resolve by keeping ours.
#
# Reviewed ahead of 3.0.70 (2026-09-16):
#
#   * #2299 dependabot: js-yaml 4.3.0 -> 4.3.2. TAKEN. Not dev-tree hygiene this time:
#     @sqlanvil/core bundles js-yaml from our yarn.lock (external_deps = []), so published core
#     1.32.5 ships 4.3.0, which is open to two HIGH CPU-exhaustion advisories on untrusted YAML —
#     GHSA-5p4m-2wfm-xmqj (!!omap, fixed 4.3.1) and GHSA-2883-xcg3-v3hh (empty merge sources slip
#     past maxTotalMergeKeys, fixed 4.3.2). core parses workflow_settings.yaml / actions.yaml, and
#     the Cloud runner compiles customer repos with it. The package.json hunk applied; the yarn.lock
#     hunk didn't (its strip-ansi re-split doesn't match our lockfile), so only the js-yaml entry
#     was lifted. Verified: `bazel run @nodejs//:yarn install -- --frozen-lockfile`; //core/... and
#     //cli/api/... pass; the rebuilt core bundle contains 4.3.2's "abnormal merge sequence size"
#     guard (absent from the published 1.32.5 bundle). The CLI already takes js-yaml as an external
#     `^4.2.0` range, so fresh CLI installs resolved 4.3.2 regardless.
#
#   * #2313 removes typedoc + typedoc-plugin-markdown from package.json (Dependabot alert on the
#     marked@1.0.0 they pin) and has scripts/regenerate_docs fetch them on the fly with
#     `npx --yes -p typedoc@0.17.8 -p typedoc-plugin-markdown@2.2.17 typedoc`. DECLINED. Upstream
#     treats its reference docs as frozen; ours regenerate on every release (reference pages for
#     sqlanvil-docs and sqlanvil-com). The npx form is broken: typedoc 0.17.8 only peers on
#     `typescript >=3.8.3`, so npx installs TypeScript 7.0.2 beside it and typedoc crashes on load
#     ("Cannot read properties of undefined (reading 'ClassDeclaration')"); adding
#     `-p typescript@3.8.3` didn't change what npx resolved. It only appears to work from our repo
#     root because the local typedoc is still installed. No runtime exposure to decline: typedoc is
#     dev-only, not in either published package or the Bazel build, and only reads our own doc
#     comments. If an alert ever needs clearing, move typedoc + a pinned typescript@3.8.3 into
#     tools/typedoc/package.json beside postprocess.py rather than taking this. At the 3.0.70 sync,
#     resolve package.json / yarn.lock conflicts around typedoc by keeping ours.
#
#   * #2312 enforces prettier formatting on upstream PRs: scripts/lint gains a `prettier --check`
#     over .ts files changed since the branch point, a new scripts/format, a .prettierignore, and
#     run_tests_on_cloudbuild calls lint. DECLINED. Contributor tooling only; no engine or user
#     change. It doesn't fit here: (1) it sits on #2297 (tslint -> eslint, prettier 1.x -> 3.9.4),
#     not taken — our lint/run_tests still run tslint and we're on prettier ^1.14.2, so the hunks
#     don't apply and a forced check would format by 1.x rules; (2) its gate lives in
#     run_tests_on_cloudbuild, upstream's Cloud Build runner, while our CI is
#     .github/workflows/test.yaml (run_tests / run_integration_tests); (3) BASE_REF prefers
#     `upstream/main`, which in our clone is dataform's main, so it would check every .ts file
#     changed since the last upstream merge (217 at review) instead of the branch's own changes.
#     The one worthwhile piece, `bazel run @nodejs//:yarn -- --frozen-lockfile` in run_tests and
#     run_integration_tests (fail CI on an out-of-sync yarn.lock instead of rewriting it), can be
#     taken on its own. At the 3.0.70 sync, keep our scripts/lint and scripts/run_tests*.
#
#   * #2300 compile ~4x slower since protobufjs 7.6 (issue #2298). TAKEN, verbatim apart from the
#     comment. protobufjs >= 7.6.0 reads `global.Buffer` directly, which inside the CLI's vm2
#     compile sandbox resolves to the HOST Buffer, so encoding the compiled graph crosses the vm2
#     membrane on every write. common/protos now detects a foreign-realm Buffer and makes
#     protobufjs encode into sandbox-local Uint8Arrays (no-op outside the sandbox). We have been
#     exposed since taking protobufjs 7.6.5 (#2228, 3.0.64). Measured here on a 400-table /
#     40,000-documented-column Postgres project with the published 1.32.6 CLI, swapping only
#     @sqlanvil/core: with artifacts off and runs interleaved, 16.8-19.1s -> 7.6-9.2s per compile
#     (~2x; an earlier pair with artifacts on read 11.9s -> 6.7s — absolute times drift with
#     machine state, the ratio holds). Compiled JSON byte-identical.
#     BUILD gains @npm//@types/node for `global`. //common, //core, //cli/api and
#     //cli:index_compile_test pass.
#
#   * #2317 form-data 2.5.5 -> 2.5.6 (GHSA-hmw2-7cc7-3qxx, CRLF injection) and #2316 jsdoc
#     ^3.6.11 -> ^4.0.5. BOTH TAKEN, together with #2311 (drop `request` + `@types/request`),
#     which #2317 silently depends on: upstream's lockfile had already lost `request`, ours still
#     carried form-data 2.3.3 (request) and 2.5.1 (@types/request) as well as 2.5.5 — all three
#     under GHSA-hmw2, the first two also under the CRITICAL GHSA-fjxv-7rqg-78g4. Nothing here
#     imports `request`. Removing it (Bazel yarn 1.13 `remove`) leaves one form-data, via
#     retry-request -> @types/request@^2.48.8, lifted to 2.5.6 + hasown 2.0.4 from upstream's
#     lockfile. jsdoc: the root ^3.6.11 was only a leftover beside protobufjs-cli's own ^4, and
#     dropping it removes taffydb 2.6.2 (GHSA-mxhp-79qh-mcx6, no fix). All dev-tree: none of
#     these reach @sqlanvil/core's bundle or the CLI's published dependencies. Verified: frozen
#     install passes; the rebuilt core bundle is byte-identical and bundle.d.ts matches 1.32.6's,
#     so pbjs/pbts output is unchanged under jsdoc 4 (the tests were all Bazel cache hits).
# 3.0.70 reviewed (2026-09-17); 27 upstream commits, nine of them reviewed ahead (above):
# #2299, #2300, #2311, #2313, #2316, #2317 taken, #2312 and the typedoc removal declined, #2286
# carried into 1.32.5. The rest:
#
#   * #2314 preserveGovernanceControls on INCREMENTAL tables. TAKEN, renumbered. We already shipped
#     the flag on TableConfig (28) and WorkflowSettings (20) from #2220, but — exactly like upstream
#     before this fix — never on IncrementalTableConfig, where a full refresh recreates the table and
#     is precisely when BigQuery data policies would be lost. Upstream numbers it 30, which we ship
#     as `mysql`; ours is 33. Same precedence as table.ts (action config, then workflow settings,
#     then false). Upstream's test is in their split main_extensions_test.ts; ours are two in
#     core/main_test.ts (propagates, and overrides workflow settings). Quirk worth knowing: with
#     preserveGovernanceControls FALSE and no other BigQuery field set, protobufjs drops the whole
#     `bigquery` block, so the override test sets partitionBy too — upstream's table test does the
#     same for the same reason. Still inert at execution here (nothing in cli/ reads it; it is
#     compile-time metadata for a hosted runner), as it already was for tables.
#
#   * #2293 Go module bumps (grpc 1.27.0 -> 1.40.1, x/net 2019 snapshot -> 0.18.0, x/text 0.3.2 ->
#     0.14.0) + `--nobazel_run_linker` in scripts/run. TAKEN verbatim; MODULE.bazel matched
#     upstream's exactly. Build, protos regen and all suites green afterwards.
#
#   * #2291 scope --quiet to `compile`. TAKEN in spirit. run/test/validate each read
#     argv["quiet"] without declaring the option, so the value was always undefined — a dead read
#     here too. Upstream dropped the reads; we did the same and additionally defaulted
#     printCompiledGraphErrors' `quietCompilation` parameter, rather than deleting the shared
#     option (compile still declares it, and our validate/format share the rest of common_options).
#
#   * #2297 tslint -> eslint and #2315 prettier 1.x -> 3.9.4. NOT TAKEN for now. These are the base
#     of the declined #2312 formatting gate: together they rewrite scripts/lint, delete tslint.json,
#     add an eslint config and reformat broadly. We keep tslint plus the narrow eslint rule that
#     guards core/ against Node built-in imports. tslint is deprecated upstream-of-us, so this is a
#     deliberate deferral, not a permanent decline — take it as its own change when the reformat
#     churn is affordable, not inside a sync.
#
#   * #2306 strongly-typed yargs commands and #2290 help/yargs encapsulation. NOT TAKEN. Both
#     rewrite cli/yargswrapper.ts and cli/index.ts against upstream's 9-command shape; ours carries
#     15 commands and already got explicit INamedOption<..., "flag"> annotations during the #2286
#     split (Bazel's declaration emit forced them, TS2742). Re-examine if our CLI typing ever hurts.
#     MISSED FIX (found 2026-10-09): #2306 also registered `run --job-prefix`, which every release
#     back to upstream #1449 (2023) defined and read but never declared, so strict yargs rejected
#     it. Declining the refactor dropped that fix with it; we fixed it ourselves in 1.32.10. When
#     declining a refactor, diff its user-visible behavior (here, the flags registered per
#     command) as well as its structure.
#
#   * Test-suite restructuring: #2287, #2289, #2285, #2294, #2295, #2296, #2301, #2302, #2304,
#     #2305, #2308. NOT TAKEN. All are splits/moves of upstream test files (plus GCP-credential
#     tagging and their property-graph suites) against files we have diverged from — #2308 in
#     particular rewrites cli/index_compile_test.ts wholesale, where we hold our own suites. Our
#     own CLI e2e flakiness is the sandboxed real `npm install`, which none of these address.
#
#   * #2318 version bump only.
#
# Carried ahead of the next upstream tag (2026-09-22), three commits from upstream main:
#
#   * #2319 (fixes #2307) hoist DECLAREs in the onSchemaChange procedure. TAKEN by hand into
#     bigquery_execution_sql.ts (sqlanvil_columns; upstream's prettier reformat of the two files
#     left out). FAIL/EXTEND/SYNCHRONIZE on BigQuery generated a DECLARE after CREATE TABLE, which
#     BigQuery rejects at parse time, so every such run failed. Shipped in 1.32.8. Upstream's
#     ordering test taken; red here before the fix.
#
#   * #2337 debug 3.2.6 -> 3.2.7 in yarn.lock (via promise-pool-executor). TAKEN. Lockfile-only,
#     so check_upstream_resolutions cannot see it; npm installs of the CLI already got 3.2.7.
#
#   * #2338 devDependencies split + gen_package_json deletes devDependencies. TAKEN, re-derived
#     for our tree (pg, pg-query-stream, mysql2, @duckdb/node-api, google-auth-library stay
#     runtime). Generated @sqlanvil/cli package.json byte-identical before and after.
#
# Expect all three as no-ops when the next upstream tag is reviewed.
#
# 3.0.71 reviewed (2026-09-25); 18 upstream commits. Already here, so no-ops: #2319, #2337 and
# #2338 (carried ahead above), and the #2324 linkify-it, #2325 brace-expansion and #2327 braces
# pins (4e23301f, found by check_upstream_resolutions on 2026-09-19). The rest:
#
#   * #2339 backslashes in sqlx SQL comments. TAKEN. The comment escaper handled ` and ${ but not
#     a backslash in front of them, so `-- note \`` closed the generated template literal and the
#     whole file failed with "SyntaxError: Unexpected identifier". Upstream's test is in
#     core/main_test.ts (red here before the fix); the common_v2 fixture and projects.spec
#     expectations are verbatim. With #2340, the only difference in core's bundle from 1.32.8.
#
#   * #2340 removes the unused extractJsBlocks (two CodeQL ReDoS alerts upstream). TAKEN.
#
#   * #2332 parse-duration ^1.0.0 -> 2.1.6 (HIGH ReDoS GHSA-hcrg-fc28-fcg5; there is no 1.x fix).
#     TAKEN, with an "engines" field upstream lacks. The CLI declares parse-duration, so installs
#     resolved a vulnerable 1.x. 2.x is ESM-only and the CLI bundle require()s it at load time,
#     which needs require(esm): Node ^20.19 || >=22.12. Measured on the packed CLI: it runs on
#     20.20.2, 22.23.3 and 24.15.0; on 20.18.0 and 18.20.8 every command dies with ERR_REQUIRE_ESM,
#     where 1.32.8 ran. Both are EOL and the Cloud runner is node:22. Bundling it instead would
#     mean loosening packages/rollup.config.js, which externalizes every third-party import.
#
#   * #2330 minimatch transitive updates, vsce removed, js-beautify 1.15.4, eslint 8 -> 10 with a
#     flat config and an @eslint/plugin-kit pin. TAKEN, adapted. js-beautify is a published CLI
#     dependency, now pinned exactly as upstream does. eslint keeps our narrow scope, the core/
#     sandbox guard (tslint lints the rest; #2297 stays deferred): .eslintrc.js became
#     eslint.config.js with the same overrides plus upstream's parser shim. "Update transitive
#     deps" applied to our lockfile: every entry with an advisory and a fix inside its declared
#     range was re-resolved (minimatch, node-forge, tmp, fast-uri, js-yaml 3 via tslint, mysql2,
#     browserslist, ajv, ...). Against the GitHub advisory database the lockfile went from 46
#     vulnerable package/advisory pairs to 3 (upstream's 3.0.71 lockfile: 10). The 3 need a major:
#     marked 1.0.0 via typedoc 0.17.8 (see #2313 above) and semver 5.6.0, an exact pin.
#
#   * #2331 serialize-javascript ^7.1.1, #2333 @google-cloud/storage/**/uuid 14.0.2, #2335
#     markdown-it 14.3.1 + mdurl 2.0.0. TAKEN. Under yarn v1 the scoped uuid pin made our lockfile
#     oscillate, failing every --frozen-lockfile install, until our own unused root uuid and
#     @types/uuid devDependencies were dropped; upstream has neither.
#
#   * #2326 removes rimraf and #2336 ts-loader. TAKEN. TmpDirFixture deletes with fs-extra's
#     removeSync rather than upstream's fs.rmSync: on our Node 20.20.2 toolchain (upstream's is
#     24.13) rmSync hands the rules_nodejs node_patches a Buffer path, and 28 suites failed in
#     teardown. cli/api/commands/compile.ts carries the same workaround.
#
#   * #2341 deletes .github/workflows/test.yaml. TAKEN. It never ran here — the Actions API shows
#     zero runs, though it was present for PRs #36-#43 — being Cloud Build step syntax. The #2312
#     note above calling it "our CI" was wrong.
#
#   * #2342 reformats every .ts file with prettier 3. NOT TAKEN: formatting only, and it rides on
#     #2315 (prettier 1 -> 3), deferred at 3.0.70 together with #2297.
#
#   * #2334 version bump only.
#
# Shipped in 1.32.9: #2339 and #2340 in core's bundle; parse-duration 2.1.6, js-beautify 1.15.4
# and the Node engines floor in the CLI's package.json. The rest is build and dev-tree only.
#
# Shipped in 1.32.10 (no upstream change; DF_VERSION stays 3.0.71): `run --job-prefix` is now a
# registered flag (it was read but never declared, so strict mode rejected it; upstream fixed the
# same bug inside #2306, which we declined, see the 3.0.70 notes above), corrected
# --database-suffix and validate help text, and @sqlanvil/cli now ships cli/README.md (the CLI
# reference) as its README, as upstream did in #2364.
#
# Taken after 1.32.10 from earlier deferrals (DF_VERSION stays 3.0.71):
#
#   * #2315 prettier 1.19.1 -> 3.9.4. TAKEN on its own (9f02c811). It is only a package.json and
#     yarn.lock change, so it never needed #2297: nothing shipped imports prettier, and tslint
#     extends tslint-config-prettier, so tslint does not fight prettier 3's output. #2297
#     (tslint -> eslint) stays deferred. Also added a .prettierignore: upstream's (from the
#     declined #2312) plus our fixture projects.
#
#   * #2342 reformat every .ts file. TAKEN by reproducing it (818ac2f7): `prettier --write
#     '**/*.ts'` with 3.9.4 on our own tree, 220 files. A cherry-pick conflicted in 90 files (434
#     hunks) plus 44 upstream-only files. Syntax trees are identical before and after, lint
#     findings are unchanged, and the shared files' distance from upstream 3.0.71 drops from
#     23,900 to 17,373 lines, so later upstream changes stop conflicting on formatting alone.
#     The commit is listed in .git-blame-ignore-revs. Run prettier 3.9.4 on anything ported by
#     hand from upstream so it stays in step.
#
# Shipped in 1.33.0 (DF_VERSION stays 3.0.71; no new upstream code beyond #2315/#2342 above,
# which change no behavior): the table-level supabase: {} block now does what it says (it was
# validated and stored but never turned into SQL); rlsPolicy / realtimePublication /
# vectorIndex load from actions.yaml, and missing required fields are compile errors; enum
# names (postgres index method and partition kind, mysql partition kind, vector indexType) are
# converted instead of silently becoming the first value; a supabase: {} block on another
# warehouse is a compile error.
#
# Carried ahead of the next upstream tag (2026-10-14), shipped in 1.33.1:
#
#   * #2376 fixed CLI/core compatibility floor. TAKEN, adapted. The CLI accepted only cores at or
#     above its own major.minor, so every sqlanvil minor bump (1.32 -> 1.33 and so on) made the
#     new CLI reject every project pinned to an older core; the Cloud runner was reinstalling the
#     CLI per run to dodge it. Now checkCoreCompatibility() in cli/vm/compile.ts accepts any core
#     with the CLI's major at or above MIN_SUPPORTED_CORE_VERSION = "1.0.0" (upstream: "3.0.0"),
#     with table-driven unit tests in cli/vm/compile_test.ts that need no npm. Also DELETED the
#     pre-3.0.57 caller-file bundle patch (upstream keeps it until their floor passes 3.0.57):
#     every @sqlanvil/core from 1.0.0 is built on Dataform >= 3.0.59 and reads
#     global.__sqlanvil_current_file itself, so the patch could never fire here. The gated
#     published-core e2e tests in cli/index_compile_test.ts referenced versions that will never
#     exist on our line (2.9.0, 3.0.50); the survivor now installs 1.0.0, the floor.
#
# 3.1.0 reviewed (2026-10-15); 27 upstream commits (there is no 3.0.72 tag: #2353 bumped
# DF_VERSION to 3.0.72 on main and #2375 straight on to 3.1.0). Already here, so no-ops: #2364
# (cli/README.md shipped as the CLI's README, 1.32.10) and #2376 (core compatibility floor,
# 1.33.1). The rest:
#
#   * #2350 Windows support. TAKEN, adapted, as planned on 2026-10-12. core/path.ts taken
#     verbatim (ours was identical to upstream's before the change): the compiled graph now uses
#     "/" on every platform, via toPosixPath / comparablePath / startsWithPath; getCallerFile and
#     Session.getContents compare with startsWithPath (Windows drive letters case-insensitive,
#     everything else case-sensitive, UNC roots kept); main() normalizes
#     compileConfig.filePaths; the sqlx action name is JSON.stringify'd instead of
#     escapedBasename'd (a `"` in a file name broke the generated JS); the compile worker no
#     longer forks with a fifth "pipe" stdio (spawn EINVAL on Windows); `format --check` ignores
#     CRLF-vs-LF differences and passes windowsPathsNoEscape to glob on win32. NOT taken:
#     fs.rmSync(maxRetries) in cli/api/commands/compile.ts (we keep fs-extra's removeSync, see
#     the 3.0.71 #2326 note), .github/workflows/test.yaml and the cli/tests/windows smoke suite
#     (no Windows CI here), the contributing.md section. Tests: core/path_test.ts verbatim (sa/
#     imports); the getCallerFile, compilers, getContents and backslash-filePaths tests folded
#     into our utils_test / compilers_test / main_test. The "sibling directory differing only by
#     case" test returns early on a case-insensitive file system (APFS: mkdir "proj" beside
#     "Proj" is EEXIST) — upstream only runs it on Linux. .gitattributes `* text=auto eol=lf`
#     added; the one CRLF file in the tree (vscode/workflow_settings_yaml.schema.json) converted,
#     which is all upstream's "reformat" of it was. vscode-sqlanvil-tools fixed in step: it
#     normalized relative paths to win32 before matching compiled fileName, which would now
#     never match on Windows.
#
#   * #2352 Bazel toolchain rewrite (rules_nodejs + yarn -> rules_js + pnpm 9, WORKSPACE
#     deleted, rollup 3, TypeScript 5.5.4 via #2365, pnpm-lock.yaml replaces yarn.lock) and
#     everything riding on it: #2365, #2366 (pnpm 9.7.1), #2370 / #2371 (browserslist lockfile
#     bumps), #2380 (npm publish through rules_js `publishable`). NOT TAKEN inside a sync. It is
#     a ground-up rebuild of every BUILD file and packages/index.bzl against a tree with far more
#     ts_library targets than upstream (adapters, DuckDB, scripts, artifacts), and
#     scripts/publish, docker-bazel and check_upstream_resolutions all assume yarn. Same
#     treatment as #2297 (tslint -> eslint) at 3.0.70: a deliberate deferral to its own change,
#     not a decline. Until then every upstream lockfile-only commit is invisible here —
#     check_upstream_resolutions now also reads upstream's `pnpm.overrides` (their `resolutions`
#     block is gone), which is how the pins below were found. Taken from #2365 on its own: the
#     two `!!x` -> `x !== undefined` guards in run.ts and testing/runner.ts.
#
#   * #2310 vm2 -> node:vm VmRunner. NOT TAKEN again (deferred 2026-10-12). node:vm is not a
#     security boundary and the Cloud runner executes customer includes/ and js {} inside the
#     CLI it spawns; the runner-side prerequisites (per-tenant containers, metadata-server token
#     exposure) are still open. Instead #2358 + #2363 TAKEN: vm2 3.11.6 -> 3.12.2. Re-ran the
#     2026-10-12 probe on both: `Buffer.constructor("return process")()` returns the same
#     sandboxed process object on 3.12.2 as on 3.11.6 (19 keys, empty env; vm2 forwards only
#     the pid), not the host's. When #2310 is eventually ported, keep the
#     coreDataformVersion shim gate, the sql/yml source extensions and @sqlanvil/* in the JiT
#     allowlist, and yarn.lock.
#
#   * #2377 chokidar ^3.5.3 -> ^4.0.3. TAKEN. A published CLI dependency (compile --watch), so a
#     shipped change. v4 drops glob matching and the braces/picomatch chain; we watch a plain
#     directory with a RegExp `ignored`, which v4 still accepts. (chokidar 5 exists; it is
#     ESM-only and the CLI bundle require()s it, so ^4 like upstream.)
#
#   * #2378 brace-expansion 5.0.9 -> 5.0.12, #2379 serialize-javascript ^7.1.1 -> ^7.1.2, #2349
#     / #2270 fast-uri pinned 3.1.7. TAKEN as resolutions (fast-uri as ^3.1.7: we already
#     resolved 3.1.8 and an exact 3.1.7 would downgrade). Also aligned `**/protobufjs` to ^7.6.5
#     (the lockfile has resolved 7.6.5 since 3.0.64). Build-only: none reach a bundle or the
#     published dependencies. #2355 @grpc/grpc-js is not in our lockfile at all (no lineage, no
#     @google-cloud/lineage) — nothing to take.
#
#   * #2351 BigQuery job labels (defaultJobLabels on WorkflowSettings/ProjectConfig, jobLabels
#     on every action config, ActionDescriptor.job_labels). NOT TAKEN for now: proto fields
#     only, nothing in upstream's CLI reads them yet (their feat/bq-job-labels branch is still
#     open), so they would be user-visible config that silently does nothing. Four of upstream's
#     numbers collide with ours — WorkflowSettings 20 (preserve_governance_controls), TableConfig
#     26 (supabase), ViewConfig 22 (postgres), IncrementalTableConfig 31 (incremental_strategy).
#     If taken once upstream wires execution: WorkflowSettings 21, TableConfig 29, ViewConfig 24,
#     IncrementalTableConfig 34; AssertionConfig 13, OperationConfig 14, DataPreparationConfig
#     15, ProjectConfig 26, ActionDescriptor 7, Test 11, DataPreparation 17 are free as upstream
#     numbers them. The BigQuery adapter would also need to pass the labels on job insert.
#
#   * #2356 binary run test (cli/tests/bin_test.ts). TAKEN (sa/ imports, "sqlanvil [command]").
#
#   * #2368 / #2373 / #2382 OpenLineage for assertions and property graphs + lineage settings
#     tests. NOT TAKEN — lineage is a standing won't-build; cli/api/lineage/ does not exist here.
#
#   * #2346 OSS test credentials (their encrypted BigQuery key), #2381 a contributing.md line we
#     never had, #2353 / #2375 version bumps. N/A.
#
# Post-3.1.0, reviewed singly (2026-10-16, handed over from the Graver session's review):
#
#   * #2362 BigQuery service-account impersonation (`impersonateServiceAccount` in the credentials
#     file; google-auth-library `Impersonated` over ADC or the JSON key as source). TAKEN, adapted:
#     **upstream numbers the proto field 5, which is our `access_token`; ours is 6** — both are
#     strings, so a wholesale merge would NOT fail loudly; resolve the profiles.proto conflict by
#     keeping ours (the comment on the field says so). JSON credentials files are keyed by name,
#     so nothing on disk is affected. Precedence here is accessToken > impersonateServiceAccount >
#     credentials > ADC (an accessToken is already a minted identity; upstream has no accessToken).
#     Adapter code (DeferredAuthClient / createImpersonatedClient / createAuthClient) and tests
#     verbatim, folded into our bigQueryClientOptions(credentials, projectId, authClient?); the
#     runner-extract path passes the field through for `connections.<name>`. init-creds prompt +
#     cli/credentials_test.ts verbatim (sa/ imports). google-auth-library direct dep ^9.15.1 ->
#     ^10.9.1 so the adapter and @google-cloud/bigquery 8.3 share one copy (the `as any` cast on
#     the OAuth2Client authClient is gone). testing/credentials.ts (integrationSuite / requireAdc
#     / ensureAdcAvailable) + its tests verbatim; only bigquery.spec.ts uses integrationSuite (the
#     Postgres/MySQL/Supabase fixtures are Docker, not ADC). NOT TAKEN: the KMS-encrypted test key
#     removal and its Cloud Build plumbing (tools/gcloud/, scripts/decrypt_secret,
#     scripts/update_test_credentials, gcloud_sdk_ext in MODULE.bazel, the .bazelrc
#     GCE_METADATA_* / METADATA_SERVER_DETECTION integration config,
#     test_credentials/bigquery.default.json — ours stays a gitignored bigquery.json), the lineage
#     emitter changes (no lineage here), contributing.md. Graver (Graver-App/graver#29) reads this
#     field by name from the other side; keep the JSON name `impersonateServiceAccount`.
#
# Verified natively: bazel build //core/... //cli/... //protos/... and bazel test //core/...
# //cli/... //common/... //sqlx/... (77 tests) with --config=macos-cpp plus the DEVELOPER_DIR
# pin from the build notes. Integration specs not run (no Docker up; nothing in the release
# touches the adapters). Ships in the next release: #2350's "/" paths in core and chokidar 4 in
# the CLI's dependencies.
#
# Taken after 1.34.0 as its own change (2026-10-15; DF_VERSION stays 3.1.0): #2352 Bazel toolchain
# rewrite, with #2365 (TypeScript 5.5.4, rollup 3, typescript-eslint 8), #2366 (pnpm 9.7.1) and
# #2380 (`package.publish` targets) riding on it, and #2297 (tslint -> eslint) folded in because
# tslint 5 cannot run on TypeScript 5. rules_nodejs 3 + yarn v1 -> aspect rules_js 2.0.1 /
# rules_ts 3.0.0 / rules_webpack / rules_rollup over pnpm-lock.yaml; WORKSPACE deleted; every
# BUILD file re-derived (`@npm//x` -> `//:node_modules/x`, no `//:modules-fix`, js_test suites
# with testing/resolver-patch.js); the compile worker is one entry point (cli/vm/worker.ts +
# worker_loader.js) instead of rules_nodejs-generated loader scripts. Kept ours where upstream's
# would not fit: the file-list `tar` in pkg_npm_tar (E415), vm2 in cli/vm and testing/run_core
# (#2310 still declined), the extra externals (duckdb, pg, mysql2, google-auth-library),
# LICENSE/NOTICE in both packages, `ignoreDynamicRequires` in rollup.config.mjs (our
# nativeRequire("@duckdb/node-api") is a non-literal require that upstream has no equivalent of
# — without it the bundle printed "Could not dynamically require" on stdout and broke `--json`),
# vscode-languageserver-protocol pinned to 3.15.3 (yarn had resolved it; pnpm picked 3.18.4,
# whose types no longer match vscode-languageserver 6), and typedoc moved to tools/typedoc with
# its own TypeScript 3.8.3 (see the #2313 note). Verified: bazel build //... and every
# non-integration test, eslint clean over the tree, and the rules_js-built tarballs install and
# run (--version, compile, format --check, --watch) identically to the published 1.34.0.
# Taken after the toolchain change (2026-10-15; DF_VERSION stays 3.1.0): #2310 vm2 -> node:vm.
# The user chose to port it after the standing deferral; recorded here with what it changes.
# common/vm/{vm_runner,module_resolver,path_utils}.ts and their tests are upstream's verbatim
# (sa/ imports, @sqlanvil/* in the test fixtures); cli/vm/compile.ts, cli/vm/jit_worker.ts and
# testing/run_core.ts construct a VmRunner instead of a NodeVM; vm2 is gone from package.json and
# from the CLI's published dependencies. Deviations from upstream: (1) the host-side
# __df_enter/__df_exit file stack behind `global.__sqlanvil_current_file` is KEPT unconditionally
# (upstream only keeps it for cores < 3.0.57) — every @sqlanvil/core reads that getter as a
# fallback and the wrap costs one try/finally per module, so there is no reason to give the
# fallback up; (2) `sourceExtensions` gained "ipynb" and "md" like upstream's — VmRunner only
# runs the compiler for listed extensions, where vm2 ran it for every non-JSON file, and without
# them a notebook in definitions/ was parsed as JavaScript (caught by examples_test); (3) the
# JiT worker no longer passes `env: process.env` into the VM (VmRunner defaults to an empty
# process.env; the JiT runtime is declined anyway).
#
# What it does and does not protect, measured with an includes/ probe compiled by the built
# CLI: process.env inside the VM is EMPTY (0 keys); require("fs") -> "Access to built-in module
# 'fs' is not allowed"; require("../../package.json") -> "Cannot require ... outside of project
# directory"; BUT `Buffer.constructor("return process")()` returns the HOST process (its env has
# HOME) — node:vm is not a boundary, as upstream's own header says, where vm2 returned its
# sandboxed process object for the same probe. The Cloud runner prerequisites from 2026-10-12
# (per-tenant containers, metadata-server token exposure) therefore still matter and are
# tracked on the Cloud side, not here. README carries the same note for CLI users.
#
# Verified: bazel build //...; 81/81 non-integration tests (incl. the new //common/vm suites);
# Postgres/Supabase/Supabase-RLS integration specs; eslint clean; the rebuilt tarballs compile
# the postgres_shop example (13 actions) with artifacts on.
#
# 3.1.1 + 3.1.2 reviewed together (2026-10-21); 13 upstream commits past 3.1.0. #2362 is the
# impersonation commit already taken singly above.
#
#   * #2389 BigQuery jobs ignored the project's defaultLocation. TAKEN, extended. The runner never
#     passed a location to its jobs, so they ran in the credentials file's location, and new
#     datasets were created there too ("dataset not found in region EU" for a europe-west1
#     project). Now run.ts passes projectConfig.defaultLocation as the job location and to
#     createSchema (new optional third argument on IDbAdapter; the Postgres/MySQL adapters ignore
#     it), search() takes an optional location, and `run` prints a warning on stderr when
#     defaultLocation and the credentials location differ (BigQuery warehouses only, not with
#     --json). printWarning added to cli/console.ts for it (upstream added it in #2256's
#     advisory, which we did not take). EXTENDED: `validate` on BigQuery had the same bug in
#     three places (the dry-runs, the shadow datasets' `create schema`, the LIMIT 0 stubs), so
#     validate_command builds its BigQueryDbAdapter with location = defaultLocation ||
#     credentials location. NOT taken: the lineage emitter half (no lineage here). Test taken into
#     tests/api/api.spec.ts with the withClientLock wiring our Runner needs.
#
#   * #2388 search() returned null entries for tables deleted between the INFORMATION_SCHEMA
#     query and the metadata fetch. TAKEN, verbatim, with its test.
#
#   * #2396 an unset location read as "" and BigQuery rejected it. Already here (the
#     `credentials.location || undefined` in bigQueryClientOptions, from the runner-extract
#     work); only its regression test taken, against our bigQueryClientOptions signature.
#
#   * #2390 search integration test counts only its own schema. TAKEN.
#
#   * #2384 4-part Lakehouse Catalog targets (`lakehouse: {catalog, namespace}` on table /
#     incremental / operation / declaration / dependency targets, defaultLakehouseConfig in
#     workflow_settings, core/actions/lakehouse.ts). NOT TAKEN: Iceberg / REST-catalog targets
#     are a standing won't-build (decided 2026-08-20 after upstream #2242). It also rides on
#     #2351's job-label field numbers, which we never took: upstream's TableConfig 27,
#     IncrementalTableConfig 32, OperationConfig 15, DeclarationConfig 8, ActionConfig.Target 6,
#     WorkflowSettings 21, ProjectConfig 27 would need re-checking against ours before any take.
#
#   * #2387 PropertyGraph entities/relationships -> nodes/edges. NOT TAKEN (no PropertyGraph
#     here; declined in routine syncs, not permanently; see the 3.0.65/3.0.66 notes).
#
#   * #2391 OpenLineage facet cleanup. NOT TAKEN (no lineage here).
#
#   * #2385 per-run BigQuery dataset suffixes for concurrent CI runs (testing/bigquery.ts) and
#     #2394 location-resolution e2e tests (built on it and on the test-credentials loader from
#     #2362 that we did not take). NOT TAKEN: both are tooling for upstream's shared
#     Cloud Build project. #2389 is covered here by the runner and adapter unit tests.
#
#   * #2354 canary test (Cloud Build + GCS bucket). NOT TAKEN (upstream CI infra).
#
#   * #2395 / #2397 version bumps.
#
# Verified natively: bazel test //core/... //cli/... //common/... //sqlx/... (80 tests) and
# //tests/api:api.spec, with --config=macos-cpp plus the DEVELOPER_DIR pin. BigQuery integration
# specs not run. Ships in the next release: the defaultLocation fix in run and validate.
#
# 3.1.3 reviewed (2026-11-02); 15 upstream commits past 3.1.2. Tracking issue SQLAnvil/sqlanvil#61.
#
#   * #2392 JiT pins @dataform/core. JiT itself NOT TAKEN (declined on sight since 3.0.65; there
#     is no JiT runtime here, so compileForRun / expectedCoreVersion / the jit_worker half have
#     nothing to attach to). PARTLY TAKEN, by hand, in cli/api/commands/compile.ts: the temporary
#     directory is created only for projects that pin sqlanvilCoreVersion (a package.json project
#     made one per compile and never removed it), it is removed in a `finally` (a failed install or
#     compile leaked the whole project copy), and a failed `npm i` now reports "Failed to install
#     @sqlanvil/core@X". The install step moved into installIsolatedCore(). Upstream's
#     findInstalledCoreBundle() / core_installation.ts not taken: its error cases are the JiT
#     worker's.
#
#   * #2413 operations: every query of an action (`---` in sqlx, several in .queries([...]))
#     concatenated into ONE multi-statement task, plus #2414 (comment handling in
#     concatenateQueries). NOT TAKEN, decided 2026-11-02. Upstream's reason is that the warehouses
#     needing a split were dropped; here Postgres, Supabase and MySQL/MariaDB ship, and `---` is
#     their documented statement separator (sqlanvil-sqlx-lint enforces `;` vs `---`; MySQL's
#     driver would need multipleStatements). On BigQuery it is a breaking change (more than one
#     DECLARE, a reused temp-table name, SET leaking across statements). Operations keep one task
#     per query on every warehouse. Revisit only as an opt-in, BigQuery-only.
#
#   * #2344 defaultJobLabels (workflow_settings) + per-action jobLabels, resolveJobLabels, the
#     64-label pre-run check, --job-labels on --run-tests. DEFERRED to its own change, decided
#     2026-11-02 (~1,900 lines). It sits on #2351's proto fields, which we never took, and their
#     numbers collide with ours, so a port picks sqlanvil numbers for every job_labels field and
#     ActionDescriptor.job_labels, rejects or warns on non-BigQuery warehouses, and leaves out the
#     PropertyGraph / data-preparation / Lakehouse hunks. Our `run --job-labels` flag is unchanged.
#
#   * #2410 markdown-it 14.3.1 -> 14.3.3. TAKEN: the pnpm override is gone and the lockfile now
#     resolves 14.3.3 (same integrity as upstream's). Build-only (jsdoc/typedoc docs tooling; in
#     neither published bundle), so no release on its own.
#
#   * #2409 Operation JS API example (`operate(name, config).queries(...)`). TAKEN in the
#     core/actions/operation.ts doc comment, worded without upstream's "Dataform core 3.0".
#
#   * #2399 / #2393 / #2411 / #2412 lineage emitter fixes, lineage docs and IAM. NOT TAKEN (no
#     lineage here; cli/api/lineage/ does not exist).
#
#   * #2400 JiT compiler options object. NOT TAKEN (JiT).
#
#   * #2406 defaultDataset required for incremental Lakehouse tables. NOT TAKEN (no Lakehouse
#     targets here; see #2384 above).
#
#   * #2398 credentials unknown-field test. NO-OP: tests/api/credentials.spec.ts came with #2362's
#     test-credentials loader, which we did not take, so the typo'd test does not exist here.
#
#   * #2405 Dependabot npm prefetch (cloudbuild-prefetch-deps.yaml, scripts/prefetch_npm_deps).
#     NOT TAKEN (upstream CI).
#
#   * #2415 version bump.
#
# 3.1.4 reviewed (2026-11-06); 6 upstream commits past 3.1.3. No tracking issue.
#
#   * #2272 stateless-install copy filtered by the project's ignore files. TAKEN, renamed: new
#     cli/api/commands/compile_copy_filter.ts (+ its unit test). The copy made for a project that
#     pins sqlanvilCoreVersion skips what the root .gitignore and an optional root .sqlanvilignore
#     (upstream: .dataformignore) exclude, apart from definitions/, includes/,
#     workflow_settings.yaml and .npmrc and anything they reach through symlinks; .git and
#     node_modules are always skipped. No legacy dataform.json among the always-copied names (we
#     never read one). When compilation can't find a module the copy left out, a "Note:" naming
#     the excluded path goes to stderr next to the unchanged error. Cleanup of the copy is now
#     best effort (a failed removal no longer fails the compile or hides its error). Adds `ignore`
#     ^7.0.8 as a CLI dependency (externalized; lockfile already had 7.0.12), so it ships: users
#     see it at the next release. Two of upstream's four end-to-end tests ported into the
#     SA_TEST_PUBLISHED_CORE gate in cli/index_compile_test.ts (pinned to core 1.37.2); the
#     root-symlink case and the require()d-helper case are covered by the unit tests only.
#
#   * #2408 create schemas lazily. DEFERRED to its own change, decided 2026-11-06. It drops the
#     up-front createSchema pass from the warehouse-generic Runner and instead wraps a task whose
#     dataset is missing as `create schema if not exists `db.ds`; begin <task> end;`, so BigQuery
#     infers the dataset's location from the tables the task reads (plus a schema-creation lock,
#     dry-run validation queries, error-position mapping, and a search() 404 guard). Taken
#     verbatim it breaks Postgres/Supabase/MySQL (`begin` opens a transaction; backtick
#     identifiers), and it leans on concatenateQueries changes from #2413, which we declined. A
#     port would be BigQuery-only, with every other warehouse keeping eager createSchema. Upstream's
#     location-optional branch is still unmerged, so wait for that series to settle. Until then
#     BigQuery datasets are still created in defaultLocation -> credentials location -> "US".
#
#   * #2087 JiT SQLX support. NOT TAKEN (JiT, declined since 3.0.65).
#
#   * #2417 PropertyGraph Semantic Ontology V1 schema/DDL, #2420 PropertyGraphConfig docs. NOT
#     TAKEN (PropertyGraph declined in routine syncs; the door is open if Acuantia wants it, and
#     a take would use sqlanvil proto numbers).
#
#   * #2423 version bump.
#
# 3.1.5 reviewed (2026-11-12); 8 upstream commits past 3.1.4. Tracking issue: SQLAnvil/sqlanvil#62.
#
#   * #2402 location optional in init / init-creds. TAKEN, BigQuery only. `init` no longer
#     requires default-location for BigQuery (default-database still is), and leaves
#     defaultLocation out of workflow_settings.yaml when it isn't given; interactive init accepts
#     an empty answer. init-creds gains an "auto" location choice, and an "other" region left
#     blank (or whitespace) also means unset. Help text gives our real fallback rather than
#     upstream's "BigQuery chooses dynamically": jobs infer their location from the tables they
#     read, but #2408 is still deferred, so a missing dataset is created eagerly in US (until
#     #2408 was taken for 1.40.0, below).
#
#   * #2421 warn when SET @@dataset_id is used without any location. TAKEN, BigQuery only:
#     setsDatasetId plus its GoogleSQL comment/quote lexer, in a new
#     cli/api/utils/query_transforms.ts (upstream's file name, holding only what we took; it gets
#     its own test target), and warnAboutSetDatasetIdWithoutLocation in cli/util.ts, called after
#     a BigQuery run. Our message also points at the credentials file's location.
#
#   * #2418 `feat(cli)!` run --json without --dry-run; --build-only. TAKEN, adapted. BREAKING:
#     `run --json` now prints the RunResult (real runs and BigQuery dry runs), and the old
#     ExecutionGraph output is `run --build-only --json`. On Postgres/Supabase/MySQL,
#     `--dry-run --json` still prints validate's JSON (our dry run there is validate);
#     --build-only skips that branch. With --json, stdout carries only the JSON: progress lines are
#     suppressed, failed unit tests and warnings go to stderr, timeout/cancel errors print in both
#     modes, and the stored-graph version warning moved to stderr. Also fixes our old guard, which
#     printed its error on stdout and returned undefined (exit 0). Plain-text --build-only output
#     now shows each dataset's tableType and warehouse state (formatDatasetWarehouseState). One
#     sqlanvil difference: an existing table with no last-modified time (Postgres/MySQL) reads
#     "(exists)" instead of upstream's "()", and a materialized view reports no type change.
#     Upstream's compiledSql assertion is dropped (we only fill compiledSql for JiT, which we
#     declined). Six e2e tests moved from --dry-run --json to --build-only --json; a new "json
#     output" suite runs against live BigQuery in a throwaway dataset.
#
#   * #2419 generate the CLI reference tables in cli/README.md. TAKEN, adapted:
#     cli/readme_generator.ts, cli/update_readme.ts (`bazel run //cli:update_readme`), and
#     //cli:readme_generated_test, which fails when the README is stale. CLI_COMMANDS
#     (cli/commands/index.ts) is now the command list for both runCli() and the generator, and
#     INamedOption has a docs field (default / required / overrides, the last one ours). sqlanvil
#     differences: `sqlanvil` usage lines in bash fences; a Command | Purpose table plus a `help`
#     row instead of a bullet list; an Overrides column (workflow_settings key) on the
#     project-config table; positionals written <name> in the usage line count as required; error
#     messages name the file. The script also copies the README body into the sqlanvil.com
#     mirror (sqlanvil-com reference/cli.md, below its own header) when that checkout is next to
#     this one. Option and command describes were rewritten from the hand-kept README tables
#     (plain text), so `sqlanvil help` reads the same. format --actions gets its own help text
#     (file globs).
#
#   * #2425 / #2429 lineage ClientInfo gRPC header. NOT TAKEN (no lineage here).
#
#   * #2422 BigQuery property graphs user guide. NOT TAKEN (PropertyGraph declined in routine
#     syncs).
#
#   * #2408 lazy schema creation (deferred in 3.1.4) STAYS DEFERRED, decided 2026-11-12: the
#     location-optional series it waited for has landed (#2402, #2421 above), so it can now be
#     ported, BigQuery-only, as its own change.
#
#   * #2430 version bump.
#
# 3.1.6, 3.1.7 and 3.1.8 reviewed together (2026-11-24); 42 upstream commits past 3.1.5.
# Tracking issue: SQLAnvil/sqlanvil#67.
#
#   * #2448 validate the core version before the pinned npm install. TAKEN, as
#     validateSqlanvilCoreVersion (cli/api/utils.ts): sqlanvilCoreVersion must be an exact semver,
#     checked when workflow_settings.yaml is read and again before `npm i`.
#
#   * #2454 owner-only credentials file. TAKEN, adapted: credentials.writeFile (mode 0600, temp
#     file renamed over the target) is used by all five writers (init's template, init-creds,
#     interactive init x3), not only init-creds. The pinned-core copy excludes the whole
#     .df-credentials*.json family, since sqlanvil documents one file per environment; upstream
#     excludes only the default name.
#
#   * #2461 compile error when an action has no dataset; #2476 operations without hasOutput are
#     exempt. TAKEN. sqlanvil also checks imports; exports, extracts and scripts are exempt.
#
#   * #2446 BIGNUMERIC/JSON/INTERVAL field primitives; #2484 setMetadata matches column paths by
#     segment. TAKEN. eslint no-duplicate-case is on.
#
#   * #2424 rowConditions after comments, shared arrays. TAKEN. Its escaping half is the fix we
#     carried for #42 (upstream #2226), so that part converges: our warehouse-aware sqlString
#     already matched it. New: the closing parenthesis goes on its own line after a comment or
#     line break, and nonNull merges into a copy of rowConditions.
#
#   * #2435 `compile --mermaid`. TAKEN. Same action set as --dot; the size warning points at
#     --actions/--tags (our selection flags) instead of --output-*.
#
#   * #2463 non-mutating Struct handling; #2482 `fix(core)!` __proto__ keys and tighter proto
#     checks. TAKEN, BREAKING (null/undefined repeated or map entries are now config errors).
#     Upstream's handlers replace our #2236 Struct monkey-patch. Kept from sqlanvil: the "Invalid
#     property value" check for an object in a scalar field, which now looks at a repeated
#     field's elements. testing/run_core.ts gains upstream's writeDefinitionFile /
#     writeWorkflowSettingsFile helpers.
#
#   * #2320 onSchemaChange DML inside the procedure. TAKEN; fixes the live BigQuery bug in which
#     EXTEND left added columns NULL on the run that added them and a SYNCHRONIZE that dropped a
#     column failed. Ported into bigquery_execution_sql.ts with sqlanvil names (T/S aliases,
#     sqlanvil_ variables, sa_ procedures); terminateStatements lives in dbadapters/tasks.ts next
#     to our concatenateQueries. insert_overwrite passes its partition list as a query parameter,
#     which is what upstream #2328 tripped over. Upstream's live tests need helpers we don't have,
#     so three live tests in index_run_e2e_test.ts cover EXTEND, SYNCHRONIZE and insert_overwrite;
#     each fails on the old generator.
#
#   * #2455 `fix(core)!` inline assertions follow their action; `assertions: { dataset, project }`.
#     TAKEN, BREAKING (decided 2026-11-24): proto TableAssertionsConfig fields 5 and 6, as
#     upstream's. Not taken with it: jobLabels on inline assertions (an earlier upstream change we
#     never took).
#
#   * #2471 domain-scoped project IDs (`<domain>:<project>`) in targets. TAKEN, targets half only
#     (decided 2026-11-24). Its property-graph validation is NOT TAKEN.
#
#   * #2474 `chore!` remove the deprecated vscode/ extension. TAKEN (decided 2026-11-24), with the
#     root deps only it used. The maintained extension is SQLAnvil/vscode-sqlanvil-tools.
#
#   * #2456, #2457, #2469, #2470 dependency and BUILD cleanups. TAKEN, adapted (decided
#     2026-11-24): gen_package_json strips pnpm/packageManager (they were leaking into the
#     published @sqlanvil/core and @sqlanvil/cli manifests); @sqlanvil/cli declares `long` and
#     drops `tarjan-graph`; new package tests check the manifests against the bundles (the CLI one
#     also reads nativeRequire(), for @duckdb/node-api); rules_go/Gazelle and unused root deps go
#     (@google-cloud/storage, deepmerge, url, @types/diff, @types/es6-shim, @types/glob, and the
#     three uuid overrides, since uuid left the tree with storage). Deps sqlanvil's adapters use stay.
#
#   * #2458 lint and format checks in GitHub Actions. TAKEN (decided 2026-11-24) as
#     .github/workflows/lint.yaml; scripts/lint and scripts/format cover every .ts file.
#
#   * #2450 (minimatch ^11.0.1), #2465 (fast-uri 3.1.9), #2472 (serialize-javascript ^7.1.3),
#     #2473 (glob 14.0.3, GHSA-3g3m-2fjr-6pw4). TAKEN. sqlanvil adds js-beautify@2.0.3>glob 14.0.3
#     (upstream's override names js-beautify 1.15.4) and pins fast-uri ^3.1.9 (upstream bumped only
#     its lockfile). #2442 (Dependabot, relaxed overrides) was taken earlier as f4b3f49e.
#
#   * #2462 generated core/README.md reference blocks. NOT TAKEN (decided 2026-11-24; sqlanvil.com
#     stays the reference), except its configs.proto comment rewrites where they hold for every
#     warehouse. #2436 (core/README.md in the npm package) and #2468 (a fix to that README) NOT
#     TAKEN with it.
#
#   * #2439 property graph measures and custom metadata. NOT TAKEN (PropertyGraph declined in
#     routine syncs).
#
#   * #2428 docs URL, #2437 README line, #2427 duplicate test. No-ops here (our URL already points
#     at sqlanvil.com, the line and the duplicate test never existed here).
#
#   * Google release and CI infrastructure: #2426, #2438, #2449 (ExitGate / Cloud Build publish),
#     #2441, #2443, #2444, #2447, #2466 (Dependabot labelling, prefetch, daily vulnerability job,
#     test re-runs, Cloud Build registry). NOT TAKEN.
#
#   * #2467, #2478, #2485 version bumps.
#
#   * #2408 lazy schema creation STAYS DEFERRED (no change upstream this round).
#
# #2408 create schemas lazily (deferred in 3.1.4, 3.1.5 and 3.1.8) TAKEN 2026-11-25, BigQuery only,
# for 1.40.0. Tracking issue: SQLAnvil/sqlanvil#69.
#
#   * On BigQuery, `run` no longer creates missing target datasets up front (in a job that reads
#     nothing, so in US when no location is set). It lists the existing datasets, and the first
#     task writing to a missing one runs as `create schema if not exists `db.ds`; begin <task>;
#     end;`, so BigQuery creates the dataset in the location of the data that task reads.
#     Upstream's lock (one creator per dataset; the next one retries if it fails), dry runs that
#     create nothing (every task writing to a missing dataset is wrapped, and the SELECT is
#     dry-run on its own via dryRunValidationQueries, with error positions mapped to the wrapped
#     SQL), the tables() 404 guard and the Timer move are taken. Live tests are in
#     cli/index_location_test.ts, and the e2e set-up operations now create their own dataset.
#   * sqlanvil differences:
#     - The Runner picks the strategy from the warehouse. Postgres, Supabase and MySQL keep
#       prepareAllSchemas() unchanged (`begin` opens a transaction there).
#     - ExecutionAction.has_output is field 17 (upstream's 13 is our `export`).
#     - Only tables, assertions, imports and operations with hasOutput create their dataset.
#       Exports, scripts and extracts never do, and runner-side tasks are never wrapped.
#     - compiledSql is filled only for a wrapped task, not for every dry-run task (as decided for
#       #2418). The console prints it for a failed task.
#     - concatenateQueries moves to cli/api/utils/query_transforms.ts (upstream's home for it)
#       with its behaviour unchanged: #2413 and #2414 stay declined. The wrapper terminates the
#       statement with upstream's codeEndIndex lexer instead.
#     - JiT parts not taken.
#     BREAKING (BigQuery): an operation without hasOutput no longer gets a missing target dataset
#     created for it.
#
# 3.1.9 reviewed (2026-11-30); 27 upstream commits past 3.1.8. Tracking issue: SQLAnvil/sqlanvil#72.
#
#   * #2498, #2503, #2511 BigQuery onSchemaChange: quoted ADD/DROP COLUMN names and a
#     case-insensitive SYNCHRONIZE unique-key guard (#2498); no stored procedure, the body runs in
#     a BEGIN ... EXCEPTION block that drops the empty temp table (#2503); the incremental query is
#     staged before the ALTERs, so a failing query leaves the table untouched (#2511). TAKEN,
#     applied by hand over our #2320 port; goldens match upstream's apart from the T/S aliases and
#     sqlanvil_ names. Two live tests added (quoted columns; a failing query changes nothing).
#
#   * #2505 temp table IDs from crypto.randomBytes; unused IDbAdapter.search() removed. TAKEN.
#     sqlanvil also removes the Postgres and MySQL search() and the two integration tests calling
#     it. Postgres/MySQL accept a uniqueIdGenerator but never call it.
#
#   * #2510 drive.readonly instead of full Drive scope for BigQuery clients. TAKEN. Its lineage
#     half doesn't apply (no lineage client here).
#
#   * #2486 format refuses files whose real path leaves the project; #2517 actions.yaml filenames
#     and getContents resolved project-relative (no escape, no node_modules, extension checked).
#     TAKEN. #2517's core/project_files.ts is taken whole; script actions are unchanged (their file
#     must already be a project file).
#
#   * #2487 --dot escapes its strings and drops ANSI colours. TAKEN (--mermaid already escaped).
#
#   * #2494 run skips the whole chain below a failed action, fails actions stranded by a cycle,
#     tolerates actions without `tasks`. TAKEN, by hand over our run.ts (prepareAllSchemas, no JiT).
#
#   * #2497 prune and run index actions by exact target (targetStringifier), matchCandidatePatterns.
#     TAKEN; prune keeps our exports/imports/extracts/scripts lists.
#
#   * #2500 '*' wildcards. Already supported here; only the collapse of adjacent '*'s is TAKEN.
#     There is no --output-actions here (compile takes --actions).
#
#   * #2504 data preparation targets finalized once. TAKEN.
#
#   * #2481 `fix(core)!` a field and its legacy alias set together is a compile error. TAKEN,
#     BREAKING (decided on #72 2026-11-30). Normalizers live on ActionBuilder in
#     core/actions/base.ts; resolvableAsActionConfigTarget moves to core/targets.ts without the
#     Lakehouse branch. No config in the acuantia corpora sets both names.
#   * #2499 legacy names converted for JS API configs without `type`. TAKEN.
#
#   * #2506 `fix(core)!` compiledGraph.targets carries the suffixed/prefixed targets and follows
#     the compiled lists' order. TAKEN, BREAKING (decided on #72): our list adds exports, imports,
#     extracts and scripts. Fixes prune dropping every target with a schema suffix. VS Code's ref()
#     completion reads `targets`, so it now offers suffixed names when a suffix is set.
#
#   * #2488 target checks apply only to values set on the action; inline assertion names replace
#     '.' with '_'. TAKEN, except its revert of the dataset-required check (#2461), which sqlanvil
#     KEEPS (decided on #72): upstream's "compiles without a dataset" test is inverted here.
#
#   * #2508 referenced files with uppercase extensions are transpiled. TAKEN.
#
#   * #2514 compiledSql set for every executed task. TAKEN. This reverses the earlier choice to
#     fill it only for wrapped tasks (#2418, #2408 notes above), which followed from declining JiT.
#
#   * #2464 run --full-refresh --override-protected. TAKEN on all four warehouses (decided on #72),
#     RunConfig field 12 as upstream's. Also fixes MySQL, whose incremental check ignored
#     `protected`, so --full-refresh rebuilt protected MySQL tables.
#
#   * #2477 configs.proto standalone under protoc. NOT NEEDED: our configs.proto already defines
#     DefaultIcebergConfig and imports what it uses (checked file by file); there is no Lakehouse
#     config. Its per-file proto_library build tests are not taken.
#
#   * #2495 `fix(cli)!` JiT execute limits. NOT TAKEN (JiT is declined on sight, see above).
#   * #2407 Knowledge Catalog metadata during run (and its @google-cloud/dataplex dependency).
#     NOT TAKEN: Google-catalog specific, beside the declined lineage feature.
#   * #2460 Lakehouse project requirement, #2502 init --lakehouse. NOT TAKEN (no Lakehouse here).
#   * #2491 npm staging repository with SBOMs, #2496 PR auto-assignment. NOT TAKEN (Google infra).
#   * #2521 version bump.
#
#   Resolutions: `check_upstream_resolutions 3.1.9` reports nothing missing; our fast-uri ^3.1.9 is
#   newer than upstream's ^3.1.7.
#
# 3.1.10 (2026-12-01) and 3.2.0 (2026-12-02) reviewed together (2026-12-03); 22 upstream commits
# past 3.1.9 (4 + 18). Tracking issue: SQLAnvil/sqlanvil#73. PRD 3.0.0 (f1b56af5) covers the
# behaviour changes (#2540, #2523/#2534).
#
#   * #2518 SQLX lexer escapes in double-quoted, template and triple-quoted strings. TAKEN
#     (d50d543c); its tests go into core/main_test.ts's "sqlx special characters" suite.
#
#   * #2520 target identifiers escaped in generated SQL. TAKEN (5923d271), per dialect in
#     CompilationSql.resolveTarget: BigQuery upstream's quoteIdentifierPath; Postgres/Supabase
#     double quotes with `"` doubled; MySQL/MariaDB backticks with backticks doubled. The BigQuery
#     onSchemaChange script escapes its INFORMATION_SCHEMA path and literals too.
#
#   * #2515 unit tests on incremental tables. Already allowed here; TAKEN (e4b150fa) are the fixes
#     around it: a test on a dataset with no query says so instead of crashing, and
#     includeTestsInCompiledGraph only adds the test to tables, views and incremental tables. Its
#     SQLX JiT case is not ported.
#
#   * #2542 JS .assertions() takes the legacy uniqueKeys/uniqueKey/nonNull shapes. TAKEN
#     (e34b444c); the normalizer lives in core/actions/base.ts, not on LegacyConfigConverter.
#
#   * #2483 fluent .database()/.schema() keep canonicalTarget in step. TAKEN (f8b002a9), without
#     its Lakehouse guards.
#
#   * #2540 `fix(cli)` Node.js 22.12.0 or later. TAKEN (744207ae, decided on #73 2026-12-03):
#     engines ">=22.12.0" and a guard at the top of the CLI bundle (FR-043). BREAKING for Node 20.
#
#   * #2523 configs reference generated from protos, #2534 API reference generated from TS and
#     scripts/regenerate_docs removed. TAKEN (744207ae, decided on #73): `bazel run
#     //docs:update_reference` (tools/docs/, common/markdown_docs/) writes the 12 reference pages
#     into ../sqlanvil-com, keeping their front matter (FR-040, FR-041). Differences: 61 untyped
#     core/actions members use the checker's inferred type instead of failing (upstream typed them
#     in core/); `|` and HTML-like tags in our proto comments are escaped instead of refused. No
#     generator tests or reference_generated_test (the pages live in sqlanvil-com). typedoc,
#     tools/typedoc/ and tools/protoc-gen-doc/ removed (c127ee7a).
#
#   * #2525 Bazel 7.7.3, #2527 Bazel rules (rules_js 3.6.1, rules_ts 3.10.1, bazel_lib 3.8.0, ...).
#     TAKEN (403c06fc, decided on #73: take if green); testing/resolver-patch.js reads the rules_js
#     3 runfiles variables. Cloud Build files not taken.
#
#   * #2519 top-level SQLX config scan without regex stripping. NOT TAKEN: it only replaces the
#     SQLX compilation_mode JiT detection, and there is no SQLX JiT here.
#   * #2535 datasetSuffix on dataset names containing '.'. NOT NEEDED: the skip came with Lakehouse
#     targets (#2460, not taken); our finalizeSchema always applies the suffix.
#   * #2545 google-auth-library held at 10.5.0. NOT TAKEN: only google-gax 5.x (via the declined
#     dataplex/lineage clients) pins it; we build green on ^10.9.1. The rest is Dependabot config.
#   * #2507, #2530 Dependabot version updates and auto-merge (with pnpm-workspace.yaml), #2513
#     Toolchain updates workflow, #2533 approval protection on bot pushes, #2529 github-actions
#     bumps, #2547 weekly version-bump PR, #2524 Cloud Build Bazel image. NOT TAKEN (Google infra).
#   * #2531, #2550 version bumps.
#
#   Resolutions: `check_upstream_resolutions 3.2.0` reports nothing missing; our fast-uri ^3.1.9 is
#   still newer than upstream's ^3.1.7.
#
# 3.2.1 reviewed (2026-12-10); 21 upstream commits past 3.2.0. Tracking issue: SQLAnvil/sqlanvil#76.
# The toolchain and dependency majors were decided on #76 (2026-12-10): take each if green.
#
#   * #2543 `!` a second inline-assertions call on one action is a compile error. TAKEN (90d4563b):
#     ActionBuilder.checkNoExistingInlineAssertions in core/actions/base.ts; table, view and
#     incremental_table call it from assertions().
#
#   * #2501 statement end found with stripCommentsAndQuotedContent. TAKEN (08d21e54) in
#     cli/api/utils/query_transforms.ts, replacing our hasRawLiteralPrefix stripper; our own
#     concatenateQueries does not use it, so only the wrap and setsDatasetId cases are ported.
#
#   * #2556 JSDoc for the session and action builder API. TAKEN (4938b03d), worded for sqlanvil
#     (the default database or schema, not only BigQuery's).
#
#   * #2433 BigQuery dry run returns its job statistics without reading the result stream.
#     TAKEN (48bf35cc): BigqueryMetadata gains referenced_tables = 4 and schema_fields = 5.
#
#   * #2554 glob 14.0.6 and minimatch 11.0.8 for their advisories, one google-auth-library.
#     TAKEN (e265734a). scripts/check_upstream_resolutions now also reads the `overrides:` of
#     pnpm-workspace.yaml (2e58844b): at 3.2.1 upstream's pins live there, and the check had read
#     none and passed.
#
#   * #2528 Bazel 9.3.3, protobuf 36.2. TAKEN (d421e807). Cloud Build files not taken.
#
#   * #2532 pnpm 12, #2551 / #2562 pnpm 12.21.0 and Node.js 24.23.0. TAKEN (8f0b3827): the pnpm
#     overrides and build allow-list move from package.json to pnpm-workspace.yaml, which is new
#     here (#2530 was not taken). The generated CI's `corepack pnpm install --frozen-lockfile`
#     passes in a fresh clone.
#
#   * #2566 @google-cloud/bigquery 9, google-auth-library 11. TAKEN (2d9c9e65), with upstream's
#     three dropped overrides; dataplex and lineage are not carried here. Live BigQuery passes;
#     impersonation (field 6) is covered by unit tests only.
#
#   * #2572 runtime and #2574 dev-tooling Dependabot groups. TAKEN (45772433, ac51f1fa) on the
#     same ranges: typeid-js 0.7.0, eslint 10.15.0, prettier 3.10.1, webpack 5.112.2 and others.
#
#   * #2567 TypeScript 6.0.3. TAKEN (baa0f459). TS 6's implicit-any-return check (TS7011) also
#     fires in our own Postgres/Supabase/MySQL/DuckDB code, fixed with `(): void => undefined`.
#     Upstream's jit_worker / compile_test / jit.spec hunks are not taken: they patch its JiT
#     worker refactor, which is not here. @sqlanvil/core's bundle.d.ts is byte-identical.
#
#   * #2548 Lakehouse targets marked in the compiled graph (Target.target_type = 5). NOT TAKEN:
#     it marks targets of the `lakehouse` block from #2460, which is not here (as #2535 in 3.2.0).
#   * #2541 token handling in scripts/run_canary_test. NOT TAKEN: no such script here.
#   * #2549 auto-update queued auto-merge PRs, #2536 weekly major-updates report, #2552 merge only
#     mergeable dependency PRs, #2560 Bazel in the Toolchain updates workflow, #2565 security
#     updates deferred only to PRs that fix the package. NOT TAKEN (Google infra; we run none of
#     these workflows).
#   * #2563 version bump.
#
#   Resolutions: `check_upstream_resolutions 3.2.1` reports nothing missing; our fast-uri ^3.1.9 is
#   still newer than upstream's ^3.1.7.
#
# 3.3.0 reviewed (2026-12-21 to 2026-12-22); 56 upstream commits past 3.2.1. Tracking issue:
# SQLAnvil/sqlanvil#78. The owner's decisions on #78: take each change if green; #2585 and #2492
# go ahead; #2585 is extended to Postgres and Supabase; Node.js 24.15 (#2617), YAML 1.2 (#2616)
# and protobufjs 8 (#2568) are taken. Three of them are BREAKING for users (below).
#
#   * #2570 include_dependent_assertions is `optional bool` in the config protos. TAKEN
#     (1fe0396b): an explicit false on a dependency is no longer lost in a proto round trip.
#   * #2571 @sqlanvil/core in bare V8 runtimes without TextDecoder. TAKEN (e0ce43b7).
#   * #2490 the formatter inserts text literally when it moves a comment. TAKEN (ca3459c4).
#   * #2587 the formatter's unreachable string placeholder branch dropped. TAKEN (0b4d4388).
#   * #2602 `!` a SQLX placeholder that evaluates to undefined fails compilation. TAKEN (40c9dcb6).
#   * #2626 backtick-quoted identifiers are one SQLX token. TAKEN (f7aa6263).
#   * #2618 the SQLX lexer's JS state tracker moves to sqlx/js_lex_state.ts. TAKEN (7fac1e64).
#   * #2608 an inline assertion's name has no dataset prefix when its parent has none. TAKEN,
#     adapted (5c8ff624): every action target here still needs a dataset
#     (session.checkActionTargetsHaveDataset), so such a project still fails compilation.
#   * #2605 uniqueKey assertion columns whose names clash get aliases. TAKEN, adapted (366c4396)
#     for our warehouses' identifier rules.
#   * #2620 TmpDirFixture's afterEach cleanup is scoped to the current test. TAKEN (904af0f4).
#   * #2591 the run summary says "updated" for incrementally written tables. TAKEN (4f313b5d).
#   * #2585 run checks each target's object type right before its action and deletes a
#     conflicting table, view or materialized view as its own `delete_table` step. TAKEN for
#     BigQuery (4debd5ce), and extended to Postgres and Supabase on the owner's decision
#     (927028a4): PostgresDbAdapter reports a foreign table as EXTERNAL, which fails the action
#     ("foreign table"), deleteTable drops by kind, and the Postgres build no longer drops the
#     opposite type. The check runs before the action takes its client (nested pooled clients
#     deadlocked the pool). MySQL and MariaDB keep dropping conflicting objects in their own SQL.
#   * #2492 `--filter` selects actions with an AIP-160 tag filter. TAKEN (66c58c28).
#   * #2596 OnSchemaChange comments say how columns are handled. TAKEN (cf754dc7), adding that
#     the setting is BigQuery only.
#
#   * #2568 `!` protobufjs 8 and protobufjs-cli 2. TAKEN (ae93e543). BREAKING: fields holding
#     their proto3 default (disabled: false, protected: false, onSchemaChange IGNORE, ...) are no
#     longer in `sqlanvil compile --json` output.
#   * #2616 `!` js-yaml 5 and YAML 1.2. TAKEN (a16f9e66): sa/core/yaml loadYaml (Core schema plus
#     `<<` merge keys; empty input is undefined) and sa/testing dumpYaml (js-yaml 5 refuses to
#     dump class instances). BREAKING: project YAML is read with the YAML 1.2 core schema, so
#     unquoted dates and date-times stay strings (js-yaml 4 made them Dates), 0b101 and signed
#     hex/octal (-0x1F, -0o17) stay strings, and the !!timestamp, !!binary, !!set and !!omap tags
#     fail to parse. yes/no/on/off and 017 read as before: js-yaml 4 already took yes as a string
#     and 017 as 17 (compared value by value against js-yaml 4.3.2, 2026-12-22).
#   * #2617 `!` the CLI requires Node.js 24.15.0 or later. TAKEN through PRD 5.0.0 (44401a1d):
#     guard and engines (01033f4d, FR-043, AC-027.1), tests (6e0d2f9d), docs (9b9f89aa).
#     BREAKING for Node.js 22 and 24.14 or older. Upstream's Windows smoke and unsupported-Node
#     CI jobs have no counterpart here. The Cloud runner (node:22) must move before it pins a
#     release with this.
#
#   * Dependencies and toolchain. TAKEN, each on its own commit: #2569 long 5 (152019e0), #2578
#     ignore (e08bc266), #2577 pnpm 12.22.0 (d80d446f), #2579 small CLI library majors and
#     typeid-js dropped (5125461d; object-sizeof 3 measures rows smaller, so postgres.spec's
#     byteLimit cases moved to 40 bytes for E-025, 07839121, and AC-027.2 dropped typeid-js from
#     the CLI manifest for E-026, PRD 4.0.0), #2582 fs-extra 11 and yargs 17 (91db8d9d),
#     #2589 untildify 6 and chalk 6, ESM-only (a919e5e1), #2588 chai 6 (c39a5b2e), #2592 webpack
#     (eb2793f4), #2575 @types/node 24 (4a94b0f6), #2590 Node.js 26 build toolchain (a213242e),
#     #2604 Node.js 26.15.0 and pnpm 12.23.0 (c0ac7bcc), #2598 TypeScript 7.0.2 (3a5fd1ca; eslint
#     and tools/docs use @typescript/typescript6), #2609 minimatch 11.0.10 or later (6edc9c53;
#     our per-consumer glob pins kept), #2612 typescript-eslint (685b2936), #2614 Rollup 4 and
#     webpack-cli 7 (5112898b), #2619 and #2625 @types/node (8704519c, aee36105), #2624 ignore
#     (2e4fd166; its js-yaml 5.5.0 came with #2616), #2559 cross-spawn and terser (62f43366).
#
#   * #2445 4-part Lakehouse targets in run, #2479 their end-to-end tests, #2558 default dataset
#     names validated in Lakehouse projects, #2615 and #2622 the Lakehouse guide, #2621 Lakehouse
#     DDL retries. NOT TAKEN: they build on the `lakehouse` block from #2460, which is not here
#     (as #2535 in 3.2.0 and #2548 in 3.2.1).
#   * #2606 Knowledge Catalog updateEntry retry. NOT TAKEN: cli/api/catalog is not here.
#   * #2522 integration test timeouts and suite split. NOT TAKEN: it reshapes upstream's
#     cli/index_incremental_test.ts and tests/integration/{run,evaluate}.spec.ts, which are not
#     here; our integration specs are organised per warehouse.
#   * #2440 negative canary test. NOT TAKEN: tools/canary is not here.
#   * #2611 version bumps on breaking commits in scripts/create_version_bump_pr. NOT TAKEN: no
#     such script here (FR-042).
#   * #2576 CI tokens and signed URLs kept out of logs, #2580 Toolchain updates permissions,
#     #2593 Security updates cooldown, #2594 actions/setup-node, #2595 shared bot PR step, #2599
#     npm release attestation via Cloud Build, #2610 Cloud Build push triggers, #2623 Cloud Build
#     tests on fork PRs, #2627 Dependabot rebase note. NOT TAKEN (Google infra; we run none of
#     these workflows).
#   * #2638 version bump.
#
#   Resolutions: `check_upstream_resolutions 3.3.0` exits 1 on choices made above. Missing
#   @rollup/pluginutils 5.5.1 and @types/estree 1.0.10 were left out with #2614 (upstream pinned
#   them only for its own registry); glob keeps our pins (#2609); our fast-uri ^3.1.9 is still
#   newer than upstream's ^3.1.7.
#
DF_VERSION = "3.3.0"
