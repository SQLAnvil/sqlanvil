<!-- Format: references/prd-format.md, "errors.md".
Entry lines in order: Detected, Classification, Confirmed, Touches, Evidence (at most 20 lines, continuation lines indented two spaces), Diagnosis, Resolution, Recurrence of. -->

# Error ledger

### E-001 inspect wall time counts skipped and disabled actions from epoch zero
Detected: 2026-11-22, adoption extract of artifacts (cli/commands/inspect_command.ts:29 @f4b3f49e)
Classification: code bug
Confirmed: 2026-11-23, "Confirm the class (form)"
Touches: FR-018, FR-019
Evidence: characterization suite, 2026-11-22, `bazel test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @984785d8
  T-018.5: line 10 is "Latest run (SUCCESSFUL): 1 succeeded, 0 failed, 1400ms" where 400ms is intended
  T-019.3: latestRun.wall_ms is 1400 where 400 is intended
Diagnosis: inspect computes wall_ms as `max(end_millis) - min(start_millis)` over every row of the latest run. runRows writes 0 for start_millis and end_millis when an action result has no timing (artifact_rows.ts:78-81, 171-172). The runner records SKIPPED and DISABLED action results with no timing (cli/api/commands/run.ts:350-354, 396-401, 428-431). So one such action makes min(start_millis) 0, and inspect prints the latest end time in epoch milliseconds (about 1.7e12 ms) as the run's wall time. Two things say it should not. The sibling code treats 0 as missing: duration_millis is set only when both times are non-zero (artifact_rows.ts:182). And the command describes this figure as "the latest run's status, timing" (inspect_command.ts:65; cli/README.md:402 "wall time").
Resolution: T-018.5 [integration], PRD 1.0.4, fixed in a75ad89b
Recurrence of: -

### E-002 A run with no action results does not show in inspect or docs
Detected: 2026-11-22, adoption extract of artifacts (cli/api/commands/artifact_rows.ts:168 @f4b3f49e)
Classification: code bug
Confirmed: 2026-11-23, "Confirm the class (form)"
Touches: FR-005, FR-018, FR-019, FR-021
Evidence: characterization suite, 2026-11-22, `bazel test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @984785d8
  T-005.9: `select distinct run_id, run_status from runs where run_id = 300` returns 0 rows
  T-018.6: line 10 is "Latest run (FAILED): 1 succeeded, 1 failed, 600ms", the previous run 123, not the latest run 200
  T-019.4: latestRun.run_id is 123 (FAILED, 1 succeeded, 1 failed, 600) where run 200 is intended
  T-021.8: latestRun.runId is 123 where run 200 is intended
Diagnosis: The run id and run status are stored only in per-action rows (artifacts.ts:29-39, artifact_rows.ts:170-185). A run result with no action results therefore writes `run_<id>.parquet` with zero rows (artifacts.ts:64-70, duckdb_artifacts.ts:30-32), and `max(run_id)` never sees that run (inspect_command.ts:30, 36; docs.ts:63). inspect and docs then report the previous run as "Latest run" or "Last run", or "No runs recorded yet." when it is the only run. The docs say otherwise: inspect summarizes "the latest run's status" (inspect_command.ts:65, cli/README.md:402), run "adds a run-history entry" (cli/README.md:53), and docs shows "last-run status" (docs.ts:5).
Resolution: T-018.6 [integration], PRD 2.0.1, fixed in 8e627876
Recurrence of: -

### E-003 An empty artifact file does not keep its columns' types
Detected: 2026-11-22, adoption extract of artifacts (cli/api/dbadapters/duckdb_artifacts.ts:31 @f4b3f49e)
Classification: code bug
Confirmed: 2026-11-23, "Confirm the class (form)"
Touches: FR-006
Evidence: characterization suite, 2026-11-22, `bazel test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @984785d8
  T-006.1: every column of the empty actions file has type JSON; the file written from rows has VARCHAR, and BOOLEAN for disabled
Diagnosis: The comments say an empty rowset produces a "correctly-typed 0-row Parquet" (artifacts.ts:14; duckdb_artifacts.ts:16-18). The writer only has column names, though. It writes one all-null JSON row and filters it out with `WHERE false`, so DuckDB's read_json_auto infers each column from nulls alone. Those columns cannot get the BOOLEAN, BIGINT and VARCHAR types the same columns get from real rows (disabled, run_id, start_millis and the rest). Two things need a run to confirm: the exact type DuckDB infers, and whether a `runs` glob that mixes such a file with typed files fails to read.
Resolution: T-006.1 [integration], PRD 2.0.1, fixed in 08deca28
Recurrence of: -

### E-004 docs indexes models by their readable name
Detected: 2026-11-22, adoption extract of artifacts (cli/api/commands/docs.ts:76 @f4b3f49e)
Classification: code bug
Confirmed: 2026-11-23, "Confirm the class (form)"
Touches: FR-021
Evidence: characterization suite, 2026-11-22, `bazel test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @984785d8
  T-021.7: the a.b.c table's model has status FAILED, the status of the other target that reads as a.b.c, where its own SUCCESSFUL is intended
Diagnosis: buildDocsModel keys each model's last-run status (docs.ts:75-77, 103) and its depends-on list (docs.ts:81-87, 104) by readable_name, even though every row carries target_key. core/targets.ts:12-13 says of targetAsReadableString: "This is an ambiguous transformation, multiple targets may map to the same string and it should not be used for indexing. Use targetStringifier instead." Two targets with the same readable name share one status and one merged dependency list. For example, database a, schema b, name c and schema a.b, name c both read as a.b.c.
Resolution: T-021.7 [integration], PRD 1.0.4, fixed in 85336e90
Recurrence of: -

### E-005 The action-row type list omits import and script
Detected: 2026-11-22, adoption extract of artifacts (cli/api/commands/artifact_rows.ts:15 @f4b3f49e)
Classification: code bug
Touches: FR-002
Diagnosis: The ActionRow `type` field is documented as `table | view | incremental | operation | assertion | export | declaration` (artifact_rows.ts:15). catalogRows also writes rows of type `import` (artifact_rows.ts:154-156, added in f8a58c03) and `script` (artifact_rows.ts:157-159, added in 306c90f4). The messages of those two commits back the code ("Wired through … build/prune/run/artifacts"; scripts "covered by run history"). The comment and the code disagree, and the owner decides which is right. FR-002 leaves both types out until then.
Resolution: not a defect: the code is right and the ActionRow type comment at artifact_rows.ts:15 is stale; the catalog writes import and script rows (confirmed by Ivan Histand, 2026-11-22)
Recurrence of: -

### E-006 A path that contains a single quote breaks the artifacts
Detected: 2026-11-22, confirmation of FR-001 (open question Q-07)
Classification: code bug
Confirmed: 2026-11-23, "Confirm the class (form)"
Touches: FR-001, FR-010
Evidence: characterization suite, 2026-11-22, `bazel test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @984785d8
  T-001.4: writeArtifacts into a directory named o'brien-… rejects with `Parser Error: syntax error at or near "brien"`
  T-010.5: the same rejection while writing the project's artifacts, so the query never runs
Diagnosis: Project and temporary paths go into DuckDB SQL inside single quotes without escaping (cli/api/dbadapters/duckdb_artifacts.ts:38, 70; cli/api/dbadapters/duckdb.ts:59 @f4b3f49e). A path holding a `'` ends the string literal early, so the write fails and is skipped with a warning (FR-008), and query, inspect and docs fail on that project. The owner confirmed it a bug on 2026-11-22.
Resolution: T-001.4 [integration], PRD 2.0.1, fixed in 81a1434f
Recurrence of: -

### E-007 inspect lists an arbitrary 20 of more than 20 failures
Detected: 2026-11-22, confirmation of FR-018 (open question Q-10)
Classification: code bug
Confirmed: 2026-11-23, "Confirm the class (form)"
Touches: FR-018, FR-019
Evidence: characterization suite, 2026-11-22, at eeface71
  T-018.3 passes: with the case's 21 rows DuckDB returned the FAILED rows in readable_name order, so the case cannot show the missing ORDER BY; it stays a plain test, not known-failing (owner, 2026-11-22)
Diagnosis: inspect selects the latest run's FAILED rows with `limit 20` and no ORDER BY (cli/commands/inspect_command.ts:34-38 @f4b3f49e), so when there are more than 20 failures, which 20 it prints, and in what order, is up to DuckDB. The owner confirmed it a bug on 2026-11-22.
Resolution: T-018.7 [integration], PRD 1.0.4, fixed in 98141606
Recurrence of: -

### E-008 Every Bazel job of the prd-toolkit CI workflow fails: the runner has no `~/.npmrc`
Detected: 2026-11-23, CI run 45205148047 on PR #65
Classification: environment
Confirmed: 2026-11-23, "Confirm the class (form)"
URL: https://github.com/SQLAnvil/sqlanvil/actions/runs/45205148047
Evidence: PR #65, workflow prd-toolkit, run 45205148047 (2026-11-23), at fdc5ffa6
  Failed: standards-1, standards-2, standards-3, test-unit, test-integration, test-warehouse
  Passed: prd-lint, prd-trace
  test-unit, `bazel test //... --test_tag_filters=-integration --build_tests_only`:
    Downloading https://releases.bazel.build/7.3.2/release/bazel-7.3.2-linux-x86_64...
    File ".../external/aspect_rules_js~/npm/extensions.bzl", line 100, column 53, in _npm_lock_imports_bzlmod
      home_npmrc = parse_npmrc(module_ctx.read(home_npmrc_path))
    Error in read: java.io.FileNotFoundException: /home/runner/.npmrc (No such file or directory)
    ERROR: error evaluating module extension npm in @@aspect_rules_js~//npm:extensions.bzl
    ERROR: Couldn't start the build. Unable to run tests
    ##[error]Process completed with exit code 48.
  standards-1, eslint over the .ts files:
    Error in read: java.io.FileNotFoundException: /home/runner/.npmrc (No such file or directory)
    ERROR: Build failed. Not running target
    ##[error]Process completed with exit code 123.
