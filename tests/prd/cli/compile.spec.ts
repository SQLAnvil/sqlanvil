import { expect } from "chai";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  Case,
  countOf,
  exists,
  expectContains,
  expectContainsNo,
  expectLines,
  expectLineStarting,
  finish,
  inCase,
  installCore,
  lines,
  p1,
  p3,
  read,
  removeDir,
  runCli,
  settingsOnlyProject,
  sleep,
  sortedTableNames,
  sqlanvilVersion,
  startCli,
  text,
  waitUntil,
  writeFiles,
} from "sa/tests/prd/cli/helpers";
import { failIfSeen, knownFailing } from "sa/tests/prd/cli/known_failing";

const NO_COLOR = { NO_COLOR: "1" };
const ESC = "\u001b";
const BAD_SQLX = { "definitions/bad.sqlx": 'config { type: "table" ' };
const WATCHING = "Watching for changes...";

const T1_SUMMARY = [
  "Compiling...",
  "",
  "Compiled 1 action(s).",
  "1 dataset(s):",
  "  analytics.t1 [table]",
];

function targetKey(target: any): string {
  return JSON.stringify([target.database || "", target.schema || "", target.name || ""]);
}

function mermaidId(target: any): string {
  return `n${createHash("sha256").update(targetKey(target)).digest("hex").slice(0, 8)}`;
}

function isJson(output: string): boolean {
  try {
    JSON.parse(output);
    return true;
  } catch {
    return false;
  }
}

/** Starts compile --watch, and collects its stdout as it comes. */
function startWatch(c: Case, P: string, env: { [name: string]: string }) {
  const child = startCli(c, ["compile", P, "--watch", "--no-artifacts"], { env });
  const seen = { stdout: "" };
  child.stdout.on("data", (chunk) => (seen.stdout += String(chunk)));
  const watchingLines = () => countOf(seen.stdout, WATCHING);
  return { child, result: finish(c, child), watchingLines };
}

