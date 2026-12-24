import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

import { PostgresDbAdapter } from "sa/cli/api/dbadapters/postgres";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";
import {
  Case,
  coreProject,
  exists,
  expectContains,
  expectContainsNo,
  expectLastLines,
  expectLeaksNone,
  expectLineMatching,
  expectLines,
  expectLineStarting,
  expectSecondLineStarts,
  finish,
  IFiles,
  inCase,
  installCore,
  IResult,
  IRunOptions,
  lines,
  read,
  removeDir,
  runCli,
  sleep,
  snapshot,
  startCli,
  T1_SQLX,
  text,
  waitUntil,
} from "sa/tests/prd/cli/helpers";
import { failIfSeen, knownFailing } from "sa/tests/prd/cli/known_failing";
import { PostgresFixture } from "sa/tools/postgres/postgres_fixture";

const NO_COLOR = { NO_COLOR: "1" };

// testing.md Harness, Waits: a Postgres case waits at most 2 minutes.
const WAIT = { timeout: 120000 };
const CHILD_TIMEOUT_MILLIS = 115000;

const BAD_071 = 'config { type: "table" }\nSELECT * FROM no_such_relation_071';
const PASSING_TEST = {
  "definitions/t1_test.sqlx": 'config { type: "test", dataset: "t1" }\nSELECT 1 AS id',
};
const FAILING_TEST = {
  "definitions/t1_test.sqlx": 'config { type: "test", dataset: "t1" }\nSELECT 2 AS id',
};
const EXPORT_IMPORT_SCRIPT: IFiles = {
  "data/i1.csv": "id\n1\n",
  "definitions/actions.yaml": "actions:\n  - python:\n      name: s1\n      file: s1.py\n",
  "definitions/e1.sqlx":
    'config { type: "export", export: { location: "<P>/out/", format: "parquet" } }\nSELECT 1 AS id',
  "definitions/i1.sqlx":
    'config { type: "import", import: { location: "<P>/data/i1.csv", format: "csv" } }',
  "s1.py": "print(1)",
};

let schemaCount = 0;

/** Whether no line of an output names any of the actions (`<schema>.<name>`). */
function namesNone(output: string, ...actions: string[]): boolean {
  return !lines(output).some((line) => actions.some((action) => line.includes(action)));
}