Diagnosis: The code and the PRD agree; the CI runner lacks what the PRD says a runner needs. testing.md, Harness, Tools on the runner: "a `~/.npmrc` file, empty if nothing else, because `MODULE.bazel` sets `use_home_npmrc = True` and rules_js fails when the file is missing". MODULE.bazel:34 sets `use_home_npmrc = True` (from upstream, 65341c8d). GitHub's ubuntu-latest runner has no `~/.npmrc`, and the workflow that `prd hooks ci --github` generated (prd-toolkit 0.8.14, prdlint/hooks.py render_github) runs each Levels or standards command straight after checkout and setup-uv, with no step that creates one; the generator has no way to add a setup step, and a Levels command must be one simple command. Every Bazel job therefore stops while loading the npm module extension, before any test or linter runs; prd-lint and prd-trace, which do not use Bazel, pass. Reproduced in this session: the same `FileNotFoundException` for /Users/ihistand/.npmrc stopped a local `bazel build` until an empty file was created. Nothing in the repository needs a home .npmrc since scripts/create_npmrc (Google's internal registry) was deleted in 95156a78. Not yet seen, because this error hides them: whether the warehouse job can reach BigQuery (its credential is only on the owner's machine) and whether eslint and prettier pass over every .ts file.
Resolution: -, PRD 1.0.1, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/45211614726
Recurrence of: -

### E-009 The CI eslint job cannot load `typescript-eslint`
Detected: 2026-11-23, CI run 45207610173 on PR #65, job standards-1
Classification: environment
Confirmed: 2026-11-23, "Confirm the class (form)"
URL: https://github.com/SQLAnvil/sqlanvil/actions/runs/45207610173
Evidence: PR #65, workflow prd-toolkit, run 45207610173 (2026-11-23), at d865b97e, job standards-1
  INFO: Running command line: bazel-bin/eslint_/eslint '**/*.ts' ./cli/api/commands/agents_md.ts ...
  Error: Cannot find module 'typescript-eslint'
  Require stack:
  - /home/runner/work/sqlanvil/sqlanvil/eslint.config.js
      at Module._resolveFilename (/home/runner/work/sqlanvil/sqlanvil/testing/resolver-patch.js:27:14)
      at Object.<anonymous> (/home/runner/work/sqlanvil/sqlanvil/eslint.config.js:8:18)
  ##[error]Process completed with exit code 123.
Diagnosis: The PRD's eslint standards row is incomplete for a fresh runner. prd.md section 5: "`scripts/bazel-ci run //:eslint -- '**/*.ts'`". eslint.config.js:8 requires `typescript-eslint` from the workspace node_modules, which a fresh checkout does not have. scripts/lint, where the row came from, prepares it first ("Type-aware lint rules need the npm types in node_modules and the generated sources in bazel-bin": `bazel run -- @pnpm//:pnpm --dir "$PWD" install --frozen-lockfile` and `bazel build //protos:ts //core:version`); the row copied only the eslint line, so the generated standards-1 job runs eslint with no node_modules. The code and its config are right; the CI command the PRD gives is not.
Resolution: -, PRD 1.0.2, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/45211614726
Recurrence of: -

### E-010 The CI prettier check finds 8 unformatted .ts files
Detected: 2026-11-23, CI run 45207610173 on PR #65, job standards-2
Classification: standard
Confirmed: 2026-11-23, "Confirm the class (form)"
URL: https://github.com/SQLAnvil/sqlanvil/actions/runs/45207610173
Evidence: PR #65, workflow prd-toolkit, run 45207610173 (2026-11-23), at d865b97e, job standards-2
  INFO: Running command line: bazel-bin/prettier_/prettier --ignore-path .prettierignore --check ./cli/api/commands/agents_md.ts ...
  Checking formatting...
  [warn] common/protos/index.ts
  [warn] tests/prd/artifacts/cli.spec.ts
  [warn] tests/prd/artifacts/docs_model.spec.ts
  [warn] tests/prd/artifacts/duckdb_fail_child.ts
  [warn] tests/prd/artifacts/fixtures.ts
  [warn] tests/prd/artifacts/helpers.ts
  [warn] tests/prd/artifacts/known_failing.ts
  [warn] tests/prd/artifacts/writer.spec.ts
  [warn] Code style issues found in 8 files. Run Prettier with --write to fix.
  ##[error]Process completed with exit code 123.
Diagnosis: The code breaks an enforced standard of section 5: "`scripts/bazel-ci run //:prettier -- --ignore-path .prettierignore --check` (files changed on the branch, `scripts/lint`)" with rules in `.prettierrc`. 8 files are not prettier-formatted: common/protos/index.ts (existing code, outside every adopted area) and 7 files of the characterization suite under tests/prd/artifacts/ (cli.spec.ts, docs_model.spec.ts, duckdb_fail_child.ts, fixtures.ts, helpers.ts, known_failing.ts, writer.spec.ts), which prd-tester wrote. The row and the generated job also disagree on scope: the row says files changed on the branch, while the generated standards-2 job checks every tracked .ts file, which is why common/protos/index.ts shows. The owner chooses which side changes: the code (format the 8 files) or the row (its scope).
Resolution: -, PRD 1.0.2, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/45211614726
Recurrence of: -

### E-011 The CI README job passes `./cli/README.md` to `bazel test` as a target
Detected: 2026-11-23, CI run 45207610173 on PR #65, job standards-3
Classification: environment
Confirmed: 2026-11-23, "Confirm the class (form)"
URL: https://github.com/SQLAnvil/sqlanvil/actions/runs/45207610173
Evidence: PR #65, workflow prd-toolkit, run 45207610173 (2026-11-23), at d865b97e, job standards-3
  run: git ls-files -z --format='./%(path)' -- ':(glob)cli/README.md' ':(exclude).prd-toolkit' | xargs -0 -r scripts/bazel-ci test //cli:readme_generated_test
  ERROR: Skipping './cli/README.md': invalid target name './cli/README.md': target names may not contain '.' as a path segment
  ERROR: invalid target name './cli/README.md': target names may not contain '.' as a path segment
  ERROR: Build did NOT complete successfully
  ERROR: Couldn't start the build. Unable to run tests
  ##[error]Process completed with exit code 123.
Diagnosis: The code and the README test are right; the CI command built from the PRD row is wrong. prd.md section 5: Object `cli/README.md`, command "`scripts/bazel-ci test //cli:readme_generated_test`". The generator (prd-toolkit 0.8.14, prdlint/hooks.py ci_jobs) runs every standards row as `git ls-files -z --format='./%(path)' -- <the Object glob> | xargs -0 -r <command>`, so it appends `./cli/README.md` to `bazel test`, which reads it as a target and refuses it ("target names may not contain '.' as a path segment"). The row's command takes no file arguments, and the generator has no way to say so; that is also a prd-toolkit gap to report to its coordinator.
Resolution: -, PRD 1.0.2, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/45211614726
Recurrence of: -

### E-012 The CI unit and warehouse jobs fail to build without `test_credentials/bigquery.json`
Detected: 2026-11-23, CI run 45207610173 on PR #65, jobs test-unit and test-warehouse
Classification: environment
Confirmed: 2026-11-23, "Confirm the class (form)"
URL: https://github.com/SQLAnvil/sqlanvil/actions/runs/45207610173
Evidence: PR #65, workflow prd-toolkit, run 45207610173 (2026-11-23), at d865b97e
  test-unit, `scripts/bazel-ci test //... --test_tag_filters=-integration --build_tests_only`:
    ERROR: cli/BUILD:79:14: Middleman _middlemen/cli_Sindex_Uhelp_Utest_U_Sindex_Uhelp_Utest-runfiles failed: missing input file '//test_credentials:bigquery.json'
    ERROR: cli/BUILD:79:14: Middleman _middlemen/cli_Sutil_Utest_U_Sutil_Utest-runfiles failed: missing input file '//test_credentials:bigquery.json'
    //cli:index_help_test    FAILED TO BUILD
    ##[error]Process completed with exit code 1.
  test-warehouse, `scripts/bazel-ci test //tests/integration/... //tests/api/... --test_tag_filters=integration --build_tests_only`:
    ERROR: tests/integration/BUILD:20:14: Middleman _middlemen/tests_Sintegration_Sbigquery.spec_U_Sbigquery.spec-runfiles failed: missing input file '//test_credentials:bigquery.json'
    //tests/integration:bigquery.spec    FAILED TO BUILD
    ##[error]Process completed with exit code 1.
Diagnosis: The CI runner has no BigQuery credential, which the build needs even at the unit level. testing.md, Harness, Lifecycle: "The BigQuery spec uses a real GCP project through `test_credentials/bigquery.json`"; operations.md, Secrets: "It is kept only on the owner's machine and held by the owner (Ivan Histand); it is in no CI system and no secret store". cli/BUILD:79 `ts_test_suite(name = "tests")` lists `//test_credentials:bigquery.json` in the `data` of every test in it, so `//cli:index_help_test` and `//cli:util_test`, untagged and so in the unit level, fail to build without the file; tests/integration/BUILD:20 does the same for bigquery.spec in the warehouse level. The file is git-ignored and absent on the runner (this worktree has only test_credentials/BUILD too). Not yet seen: whether the warehouse level's Docker specs pass on the runner once they build.
Resolution: -, PRD 1.0.2, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/45211614726
Recurrence of: -

### E-013 version.bzl is listed in the core and sample-extension packages but never reaches the tarball
Detected: 2026-11-25, adoption extract of release (packages/@sqlanvil/core/BUILD:125 @9cabe4e4)
Classification: not a defect
Confirmed: 2026-11-26, "Option 2.... Not a defect"
Touches: FR-026, FR-035
Explanation: I ran the release suite's tarball tests on the current code and asked Bazel what the two package targets take as inputs. The tarballs are right: core holds exactly the 11 files the PRD lists and the sample extension its 3, and neither holds version.bzl, so every tarball test passes. But both package targets still list version.bzl as an input, a leftover from before the build-system migration, which the packaging step now drops without a word. You recorded that you want each package to list only what it ships, but that wish sits in the Edge cases notes, not in any acceptance criterion, so no test can fail on it: the PRD is silent where it matters, which makes this a spec gap rather than a code bug (the code breaks no AC) or not a defect (it does contradict what you said you want). Do you want the PRD to require that a package target lists only the files its tarball ships, checked by a test, so the builder then removes the leftover? That keeps it a spec gap, fixed by a new AC and a build. Or is the tarball being right enough? Then it is not a defect: E-013 closes, and the Edge cases note is reworded so it no longer promises the removal.
Diagnosis: Root cause: `//packages/@sqlanvil/core:package` (packages/@sqlanvil/core/BUILD:125) and `//packages/sample-extension:package` (packages/sample-extension/BUILD:69) list `//:version.bzl` in their srcs; rules_js `npm_package`'s default `include_srcs_packages = ["./**"]` drops a root-package file, so it never reaches the tarball. Runs on HEAD 755090f0: (1) `scripts/bazel-ci test //tests/prd/release:tarballs.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results` printed `Executed 1 out of 1 test: 1 test passes.` (T-026.1, T-026.2, T-035.4, T-035.5 pass); (2) `scripts/bazel-ci query "labels(srcs, <target>)"` printed `//:version.bzl` for both targets; (3) the built tarballs hold 11 and 3 entries, none with version.bzl. AC-026.1 ("…containing the entries `package/bundle.js`, … `package/package.json` and `package/README.md`") and AC-035.5 hold. The intent is only in FR-026 Edge cases: "`//:version.bzl` is listed in the package's deps but is not in the tarball (E-013); intended: a package lists only what it ships, so the dead dep goes (owner, 2026-11-25)", and the same in FR-035; no AC, contract or test case states it. Searched: FR-025, FR-026, FR-035 ACs, test-cases/release.yaml, contracts/errors.yaml.
Resolution: not a defect: the tarballs hold exactly what AC-026.1 ("…containing the entries `package/bundle.js`, `package/bundle.d.ts`, … `package/package.json` and `package/README.md`") and AC-035.5 list, with no version.bzl; the leftover `//:version.bzl` input of the two package targets changes nothing a user sees, and the owner chose to keep it (2026-11-26)
Recurrence of: -

### E-014 release_github can tag a later commit instead of the `release: SQLAnvil X.Y.Z` commit
Detected: 2026-11-25, adoption extract of release (scripts/release_github:47 @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-27, "Confirm the class (form)"
Touches: FR-038
Explanation: I ran the release script's test for this case: a throwaway repository with the commit "release: SQLAnvil 9.8.7", then a later "chore: bump SQLANVIL_VERSION 9.8.7 -> 9.8.8", then an unrelated commit. The script put the v9.8.7 tag on the later bump commit, not on the release commit. I also ran the script's commit lookup against this repository's real history for 1.33.0: it picks 8d1e2bac (the 1.33.1 work, whose message mentions SQLANVIL_VERSION 1.33.0) instead of 9cfa341f "release: SQLAnvil 1.33.0". The PRD says the newest "release: SQLAnvil" commit for the version wins, even when a later commit mentions SQLANVIL_VERSION and that version. So the PRD is right and the script is wrong: it treats both kinds of message as equal and takes whichever is newest. That is a code bug, not an invalid requirement, because you already settled at adoption that the release commit must win. It has not hit a real release yet: for 1.40.0 the newest match happens to be the release commit.
Diagnosis: Root cause: scripts/release_github:47 runs `git log -1 --format=%H --grep="release: SQLAnvil $VERSION" --grep="SQLANVIL_VERSION.*$VERSION"`; git ORs the two --grep patterns and -1 keeps the newest match of either, so a later SQLANVIL_VERSION commit naming the version beats the release commit. AC-038.1: `When one or more commits reachable from HEAD have a message matching release: SQLAnvil <version>, release_github shall use the newest of them as the release commit, even when a later commit message matches SQLANVIL_VERSION.*<version>.` Runs at dc3a241c: `scripts/bazel-ci test //tests/prd/release:release_github.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results` exited 0 with T-038.1 printing `KNOWN-FAILING E-014: known failure E-014: the tag v9.8.7 is put on the later "chore: bump SQLANVIL_VERSION 9.8.7 -> 9.8.8" commit, not on the "release: SQLAnvil 9.8.7" commit` (expected: `tag v9.8.7 in R points at C1`). Read-only probe: `git log -1 --grep="release: SQLAnvil 1.33.0" --grep="SQLANVIL_VERSION.*1.33.0" 9cabe4e4` printed `8d1e2bac cli: fixed core compatibility floor (upstream #2376)...`, while `git log -1 --grep="release: SQLAnvil 1.33.0" 9cabe4e4` printed `9cfa341f release: SQLAnvil 1.33.0`; for 1.40.0 at HEAD both print `5d360c0e release: SQLAnvil 1.40.0`.
Resolution: T-038.1 [integration], PRD 2.4.0, fixed in 3d50c4891d6879fa9b8098cc8045ecb395a6b216
Recurrence of: -

### E-015 release_github exits without its error message when version.bzl has no SQLANVIL_VERSION
Detected: 2026-11-25, adoption extract of release (scripts/release_github:22 @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-28, "Confirm the class (form)"
Touches: FR-036
Explanation: What was run: the release script, in a scratch copy of the repository, with a version.bzl that holds only the upstream DF_VERSION line and no SQLANVIL_VERSION line, and VERSION unset; and the suite test for this case, T-036.7. What it printed: nothing at all; the script exited 1 with an empty error stream, created no tag and called no GitHub command. The PRD (AC-036.7) says that in this case the script prints the message could not read SQLANVIL_VERSION from version.bzl and exits 1, creating no tag and no release. The exit code and the nothing-created part already hold; only the message is missing. Why code bug: the PRD is right (the owner confirmed this intent at adoption, and the script itself already holds that exact message, it just never reaches it), and the code is wrong: the step that reads the version aborts the script one line before the message is printed. It is not an invalid requirement, because nobody wants a silent failure, and not a spec gap, because AC-036.7 states the behaviour exactly.
Diagnosis: AC-036.7: `If VERSION is unset or empty and version.bzl has no SQLANVIL_VERSION line, release_github shall print could not read SQLANVIL_VERSION from version.bzl to stderr and exit 1, creating no tag and no release.` Root cause: scripts/release_github runs under `set -euo pipefail`, and line 22 is `VERSION="${VERSION:-$(grep -oE ... version.bzl | sed -E ...)}"`. When grep matches nothing it exits 1, pipefail makes the command substitution fail, and errexit stops the script on the assignment, so the check on line 23 that prints the message never runs. Runs at 8f6dc8ff: (1) probe in a scratch clone, version.bzl = `DF_VERSION = "3.1.8"`, VERSION unset, gh stub first on PATH: expected exit 1 and stderr `could not read SQLANVIL_VERSION from version.bzl`; printed `exit=1`, `stderr-lines=0`, `gh-calls: none`, no v tag. (2) `bash -x scripts/release_github` in the clone: the trace ends at `+ VERSION=` and the script exits 1 before line 23. (3) `scripts/bazel-ci test //tests/prd/release:release_github.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results`: T-036.7 printed `KNOWN-FAILING E-015: known failure E-015: release_github exits 1 and prints nothing on stderr`, the strict expected failure holding.
Resolution: T-036.7 [integration], PRD 2.4.1, fixed in ce64ced2
Recurrence of: -

### E-016 update_version aborts when DF_VERSION's patch is 0
Detected: 2026-11-25, adoption extract of release (scripts/update_version:14 @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-26, "Yes it's a code bug"
Touches: FR-039
Explanation: I ran the script on a copy of version.bzl under bash 5 (Linux, in Docker). With version 3.1.0 it stopped with exit 1 and changed nothing; with 3.1.8 it wrote 3.1.9. On this Mac it fails before that, because the Mac grep has no -P option (exit 2). The PRD retired this requirement in 2.3.0: FR-039 is removed, and its note says the script is deleted, because the upstream version is set by hand at each sync. So the PRD is right and the repository is wrong: the script it says is gone is still there, and still broken. That makes it a code bug, not a spec gap: the PRD is not silent, it says the script goes. The fix is deleting scripts/update_version.
Diagnosis: Root cause: `((patch++))` at scripts/update_version:14 evaluates to the old patch; for patch 0 the arithmetic command returns status 1 and `set -e` (line 2) exits. Runs in a scratch clone at db48c058: `docker run debian:bookworm-slim bash scripts/update_version` (GNU bash 5.2.15) in a dir with `DF_VERSION = "3.1.0"` printed nothing and `exit=1`, file unchanged; with `DF_VERSION = "3.1.8"` it printed `Version updated to: 3.1.9`, `exit=0`. `/bin/bash scripts/update_version` (macOS bash 3.2, BSD grep) printed `grep: invalid option -- P` and `exit=2`. PRD: FR-039 `Status: removed (since 2.3.0)`; its Edge cases: `retired (owner, 2026-11-25, Q-15): DF_VERSION is set by hand at each upstream sync ... the script, which aborts on a patch of 0 (E-016) and needs GNU grep -P and sed -i (Q-14), is deleted`. The file is still in the tree and in the release Boundary (adoption.md).
Resolution: T-042.1 [integration], PRD 2.4.0, fixed in 99cf81c60c4a8a279aa673744bddc6bbba5f609e
Recurrence of: -

### E-017 gen_package_json throws a TypeError instead of its missing-dependency error when no layer declares dependencies
Detected: 2026-11-25, adoption extract of release (packages/gen_package_json.ts:45 @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-28, "Confirm the class (form)"
Touches: FR-030
Explanation: What was run: the package-manifest generator, with one layer file that has no dependencies section and one required dependency named q; and the suite test for this case, T-030.8. What it printed: a crash, TypeError: Cannot read properties of undefined (reading q), exit 1, and no output file. The PRD (AC-030.8) says that in this case the generator fails with its own named error, Dependency does not appear to be installed in root package.json: q, exits non-zero and writes no output file. The exit and the no-file parts already hold; only the message is wrong, a crash in place of the named error. Why code bug: the PRD is right (you confirmed this intent at adoption, and the generator already holds that exact message for the case where the layers have a dependencies section without the package), and the code is wrong: when no layer has a dependencies section at all, it looks the package up in a section that does not exist and crashes before reaching its own check. Not an invalid requirement, since nobody wants a crash here, and not a spec gap, since AC-030.8 states it. It is latent today: no package build names a dependency with layers lacking that section.
Diagnosis: AC-030.8: `If no layer has a dependencies object and --external-dependencies names a package, the generator shall fail with the error of AC-030.7 for the first package named, exit non-zero and write no output file.` AC-030.7 error: `Dependency does not appear to be installed in root package.json: <name>`. Root cause: packages/gen_package_json.ts:44-46 reduces over the externals with `if (!result.dependencies[key])`; when no layer has `dependencies`, `result.dependencies` is undefined and the read throws a TypeError before the named Error is thrown. Runs at fb03001e: (1) probe in a scratch directory with T-030.8 input (layer `{"name":"x"}`, `--external-dependencies q`, BAZEL_BINDIR=.) against bazel-bin/packages/gen-package-json-bin_/gen-package-json-bin: expected exit non-zero and stderr `Dependency does not appear to be installed in root package.json: q`; printed `exit=1`, stderr `TypeError: Cannot read properties of undefined (reading 'q')`, named error absent, out.json not written. (2) `scripts/bazel-ci test //tests/prd/release:gen_package_json.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results`: T-030.8 printed `KNOWN-FAILING E-017: known failure E-017: the generator exits non-zero with a TypeError ("Cannot read properties of undefined") instead of the named missing-dependency error`, the strict expected failure holding.
Resolution: T-030.8 [integration], PRD 2.4.1, fixed in c7823e68
Recurrence of: -

### E-018 The package manifests lack the postgres, postgresql, supabase and mysql keywords
Detected: 2026-11-26, release characterization suite, T-029.1 (packages/@sqlanvil/package.layer.json @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-28, "Confirm the class (form)"
Touches: FR-029
Evidence: Run: release characterization suite, 2026-11-26, T-029.1 (tests/prd/release/tarballs.spec.ts), bazel test //tests/prd/... at 9cabe4e4 plus the uncommitted PRD.
  Result: T-029.1 fail: CLI manifest keywords end at "dataops", missing postgres, postgresql, supabase, mysql.
  AC-029.1 (corrected by the owner, Q-19, 2026-11-25) requires keywords ending "dataops", "postgres", "postgresql", "supabase", "mysql" in all three manifests.
  The shared layer packages/@sqlanvil/package.layer.json still holds the upstream eight keywords.
Explanation: What was run: the suite test for this case, T-029.1, which reads the package.json inside each of the three built npm packages (cli, core and sample-extension); and a direct read of the keywords in those three built packages. What it printed: all three list the same eight keywords, sqlanvil, etl, data-pipeline, big-data, data-modelling, sql, bigquery, dataops, and stop there. The PRD (AC-029.1) says each of the three must list those eight followed by postgres, postgresql, supabase and mysql, so the npm listing names all four first-class warehouses. You corrected the AC to say this at adoption (Q-19, 2026-11-25), but the shared keyword list the three packages are built from was never updated, so it still holds the upstream eight. Why code bug: the PRD is right (it says what you chose) and the code is wrong (the shared list is stale). Not an invalid requirement, since you decided the four warehouse keywords belong there, and not a spec gap, since AC-029.1 gives the exact list. The other shared fields (homepage, repository, bugs, license, publishConfig) already match.
Diagnosis: AC-029.1: `The manifests of @sqlanvil/cli, @sqlanvil/core and @sqlanvil/sample-extension shall each have ... keywords ["sqlanvil", "etl", "data-pipeline", "big-data", "data-modelling", "sql", "bigquery", "dataops", "postgres", "postgresql", "supabase", "mysql"] ...` Root cause: the shared layer packages/@sqlanvil/package.layer.json (FR-029 Source, line 2) still holds the eight upstream keywords ending at `dataops`; every manifest is generated from it, so all three inherit the short list. Runs at 6d443747: (1) `scripts/bazel-ci test //tests/prd/release:tarballs.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results`: T-029.1 printed `KNOWN-FAILING E-018: known failure E-018: the manifests' keywords end at "dataops", without postgres, postgresql, supabase and mysql`, the strict expected failure holding. (2) `tar -xzOf bazel-bin/<pkg>/package.tar.gz package/package.json` for packages/@sqlanvil/cli, packages/@sqlanvil/core and packages/sample-extension: expected keywords ending `postgres, postgresql, supabase, mysql`; each printed `[sqlanvil, etl, data-pipeline, big-data, data-modelling, sql, bigquery, dataops]`.
Resolution: T-029.1 [integration], PRD 2.4.1, fixed in 5f91b5fa
Recurrence of: -

### E-019 release_github marks an older version's release as Latest
Detected: 2026-11-26, release characterization suite, T-038.9 (scripts/release_github:70 @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-28, "Confirm the class (form)"
Touches: FR-038
Evidence: Run: release characterization suite, 2026-11-26, T-038.9 (tests/prd/release/release_github.spec.ts), at 9cabe4e4.
  Result: T-038.9 fail: with VERSION=9.8.6 and version.bzl at 9.8.7, the stub gh recorded `release create v9.8.6 ... --latest` (11 arguments); AC-038.9 expects no --latest.
  scripts/release_github lines 70 and 72 pass --latest on every edit and create, whatever VERSION is.
  AC-038.9 (owner, Q-16, 2026-11-25): a release for a version other than SQLANVIL_VERSION leaves GitHub's Latest unchanged.
Explanation: I ran the release script twice for version 9.8.6 in a scratch copy of the repo, with version.bzl at 1.40.0, a fake GitHub command line that records what it is asked to do, and a local stand-in for origin. The first run created the 9.8.6 release and the second updated it, and both times the script asked GitHub to mark 9.8.6 as Latest. The PRD says a release for any version other than the one in version.bzl must leave Latest alone, so re-running the script to fix an old release's notes does not take Latest away from the current release. That is the rule you set on 2026-11-25 (Q-16). It is a code bug and not an invalid requirement because the PRD line is the behaviour you chose and the script ignores it: it asks for Latest on every create and edit, whatever the version.
Diagnosis: Root cause: scripts/release_github lines 75 and 77 (@c82d09c1) pass `--latest` to `gh release edit` and `gh release create` unconditionally; nothing compares VERSION with the SQLANVIL_VERSION of version.bzl. AC-038.9: `When VERSION is set to a version other than the SQLANVIL_VERSION of version.bzl, release_github shall create or edit the release as AC-038.4 and AC-038.5 say but without --latest, so the release GitHub marks Latest does not change.` Probe in a scratch clone at c82d09c1 (stub gh on PATH logging its arguments, release view exiting 1 then 0; origin a local bare repo; WHATS_NEW holding a 9.8.6 section): `VERSION=9.8.6 scripts/release_github`, run twice, version.bzl at 1.40.0. Expected: no gh call holds `--latest`. Printed: `gh release create v9.8.6 --repo SQLAnvil/sqlanvil --verify-tag --latest --title v9.8.6 — Older --notes-file ...` then `gh release edit v9.8.6 --repo SQLAnvil/sqlanvil --title v9.8.6 — Older --notes-file ... --latest`. The tester suite this session (integration level, at 3d50c489, same script) gave `T-038.9: known-failing E-019`.
Resolution: T-038.9 [integration], PRD 2.4.1, fixed in 4e27dcda4c75432d479c60d07907780c99de0712
Recurrence of: -

### E-020 regenerate_docs resolves the default COM_REPO against the working directory, not the repository root
Detected: 2026-11-26, release characterization suite, T-040.4 (scripts/regenerate_docs:18 @9cabe4e4)
Classification: code bug
Confirmed: 2026-11-26, "Yes"
Touches: FR-040
Evidence: Run: release characterization suite, 2026-11-26, T-040.4 (tests/prd/release/regenerate_docs.spec.ts), at 9cabe4e4.
  Result: T-040.4 fail: run from T/other with COM_REPO unset, the script found the site at T/other/sqlanvil-com (relative to the working directory) and went on to fail with "bazel-bin/protos/ts.d.ts missing"; AC-040.4 expects the site looked up at ../sqlanvil-com relative to the repository root.
  scripts/regenerate_docs line 18: COM_REPO="${COM_REPO:-../sqlanvil-com}" is resolved against the current directory.
  AC-040.4 (owner, Q-17, 2026-11-25).
Explanation: I ran the release suite's test for this case on the current code. It runs the docs-regeneration script from a folder outside the repository, with no site location given, and with a decoy sqlanvil-com folder placed next to that working folder instead of next to the repository. The script found the decoy, accepted it as the site, and went on to complain about missing Bazel outputs. The PRD says that with no site location given, the script looks for sqlanvil-com next to the repository, whatever folder it is run from, so here it should have stopped with its "site not found, clone the site repo" error. The PRD states the intended behaviour (you set it when answering Q-17) and the code does something else, so this is a code bug rather than a wrong or missing requirement.
Diagnosis: Root cause: `scripts/regenerate_docs` line 18, `COM_REPO="${COM_REPO:-../sqlanvil-com}"`, is a relative default resolved against the current directory; line 17 already computes `REPO_ROOT` but the default does not use it. AC-040.4: "When `COM_REPO` is unset, regenerate_docs shall look for the site at `../sqlanvil-com` relative to the repository root, whatever directory it is run from." Run (HEAD e522aa76, twice; the second with `--nocache_test_results`): `scripts/bazel-ci test //tests/prd/release:regenerate_docs.spec --test_tag_filters=integration --build_tests_only --test_output=all`. T-040.4 expects exit 1 and stdout containing `src/content/docs/docs/reference not found. Clone the site repo`; run from `T/other/sub` with `T/other/sqlanvil-com/src/content/docs/docs/reference` present and no `T/sqlanvil-com`, the script printed `bazel-bin/protos/ts.d.ts missing — run: bazel build //protos:ts //core:version` instead, and the strict expected failure reported `KNOWN-FAILING E-020: known failure E-020: with COM_REPO unset, regenerate_docs looks for the site at ../sqlanvil-com relative to the working directory`.
Resolution: T-040.4 [integration], PRD 2.3.0, fixed in b6bf0230979184b6f1de0ecc1e27e76751ad6f16
Recurrence of: -

### E-021 Deploy 20261130T224740Z-all failed at step 5
Detected: 2026-11-30, deploy run 20261130T224740Z-all, failed step 5
Classification: environment
Confirmed: 2026-12-01, "Confirm the class (form)"
Touches: FR-038
Explanation: What ran: the 1.41.0 release deploy, whose step 5 creates the GitHub release and then checks it. What it printed: the release was created (v1.41.0, and GitHub now reports it as the Latest release), but the step's check failed with gh's "Unknown JSON field: isLatest". What the PRD says should happen: the runbook in operations.md says step 5's check prints `true` once the new release is Latest. Why this class: the release script did what FR-038 says (the release exists and is Latest), so the code is right; the fault is in the runbook's own check, which asks gh for a field gh does not have and names the literal placeholder tag vX.Y.Z, which no release has (the deploy script runs the line as written). A wrong runbook is an environment entry, not a code bug and not a spec gap: the fix is a patch to operations.md step 5's Check, approved through /prd-toolkit:prd-change, so the next release checks Latest with a command that works.
Diagnosis: Deploy run 20261130T224740Z-all, step 5: Run `./scripts/release_github` exited 0 and printed `Done: https://github.com/SQLAnvil/sqlanvil/releases/tag/v1.41.0`; its Check `gh release view vX.Y.Z --repo SQLAnvil/sqlanvil --json isLatest --jq .isLatest` exited 1 with `Unknown JSON field: "isLatest"` (gh 2.106.0; the fields it lists hold no isLatest), where operations.md step 5 expects it to print `true`. Root cause: the Check in operations.md step 5 is wrong in two ways: (1) `gh release view --json` has no isLatest field; (2) it names the literal tag `vX.Y.Z`, which prd_deploy runs as written: `gh release view vX.Y.Z --repo SQLAnvil/sqlanvil --json tagName` printed `release not found` (exit 1). The release itself is right: `gh api repos/SQLAnvil/sqlanvil/releases/latest --jq .tag_name` printed `v1.41.0` (draft false, prerelease false), as FR-038 requires of release_github. Fix: a patch to operations.md step 5 Check, version-free (the Latest tag compared with SQLANVIL_VERSION in version.bzl, through gh api repos/SQLAnvil/sqlanvil/releases/latest), then the next release run proves it.
Resolution: -, PRD 3.0.2, run 20261210T023640Z-all
Recurrence of: -

### E-022 The lint workflow fails on main: 18 import-order errors in the release tests
Detected: 2026-12-02, user report (/prd-toolkit:prd-error), GitHub lint run 46879633995
Classification: standard
Confirmed: 2026-12-02, "Confirm the class (form)"
Evidence: GitHub workflow lint, run 46879633995, main at 8d361209, 2026-12-02: failure.
  Last green lint run on main: 9cabe4e4 (2026-11-25). First listed failure: e522aa76 (2026-11-26, adopt the release area).
  tests/prd/release/bundlers.spec.ts 9:1 error External import './helpers' must be declared before internal 'sa/...' imports local/ordered-imports
  tests/prd/release/script_repo.ts 10:1 error Import './helpers' is out of alphabetical order within its group local/ordered-imports
  tests/release/pages.spec.ts 8:1 error External import './docs_helpers' must be declared before internal 'sa/...' imports local/ordered-imports
  All 18 errors are local/ordered-imports: 13 in tests/prd/release/ (10 files), 5 in tests/release/ (5 files).
  18 problems (18 errors, 0 warnings)
Explanation: What was run: the repository's own lint check (eslint) on the release area's tests, once, at the commit GitHub failed on plus the ledger entry. What it printed: the same 18 errors as GitHub, all one rule: an import of a neighbouring helper file comes after an import of the project's own modules, or two imports are out of alphabetical order. The formatting check that lint runs next, which GitHub never reaches, passes. What the PRD says should happen: its standards registry lists this lint check for every TypeScript file, and the check is run on every push to main; its rules want those imports the other way round. The registry marks that row declined, which only means the PRD toolkit does not run it as its own CI job; the repository's lint workflow still does. Why this class: the tests' behaviour is not at issue and no requirement is broken, so it is not a code bug or an invalid requirement; the runner and the check both work, so it is not environment; files break a rule the registry points at, so it is standard. Nothing in the testing pages tells the test writer the import order, so a new suite can break it again. The owner chooses the side that changes: reorder the imports and state the order in the testing pages (recommended), or leave the tests as they are and exclude them from the lint check.
Diagnosis: Root cause: the release suites written from the PRD order their imports against the local eslint rule. prd.md section 5, row `**/*.ts`: "`scripts/bazel-ci run //:eslint -- '**/*.ts'` (run by `scripts/lint` ... locally and in the repository's own `lint` GitHub Actions workflow ...)", rules in "`eslint.config.js`, `eslint-rules/`", Decision `declined` (not a prd-toolkit CI job, E-009). eslint.config.js:67 sets `"local/ordered-imports": "error"`; eslint-rules/ordered-imports.js: "External imports must appear before internal imports, and imports within each group must be sorted alphabetically by path", relative imports counting as external. Run at b885b750: `scripts/bazel-ci run //:eslint -- 'tests/prd/release/*.ts' 'tests/release/*.ts'` expected no errors, printed `18 problems (18 errors, 0 warnings)`, exit 1, every one `local/ordered-imports`: 13 in 10 files of tests/prd/release/, 5 in 5 files of tests/release/. `scripts/bazel-ci run //:prettier -- --ignore-path .prettierignore --check '**/*.ts'` printed `All matched files use Prettier code style!`. First failing lint run e522aa76 (the release suites landed), last green 9cabe4e4. testing.md states no import order, so prd-tester, which reads only the PRD, could not know it. The files cite T-ids, so they are the tester's. Sides: reorder the imports and add the order to testing.md, or exclude the suites in eslint.config.js (as E-010 did for prettier in .prettierignore).
Resolution: -, PRD 2.4.4, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/46982542059
Recurrence of: -

### E-023 postgres.spec publish-tasks test crashes in resolveTarget: `quotePostgresIdentifier` called with an unset schema
Detected: 2026-12-04, failing test //tests/integration:postgres.spec (upstream 3.2.0 sync, #73)
Classification: code bug
Confirmed: 2026-12-04, "Confirm the class (form)"
Evidence: PG_HOST=127.0.0.1 ... bazel test //tests/integration:postgres.spec //tests/integration:supabase.spec //tests/integration:supabase_rls.spec --nocache_test_results (at fe0b1c0b, local Postgres+pgvector container)
  //tests/integration:postgres.spec FAILED in 2.9s
  @sqlanvil/integration/postgres > publish tasks > incremental pre and post ops, core version <= 1.4.8 FAILED
      TypeError: Cannot read properties of undefined (reading 'replace')
          at quotePostgresIdentifier (core/compilation_sql/index.ts:23:19)
          at Array.map (<anonymous>)
          at CompilationSql.resolveTarget (core/compilation_sql/index.ts:49:10)
          at PostgresExecutionSql.resolveTarget (cli/api/dbadapters/postgres_execution_sql.ts:46:32)
          at PostgresExecutionSql.dropIfExists (cli/api/dbadapters/postgres_execution_sql.ts:51:43)
          at PostgresExecutionSql.publishTasks (cli/api/dbadapters/postgres_execution_sql.ts:152:29)
          at Test.fn (tests/integration/postgres.spec.ts:562:31)
  Every other postgres.spec test passed.
Explanation: What was run: the Postgres integration spec, against a local Postgres container, twice (once with the Supabase specs, once alone). What it printed: one test, which checks that pre- and post-operations of an incremental table land first and last in the generated steps, crashed with a TypeError inside the code that quotes table names; the other 35 tests passed. What should happen: this test passed before the upstream 3.2.0 sync, and the sync commit that added name escaping (upstream #2520) says names without special characters produce the same SQL as before. That test builds a table with an empty schema on a project with no default schema, so the name has no schema at all; the old code wrote it as the text undefined, and BigQuery (upstream's own code) still does, but the new Postgres and MySQL quoting calls a string method on the missing value and crashes. Why code bug: the commit's own promise (same SQL as before) and the test are right, and the new quoting code is wrong. It is not a spec gap: no adopted area covers the compiler, so there is no PRD line to add. A real project cannot reach it, because compile refuses an action with no dataset, so only hand-built targets like this test hit it. The fix is in the quoting code: treat a missing part the way the old code and BigQuery do.
Diagnosis: Root cause: 5923d271 (upstream #2520 port) replaced the template strings in CompilationSql.resolveTarget (core/compilation_sql/index.ts) with quotePostgresIdentifier/quoteMysqlIdentifier, which call `part.replace(...)`; with `target.schema` empty and no `project.defaultSchema`, `schema` is undefined and quotePostgresIdentifier throws. Before (5923d271^): `"${schema}"."${name}"` printed `"undefined".""`; BigQuery's quoteIdentifierPath still takes one interpolated string, so it never throws. Account (code no adopted area covers; core/compilation_sql/** is area compiler, not started): the 5923d271 commit message, `Names without these characters produce the same SQL as before; no existing golden changes.`, and tests/integration/postgres.spec.ts:549 `publish tasks > incremental pre and post ops, core version <= 1.4.8`, which builds `target: { schema: "", name: "", database: "" }` with `new ExecutionSql({ warehouse: "postgres" }, "1.4.8")`. Runs at fe0b1c0b: (1) `bazel test //tests/integration:postgres.spec :supabase.spec :supabase_rls.spec --nocache_test_results` with PG_* env, expected postgres.spec PASSED, printed `TypeError: Cannot read properties of undefined (reading 'replace') at quotePostgresIdentifier (core/compilation_sql/index.ts:23:19)` via dropIfExists/publishTasks, postgres.spec FAILED, 35 others PASSED; (2) the same with postgres.spec alone, same TypeError, exit 3. The supabase.spec failure in run 1 (`relation "documents" already exists`) was parallel specs sharing schema sa_integration_test: supabase.spec alone passed, not this entry.
Resolution: fixed in 9d7440f44ffc14c324f2f3f3b17c965e4a59102a, red run //core/compilation_sql:resolve_target_missing_part_test [unit]
Recurrence of: -

### E-024 CI integration level fails T-043.3, T-031.3 and T-032.4: the runner has no root node_modules
Detected: 2026-12-09, failing CI run (prd-toolkit test-integration, PR #74)
Classification: environment
Confirmed: 2026-12-09, "Confirm the class (form)"
Touches: FR-031, FR-032, FR-043
URL: https://github.com/SQLAnvil/sqlanvil/actions/runs/48346180194/job/148493124327
Evidence: CI: prd-toolkit workflow, job test-integration, PR #74, run 48346180194 (2026-12-09)
  Command: scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all
  INFO: Build completed, 2 tests FAILED
  //tests/prd/release:bundlers.spec FAILED in 0.8s
  //tests/prd/release:node_version.spec FAILED in 1.3s
  T-043.3 v22_12_0: exit code: expected 1 to equal +0
    Error: Cannot find module 'yargs'
    Require stack: - /tmp/prd-release-mhe9I7/package/bundle.js
  T-031.3: [!] Error: Cannot find package '@rollup/plugin-commonjs' imported from /home/runner/work/sqlanvil/sqlanvil/packages/rollup.config.mjs
    expected stderr to include 'Must explicitly list import as an external: left-pad'
  T-032.4: packages/@sqlanvil/core/webpack.config.js error: expected 'Cannot find module 'webpack'' to equal 'BAZEL_BINDIR must be set'
    Require stack: - /home/runner/work/sqlanvil/sqlanvil/packages/@sqlanvil/core/webpack.config.js
  The other 16 integration targets passed. The same suite passes on the owner's machine, whose checkout has a root node_modules.
Explanation: What was run: the two failing CI test targets, in a fresh clone of the repository that has no installed npm packages at its root, the state a CI runner starts in. What it printed: the same three failures CI showed (`Cannot find package @rollup/plugin-commonjs`, `Cannot find module webpack`, `Cannot find module yargs`); after installing the packages with pnpm in that same clone, and changing nothing else, both targets passed. What the PRD says: the release tests deliberately read the bundler configs from the workspace root and link the root node_modules of the checkout into the CLI case, so they need that folder installed; but the list of what a CI runner needs (testing.md, Tools on the runner) names Bazel, Docker and a ~/.npmrc, and not an installed node_modules, so the generated CI never installs it. Why environment: the code and the tests agree with the PRD and pass where the packages are installed; what is wrong is the runner, which lacks a tool the tests need. It is not a code bug (no code changes fix it) and not a spec gap about behaviour (no requirement is missing); the fix, as for E-008, is a Runner setup line in testing.md and a regenerated workflow.
Diagnosis: Root cause: the CI runner has no root node_modules, which three release cases need by design. testing.md, Harness, Layout: `The owner's checkout, whose root node_modules an FR-043 case links into T, is the path written in <output base>/DO_NOT_BUILD_HERE; Bazel's execroot has no node_modules` and `A webpack configuration is loaded in a child Node process ... its working directory the workspace root`; T-031.3 runs rollup with `-c packages/rollup.config.mjs` from the workspace root, so its plugin imports resolve from the node_modules of the workspace root. testing.md, Harness, Tools on the runner names Bazelisk, Docker and ~/.npmrc only, and has no Runner setup bullet, so `.github/workflows/prd-toolkit.yml` (generated by prd hooks ci --github) runs checkout, setup-uv and the Levels command with no install. The tests were added 2026-11-26..12-03 (e522aa76..56338470), after the last prd-toolkit CI run (PR #71, 2026-11-25); PR #74 is the first CI run of them. Run 1, scratch clone of e40a2408 without node_modules: `scripts/bazel-ci test //tests/prd/release:bundlers.spec //tests/prd/release:node_version.spec --test_tag_filters=integration --build_tests_only --test_output=errors` expected `2 tests pass`, printed `Cannot find package '@rollup/plugin-commonjs' imported from .../repo/packages/rollup.config.mjs`, `Cannot find module 'webpack'`, `Error: Cannot find module 'yargs'` and `Executed 2 out of 2 tests: 2 fail locally.` (exit 3). Run 2, same clone after `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile` (pnpm 9.7.1 from packageManager; no tracked file changed): the same command printed `Executed 2 out of 2 tests: 2 tests pass.` (exit 0).
Resolution: -, PRD 3.0.2, CI run https://github.com/SQLAnvil/sqlanvil/actions/runs/48456193073
Recurrence of: -

### E-025 postgres.spec byteLimit query-limit cases return 3 rows, not 2, after object-sizeof 3 (upstream #2579)
Detected: 2026-12-21, failing test //tests/integration:postgres.spec (query limits work)
Classification: code bug
Confirmed: 2026-12-21, "E-025 new way, tune the test"
Evidence: bazel test //tests/integration:postgres.spec (local Docker Postgres, after the upstream 3.3.0 sync commits on main for #78):
  @sqlanvil/integration/postgres > query limits work > with options={"interactive":true,"byteLimit":50}  FAILED
  @sqlanvil/integration/postgres > query limits work > with options={"interactive":false,"byteLimit":50}  FAILED
  AssertionError: expected [ { '?column?': 1 }, …(2) ] to deeply equal [ Array(2) ]
  postgres.spec: 34 PASSED, 2 FAILED; supabase.spec and supabase_rls.spec pass.
Explanation: What was run: the Postgres integration test that asks a query for 5 one-number rows with a 50-byte result limit, twice. What it printed: both times it got 3 rows back where the test expects 2. Why: the result limit adds up an estimate of each row's size, and today's upgrade of the size-estimating library (object-sizeof 1.6.3 to 3.0.1, from the upstream Dataform sync) estimates the same row smaller, 16 bytes instead of 24, so a third row now fits under 50. No PRD line covers how a byte limit is measured: the PRD only says the limit is passed through to the warehouse adapter, and this code lies outside both adopted areas, so the account is the test itself, which says a 50-byte limit returns the first 2 rows. The BigQuery version of the same test (a 30-byte limit) still returns 2 rows under the new library, which is why upstream's own tests stayed green. Which side is wrong turns on what you want: do you want byte limits measured the new way (the library's smaller, more accurate estimate, so the same limit lets somewhat more rows through), or the old way? The first makes the Postgres test's 50-byte figure the faulty code, fixed by tuning that test; the second makes the library upgrade the faulty code, fixed by going back to object-sizeof 1.6.3 for this sync. Either way it is a code bug in code no PRD area covers, fixed with a failing test first.
Diagnosis: Runs: `PG_HOST=127.0.0.1 PG_PORT=5432 PG_USER=postgres PG_PASSWORD=password PG_DATABASE=postgres scripts/bazel-ci test //tests/integration:postgres.spec --test_env=PG_HOST --test_env=PG_PORT --test_env=PG_USER --test_env=PG_PASSWORD --test_env=PG_DATABASE --test_output=errors --nocache_test_results`, twice on main after the #2579 port (593021c0): expected 2 rows, printed `AssertionError: expected [ { '?column?': 1 }, …(2) ] to deeply equal [ Array(2) ]` for both byteLimit:50 cases (interactive true and false); the 34 other cases pass. Probe in a scratch npm folder outside the repo: `node -e` sizing the rows prints `v1 {"?column?":1} 24`, `v3 {"?column?":1} 16`, `v1 {"f0_":1} 14`, `v3 {"f0_":1} 11`. Root cause: `LimitedResultSet.push` in cli/api/utils/results.ts sums `sizeof(row)` and stops at `currentBytes >= byteLimit`; under 3.0.1 the running total is 16, 32, 48, 64, so the 4th row is the first refused and 3 come back (1.6.3: 24, 48, 72, so 2). BigQuery rows `{f0_}` give 11, 22, 33 under 3.0.1, so tests/integration/bigquery.spec.ts's byteLimit:30 case still returns 2 rows. The account (no AC covers byte measurement; AC-023.1 only passes byteLimit through): tests/integration/postgres.spec.ts:308-333, `query limits work`, which expects `[{"?column?": 1}, {"?column?": 2}]` for `{ byteLimit: 50 }`. Faulty code, by the owner's answer: the test's 50-byte threshold (tests/integration/postgres.spec.ts:319-320), or the root package.json object-sizeof ^3.0.1 from the #2579 port. Neither path lies under an adopted Boundary (artifacts, release).
Resolution: fixed in 0783912164c3633c40c78fc8b18dc8b6373b7667, red run //tests/integration:postgres.spec [warehouse]
Recurrence of: -

### E-026 T-027.2 fails: the CLI manifest lost typeid-js, dropped by the upstream #2579 port without a PRD change
Detected: 2026-12-21, failing test T-027.2
Classification: invalid requirement
Confirmed: 2026-12-21, "E-026 drop typeid-js"
Touches: FR-027
Evidence: scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all (main, after the upstream 3.3.0 sync commits for #78):
  //tests/prd/release:tarballs.spec  FAILED
  release tarballs > @prd T-027.2 the CLI manifest's dependencies are the 25 externals at the root ranges  FAILED
  AssertionError: expected [ '@duckdb/node-api', …(23) ] to deeply equal [ '@duckdb/node-api', …(24) ]
  Executed 18 out of 18 tests: 17 tests pass and 1 fails locally.
Explanation: What was run: the release-area characterization test for the published CLI package's dependency list, twice (once in the full integration level, once on its own). What it printed: both times the package listed 24 dependencies where the test expects 25; the missing one is typeid-js. Why: porting upstream Dataform #2579 this session, I replaced the one use of typeid-js (making random placeholder ids while formatting SQLX) with Node's built-in crypto.randomUUID and dropped typeid-js from the CLI package, as upstream did. That is a change to what the published package contains, and I made it without changing the PRD first. The PRD line, AC-027.2, still names typeid-js among exactly 25 dependency keys. A neighbouring line, AC-027.4, says the list must be exactly the packages the bundles load, and that test passes: the bundle no longer loads typeid-js, so the code is self-consistent and only AC-027.2's list is stale. Which side is wrong turns on what you want: do you want the CLI package to keep depending on typeid-js, as AC-027.2 says, or to drop it, as upstream did? The first makes this a code bug, fixed in the code by undoing the typeid-js part of the #2579 port (the rest of #2579 stays). The second makes it an invalid requirement, fixed in the PRD: a /prd-toolkit:prd-change revising AC-027.2 to the 24 keys, then a --fixes build. I recommend the second: typeid-js was only used for those placeholder ids, and dropping it is the point of the upstream change.
Diagnosis: Runs: `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` (17 of 18 targets pass) and `scripts/bazel-ci test //tests/prd/release:tarballs.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results`, on main after 593021c0: expected 25 keys, printed `release tarballs > @prd T-027.2 the CLI manifest's dependencies are the 25 externals at the root ranges FAILED` with `AssertionError: expected [ '@duckdb/node-api', …(23) ] to deeply equal [ '@duckdb/node-api', …(24) ]`; T-027.1, T-027.3 and T-027.4 pass. Root cause: commit 593021c0 (upstream 3.3.0, #2579) removed `"typeid-js"` from `externals` in packages/@sqlanvil/cli/BUILD (the pkg_json that writes the manifest), removed it from the root package.json, and changed sqlx/format.ts generatePlaceholderId to `randomUUID()`; its commit message said `Refs: none (no behaviour change)`, which was wrong for an adopted area. AC-027.2 quoted: `The CLI manifest shall have dependencies with exactly the keys … tmp, typeid-js, untildify and yargs, each with the version range that the repository's root package.json gives it under dependencies.` AC-027.4 (passes): `The CLI manifest's dependency names shall be exactly the external packages that bundle.js and worker_bundle.js load by a literal require(...)`. packages/@sqlanvil/cli/BUILD is under the release Boundary `packages/**`.
Resolution: T-027.2 [integration], PRD 4.0.0, fixed in 1ab628d86011c1bc39496d8efce636ea57bfda58
Recurrence of: -

### E-027 The README's "Selecting actions" table omits --filter
Detected: 2026-12-22, adoption extract of cli (cli/common_options.ts:133 @c41031e8)
Classification: unclassified
Touches: FR-053, FR-064
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-053.2: the section "## Selecting actions" of cli/README.md does not contain --filter
Diagnosis: read from the code, and shown by the suite: the hand-written "Selecting actions" section of cli/README.md says run, validate and compile share four selection flags and that --include-deps and --include-dependents need --actions or --tags. The code has a fifth flag, --filter, on all three commands (cli/common_options.ts:87), and requireSelection accepts --filter too (cli/common_options.ts:133); the flags' own help text says "Requires --actions, --tags or --filter.". Commit 66c58c28, which added --filter, regenerated only the README's generated blocks.
Resolution: open, intended: the README documents the --filter flag (owner, 2026-12-23)
Recurrence of: -

### E-028 An explicit --credentials .df-credentials.json loses to the environment's credentials file
Detected: 2026-12-22, adoption extract of cli (cli/common_options.ts:237 @c41031e8)
Classification: unclassified
Touches: FR-057
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-057.4: "Missing credentials JSON file; not found at path '…/creds/missing.json'." where the file named by --credentials exists
Diagnosis: read from the code, and shown by the suite: credentialsPathWithEnvironment passes the --credentials value, which defaults to `.df-credentials.json`, to resolveCredentials, which treats a value equal to the default as "not given" (cli/api/commands/environments.ts:61). So `--environment prod --credentials .df-credentials.json` reads the environment's file. The flag's help (cli/common_options.ts:169) and the README's "Other shared flags" table both say an explicit --credentials beats the environment's credentials:.
Resolution: open, intended: any --credentials given on the command line beats the environment's file, even when its value is .df-credentials.json (owner, 2026-12-23)
Recurrence of: -

### E-029 Credentials are read from the project directory, where an owner note says the current directory
Detected: 2026-12-22, adoption extract of cli (cli/common_options.ts:211 @c41031e8)
Classification: not a defect
Touches: FR-057
Diagnosis: read from the code, not reproduced: getCredentialsPath resolves the credentials path against the project directory (cli/common_options.ts:211), so `sqlanvil run some/dir` reads some/dir/.df-credentials.json. The --credentials help and the README say the same. memory note project_sqlanvil_mailing_list_bq_secondary.md (2026-10-12) says SQLAnvil takes the file from the current working directory. The two agree only when the project directory is the current one.
Resolution: not a defect: credentials paths are resolved against the project directory, as the --credentials help and the README say; the memory note is out of date (confirmed by Ivan Histand, 2026-12-23)
Recurrence of: -

### E-030 The "Could not find NPM dependencies" hint can no longer appear
Detected: 2026-12-22, adoption extract of cli (cli/index.ts:22 @c41031e8)
Classification: unclassified
Touches: FR-047
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-047.2: stderr holds "Compilation errors:" and "Cannot find module 'sqlanvil-no-such-package'", not the hint
Diagnosis: read from the code, and shown by the suite: the fail handler prints "Could not find NPM dependencies. Have you run 'sqlanvil install'?" only for an error named VMError whose message contains "Cannot find module" (cli/index.ts:22). That name came from vm2. Since commit e979a574 the project compiles in node:vm, and its resolver throws a plain Error with code MODULE_NOT_FOUND (common/vm/module_resolver.ts:258), so the branch can't be reached. A missing package now prints the generic "sqlanvil encountered an error: Cannot find module …". cli/README.md's install section still says to run install "If compilation fails with `Could not find NPM dependencies`".
Resolution: open, intended: when project code needs an npm package that isn't installed, print "Could not find NPM dependencies. Have you run 'sqlanvil install'?"; a missing relative file keeps the generic error (owner, 2026-12-23)
Recurrence of: -

### E-031 Quiet compile errors never fall back to the error's stack
Detected: 2026-12-22, adoption extract of cli (cli/console.ts:298 @c41031e8)
Classification: unclassified
Touches: FR-059, FR-065
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-059.4: stderr holds "  definitions/boom.js: boom 059 " and "  definitions/empty.js:  ", with no stack
Diagnosis: read from the code, and shown by the suite: in quiet mode the error text is `compileError.message + " " + formatStackTraceForQuietCompilation(compileError) || compileError.stack`. The `+` binds tighter than `||`, and the left side always holds at least " ", so the `|| compileError.stack` fallback never runs. An error with no message prints "undefined " and no stack, and any error other than "Unexpected identifier" prints its message with a trailing space and no location. The non-quiet branch beside it (`compileError.stack || compileError.message`) shows a fallback was meant.
Resolution: open, intended: with --quiet, an error prints its message with no trailing space, or its stack when it has no message; "Unexpected identifier" errors keep their first three stack lines (owner, 2026-12-23)
Recurrence of: -

### E-032 The test-input echo prints password answers unmasked
Detected: 2026-12-22, adoption extract of cli (cli/console.ts:99 @c41031e8)
Classification: code bug
Confirmed: 2026-12-24, "Confirm the class (form)"
Touches: FR-087, FR-089
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-087.3: stdout holds the synthetic password answer
Explanation: I ran the interactive project setup (`init --interactive`) with its answers supplied through the DATAFORM_CLI_TEST_INPUTS setting, including a made-up password. It printed the password in full on one line, then the same question with the password masked as ******** on the next. The PRD says a password prompt answered this way prints the question followed by ********, "never the password answer itself". This is a code bug because the PRD already says what should happen and the code does something else; it would be an invalid requirement only if printing the password were what you wanted, and a spec gap only if the PRD said nothing about it.
Diagnosis: reproduced on a3f9f10a. AC-087.1 says the CLI shall "print `<prompt> <answer>` for an ordinary prompt and `<prompt> ********` for a password prompt, never the password answer itself." Probe: `node bazel-bin/packages/@sqlanvil/cli/bundle.js init <dir> --interactive`, stdin not a terminal, a synthetic password in DATAFORM_CLI_TEST_INPUTS; expected only `Password? (leave empty to fill in later) ********`; printed `[TEST_INPUT for "Password? (leave empty to fill in later)"]: "synthetic-pw-e032"` and then `Password? (leave empty to fill in later) ********`, exit 0. Test: `scripts/bazel-ci test //tests/prd/cli:init.spec --test_tag_filters=integration --build_tests_only --test_output=all --nocache_test_results`; T-087.3 is a strict known failure and passed, so it saw its symptom. Root cause: getTestInput (cli/console.ts:99) prints every answer unmasked, and interactivePasswordQuestion (cli/console.ts:128) calls it before it prints the masked line (cli/console.ts:129). Both password prompts of init --interactive go through it (cli/interactive_init.ts:142 and :166). A password typed at a terminal does not reach getTestInput (read from the code, not run).
Resolution: T-087.3 [integration], PRD 5.1.0, fixed in bb56e3d9f1c070fc4b6fa39ec009fabba04df643
Recurrence of: -

### E-033 getTestInput reports its own errors as JSON parse failures
Detected: 2026-12-22, adoption extract of cli (cli/console.ts:109 @c41031e8)
Classification: code bug
Confirmed: 2026-12-24, "yes, code bug, fix E-033 and close both"
Touches: FR-087
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-087.2: the missing-answer error holds "Failed to parse"
  T-087.4: for the input [], line 1 of stderr holds "Failed to parse DATAFORM_CLI_TEST_INPUTS" twice
Explanation: I ran the interactive project setup (`init --interactive`) twice with bad answers in the DATAFORM_CLI_TEST_INPUTS setting: once with an empty set of answers, and once with a list where a set of named answers belongs. The first printed "Failed to parse DATAFORM_CLI_TEST_INPUTS: [MISSING TEST_INPUT for ...]", as if the setting were unreadable, when only an answer was missing. The second printed "Failed to parse DATAFORM_CLI_TEST_INPUTS: " twice in a row. The PRD says a missing answer is reported "with no `Failed to parse` prefix", and that a value that is not a JSON object is reported with a message that "holds that prefix once". This is a code bug because the PRD already says what both messages should be and the code prints something else; it would be an invalid requirement only if you wanted the messages as they are now, and a spec gap only if the PRD said nothing about them.
Diagnosis: reproduced on e16b9c31. AC-087.2 says "If the object has no key for a prompt, the CLI shall fail with the error `[MISSING TEST_INPUT for "<prompt>"]`, with no `Failed to parse` prefix, and exit with code 1." AC-087.3 says "If DATAFORM_CLI_TEST_INPUTS does not hold a JSON object, the CLI shall fail with an error that starts with `Failed to parse DATAFORM_CLI_TEST_INPUTS: ` and holds that prefix once, and exit with code 1." Probe: `node bazel-bin/packages/@sqlanvil/cli/bundle.js init <dir> --interactive`, stdin not a terminal. With DATAFORM_CLI_TEST_INPUTS `{}`, expected `sqlanvil encountered an error: [MISSING TEST_INPUT for "Start a fresh project, ..."]`; printed `sqlanvil encountered an error: Failed to parse DATAFORM_CLI_TEST_INPUTS: [MISSING TEST_INPUT for "Start a fresh project, ..."]`. With `[]`, expected the prefix once; printed `Failed to parse DATAFORM_CLI_TEST_INPUTS: Failed to parse DATAFORM_CLI_TEST_INPUTS: Expected a JSON object, but got object.` With `not json` the prefix is printed once, as AC-087.3 says. Tests: T-087.2 and T-087.4 are strict known failures and saw their symptoms in the integration level on 689216d2. Root cause: the try block in getTestInput (cli/console.ts:90) throws both errors itself, and its own catch (cli/console.ts:110), meant for JSON.parse failures, wraps them in the `Failed to parse` prefix.
Resolution: T-087.2 [integration], PRD 5.1.0, fixed in 56f9e54f4984a999048016b95824cf5fddf75f7e
Recurrence of: -

### E-034 run --build-only fails on a project with an export, import, extract or script
Detected: 2026-12-22, adoption extract of cli (cli/console.ts:332 @c41031e8)
Classification: unclassified
Touches: FR-077
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/integration/... //tests/api/... //tests/warehouse/... //cli/... --test_tag_filters=integration --build_tests_only --test_env=HOME --test_env=PATH` @c41031e8
  T-077.4: exit code 1, stderr "sqlanvil encountered an error: Unrecognized action type: export"
Diagnosis: read from the code, and shown by the suite: without --json, printExecutionGraph throws `Unrecognized action type: <type>` for any action that is not a table, assertion or operation (cli/console.ts:332). build() puts exports, imports, extracts and scripts into the same action list (cli/api/commands/build.ts:71), so --build-only ends with that error and exit code 1 as soon as one is selected. --build-only is documented as showing what would run, and with --json the same graph prints.
Resolution: open, intended: --build-only lists every selected action, exports, imports, extracts and scripts included, each type under its own count line, and exits 0 (owner, 2026-12-23)
Recurrence of: -

### E-035 run prints no result line for exports, imports, extracts and scripts
Detected: 2026-12-22, adoption extract of cli (cli/console.ts:395 @c41031e8)
Classification: unclassified
Touches: FR-071
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/integration/... //tests/api/... //tests/warehouse/... //cli/... --test_tag_filters=integration --build_tests_only --test_env=HOME --test_env=PATH` @c41031e8
  T-071.5 (rerun by hand with the output directory present): exit code 0, and no line names the export, the import or the script
  T-071.6: stderr holds "postgres import error: …" and "script error: Script exited with code 3.", and no line names either action
  T-071.7: nothing is printed for the skipped export
  T-071.8: nothing is printed for the disabled export
Diagnosis: read from the code, and shown by the suite: printExecutedAction has a line for tables, assertions and operations only (cli/console.ts:395). A successful export, import, extract or script matches no inner case, falls through into the FAILED branch and prints nothing; a failed one prints its SQL and error message with no line naming the action; a skipped or disabled one prints nothing. The function comment says it prints each finished action once (cli/commands/run_command.ts:200).
Resolution: open, intended: exports, imports, extracts and scripts each print a result line naming the action when they succeed, fail, are skipped or are disabled, worded like operations (owner, 2026-12-23)
Recurrence of: -

### E-036 compile --json writes the "Artifacts skipped" warning into its JSON output
Detected: 2026-12-22, adoption extract of cli (cli/commands/compile_command.ts:221 @c41031e8)
Classification: unclassified
Touches: FR-060, FR-061, FR-062, FR-066
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-066.4: with --json, stdout ends "Artifacts skipped: ENOTDIR: not a directory, mkdir …" after the JSON, and stderr is empty
Diagnosis: read from the code, and shown by the suite: compile always passes print as the warn callback (cli/commands/compile_command.ts:221), so when the catalog cannot be written, "Artifacts skipped: ..." follows the JSON, dot or Mermaid document on stdout and the output no longer parses. run sends the same warning to stderr when --json is set (cli/commands/run_command.ts:596) to keep stdout one JSON document.
Resolution: open, intended: with --json, --dot or --mermaid, the "Artifacts skipped" warning goes to stderr, so stdout holds only the document (owner, 2026-12-23)
Recurrence of: -

### E-037 format prints the per-file errors on stdout under a header on stderr
Detected: 2026-12-22, adoption extract of cli (cli/console.ts:572 @c41031e8)
Classification: unclassified
Touches: FR-094, FR-096, FR-049
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-094.4: stdout holds "  definitions/dangling.sqlx: ENOENT: no such file or directory, …"
  T-096.1, T-096.2: stdout holds "Refusing to format file outside project directory: …"
Diagnosis: read from the code, and shown by the suite: printFormatFilesResult prints "Errors encountered during formatting:" on stderr but each `<file>: <message>` line with writeStdOut (cli/console.ts:572). The branch above it, for files that need formatting, writes both its header and its file lines to stderr.
Resolution: open, intended: the per-file error lines go to stderr, with their header (owner, 2026-12-23)
Recurrence of: -

### E-038 --execution-timeout does not count compilation time
Detected: 2026-12-22, adoption extract of cli (cli/commands/run_command.ts:234 @c41031e8)
Classification: unclassified
Touches: FR-081
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/integration/... //tests/api/... //tests/warehouse/... //cli/... --test_tag_filters=integration --build_tests_only --test_env=HOME --test_env=PATH` @c41031e8
  T-081.3: with a 6 s compile and --execution-timeout 3s, exit code 0 and "Table created:  <schema>.t1 [table]"
Diagnosis: read from the code, and shown by the suite: the flag help says it is a deadline for the entire run, "compilation plus every action" (cli/commands/run_command.ts:236). The value is only passed to build() after compile has finished (cli/commands/run_command.ts:447), and the timer starts when the runner starts executing (cli/api/commands/run.ts:288). Time spent compiling, reading the warehouse state and running --run-tests is not counted.
Resolution: open, intended: the deadline starts when the command starts, and counts compilation, reading warehouse state, --run-tests and every action, as the 1.32.0 release notes promise (owner, 2026-12-23)
Recurrence of: -

### E-039 Number prompts accept text after the digits
Detected: 2026-12-22, adoption extract of cli (cli/interactive_init.ts:122 @c41031e8)
Classification: unclassified
Touches: FR-089
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-089.6: the port answer "5432x" is accepted and init exits 0
Diagnosis: read from the code, and shown by the suite: askInt uses parseInt and rejects only NaN (cli/interactive_init.ts:122), so an answer such as "5432x" is taken as 5432, although the message for a rejected answer says "Entered value must be an integer.".
Resolution: open, intended: a number prompt accepts only a whole number; "5432x" is rejected and asked again (owner, 2026-12-23)
Recurrence of: -

### E-040 compile does not count or list exports, imports, extracts and scripts
Detected: 2026-12-23, characterization suite of cli (T-058.3)
Classification: unclassified
Touches: FR-058
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-058.3: "Compiled 1 action(s)." and only "1 dataset(s):" for a project with a table, an export, an import and a script
Diagnosis: read from the code, and shown by the suite: printCompiledGraph adds up tables, assertions and operations only (cli/console.ts:229), and prints a list for those three kinds alone. sqlanvil run also executes exports, imports, extracts and scripts, so the summary leaves out actions that will run.
Resolution: open, intended: compile counts and lists every action run would execute, exports, imports, extracts and scripts included, and not declarations (owner, 2026-12-23)
Recurrence of: -

### E-041 init --iceberg asks forever when no answer is valid
Detected: 2026-12-23, characterization suite of cli (T-086.4)
Classification: unclassified
Touches: FR-086
Evidence: characterization suite of cli, 2026-12-23, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @c41031e8
  T-086.4: init was still asking for the bucket name when the test stopped it after 10 s; no exit code
Diagnosis: read from the code, and shown by the suite: each of the four questions of promptForIcebergConfig sits in a `while (true)` loop (cli/util.ts:74, 90, 106, 122) that ends only on a valid answer. With DATAFORM_CLI_TEST_INPUTS the same invalid answer comes back every time, so init never ends.
Resolution: open, intended: after 20 invalid answers to one Iceberg question, init fails with `No valid answer provided for: <prompt>` and exits 1 (owner, 2026-12-23)
Recurrence of: -

### E-042 format --check says "Successfully formatted" for files it did not touch
Detected: 2026-12-23, characterization suite of cli (T-095.3)
Classification: unclassified
Touches: FR-095
Evidence: run by hand, 2026-12-23, `sqlanvil format <project> --check` @c41031e8, on a project with two files already formatted and two not
  stdout: "Successfully formatted:" followed by the two files already formatted; no file was changed
Diagnosis: read from the code, and shown by the run above: printFormatFilesResult prints one heading, "Successfully formatted:", for every file that neither failed nor needs formatting (cli/console.ts:560), and does not know that --check wrote nothing.
Resolution: open, intended: with --check, files that are already formatted are listed under "Already formatted:" (owner, 2026-12-23)
Recurrence of: -

### E-043 A double quote in a name breaks out of the quoted identifier
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres.ts:296 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-25, "Yes I confirm"
Touches: FR-112, FR-115, FR-116, FR-117, FR-118, FR-119, FR-123, FR-124, FR-125, FR-129, FR-131, FR-132
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a and the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-112.4: createSchema is rejected with `syntax error at or near "q"`
  T-115.4: deleteTable is rejected with `syntax error at or near "b"`
  T-116.7: setMetadata is rejected with `syntax error at or near "b"`
  T-117.3: the statement of the indexed table holds `tablespace "d"k"`
Explanation: I ran `sqlanvil run` on PostgreSQL 15 with a double quote in one name at a time: a schema, a column that is indexed, a unique key, a partition column, a described column, a column of an append and of an upsert, a Supabase owner role and a vector column. I also ran `validate`, and changed a table with such a name into a view. Every one of them stopped with a PostgreSQL syntax error. Only the plain build of a table named that way worked. The PRD says such a name is written with its double quote doubled, so the object gets exactly that name. This is a code bug and not an invalid requirement, because the PRD already says what you asked for and the code does not do it.
Diagnosis: names are put between double quotes without doubling an embedded `"`, while `quotePostgresIdentifier` (core/compilation_sql/index.ts:25) does double it and is used for targets and index names only. The places at d21a983f: deleteTable (cli/api/dbadapters/postgres.ts:296), createSchema (311) and setMetadata (336, 352); in postgres_execution_sql.ts createSchemaSql and dropSchemaCascadeSql (113, 117), tablespace (348, 445), unique key (360, 558), index columns and `include` (378, 381), partition and sub-partition columns (441, 491), insert and upsert columns (544, 565, 568); in supabase_execution_sql.ts the owner role (37) and the vector column (73). AC-117.3: "Where a schema, table, column, index, partition, tablespace or owner-role name holds a double quote, the generator shall double it everywhere it writes that name between double quotes." AC-112.4, AC-115.4 and AC-116.7 say the same for the schema, the drop and the comments. Runs on PostgreSQL 15, CLI and core built from 154296c2, 2026-12-25, `sqlanvil run .`: schema `s"q` printed `syntax error at or near "q"`, expected a created schema; an index on `c"1` printed `syntax error at or near "1"` at `using btree ("c"1")`, expected `("c""1")`; the unique key, partition column, comment, append, upsert, owner role `r"1` and vector column `e"1` failed the same way; a table `a"b` turned into a view printed `syntax error at or near "b"` at `drop table if exists "qtable"."a"b" cascade`; `sqlanvil validate .` on `s"q` printed `syntax error at or near "q_sqlanvil_validate_1798221300307"`. Tablespace: T-117.3 printed `known-failing E-043: create table "my_db"."public"."t__sa_new" tablespace "d"k" as select 1 as id`.
Resolution: open, intended: every `"` inside a name is doubled wherever the name is written into SQL (owner, 2026-12-24)
Recurrence of: -

### E-044 A bigint above 2^53 loses its last digits
Detected: 2026-12-24, adoption extract of postgres (cli/api/utils/postgres.ts:14 @a3f9f10a)
Classification: unclassified
Touches: FR-110
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-110.2: hi is the number 9007199254740992
Diagnosis: read from the code, and shown by the suite: every int8 value is parsed with `Number`, so a value outside ±9007199254740991 is rounded without an error. The `TODO` on line 13 says this truncates large values and that the parser should change to Long.
Resolution: open, intended: a bigint outside the safe range is returned as a string with its exact digits; inside it, still a number (owner, 2026-12-24)
Recurrence of: -

### E-045 The type map spells timestamptz as TIMESTAMPZ
Detected: 2026-12-24, adoption extract of postgres (cli/api/utils/postgres.ts:204 @a3f9f10a)
Classification: unclassified
Touches: FR-113
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-113.6: the three calls return 0, 0 and 8, not 8, 8 and 8
Diagnosis: read from the code, and shown by the suite: convertFieldType maps `TIMESTAMPZ`, which is no Postgres type name; `timestamptz` falls to UNKNOWN. The list holds the short aliases of the other types (FLOAT8, INT4, BOOL, BPCHAR), so a missing T is the likely cause. Both catalog queries of the adapter return the long name `timestamp with time zone`, which is mapped, so no caller shows the fault today.
Resolution: open, intended: `timestamptz` maps the same as `timestamp with time zone` (owner, 2026-12-24)
Recurrence of: -

### E-046 verifyServiceRolePermissions is true for any user
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/supabase.ts:48 @a3f9f10a)
Classification: unclassified
Touches: FR-133
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-133.1: the value is `function`
Diagnosis: read from the code, and shown by the suite: the method returns true whenever `select current_user` returns a name, so every login passes. Its name says it verifies service-role permissions. Nothing in the repository calls it, so no requirement was written for it.
Resolution: open, intended: the method is removed; nothing calls it (owner, 2026-12-24)
Recurrence of: -

### E-047 postgres.partition is ignored on an incremental table
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres_execution_sql.ts:157 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-24, "Yes confirmed"
Touches: FR-123
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-123.3: the full build is a plain `create table "my_db"."public"."t" as` with no partition
  T-123.4: compile with a uniqueKey that lacks the partition column exits 0
Explanation: I ran the suite on the current main and three small projects on a new PostgreSQL 15. Each project has an incremental table with a `postgres.partition` setting. Every run printed `Compiled successfully.` and `Table created`, and the database then held one ordinary table: no partitioned parent, no partitions and no message. One of the three also has a `uniqueKey` that lacks the partition column, which PostgreSQL cannot enforce on a partitioned table, and it compiled all the same. The PRD says that the full build of such a table makes a partitioned table (AC-123.3), and that a `uniqueKey` that lacks a partition column fails compilation with an error that names the column (AC-123.4). The PRD states both rules and the code does neither, so this is a code bug, and not a spec gap (the PRD is not silent) or an invalid requirement (the rules are the ones the owner gave on 2026-12-24).
Diagnosis: reproduced on 5016eee8. The full build of an incremental table calls `createTable`, which never reads `postgres.partition`; only the branch for plain tables chooses `createPartitionedTable` (`publishTasks` in cli/api/dbadapters/postgres_execution_sql.ts). No compile check compares `uniqueKey` with the partition columns (core/actions/incremental_table.ts, core/utils.ts `normalizePostgresOptions`). Runs: (1) `scripts/bazel-ci test //tests/prd/postgres/... --test_tag_filters=integration`: T-123.3 expected `create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" including defaults) partition by range ("id")` and printed `create table "my_db"."public"."t__sa_new" as select 1 as id`; T-123.4 expected exit 1 and printed `compile with a uniqueKey that lacks the partition column exits 0`. (2) `sqlanvil run` on PostgreSQL 15 with 3 projects (no uniqueKey, a uniqueKey that lacks the partition column, a complete uniqueKey): exit 0 each time, and pg_class held 1 plain table `t` in each schema, with no partitions. AC-123.3: "Where `postgres.partition` names at least 1 column, the generator shall build the incremental table in full as FR-119 builds a partitioned table." AC-123.4: "If an incremental table has both `uniqueKey` and `postgres.partition`, and `uniqueKey` lacks a partition or sub-partition column, compilation shall fail with an error that names that column."
Resolution: T-123.6 [integration], PRD 6.1.1, fixed in ed8e796f
Recurrence of: -

### E-048 unlogged is ignored on a partitioned table
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres_execution_sql.ts:336 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-24, "Yes confirmed"
Touches: FR-119
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-119.7: the leaf partition t__p0__us is made with `create table` and not `create unlogged table`
Explanation: I ran the suite on the current main and one small project on a new PostgreSQL 15: a table with `unlogged: true`, two partitions and a sub-partition. The run printed `Table created`, and the database then listed every partition as logged, with no message that the setting had no effect. An unlogged table is faster to write and is emptied after a crash; the setting asks for that trade. The PRD says that every partition that holds rows is created unlogged, and the partitioned parents, which hold no rows, are plain (AC-119.7). The PRD states the rule and the code does not follow it, so this is a code bug, and not a spec gap (the PRD is not silent) or an invalid requirement (the rule is the one the owner gave on 2026-12-24).
Diagnosis: reproduced on 5016eee8. `createPartitionedTable` and `createChildPartitions` in cli/api/dbadapters/postgres_execution_sql.ts write plain `create table` for the parent and every child and never read `postgres.unlogged`; only `createTable`, for an unpartitioned table, does. Runs: (1) `scripts/bazel-ci test //tests/prd/postgres/... --test_tag_filters=integration`: T-119.7 expected `create unlogged table "my_db"."public"."t__p0__us__sa_new" partition of` and printed `create table "my_db"."public"."t__p0__us__sa_new" partition of`. (2) `sqlanvil run` on PostgreSQL 15 with `unlogged: true` and range and list partitions: expected `unlogged` for `t__p0__us` and `t__default`, and pg_class gave `logged` for both. AC-119.7: "Where `unlogged` is true, the generator shall emit `create unlogged table` for every child partition that has no sub-partitions, and a plain `create table` for the partitioned parents."
Resolution: T-119.7 [integration], PRD 6.1.1, fixed in ed8e796f
Recurrence of: -

### E-049 A query that ends in a line comment swallows the SQL after it
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres_execution_sql.ts:415 @a3f9f10a)
Classification: unclassified
Touches: FR-119, FR-121, FR-124, FR-125, FR-129
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-124.5: the append holds more SQL on the same line after `-- note`
Diagnosis: read from the code, and shown by the suite: text is appended on the query's last line. After a trailing `-- comment`, `) as insertions` (413, 415, 428, 442) and `) as q` (343) are commented out, which gives a syntax error; ` with no data` (63, 334, 404) is commented out silently, so the validate stub, the staging table or a `noData` view is filled with rows, against the comment on line 62 ("materializes no rows"). The sibling code guards this case: bigquery_execution_sql.ts:655 and 659 close on a new line, and so does core/compilation_sql/index.ts:166-170 (upstream #2424).
Resolution: open, intended: a new line follows the query before any SQL is added (owner, 2026-12-24)
Recurrence of: -

### E-050 Two long table names can share one pk_ index name
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres_execution_sql.ts:159 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-24, "Yes, Code bug is confirmed for both"
Touches: FR-123, FR-125
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-123.5: the unique index name is 71 bytes long
Explanation: I ran the current code against a throwaway PostgreSQL 15 with 2 new incremental tables that each have a unique key. Their names are 61 characters long and differ only in the last one. The first table was built. The second failed with `already exists`, because PostgreSQL cuts long names to 63 bytes and both unique indexes ended up with the same cut name, so the second table was never created. The PRD says a name that is too long is shortened and gets a hash of the full name, so that it stays within 63 bytes and "differs between 2 tables". This is a code bug because the PRD already says what should happen, as you decided on 2026-12-24, and the code does not do it. It would be a spec gap only if the PRD were silent about long index names.
Diagnosis: uniqueKeyIndexes (cli/api/dbadapters/postgres_execution_sql.ts:349 @66598c2e) names the index `pk_<schema>_<table>` with no length limit, so Postgres cuts the final name in the rename that ends the build. Run: `sqlanvil run p050` with the CLI and core packages built from 66598c2e, on PostgreSQL 15, with 2 incremental tables named 60 times `a` then `x` or `y`, each with `uniqueKey: ["id"]`. Expected by AC-123.5: "If `pk_<schema>_<table>` is longer than 63 bytes, the generator shall shorten it and add a hash of the full name, so that the name stays within 63 bytes, is the same in every run, and differs between 2 tables." Printed: `alter index … rename to "pk_p050_aaa…y"` and `relation "pk_p050_aaa…" already exists` (exit 1); the schema then held the first table only. T-123.5 shows the same in the generated SQL. Before PRD 6.0.0 the index was created with `if not exists`, so by the code of @a3f9f10a the second index was skipped and not reported; since then the whole build of the second table fails.
Resolution: T-123.5 [integration], PRD 6.1.0, fixed in 02522346
Recurrence of: -

### E-051 Derived index names lose their suffix and can clash
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres_execution_sql.ts:297 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-24, "Yes, Code bug is confirmed for both"
Touches: FR-118, FR-132
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-118.5: the shortened index name does not end in `_idx`
  T-118.6: both indexes are named `t_id_idx`
  T-132.5: the vector index is named `t_emb_idx`, as the first index is
Explanation: I ran the current code against a throwaway PostgreSQL 15 with indexes that have no name of their own, so that sqlanvil names them. A table with 2 indexes on the same column, one btree and one hash, failed with `already exists`, because both got the name `t_id_idx`; the table was never created. On Supabase settings, a table with a normal index and a vector index on the same column failed in the same way. A table with a 60-character name was built, but its index names were cut off at the end: one ended in `_id` and the other in `_n_`, without `_idx`. The PRD says a long name keeps the `_idx` or `_key` at its end, and that the later of 2 equal names gets a number, as in `t_id_idx1`. This is a code bug because the PRD already says what should happen, as you decided on 2026-12-24, and the code does not do it. It would be a spec gap only if the PRD were silent about these names.
Diagnosis: defaultIndexName (cli/api/dbadapters/postgres_execution_sql.ts:387 @66598c2e) cuts the whole name to 63 characters, suffix included, and names each index without looking at the others of its table; vectorIndexes (cli/api/dbadapters/supabase_execution_sql.ts:57) uses it too. Runs: `sqlanvil run p051` (warehouse postgres) and `sqlanvil run p051s` (warehouse supabase) with the CLI and core packages built from 66598c2e, on PostgreSQL 15 with pgvector. Expected by AC-118.6: "If 2 indexes of one table would get the same derived name, the generator shall add a number to the end of the later one, as in `t_id_idx1`." Printed: `relation "t_id_idx__sa_new" already exists`, and `relation "t_emb_idx__sa_new" already exists` for the vector index (AC-132.5). Expected by AC-118.5: "If a derived index name is longer than 63 bytes, the generator shall shorten its table and column parts, and keep the `_idx` or `_key` at its end." Printed by pg_indexes for a table named 60 times `t`: 60 times `t` then `_id`, and 60 times `t` then `_n_`. T-118.5, T-118.6 and T-132.5 show the same in the generated SQL. For the fix: cutting the table part to make room for the columns and the suffix would give 2 tables whose long names differ only at the end the same index name, where they differ today (tables of 60 times `u` then `x` or `y` both built in this run), so a shortened name needs a hash of the full name, which AC-118.5 does not state yet.
Resolution: T-118.6 [integration], PRD 6.1.0, fixed in 02522346
Recurrence of: -

### E-052 sslMode allow, prefer and verify-ca do not mean what libpq says
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres.ts:43 @a3f9f10a)
Classification: unclassified
Touches: FR-102
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-102.5: under verify-ca the message holds `Hostname/IP does not match certificate's altnames`
Diagnosis: read from the code, and shown by the suite: `allow` and `prefer` always require TLS and fail on a server without it, and `verify-ca` sets the same `rejectUnauthorized: true` as `verify-full`, under which Node also checks the host name. protos/configs.proto (PostgresConnection.ssl_mode) lists the 6 modes and links the libpq page for their meaning: `allow` and `prefer` may use plaintext, and `verify-ca` does not check the host name. Against this being a bug: the message of commit 4463a858 states the mapping of allow, prefer and an empty value to unverified TLS as chosen. It does not mention the host-name check.
Resolution: open, intended: verify-ca checks the authority but not the host name; allow and prefer keep requiring TLS, and the docs say so (owner, 2026-12-24)
Recurrence of: -

### E-053 executeRaw on the adapter cannot take the named params its interface declares
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres.ts:99 @a3f9f10a)
Classification: unclassified
Touches: FR-108
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-108.4: executeRaw is rejected with `values.map is not a function`
Diagnosis: read from the code, and shown by the suite: the adapter's executeRaw passes `params` on unchanged, and the driver calls `values.map` on it (pg-cursor index.js), so an object fails with a TypeError. IDbClient.executeRaw (cli/api/dbadapters/index.ts:37-51) declares `params` as a named object, IDbAdapter extends it, and the client inside withClientLock converts the object to positions (postgres.ts:130-131). The one caller, cli/api/commands/jit/rpc.ts:40, passes an object. mysql.ts:76-85 has the same shape.
Resolution: open, intended: the adapter's executeRaw accepts named params, as the locked client does (owner, 2026-12-24)
Recurrence of: -

### E-054 The connection error shows port 0 when no port is set
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres.ts:69 @a3f9f10a)
Classification: unclassified
Touches: FR-101
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-101.4: the message names `no-such-host.invalid:undefined`
Diagnosis: read from the code, and shown by the suite: credentials without a port pass the check (credentials.ts:55-60 requires only host), and the driver then uses PGPORT or 5432, but the message prints the raw field: 0 from the decoded message, or undefined from a plain object. supabase.ts:36 does the same. The MySQL sibling prints the port it uses (mysql.ts:39, 53), and the public guide gives 5432 as the default (sqlanvil-com guides/postgres.mdx:197).
Resolution: open, intended: the message shows the port actually used, 5432 by default (owner, 2026-12-24)
Recurrence of: -

### E-055 Cancelling a statement does not stop it on the server
Detected: 2026-12-24, adoption extract of postgres (cli/api/utils/postgres.ts:116 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-25, "Yes"
Touches: FR-107
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-107.2: the call was rejected 19518 ms after the cancel
  probe on PostgreSQL 15, 2026-12-24, with the same driver calls as cli/api/utils/postgres.ts: `create table … as select 1 as id from pg_sleep(4)`, cancelled after 500 ms, was rejected after 4011 ms, and the table existed after 8 s (T-107.3)
Explanation: What was run: two statements on a live PostgreSQL 15, each cancelled half a second after it started. One only sleeps for 20 seconds; the other creates a table after 4 seconds. What it printed: the first call came back 19.5 seconds after the cancel, so SQLAnvil waited for the statement to finish by itself. The second was reported as cancelled, but its table was there afterwards. What the PRD says: on a cancel, SQLAnvil asks the server to stop the statement and returns without waiting for its end, and a write that the server cancelled leaves nothing behind. Why this class: the PRD states exactly the behaviour you asked for on 2026-12-24, and the code does something else, so the PRD is right and the code is wrong. It is not a spec gap, because the PRD does cover this case.
Diagnosis: AC-107.2: "When a statement is cancelled, the adapter shall ask the server to cancel it and reject the call without waiting for the statement to end by itself." AC-107.3: "When the server has cancelled a statement that writes, the database shall hold none of its changes." Root cause: the cancel handler (cli/api/utils/postgres.ts:123) only destroys the query stream. The stream closes its cursor (pg-query-stream 4.17.1 `_destroy`), which queues a close and a sync message and calls back at the next `readyForQuery` (pg-cursor 2.22.1 `close`), and the server sends that only when the running statement has ended. No cancel request is sent, so the statement runs on and commits. Run: `scripts/bazel-ci test //tests/warehouse/postgres:postgres.spec --test_tag_filters=integration --build_tests_only --test_env=HOME --test_env=PATH --test_output=all --nocache_test_results` @cce12a4e, PostgreSQL 15. T-107.2 expected a rejection within `5000` ms of the cancel; printed `the call was rejected 19516 ms after the cancel`. T-107.3 expected that `the table S.t does not exist`; printed `the table S.t exists 8 s after the statement started`.
Resolution: open, intended: a cancel request goes to the server and the call rejects promptly; the statement does not commit after a successful cancel (owner, 2026-12-24)
Recurrence of: -

### E-056 The columns of a table are read without an order
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres.ts:213 @a3f9f10a)
Classification: unclassified
Touches: FR-113, FR-124, FR-125
Diagnosis: read from the code, not reproduced: the information_schema.columns query selects ordinal_position but has no `order by`, so Postgres does not promise the field order. The sibling query for materialized views in the same method orders by attnum (239), and the MySQL adapter orders by ordinal_position (mysql.ts:192). The insert names its columns, so data stays correct; the generated SQL and the reported fields can change order.
Resolution: open, intended: columns are returned in ordinal_position order (owner, 2026-12-24)
Recurrence of: -

### E-057 Rebuilding a relation is not one transaction, though the docs say it is
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres_execution_sql.ts:217 @a3f9f10a)
Classification: code bug
Confirmed: 2026-12-24, "Confirm the class (form)"
Touches: FR-117, FR-119, FR-120, FR-121, FR-123
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-117.4: none of the 6 runs keeps the row 7: S.t is gone (table, incremental, view, matview), empty (partitioned) or holds the new rows 1, 1 (late_failure)
Explanation: I ran sqlanvil 2.0.0 against a throwaway PostgreSQL 15 where a table and a materialized view each already held 1 row, with new queries that fail with a division by zero. The run reported `division by zero` for both, and afterwards both the old table and the old materialized view were gone. The PRD says the rebuild runs in 1 transaction, "so that when one of them fails, the relation that was there before still holds its rows". This is a code bug because the PRD already says what should happen and the code does not do it. It would be a spec gap or an invalid requirement only if the PRD were silent or wrong about a failed rebuild.
Diagnosis: the drop, create, index and insert statements are separate tasks (publishTasks, cli/api/dbadapters/postgres_execution_sql.ts:137 @65748e26), and neither the generator nor the runner opens a transaction, so the drop is committed before the create runs. Run: `sqlanvil run <project>` with @sqlanvil/cli 2.0.0, whose source is identical to this commit, on PostgreSQL 15, with `SELECT 1 / (random() * 0)::int AS id` for a table and a materialized view that already held the row 7. Expected by AC-117.4: "when one of them fails, the relation that was there before still holds its rows." Printed: `postgres error: Error executing postgres query: division by zero` twice (exit 1), and the schema then held 0 relations. The characterization suite shows the same (T-117.4). Way to fix, decided by the owner on 2026-12-24: build the new relation beside the old one and swap at the end of the transaction, since dropping first inside it blocks every reader for the whole build. This changes the statement order that AC-117.1, AC-119.1, AC-121.1 and AC-123.1 give, so the PRD change comes first.
Resolution: open, intended: drop, create, indexes, insert and the `supabase` block run in one transaction, with pre- and post-operations outside it; if a step fails, the old relation stays (owner, 2026-12-24)
Recurrence of: -

