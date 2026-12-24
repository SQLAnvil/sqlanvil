import { expect } from "chai";

import { suite, test } from "sa/testing";
import {
  expectContains,
  expectLines,
  expectLineStarting,
  expectNoLeak,
  inCase,
  installCore,
  lines,
  p1,
  removeDir,
  runCli,
  settingsOnlyProject,
  sqlanvilVersion,
  writeFiles,
} from "sa/tests/prd/cli/helpers";

const NO_COLOR = { NO_COLOR: "1" };

/** The graph with one compilation error that the --graph cases store. */
function errorGraph(coreVersion?: string): string {
  const version = coreVersion ? `"sqlanvilCoreVersion":"${coreVersion}",` : "";
  return `{${version}"projectConfig":{"warehouse":"postgres"},"graphErrors":{"compilationErrors":[{"fileName":"definitions/x.sqlx","message":"boom"}]}}`;
}

suite("cli: run --graph, run flags and test, without a warehouse", ({ before, after }) => {
  let core: string;
  before("install @sqlanvil/core", { timeout: 120000 }, async () => {
    core = await installCore();
  });
  after("remove the installed core", () => removeDir(core));

  test(
    "@prd T-074.1 --graph loads the graph, resolved against the current directory",
    inCase(async (c) => {
      const C = sqlanvilVersion();
      const P = c.tempDir();
      const Q = c.tempDir();
      writeFiles(Q, { "g.json": errorGraph(C) });
      const result = await runCli(c, ["run", P, "--graph", "g.json"], { cwd: Q, env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stdout)).to.deep.equal([
        `Loaded compiled graph (core ${C}) from ${Q}/g.json`,
        "",
      ]);
    }),
  );

  test(
    "@prd T-074.2 --graph with --environment is refused",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, { "g.json": errorGraph(sqlanvilVersion()) });
      const result = await runCli(
        c,
        ["run", P, "--graph", `${P}/g.json`, "--environment", "dev"],
        { env: NO_COLOR },
      );
      expect(result.exitCode).to.equal(1);
      expectLines(
        result.stderr,
        "--graph runs a frozen graph: its environment overrides were baked in at compile time. Compile with --environment instead, and pass --credentials explicitly for this run.",
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-074.3 a missing graph file fails",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["run", P, "--graph", `${P}/none.json`]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        `sqlanvil encountered an error: ${P}/none.json does not exist!`,
      );
    }),
  );

  test(
    "@prd T-074.4 a graph file that is not JSON fails",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, { "g.json": "not json" });
      const result = await runCli(c, ["run", P, "--graph", `${P}/g.json`], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLineStarting(result.stderr, `Failed to load compiled graph from ${P}/g.json: `);
    }),
  );

  test(
    "@prd T-074.5 a graph from another core version gets a warning",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, { "g.json": errorGraph("0.1.0") });
      const result = await runCli(c, ["run", P, "--graph", `${P}/g.json`], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLines(
        result.stderr,
        `WARNING: graph was compiled by core 0.1.0; this CLI is ${sqlanvilVersion()}. Recompile the graph if the run misbehaves.`,
      );
      expectLines(result.stdout, `Loaded compiled graph (core 0.1.0) from ${P}/g.json`);
    }),
  );

  test(
    "@prd T-075.1 a run stops on compilation errors before it reads credentials",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, { "g.json": errorGraph() });
      const result = await runCli(c, ["run", P, "--graph", `${P}/g.json`], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stderr)).to.deep.equal([
        "  Compilation errors:",
        "  definitions/x.sqlx: boom",
      ]);
    }),
  );

  test(
    "@prd T-076.2 --dry-run with --graph is refused on postgres",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, { "g.json": '{"projectConfig":{"warehouse":"postgres"}}' });
      const result = await runCli(c, ["run", P, "--graph", `${P}/g.json`, "--dry-run"], {
        env: NO_COLOR,
      });
      expect(result.exitCode).to.equal(1);
      expectLines(
        result.stderr,
        "--dry-run on postgres validates by recompiling the project source, which --graph bypasses. Run `sqlanvil validate` on the project instead.",
      );
    }),
  );

  test(
    "@prd T-077.3 --build-only says which flags it ignores",
    inCase(async (c) => {
      const P = c.tempDir();
      writeFiles(P, { "g.json": errorGraph() });
      const result = await runCli(
        c,
        ["run", P, "--graph", `${P}/g.json`, "--build-only", "--dry-run", "--run-tests"],
        { env: NO_COLOR },
      );
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stderr).slice(0, 2)).to.deep.equal([
        "Note: --dry-run is ignored because --build-only is set",
        "Note: --run-tests is ignored because --build-only is set",
      ]);
    }),
  );

  test(
    "@prd T-078.1 --override-protected needs --full-refresh",
    inCase(async (c) => {
      const result = await runCli(c, ["run", settingsOnlyProject(c), "--override-protected"]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "The --override-protected flag can only be supplied along with --full-refresh.",
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-083.1 test fails on a project with no unit tests",
    inCase(async (c) => {
      const P = p1(c, core, {
        ".df-credentials.json":
          '{"host":"127.0.0.1","port":5432,"database":"postgres","user":"postgres","password":"pw-083-1"}',
      });
      const result = await runCli(c, ["test", P], { env: NO_COLOR });
      expectNoLeak(result.stdout + result.stderr, { password: "pw-083-1" });
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stdout)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled successfully.",
        "",
      ]);
      expect(lines(result.stderr)).to.deep.equal(["No unit tests found."]);
    }),
  );

  test(
    "@prd T-083.4 test reports compilation errors",
    inCase(async (c) => {
      const P = p1(c, core, { "definitions/bad.sqlx": 'config { type: "table" ' });
      const result = await runCli(c, ["test", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, "  Compilation errors:");
      expectLineStarting(result.stderr, "  definitions/bad.sqlx: ");
    }),
  );
});
