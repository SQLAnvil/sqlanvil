import { expect } from "chai";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  dfVersion,
  exists,
  expectContains,
  expectContainsNo,
  expectInOrder,
  expectLeaksNone,
  expectLines,
  inCase,
  installCore,
  lines,
  p1,
  p3,
  removeDir,
  runCli,
  settingsOnlyProject,
  snapshot,
  sortedTableNames,
  sqlanvilVersion,
  writeFiles,
} from "sa/tests/prd/cli/helpers";
import { failIfSeen, knownFailing } from "sa/tests/prd/cli/known_failing";

const NO_COLOR = { NO_COLOR: "1" };

const NO_UNIT_TESTS = "No unit tests found.";

const DEV_SCHEMA_SUFFIX = ["environments:", "  dev:", "    schemaSuffix: dev"];

function credentials(password: string): string {
  return `{"host":"127.0.0.1","port":5432,"database":"postgres","user":"postgres","password":"${password}"}`;
}

suite("cli: top level, project directory and shared flags", ({ before, after }) => {
  let core: string;
  before("install @sqlanvil/core", { timeout: 120000 }, async () => {
    core = await installCore();
  });
  after("remove the installed core", () => removeDir(core));

  test(
    "@prd T-044.1 --version prints the CLI and Dataform core versions",
    inCase(async (c) => {
      const result = await runCli(c, ["--version"]);
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        `sqlanvil ${sqlanvilVersion()} (Dataform core ${dfVersion()})`,
      );
    }),
  );

  test(
    "@prd T-045.1 help prints the usage line of each command",
    inCase(async (c) => {
      const result = await runCli(c, ["help"]);
      expect(result.exitCode).to.equal(0);
      expectContains(
        result.stdout,
        "sqlanvil [command]",
        "sqlanvil init [project-dir] [default-database] [default-location]",
        "sqlanvil compile [project-dir]",
        "sqlanvil run [project-dir]",
        "sqlanvil format [project-dir]",
      );
    }),
  );

  test(
    "@prd T-045.2 help format equals format --help",
    inCase(async (c) => {
      const a = await runCli(c, ["help", "format"]);
      const b = await runCli(c, ["format", "--help"]);
      expect(a.exitCode).to.equal(0);
      expect(b.exitCode).to.equal(0);
      expect(a.stdout).to.equal(b.stdout);
      expectContains(
        a.stdout,
        "Format the project's .sqlx and .js files in place.",
        "--check",
        "--ignore-js-files",
        "Change nothing; exit 1 if any file would be reformatted.",
      );
    }),
  );

  test(
    "@prd T-045.3 no command prints the help on stderr",
    inCase(async (c) => {
      const result = await runCli(c, []);
      expect(result.exitCode).to.equal(0);
      expectContains(
        result.stderr,
        "sqlanvil compile [project-dir]",
        "sqlanvil run [project-dir]",
      );
    }),
  );

  test(
    "@prd T-045.4 help lists the commands in order",
    inCase(async (c) => {
      const result = await runCli(c, ["help"]);
      expect(result.exitCode).to.equal(0);
      expectInOrder(result.stdout, [
        "sqlanvil help [command]",
        "sqlanvil init [project-dir] [default-database] [default-location]",
        "sqlanvil install [project-dir]",
        "sqlanvil init-creds [project-dir]",
        "sqlanvil compile [project-dir]",
        "sqlanvil test [project-dir]",
        "sqlanvil validate [project-dir]",
        "sqlanvil run [project-dir]",
        "sqlanvil query [sql] [project-dir]",
        "sqlanvil inspect [project-dir]",
        "sqlanvil docs [project-dir]",
        "sqlanvil format [project-dir]",
        "sqlanvil introspect <connection> <tableRef> [project-dir]",
        "sqlanvil migrate-dataform <source-dir> <out-dir>",
        "sqlanvil migrate-fix [project-dir]",
      ]);
    }),
  );

  test(
    "@prd T-046.1 an unknown flag fails and runs nothing",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const before046 = snapshot(P);
      const result = await runCli(c, ["format", P, "--bogus"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, "Unknown argument: bogus");
      expect(result.stdout).to.equal("");
      expect(snapshot(P)).to.deep.equal(before046);
    }),
  );

  test(
    "@prd T-046.2 a near-miss command gets a suggestion",
    inCase(async (c) => {
      const result = await runCli(c, ["compil"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, "Did you mean compile?");
    }),
  );

  test(
    "@prd T-047.1 a failed flag check prints the error and its stack",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const result = await runCli(c, ["compile", P, "--schema-suffix", "bad-suffix"], {
        env: NO_COLOR,
      });
      const message =
        "--schema-suffix should contain only alphanumeric characters and/or underscores.";
      expect(result.exitCode).to.equal(1);
      const stderr = lines(result.stderr);
      expect(stderr[0]).to.equal(`sqlanvil encountered an error: ${message}`);
      expect(stderr[1]).to.equal(`Error: ${message}`);
      expect(stderr[2]).to.contain("    at ");
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-047.2 known-failing E-030 a missing npm package gets the install hint, a missing file does not",
    knownFailing(
      "E-030",
      inCase(async (c) => {
        const missingPackage = await runCli(
          c,
          [
            "compile",
            p1(c, core, { "definitions/dep.js": 'require("sqlanvil-no-such-package");' }),
          ],
          { env: NO_COLOR },
        );
        const missingFile = await runCli(
          c,
          ["compile", p1(c, core, { "definitions/dep.js": 'require("./no_such_file");' })],
          { env: NO_COLOR },
        );
        failIfSeen(
          missingPackage.stderr.includes("Cannot find module 'sqlanvil-no-such-package'") &&
            !missingPackage.stderr.includes("Could not find NPM dependencies"),
          "stderr names the missing package without the install hint",
        );
        expect(missingPackage.exitCode).to.equal(1);
        expect(missingFile.exitCode).to.equal(1);
        expectContains(
          missingPackage.stderr,
          "Could not find NPM dependencies. Have you run 'sqlanvil install'?",
        );
        expectContainsNo(missingFile.stderr, "Could not find NPM dependencies");
      }),
    ),
  );

  test(
    "@prd T-050.1 the project directory defaults to the current directory",
    inCase(async (c) => {
      const P = p1(c, core);
      const result = await runCli(c, ["compile", "--no-artifacts"], { cwd: P, env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled 1 action(s).",
        "1 dataset(s):",
        "  analytics.t1 [table]",
      ]);
    }),
  );

  test(
    "@prd T-050.2 a leading ~ is the home directory",
    inCase(async (c) => {
      const Q = c.tempDir();
      const result = await runCli(c, ["compile", "~/missing"], { env: { HOME: Q, ...NO_COLOR } });
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        `sqlanvil encountered an error: ${Q}/missing does not exist!`,
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-050.3 a missing project directory fails format",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["format", `${P}/missing`], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        `sqlanvil encountered an error: ${P}/missing does not exist!`,
      );
      expect(result.stdout).to.equal("");
      expect(snapshot(P)).to.deep.equal({});
    }),
  );

  test(
    "@prd T-050.4 a directory without workflow_settings.yaml fails test",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["test", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        `sqlanvil encountered an error: ${P} does not appear to be a sqlanvil directory (missing workflow_settings.yaml file).`,
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-050.5 run --graph needs no workflow_settings.yaml",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, {
        "graph.json":
          '{"projectConfig":{"warehouse":"postgres"},"graphErrors":{"compilationErrors":[{"fileName":"definitions/x.sqlx","message":"boom"}]}}',
      });
      const result = await runCli(c, ["run", P, "--graph", `${P}/graph.json`], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stdout).slice(0, 2)).to.deep.equal([
        `Loaded compiled graph (core unknown) from ${P}/graph.json`,
        "",
      ]);
      expectContainsNo(result.stderr, "does not appear to be a sqlanvil directory");
    }),
  );

  test(
    "@prd T-051.1 list flags take spaces and commas",
    inCase(async (c) => {
      const P = p3(c, core);
      const compile = ["compile", P, "--json", "--no-artifacts", "--actions"];
      const a = await runCli(c, [...compile, "up,mid", "down"]);
      const b = await runCli(c, [...compile, "up", "mid"]);
      expect(a.exitCode).to.equal(0);
      expect(b.exitCode).to.equal(0);
      expect(sortedTableNames(a.stdout)).to.deep.equal(["down", "mid", "up"]);
      expect(sortedTableNames(b.stdout)).to.deep.equal(["mid", "up"]);
    }),
  );

  test(
    "@prd T-052.1 --filter given twice fails",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const result = await runCli(c, ["compile", P, "--filter", "tags:a", "--filter", "tags:b"]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "--filter can only be given once; combine conditions with AND or OR.",
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-052.2 a blank --filter fails",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const result = await runCli(c, ["compile", P, "--filter=  "]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        '--filter needs a filter expression. A filter starting with "-" must be written --filter=-tags:x.',
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-052.3 --filter cannot be combined with --actions or --tags",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const compile = ["compile", P, "--filter", "tags:a"];
      const a = await runCli(c, [...compile, "--tags", "b"]);
      const b = await runCli(c, [...compile, "--actions", "x", "--tags", "b"]);
      expect(a.exitCode).to.equal(1);
      expect(b.exitCode).to.equal(1);
      expectContains(a.stderr, "--filter cannot be combined with --tags.");
      expectContains(b.stderr, "--filter cannot be combined with --actions or --tags.");
      expect(a.stdout).to.equal("");
      expect(b.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-053.1 --include-deps and --include-dependents need a selection",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const a = await runCli(c, ["compile", P, "--include-deps"]);
      const b = await runCli(c, ["run", P, "--include-dependents"]);
      expect(a.exitCode).to.equal(1);
      expect(b.exitCode).to.equal(1);
      expectContains(
        a.stderr,
        "The --include-deps flag should only be supplied along with --actions, --tags or --filter.",
      );
      expectContains(
        b.stderr,
        "The --include-dependents flag should only be supplied along with --actions, --tags or --filter.",
      );
      expect(a.stdout).to.equal("");
      expect(b.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-054.1 --timeout bounds the compilation",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--json", "--timeout", "1ms"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, "Compilation timed out after 0.001 seconds.");
    }),
  );

  test(
    "@prd T-055.1 the project-config flags override workflow_settings.yaml",
    inCase(async (c) => {
      const result = await runCli(c, [
        "compile",
        p1(c, core),
        "--json",
        "--no-artifacts",
        "--default-database",
        "db1",
        "--default-schema",
        "other",
        "--assertion-schema",
        "checks",
        "--database-suffix",
        "dsx",
        "--schema-suffix",
        "dev",
        "--table-prefix",
        "pre",
        "--disable-assertions",
        "--default-reservation",
        "res1",
      ]);
      expect(result.exitCode).to.equal(0);
      expect(JSON.parse(result.stdout).projectConfig).to.deep.include({
        assertionSchema: "checks",
        databaseSuffix: "dsx",
        defaultDatabase: "db1",
        defaultReservation: "res1",
        defaultSchema: "other",
        disableAssertions: true,
        schemaSuffix: "dev",
        tablePrefix: "pre",
      });
    }),
  );

  test(
    "@prd T-055.2 --vars sets the project config's vars",
    inCase(async (c) => {
      const result = await runCli(c, [
        "compile",
        p1(c, core),
        "--json",
        "--no-artifacts",
        "--vars=env=staging,region=eu",
      ]);
      expect(result.exitCode).to.equal(0);
      expect(JSON.parse(result.stdout).projectConfig.vars).to.deep.include({
        env: "staging",
        region: "eu",
      });
    }),
  );

  test(
    "@prd T-055.3 --schema-suffix refuses a dash",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const result = await runCli(c, ["compile", P, "--schema-suffix", "pr-1"]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "--schema-suffix should contain only alphanumeric characters and/or underscores.",
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-056.1 --environment applies, and a flag beside it wins",
    inCase(async (c) => {
      const P = p1(c, core, {}, DEV_SCHEMA_SUFFIX);
      const compile = ["compile", P, "--json", "--no-artifacts", "--environment", "dev"];
      const a = await runCli(c, compile);
      const b = await runCli(c, [...compile, "--schema-suffix", "pr1"]);
      expect(a.exitCode).to.equal(0);
      expect(b.exitCode).to.equal(0);
      expect(JSON.parse(a.stdout).projectConfig.schemaSuffix).to.equal("dev");
      expect(JSON.parse(b.stdout).projectConfig.schemaSuffix).to.equal("pr1");
    }),
  );

  test(
    "@prd T-056.2 an unknown environment fails",
    inCase(async (c) => {
      const P = p1(c, core, {}, DEV_SCHEMA_SUFFIX);
      const result = await runCli(c, ["compile", P, "--environment", "nope"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, 'Environment "nope" not found');
    }),
  );

  test(
    "@prd T-057.1 --credentials is resolved against the project directory",
    inCase(async (c) => {
      const P = p1(c, core, { "creds/pg.json": credentials("pw-057-1") });
      const result = await runCli(c, ["test", P, "--credentials", "creds/pg.json"], {
        cwd: P,
        env: NO_COLOR,
      });
      await expectLeaksNone(result, P, { password: "pw-057-1" });
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, NO_UNIT_TESTS);
    }),
  );

  test(
    "@prd T-057.2 the environment's credentials file is read",
    inCase(async (c) => {
      const P = p1(c, core, { "creds/pg.json": credentials("pw-057-2") }, [
        "environments:",
        "  dev:",
        "    credentials: creds/pg.json",
      ]);
      const result = await runCli(c, ["test", P, "--environment", "dev"], {
        cwd: P,
        env: NO_COLOR,
      });
      await expectLeaksNone(result, P, { password: "pw-057-2" });
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, NO_UNIT_TESTS);
    }),
  );

  test(
    "@prd T-057.3 the default is .df-credentials.json in the project directory",
    inCase(async (c) => {
      const P = p1(c, core, { ".df-credentials.json": credentials("pw-057-3") });
      const result = await runCli(c, ["test", P], { cwd: P, env: NO_COLOR });
      await expectLeaksNone(result, P, { password: "pw-057-3" });
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, NO_UNIT_TESTS);
    }),
  );

  test(
    "@prd T-057.4 known-failing E-028 an explicit --credentials .df-credentials.json beats the environment's",
    knownFailing(
      "E-028",
      inCase(async (c) => {
        const P = p1(c, core, { ".df-credentials.json": credentials("pw-057-4") }, [
          "environments:",
          "  dev:",
          "    credentials: creds/missing.json",
        ]);
        expect(exists(path.join(P, "creds/missing.json"))).to.equal(false);
        const result = await runCli(
          c,
          ["test", P, "--environment", "dev", "--credentials", ".df-credentials.json"],
          { cwd: P, env: NO_COLOR },
        );
        await expectLeaksNone(result, P, { password: "pw-057-4" });
        failIfSeen(
          result.stderr.includes("Missing credentials JSON file") &&
            result.stderr.includes("creds/missing.json"),
          "the environment's credentials file is reported missing",
        );
        expect(result.exitCode).to.equal(1);
        expectLines(result.stderr, NO_UNIT_TESTS);
      }),
    ),
  );
});