### E-058 defaultSchema in the credentials has no effect
Detected: 2026-12-24, adoption extract of postgres (cli/api/dbadapters/postgres.ts:44 @a3f9f10a)
Classification: unclassified
Touches: FR-101
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-101.5: `select n from t` fails with `relation "t" does not exist`
Diagnosis: read from the code, and shown by the suite: neither adapter's `create` reads `credentials.defaultSchema`, and no code sets `search_path`. The public guide describes the field as "Connection search-path schema" (sqlanvil-com guides/postgres.mdx:202), and init writes it into every credentials file (cli/api/commands/init.ts:53). An unqualified name in an operation resolves in the login role's own search path.
Resolution: open, intended: defaultSchema goes first in the search path and the rest of the role's path is kept, since replacing the whole path could hide Supabase's `extensions` schema (owner, 2026-12-24)
Recurrence of: -

### E-059 An unknown sslMode is accepted without a word
Detected: 2026-12-24, confirmation of FR-102 (open question Q-27)
Classification: unclassified
Touches: FR-102
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-102.7: the message does not list the valid sslMode values
Diagnosis: read from the code, and shown by the suite: any text but `disable`, `verify-ca` and `verify-full` gives TLS without a certificate check (cli/api/dbadapters/postgres.ts:42-55, supabase.ts:13), so the misspelling `verify_full` turns the check off and nothing says so.
Resolution: open, intended: an unknown sslMode is rejected before connecting, with a message that lists the valid values (owner, 2026-12-24)
Recurrence of: -