suite("cli warehouse: Postgres", ({ before, after }) => {
  let core: string;
  let adapter: PostgresDbAdapter;
  // Set before the fixture's own hook, so that the connection closes before its container stops.
  after("close the connection and remove the installed core", async () => {
    removeDir(core);
    if (adapter) {
      await adapter.close();
    }
  });
  const fixture = new PostgresFixture(5435, before, after);

  before("install @sqlanvil/core and connect", { timeout: 120000 }, async () => {
    expect(fixture).to.not.equal(undefined);
    core = await installCore();
    adapter = await PostgresDbAdapter.create(connection());
  });

  function connection() {
    return {
      database: PostgresFixture.database,
      host: PostgresFixture.host,
      password: PostgresFixture.password,
      port: PostgresFixture.port,
      // The container has no SSL (testing.md Harness, Lifecycle).
      sslMode: "disable",
      user: PostgresFixture.user,
    };
  }

  async function query(sql: string): Promise<any[]> {
    return (await adapter.execute(sql)).rows;
  }

  async function schemasStarting(prefix: string): Promise<string[]> {
    const rows = await query(
      `SELECT nspname AS name FROM pg_namespace WHERE starts_with(nspname, '${prefix}') ORDER BY 1`,
    );
    return rows.map((row) => row.name);
  }

  /** `<schema>.<name>` of every relation in the schemas whose name starts with `prefix`. */
  async function tablesStarting(prefix: string): Promise<string[]> {
    const rows = await query(
      `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE starts_with(table_schema, '${prefix}') ORDER BY 1`,
    );
    return rows.map((row) => row.name);
  }

  /** Gives a test a schema name of its own, and drops every schema that starts with it. */
  function inSchema(fn: (c: Case, schema: string) => Promise<void>): () => Promise<void> {
    return inCase(async (c) => {
      const schema = `sa_prd_cli_${Date.now().toString(36)}_${++schemaCount}x`;
      try {
        await fn(c, schema);
      } finally {
        for (const name of await schemasStarting(schema)) {
          await adapter.execute(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
        }
      }
    });
  }

  /** T-071.1's project. */
  function project(c: Case, schema: string, extraFiles: IFiles = {}): string {
    return coreProject(
      c,
      core,
      [
        "warehouse: postgres",
        `defaultDataset: ${schema}`,
        `defaultAssertionDataset: ${schema}_assertions`,
      ],
      {
        ".df-credentials.json": JSON.stringify(connection()),
        "definitions/t1.sqlx": T1_SQLX,
        ...extraFiles,
      },
    );
  }

  /** T-097.1's project: T-071.1's, with the connection src to the fixture's own database. */
  function introspectProject(c: Case, schema: string): string {
    const { database, host, password, port, user } = connection();
    const P = project(c, schema, {
      ".df-credentials.json": JSON.stringify({
        ...connection(),
        connections: { src: { password, user } },
      }),
    });
    fs.appendFileSync(
      path.join(P, "workflow_settings.yaml"),
      text(
        "connections:",
        "  src:",
        "    platform: postgres",
        `    host: ${host}`,
        `    port: ${port}`,
        `    database: ${database}`,
      ),
    );
    return P;
  }

  /** Creates T-097.1's table for a test and drops its schema after it. */
  function withPeople(fn: (c: Case, schema: string) => Promise<void>): () => Promise<void> {
    const drop = () => adapter.execute('DROP SCHEMA IF EXISTS "sa_prd_cli_src" CASCADE');
    return inSchema(async (c, schema) => {
      await drop();
      try {
        await adapter.execute('CREATE SCHEMA "sa_prd_cli_src"');
        await adapter.execute('CREATE TABLE "sa_prd_cli_src"."people" (id integer, name text)');
        await fn(c, schema);
      } finally {
        await drop();
      }
    });
  }

  async function cli(c: Case, argv: string[], options: IRunOptions = {}): Promise<IResult> {
    const result = await runCli(c, argv, { timeoutMillis: CHILD_TIMEOUT_MILLIS, ...options });
    await expectNoPasswordLeak(result, argv);
    return result;
  }

  /** `leaks: none` for a finished run, in its output and in the run history of its project. */
  async function expectNoPasswordLeak(result: IResult, argv: string[]): Promise<void> {
    const P = argv.find((arg) => path.isAbsolute(arg));
    await expectLeaksNone(result, P, { password: PostgresFixture.password });
  }

  test(
    "@prd T-071.1 run prints its progress and creates the table",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema)], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled successfully.",
        "",
        "Running...",
        "",
        `Table created:  ${schema}.t1 [table]`,
      ]);
      expect(await tablesStarting(schema)).to.include(`${schema}.t1`);
    }),
  );

  test(
    "@prd T-071.2 the result lines of an incremental, an assertion and an operation",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, {
        "definitions/a1.sqlx": 'config { type: "assertion" }\nSELECT 1 WHERE FALSE',
        "definitions/inc.sqlx": 'config { type: "incremental" }\nSELECT 1 AS id',
        "definitions/op1.sqlx": 'config { type: "operations" }\nSELECT 1',
      });
      const first = await cli(c, ["run", P], { env: NO_COLOR });
      const second = await cli(c, ["run", P], { env: NO_COLOR });
      expect(first.exitCode).to.equal(0);
      expect(second.exitCode).to.equal(0);
      expectContains(
        first.stdout,
        `Table created:  ${schema}.inc [incremental]`,
        `Operation completed successfully:  ${schema}.op1`,
      );
      expectLineStarting(first.stdout, "Assertion passed:  ");
      expectContains(second.stdout, `Table updated:  ${schema}.inc [incremental]`);
    }),
  );

  test(
    "@prd T-071.3 a failed table prints its SQL and error on stderr",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, { "definitions/bad.sqlx": BAD_071 });
      const result = await cli(c, ["run", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        `Dataset creation failed:  ${schema}.bad [table]`,
        "no_such_relation_071",
      );
      expectLineStarting(result.stderr, "  > ");
    }),
  );

  test(
    "@prd T-071.4 a table after a failed one is skipped",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, {
        "definitions/after.sqlx": 'config { type: "table" }\nSELECT * FROM ${ref("bad")}',
        "definitions/bad.sqlx": BAD_071,
      });
      const result = await cli(c, ["run", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLineStarting(result.stdout, `Skipping dataset creation:  ${schema}.after [table]`);
    }),
  );

  test(
    "@prd T-071.5 known-failing E-035 the result lines of an export, an import and a script",
    WAIT,
    knownFailing(
      "E-035",
      inSchema(async (c, schema) => {
        const P = project(c, schema, EXPORT_IMPORT_SCRIPT);
        fs.mkdirSync(path.join(P, "out"));
        const result = await cli(c, ["run", P], { env: NO_COLOR });
        failIfSeen(
          result.exitCode === 0 &&
            namesNone(result.stdout, `${schema}.e1`, `${schema}.i1`, `${schema}.s1`),
          "the run succeeds and no stdout line names the export, the import or the script",
        );
        expect(result.exitCode).to.equal(0);
        expectLineStarting(
          result.stdout,
          `Export completed successfully:  ${schema}.e1`,
          `Import completed successfully:  ${schema}.i1`,
          `Script completed successfully:  ${schema}.s1`,
        );
      }),
    ),
  );

  test(
    "@prd T-071.6 known-failing E-035 a failed import and a failed script are reported on stderr",
    WAIT,
    knownFailing(
      "E-035",
      inSchema(async (c, schema) => {
        const P = project(c, schema, {
          "definitions/actions.yaml":
            "actions:\n  - python:\n      name: s1\n      file: s1.py\n",
          "definitions/i2.sqlx":
            'config { type: "import", import: { location: "<P>/data/no_such_file.csv", format: "csv" } }',
          "s1.py": "raise SystemExit(3)",
        });
        const result = await cli(c, ["run", P], { env: NO_COLOR });
        // The tasks' error messages are the ones E-035's evidence quotes (errors.md).
        failIfSeen(
          result.exitCode === 1 &&
            result.stderr.includes("postgres import error: ") &&
            result.stderr.includes("script error: Script exited with code 3.") &&
            namesNone(result.stderr, `${schema}.i2`, `${schema}.s1`),
          "stderr holds the tasks' error messages and no line names the import or the script",
        );
        expect(result.exitCode).to.equal(1);
        expectLineStarting(
          result.stderr,
          `Import failed:  ${schema}.i2`,
          `Script failed:  ${schema}.s1`,
        );
      }),
    ),
  );

  test(
    "@prd T-071.7 known-failing E-035 an export after a failed table is skipped",
    WAIT,
    knownFailing(
      "E-035",
      inSchema(async (c, schema) => {
        const P = project(c, schema, {
          "definitions/bad.sqlx": BAD_071,
          "definitions/e2.sqlx":
            'config { type: "export", export: { location: "<P>/out/", format: "parquet" } }\nSELECT * FROM ${ref("bad")}',
        });
        const result = await cli(c, ["run", P], { env: NO_COLOR });
        // bad's own failure line (AC-071.3) shows that the run got as far as skipping e2.
        failIfSeen(
          result.exitCode === 1 &&
            result.stderr.includes(`Dataset creation failed:  ${schema}.bad [table]`) &&
            namesNone(result.stdout, `${schema}.e2`),
          "no stdout line names the skipped export",
        );
        expect(result.exitCode).to.equal(1);
        expectLineStarting(result.stdout, `Skipping export execution:  ${schema}.e2`);
      }),
    ),
  );

  test(
    "@prd T-071.8 known-failing E-035 a disabled export is reported",
    WAIT,
    knownFailing(
      "E-035",
      inSchema(async (c, schema) => {
        const P = project(c, schema, {
          "definitions/e3.sqlx":
            'config { type: "export", disabled: true, export: { location: "<P>/out/", format: "parquet" } }\nSELECT 1 AS id',
        });
        const result = await cli(c, ["run", P], { env: NO_COLOR });
        failIfSeen(
          result.exitCode === 0 && namesNone(result.stdout, `${schema}.e3`),
          "no stdout line names the disabled export",
        );
        expect(result.exitCode).to.equal(0);
        expectLineStarting(result.stdout, `Export execution disabled:  ${schema}.e3`);
      }),
    ),
  );

  test(
    "@prd T-072.1 run --json prints only the run's result",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema), "--json"]);
      expect(result.exitCode).to.equal(0);
      const json = JSON.parse(result.stdout);
      expectSecondLineStarts(result.stdout, '    "');
      expect(json.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
      expect(json.actions[0].status).to.equal(sqlanvil.ActionResult.ExecutionStatus.SUCCESSFUL);
      expectContainsNo(result.stdout, "Compiling...", "Running...");
    }),
  );

  test(
    "@prd T-073.1 a run that selects nothing says so",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema), "--tags", "nope"], {
        env: NO_COLOR,
      });
      expect(result.exitCode).to.equal(0);
      expectLastLines(result.stdout, "No actions to run.", "");
      expect(await tablesStarting(schema)).to.deep.equal([]);
    }),
  );

  test(
    "@prd T-073.2 a run --json that selects nothing prints an empty result",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema), "--tags", "nope", "--json"]);
      expect(result.exitCode).to.equal(0);
      expect(JSON.parse(result.stdout)).to.deep.equal({
        actions: [],
        status: sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL,
      });
      expectSecondLineStarts(result.stdout, '    "');
    }),
  );

  test(
    "@prd T-076.1 run --dry-run validates and changes nothing",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema), "--dry-run"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout).slice(0, 10)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled successfully.",
        "",
        "Compiling...",
        "",
        "Compiled successfully.",
        "",
        "Validating...",
        "",
      ]);
      expectLastLines(result.stdout, "1 passed, 0 failed, 0 blocked");
      expect(await tablesStarting(schema)).not.to.include(`${schema}.t1`);
    }),
  );

  test(
    "@prd T-077.1 --build-only prints the execution graph and runs nothing",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema), "--build-only"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expectContains(result.stdout, "1 dataset(s):", `  ${schema}.t1 [table] (does not exist)`);
      expect(await tablesStarting(schema)).to.deep.equal([]);
    }),
  );

  test(
    "@prd T-077.2 --build-only --json prints the execution graph as JSON",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["run", project(c, schema), "--build-only", "--json"]);
      expect(result.exitCode).to.equal(0);
      expect(JSON.parse(result.stdout).actions[0].target.name).to.equal("t1");
      expectSecondLineStarts(result.stdout, '    "');
    }),
  );

  test(
    "@prd T-077.4 known-failing E-034 --build-only lists exports, imports and scripts",
    WAIT,
    knownFailing(
      "E-034",
      inSchema(async (c, schema) => {
        const P = project(c, schema, EXPORT_IMPORT_SCRIPT);
        const result = await cli(c, ["run", P, "--build-only"], { env: NO_COLOR });
        failIfSeen(
          result.exitCode === 1 && result.stderr.includes("Unrecognized action type: export"),
          "stderr holds `Unrecognized action type: export` and the exit code is 1",
        );
        expect(result.exitCode).to.equal(0);
        expectLines(
          result.stdout,
          "1 dataset(s):",
          "1 export(s):",
          "1 import(s):",
          "1 script(s):",
        );
        expectLineStarting(result.stdout, `  ${schema}.e1`, `  ${schema}.i1`, `  ${schema}.s1`);
        expect(await tablesStarting(schema)).to.deep.equal([]);
        expect(exists(P, "out")).to.equal(false);
      }),
    ),
  );

  test(
    "@prd T-078.2 --full-refresh --override-protected warns before it drops",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, {
        "definitions/prot.sqlx": 'config { type: "incremental", protected: true }\nSELECT 1 AS id',
      });
      await cli(c, ["run", P], { env: NO_COLOR });
      const second = await cli(c, ["run", P, "--full-refresh", "--override-protected"], {
        env: NO_COLOR,
      });
      expectContains(
        second.stderr,
        `Warning: --full-refresh and --override-protected are both set. The following protected incremental tables will be dropped and recreated: \n  ${schema}.prot`,
      );
    }),
  );

  test(
    "@prd T-079.1 --run-tests runs the unit tests, then the actions",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, PASSING_TEST);
      const result = await cli(c, ["run", P, "--run-tests"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expectContains(
        result.stdout,
        "Running 1 unit tests...",
        ": passed",
        "Unit tests completed successfully.",
        `Table created:  ${schema}.t1 [table]`,
      );
    }),
  );

  test(
    "@prd T-079.2 a failed unit test aborts the run",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, FAILING_TEST);
      const asText = await cli(c, ["run", P, "--run-tests"], { env: NO_COLOR });
      const asJson = await cli(c, ["run", P, "--run-tests", "--json"], { env: NO_COLOR });
      expect(asText.exitCode).to.equal(1);
      expect(asJson.exitCode).to.equal(1);
      expectContains(asText.stderr, "Unit tests did not pass; aborting run.");
      expectContains(asText.stdout, ": failed");
      expectContains(asJson.stderr, ": failed", "Unit tests did not pass; aborting run.");
      expect(asJson.stdout).to.equal("");
      expect(await tablesStarting(schema)).not.to.include(`${schema}.t1`);
    }),
  );

  const SLOW = { "definitions/slow.sqlx": 'config { type: "operations" }\nSELECT pg_sleep(20)' };

  test(
    "@prd T-081.1 --execution-timeout ends a slow run",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, SLOW);
      const result = await cli(c, ["run", P, "--json", "--execution-timeout", "3s"], {
        env: NO_COLOR,
      });
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, "Run timed out after 3 seconds (--execution-timeout).");
    }),
  );

  test(
    "@prd T-081.2 SIGINT cancels a run",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, SLOW);
      const argv = ["run", P, "--actions", "slow"];
      const child = startCli(c, argv, {
        env: NO_COLOR,
        timeoutMillis: CHILD_TIMEOUT_MILLIS,
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      const finished = finish(c, child);
      await waitUntil("Running...", () => stdout.includes("Running..."), 60000);
      await sleep(1000);
      child.kill("SIGINT");
      const result = await finished;
      await expectNoPasswordLeak(result, argv);
      expect(result.exitCode).to.equal(1);
      expectLines(result.stderr, "Run cancelled.");
    }),
  );

  test(
    "@prd T-081.3 known-failing E-038 compilation counts against --execution-timeout",
    WAIT,
    knownFailing(
      "E-038",
      inSchema(async (c, schema) => {
        const P = project(c, schema, {
          "definitions/busy.js": "const end = Date.now() + 6000; while (Date.now() < end) {}",
        });
        const result = await cli(c, ["run", P, "--execution-timeout", "3s"], { env: NO_COLOR });
        const tables = await tablesStarting(schema);
        failIfSeen(
          result.exitCode === 0 && tables.includes(`${schema}.t1`),
          "the run finishes with exit code 0 and creates t1",
        );
        expect(result.exitCode).to.equal(1);
        expectLines(result.stderr, "Run timed out after 3 seconds (--execution-timeout).");
        expect(tables).not.to.include(`${schema}.t1`);
      }),
    ),
  );

  test(
    "@prd T-082.1 a run writes the catalog and one run history file",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema);
      const t0 = Date.now();
      const result = await cli(c, ["run", P]);
      const t1 = Date.now();
      expect(result.exitCode).to.equal(0);
      expect(exists(P, "target/catalog/actions.parquet")).to.equal(true);
      const files = fs.readdirSync(path.join(P, "target/runs"));
      expect(files.length).to.equal(1);
      const match = /^run_(\d+)\.parquet$/.exec(files[0]);
      expect(match, files[0]).to.not.equal(null);
      expect(Number(match[1])).to.be.within(t0, t1);
    }),
  );

  test(
    "@prd T-082.2 run --no-artifacts writes nothing",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema);
      const result = await cli(c, ["run", P, "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      expect(exists(P, "target")).to.equal(false);
    }),
  );

  test(
    "@prd T-083.2 test prints a line per unit test",
    WAIT,
    inSchema(async (c, schema) => {
      const passing = project(c, schema, PASSING_TEST);
      const failing = project(c, schema, FAILING_TEST);
      const compiled = await cli(c, ["compile", passing, "--json", "--no-artifacts"]);
      const testName = JSON.parse(compiled.stdout).tests[0].name;
      const pass = await cli(c, ["test", passing], { env: NO_COLOR });
      const fail = await cli(c, ["test", failing], { env: NO_COLOR });
      expect(pass.exitCode).to.equal(0);
      expect(lines(pass.stdout).slice(0, 7)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled successfully.",
        "",
        "Running 1 unit tests...",
        "",
        `${testName}: passed`,
      ]);
      expect(fail.exitCode).to.equal(1);
      expect(lines(fail.stdout)[6]).to.equal(`${testName}: failed`);
    }),
  );

  test(
    "@prd T-083.3 test --json prints only the results",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["test", project(c, schema, PASSING_TEST), "--json"]);
      expect(result.exitCode).to.equal(0);
      const json = JSON.parse(result.stdout);
      expect(Array.isArray(json)).to.equal(true);
      expect(json.length).to.equal(1);
      expectSecondLineStarts(result.stdout, "    {");
      expect(json[0].successful).to.equal(true);
      expectContainsNo(result.stdout, "Compiling...");
    }),
  );

  test(
    "@prd T-084.1 validate passes a table and skips an operation",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, {
        "definitions/op1.sqlx": 'config { type: "operations" }\nSELECT 1',
      });
      const result = await cli(c, ["validate", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout).slice(0, 6)).to.deep.equal([
        "Compiling...",
        "",
        "Compiled successfully.",
        "",
        "Validating...",
        "",
      ]);
      expectLineMatching(result.stdout, /^ {2}PASS {3}.*\.t1$/);
      expectLineStarting(result.stdout, "  SKIP   ");
      expectLastLines(result.stdout, "", "1 passed, 0 failed, 0 blocked, 1 skipped");
    }),
  );

  test(
    "@prd T-084.2 validate fails a bad table and blocks what reads it",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema, {
        "definitions/after.sqlx": 'config { type: "table" }\nSELECT * FROM ${ref("bad")}',
        "definitions/bad.sqlx": 'config { type: "table" }\nSELECT * FROM no_such_relation_084',
      });
      const result = await cli(c, ["validate", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLineMatching(
        result.stderr,
        /^ {2}FAIL {3}.*\.bad$/,
        /^ {2}BLOCK {2}.*\.after — blocked by an upstream failure$/,
      );
      expectLineStarting(result.stderr, "           ");
      expectLastLines(result.stdout, "1 passed, 1 failed, 1 blocked");
    }),
  );

  test(
    "@prd T-084.3 validate --json prints only the results",
    WAIT,
    inSchema(async (c, schema) => {
      const result = await cli(c, ["validate", project(c, schema), "--json"]);
      expect(result.exitCode).to.equal(0);
      const json = JSON.parse(result.stdout);
      expect(Array.isArray(json)).to.equal(true);
      expect(json.length).to.equal(1);
      expectSecondLineStarts(result.stdout, "    {");
      expect(json[0].status).to.equal("PASS");
      expectContainsNo(result.stdout, "Compiling...", "Validating...");
    }),
  );

  test(
    "@prd T-084.4 validate builds in a shadow schema and drops it unless told to keep it",
    WAIT,
    inSchema(async (c, schema) => {
      const P = project(c, schema);
      const shadow = `${schema}_pr1_`;
      const realTables = async () =>
        (await tablesStarting(schema)).filter(
          (name) => name.startsWith(`${schema}.`) || name.startsWith(`${schema}_pr1.`),
        );

      const dropped = await cli(c, ["validate", P, "--schema-suffix", "pr1"]);
      expect(dropped.exitCode).to.equal(0);
      expect(await realTables()).to.deep.equal([]);
      expect(await schemasStarting(shadow)).to.deep.equal([]);

      const kept = await cli(c, ["validate", P, "--schema-suffix", "pr1", "--keep-shadow"]);
      expect(kept.exitCode).to.equal(0);
      expect(await realTables()).to.deep.equal([]);
      const shadows = await schemasStarting(shadow);
      expect(shadows.length).to.equal(1);
      expect(await tablesStarting(shadow)).to.include(`${shadows[0]}.t1`);
    }),
  );

  const INTROSPECT_PEOPLE = ["introspect", "src", "sa_prd_cli_src.people"];

  test(
    "@prd T-097.1 introspect prints the declaration of a connection's table",
    WAIT,
    withPeople(async (c, schema) => {
      const P = introspectProject(c, schema);
      const filesBefore = Object.keys(snapshot(P));
      const result = await cli(c, [...INTROSPECT_PEOPLE, P]);
      expect(result.exitCode).to.equal(0);
      expectContains(result.stdout, "people", "columnTypes");
      expect(Object.keys(snapshot(P))).to.deep.equal(filesBefore);
    }),
  );

  test(
    "@prd T-097.2 introspect --output writes the declaration in the current directory",
    WAIT,
    withPeople(async (c, schema) => {
      const P = introspectProject(c, schema);
      const Q = c.tempDir();
      const printed = await cli(c, [...INTROSPECT_PEOPLE, P]);
      const result = await cli(c, [...INTROSPECT_PEOPLE, P, "--output", "people.sqlx"], {
        cwd: Q,
        env: NO_COLOR,
      });
      expect(result.exitCode).to.equal(0);
      expectLines(result.stdout, "Wrote declaration to people.sqlx");
      expect(exists(Q, "people.sqlx")).to.equal(true);
      expect(printed.stdout).to.equal(`${read(Q, "people.sqlx")}\n`);
      expect(exists(P, "people.sqlx")).to.equal(false);
    }),
  );
});
