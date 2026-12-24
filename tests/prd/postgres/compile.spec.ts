import { expect } from "chai";
import {
  ICliResult,
  installCore,
  makeProject,
  makeTempDir,
  removeDir,
  runCli,
} from "./helpers";
import { knownFailing, SymptomSeen } from "./known_failing";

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

  const materializedView = (refreshPolicy: string) =>
    'config { type: "view", materialized: true, postgres: { refreshPolicy: "' +
    `${refreshPolicy}" } }\nSELECT 1 AS id`;

  test("@prd T-121.5 known-failing E-066 an unknown refreshPolicy fails compilation", () =>
    knownFailing("E-066", async () => {
      const unknown = await compile("definitions/m.sqlx", materializedView("always"));
      const known = await compile("definitions/m.sqlx", materializedView("on_dependency_change"));
      if (unknown.exitCode === 0) {
        throw new SymptomSeen("compile with the unknown refreshPolicy exits 0");
      }
      expect(unknown.exitCode, `unknown: ${unknown.stderr}`).equals(1);
      expect(unknown.stderr).contains("always");
      expect(unknown.stderr).contains("on_dependency_change");
      expect(known.exitCode, `known: ${known.stderr}`).equals(0);
    }),
  );

  const SELECT = "SELECT 1 AS id, 1 AS day, 'us' AS region";
  const SUB_PARTITIONED =
    'postgres: { partition: { kind: "range", columns: ["day"], partitions: [{ name: "p", ' +
    'values: "FROM (0) TO (9)", subPartition: { kind: "list", columns: ["region"], ' +
    "partitions: [{ name: \"us\", values: \"IN ('us')\" }] } }] } }";

  test("@prd T-123.4 known-failing E-047 a uniqueKey without a partition column fails compilation", () =>
    knownFailing("E-047", async () => {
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
      if (columnMissing.exitCode === 0) {
        throw new SymptomSeen("compile with a uniqueKey that lacks the partition column exits 0");
      }
      expect(columnMissing.exitCode, `column_missing: ${columnMissing.stderr}`).equals(1);
      expect(columnMissing.stderr).contains("uniqueKey");
      expect(columnMissing.stderr).contains("day");
      expect(subColumnMissing.exitCode, `sub_column_missing: ${subColumnMissing.stderr}`).equals(1);
      expect(subColumnMissing.stderr).contains("uniqueKey");
      expect(subColumnMissing.stderr).contains("region");
      expect(complete.exitCode, `complete: ${complete.stderr}`).equals(0);
    }),
  );
});