suite("cli: compile", ({ before, after }) => {
  let core: string;
  before("install @sqlanvil/core", { timeout: 120000 }, async () => {
    core = await installCore();
  });
  after("remove the installed core", () => removeDir(core));

  test(
    "@prd T-048.1 output larger than the pipe buffer is not cut off",
    inCase(async (c) => {
      const P = p1(c, core, {
        "definitions/many.js":
          'for (let i = 0; i < 2000; i++) { publish("wide_table_" + i).query("SELECT 1 AS id"); }',
      });
      const result = await runCli(c, ["compile", P, "--json", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      expect(Buffer.byteLength(result.stdout)).to.be.above(65536);
      expect(JSON.parse(result.stdout).tables.length).to.equal(2001);
    }),
  );

  test(
    "@prd T-049.1 NO_COLOR=0 keeps the ANSI codes",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--no-artifacts"], {
        env: { NO_COLOR: "0" },
      });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "Compiling...",
        "",
        `${ESC}[32mCompiled 1 action(s).${ESC}[0m`,
        "1 dataset(s):",
        `  ${ESC}[36manalytics.t1${ESC}[0m [table]`,
      ]);
    }),
  );

  test(
    "@prd T-049.2 NO_COLOR=TRUE removes the ANSI codes",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--no-artifacts"], {
        env: { NO_COLOR: "TRUE" },
      });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal(T1_SUMMARY);
      expectContainsNo(result.stdout, `${ESC}[`);
    }),
  );

  test(
    "@prd T-049.3 errors go to stderr and the other messages to stdout",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core, BAD_SQLX)], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectContains(result.stdout, "Compiled ");
      expectContainsNo(result.stderr, "Compiled ");
      expectLines(result.stderr, "  Compilation errors:");
      expectContainsNo(result.stdout, "Compilation errors:");
    }),
  );

  test(
    "@prd T-058.1 the summary of a one-table project",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core)], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal(T1_SUMMARY);
      expect(result.stderr).to.equal("");
    }),
  );

  test(
    "@prd T-058.2 the summary counts operations and marks disabled actions",
    inCase(async (c) => {
      const P = p1(c, core, {
        "definitions/op1.sqlx": 'config { type: "operations" }\nSELECT 1',
        "definitions/t2.sqlx": 'config { type: "view", disabled: true }\nSELECT 2 AS id',
      });
      const result = await runCli(c, ["compile", P, "--no-artifacts"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        "Compiled 3 action(s).",
        "2 dataset(s):",
        "  analytics.t1 [table]",
        "  analytics.t2 [view] [disabled]",
        "1 operation(s):",
        "  analytics.op1",
      );
    }),
  );

  test(
    "@prd T-058.3 known-failing E-040 the summary counts exports, imports and scripts, not declarations",
    knownFailing(
      "E-040",
      inCase(async (c) => {
        const P = p1(c, core, {
          "definitions/actions.yaml":
            "actions:\n  - python:\n      name: s1\n      file: s1.py\n",
          "definitions/d1.sqlx": 'config { type: "declaration", schema: "raw", name: "d1" }',
          "definitions/e1.sqlx":
            'config { type: "export", export: { location: "<P>/out/", format: "parquet" } }\nSELECT 1 AS id',
          "definitions/i1.sqlx":
            'config { type: "import", import: { location: "<P>/data/i1.csv", format: "csv" } }',
          "s1.py": "print(1)",
        });
        const result = await runCli(c, ["compile", P, "--no-artifacts"], { env: NO_COLOR });
        failIfSeen(
          lines(result.stdout).includes("Compiled 1 action(s)."),
          "stdout counts only the dataset",
        );
        expect(result.exitCode).to.equal(0);
        expectLines(
          result.stdout,
          "Compiled 4 action(s).",
          "1 dataset(s):",
          "1 export(s):",
          "1 import(s):",
          "1 script(s):",
        );
        expectLineStarting(result.stdout, "  analytics.e1", "  analytics.i1", "  analytics.s1");
        expectContainsNo(result.stdout, "raw.d1");
      }),
    ),
  );

  test(
    "@prd T-059.1 --quiet prints counts only",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--quiet", "--no-artifacts"], {
        env: NO_COLOR,
      });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled 1 action(s).",
        "1 dataset(s).",
      ]);
    }),
  );

  test(
    "@prd T-059.2 --quiet shortens an Unexpected identifier error",
    inCase(async (c) => {
      const P = p1(c, core, {
        "definitions/bad.sqlx": 'config { type: "table" tags: ["x"] }\nSELECT 1',
      });
      const result = await runCli(c, ["compile", P, "--quiet"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, "  Compilation errors:");
      expectContains(result.stderr, "  definitions/bad.sqlx: ", "Unexpected identifier");
      const stderr = lines(result.stderr);
      const afterHeader = stderr.slice(stderr.indexOf("  Compilation errors:") + 1);
      expect(afterHeader.length).to.be.at.most(3);
    }),
  );

  test(
    "@prd T-059.3 --quiet and --verbose are exclusive",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const result = await runCli(c, ["compile", P, "--quiet", "--verbose"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, "Arguments --verbose and --quiet are mutually exclusive.");
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-059.4 known-failing E-031 --quiet prints an error's message alone, or its stack without one",
    knownFailing(
      "E-031",
      inCase(async (c) => {
        const P = p1(c, core, {
          "definitions/boom.js": 'throw new Error("boom 059");',
          "definitions/empty.js": 'throw new Error("");',
        });
        const result = await runCli(c, ["compile", P, "--quiet"], { env: NO_COLOR });
        failIfSeen(
          lines(result.stderr).includes("  definitions/boom.js: boom 059 "),
          "the quiet line of definitions/boom.js ends with a trailing space",
        );
        expect(result.exitCode).to.equal(1);
        expectLines(result.stderr, "  definitions/boom.js: boom 059");
        expectLineStarting(result.stderr, "  definitions/empty.js: Error");
      }),
    ),
  );

  test(
    "@prd T-060.1 --json prints only the graph, indented four spaces",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--json", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      expect(JSON.parse(result.stdout).tables[0].target.name).to.equal("t1");
      expect(lines(result.stdout)[1].startsWith('    "')).to.equal(true);
      expectContainsNo(result.stdout, "Compiling...");
    }),
  );

  test(
    "@prd T-060.2 --json leaves out default values",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--json", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      const table = JSON.parse(result.stdout).tables[0];
      expect(table.target.name).to.equal("t1");
      expect(Object.keys(table)).not.to.include("disabled");
    }),
  );

  test(
    "@prd T-061.1 --dot prints the dependency graph without ANSI codes",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p3(c, core), "--dot", "--no-artifacts"], {
        env: { NO_COLOR: "0" },
      });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)[0]).to.equal("digraph {");
      expectLines(
        result.stdout,
        '"analytics.up" [label="analytics.up [table]"];',
        '"analytics.mid" [label="analytics.mid [table]"];',
        '"analytics.down" [label="analytics.down [table]"];',
        '"analytics.up" -> "analytics.mid";',
        '"analytics.mid" -> "analytics.down";',
        "}",
      );
      expectContainsNo(result.stdout, `${ESC}[`);
    }),
  );

  test(
    "@prd T-061.2 --dot escapes quotes and backslashes",
    inCase(async (c) => {
      const result = await runCli(c, [
        "compile",
        p1(c, core),
        "--dot",
        "--no-artifacts",
        "--table-prefix",
        'q"b\\s',
      ]);
      expect(result.exitCode).to.equal(0);
      expectContains(result.stdout, 'q\\"b\\\\s');
      expectContainsNo(result.stdout, 'q"b');
    }),
  );

  test(
    "@prd T-062.1 --mermaid prints the selected action and its outside dependency",
    inCase(async (c) => {
      const P = p3(c, core);
      const json = await runCli(c, ["compile", P, "--json", "--no-artifacts"]);
      const targets = JSON.parse(json.stdout).tables.map((table: any) => table.target);
      const target = (name: string) => ({
        database: targets.find((t: any) => t.name === name).database,
        name,
        schema: "analytics",
      });
      const result = await runCli(c, [
        "compile",
        P,
        "--mermaid",
        "--no-artifacts",
        "--actions",
        "mid",
      ]);
      const nodes = [
        { key: targetKey(target("mid")), line: `  ${mermaidId(target("mid"))}["analytics.mid [table]"]` },
        { key: targetKey(target("up")), line: `  ${mermaidId(target("up"))}["analytics.up"]` },
      ].sort((a, b) => (a.key < b.key ? -1 : 1));
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "graph LR",
        ...nodes.map((node) => node.line),
        `  ${mermaidId(target("up"))} --> ${mermaidId(target("mid"))}`,
      ]);
      expect(result.stderr).to.equal("");
    }),
  );

  test(
    "@prd T-062.2 a node ID is the hash of its target",
    inCase(async (c) => {
      const P = p3(c, core);
      const json = await runCli(c, ["compile", P, "--json", "--no-artifacts"]);
      const expected = JSON.parse(json.stdout).tables.map(
        (table: any) =>
          `${mermaidId(table.target)} ${table.target.schema}.${table.target.name} [table]`,
      );
      const result = await runCli(c, ["compile", P, "--mermaid", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      const nodes = lines(result.stdout)
        .map((line) => /^ {2}(\S+)\["(.*)"\]$/.exec(line))
        .filter((match) => match !== null);
      expect(nodes.map((match) => `${match[1]} ${match[2]}`)).to.have.members(expected);
      expect(new Set(nodes.map((match) => match[1])).size).to.equal(nodes.length);
    }),
  );

  test(
    "@prd T-062.3 --mermaid escapes label characters",
    inCase(async (c) => {
      const result = await runCli(c, [
        "compile",
        p1(c, core),
        "--mermaid",
        "--no-artifacts",
        "--table-prefix",
        "a:b$",
      ]);
      expect(result.exitCode).to.equal(0);
      expectContains(result.stdout, "a#58;b#36;");
      expectContainsNo(result.stdout, "a:b");
    }),
  );

  test(
    "@prd T-062.4 --mermaid warns about a diagram over Mermaid's limits",
    inCase(async (c) => {
      const P = p1(c, core, {
        "definitions/fan.js":
          'for (let i = 0; i < 501; i++) { publish("fan_" + i).query(ctx => `SELECT * FROM ${ctx.ref("t1")}`); }',
      });
      const compile = ["compile", P, "--mermaid", "--no-artifacts"];
      const a = await runCli(c, compile, { env: NO_COLOR });
      const b = await runCli(c, [...compile, "--actions", "fan_1"], { env: NO_COLOR });
      expect(a.exitCode).to.equal(0);
      expect(b.exitCode).to.equal(0);
      expect(a.stderr.startsWith("Warning: this diagram has 501 edges and ")).to.equal(true);
      expectContains(
        a.stderr,
        "characters, which exceeds Mermaid's default limits (500 edges, 50000 characters), so many renderers (including GitHub) may refuse it. Use --actions or --tags to print part of the graph.",
      );
      expect(b.stderr).to.equal("");
    }),
  );

  test(
    "@prd T-063.1 --json and --dot are exclusive",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", settingsOnlyProject(c), "--json", "--dot"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, "Arguments --json and --dot are mutually exclusive.");
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-063.2 --mermaid is exclusive with --json",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", settingsOnlyProject(c), "--mermaid", "--json"]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "Argument --mermaid is mutually exclusive with --json and --dot.",
      );
      expect(result.stdout).to.equal("");
    }),
  );

  test(
    "@prd T-064.1 the selection flags filter the printed graph",
    inCase(async (c) => {
      const compile = ["compile", p3(c, core), "--json", "--no-artifacts"];
      const a = await runCli(c, [...compile, "--actions", "mid"]);
      const b = await runCli(c, [...compile, "--actions", "mid", "--include-deps"]);
      const down = await runCli(c, [...compile, "--actions", "mid", "--include-dependents"]);
      const d = await runCli(c, [...compile, "--tags", "daily"]);
      expect([a, b, down, d].map((result) => result.exitCode)).to.deep.equal([0, 0, 0, 0]);
      expect(sortedTableNames(a.stdout)).to.deep.equal(["mid"]);
      expect(sortedTableNames(b.stdout)).to.deep.equal(["mid", "up"]);
      expect(sortedTableNames(down.stdout)).to.deep.equal(["down", "mid"]);
      expect(sortedTableNames(d.stdout)).to.deep.equal(["up"]);
    }),
  );

  test(
    "@prd T-064.2 --filter selects by tag",
    inCase(async (c) => {
      const result = await runCli(c, [
        "compile",
        p3(c, core),
        "--json",
        "--no-artifacts",
        "--filter",
        "tags:daily",
      ]);
      expect(result.exitCode).to.equal(0);
      expect(sortedTableNames(result.stdout)).to.deep.equal(["up"]);
    }),
  );

  test(
    "@prd T-064.3 a selection that matches nothing prints no tables",
    inCase(async (c) => {
      const result = await runCli(c, [
        "compile",
        p3(c, core),
        "--json",
        "--no-artifacts",
        "--tags",
        "nope",
      ]);
      expect(result.exitCode).to.equal(0);
      const graph = JSON.parse(result.stdout);
      if ("tables" in graph) {
        expect(graph.tables).to.deep.equal([]);
      }
    }),
  );

  test(
    "@prd T-064.4 a graph with compilation errors is not filtered",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p3(c, core, BAD_SQLX), "--actions", "up"], {
        env: NO_COLOR,
      });
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stdout,
        "  analytics.up [table]",
        "  analytics.mid [table]",
        "  analytics.down [table]",
      );
    }),
  );

  test(
    "@prd T-065.1 compilation errors are reported and nothing is written",
    inCase(async (c) => {
      const P = p1(c, core, BAD_SQLX);
      const result = await runCli(c, ["compile", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stdout).slice(-1)).to.deep.equal([""]);
      expectLines(result.stderr, "  Compilation errors:");
      expectLineStarting(result.stderr, "  definitions/bad.sqlx: ");
      expect(exists(P, "target")).to.equal(false);
    }),
  );

  test(
    "@prd T-066.1 a clean compile writes the catalog in every format",
    inCase(async (c) => {
      for (const flags of [[], ["--dot"]]) {
        const P = p1(c, core);
        const result = await runCli(c, ["compile", P, ...flags]);
        expect(result.exitCode).to.equal(0);
        for (const name of ["actions", "dependencies", "columns"]) {
          expect(exists(P, `target/catalog/${name}.parquet`), name).to.equal(true);
        }
      }
    }),
  );

  test(
    "@prd T-066.2 --no-artifacts writes nothing",
    inCase(async (c) => {
      const P = p1(c, core);
      const result = await runCli(c, ["compile", P, "--json", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      expectContainsNo(result.stderr, "Unknown argument");
      expect(exists(P, "target")).to.equal(false);
    }),
  );

  test(
    "@prd T-066.3 a catalog that cannot be written is a warning on stdout",
    inCase(async (c) => {
      const P = p1(c, core, { target: "a regular file" });
      const result = await runCli(c, ["compile", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expectLineStarting(result.stdout, "Artifacts skipped: ");
      expect(fs.lstatSync(path.join(P, "target")).isFile()).to.equal(true);
      expect(read(P, "target")).to.equal("a regular file");
    }),
  );

  test(
    "@prd T-066.4 known-failing E-036 with --json, --dot or --mermaid the warning goes to stderr",
    knownFailing(
      "E-036",
      inCase(async (c) => {
        const P = p1(c, core, { target: "a regular file" });
        const json = await runCli(c, ["compile", P, "--json"], { env: NO_COLOR });
        const dot = await runCli(c, ["compile", P, "--dot"], { env: NO_COLOR });
        const mermaid = await runCli(c, ["compile", P, "--mermaid"], { env: NO_COLOR });
        const warningAt = json.stdout.indexOf("Artifacts skipped: ");
        failIfSeen(
          warningAt > 0 && isJson(json.stdout.slice(0, warningAt)),
          "with --json, the warning is on stdout after the JSON document",
        );
        for (const result of [json, dot, mermaid]) {
          expect(result.exitCode).to.equal(0);
          expectContainsNo(result.stdout, "Artifacts skipped: ");
          expectLineStarting(result.stderr, "Artifacts skipped: ");
        }
        expect(isJson(json.stdout), "the --json stdout is JSON").to.equal(true);
        expect(fs.lstatSync(path.join(P, "target")).isFile()).to.equal(true);
        expect(read(P, "target")).to.equal("a regular file");
      }),
    ),
  );

  test(
    "@prd T-067.1 --watch compiles, prints and keeps running",
    inCase(async (c) => {
      const watch = startWatch(c, p1(c, core), NO_COLOR);
      await waitUntil(WATCHING, () => watch.watchingLines() >= 1);
      await sleep(500);
      const running = watch.child.exitCode === null && watch.child.signalCode === null;
      watch.child.kill("SIGINT");
      const result = await watch.result;
      expect(running).to.equal(true);
      expect(lines(result.stdout).slice(0, 8)).to.deep.equal([...T1_SUMMARY, "", WATCHING, ""]);
    }),
  );

  test(
    "@prd T-067.2 --watch compiles again on a change",
    inCase(async (c) => {
      const P = p1(c, core);
      const watch = startWatch(c, P, NO_COLOR);
      await waitUntil(WATCHING, () => watch.watchingLines() >= 1);
      writeFiles(P, {
        "definitions/t2.sqlx": text('config { type: "table" }', "SELECT 2 AS id"),
      });
      await waitUntil(`a second ${WATCHING}`, () => watch.watchingLines() >= 2);
      watch.child.kill("SIGINT");
      const result = await watch.result;
      const rest = result.stdout.slice(result.stdout.indexOf(WATCHING) + WATCHING.length);
      expectContains(
        rest,
        "Compiling...",
        "Compiled 2 action(s).",
        "  analytics.t2 [table]",
        WATCHING,
      );
    }),
  );

  test(
    "@prd T-067.3 SIGINT stops --watch with exit code 1",
    inCase(async (c) => {
      const watch = startWatch(c, p1(c, core), {});
      await waitUntil(WATCHING, () => watch.watchingLines() >= 1);
      watch.child.kill("SIGINT");
      const result = await watch.result;
      expect(result.exitCode).to.equal(1);
    }),
  );

  test(
    "@prd T-068.1 compile refuses a project whose core is not installed",
    inCase(async (c) => {
      const P = settingsOnlyProject(c, {
        "package.json": JSON.stringify({
          dependencies: { "@sqlanvil/core": sqlanvilVersion() },
        }),
      });
      const result = await runCli(c, ["compile", P]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "Could not find a recent installed version of @sqlanvil/core in the project. Check that either `sqlanvilCoreVersion` is specified in `workflow_settings.yaml`, or `@sqlanvil/core` is specified in `package.json`. If using `package.json`, then run `sqlanvil install`.",
      );
      expect(exists(P, "target")).to.equal(false);
    }),
  );
});
