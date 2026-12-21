import * as fs from "fs";
import parseDuration from "parse-duration";
import * as path from "path";
import yargs from "yargs";

import { CREDENTIALS_FILENAME } from "sa/cli/api/commands/credentials";
import {
  mergeProjectConfigOverride,
  resolveCredentials,
  resolveEnvironment,
} from "sa/cli/api/commands/environments";
import { parseFilter } from "sa/cli/api/commands/filter";
import { ProjectConfigArgv, ProjectConfigOptions } from "sa/cli/project_config_options";
import { actuallyResolve, assertPathExists } from "sa/cli/util";
import { INamedOption, option, positionalOption } from "sa/cli/yargswrapper";
import { sqlanvil } from "sa/protos/ts";

// Options shared by two or more commands, plus the environment-aware helpers that
// compile/run/test/validate all go through. Command-specific options live next to
// their command under cli/commands/.
//
// Per-command argv interfaces: yargs gained a well-typed API in v12; rather than
// rewrite the data-driven command builder onto the fluent chain, each command's
// handler is annotated with the interface describing exactly the args it reads.
// The `option`/`positionalOption` factories (yargswrapper) capture each flag name
// as a string literal, so `argv[someOption.name]` indexes these interfaces by the
// exact key. Types reflect post-`coerce` values (e.g. timeout: number, project-dir:
// string). Optional members marked `?` are either non-defaulted flags or — noted
// inline — flags a handler reads without declaring (undefined at runtime today).

/** The selection flags (`--actions`/`--tags`/`--filter` plus the include-* modifiers). */
interface SelectionArgv {
  actions?: string[];
  tags?: string[];
  filter?: string;
  "include-deps"?: boolean;
  "include-dependents"?: boolean;
}

export const projectDirOption: INamedOption<yargs.PositionalOptions, "project-dir"> =
  positionalOption("project-dir", {
    describe: "The sqlanvil project directory.",
    default: ".",
    coerce: actuallyResolve,
  });

export const projectDirMustExistOption: INamedOption<yargs.PositionalOptions, "project-dir"> = {
  ...projectDirOption,
  check: (argv: { "project-dir": string; graph?: string }) => {
    assertPathExists(argv[projectDirOption.name]);
    // With --graph the compiled graph IS the project — the directory is only a working dir
    // (credentials, artifacts), so don't require workflow_settings.yaml there.
    if (argv.graph) {
      return;
    }
    const workflowSettingsYamlPath = path.resolve(
      argv[projectDirOption.name],
      "workflow_settings.yaml",
    );
    if (!fs.existsSync(workflowSettingsYamlPath)) {
      throw new Error(
        `${
          argv[projectDirOption.name]
        } does not appear to be a sqlanvil directory (missing workflow_settings.yaml file).`,
      );
    }
  },
};

export const actionsOption: INamedOption<yargs.Options, "actions"> = option("actions", {
  describe:
    "Action names or patterns to select, space- or comma-separated. A bare name matches the " +
    "unqualified name (and errors if it's ambiguous), a qualified schema.name matches exactly, " +
    "and * wildcards are allowed.",
  type: "array",
  coerce: (rawActions: string[] | null) => rawActions.map((actions) => actions.split(",")).flat(),
});

export const tagsOption: INamedOption<yargs.Options, "tags"> = option("tags", {
  describe:
    "Select every action carrying any of these tags, space- or comma-separated. Combines with " +
    "--actions as a union.",
  type: "array",
  coerce: (rawTags: string[] | null) => rawTags.map((tags) => tags.split(",")).flat(),
});

export const filterOption: INamedOption<yargs.Options, "filter"> = option(
  "filter",
  {
    describe:
      "Select actions by tag with a subset of AIP-160 filtering, e.g. 'tags:a AND NOT tags:b'. " +
      "OR binds tighter than AND, so use parentheses when mixing them. Cannot be combined with " +
      "--actions or --tags.",
    type: "string",
  },
  // Upstream #2492: a single, non-empty, parseable expression that isn't combined with the list
  // selectors.
  (argv: Pick<SelectionArgv, "filter" | "actions" | "tags">) => {
    const value: unknown = argv[filterOption.name];
    if (value === undefined) {
      return;
    }
    if (Array.isArray(value)) {
      throw new Error(
        `--${filterOption.name} can only be given once; combine conditions with AND or OR.`,
      );
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(
        `--${filterOption.name} needs a filter expression. A filter starting with "-" must be ` +
          `written --${filterOption.name}=-tags:x.`,
      );
    }
    const conflicting = [actionsOption, tagsOption].filter(
      (selector) => argv[selector.name] !== undefined,
    );
    if (conflicting.length > 0) {
      throw new Error(
        `--${filterOption.name} cannot be combined with ` +
          `${conflicting.map((selector) => `--${selector.name}`).join(" or ")}.`,
      );
    }
    parseFilter(value);
  },
);

