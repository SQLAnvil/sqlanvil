import { expect } from "chai";
import {
  ICliResult,
  installCore,
  makeProject,
  makeTempDir,
  removeDir,
  runCli,
} from "./helpers";

import { suite, test } from "sa/testing";

suite("postgres compile checks", ({ before, after }) => {
  let coreDir: string;

  before("install core once", { timeout: 120000 }, async () => {
    coreDir = makeTempDir("sa-prd-postgres-core-");
    await installCore(coreDir);
  });

  after("remove the installed core", () => {
    if (coreDir) {
      removeDir(coreDir);
    }
  });

  /** Compiles a new project that holds only the given definition. */
  const compile = async (file: string, text: string): Promise<ICliResult> => {
    const projectDir = makeProject({
      coreDir,
      warehouse: "postgres",
      dataset: "analytics",
      files: { [file]: text },
    });
    try {
      return await runCli(["compile", projectDir], { NO_COLOR: "1" });
    } finally {
      removeDir(projectDir);
    }
  };

  test("@prd T-121.5 an unknown refreshPolicy fails compilation", async () => {
    const unknown = await compile(
      "definitions/m.sqlx",
      'config { type: "view", materialized: true, postgres: { refreshPolicy: "always" } }\n' +
        "SELECT 1 AS id",
    );
    expect(unknown.exitCode, `unknown: ${unknown.stderr}`).equals(1);
    for (const text of ["always", "on_dependency_change"]) {
      expect(unknown.stderr, "unknown: stderr").contains(text);
    }

    const known = await compile(
      "definitions/m.sqlx",
      'config { type: "view", materialized: true, ' +
        'postgres: { refreshPolicy: "on_dependency_change" } }\nSELECT 1 AS id',
    );
    expect(known.exitCode, `known: ${known.stderr}`).equals(0);
  });

  const SELECT = "SELECT 1 AS id, 1 AS day, 'us' AS region";
  const SUB_PARTITIONED =
    'postgres: { partition: { kind: "range", columns: ["day"], partitions: [{ name: "p", ' +
    'values: "FROM (0) TO (9)", subPartition: { kind: "list", columns: ["region"], ' +
    "partitions: [{ name: \"us\", values: \"IN ('us')\" }] } }] } }";

  test("@prd T-123.4 a uniqueKey without a partition column fails compilation", async () => {
    const columnMissing = await compile(
      "definitions/i.sqlx",
      'config { type: "incremental", uniqueKey: ["id"], postgres: { partition: { kind: "range", ' +
        `columns: ["day"], includeDefault: true } } }\n${SELECT}`,
    );
    const subColumnMissing = await compile(
      "definitions/i.sqlx",
      `config { type: "incremental", uniqueKey: ["id", "day"], ${SUB_PARTITIONED} }\n${SELECT}`,
    );
    const complete = await compile(
      "definitions/i.sqlx",
      'config { type: "incremental", uniqueKey: ["id", "day", "region"], ' +
        `${SUB_PARTITIONED} }\n${SELECT}`,
    );
    expect(columnMissing.exitCode, `column_missing: ${columnMissing.stderr}`).equals(1);
    expect(columnMissing.stderr).contains("uniqueKey");
    expect(columnMissing.stderr).contains("day");
    expect(subColumnMissing.exitCode, `sub_column_missing: ${subColumnMissing.stderr}`).equals(1);
    expect(subColumnMissing.stderr).contains("uniqueKey");
    expect(subColumnMissing.stderr).contains("region");
    expect(complete.exitCode, `complete: ${complete.stderr}`).equals(0);
  });
});
