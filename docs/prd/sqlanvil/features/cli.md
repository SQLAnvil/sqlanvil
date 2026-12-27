<!-- Format: references/prd-format.md, "Requirement blocks". -->

# CLI

### FR-044 Print the CLI version
Status: live (since 5.1.0)
Source: cli/yargswrapper.ts:82 @c41031e8
Acceptance (EARS):
- AC-044.1 When `sqlanvil --version` runs, the CLI shall print `sqlanvil <version> (Dataform core <dataformVersion>)` on stdout, where the two values are the `SQLANVIL_VERSION` and `DF_VERSION` of `version.bzl` that the CLI was built with, and exit with code 0.
Errors: -
Tests: T-044.1 [integration]  (test-cases/cli.yaml)
Traces: AC-034.1 (the dev entry point prints the same line)

### FR-045 Show help for the CLI and for one command
Status: live (since 5.1.0)
Source: cli/yargswrapper.ts:116 @c41031e8
  cli/index.ts:39 @c41031e8
  cli/commands/help_command.ts:5 @c41031e8
  cli/commands/index.ts:35 @c41031e8
Acceptance (EARS):
- AC-045.1 When `sqlanvil help` runs, the CLI shall print on stdout a help text holding `sqlanvil [command]` and one usage line per command, and exit with code 0.
- AC-045.2 When `sqlanvil help <command>` runs, the CLI shall print on stdout the same help as `sqlanvil <command> --help`, holding the command's description and its flags, and exit with code 0.
- AC-045.3 When `sqlanvil` runs with no command, the CLI shall print the help text on stderr and exit with code 0.
- AC-045.4 The CLI shall list its commands in the help text in the order `help [command]`, `init [project-dir] [default-database] [default-location]`, `install [project-dir]`, `init-creds [project-dir]`, `compile [project-dir]`, `test [project-dir]`, `validate [project-dir]`, `run [project-dir]`, `query [sql] [project-dir]`, `inspect [project-dir]`, `docs [project-dir]`, `format [project-dir]`, `introspect <connection> <tableRef> [project-dir]`, `migrate-dataform <source-dir> <out-dir>`, `migrate-fix [project-dir]`.
Errors: -
Tests: T-045.1 [integration], T-045.2 [integration], T-045.3 [integration], T-045.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-046 Reject unknown arguments and suggest a command
Status: live (since 5.1.0)
Source: cli/index.ts:18 @c41031e8
  cli/index.ts:20 @c41031e8
  cli/index.ts:26 @c41031e8
Acceptance (EARS):
- AC-046.1 If a command is given a flag it does not declare, the CLI shall print an error containing `Unknown argument: <flag name>` on stderr, run nothing, and exit with code 1.
- AC-046.2 If the first argument is not a command but is close to one, the CLI shall print an error containing `Did you mean <command>?` on stderr and exit with code 1.
Errors: CLI_UNKNOWN_ARGUMENT, CLI_UNKNOWN_COMMAND (contracts/errors.yaml)
Tests: T-046.1 [integration], T-046.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-047 Report a failed command on stderr and exit 1
Status: approved
Source: cli/index.ts:21 @c41031e8
  cli/index.ts:36 @c41031e8
