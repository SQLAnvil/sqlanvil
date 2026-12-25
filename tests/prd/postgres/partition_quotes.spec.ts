import { expect } from "chai";

import { ExecutionSql } from "sa/cli/api/dbadapters/execution_sql";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

const Kind = sqlanvil.PostgresOptions.Partition.Kind;

/** The comparison form of a generated statement (the conventions of test-cases/postgres.yaml). */
function normalise(statement: string): string {
  return statement.replace(/\s+/g, " ").replace(/\s+\)/g, ")").trim();
}

suite("postgres generator: a double quote in the names of a partitioned table", () => {
  test("@prd T-117.9 a double quote in a partitioned table's tablespace and in its partition columns is doubled", () => {
    const generator = new ExecutionSql(
      { warehouse: "postgres", defaultDatabase: "my_db", defaultSchema: "public" },
      "3.3.0",
    );
    const table: sqlanvil.ITable = {
      enumType: sqlanvil.TableType.TABLE,
      target: { schema: "public", name: "t" },
      query: "select 1 as id",
      postgres: {
        tablespace: 'd"k',
        partition: {
          kind: Kind.RANGE,
          columns: ['c"d'],
          partitions: [
            {
              name: "p0",
              values: "FROM (0) TO (100)",
              subPartition: {
                kind: Kind.LIST,
                columns: ['r"g'],
                partitions: [{ name: "us", values: "IN ('us')" }],
              },
            },
          ],
        },
      },
    };
    const statements = generator
      .publishTasks(table, { fullRefresh: false })
      .build()
      .map((task) => normalise(task.statement));

    const expected = [
      'create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" including defaults) partition by range ("c""d") tablespace "d""k"',
      'create table "my_db"."public"."t__p0__sa_new" partition of "my_db"."public"."t__sa_new" for values FROM (0) TO (100) partition by list ("r""g")',
    ];
    expect(statements).to.include.members(expected);
    expect(statements.filter((statement) => expected.includes(statement))).to.deep.equal(expected);
  });
});