### E-060 Missing credentials fall back to the PG* environment variables
Detected: 2026-12-24, confirmation of FR-101 (open question Q-29)
Classification: unclassified
Touches: FR-101
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-101.6: the message of the no_user run starts with `Could not connect to Postgres at 127.0.0.1` and does not name the user field
Diagnosis: read from the code, and shown by the suite: the adapter passes undefined fields on (cli/api/dbadapters/postgres.ts:45-50), and the driver then takes `PGUSER`, `PGDATABASE`, `PGHOST` and `PGPORT` or its own defaults, so a run can reach a database the project does not name. The public guide marks `user` and `database` as required.
Resolution: open, intended: `user` and `database` are required; only the `PGPASSWORD` fallback stays (owner, 2026-12-24)
Recurrence of: -

### E-061 Opening a connection has no time limit
Detected: 2026-12-24, confirmation of FR-101 (open question Q-31)
Classification: unclassified
Touches: FR-101, FR-104
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-101.8: create has not settled after 45 s
Diagnosis: read from the code, and shown by the suite: the pool gets no `connectionTimeoutMillis` (cli/api/utils/postgres.ts:23-26), so a server that accepts the connection and never answers holds `create` for as long as the network allows.
Resolution: open, intended: 30 seconds to open a connection, not counting the wait for a free one; no statement timeout (owner, 2026-12-24)
Recurrence of: -

