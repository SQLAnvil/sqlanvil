import { CLI_COMMANDS, helpCommand } from "sa/cli/commands";
import { printError } from "sa/cli/console";
import { createYargsCli } from "sa/cli/yargswrapper";

process.on("unhandledRejection", async (reason: unknown) => {
  printError(`Unhandled promise rejection: ${(reason as Error)?.stack || reason}`);
});

// Each command lives in cli/commands/<name>_command.ts; options shared across commands
// are in cli/common_options.ts and the workflow_settings overrides in
// cli/project_config_options.ts. This file only registers them; the order (= help order) is
// CLI_COMMANDS in cli/commands/index.ts.
export function runCli() {
  const yargsInstance = createYargsCli({
    commands: [helpCommand, ...CLI_COMMANDS],
  })
    .scriptName("sqlanvil")
    .strict()
    .wrap(null)
    .recommendCommands()
    .fail(async (msg: string, err: Error) => {
      if (!!err && err.name === "VMError" && err.message.includes("Cannot find module")) {
        printError("Could not find NPM dependencies. Have you run 'sqlanvil install'?");
      } else {
        const message = err?.message ? err.message.split("\n")[0] : msg;
        printError(`sqlanvil encountered an error: ${message}`);
        if (err?.stack) {
          printError(err.stack);
        }
      }
      process.exit(1);
    });

  // yargs 17 (upstream #2582): running a command returns a promise, since command handlers are
  // async. Errors are reported by .fail() above; don't leave the rejected promise unhandled.
  const parsed = yargsInstance.parse();
  if (parsed instanceof Promise) {
    parsed.catch((): undefined => undefined);
  } else if (!parsed._[0]) {
    // If no command is specified, show top-level help string.
    yargsInstance.showHelp();
  }
}