// It would be nice to use yargs' "implies" to implement this, but it doesn't work for some reason.
function requireSelection(
  name: string,
  argv: Pick<SelectionArgv, "actions" | "tags" | "filter">,
  flagValue: unknown,
) {
  if (flagValue && !(argv.actions || argv.tags || argv.filter)) {
    throw new Error(
      `The --${name} flag should only be supplied along with --${actionsOption.name}, ` +
        `--${tagsOption.name} or --${filterOption.name}.`,
    );
  }
}

export const includeDepsOption: INamedOption<yargs.Options, "include-deps"> = option(
  "include-deps",
  {
    describe:
      "Also select everything the selected actions depend on, transitively. Requires " +
      "--actions, --tags or --filter.",
    type: "boolean",
  },
  (argv: Pick<SelectionArgv, "include-deps" | "actions" | "tags" | "filter">) =>
    requireSelection(includeDepsOption.name, argv, argv[includeDepsOption.name]),
);

export const includeDependentsOption: INamedOption<yargs.Options, "include-dependents"> = option(
  "include-dependents",
  {
    describe:
      "Also select everything downstream of the selected actions, transitively. Requires " +
      "--actions, --tags or --filter.",
    type: "boolean",
  },
  (argv: Pick<SelectionArgv, "include-dependents" | "actions" | "tags" | "filter">) =>
    requireSelection(includeDependentsOption.name, argv, argv[includeDependentsOption.name]),
);

export const credentialsOption: INamedOption<yargs.Options, "credentials"> = option(
  "credentials",
  {
    describe:
      "Path to the credentials file, relative to the project directory. An explicit " +
      "--credentials beats the environment's credentials:, which beats the default.",
    type: "string",
    default: CREDENTIALS_FILENAME,
  },
  (argv: { "project-dir": string; credentials: string }) => {
    getCredentialsPath(argv[projectDirOption.name], argv.credentials);
  },
);

export const jsonOutputOption: INamedOption<yargs.Options, "json"> = option("json", {
  describe: "Outputs the result as JSON instead of human-readable text.",
  type: "boolean",
  default: false,
});

export const timeoutOption: INamedOption<yargs.Options, "timeout"> = option("timeout", {
  describe: "Maximum compilation time, e.g. '30s' or '10m'.",
  type: "string",
  default: null,
  coerce: (rawTimeoutString: string | null) =>
    rawTimeoutString ? parseDuration(rawTimeoutString) : null,
});

// Declared as the positive `artifacts` so yargs' own boolean negation produces the documented
// `--no-artifacts`. Declaring "no-artifacts" instead made yargs read the flag as a negation of an
// undeclared `artifacts` and reject it in strict mode ("Unknown argument: artifacts").
export const artifactsOption: INamedOption<yargs.Options, "artifacts"> = option("artifacts", {
  describe:
    "Write the queryable Parquet artifacts under target/ (the catalog on compile, run history " +
    "on run). --no-artifacts skips them.",
  type: "boolean",
  default: true,
});

export const quietCompileOption: INamedOption<yargs.Options, "quiet"> = option("quiet", {
  describe: "Less verbose output. Mutually exclusive with --verbose.",
  type: "boolean",
  default: false,
});

export function getCredentialsPath(projectDir: string, credentialsPath: string) {
  return actuallyResolve(projectDir, credentialsPath);
}

// projectConfigOverride that layers the named environment (if any) under the CLI
// flags. Used by compile/run/test.
export function projectConfigOverrideWithEnvironment(
  projectDir: string,
  argv: ProjectConfigArgv,
): sqlanvil.IProjectConfig {
  const cliOverride = ProjectConfigOptions.constructProjectConfigOverride(argv);
  if (!argv[ProjectConfigOptions.environment.name]) {
    return cliOverride;
  }
  const { configOverride } = resolveEnvironment(
    projectDir,
    argv[ProjectConfigOptions.environment.name],
  );
  return mergeProjectConfigOverride(configOverride, cliOverride);
}

// Resolved absolute credentials path, applying --credentials > env > default. Used
// by run/test.
export function credentialsPathWithEnvironment(projectDir: string, argv: any): string {
  const envCredentials = argv[ProjectConfigOptions.environment.name]
    ? resolveEnvironment(projectDir, argv[ProjectConfigOptions.environment.name]).credentials
    : undefined;
  const chosen = resolveCredentials(
    envCredentials,
    argv[credentialsOption.name],
    CREDENTIALS_FILENAME,
  );
  return getCredentialsPath(projectDir, chosen);
}