### E-062 Port 6543 on Supabase gives no warning
Detected: 2026-12-24, confirmation of FR-101 (open question Q-32)
Classification: unclassified
Touches: FR-101
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-101.10: stderr does not hold 6543
Diagnosis: read from the code, and shown by the suite: `SupabaseDbAdapter.create` does not look at the port (cli/api/dbadapters/supabase.ts:13-41). Memory note project_sqlanvil_supabase_connection.md (2026-06-27) says the transaction pooler on 6543 breaks `validate`.
Resolution: open, intended: a Supabase project that uses port 6543 gets a warning (owner, 2026-12-24)
Recurrence of: -

### E-063 A Supabase table in public without row-level security gives no warning
Detected: 2026-12-24, confirmation of FR-131 (open question Q-33)
Classification: unclassified
Touches: FR-131
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-131.4: no line of stderr holds both the name of the open table and enableRls
Diagnosis: read from the code, and shown by the suite: the generator emits `enable row level security` only for `enableRls` (cli/api/dbadapters/supabase_execution_sql.ts:29-41), and nothing warns when it is absent. Memory note project_sqlanvil_supabase_public_schema_risk.md (2026-10-12) says the anonymous API role can then read and change a table in `public`.
Resolution: open, intended: a warning names each table built in `public` without `enableRls` (owner, 2026-12-24)
Recurrence of: -