Acceptance (EARS):
- AC-047.1 If a flag check or a command fails with an error other than AC-047.2's, the CLI shall print `sqlanvil encountered an error: <the first line of the error's message>` on stderr, then the error's stack when it has one, and exit with code 1.
- AC-047.2 If the project's code requires an npm package that is not installed, the CLI shall print `Could not find NPM dependencies. Have you run 'sqlanvil install'?` on stderr and exit with code 1.
Errors: CLI_COMMAND_FAILED, NPM_DEPENDENCIES_MISSING (contracts/errors.yaml)
Edge cases: a relative file the project requires that does not exist keeps AC-047.1's message (E-030)
Tests: T-047.1 [integration], T-047.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-048 Flush output before exiting with the command's exit code
Status: live (since 5.1.0)
Source: cli/yargswrapper.ts:69 @c41031e8
Acceptance (EARS):
- AC-048.1 When a command finishes, the CLI shall exit with the command's exit code only after everything the command wrote to stdout and stderr has been written, so output larger than the pipe buffer is not cut off.
Errors: -
Tests: T-048.1 [integration]  (test-cases/cli.yaml)
Traces: commit 056014b0

### FR-049 Colour messages unless NO_COLOR is set, and send errors and warnings to stderr
Status: approved
Source: cli/console.ts:19 @c41031e8
  cli/console.ts:29 @c41031e8
  cli/console.ts:172 @c41031e8
Acceptance (EARS):
- AC-049.1 Where NO_COLOR is not `1`, `true` or `yes`, the CLI shall wrap success messages in `ESC[32m` … `ESC[0m`, warnings in `ESC[93m` … `ESC[0m`, errors in `ESC[91m` … `ESC[0m` and printed targets in `ESC[36m` … `ESC[0m`.
- AC-049.2 Where NO_COLOR is `1`, `true` or `yes`, in any letter case, the CLI shall print those messages without ANSI codes.
- AC-049.3 The CLI shall write errors and warnings to stderr, and the other messages to stdout.
Errors: -
Edge cases: the ARTIFACTS_SKIPPED warning without `--json`, `--dot` or `--mermaid` goes to stdout (AC-066.3); with one of them it goes to stderr (AC-066.4, E-036); the per-file lines of a failed format go to stderr (AC-094.4, E-037)
Tests: T-049.1 [integration], T-049.2 [integration], T-049.3 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-050 Resolve the project directory and require a sqlanvil project
Status: live (since 5.1.0)
Source: cli/common_options.ts:40 @c41031e8
  cli/common_options.ts:47 @c41031e8
  cli/util.ts:16 @c41031e8
  cli/util.ts:20 @c41031e8
Acceptance (EARS):
- AC-050.1 When a command's `project-dir` argument is omitted, the CLI shall use the current directory as the project directory.
- AC-050.2 The CLI shall resolve `project-dir` to an absolute path, a leading `~` replaced by the home directory.
- AC-050.3 If the project directory does not exist, compile, run, test, validate, format, install, init-creds and migrate-fix shall fail with `<absolute path> does not exist!` (FR-047) and exit with code 1.
- AC-050.4 If the project directory holds no `workflow_settings.yaml`, those commands shall fail with `<absolute path> does not appear to be a sqlanvil directory (missing workflow_settings.yaml file).` and exit with code 1, except run with `--graph`, which needs only the directory to exist.
Errors: PROJECT_DIR_NOT_FOUND, PROJECT_DIR_NOT_SQLANVIL (contracts/errors.yaml)
Tests: T-050.1 [integration], T-050.2 [integration], T-050.3 [integration], T-050.4 [integration], T-050.5 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-051 Accept list selection flags as space- or comma-separated values
Status: live (since 5.1.0)
Source: cli/common_options.ts:76 @c41031e8
  cli/common_options.ts:84 @c41031e8
Acceptance (EARS):
- AC-051.1 When `--actions` or `--tags` is given values separated by spaces, by commas or by both, the CLI shall take each value as one selector.
Errors: -
Tests: T-051.1 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-052 Check the --filter flag before compiling
Status: live (since 5.1.0)
Source: cli/common_options.ts:98 @c41031e8
Acceptance (EARS):
- AC-052.1 If `--filter` is given more than once, the CLI shall fail with `--filter can only be given once; combine conditions with AND or OR.`, print nothing on stdout, and exit with code 1.
- AC-052.2 If `--filter` is given an empty or blank value, the CLI shall fail with `--filter needs a filter expression. A filter starting with "-" must be written --filter=-tags:x.`, print nothing on stdout, and exit with code 1.
- AC-052.3 If `--filter` is combined with `--actions` or `--tags`, the CLI shall fail with `--filter cannot be combined with ` followed by the flags given, joined by ` or ` (`--actions`, `--tags`), and `.`, print nothing on stdout, and exit with code 1.
Errors: FILTER_GIVEN_TWICE, FILTER_EMPTY, FILTER_COMBINED (contracts/errors.yaml)
Tests: T-052.1 [integration], T-052.2 [integration], T-052.3 [integration]  (test-cases/cli.yaml)
Traces: upstream #2492, commit 66c58c28

### FR-053 Require a selection for --include-deps and --include-dependents
Status: approved
Source: cli/common_options.ts:128 @c41031e8
Acceptance (EARS):
- AC-053.1 If `--include-deps` or `--include-dependents` is set and none of `--actions`, `--tags` and `--filter` is, the CLI shall fail with `The --<flag> flag should only be supplied along with --actions, --tags or --filter.` and exit with code 1.
- AC-053.2 The "Selecting actions" section of the CLI's README shall document the `--filter` flag.
Errors: SELECTION_REQUIRED (contracts/errors.yaml)
Edge cases: the README's "Selecting actions" section left --filter out (E-027)
Tests: T-053.1 [integration], T-053.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-054 Bound compilation time with --timeout
Status: live (since 5.1.0)
Source: cli/common_options.ts:185 @c41031e8
Acceptance (EARS):
- AC-054.1 When compile, run, test or validate is given `--timeout <duration>` (such as `30s`, `10m` or `1ms`), the CLI shall pass the duration in milliseconds as the compilation timeout, so a compilation that takes longer fails with COMPILE_TIMED_OUT and exit code 1.
Errors: COMPILE_TIMED_OUT (contracts/errors.yaml)
Tests: T-054.1 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-055 Override workflow_settings.yaml with the project-config flags
Status: live (since 5.1.0)
Source: cli/project_config_options.ts:177 @c41031e8
  cli/project_config_options.ts:85 @c41031e8
  cli/project_config_options.ts:106 @c41031e8
Acceptance (EARS):
- AC-055.1 When compile, run, test or validate is given `--default-database`, `--default-schema`, `--default-location`, `--assertion-schema`, `--database-suffix`, `--schema-suffix`, `--table-prefix`, `--disable-assertions` or `--default-reservation`, the CLI shall compile with the project config's `defaultDatabase`, `defaultSchema`, `defaultLocation`, `assertionSchema`, `databaseSuffix`, `schemaSuffix`, `tablePrefix`, `disableAssertions` or `defaultReservation` set to the flag's value.
- AC-055.2 When `--vars` is given comma-separated `key=value` pairs, the CLI shall compile with the project config's vars holding each key with its value.
- AC-055.3 If `--schema-suffix` holds a character other than a letter, a digit or an underscore, the CLI shall fail with `--schema-suffix should contain only alphanumeric characters and/or underscores.` and exit with code 1.
Errors: SCHEMA_SUFFIX_INVALID (contracts/errors.yaml)
Edge cases: a `--vars` value holding `=` keeps only the text up to its next `=` (the flag's help says values can't contain `,` or `=`)
Tests: T-055.1 [integration], T-055.2 [integration], T-055.3 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-056 Layer a named environment under the flags
Status: live (since 5.1.0)
Source: cli/common_options.ts:216 @c41031e8
Acceptance (EARS):
- AC-056.1 When compile, run, test or validate is given `--environment <name>`, the CLI shall compile with that environment's settings from `environments:` in workflow_settings.yaml, and a project-config flag given beside it shall win over the environment's value.
- AC-056.2 If the named environment does not exist, the CLI shall fail with an error containing `Environment "<name>" not found` and exit with code 1.
Errors: ENVIRONMENT_NOT_FOUND (contracts/errors.yaml)
Tests: T-056.1 [integration], T-056.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-057 Choose the credentials file
Status: approved
Source: cli/common_options.ts:233 @c41031e8
  cli/common_options.ts:210 @c41031e8
Acceptance (EARS):
- AC-057.1 When run, test or validate is given `--credentials <path>`, whatever the path, `.df-credentials.json` included, the CLI shall read the warehouse credentials from that path resolved against the project directory, also when `--environment` names an environment with a `credentials:` path.
- AC-057.2 When `--credentials` is not given and `--environment` names an environment with a `credentials:` path, the CLI shall read the credentials from that path resolved against the project directory.
- AC-057.3 When neither is given, the CLI shall read the credentials from `.df-credentials.json` in the project directory.
Errors: -
Edge cases: an explicit `--credentials .df-credentials.json` (E-028); the path is resolved against the project directory, not the current one (E-029)
Tests: T-057.1 [integration], T-057.2 [integration], T-057.3 [integration], T-057.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-058 Print the compile summary
Status: approved
Source: cli/commands/compile_command.ts:184 @c41031e8
  cli/console.ts:228 @c41031e8
  cli/console.ts:577 @c41031e8
Acceptance (EARS):
- AC-058.1 When `sqlanvil compile` runs without `--json`, `--dot` or `--mermaid` on a project that compiles, the CLI shall print `Compiling...` and an empty line, then `Compiled <n> action(s).`, n being the number of actions `sqlanvil run` would execute (tables, assertions, operations, exports, imports, extracts and scripts), then for each of these kinds the project has a line `<n> dataset(s):`, `<n> assertion(s):`, `<n> operation(s):`, `<n> export(s):`, `<n> import(s):`, `<n> extract(s):` or `<n> script(s):`, each followed by one line per action indented two spaces, `<schema>.<name> [<table type>]` for a dataset and `<schema>.<name>` otherwise, with ` [disabled]` appended for a disabled action, and exit with code 0.
Errors: -
Edge cases: declarations, notebooks and data preparations are not counted, since run does not execute them; the Supabase action types compile to operations and count as those (owner, 2026-12-23); exports, imports, extracts and scripts in the count (E-040)
Tests: T-058.1 [integration], T-058.2 [integration], T-058.3 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-059 Shorten the compile output with --quiet
Status: approved
Source: cli/console.ts:237 @c41031e8
  cli/console.ts:270 @c41031e8
  cli/commands/compile_command.ts:163 @c41031e8
Acceptance (EARS):
- AC-059.1 When compile runs with `--quiet`, the CLI shall end each kind's count line with `.` instead of `:` and print no per-action lines.
- AC-059.2 When compile runs with `--quiet` on a project whose compilation error message contains `Unexpected identifier`, the CLI shall print that error's line as its message, a space, and at most the first three lines of its stack.
- AC-059.3 If `--quiet` and `--verbose` are both set, the CLI shall fail with `Arguments --verbose and --quiet are mutually exclusive.` and exit with code 1.
- AC-059.4 When compile runs with `--quiet` on a project whose compilation error message does not contain `Unexpected identifier`, the CLI shall print that error's line as its message alone, with no trailing space, or as its stack when it has no message.
Errors: QUIET_VERBOSE_EXCLUSIVE (contracts/errors.yaml)
Edge cases: quiet errors other than `Unexpected identifier` (AC-059.4, E-031)
Tests: T-059.1 [integration], T-059.2 [integration], T-059.3 [integration], T-059.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-060 Print the compiled graph as JSON
Status: approved
Source: cli/console.ts:217 @c41031e8
  cli/commands/compile_command.ts:176 @c41031e8
Acceptance (EARS):
- AC-060.1 When compile runs with `--json`, the CLI shall print on stdout only the compiled graph, as one JSON document indented four spaces, with no `Compiling...` line.
- AC-060.2 The CLI shall leave out of that document every field that holds its default value, such as `disabled` on an action that is not disabled.
Errors: -
Edge cases: a catalog that cannot be written adds nothing to stdout (AC-066.4, E-036)
Tests: T-060.1 [integration], T-060.2 [integration]  (test-cases/cli.yaml)
Traces: `run --graph` reads this output (FR-074)

### FR-061 Print the dependency graph in Graphviz dot format
Status: approved
Source: cli/console.ts:631 @c41031e8
  cli/console.ts:612 @c41031e8
Acceptance (EARS):
- AC-061.1 When compile runs with `--dot`, the CLI shall print `digraph {`, then one line `"<schema>.<name>" [label="<schema>.<name> [<table type>]"];` per table and `"<schema>.<name>" [label="<schema>.<name>"];` per assertion and operation, then one line `"<dependency schema>.<name>" -> "<schema>.<name>";` per dependency, then `}`, with no ANSI codes where NO_COLOR is unset.
- AC-061.2 The CLI shall write `"` as `\"` and `\` as `\\` inside those quoted strings, a line feed, carriage return or tab as `\\n`, `\\r` or `\\t`, and any other control or line-separator character as `\\u` and its four hexadecimal digits.
Errors: -
Edge cases: a catalog that cannot be written adds nothing to stdout (AC-066.4, E-036)
Tests: T-061.1 [integration], T-061.2 [integration]  (test-cases/cli.yaml)
Traces: upstream #2487

### FR-062 Print the dependency graph as a Mermaid flowchart
Status: approved
Source: cli/mermaid.ts:16 @c41031e8
  cli/mermaid.ts:110 @c41031e8
  cli/mermaid.ts:134 @c41031e8
  cli/mermaid.ts:83 @c41031e8
  cli/console.ts:221 @c41031e8
Acceptance (EARS):
- AC-062.1 When compile runs with `--mermaid`, the CLI shall print `graph LR`, then one node line `  <id>["<label>"]` per printed action and per dependency outside the printed graph, sorted by target, then one edge line `  <from id> --> <to id>` per dependency, sorted by the targets it connects; a label is `<schema>.<name>`, with ` [<table type>]` appended for a printed table and `<database>.` put in front when two nodes share a `<schema>.<name>` and the node's target has a database.
- AC-062.2 The CLI shall make each node ID `n` followed by the first 8 hexadecimal characters of the SHA-256 of the JSON array `[database or "", schema or "", name or ""]` of its target, lengthening an ID only as far as needed when two IDs would collide.
- AC-062.3 The CLI shall write each `"`, `#`, `&`, `<`, `>`, backtick, `\`, `:` and `$` in a label as `#<decimal character code>;`.
- AC-062.4 If the diagram has more than 500 edges or more than 50000 characters, the CLI shall print `Warning: this diagram has <edges> edges and <characters> characters, which exceeds Mermaid's default limits (500 edges, 50000 characters), so many renderers (including GitHub) may refuse it. Use --actions or --tags to print part of the graph.` on stderr, and print no warning otherwise.
Errors: MERMAID_TOO_LARGE (contracts/errors.yaml)
Edge cases: a catalog that cannot be written adds nothing to stdout (AC-066.4, E-036)
Tests: T-062.1 [integration], T-062.2 [integration], T-062.3 [integration], T-062.4 [integration]  (test-cases/cli.yaml)
Traces: upstream #2435

### FR-063 Allow one graph output format at a time
Status: live (since 5.1.0)
Source: cli/commands/compile_command.ts:106 @c41031e8
  cli/commands/compile_command.ts:123 @c41031e8
Acceptance (EARS):
- AC-063.1 If compile is given `--json` and `--dot`, the CLI shall fail with `Arguments --json and --dot are mutually exclusive.` and exit with code 1.
- AC-063.2 If compile is given `--mermaid` with `--json` or `--dot`, the CLI shall fail with `Argument --mermaid is mutually exclusive with --json and --dot.` and exit with code 1.
Errors: OUTPUT_FORMAT_EXCLUSIVE (contracts/errors.yaml)
Tests: T-063.1 [integration], T-063.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-064 Filter the printed graph with the selection flags
Status: approved
Source: cli/commands/compile_command.ts:199 @c41031e8
Acceptance (EARS):
- AC-064.1 When compile runs with `--actions`, `--tags` or `--filter` on a project that compiles, the CLI shall compile the whole project and print only the selected actions, adding everything they depend on with `--include-deps` and everything downstream of them with `--include-dependents`.
- AC-064.2 When the selection matches no action, compile shall print a graph with no tables and exit with code 0.
- AC-064.3 If the project has compilation errors, compile shall print the whole graph, not filtered by the selection flags.
Errors: -
Tests: T-064.1 [integration], T-064.2 [integration], T-064.3 [integration], T-064.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-065 Report compilation errors from compile
Status: approved
Source: cli/commands/compile_command.ts:214 @c41031e8
  cli/console.ts:286 @c41031e8
Acceptance (EARS):
- AC-065.1 If the project has compilation errors, compile shall print the graph as FR-058 to FR-062 say and an empty line on stdout, then `  Compilation errors:` and one line per error `  <file name>: <the error's stack, or its message when it has no stack>` (with `--quiet`, the text FR-059 gives) on stderr, write nothing under `<project-dir>/target/`, and exit with code 1.
Errors: COMPILATION_ERRORS (contracts/errors.yaml)
Tests: T-065.1 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-066 Write the catalog after a clean compile
Status: approved
Source: cli/commands/compile_command.ts:220 @c41031e8
  cli/common_options.ts:196 @c41031e8
Acceptance (EARS):
- AC-066.1 When compile succeeds and `--no-artifacts` is not given, the CLI shall write the catalog under `<project-dir>/target/catalog/` (FR-001), in every output format.
- AC-066.2 When compile runs with `--no-artifacts`, the CLI shall accept the flag and write nothing under `<project-dir>/target/`.
- AC-066.3 If writing the catalog fails and none of `--json`, `--dot` and `--mermaid` is given, compile shall print the ARTIFACTS_SKIPPED warning on stdout and exit with code 0.
- AC-066.4 If writing the catalog fails and `--json`, `--dot` or `--mermaid` is given, compile shall print the ARTIFACTS_SKIPPED warning on stderr, print only the document on stdout, and exit with code 0.
Errors: ARTIFACTS_SKIPPED (contracts/errors.yaml)
Edge cases: the warning used to follow the document on stdout with `--json`, `--dot` or `--mermaid` (E-036)
Tests: T-066.1 [integration], T-066.2 [integration], T-066.3 [integration], T-066.4 [integration]  (test-cases/cli.yaml)
Traces: FR-001, FR-008; commit f4a46815

### FR-067 Recompile on change with --watch
Status: live (since 5.1.0)
Source: cli/commands/compile_command.ts:228 @c41031e8
Acceptance (EARS):
- AC-067.1 When compile runs with `--watch`, the CLI shall compile and print once, then print an empty line, `Watching for changes...` and an empty line, and keep running.
- AC-067.2 While watching, when a file under the project directory outside `node_modules` changes, the CLI shall compile and print again, then print `Watching for changes...` again.
- AC-067.3 While watching, when the CLI receives SIGINT, it shall stop watching and exit with code 1.
Errors: -
Tests: T-067.1 [integration], T-067.2 [integration], T-067.3 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-068 Refuse to compile without an installed @sqlanvil/core
Status: live (since 5.1.0)
Source: cli/vm/compile.ts:19 @c41031e8
Acceptance (EARS):
- AC-068.1 If a project with no `sqlanvilCoreVersion` in workflow_settings.yaml has a package.json but no `node_modules/@sqlanvil/core/bundle.js`, compile shall fail with ``Could not find a recent installed version of @sqlanvil/core in the project. Check that either `sqlanvilCoreVersion` is specified in `workflow_settings.yaml`, or `@sqlanvil/core` is specified in `package.json`. If using `package.json`, then run `sqlanvil install`.`` and exit with code 1.
Errors: CORE_NOT_INSTALLED (contracts/errors.yaml)
Tests: T-068.1 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-069 Check the installed @sqlanvil/core version
Status: live (since 5.1.0)
Source: cli/vm/compile.ts:150 @c41031e8
  cli/vm/compile.ts:46 @c41031e8
  cli/vm/compile.ts:128 @c41031e8
Acceptance (EARS):
- AC-069.1 If the installed @sqlanvil/core's version is below 1.0.0, or its major version is above the CLI's, compile shall fail with ``@sqlanvil/core <core version> is not compatible with @sqlanvil/cli <CLI version>. The CLI requires @sqlanvil/core >=1.0.0 <<CLI major + 1>.0.0. Set `sqlanvilCoreVersion: <CLI version>` in workflow_settings.yaml, or pin @sqlanvil/core in package.json and run `sqlanvil install`.`` and exit with code 1.
- AC-069.2 When the installed core's version is at least 1.0.0 and its major version is at most the CLI's, compile shall not reject the core for its version, whether it is older or newer than the CLI.
Errors: CORE_INCOMPATIBLE (contracts/errors.yaml)
Edge cases: the CLI reads its version from the package.json beside its bundle; when it cannot, or reads 0.0.0, it skips the check (no AC: not reachable from the packaged CLI)
Tests: T-069.1 [integration], T-069.2 [integration], T-069.3 [integration]  (test-cases/cli.yaml)
Traces: commit 9080ddab, commit 8d1e2bac (upstream #2376)

### FR-070 Serve compile and JiT requests in the worker process
Status: live (since 5.1.0)
Source: cli/vm/worker.ts:9 @c41031e8
  cli/vm/compile.ts:106 @c41031e8
  cli/vm/jit_worker.ts:103 @c41031e8
  cli/vm/jit_worker.ts:31 @c41031e8
Acceptance (EARS):
- AC-070.1 When the worker process starts with an IPC channel, it shall send the message `{type: "worker_booted"}`.
- AC-070.2 When the worker receives a message with no `type`, it shall take the message as a compile config and compile that project, and if compiling throws it shall send a plain object holding the error's own properties, among them `message`.
- AC-070.3 When the worker receives `{type: "jit_compile", request, projectDir}` for a project without `node_modules/@sqlanvil/core/bundle.js`, it shall send one message `{type: "jit_error", error}` whose error contains the CORE_NOT_INSTALLED message, and no compile reply.
- AC-070.4 If the worker receives a second message holding a `request` after its first one, it shall send `{type: "jit_error", error: "Worker process received multiple JiT compilation requests. Subsequent requests are rejected."}`.
- AC-070.5 When the worker compiles a project, the CLI shall let @sqlanvil/core load the project's `.js`, `.sql`, `.sqlx`, `.yaml`, `.yml`, `.ipynb` and `.md` files.
Errors: CORE_NOT_INSTALLED, JIT_MULTIPLE_REQUESTS (contracts/errors.yaml)
Tests: T-070.1 [integration], T-070.2 [integration], T-070.3 [integration], T-070.4 [integration], T-070.5 [integration]  (test-cases/cli.yaml)
Traces: upstream #2310, commit e979a574

### FR-071 Print each action's result during a run
Status: approved
Source: cli/commands/run_command.ts:372 @c41031e8
  cli/commands/run_command.ts:540 @c41031e8
  cli/commands/run_command.ts:204 @c41031e8
  cli/console.ts:377 @c41031e8
  cli/console.ts:677 @c41031e8
Flow: 1. compile → 2. read credentials → 3. connect the warehouse's adapter → 4. build the execution graph → 5. run, printing each action once when it finishes → 6. write artifacts → 7. exit 0 when the run succeeded, else 1
Acceptance (EARS):
- AC-071.1 When `sqlanvil run` runs without `--json` on a project that compiles, the CLI shall print `Compiling...`, an empty line, `Compiled successfully.`, an empty line, `Running...` and an empty line, then one line per finished action, and exit with code 0 when every action succeeded and 1 otherwise.
- AC-071.2 When an action succeeds, the CLI shall print `Table created:  <schema>.<name> [<table type>]` for a table it created, `Table updated:  <schema>.<name> [incremental]` for an incremental table it appended to, `Assertion passed:  <schema>.<name>` and `Operation completed successfully:  <schema>.<name>`.
- AC-071.3 If an action fails, the CLI shall print `Dataset creation failed:  <schema>.<name> [<table type>]`, `Assertion failed:  <schema>.<name>` or `Operation failed:  <schema>.<name>` on stderr, then for each failed task each line of the SQL it sent prefixed `  > `, and the task's error message indented two spaces, on stderr.
- AC-071.4 When an action is skipped, the CLI shall print `Skipping dataset creation:  <schema>.<name> [<table type>]`, `Skipping assertion execution:  <schema>.<name>` or `Skipping operation execution:  <schema>.<name>`, followed by ` (<reason>)` when the skip has a reason.
- AC-071.5 When an export, import, extract or script succeeds, the CLI shall print `Export completed successfully:  <schema>.<name>`, `Import completed successfully:  <schema>.<name>`, `Extract completed successfully:  <schema>.<name>` or `Script completed successfully:  <schema>.<name>`.
- AC-071.6 If an export, import, extract or script fails, the CLI shall print `Export failed:  <schema>.<name>`, `Import failed:  <schema>.<name>`, `Extract failed:  <schema>.<name>` or `Script failed:  <schema>.<name>` on stderr, before the failed task's lines of AC-071.3.
- AC-071.7 When an export, import, extract or script is skipped, the CLI shall print `Skipping export execution:  <schema>.<name>`, `Skipping import execution:  <schema>.<name>`, `Skipping extract execution:  <schema>.<name>` or `Skipping script execution:  <schema>.<name>`, followed by ` (<reason>)` when the skip has a reason.
- AC-071.8 When an export, import, extract or script is disabled, the CLI shall print a line starting `Export execution disabled:  <schema>.<name>`, `Import execution disabled:  <schema>.<name>`, `Extract execution disabled:  <schema>.<name>` or `Script execution disabled:  <schema>.<name>`.
Errors: RUN_FAILED (contracts/errors.yaml)
Edge cases: result lines for exports, imports, extracts and scripts (AC-071.5 to AC-071.8, E-035); no case runs an extract, which needs a second warehouse
Tests: T-071.1 [warehouse], T-071.2 [warehouse], T-071.3 [warehouse], T-071.4 [warehouse], T-071.5 [warehouse], T-071.6 [warehouse], T-071.7 [warehouse], T-071.8 [warehouse]  (test-cases/cli.yaml)
Traces: upstream #2591, #2497

### FR-072 Print the run result as JSON
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:535 @c41031e8
  cli/commands/run_command.ts:571 @c41031e8
Acceptance (EARS):
- AC-072.1 When run runs with `--json`, the CLI shall print no progress lines and print on stdout only the run's result, one JSON document indented four spaces whose `status` and each action's `status` are the numbers of `sqlanvil.RunResult.ExecutionStatus` and `sqlanvil.ActionResult.ExecutionStatus`, and exit with code 0 when the run succeeded and 1 otherwise.
Errors: RUN_FAILED (contracts/errors.yaml)
Tests: T-072.1 [warehouse]  (test-cases/cli.yaml)
Traces: upstream #2418, commit ec3d2b67

### FR-073 Report a run that selects no actions
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:506 @c41031e8
Acceptance (EARS):
- AC-073.1 When a run's execution graph has no actions, run shall print `No actions to run.` and an empty line and exit with code 0.
- AC-073.2 When such a run has `--json`, run shall print `{"status": <SUCCESSFUL>, "actions": []}` indented four spaces, `<SUCCESSFUL>` being the number of `sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL`, and exit with code 0.
Errors: -
Tests: T-073.1 [warehouse], T-073.2 [warehouse]  (test-cases/cli.yaml)
Traces: -

### FR-074 Run a stored compiled graph with --graph
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:155 @c41031e8
  cli/commands/run_command.ts:339 @c41031e8
Acceptance (EARS):
- AC-074.1 When run is given `--graph <path>`, the CLI shall read the compiled graph from that file, resolved against the current directory, instead of compiling, and without `--json` print `Loaded compiled graph (core <the graph's sqlanvilCoreVersion, or unknown>) from <absolute path>` and an empty line on stdout.
- AC-074.2 If `--graph` is combined with `--environment`, run shall print `--graph runs a frozen graph: its environment overrides were baked in at compile time. Compile with --environment instead, and pass --credentials explicitly for this run.` on stderr and exit with code 1.
- AC-074.3 If the graph file does not exist, run shall fail with `<absolute path> does not exist!` (FR-047) and exit with code 1.
- AC-074.4 If the graph file is not valid JSON, run shall print `Failed to load compiled graph from <absolute path>: <the parse error's message>` on stderr and exit with code 1.
- AC-074.5 When the graph's sqlanvilCoreVersion has a major.minor other than the CLI's version, run shall print `WARNING: graph was compiled by core <graph version>; this CLI is <CLI version>. Recompile the graph if the run misbehaves.` on stderr and go on.
Errors: GRAPH_WITH_ENVIRONMENT, GRAPH_LOAD_FAILED, GRAPH_CORE_MISMATCH, PROJECT_DIR_NOT_FOUND (contracts/errors.yaml)
Tests: T-074.1 [integration], T-074.2 [integration], T-074.3 [integration], T-074.4 [integration], T-074.5 [integration]  (test-cases/cli.yaml)
Traces: FR-060

### FR-075 Stop a run on compilation errors
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:387 @c41031e8
Acceptance (EARS):
- AC-075.1 If the compiled or loaded graph has compilation errors, run shall print `  Compilation errors:` and one line per error, as FR-065 says, on stderr, read no credentials, and exit with code 1.
Errors: COMPILATION_ERRORS (contracts/errors.yaml)
Tests: T-075.1 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-076 Validate instead of dry-running on Postgres, Supabase and MySQL
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:398 @c41031e8
  cli/commands/run_command.ts:537 @c41031e8
Acceptance (EARS):
- AC-076.1 When run runs with `--dry-run` (and no `--build-only`) on a project whose warehouse is postgres, supabase or mysql, the CLI shall compile the project as run does, printing its compile lines, then run the validate flow of FR-084 with run's arguments, which compiles again and prints its own compile lines, change nothing in the warehouse, and exit with that flow's exit code.
- AC-076.2 If such a run is given `--graph`, run shall print `--dry-run on <warehouse> validates by recompiling the project source, which --graph bypasses. Run `sqlanvil validate` on the project instead.` on stderr and exit with code 1.
- AC-076.3 When run runs with `--dry-run` on a BigQuery project, the CLI shall print `Dry running (no changes to the warehouse will be applied)...` instead of `Running...`, and `Table dry run success:  <schema>.<name> [<table type>]` for a table whose dry run succeeds.
Errors: GRAPH_DRY_RUN_UNSUPPORTED, VALIDATION_FAILED (contracts/errors.yaml)
Edge cases: the compile lines are printed twice, once per compile, as intended (AC-076.1; owner, 2026-12-23)
Tests: T-076.1 [warehouse], T-076.2 [integration], T-076.3 [warehouse]  (test-cases/cli.yaml)
Traces: FR-084

### FR-077 Build the execution graph only with --build-only
Status: approved
Source: cli/commands/run_command.ts:270 @c41031e8
  cli/commands/run_command.ts:327 @c41031e8
  cli/commands/run_command.ts:456 @c41031e8
  cli/console.ts:317 @c41031e8
  cli/util.ts:285 @c41031e8
Acceptance (EARS):
- AC-077.1 When run runs with `--build-only`, the CLI shall build the execution graph without running any action, print `<n> dataset(s):`, `<n> assertion(s):`, `<n> operation(s):`, `<n> export(s):`, `<n> import(s):`, `<n> extract(s):` and `<n> script(s):` for the kinds present, each followed by one line per action indented two spaces, a dataset's line ending in its warehouse state, `(does not exist)` for a missing table, `(type: <old> -> <new>)` for a table/view change, `(last modified: <YYYY-MM-DD HH:MM:SS> UTC)` where the warehouse reports a time, or `(exists)`, and exit with code 0.
- AC-077.2 When run runs with `--build-only --json`, the CLI shall print the execution graph as one JSON document indented four spaces and exit with code 0.
- AC-077.3 When `--build-only` is given with `--dry-run` or `--run-tests`, the CLI shall print `Note: --dry-run is ignored because --build-only is set` or `Note: --run-tests is ignored because --build-only is set` on stderr before it compiles.
Errors: BUILD_ONLY_FLAG_IGNORED (contracts/errors.yaml)
Edge cases: a selected export, import, extract or script used to fail the command (E-034)
Tests: T-077.1 [warehouse], T-077.2 [warehouse], T-077.3 [integration], T-077.4 [warehouse]  (test-cases/cli.yaml)
Traces: upstream #2418

### FR-078 Rebuild protected incremental tables only with --full-refresh
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:96 @c41031e8
  cli/commands/run_command.ts:128 @c41031e8
Acceptance (EARS):
- AC-078.1 If run is given `--override-protected` without `--full-refresh`, the CLI shall fail with `The --override-protected flag can only be supplied along with --full-refresh.` and exit with code 1.
- AC-078.2 When run is given both and selects protected incremental tables that exist in the warehouse as tables, the CLI shall print `Warning: --full-refresh and --override-protected are both set. The following protected incremental tables will be dropped and recreated: ` and, on the following lines, `  <readable name>` per table, on stderr, before running.
Errors: OVERRIDE_PROTECTED_WITHOUT_FULL_REFRESH, OVERRIDE_PROTECTED_DROPS (contracts/errors.yaml)
Tests: T-078.1 [integration], T-078.2 [warehouse]  (test-cases/cli.yaml)
Traces: upstream #2464

### FR-079 Run the unit tests before a run with --run-tests
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:461 @c41031e8
Acceptance (EARS):
- AC-079.1 When run is given `--run-tests` and every unit test passes, the CLI shall print `Running <n> unit tests...` and an empty line, `<test name>: passed` per test, `Unit tests completed successfully.` and an empty line, then run the actions.
- AC-079.2 If a unit test fails, the CLI shall print `<test name>: failed` with the test's messages indented two spaces on stderr, then an empty line and `Unit tests did not pass; aborting run.` on stderr, run no action, and exit with code 1; with `--json` it shall print nothing on stdout.
Errors: UNIT_TESTS_FAILED (contracts/errors.yaml)
Tests: T-079.1 [warehouse], T-079.2 [warehouse]  (test-cases/cli.yaml)
Traces: -

### FR-080 Pass BigQuery job options and warn about BigQuery locations
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:245 @c41031e8
  cli/commands/run_command.ts:253 @c41031e8
  cli/commands/run_command.ts:414 @c41031e8
  cli/util.ts:250 @c41031e8
Acceptance (EARS):
- AC-080.1 When run on BigQuery is given `--job-prefix <prefix>` and `--job-labels k=v,…`, the CLI shall pass the prefix and the labels (a pair without `=` gets an empty value) to the BigQuery adapter as the job options of every action.
- AC-080.2 When a BigQuery project's defaultLocation differs, ignoring letter case, from the credentials file's location, run shall print `Warning: defaultLocation "<defaultLocation>" in the project config differs from location "<location>" in the credentials file. BigQuery jobs and new datasets will use "<defaultLocation>".` on stderr.
- AC-080.3 When a BigQuery run has no defaultLocation and no credentials location and some action's SQL sets `@@dataset_id`, run shall print, after the run, a warning on stderr starting `Warning: SET @@dataset_id is used without a configured location.` and ending `Affected actions: <up to five readable names, comma-separated>` followed by ` (...<n> actions truncated)` when more than five are affected.
Errors: BIGQUERY_LOCATION_MISMATCH, SET_DATASET_ID_WITHOUT_LOCATION (contracts/errors.yaml)
Tests: T-080.1 [warehouse], T-080.2 [warehouse], T-080.3 [warehouse]  (test-cases/cli.yaml)
Traces: upstream #2389, #2421

### FR-081 Report a timed-out or cancelled run
Status: approved
Source: cli/commands/run_command.ts:583 @c41031e8
  cli/commands/run_command.ts:557 @c41031e8
  cli/commands/run_command.ts:234 @c41031e8
Acceptance (EARS):
- AC-081.1 If a run's status is timed out, run shall print `Run timed out after <seconds> seconds (--execution-timeout).` on stderr, or `Run timed out.` when no `--execution-timeout` was given, and exit with code 1, with or without `--json`.
- AC-081.2 When run receives SIGINT while actions run, the CLI shall cancel the run, print `Run cancelled.` on stderr, and exit with code 1.
- AC-081.3 Where `--execution-timeout` is given, run shall count its deadline from the start of the command, so that compilation, reading the warehouse state, `--run-tests` and every action count against it.
Errors: RUN_TIMED_OUT, RUN_CANCELLED (contracts/errors.yaml)
Edge cases: compilation time used not to count against `--execution-timeout` (E-038)
Tests: T-081.1 [warehouse], T-081.2 [warehouse], T-081.3 [warehouse]  (test-cases/cli.yaml)
Traces: -

### FR-082 Write the artifacts after a run
Status: live (since 5.1.0)
Source: cli/commands/run_command.ts:592 @c41031e8
Acceptance (EARS):
- AC-082.1 When a run finishes and `--no-artifacts` is not given, the CLI shall write the catalog and a run history file `target/runs/run_<run id>.parquet` under the project directory (FR-001, FR-005), the run id being the time of the write in milliseconds since the epoch, and keep the run's exit code.
- AC-082.2 When run is given `--no-artifacts`, the CLI shall write no run history file.
Errors: ARTIFACTS_SKIPPED (contracts/errors.yaml)
Edge cases: the ARTIFACTS_SKIPPED warning goes to stderr with --json and to stdout otherwise
Tests: T-082.1 [warehouse], T-082.2 [warehouse]  (test-cases/cli.yaml)
Traces: FR-005

### FR-083 Run the project's unit tests with the test command
Status: live (since 5.1.0)
Source: cli/commands/test_command.ts:46 @c41031e8
  cli/console.ts:308 @c41031e8
Acceptance (EARS):
- AC-083.1 If the compiled project has no unit tests, `sqlanvil test` shall read the credentials, print `No unit tests found.` on stderr and exit with code 1.
- AC-083.2 When the project has unit tests, `sqlanvil test` shall print `Compiling...`, an empty line, `Compiled successfully.`, an empty line, `Running <n> unit tests...` and an empty line, then `<test name>: passed` or `<test name>: failed` per test, a failed test's messages indented two spaces on stderr, and exit with code 0 when every test passed and 1 otherwise.
- AC-083.3 When `sqlanvil test` runs with `--json`, it shall print on stdout only the test results, as one JSON array indented four spaces.
- AC-083.4 If the project has compilation errors, `sqlanvil test` shall print them as FR-065 says on stderr and exit with code 1.
Errors: UNIT_TESTS_NOT_FOUND, UNIT_TESTS_FAILED, COMPILATION_ERRORS (contracts/errors.yaml)
Tests: T-083.1 [integration], T-083.2 [warehouse], T-083.3 [warehouse], T-083.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-084 Validate the project with the validate command
Status: live (since 5.1.0)
Source: cli/commands/validate_command.ts:85 @c41031e8
  cli/commands/validate_command.ts:44 @c41031e8
  cli/commands/validate_command.ts:147 @c41031e8
Flow: 1. compile with the schema suffix composed with a timestamped shadow suffix → 2. read credentials and connect → 3. prune by the selection flags → 4. sweep old shadow schemas → 5. validate each action → 6. print → 7. exit 1 on any FAILURE or BLOCKED
Acceptance (EARS):
- AC-084.1 When `sqlanvil validate` runs without `--json`, the CLI shall print `Compiling...`, an empty line, `Compiled successfully.`, an empty line, `Validating...` and an empty line, then one line per action, `  PASS   <readable name>` on stdout, `  SKIP   <readable name> (<type> — not validated)` on stdout, `  BLOCK  <readable name> — blocked by an upstream failure` on stderr or `  FAIL   <readable name>` on stderr followed by `           <error message>` and ` (line <l>, col <c>)` when the error has a location, then an empty line and `<p> passed, <f> failed, <b> blocked`, with `, <s> skipped` appended when any was skipped.
- AC-084.2 When `sqlanvil validate` has validated the actions, the CLI shall exit with code 1 when any action is FAILURE or BLOCKED, and 0 otherwise.
- AC-084.3 When `sqlanvil validate` runs with `--json`, it shall print no progress lines and print the results as one JSON array indented four spaces.
- AC-084.4 The validate command shall compile into a schema whose suffix is the project's schema suffix (from the flags or the environment) joined by `_` to a timestamped shadow suffix, so no real target schema is written, and shall drop the shadow schemas when it finishes, unless `--keep-shadow` is given.
- AC-084.5 Where the warehouse is bigquery, validate shall run in the project's defaultLocation when it is set, and in the credentials file's `location` otherwise.
Errors: VALIDATION_FAILED, COMPILATION_ERRORS (contracts/errors.yaml)
Edge cases: SIGINT drops the shadow schemas of the selected tables and exits 1 (validate_command.ts:147)
Tests: T-084.1 [warehouse], T-084.2 [warehouse], T-084.3 [warehouse], T-084.4 [warehouse], T-084.5 [warehouse]  (test-cases/cli.yaml)
Traces: FR-076

### FR-085 Create a project with init
Status: live (since 5.1.0)
Source: cli/commands/init_command.ts:88 @c41031e8
  cli/commands/init_command.ts:41 @c41031e8
  cli/commands/init_command.ts:64 @c41031e8
  cli/console.ts:188 @c41031e8
Acceptance (EARS):
- AC-085.1 When `sqlanvil init <dir>` runs without `--warehouse`, the CLI shall create a project for the supabase warehouse, print `Writing project files...` and an empty line, then `Directories successfully created:` and `Files successfully written:` each followed by its paths indented two spaces, and exit with code 0.
- AC-085.2 If `--warehouse` is not one of bigquery, postgres, supabase and mysql, init shall fail with an error that names the value given and the four choices, and exit with code 1.
- AC-085.3 If init runs for bigquery without `--interactive` and without the default-database argument, the CLI shall fail with `The default-database positional argument is required for BigQuery projects. Use "sqlanvil help init" for more info.` and exit with code 1.
- AC-085.4 When init runs for bigquery, the CLI shall create the project with the default-database and default-location arguments as its defaultDatabase and defaultLocation, and for the other warehouses it shall ignore both arguments.
- AC-085.5 When init runs with `--bare`, the CLI shall create the project without the sample files.
Errors: INIT_WAREHOUSE_INVALID, INIT_BIGQUERY_DATABASE_REQUIRED (contracts/errors.yaml)
Tests: T-085.1 [integration], T-085.2 [integration], T-085.3 [integration], T-085.4 [integration], T-085.5 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-086 Prompt for an Iceberg configuration with init --iceberg
Status: approved
Source: cli/util.ts:67 @c41031e8
  cli/util.ts:160 @c41031e8
  cli/commands/init_command.ts:100 @c41031e8
Acceptance (EARS):
- AC-086.1 When init runs with `--iceberg`, the CLI shall print `--- Iceberg Configuration ---` and the prompt hint, then ask `Enter the default Iceberg bucket name:`, `Enter the default Iceberg table folder root:`, `Enter the default Iceberg table folder subpath:` and `Enter the default connection:`, each after its hint, print `Iceberg configuration collected.`, and create the project with a defaultIcebergConfig holding bucketName, tableFolderRoot, tableFolderSubpath and connection for each non-empty answer.
- AC-086.2 When every Iceberg answer is empty, init shall create the project with no defaultIcebergConfig.
- AC-086.3 If an Iceberg answer is not valid (a bucket name outside 3 to 63 characters, for one), the CLI shall print `Validation Error: <the reason>` on stderr and `Please try again.`, and ask the same question again.
- AC-086.4 If 20 answers to one Iceberg question are not valid, init shall fail with `No valid answer provided for: <prompt>` and exit with code 1.
Errors: ICEBERG_VALUE_INVALID, INTERACTIVE_NO_VALID_ANSWER (contracts/errors.yaml)
Edge cases: an Iceberg question that never gets a valid answer (AC-086.4, E-041)
Tests: T-086.1 [integration], T-086.2 [integration], T-086.3 [integration], T-086.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-087 Answer prompts from DATAFORM_CLI_TEST_INPUTS
Status: live (since 6.3.1)
Source: cli/console.ts:84 @56f9e54f
  cli/console.ts:64 @56f9e54f
  cli/console.ts:126 @56f9e54f
Acceptance (EARS):
- AC-087.1 While stdin is not a terminal and DATAFORM_CLI_TEST_INPUTS holds a JSON object, the CLI shall answer each prompt of `init --interactive` and `init --iceberg` with the value of the object's key equal to the prompt's text, trimmed, and print `<prompt> <answer>` for an ordinary prompt and `<prompt> ********` for a password prompt, never the password answer itself.
- AC-087.2 If the object has no key for a prompt, the CLI shall fail with the error `[MISSING TEST_INPUT for "<prompt>"]`, with no `Failed to parse` prefix, and exit with code 1.
- AC-087.3 If DATAFORM_CLI_TEST_INPUTS does not hold a JSON object, the CLI shall fail with an error that starts with `Failed to parse DATAFORM_CLI_TEST_INPUTS: ` and holds that prefix once, and exit with code 1.
Errors: TEST_INPUT_MISSING, TEST_INPUT_INVALID (contracts/errors.yaml)
Edge cases: a password answer in the `[TEST_INPUT for …]` echo (E-032); the prefix of a missing-answer error (E-033)
Tests: T-087.1 [integration], T-087.2 [integration], T-087.3 [integration], T-087.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-088 Refuse interactive init without a terminal
Status: live (since 5.1.0)
Source: cli/interactive_init.ts:495 @c41031e8
Acceptance (EARS):
- AC-088.1 If `init --interactive` runs while stdin is not a terminal and DATAFORM_CLI_TEST_INPUTS is unset, the CLI shall print `init --interactive needs an interactive terminal (stdin is not a TTY). Use the non-interactive form instead: sqlanvil init [project-dir] --warehouse=... (see "sqlanvil help init").` on stderr, write nothing, and exit with code 1.
Errors: INIT_INTERACTIVE_NO_TTY (contracts/errors.yaml)
Tests: T-088.1 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-089 Start a fresh project with init --interactive
Status: approved
Source: cli/interactive_init.ts:404 @c41031e8
  cli/interactive_init.ts:135 @c41031e8
  cli/interactive_init.ts:75 @c41031e8
  cli/interactive_init.ts:84 @c41031e8
Acceptance (EARS):
- AC-089.1 When `init --interactive` takes the fresh path, the CLI shall ask in turn the warehouse (default supabase), the project directory (default the project-dir argument), for bigquery the Google Cloud project ID and the location, the default schema (default `analytics` for supabase, `public` for postgres and `sqlanvil` for bigquery and mysql), whether to include the sample project (default yes), for postgres and supabase with the sample whether to include the BigQuery sample source (default yes), and for every warehouse but bigquery whether to configure credentials (default yes), each prompt that has a default showing it as ` [<default>]` and an empty answer taking it.
- AC-089.2 When credentials are configured, the CLI shall ask Host, Port, Database, User, Password and SSL mode, with the defaults `aws-1-<region>.pooler.supabase.com`, 5432, `postgres`, `postgres.<your-project-ref>` and `require` for supabase, `localhost`, 5432, `postgres`, `postgres` and `disable` for postgres, and `localhost`, 3306, `sqlanvil`, `root` and `disable` for mysql, and write them to `.df-credentials.json` as JSON indented two spaces, with `defaultSchema: "public"` for postgres and supabase; for supabase it shall first print the Session pooler hint, and print a warning on stderr when the host matches `db.<ref>.supabase.co`.
- AC-089.3 If an answer is not one of a prompt's choices, not y, yes, n or no for a yes/no prompt, not a whole number for a number prompt, or empty for a required prompt, the CLI shall print `Please answer one of: <choices>.`, `Please answer y or n.`, `Entered value must be an integer.` or `A value is required.` on stderr and ask again, and after 20 such answers fail with `No valid answer provided for: <prompt>` or `No answer provided for: <prompt>`.
- AC-089.4 When the project is written, the CLI shall print an empty line, `Next steps:` and numbered steps `  <n>. <step>`: `Edit .df-credentials.json (gitignored) with your warehouse credentials.` for a non-BigQuery project without credentials, `Point definitions/sources/app_orders.sqlx at a real table in your warehouse.` with the sample, the `REPLACE_WITH_YOUR_GCP_PROJECT` step with the BigQuery sample source, then `sqlanvil compile <dir>` and `sqlanvil validate <dir>  (checks every model against the warehouse without executing)`, and exit with code 0.
- AC-089.5 When the fresh path creates a bigquery project with no `.df-credentials.json`, the CLI shall write one holding `projectId` and, when a location was given, `location`, as JSON indented two spaces, then run the authentication step of FR-091.
Errors: INTERACTIVE_NO_VALID_ANSWER (contracts/errors.yaml)
Edge cases: an answer such as `5432x` to a number prompt is refused (AC-089.3, E-039); a password answer is never printed (AC-087.1, E-032)
Tests: T-089.1 [integration], T-089.2 [integration], T-089.3 [integration], T-089.4 [integration], T-089.5 [integration], T-089.6 [integration]  (test-cases/cli.yaml)
Traces: commit f9db0dd6

### FR-090 Convert a Dataform project with init --interactive
Status: live (since 5.1.0)
Source: cli/interactive_init.ts:327 @c41031e8
  cli/interactive_init.ts:174 @c41031e8
Acceptance (EARS):
- AC-090.1 When `init --interactive` takes the convert path, the CLI shall ask for the Dataform project's path until it names a directory that exists (printing `<path> does not exist.` on stderr otherwise), the output directory and the target warehouse (default bigquery), print `Converting...` between empty lines, convert the project, print `Converted <n> .sqlx file(s): …` and `Report: <out>/migration-report.md`, and leave the source unchanged.
- AC-090.2 When the target warehouse is bigquery, the CLI shall run the authentication and test-environment steps of FR-091, then print `Next steps:` with `  1. sqlanvil compile <out>`, `  2. sqlanvil validate <out>  (read-only dry-run of every model; all-PASS = swap complete)` and either `  3. sqlanvil run <out> --environment test  (first real run — production untouched)` and `  4. sqlanvil run <out>  (once the test run is verified)` when the project has a test environment, or `  3. sqlanvil run <out>`.
- AC-090.3 When the target warehouse is supabase or postgres, the CLI shall ask whether to configure credentials (default yes), collect them as AC-089.2 says when yes, then print `Next steps:` with `  1. sqlanvil compile <out>`, `  2. Review <out>/migration-report.md — BigQuery source connections need columnTypes (the introspect commands are in the report).` and `  3. sqlanvil validate <out>  (PASS/FAILURE/BLOCKED per model = the migration to-do list)`.
Errors: INTERACTIVE_NO_VALID_ANSWER (contracts/errors.yaml)
Tests: T-090.1 [integration], T-090.2 [integration], T-090.3 [integration]  (test-cases/cli.yaml)
Traces: FR-098

### FR-091 Set up BigQuery authentication and a test environment in interactive init
Status: live (since 5.1.0)
Source: cli/interactive_init.ts:222 @c41031e8
  cli/interactive_init.ts:294 @c41031e8
  cli/interactive_init.ts:186 @c41031e8
  cli/interactive_init.ts:201 @c41031e8
Acceptance (EARS):
- AC-091.1 When the BigQuery authentication step answers `later`, the CLI shall print ``Skipped. Before `sqlanvil validate` / `run`: `gcloud auth application-default login`, or add a service-account key as the `credentials` field of .df-credentials.json.``.
- AC-091.2 When the step answers `adc`, no Application Default Credentials are found and the login question is answered no, the CLI shall print ``Run `gcloud auth application-default login` before `sqlanvil validate` / `run` — no other credential setup is needed.``; under DATAFORM_CLI_TEST_INPUTS it shall treat the credentials as not found without running gcloud.
- AC-091.3 When the step answers `key` with the path of a JSON file holding `client_email`, the CLI shall add the file's text as `credentials` to `.df-credentials.json`, keeping its other fields, make sure `.gitignore` holds a `.df-credentials` entry (appending `.df-credentials*.json` when it does not), and print `Runs authenticate as <client_email> (key embedded in the gitignored .df-credentials.json).`; a path that does not exist, or a file without `client_email`, gets an error on stderr and the question again.
- AC-091.4 When the test-environment step answers `suffix`, the CLI shall set `environments.test.schemaSuffix` in workflow_settings.yaml to the answer (default `test`) and print ``Test runs write to `<dataset>_<suffix>` datasets (sqlanvil run . --environment test).``; for `project` it shall set `environments.test.defaultDatabase` to the required answer; for `none` it shall remove `environments.test` (and `environments` when left empty) and print `No test environment — runs go straight to the configured datasets.`.
Errors: ADC_NOT_FOUND (contracts/errors.yaml)
Tests: T-091.1 [integration], T-091.2 [integration], T-091.3 [integration], T-091.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-092 Write BigQuery credentials with init-creds
Status: live (since 5.1.0)
Source: cli/commands/init_creds_command.ts:30 @c41031e8
  cli/credentials.ts:12 @c41031e8
  cli/credentials.ts:66 @c41031e8
  cli/console.ts:199 @c41031e8
Acceptance (EARS):
- AC-092.1 When `sqlanvil init-creds` runs, the CLI shall ask the location (US, EU, another region or auto), then Application Default Credentials or a JSON key, then for ADC the billing project ID or for a key the key file's path, then an optional service account to impersonate.
- AC-092.2 When the answers are complete and `--no-test-connection` is given, the CLI shall print `Credentials test query was not run.`, write `<project-dir>/.df-credentials.json` as JSON indented four spaces holding `projectId` (the billing project, or the key's `project_id`), `credentials` (the key file's text, for a key), `location` (`US`, `EU` or the region; absent for auto or an empty region) and `impersonateServiceAccount` (when one was given), then print `Credentials file successfully written:`, the file's path indented two spaces and `To change connection settings, edit this file directly.`, and exit with code 0.
- AC-092.3 When the region answer for "other" is empty, the CLI shall print `Note: no region name given; leaving the location unset (auto).` on stderr.
- AC-092.4 If the key file does not exist, init-creds shall fail with `Google Cloud private key file "<absolute path>" does not exist!` and write no file.
- AC-092.5 Where `--no-test-connection` is not given, init-creds shall run `SELECT 1` on BigQuery with the new credentials, the impersonated account included, before writing, print `Credentials test query completed successfully.` when it succeeds, and fail with `Credentials test connection timed out.` or `Credentials test query failed: <stack or message>` and write no file otherwise.
Errors: INIT_CREDS_KEY_NOT_FOUND, INIT_CREDS_TEST_TIMED_OUT, INIT_CREDS_TEST_FAILED (contracts/errors.yaml)
Tests: T-092.1 [integration], T-092.2 [integration], T-092.3 [integration], T-092.4 [integration], T-092.5 [warehouse]  (test-cases/cli.yaml)
Traces: upstream #2362, #2402

### FR-093 Install a project's npm dependencies
Status: live (since 5.1.0)
Source: cli/commands/install_command.ts:15 @c41031e8
Acceptance (EARS):
- AC-093.1 When `sqlanvil install` runs on a project with a package.json and no `sqlanvilCoreVersion`, the CLI shall print `Installing NPM dependencies...` and an empty line, install the dependencies, print `Project dependencies successfully installed.`, and exit with code 0.
- AC-093.2 If the project sets `sqlanvilCoreVersion` in workflow_settings.yaml, install shall print `Installing NPM dependencies...`, then fail with `No installation is needed when using workflow_settings.yaml, as packages are installed at runtime.` and exit with code 1.
Errors: INSTALL_NOT_NEEDED (contracts/errors.yaml)
Tests: T-093.1 [integration], T-093.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-094 Format a project's files
Status: approved
Source: cli/commands/format_command.ts:49 @c41031e8
  cli/console.ts:547 @c41031e8
Acceptance (EARS):
- AC-094.1 When `sqlanvil format` runs without `--actions`, the CLI shall format in place every `.sqlx` and `.js` file matched by `{definitions,includes}/**/*.{js,sqlx}` under the project directory, or only the `.sqlx` files with `--ignore-js-files`.
- AC-094.2 When format is given `--actions`, the CLI shall format the files those globs match, relative to the project directory, instead.
- AC-094.3 When every file formats, the CLI shall print `Successfully formatted:` and each file's path relative to the project directory, indented two spaces and sorted, and exit with code 0.
- AC-094.4 If a file fails to format, the CLI shall print `Errors encountered during formatting:`, `  <file>: <error message>` per failed file and `<n> file(s) failed to format.`, all on stderr, and exit with code 1.
Errors: FORMAT_FAILED (contracts/errors.yaml)
Edge cases: the per-file error lines used to go to stdout (E-037)
Tests: T-094.1 [integration], T-094.2 [integration], T-094.3 [integration], T-094.4 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-095 Check formatting with format --check
Status: approved
Source: cli/commands/format_command.ts:79 @c41031e8
  cli/commands/format_command.ts:118 @c41031e8
Acceptance (EARS):
- AC-095.1 When format runs with `--check`, the CLI shall change no file, and when a file's formatted text differs from its text (line endings `\r\n` and `\n` counted equal), print `Files that need formatting:` and `  <file>` per such file on stderr, then `<n> file(s) would be reformatted. Run the format command without --check to update.` on stderr, and exit with code 1.
- AC-095.2 When no file would change, `format --check` shall print `All files are formatted correctly!` and exit with code 0.
- AC-095.3 When format runs with `--check` and some files are already formatted, the CLI shall print `Already formatted:` and `  <file>` per such file on stdout, and not `Successfully formatted:`.
Errors: FORMAT_CHECK_FAILED (contracts/errors.yaml)
Edge cases: the heading over files that are already formatted (AC-095.3, E-042)
Tests: T-095.1 [integration], T-095.2 [integration], T-095.3 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-096 Refuse to format files outside the project
Status: approved
Source: cli/commands/format_command.ts:76 @c41031e8
Acceptance (EARS):
- AC-096.1 If a matched file's real path, symbolic links resolved, lies outside the project directory's real path, format shall leave that file unchanged and report it as failed with `Refusing to format file outside project directory: "<file>"` (FR-094's AC-094.4), in check mode too.
Errors: FORMAT_OUTSIDE_PROJECT (contracts/errors.yaml)
Tests: T-096.1 [integration], T-096.2 [integration]  (test-cases/cli.yaml)
Traces: upstream #2486

### FR-097 Write a declaration from a source table with introspect
Status: live (since 5.1.0)
Source: cli/commands/introspect_command.ts:34 @c41031e8
Acceptance (EARS):
- AC-097.1 When `sqlanvil introspect <connection> <tableRef>` runs without `--output`, the CLI shall print the generated declaration .sqlx on stdout and exit with code 0.
- AC-097.2 When introspect is given `--output <file>`, the CLI shall write the declaration to that file, resolved against the current directory, and print `Wrote declaration to <file>`.
Errors: -
Tests: T-097.1 [warehouse], T-097.2 [warehouse]  (test-cases/cli.yaml)
Traces: -

### FR-098 Convert a Dataform project with migrate-dataform
Status: live (since 5.1.0)
Source: cli/commands/migrate_dataform_command.ts:36 @c41031e8
  cli/interactive_init.ts:174 @c41031e8
Acceptance (EARS):
- AC-098.1 When `sqlanvil migrate-dataform <source-dir> <out-dir>` runs, the CLI shall convert the project for the `--target-warehouse` (supabase, postgres or bigquery; default supabase), print `Converted <n> .sqlx file(s): <c> source connection(s) over <d> declaration(s); <t> target file(s), <f> flagged for dialect review.`, `Report: <out-dir>/migration-report.md` and `Next: sqlanvil compile <out-dir>`, and exit with code 0.
- AC-098.2 If `--target-warehouse` is not one of the three, the CLI shall fail with an error naming the value given and the choices, and exit with code 1.
Errors: -
Tests: T-098.1 [integration], T-098.2 [integration]  (test-cases/cli.yaml)
Traces: FR-090

### FR-099 Finish a migration with migrate-fix
Status: live (since 5.1.0)
Source: cli/commands/migrate_fix_command.ts:19 @c41031e8
Acceptance (EARS):
- AC-099.1 When `sqlanvil migrate-fix` runs, the CLI shall print `rewrote <e> star-except site(s) and <g> GROUP BY ALL clause(s) across <n> file(s).`, or with `--dry-run` write nothing and print the same line starting `would rewrite`.
- AC-099.2 If sites are left unresolved, the CLI shall print `<n> site(s) need a look:` and `  <file>:<line> — <reason>` per site on stderr and exit with code 1, and exit with code 0 otherwise.
Errors: MIGRATE_FIX_UNRESOLVED (contracts/errors.yaml)
Tests: T-099.1 [integration], T-099.2 [integration]  (test-cases/cli.yaml)
Traces: -

### FR-100 Regenerate the CLI README from the command definitions
Status: live (since 5.1.0)
Source: cli/update_readme.ts:11 @c41031e8
  cli/update_readme.ts:45 @c41031e8
  cli/readme_generator.ts:62 @c41031e8
  cli/readme_generator.ts:458 @c41031e8
Acceptance (EARS):
- AC-100.1 If `//cli:update_readme` runs with BUILD_WORKSPACE_DIRECTORY unset or empty, it shall print `This script must be run with: bazel run //cli:update_readme` on stderr and exit with code 1.
- AC-100.2 When `//cli:update_readme` runs, it shall regenerate every generated block of `<workspace>/cli/README.md` (the commands table, each command's usage, positionals and options, and the project-config options) from the command definitions, write the file only if it changed, and print `Updated <path>: <changed block names, comma-separated>` or `<path> is already up to date.`.
- AC-100.3 When `<workspace>/../sqlanvil-com/src/content/docs/docs/reference/cli.md` exists, update_readme shall replace everything after that file's first HTML comment with the README's text after its own first comment, keeping the mirror's header; when it does not exist, it shall print `<path> not found; the sqlanvil.com mirror of cli/README.md was not updated. Copy the README body into sqlanvil-com src/content/docs/docs/reference/cli.md by hand.` on stderr.
- AC-100.4 The generated blocks of `cli/README.md` at the commit shall equal what update_readme generates from the command definitions.
Errors: README_NOT_BAZEL_RUN, README_MIRROR_MISSING (contracts/errors.yaml)
Tests: T-100.1 [integration], T-100.2 [integration], T-100.3 [integration], T-100.4 [integration]  (test-cases/cli.yaml)
Traces: upstream #2419, commit ec3d2b67
