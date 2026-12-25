import { expect } from "chai";
import { ICliResult, installCore, makeProject, makeTempDir, removeDir, runCli } from "./helpers";

import { ExecutionSql } from "sa/cli/api/dbadapters/execution_sql";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

/** The comparison form of a generated statement (the conventions of test-cases/postgres.yaml). */
function normalise(statement: string): string {
  return statement.replace(/\s+/g, " ").replace(/\s+\)/g, ")").trim();
}

/** Checks that each expected statement is emitted, whole, and that they come in the given order. */
function expectInOrder(statements: string[], expected: string[]) {
  let from = 0;
  for (const statement of expected) {
    const at = statements.indexOf(statement, from);
    if (at < 0) {
      throw new Error(
        `expected, at or after statement ${from}: ${statement}\ngot:\n${statements.join("\n")}`,
      );
    }
    from = at + 1;
  }
}

suite("postgres incremental tables with a partition", ({ before, after }) => {
  let coreDir: string;

  before("install the core tarball", { timeout: 120000 }, async () => {
    coreDir = makeTempDir("sa-prd-postgres-core-");
    await installCore(coreDir);
  });

  after("remove the installed core", () => {
    if (coreDir) {
      removeDir(coreDir);
    }
  });

  async function compileIncremental(definition: string): Promise<ICliResult> {
    const projectDir = makeProject({
      coreDir,
      warehouse: "supabase",
      dataset: "analytics",
      files: { "definitions/i.sqlx": definition },
    });
    try {
      return await runCli(["compile", projectDir], { NO_COLOR: "1" });
    } finally {
      removeDir(projectDir);
    }
  }

  test("@prd T-123.6 a full build with a key and a partition is partitioned", () => {
    const generator = new ExecutionSql(
      { warehouse: "postgres", defaultDatabase: "my_db", defaultSchema: "public" },
      "3.3.0",
    );
    const statements = generator
      .publishTasks(
        {
          enumType: sqlanvil.TableType.INCREMENTAL,
          target: { schema: "public", name: "t" },
          query: "select 1 as id, 1 as day",
          incrementalQuery: "select 2 as id, 2 as day",
          uniqueKey: ["id", "day"],
          postgres: {
            partition: {
              kind: sqlanvil.PostgresOptions.Partition.Kind.RANGE,
              columns: ["day"],
              partitions: [{ name: "p0", values: "FROM (0) TO (100)" }],
            },
          },
        },
        { fullRefresh: false },
      )
      .build()
      .map((task) => normalise(task.statement));

    expectInOrder(statements, [
      'create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" including defaults) partition by range ("day")',
      'create table "my_db"."public"."t__p0__sa_new" partition of "my_db"."public"."t__sa_new" for values FROM (0) TO (100)',
      'insert into "my_db"."public"."t__sa_new" select * from (select 1 as id, 1 as day) as q',
      'create unique index "pk_public_t__sa_new" on "my_db"."public"."t__sa_new" ("id", "day")',
      'drop table if exists "my_db"."public"."t" cascade',
      'alter table "my_db"."public"."t__sa_new" rename to "t"',
      'alter table "my_db"."public"."t__p0__sa_new" rename to "t__p0"',
      'alter index "my_db"."public"."pk_public_t__sa_new" rename to "pk_public_t"',
    ]);
    for (const statement of statements) {
      expect(statement).to.not.contain('create table "my_db"."public"."t__sa_new" as');
      expect(statement).to.not.contain("select 2 as id");
    }
  });

  test("@prd T-123.7 a uniqueKey without the nested partition column fails compile", async () => {
    const columnMissing = await compileIncremental(
      'config { type: "incremental", uniqueKey: ["id"], supabase: { postgres: { partition: { kind: "range", columns: ["day"], includeDefault: true } } } }\nSELECT 1 AS id, 1 AS day',
    );
    expect(columnMissing.exitCode, columnMissing.stderr).to.equal(1);
    expect(columnMissing.stderr).to.contain("uniqueKey");
    expect(columnMissing.stderr).to.contain("day");

    const complete = await compileIncremental(
      'config { type: "incremental", uniqueKey: ["id", "day"], supabase: { postgres: { partition: { kind: "range", columns: ["day"], includeDefault: true } } } }\nSELECT 1 AS id, 1 AS day',
    );
    expect(complete.exitCode, complete.stderr).to.equal(0);

    const blockIgnored = await compileIncremental(
      'config { type: "incremental", uniqueKey: ["id"], postgres: { fillfactor: 80 }, supabase: { postgres: { partition: { kind: "range", columns: ["day"], includeDefault: true } } } }\nSELECT 1 AS id, 1 AS day',
    );
    expect(blockIgnored.exitCode, blockIgnored.stderr).to.equal(0);
  });
});