### E-064 A row limit stops an operation part-way
Detected: 2026-12-24, confirmation of FR-104 (open question Q-37)
Classification: code bug
Confirmed: 2026-12-25, "Yes"
Touches: FR-104
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-104.8: S.log holds 100 rows
Explanation: What was run: a project with one operation that calls a function for each of 1,000 numbers; the function writes one row to a log table each time. It ran once on a live PostgreSQL 15. What it printed: the log table held 100 rows, not 1,000. The recorded diagnosis adds that the run reports success. What the PRD says: the database runs an operation to its end, however few of its rows SQLAnvil reads. Why this class: the PRD states exactly the behaviour you asked for on 2026-12-24, and the code stops the statement early, so the PRD is right and the code is wrong. It is not a spec gap, because the PRD does cover this case.
Diagnosis: AC-104.8: "When a run executes an operation whose statement returns rows, the database shall run that statement to its end, however few of its rows the runner reads." Root cause: the runner passes `rowLimit: 1` for every task (cli/api/commands/run.ts:1166 and :1183), and the executor closes the cursor as soon as a row does not fit the limit (cli/api/utils/postgres.ts:132-135). The stream fetches 100 rows at a time (pg-query-stream 4.17.1, `highWaterMark = 100`), and PostgreSQL works out the rows of a cursor only as they are fetched, so the statement ends after the first 100. Run: `scripts/bazel-ci test //tests/warehouse/postgres:postgres.spec --test_tag_filters=integration --build_tests_only --test_env=HOME --test_env=PATH --test_output=all --nocache_test_results` @cce12a4e, PostgreSQL 15. T-104.8 expected `S.log holds 1000 rows`; printed `S.log holds 100 rows`.
Resolution: open, intended: an operation's statement runs to completion; only the rows returned are limited (owner, 2026-12-24)
Recurrence of: -

### E-065 tables stops at 10000 relations
Detected: 2026-12-24, confirmation of FR-114 (open question Q-39)
Classification: unclassified
Touches: FR-114
Evidence: characterization suite of postgres, 2026-12-24, the warehouse command of testing.md with `--keep_going` @a3f9f10a
  T-114.3: tables gives 10000 relations
Diagnosis: read from the code, and shown by the suite: the catalog query runs with `rowLimit: 10000` (cli/api/dbadapters/postgres.ts:195) and nothing says that relations were left out.
Resolution: open, intended: every relation is listed, with no silent limit (owner, 2026-12-24)
Recurrence of: -

### E-066 An unknown refreshPolicy is ignored
Detected: 2026-12-24, confirmation of FR-121 (open question Q-42)
Classification: code bug
Confirmed: 2026-12-25, "Yes I confirm"
Touches: FR-121
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-121.5: compile with the unknown refreshPolicy exits 0
Explanation: I compiled and ran a materialized view whose `refreshPolicy` is misspelled as `on_dependancy_change`. Compiling succeeded without a word, and each run dropped and rebuilt the view. With the correct spelling, the same view was refreshed in place. The PRD says that any other text must stop compilation with an error that names the value and `on_dependency_change`. This is a code bug and not a spec gap, because the PRD already states the error and the code never checks the value.
Diagnosis: the generator compares the text with `on_dependency_change` and takes everything else as unset (cli/api/dbadapters/postgres_execution_sql.ts:222), and the compiler passes the text through: `normalizePostgresOptions` (core/utils.ts:661) checks the index method and the partition kind, but not `refreshPolicy`. AC-121.5: "If `postgres.refreshPolicy` is set to any text but `on_dependency_change`, compilation shall fail with an error that names the value and `on_dependency_change`." Runs on PostgreSQL 15, CLI and core built from 154296c2, 2026-12-25: `sqlanvil compile .` with `refreshPolicy: "on_dependancy_change"`, expected an error that names it, printed `Compiled 1 action(s).` and exited `0`; `sqlanvil run .` then changed the view from oid `16427` to `16443`, a rebuild, while the correctly spelled view kept oid `16402`. T-121.5 printed `known-failing E-066: compile with the unknown refreshPolicy exits 0`.
Resolution: T-121.5 [integration], PRD 6.1.2, fixed in e68f7ee73dd692f1222f2b2c1f17a02588a4e485
Recurrence of: -

### E-067 Three functions of the area have no caller
Detected: 2026-12-24, confirmation of FR-133 (open question Q-43)
Classification: unclassified
Touches: FR-133
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-133.2: all 5 functions of the case still exist
Diagnosis: read from the code, and shown by the suite: nothing in the repository calls `validatePublicationState` (cli/api/dbadapters/supabase.ts:58), or `baseTableType` and `tableTypeAsSql` of the Postgres generator (cli/api/dbadapters/postgres_execution_sql.ts:22, 34). The fourth unused function is in E-046.
Resolution: open, intended: all four unused functions are removed (owner, 2026-12-24)
Recurrence of: -

### E-068 The version gate on incremental operations can no longer apply
Detected: 2026-12-24, confirmation of FR-126 (open question Q-45)
Classification: unclassified
Touches: FR-126
Evidence: characterization suite of postgres, 2026-12-24, `scripts/bazel-ci test //tests/prd/... --test_tag_filters=integration --build_tests_only --test_output=all` @a3f9f10a
  T-126.3: the statements hold `select 'pre'` and not `select 'inc pre'`
Diagnosis: read from the code, and shown by the suite: the generator emits the full-build operations on an append for version 1.4.8 and lower (cli/api/dbadapters/postgres_execution_sql.ts:108, 124). Its callers pass the Dataform base version, 3.3.0 today (cli/api/commands/build.ts:45, cli/commands/validate_command.ts:137), so no project reaches that branch.
Resolution: open, intended: the check is removed and an append always uses the incremental operations (owner, 2026-12-24)
Recurrence of: -

### E-069 introspect uses no TLS when sslMode is absent
Detected: 2026-12-24, confirmation of FR-102 (open question Q-26)
Classification: unclassified
Touches: -
Diagnosis: read from the code, not reproduced: `readPostgresSchema` turns TLS on only when `sslMode` is set and is not `disable` (cli/api/commands/introspect.ts:241), so with `sslMode` absent it sends the login in plain text, while the Postgres and Supabase adapters use TLS (cli/api/dbadapters/postgres.ts:43). The file belongs to the sources area, which is not adopted.
Resolution: open, intended: introspect matches the adapters: TLS without a certificate check when sslMode is absent (owner, 2026-12-24)
Recurrence of: -

### E-070 A partitioned table with a long name collides with its own staging table or partitions, and an existing table can be lost
Detected: 2026-12-24, reading done for /prd-toolkit:prd-practices postgres
Classification: spec gap
Confirmed: 2026-12-24, "Confirm the class (form)"
Touches: FR-119
Evidence: PostgreSQL 15, hand-written SQL of the shape the generator emits.
  Table with a 63-byte name <T>, after: drop table if exists "<T>__sa_stage" cascade;
    NOTICE: identifier "<T>__sa_stage" will be truncated to "<T>"
    rows left in pg_class for <T>: 0
    then: ERROR: relation "<T>" does not exist
  50-byte table <P>, list partitions <P>__region_north_1 and <P>__region_north_2:
    NOTICE: identifier "<P>__region_north_1" will be truncated to "<P>__region_nort"
    NOTICE: identifier "<P>__region_north_2" will be truncated to "<P>__region_nort"
    ERROR: relation "<P>__region_nort" already exists
Explanation: I ran sqlanvil 2.0.0 against a throwaway PostgreSQL 15 with two small projects. In the first, a partitioned table with a 63-byte name already existed and held 1 row: the run failed with `relation ... does not exist`, and the old table and its row were gone. In the second, two partitions of one table had names that differ only at the end: the run failed with `relation ... already exists`. The PRD says the staging table is called `<name>__sa_stage` and a partition `<parent>__<bound name>`, and that afterwards the table holds the rows of the query. PostgreSQL cuts every name to 63 bytes, so both cannot be true for a long name. This is a spec gap and not a code bug because the code uses exactly the names the PRD gives, and the PRD never says what to do when such a name is longer than 63 bytes. It does say so for index names, where you chose to shorten the name and keep it unique. The same rule would fit here.
Diagnosis: createPartitionedTableTasks and createChildPartitions (cli/api/dbadapters/postgres_execution_sql.ts:323, 360, 376 @cd58a095) append `__sa_stage`, `__<bound name>` and `__default` with no length check. Run: `sqlanvil run <project>` with @sqlanvil/cli 2.0.0, whose cli/api/dbadapters is identical to this commit, on PostgreSQL 15. Expected by AC-119.6: "the table shall hold the query's rows in the matching children and no staging table shall remain." Printed for a 63-byte table name: `relation "probe.aaa…" does not exist` (exit 1), because the first statement, `drop table if exists <name>__sa_stage cascade`, is cut to the table's own name and drops it; the existing table with 1 row was gone afterwards. Printed for a 50-byte table with partitions `region_north_1` and `region_north_2`: `relation "bbb…__region_nort" already exists` (exit 1). AC-119.1 to AC-119.3 give the names and no line of FR-119 covers one longer than 63 bytes; AC-118.5 and AC-123.5 do so for index names only. The transaction of E-057 would keep the old table when the build fails, but the build would still fail.
Resolution: T-119.8 [integration], PRD 6.0.0, fixed in 1c49d7d9
Recurrence of: -

### E-071 A model that changes type loses the old relation when its new build fails
Detected: 2026-12-24, probe made while planning the fix of E-057
Classification: unclassified
Touches: FR-117
Evidence: sqlanvil 2.0.0 on PostgreSQL 15. probe.orders is a table that holds 1 row.
  The project now defines orders as a view: SELECT no_such_column AS id FROM (SELECT 1 AS x) AS q
  `sqlanvil run <project>` printed:
    Dataset creation failed: probe.orders [view]
    Deleted existing table probe.orders to create view.
    postgres error: Error executing postgres query: column "no_such_column" does not exist
  Afterwards probe.orders does not exist: the old table and its row are gone.
Diagnosis: -
Resolution: -
Recurrence of: -

### E-072 Unnamed indexes of two tables in one schema can get the same name
Detected: 2026-12-24, probe for E-051 (sqlanvil run on PostgreSQL 15 @66598c2e)
Classification: unclassified
Touches: FR-118, FR-132
Evidence: probe for E-051, 2026-12-24: `sqlanvil run p051`, CLI and core built from 66598c2e, PostgreSQL 15
    table a_b with postgres.indexes [{columns: ["c"]}], table a with [{columns: ["b_c"]}], same schema
    Table created:  p051.a_b [table]
    Dataset creation failed:  p051.a [table]
    alter index "p051"."a_b_c_idx__sa_new" rename to "a_b_c_idx"
    postgres error: Error executing postgres query: relation "a_b_c_idx" already exists
Diagnosis: -
Resolution: -
Recurrence of: -

### E-073 An incremental table with no `protected` setting is rebuilt by --full-refresh, though a code comment says it is protected
Detected: 2026-12-25, live check of E-047 on PostgreSQL 15, repeated as a probe on 2026-12-25
Classification: not a defect
Confirmed: 2026-12-25, "Yes I confirm"
Touches: FR-122
Evidence: probe, 2026-12-25: `sqlanvil run . --full-refresh`, CLI and core built from 154296c2, PostgreSQL 15
  Five incremental tables, SELECT 1 AS id, built once; then a row with id 99 was inserted by hand into each.
    Table created:  prot.dflt [incremental]      config block without protected
    Table created:  prot.js [incremental]        publish("js", { type: "incremental" })
    Table created:  prot.no [incremental]        protected: false
    Table updated:  prot.jscall [incremental]    publish("jscall", { type: "incremental" }) ... .protected()
    Table updated:  prot.yes [incremental]       protected: true
    dflt: row 99 kept = 0
    js: row 99 kept = 0
    no: row 99 kept = 0
    jscall: row 99 kept = 1
    yes: row 99 kept = 1
Explanation: I built five incremental tables on PostgreSQL 15, added a row by hand to each, and ran `sqlanvil run . --full-refresh`. The tables without a `protected` setting were rebuilt and lost the row, as was the one with `protected: false`. The two marked as protected kept it. The PRD says a full refresh rebuilds a table that is not protected and leaves a protected one alone, and the public documentation says only tables marked `protected: true` are left alone. So the PRD, the documentation and the behaviour agree; only a comment inside the code says that a table with no setting is protected. This is not a code bug, because the code does what the PRD line says. The question that decides it is yours: do you want tables without a setting to be rebuilt by a full refresh, as today, or to be protected? The first keeps everything as it is; the second is a change of behaviour, made in the PRD first.
Diagnosis: not a defect: `IncrementalTable.protected()` (core/actions/incremental_table.ts:402) turns an unset value into true, and its comment says "protected defaults to true if unspecified". The constructor calls it with `config.protected` of a decoded protobuf message (210), where an unset bool reads as false, so that default never applies. Upstream Dataform has the same code (aaf60eeb). AC-122.3: "When the run is a full refresh and the incremental table is not protected, the generator shall emit the full build." AC-122.4 leaves a protected one in place. The public CLI reference: "Rebuild incremental tables from scratch, except those marked protected". Run on PostgreSQL 15, CLI and core built from 154296c2, 2026-12-25: `sqlanvil run . --full-refresh`, expected `Table created` for the unmarked tables and `Table updated` for the marked ones, printed `Table created` for prot.dflt, prot.js and prot.no and `Table updated` for prot.yes and prot.jscall.
Resolution: not a defect: AC-122.3: "When the run is a full refresh and the incremental table is not protected, the generator shall emit the full build." A table with no `protected` setting is not protected, as the public CLI reference says (owner, 2026-12-25)
Recurrence of: -

### E-074 An in-place refresh fails when the same run rebuilds a table the materialized view reads
Detected: 2026-12-25, live check of the E-066 fix on PostgreSQL 15
Classification: spec gap
Confirmed: 2026-12-25, "Yes"
Touches: FR-117, FR-120, FR-121
Evidence: PostgreSQL 15 (pgvector/pgvector:0.8.7-pg15), project with two files:
    definitions/a.sqlx: config { type: "table" } SELECT 1 AS id
    definitions/m.sqlx: config { type: "view", materialized: true, postgres: { refreshPolicy: "on_dependency_change" } } SELECT id FROM ${ref("a")}
  `sqlanvil run . --no-artifacts`, three times in a row, with the published 2.0.0:
    run 1: Table created: a, Table created: m, exit 0
    run 2: Table created: a
      Dataset creation failed: m [view]
      > refresh materialized view "mvdep2"."m"
      postgres error: Error executing postgres query: relation "mvdep2.m" does not exist
      exit 1; afterwards the materialized view does not exist
    run 3: Table created: a, Table created: m, exit 0
  The build of e68f7ee7 gives the same three results.
Explanation: What was run: six small projects on PostgreSQL 15, each with a materialized view set to refresh in place, three runs in a row. What it printed: when the view reads a table, a plain view or another materialized view that the project rebuilds, directly or one step further away, the first run works, the second fails with `relation "m" does not exist` and leaves no view behind, and the third builds it again. When the view reads an incremental table that only gets new rows, every run works. What the PRD says: an existing materialized view is refreshed, and a missing one is built. SQLAnvil chooses between the two before the run starts, while the view still exists; then rebuilding the table drops the view, and the planned refresh has nothing to refresh. Why this class: the PRD does not say what should happen when an earlier step of the same run removes the view, so this is a spec gap. It is not a code bug, because the generator does what the line on refreshing says for a view that exists when the run is planned; and it is not an invalid requirement, because both lines stay right as they are.
Diagnosis: AC-121.3: "Where `postgres.refreshPolicy` is `on_dependency_change`, when a materialized view exists at the target and the run is no full refresh, the generator shall emit only `refresh materialized view <target>` between the pre-operations and the post-operations." AC-121.4 builds the view when none exists. No AC, edge case or test case of FR-117, FR-120 or FR-121 says what happens when the view is dropped between the plan and its turn. Root cause: `Builder.build` (cli/api/commands/build.ts:62) creates the statements of every action before the run, from the warehouse state read at the start; `createTableTasks` (cli/api/dbadapters/postgres_execution_sql.ts:229) picks the refresh from that state. The rebuild of an upstream relation ends in `drop ... cascade` (AC-117.1, AC-120.1, AC-121.1), which removes the view; `prepareTarget` (cli/api/commands/target_type.ts) looks up the live object just before the action but goes on when nothing exists, so the planned refresh runs. Run: `sqlanvil run . --no-artifacts`, 3 times per project, build of e68f7ee7, PostgreSQL 15; expected on run 2 `exit=0` and the view present; printed `relation "rtable.m" does not exist`, `exit=1`, view absent, for an upstream table, view and materialized view and for a table behind a view; `exit=0` on all 3 runs for an upstream incremental table.
Resolution: -
Recurrence of: -

### E-075 A row limit stops a pre-operation or post-operation part-way
Detected: 2026-12-25, end-to-end check of the E-064 fix on PostgreSQL 15
Classification: spec gap
Confirmed: 2026-12-26, "Yes, I confirm spec gap for E-075"
Touches: FR-104, FR-126
Evidence: PostgreSQL 15, the CLI built from 0ab1ce5a, `sqlanvil run . --no-artifacts`, one file definitions/x.sqlx:
    config { type: "table" }
    pre_operations { select pre_rows.log_it(g) as n from generate_series(1, 1000) as g }
    select 1 as id
  where pre_rows.log_it(n) inserts n into pre_rows.log and returns it.
  printed: Table created: pre_rows.x [table], exit 0; afterwards pre_rows.log holds 100 rows, not 1000
  The same statement in a file of type "operations" leaves 1000 rows since the fix of E-064.
Explanation: What was run: small projects on a live PostgreSQL 15, each with a pre-operation and a post-operation that call a function for each of 1,000 numbers; the function writes one row to a log table each time. They sat on a table, a view, a materialized view (built, then refreshed) and an incremental table (first build, then an append). One more project had a pre-operation whose function raises an error at number 500. What it printed: every hook wrote 100 rows, not 1,000, and every run reported success. The hook that should have failed at number 500 also reported success, because it was stopped before it got there. The same statement as an operation wrote all 1,000 rows. What the PRD says: that the database runs the statement of an operation to its end. An operation is a kind of action of its own there; for pre-operations and post-operations the PRD says only where they go, and nothing about how far their statements run. Why this class: the PRD is silent about hooks, so it is a spec gap and the PRD gets a new rule first. It would be a code bug if the PRD already said that hooks run to their end.
Diagnosis: no line of the PRD states how far the statement of a hook runs. AC-104.8: "When a run executes an operation whose statement returns rows, the database shall run that statement to its end, however few of its rows the runner reads." names the action type `operation` of the glossary (prd.md:58); AC-126.1 to AC-126.3 and AC-117.5 state only the place and the choice of hooks; searched: prd.md, features/, contracts/, test-cases/. Root cause: the runner asks for `runToEnd` only where the action is an operation (cli/api/commands/run.ts:1168), and hooks are tasks of a table action (cli/api/dbadapters/postgres_execution_sql.ts:145 and :161), so with `rowLimit: 1` the executor closes the cursor after its first fetch of 100 rows (cli/api/utils/postgres.ts:165). Only a `select` is cut short; PostgreSQL runs an `insert`, `update` or `delete` with `returning` to its end before it returns a row. Runs: `sqlanvil run <project> --no-artifacts` @d03a90c0, PostgreSQL 15, statement `select <S>.log_it(g, tag) as n from generate_series(1, 1000) as g`; intended `1000` rows in `<S>.log` for each hook; printed table `pre=100 post=100`, view `pre=100 post=100`, materialized view `pre=100 post=100` built and refreshed, incremental `pre=100 post=100` on the first build and `inc_pre=100 inc_post=100` on the append, operation `op=1000`, all `exit=0`; the pre-operation that raises at row 500 printed `Table created: hf.x [table]` and `exit=0`.
Resolution: -
Recurrence of: -
