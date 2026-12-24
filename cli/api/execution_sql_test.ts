import { expect } from "chai";
import * as fs from "fs-extra";

import { BigQueryExecutionSql } from "sa/cli/api/dbadapters/bigquery_execution_sql";
import { ExecutionSql } from "sa/cli/api/dbadapters/execution_sql";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

suite("ExecutionSql with 'onSchemaChange'", () => {
  const executionSql = new ExecutionSql(
    {
      defaultDatabase: "project-id",
      defaultSchema: "dataset-id",
    },
    "2.0.0",
    () => "test_uuid",
  );

  const baseTable: sqlanvil.ITable = {
    type: "incremental",
    enumType: sqlanvil.TableType.INCREMENTAL,
    target: {
      database: "project-id",
      schema: "dataset-id",
      name: "incremental_on_schema_change",
    },
    query: "select 1 as id, 'a' as field1",
    incrementalQuery: "select 1 as id, 'a' as field1, 'new' as field2",
  };

  const tableMetadata: sqlanvil.ITableMetadata = {
    type: sqlanvil.TableMetadata.Type.TABLE,
    fields: [
      {
        name: "id",
        primitive: sqlanvil.Field.Primitive.INTEGER,
      },
      {
        name: "field1",
        primitive: sqlanvil.Field.Primitive.STRING,
      },
    ],
  };

  test("generates script for FAIL strategy", () => {
    const table = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.FAIL,
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync("cli/api/goldens/on_schema_change_fail.sql", "utf8");
    expect(sql).to.equal(expectedSql.trim());
  });

  test("generates script for EXTEND strategy", () => {
    const table = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.EXTEND,
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync("cli/api/goldens/on_schema_change_extend.sql", "utf8");
    expect(sql).to.equal(expectedSql.trim());
  });

  test("generates script for SYNCHRONIZE strategy", () => {
    const table = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.SYNCHRONIZE,
      uniqueKey: ["id"],
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync("cli/api/goldens/on_schema_change_synchronize.sql", "utf8");
    expect(sql).to.equal(expectedSql.trim());
  });

  // BigQuery rejects a DECLARE that follows any other statement in a block, at parse time
  // (upstream dataform-co/dataform#2307).
  test("places all DECLARE statements before any executable statement in generated script body", () => {
    for (const strategy of [
      sqlanvil.OnSchemaChange.FAIL,
      sqlanvil.OnSchemaChange.EXTEND,
      sqlanvil.OnSchemaChange.SYNCHRONIZE,
    ]) {
      const table = {
        ...baseTable,
        onSchemaChange: strategy,
        uniqueKey: ["id"],
      };
      const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
      const scriptSql = tasks.build()[0].statement;
      expect(scriptSql).to.match(/^BEGIN\n/);

      const scriptBody = scriptSql.split("BEGIN\n")[1].split("\nEXCEPTION WHEN ERROR THEN")[0];
      const statements = scriptBody
        .split(";")
        .map((s) =>
          s
            .split("\n")
            .filter((line) => !line.trim().startsWith("--"))
            .join("\n")
            .trim(),
        )
        .filter((s) => s.length > 0);

      let seenNonDeclare = false;
      for (const stmt of statements) {
        if (stmt.toUpperCase().startsWith("DECLARE ")) {
          expect(
            seenNonDeclare,
            `DECLARE statement appeared after non-DECLARE statement in strategy ${sqlanvil.OnSchemaChange[strategy]}: "${stmt}"`,
          ).to.equal(false);
        } else {
          seenNonDeclare = true;
        }
      }
    }
  });

  test("generates simple merge for IGNORE strategy", () => {
    const table = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.IGNORE,
      uniqueKey: ["id"],
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync("cli/api/goldens/on_schema_change_ignore.sql", "utf8");
    expect(sql).to.equal(expectedSql.trim());
  });

  test("generates INSERT_OVERWRITE script for IGNORE strategy", () => {
    const table = {
      ...baseTable,
      incrementalStrategy: sqlanvil.IncrementalStrategy.INSERT_OVERWRITE,
      bigquery: {
        partitionBy: "DATE(ts)",
        incrementalPredicates: ["T.ts >= '2024-01-01'", "S.ts >= '2024-01-01'"],
      },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync("cli/api/goldens/insert_overwrite_ignore.sql", "utf8");
    expect(sql).to.equal(expectedSql.trim());
  });

  test("generates INSERT_OVERWRITE script for EXTEND strategy", () => {
    const table = {
      ...baseTable,
      incrementalStrategy: sqlanvil.IncrementalStrategy.INSERT_OVERWRITE,
      onSchemaChange: sqlanvil.OnSchemaChange.EXTEND,
      bigquery: {
        partitionBy: "DATE(ts)",
      },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync("cli/api/goldens/insert_overwrite_extend.sql", "utf8");
    expect(sql).to.equal(expectedSql.trim());
  });

  // Upstream shipped goldens/insert_overwrite_simple_column.sql with no test referencing it. The
  // case is worth covering: a bare column partition rather than an expression like DATE(ts), which
  // is what most partitioned tables actually use.
  test("generates INSERT_OVERWRITE script for a bare column partition", () => {
    const table = {
      ...baseTable,
      incrementalStrategy: sqlanvil.IncrementalStrategy.INSERT_OVERWRITE,
      bigquery: { partitionBy: "date_col" },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
    const sql = tasks
      .build()
      .map((t) => t.statement)
      .join("\n;\n");
    const expectedSql = fs.readFileSync(
      "cli/api/goldens/insert_overwrite_simple_column.sql",
      "utf8",
    );
    expect(sql).to.equal(expectedSql.trim());
  });

  test("validate: table stub wraps the query + LIMIT 0 (BigQuery)", () => {
    expect(
      executionSql.validationStubSql({
        enumType: sqlanvil.TableType.TABLE,
        target: { database: "project-id", schema: "dataset-id", name: "x" },
        query: "select 1 as id",
      }),
    ).to.equal("create table `project-id.dataset-id.x` as select * from (select 1 as id) limit 0");
  });

  test("validate: view stub is CREATE VIEW (BigQuery)", () => {
    expect(
      executionSql.validationStubSql({
        enumType: sqlanvil.TableType.VIEW,
        target: { database: "project-id", schema: "dataset-id", name: "x" },
        query: "select 1 as id",
      }),
    ).to.equal("create view `project-id.dataset-id.x` as select 1 as id");
  });

  test("validate: shadow dataset create/drop are project-qualified + cascade (BigQuery)", () => {
    expect(executionSql.createSchemaSql("dataset-id__sqlanvil_validate_1")).to.equal(
      "create schema if not exists `project-id.dataset-id__sqlanvil_validate_1`",
    );
    expect(executionSql.dropSchemaCascadeSql("dataset-id__sqlanvil_validate_1")).to.equal(
      "drop schema if exists `project-id.dataset-id__sqlanvil_validate_1` cascade",
    );
  });

  test("executes dynamic DML inside the script block for onSchemaChange", () => {
    for (const strategy of [
      sqlanvil.OnSchemaChange.FAIL,
      sqlanvil.OnSchemaChange.EXTEND,
      sqlanvil.OnSchemaChange.SYNCHRONIZE,
    ]) {
      const table = {
        ...baseTable,
        onSchemaChange: strategy,
        uniqueKey: ["id"],
      };
      const tasks = executionSql.publishTasks(table, { fullRefresh: false }, tableMetadata);
      const builtTasks = tasks.build();
      expect(builtTasks.length).to.equal(1);

      const fullSql = builtTasks[0].statement;

      const parts = fullSql.split("\nEXCEPTION WHEN ERROR THEN\n");
      expect(parts.length).to.equal(2);
      const [bodyPart, errorHandlerPart] = parts;
      expect(bodyPart).to.match(/^BEGIN\n/);
      expect(bodyPart).to.include("SET sqlanvil_columns_list =");
      expect(bodyPart).to.include("SET sqlanvil_columns_merge =");
      expect(bodyPart).to.include("EXECUTE IMMEDIATE");
      expect(errorHandlerPart).to.match(/\n  RAISE;\nEND;$/);
      expect(errorHandlerPart).to.not.include("insert into");
      expect(errorHandlerPart).to.not.include("merge ");
      expect(errorHandlerPart).to.not.include("field1");
    }
  });

  test("error handler only drops fully qualified tables", () => {
    // The handler only needs to drop the empty temp table used for the schema comparison. The
    // staging table is a script-scoped temporary table, which BigQuery drops with the script.
    for (const strategy of [
      sqlanvil.OnSchemaChange.FAIL,
      sqlanvil.OnSchemaChange.EXTEND,
      sqlanvil.OnSchemaChange.SYNCHRONIZE,
    ]) {
      const table = {
        ...baseTable,
        onSchemaChange: strategy,
        uniqueKey: ["id"],
      };
      const fullSql = executionSql
        .publishTasks(table, { fullRefresh: false }, tableMetadata)
        .build()[0].statement;

      const errorHandler = fullSql.split("EXCEPTION WHEN ERROR THEN")[1];
      const droppedTables = [...errorHandler.matchAll(/DROP TABLE IF EXISTS `([^`]+)`/g)].map(
        (match) => match[1],
      );
      expect(droppedTables).to.have.lengthOf(1);
      for (const droppedTable of droppedTables) {
        expect(
          droppedTable,
          `error handler for ${sqlanvil.OnSchemaChange[strategy]} drops an unqualified table`,
        ).to.match(/^[^.]+\.[^.]+\.[^.]+$/);
      }
    }
  });

  test("escapes double quotes and backslashes of updatePartitionFilter and incrementalPredicates in dynamic DML for onSchemaChange", () => {
    const updatePartitionFilter = String.raw`region = "EU"`;
    // The triple quotes would terminate the EXECUTE IMMEDIATE string literal if left unescaped.
    const incrementalPredicate = String.raw`T.field1 != """a\\b"""`;
    const bigquery = { updatePartitionFilter, incrementalPredicates: [incrementalPredicate] };

    const tables: { [name: string]: sqlanvil.ITable } = {
      MERGE: {
        ...baseTable,
        onSchemaChange: sqlanvil.OnSchemaChange.EXTEND,
        uniqueKey: ["id"],
        bigquery,
      },
      INSERT_OVERWRITE: {
        ...baseTable,
        onSchemaChange: sqlanvil.OnSchemaChange.EXTEND,
        incrementalStrategy: sqlanvil.IncrementalStrategy.INSERT_OVERWRITE,
        bigquery: { ...bigquery, partitionBy: "DATE(ts)" },
      },
    };

    for (const [name, table] of Object.entries(tables)) {
      const fullSql = executionSql
        .publishTasks(table, { fullRefresh: false }, tableMetadata)
        .build()[0].statement;

      const dynamicDmlBlocks = fullSql.split('EXECUTE IMMEDIATE ("""');
      expect(dynamicDmlBlocks.length, `${name}: number of dynamic DML blocks`).to.equal(2);
      // The part of the string literal up to its first closing triple quote (which precedes the
      // concatenated column list) holds the whole condition built from the user-provided values.
      const literal = dynamicDmlBlocks[1].split('"""')[0];

      expect(literal, name).to.include(String.raw`and T.region = \"EU\"`);
      expect(literal, name).to.include(String.raw`and (T.field1 != \"\"\"a\\\\b\"\"\")`);

      // Evaluating the escape sequences of the literal yields the original values back.
      const evaluatedLiteral = literal.replace(/\\(.)/g, "$1");
      expect(evaluatedLiteral, name).to.include(`and T.${updatePartitionFilter}`);
      expect(evaluatedLiteral, name).to.include(`and (${incrementalPredicate})`);
    }
  });

  test("places incrementalPreOps and incrementalPostOps inside script block with inner BEGIN...END block for onSchemaChange", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.EXTEND,
      incrementalPreOps: ["DECLARE watermark TIMESTAMP;\nSET watermark = CURRENT_TIMESTAMP();"],
      incrementalPostOps: ["SELECT watermark;"],
    };
    const builtTasks = executionSql
      .publishTasks(table, { fullRefresh: false }, tableMetadata)
      .build();
    expect(builtTasks.length).to.equal(1);

    const fullSql = builtTasks[0].statement;
    expect(fullSql).to.match(/^BEGIN\nDECLARE watermark TIMESTAMP;/);
    expect(fullSql).to.include(
      "BEGIN\nDECLARE watermark TIMESTAMP;\nSET watermark = CURRENT_TIMESTAMP();\n\nBEGIN\n\n-- Declare variables for schema comparison and strategy execution.",
    );
    expect(fullSql).to.include(
      "-- Cleanup staging table\nDROP TABLE IF EXISTS `staging_table_temp_test_uuid`;\nEND;\n\nSELECT watermark;\nEXCEPTION WHEN ERROR THEN",
    );
  });

  test("wraps core body in inner BEGIN...END block when only incrementalPostOps are set for onSchemaChange", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.SYNCHRONIZE,
      incrementalPostOps: ["SELECT 1;"],
    };
    const builtTasks = executionSql
      .publishTasks(table, { fullRefresh: false }, tableMetadata)
      .build();
    expect(builtTasks.length).to.equal(1);

    const fullSql = builtTasks[0].statement;
    // The internal variables are declared at the start of the inner block...
    expect(fullSql).to.match(
      /^BEGIN\nBEGIN\n\n-- Declare variables for schema comparison and strategy execution.\nDECLARE sqlanvil_columns ARRAY<STRING>;/,
    );
    // ...which is closed before the post-operations, so they are out of scope there.
    const [beforePostOps] = fullSql.split("SELECT 1;");
    expect(beforePostOps).to.match(/\nEND;\n\n$/);
    expect((beforePostOps.match(/^BEGIN$/gm) || []).length).to.equal(
      (beforePostOps.match(/^END;$/gm) || []).length + 1,
    );
    const declaredVariables = [...fullSql.matchAll(/^\s*DECLARE (\w+)/gm)].map((match) => match[1]);
    expect(declaredVariables.length).to.be.greaterThan(0);
    for (const declaredVariable of declaredVariables) {
      expect(declaredVariable).to.match(/^sqlanvil_/);
    }
  });

  // Upstream #2498: the SYNCHRONIZE guard matches top-level column names case-insensitively, as
  // INFORMATION_SCHEMA.COLUMNS reports them, while the MERGE ON condition keeps each key as written.
  test("extracts lowercased top-level column names from uniqueKey entries in SYNCHRONIZE drop guard while keeping MERGE ON keys intact", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.SYNCHRONIZE,
      uniqueKey: [
        "`My-Id`",
        " `First Name` ",
        "`X`",
        "`My-Rec`.`sub-id`",
        "`my-rec`.other",
        "Other_Rec.`sub-id`",
        "SAFE.PARSE_DATE('%Y', dt)",
        "`",
        "``",
        "Plain_Id",
      ],
    };
    const fullSql = executionSql
      .publishTasks(table, { fullRefresh: false }, tableMetadata)
      .build()[0].statement;

    expect(fullSql).to.include(
      `WHERE LOWER(col) IN UNNEST(["my-id","first name","x","my-rec","other_rec","safe.parse_date('%y', dt)","\`","\`\`","plain_id"])`,
    );
    expect(fullSql).to.include(
      "on T.`My-Id` = S.`My-Id` " +
        "and T. `First Name`  = S. `First Name`  " +
        "and T.`X` = S.`X` " +
        "and T.`My-Rec`.`sub-id` = S.`My-Rec`.`sub-id` " +
        "and T.`my-rec`.other = S.`my-rec`.other " +
        "and T.Other_Rec.`sub-id` = S.Other_Rec.`sub-id` " +
        "and T.SAFE.PARSE_DATE('%Y', dt) = S.SAFE.PARSE_DATE('%Y', dt) " +
        "and T.` = S.` " +
        "and T.`` = S.`` " +
        "and T.Plain_Id = S.Plain_Id",
    );
  });
});

suite("ExecutionSql target identifiers", () => {
  const executionSql = new ExecutionSql(
    { defaultDatabase: "project-id", defaultSchema: "dataset-id" },
    "2.0.0",
    () => "test_uuid",
  );

  test("escapes the target when creating and dropping a table", () => {
    // The name contains every character that could end a quoted identifier or a string literal.
    const target = { database: "project-id", schema: "dataset-id", name: "a`b\"c'd\\" };
    // The target as a quoted identifier: backslashes and backticks are escaped.
    const identifier = "`project-id.dataset-id.a\\`b\"c'd\\\\`";

    expect(executionSql.resolveTarget(target)).equals(identifier);
    expect(executionSql.dropIfExists(target, sqlanvil.TableMetadata.Type.TABLE)).equals(
      `drop table if exists ${identifier}`,
    );
    expect(
      executionSql
        .publishTasks(
          { type: "table", enumType: sqlanvil.TableType.TABLE, target, query: "select 1" },
          {},
        )
        .build()
        .map((task) => task.statement),
    ).deep.equals([`create or replace table ${identifier} as select 1`]);
  });

  test("escapes the project, dataset and name everywhere in the onSchemaChange script", () => {
    const table: sqlanvil.ITable = {
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      target: { database: "p`r", schema: "d\\s", name: "a`b\"c'd\\" },
      query: "select 1 as id, 'a' as field1",
      incrementalQuery: "select 1 as id, 'a' as field1, 'new' as field2",
      onSchemaChange: sqlanvil.OnSchemaChange.SYNCHRONIZE,
      uniqueKey: ["id"],
    };
    const tableMetadata: sqlanvil.ITableMetadata = {
      type: sqlanvil.TableMetadata.Type.TABLE,
      fields: [
        { name: "id", primitive: sqlanvil.Field.Primitive.INTEGER },
        { name: "field1", primitive: sqlanvil.Field.Primitive.STRING },
      ],
    };

    const sql = executionSql
      .publishTasks(table, { fullRefresh: false }, tableMetadata)
      .build()
      .map((task) => task.statement)
      .join("\n;\n");

    // The script must be the SYNCHRONIZE golden with nothing but the target changed.
    const expectedSql = [
      [
        "`project-id.dataset-id.incremental_on_schema_change_sa_temp_test_uuid_empty`",
        "`p\\`r.d\\\\s.a\\`b\"c'd\\\\_sa_temp_test_uuid_empty`",
      ],
      [
        "`project-id.dataset-id.INFORMATION_SCHEMA.COLUMNS`",
        "`p\\`r.d\\\\s.INFORMATION_SCHEMA.COLUMNS`",
      ],
      [
        "'incremental_on_schema_change_sa_temp_test_uuid_empty'",
        "'a`b\"c\\'d\\\\_sa_temp_test_uuid_empty'",
      ],
      ["'incremental_on_schema_change'", "'a`b\"c\\'d\\\\'"],
      // Every other use of the target is inside a string literal, where the backslashes and
      // double quotes of the quoted identifier are escaped once more.
      [
        "`project-id.dataset-id.incremental_on_schema_change`",
        "`p\\\\`r.d\\\\\\\\s.a\\\\`b\\\"c'd\\\\\\\\`",
      ],
    ].reduce(
      (script, [plain, escaped]) => script.split(plain).join(escaped),
      fs.readFileSync("cli/api/goldens/on_schema_change_synchronize.sql", "utf8"),
    );
    expect(expectedSql).not.to.include("project-id");
    expect(expectedSql).not.to.include("incremental_on_schema_change");
    expect(sql).to.equal(expectedSql.trim());
  });
});

suite("ExecutionSql with Postgres/Supabase", () => {
  const executionSql = new ExecutionSql(
    {
      warehouse: "postgres",
      defaultDatabase: "my_db",
      defaultSchema: "public",
    },
    "2.0.0",
  );

  const baseTable: sqlanvil.ITable = {
    type: "table",
    enumType: sqlanvil.TableType.TABLE,
    target: {
      schema: "public",
      name: "my_table",
    },
    query: "select 1 as id, 'a' as field1",
  };

  test("builds a table under a temporary name and swaps it in", () => {
    const tasks = executionSql.publishTasks(baseTable, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.eql([
      'create table "my_db"."public"."my_table__sa_new" as select 1 as id, \'a\' as field1',
      'drop table if exists "my_db"."public"."my_table" cascade',
      'alter table "my_db"."public"."my_table__sa_new" rename to "my_table"',
    ]);
  });

  test("generates drop and create view", () => {
    const viewTable = {
      ...baseTable,
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
    };
    const tasks = executionSql.publishTasks(viewTable, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.have.lengthOf(2);
    expect(statements[0]).to.equal('drop view if exists "my_db"."public"."my_table" cascade');
    expect(statements[1]).to.equal(
      'create view "my_db"."public"."my_table" as select 1 as id, \'a\' as field1',
    );
  });

  test("generates incremental insert (no unique keys)", () => {
    const incTable = {
      ...baseTable,
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
    };
    const tableMetadata: sqlanvil.ITableMetadata = {
      type: sqlanvil.TableMetadata.Type.TABLE,
      fields: [
        { name: "id", primitive: sqlanvil.Field.Primitive.INTEGER },
        { name: "field1", primitive: sqlanvil.Field.Primitive.STRING },
      ],
    };
    const tasks = executionSql.publishTasks(incTable, { fullRefresh: false }, tableMetadata);
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.have.lengthOf(1);
    expect(statements[0]).to.equal(
      'insert into "my_db"."public"."my_table" ("id", "field1") select "id", "field1" from (select 1 as id, \'a\' as field1) as insertions',
    );
  });

  test("generates incremental upsert (with unique keys)", () => {
    const incTable = {
      ...baseTable,
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      uniqueKey: ["id"],
    };
    const tableMetadata: sqlanvil.ITableMetadata = {
      type: sqlanvil.TableMetadata.Type.TABLE,
      fields: [
        { name: "id", primitive: sqlanvil.Field.Primitive.INTEGER },
        { name: "field1", primitive: sqlanvil.Field.Primitive.STRING },
      ],
    };
    const tasks = executionSql.publishTasks(incTable, { fullRefresh: false }, tableMetadata);
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.have.lengthOf(1);
    expect(statements[0]).to.equal(
      'insert into "my_db"."public"."my_table" ("id", "field1") select "id", "field1" from (select 1 as id, \'a\' as field1) as insertions on conflict ("id") do update set "field1" = EXCLUDED."field1"',
    );
  });

  test("create table applies postgres storage options (unlogged, fillfactor, tablespace)", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: { unlogged: true, fillfactor: 70, tablespace: "fast_ssd" },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements[0]).to.equal(
      'create unlogged table "my_db"."public"."my_table__sa_new" with (fillfactor=70) tablespace "fast_ssd" as select 1 as id, \'a\' as field1',
    );
  });

  test("create table emits postgres indexes as separate statements", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: {
        indexes: [
          {
            name: "ix_my_table_id",
            columns: ["id"],
            method: sqlanvil.PostgresOptions.Index.Method.BTREE,
          },
          {
            name: "ix_my_table_field1",
            columns: ["field1"],
            method: sqlanvil.PostgresOptions.Index.Method.GIN,
            unique: true,
            include: ["id"],
            where: "field1 is not null",
          },
        ],
      },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.have.lengthOf(7);
    expect(statements[1]).to.equal(
      'create index "ix_my_table_id__sa_new" on "my_db"."public"."my_table__sa_new" using btree ("id")',
    );
    expect(statements[2]).to.equal(
      'create unique index "ix_my_table_field1__sa_new" on "my_db"."public"."my_table__sa_new" using gin ("field1") include ("id") where (field1 is not null)',
    );
    expect(statements.slice(5)).to.eql([
      'alter index "my_db"."public"."ix_my_table_id__sa_new" rename to "ix_my_table_id"',
      'alter index "my_db"."public"."ix_my_table_field1__sa_new" rename to "ix_my_table_field1"',
    ]);
  });

  test("create index without a name derives one (no zero-length identifier)", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: {
        indexes: [{ columns: ["id"] }, { columns: ["field1", "id"], unique: true }],
      },
    };
    const statements = executionSql
      .publishTasks(table, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    // Names are derived as <table>_<cols>_idx (or _key for unique) -- never "".
    expect(statements.join("\n")).to.not.include('""');
    expect(statements[1]).to.equal(
      'create index "my_table_id_idx__sa_new" on "my_db"."public"."my_table__sa_new" using btree ("id")',
    );
    expect(statements[2]).to.equal(
      'create unique index "my_table_field1_id_key__sa_new" on "my_db"."public"."my_table__sa_new" using btree ("field1", "id")',
    );
    expect(statements.slice(5)).to.eql([
      'alter index "my_db"."public"."my_table_id_idx__sa_new" rename to "my_table_id_idx"',
      'alter index "my_db"."public"."my_table_field1_id_key__sa_new" rename to "my_table_field1_id_key"',
    ]);
  });

  test("incremental fresh-create emits postgres indexes", () => {
    const incTable: sqlanvil.ITable = {
      ...baseTable,
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      postgres: {
        indexes: [
          { name: "ix_inc", columns: ["id"], method: sqlanvil.PostgresOptions.Index.Method.BRIN },
        ],
      },
    };
    // No tableMetadata -> the table doesn't exist yet -> fresh create path.
    const tasks = executionSql.publishTasks(incTable, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.include(
      'create index "ix_inc__sa_new" on "my_db"."public"."my_table__sa_new" using brin ("id")',
    );
  });

  test("materialized view emits CREATE MATERIALIZED VIEW", () => {
    const mvTable: sqlanvil.ITable = {
      ...baseTable,
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      materialized: true,
    };
    const tasks = executionSql.publishTasks(mvTable, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.eql([
      'create materialized view "my_db"."public"."my_table__sa_new" as select 1 as id, \'a\' as field1',
      'drop materialized view if exists "my_db"."public"."my_table" cascade',
      'alter materialized view "my_db"."public"."my_table__sa_new" rename to "my_table"',
    ]);
  });

  test("create index applies a per-column operator class", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: {
        indexes: [
          {
            name: "ix_doc_trgm",
            columns: ["field1"],
            method: sqlanvil.PostgresOptions.Index.Method.GIN,
            opclass: "gin_trgm_ops",
          },
        ],
      },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements[1]).to.equal(
      'create index "ix_doc_trgm__sa_new" on "my_db"."public"."my_table__sa_new" using gin ("field1" gin_trgm_ops)',
    );
  });

  test("partitioned table builds via a staging table + child partitions", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: {
        partition: {
          kind: sqlanvil.PostgresOptions.Partition.Kind.RANGE,
          columns: ["id"],
          partitions: [{ name: "p0", values: "FROM (0) TO (100)" }],
          includeDefault: true,
        },
      },
    };
    const tasks = executionSql.publishTasks(table, { fullRefresh: false });
    const statements = tasks.build().map((t) => t.statement);
    expect(statements).to.eql([
      'drop table if exists "my_db"."public"."my_table__sa_stage" cascade',
      'create unlogged table "my_db"."public"."my_table__sa_stage" as select 1 as id, \'a\' as field1 with no data',
      'create table "my_db"."public"."my_table__sa_new" (like "my_db"."public"."my_table__sa_stage" including defaults) partition by range ("id")',
      'create table "my_db"."public"."my_table__p0__sa_new" partition of "my_db"."public"."my_table__sa_new" for values FROM (0) TO (100)',
      'create table "my_db"."public"."my_table__default__sa_new" partition of "my_db"."public"."my_table__sa_new" default',
      'insert into "my_db"."public"."my_table__sa_new" select * from (select 1 as id, \'a\' as field1) as q',
      'drop table if exists "my_db"."public"."my_table__sa_stage" cascade',
      'drop table if exists "my_db"."public"."my_table" cascade',
      'alter table "my_db"."public"."my_table__sa_new" rename to "my_table"',
      'alter table "my_db"."public"."my_table__p0__sa_new" rename to "my_table__p0"',
      'alter table "my_db"."public"."my_table__default__sa_new" rename to "my_table__default"',
    ]);
  });

  test("partitioned parent honors tablespace", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: {
        tablespace: "fast_ssd",
        partition: {
          kind: sqlanvil.PostgresOptions.Partition.Kind.RANGE,
          columns: ["id"],
          partitions: [{ name: "p0", values: "FROM (0) TO (100)" }],
        },
      },
    };
    const statements = executionSql
      .publishTasks(table, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(statements).to.include(
      'create table "my_db"."public"."my_table__sa_new" (like "my_db"."public"."my_table__sa_stage" including defaults) partition by range ("id") tablespace "fast_ssd"',
    );
  });

  test("sub-partitioned child emits a nested PARTITION BY and its sub-partitions", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      postgres: {
        partition: {
          kind: sqlanvil.PostgresOptions.Partition.Kind.RANGE,
          columns: ["id"],
          partitions: [
            {
              name: "p0",
              values: "FROM (0) TO (100)",
              subPartition: {
                kind: sqlanvil.PostgresOptions.Partition.Kind.LIST,
                columns: ["field1"],
                partitions: [{ name: "us", values: "IN ('a')" }],
              },
            },
          ],
        },
      },
    };
    const statements = executionSql
      .publishTasks(table, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(statements).to.include(
      'create table "my_db"."public"."my_table__p0__sa_new" partition of "my_db"."public"."my_table__sa_new" for values FROM (0) TO (100) partition by list ("field1")',
    );
    expect(statements).to.include(
      'create table "my_db"."public"."my_table__p0__us__sa_new" partition of "my_db"."public"."my_table__p0__sa_new" for values IN (\'a\')',
    );
  });

  test("materialized view honors no_data (WITH NO DATA)", () => {
    const mvTable: sqlanvil.ITable = {
      ...baseTable,
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      materialized: true,
      postgres: { noData: true },
    };
    const statements = executionSql
      .publishTasks(mvTable, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(statements[0]).to.equal(
      'create materialized view "my_db"."public"."my_table__sa_new" as select 1 as id, \'a\' as field1 with no data',
    );
  });

  test("materialized view refreshes in place when it exists and refresh_policy is set", () => {
    const mvTable: sqlanvil.ITable = {
      ...baseTable,
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      materialized: true,
      postgres: { refreshPolicy: "on_dependency_change" },
    };
    const existing: sqlanvil.ITableMetadata = {
      type: sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
      fields: [],
    };
    const statements = executionSql
      .publishTasks(mvTable, { fullRefresh: false }, existing)
      .build()
      .map((t) => t.statement);
    expect(statements).to.eql(['refresh materialized view "my_db"."public"."my_table"']);
  });

  test("incremental post-ops: one-time DDL runs on create, not on incremental append", () => {
    const incTable: sqlanvil.ITable = {
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      target: { schema: "public", name: "my_table" },
      query: "select 1 as id",
      incrementalQuery: "select 1 as id",
      uniqueKey: ["id"],
      preOps: ["create-time preop"],
      postOps: ["alter table add primary key (id)"], // one-time DDL
      incrementalPreOps: ["append preop"],
      incrementalPostOps: ["append postop"],
    };
    const tableMetadata: sqlanvil.ITableMetadata = {
      type: sqlanvil.TableMetadata.Type.TABLE,
      fields: [{ name: "id", primitive: sqlanvil.Field.Primitive.INTEGER }],
    };

    // Create / full-refresh (no existing table): plain preOps/postOps run, so the
    // ADD PRIMARY KEY happens exactly once when the table is built.
    const created = executionSql
      .publishTasks(incTable, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(created).to.include("create-time preop");
    expect(created).to.include("alter table add primary key (id)");
    expect(created).to.not.include("append postop");

    // Incremental append (table already exists): incremental*Ops run, and the
    // one-time ADD PRIMARY KEY is NOT re-issued (which would error).
    const appended = executionSql
      .publishTasks(incTable, { fullRefresh: false }, tableMetadata)
      .build()
      .map((t) => t.statement);
    expect(appended).to.include("append preop");
    expect(appended).to.include("append postop");
    expect(appended).to.not.include("alter table add primary key (id)");
  });

  test("validate: table stub is CREATE TABLE … WITH NO DATA", () => {
    expect(executionSql.validationStubSql(baseTable)).to.equal(
      'create table "my_db"."public"."my_table" as select 1 as id, \'a\' as field1 with no data',
    );
  });

  test("validate: view stub is CREATE VIEW", () => {
    const view = { ...baseTable, enumType: sqlanvil.TableType.VIEW };
    expect(executionSql.validationStubSql(view)).to.equal(
      'create view "my_db"."public"."my_table" as select 1 as id, \'a\' as field1',
    );
  });

  test("validate: schema create/drop are isolated + cascade", () => {
    expect(executionSql.createSchemaSql("public__sqlanvil_validate_1")).to.equal(
      'create schema if not exists "public__sqlanvil_validate_1"',
    );
    expect(executionSql.dropSchemaCascadeSql("public__sqlanvil_validate_1")).to.equal(
      'drop schema if exists "public__sqlanvil_validate_1" cascade',
    );
  });
});

suite("ExecutionSql with the Supabase table block", () => {
  const executionSql = new ExecutionSql(
    { warehouse: "supabase", defaultDatabase: "my_db", defaultSchema: "public" },
    "2.0.0",
  );
  const target = '"my_db"."public"."documents"';
  const temporary = '"my_db"."public"."documents__sa_new"';
  const extension = "create extension if not exists vector cascade";
  const IndexType = sqlanvil.SupabaseOptions.VectorConfig.IndexType;

  const baseTable: sqlanvil.ITable = {
    type: "table",
    enumType: sqlanvil.TableType.TABLE,
    target: { schema: "public", name: "documents" },
    query: "select 1 as id",
    postOps: ["user post op"],
    supabase: {
      ownerRole: "service_role",
      enableRls: true,
      publishToRealtime: true,
      vectors: [{ column: "embedding", indexType: IndexType.HNSW, params: { m: "16" } }],
    },
  };
  const supabaseStatements = [
    `alter table ${target} owner to "service_role"`,
    `alter table ${target} enable row level security`,
    `alter table ${target} replica identity full`,
    `alter publication supabase_realtime add table ${target}`,
  ];

  test("table: applies the block after create, before post-ops", () => {
    const statements = executionSql
      .publishTasks(baseTable, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(statements).deep.equals([
      extension,
      `create table ${temporary} as select 1 as id`,
      `create index "documents_embedding_idx__sa_new" on ${temporary} using hnsw ("embedding" vector_cosine_ops) with (m = 16)`,
      `drop table if exists ${target} cascade`,
      `alter table ${temporary} rename to "documents"`,
      'alter index "my_db"."public"."documents_embedding_idx__sa_new" rename to "documents_embedding_idx"',
      ...supabaseStatements,
      "user post op",
    ]);
  });

  test("ivfflat vectors honor opclass and other params", () => {
    const statements = executionSql
      .publishTasks(
        {
          ...baseTable,
          postOps: [],
          supabase: {
            vectors: [
              {
                column: "embedding",
                indexType: IndexType.IVFFLAT,
                params: { opclass: "vector_l2_ops", lists: "100" },
              },
            ],
          },
        },
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(statements[0]).equals(extension);
    expect(statements[2]).equals(
      `create index "documents_embedding_idx__sa_new" on ${temporary} using ivfflat ("embedding" vector_l2_ops) with (lists = 100)`,
    );
  });

  test("incremental: applies the block on create, not on append", () => {
    const incTable: sqlanvil.ITable = {
      ...baseTable,
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      incrementalQuery: "select 1 as id",
      postOps: [],
      incrementalPostOps: [],
    };
    const created = executionSql
      .publishTasks(incTable, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(created.slice(-supabaseStatements.length)).deep.equals(supabaseStatements);

    const appended = executionSql
      .publishTasks(
        incTable,
        { fullRefresh: false },
        {
          type: sqlanvil.TableMetadata.Type.TABLE,
          fields: [{ name: "id", primitive: sqlanvil.Field.Primitive.INTEGER }],
        },
      )
      .build()
      .map((t) => t.statement);
    [extension, ...supabaseStatements].forEach((statement) =>
      expect(appended).not.to.include(statement),
    );
  });

  test("nested supabase.postgres options apply when postgres is not set", () => {
    const statements = executionSql
      .publishTasks(
        {
          ...baseTable,
          postOps: [],
          supabase: { postgres: { unlogged: true, indexes: [{ name: "ix_id", columns: ["id"] }] } },
        },
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(statements).deep.equals([
      `create unlogged table ${temporary} as select 1 as id`,
      `create index "ix_id__sa_new" on ${temporary} using btree ("id")`,
      `drop table if exists ${target} cascade`,
      `alter table ${temporary} rename to "documents"`,
      'alter index "my_db"."public"."ix_id__sa_new" rename to "ix_id"',
    ]);
  });

  test("a table without the block is unchanged", () => {
    const statements = executionSql
      .publishTasks({ ...baseTable, postOps: [], supabase: undefined }, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(statements).deep.equals([
      `create table ${temporary} as select 1 as id`,
      `drop table if exists ${target} cascade`,
      `alter table ${temporary} rename to "documents"`,
    ]);
  });
});

suite("mysql execution sql", () => {
  const project: sqlanvil.IProjectConfig = { warehouse: "mysql" };
  const sql = new ExecutionSql(project, "1.5.0");
  const baseTable = (over: Partial<sqlanvil.ITable> = {}): sqlanvil.ITable => ({
    target: { schema: "db", name: "t" },
    query: "select 1 as id",
    enumType: sqlanvil.TableType.TABLE,
    ...over,
  });

  test("table: drop + CTAS with backticks", () => {
    const stmts = sql
      .publishTasks(baseTable(), { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("drop table if exists `db`.`t`");
    expect(stmts).to.include("create table `db`.`t` as select 1 as id");
  });

  test("view: CREATE OR REPLACE VIEW", () => {
    const stmts = sql
      .publishTasks(baseTable({ enumType: sqlanvil.TableType.VIEW }), { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("create or replace view `db`.`t` as select 1 as id");
  });

  test("incremental fresh-create adds a unique index on the uniqueKey", () => {
    const stmts = sql
      .publishTasks(baseTable({ enumType: sqlanvil.TableType.INCREMENTAL, uniqueKey: ["id"] }), {
        fullRefresh: true,
      })
      .build()
      .map((t) => t.statement);
    expect(
      stmts.some((s) => /alter table `db`\.`t` add unique index .* \(`id`\)/.test(s)),
    ).to.equal(true);
  });

  test("incremental append upserts via ON DUPLICATE KEY UPDATE", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          enumType: sqlanvil.TableType.INCREMENTAL,
          uniqueKey: ["id"],
          incrementalQuery: "select 1 as id",
        }),
        { fullRefresh: false },
        {
          target: { schema: "db", name: "t" },
          type: sqlanvil.TableMetadata.Type.TABLE,
          fields: [{ name: "id" }, { name: "v" }],
        },
      )
      .build()
      .map((t) => t.statement);
    expect(
      stmts.some((s) => s.includes("on duplicate key update") && s.includes("`v` = values(`v`)")),
    ).to.equal(true);
  });

  test("materialized view builds a refreshed table snapshot (drop view+table, CTAS)", () => {
    const stmts = sql
      .publishTasks(baseTable({ enumType: sqlanvil.TableType.VIEW, materialized: true }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("drop view if exists `db`.`t`");
    expect(stmts).to.include("drop table if exists `db`.`t`");
    expect(stmts).to.include("create table `db`.`t` as select 1 as id");
    expect(stmts.some((s) => /create or replace view/.test(s))).to.equal(false);
  });

  test("materialized view honors the mysql:{} block (engine + indexes)", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          enumType: sqlanvil.TableType.VIEW,
          materialized: true,
          mysql: { engine: "InnoDB", indexes: [{ name: "ix_id", columns: ["id"] }] },
        }),
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(stmts.some((s) => /create table `db`\.`t` engine=InnoDB as /.test(s))).to.equal(true);
    expect(stmts).to.include("alter table `db`.`t` add index `ix_id` (`id`)");
  });

  test("table options: engine + charset land in the CTAS", () => {
    const stmts = sql
      .publishTasks(baseTable({ mysql: { engine: "InnoDB", charset: "utf8mb4" } }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(
      stmts.some((s) => /create table `db`\.`t` engine=InnoDB default charset=utf8mb4 as /.test(s)),
    ).to.equal(true);
  });

  test("indexes emit ALTER TABLE ADD INDEX after the CTAS", () => {
    const stmts = sql
      .publishTasks(baseTable({ mysql: { indexes: [{ name: "ix_label", columns: ["label"] }] } }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("alter table `db`.`t` add index `ix_label` (`label`)");
  });

  test("unique index emits ADD UNIQUE INDEX with a derived name when unnamed", () => {
    const stmts = sql
      .publishTasks(baseTable({ mysql: { indexes: [{ columns: ["id"], unique: true }] } }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("alter table `db`.`t` add unique index `t_id_key` (`id`)");
  });

  test("row_format lands in the CTAS after the other table options", () => {
    const stmts = sql
      .publishTasks(baseTable({ mysql: { engine: "InnoDB", rowFormat: "DYNAMIC" } }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(
      stmts.some((s) => /create table `db`\.`t` engine=InnoDB row_format=DYNAMIC as /.test(s)),
    ).to.equal(true);
  });

  test("fulltext index emits ADD FULLTEXT INDEX", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          mysql: { indexes: [{ name: "ft_body", columns: ["body"], type: "fulltext" }] },
        }),
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("alter table `db`.`t` add fulltext index `ft_body` (`body`)");
  });

  test("spatial index emits ADD SPATIAL INDEX", () => {
    const stmts = sql
      .publishTasks(baseTable({ mysql: { indexes: [{ columns: ["geom"], type: "spatial" }] } }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include("alter table `db`.`t` add spatial index `t_geom_idx` (`geom`)");
  });

  test("index column prefix lengths emit MySQL prefix syntax and stay out of derived names", () => {
    const stmts = sql
      .publishTasks(baseTable({ mysql: { indexes: [{ columns: ["description(50)", "id"] }] } }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include(
      "alter table `db`.`t` add index `t_description_id_idx` (`description`(50), `id`)",
    );
  });

  test("a fulltext index cannot also be unique", () => {
    expect(() =>
      sql
        .publishTasks(
          baseTable({
            mysql: { indexes: [{ columns: ["body"], type: "fulltext", unique: true }] },
          }),
          { fullRefresh: false },
        )
        .build(),
    ).to.throw(/fulltext index cannot also be unique/);
  });

  test("an unknown index type is rejected", () => {
    expect(() =>
      sql
        .publishTasks(baseTable({ mysql: { indexes: [{ columns: ["id"], type: "hash" }] } }), {
          fullRefresh: false,
        })
        .build(),
    ).to.throw(/index type must be "fulltext" or "spatial"/);
  });

  test("incremental fresh-create carries table options and user indexes alongside the uniqueKey index", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          enumType: sqlanvil.TableType.INCREMENTAL,
          uniqueKey: ["id"],
          mysql: { engine: "InnoDB", indexes: [{ name: "ix_label", columns: ["label"] }] },
        }),
        { fullRefresh: true },
      )
      .build()
      .map((t) => t.statement);
    // CTAS on the fresh-create path carries the engine option.
    expect(stmts.some((s) => /create table `db`\.`t` engine=InnoDB as /.test(s))).to.equal(true);
    // The auto uniqueKey unique index is still emitted.
    expect(stmts.some((s) => /add unique index `uq_db_t` \(`id`\)/.test(s))).to.equal(true);
    // The user-declared index is additive.
    expect(stmts).to.include("alter table `db`.`t` add index `ix_label` (`label`)");
  });

  test("table pre_operations / post_operations run around the build (issue #44)", () => {
    const stmts = sql
      .publishTasks(baseTable({ preOps: ["set @x = 1"], postOps: ["analyze table `db`.`t`"] }), {
        fullRefresh: false,
      })
      .build()
      .map((t) => t.statement);
    expect(stmts[0]).to.equal("set @x = 1");
    expect(stmts[stmts.length - 1]).to.equal("analyze table `db`.`t`");
    // Ops bracket the create: preOp before the CTAS, postOp after.
    expect(stmts.indexOf("set @x = 1")).to.be.lessThan(
      stmts.findIndex((s) => s.startsWith("create table")),
    );
  });

  test("view pre_operations / post_operations run around CREATE OR REPLACE VIEW", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          enumType: sqlanvil.TableType.VIEW,
          preOps: ["set @v = 1"],
          postOps: ["set @v = 2"],
        }),
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(stmts).to.eql([
      "set @v = 1",
      "create or replace view `db`.`t` as select 1 as id",
      "set @v = 2",
    ]);
  });

  test("incremental: one-time post-op runs on create, incremental* ops on append (issue #44)", () => {
    const incTable = baseTable({
      enumType: sqlanvil.TableType.INCREMENTAL,
      uniqueKey: ["id"],
      incrementalQuery: "select 1 as id",
      preOps: ["create-time preop"],
      postOps: ["alter table `db`.`t` add primary key (`id`)"], // one-time DDL
      incrementalPreOps: ["append preop"],
      incrementalPostOps: ["append postop"],
    });

    // Create / full-refresh (no existing table): plain preOps/postOps run.
    const created = sql
      .publishTasks(incTable, { fullRefresh: false })
      .build()
      .map((t) => t.statement);
    expect(created).to.include("create-time preop");
    expect(created).to.include("alter table `db`.`t` add primary key (`id`)");
    expect(created).to.not.include("append postop");

    // Incremental append (table already exists): incremental* ops run, one-time DDL does not.
    const appended = sql
      .publishTasks(
        incTable,
        { fullRefresh: false },
        {
          target: { schema: "db", name: "t" },
          type: sqlanvil.TableMetadata.Type.TABLE,
          fields: [{ name: "id" }],
        },
      )
      .build()
      .map((t) => t.statement);
    expect(appended).to.include("append preop");
    expect(appended).to.include("append postop");
    expect(appended).to.not.include("alter table `db`.`t` add primary key (`id`)");
  });

  test("partition: RANGE emits explicit child definitions after table options", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          mysql: {
            engine: "InnoDB",
            partition: {
              kind: sqlanvil.MysqlOptions.Partition.Kind.RANGE,
              expression: "id",
              partitions: [
                { name: "p0", values: "values less than (10)" },
                { name: "pmax", values: "values less than maxvalue" },
              ],
            },
          },
        }),
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(stmts).to.include(
      "create table `db`.`t` engine=InnoDB partition by range (id) " +
        "(partition p0 values less than (10), partition pmax values less than maxvalue) as select 1 as id",
    );
  });

  test("partition: HASH/KEY emit PARTITIONS <n>", () => {
    const hash = sql
      .publishTasks(
        baseTable({
          mysql: {
            partition: {
              kind: sqlanvil.MysqlOptions.Partition.Kind.HASH,
              expression: "id",
              count: 4,
            },
          },
        }),
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(hash).to.include(
      "create table `db`.`t` partition by hash (id) partitions 4 as select 1 as id",
    );

    const key = sql
      .publishTasks(
        baseTable({
          mysql: {
            partition: {
              kind: sqlanvil.MysqlOptions.Partition.Kind.KEY,
              expression: "id",
              count: 2,
            },
          },
        }),
        { fullRefresh: false },
      )
      .build()
      .map((t) => t.statement);
    expect(key).to.include(
      "create table `db`.`t` partition by key (id) partitions 2 as select 1 as id",
    );
  });

  test("partition: applies on the incremental fresh-create path", () => {
    const stmts = sql
      .publishTasks(
        baseTable({
          enumType: sqlanvil.TableType.INCREMENTAL,
          uniqueKey: ["id"],
          mysql: {
            partition: {
              kind: sqlanvil.MysqlOptions.Partition.Kind.RANGE,
              expression: "id",
              partitions: [{ name: "pmax", values: "values less than maxvalue" }],
            },
          },
        }),
        { fullRefresh: true },
      )
      .build()
      .map((t) => t.statement);
    expect(
      stmts.some((s) =>
        /partition by range \(id\) \(partition pmax values less than maxvalue\) as /.test(s),
      ),
    ).to.equal(true);
  });

  test("validate: table stub wraps the query + LIMIT 0", () => {
    expect(sql.validationStubSql(baseTable())).to.equal(
      "create table `db`.`t` as select * from (select 1 as id) as _sa_stub limit 0",
    );
  });

  test("validate: view stub is CREATE OR REPLACE VIEW", () => {
    expect(sql.validationStubSql(baseTable({ enumType: sqlanvil.TableType.VIEW }))).to.equal(
      "create or replace view `db`.`t` as select 1 as id",
    );
  });

  test("validate: shadow schema is a CREATE/DROP DATABASE", () => {
    expect(sql.createSchemaSql("db__sqlanvil_validate_1")).to.equal(
      "create database if not exists `db__sqlanvil_validate_1`",
    );
    expect(sql.dropSchemaCascadeSql("db__sqlanvil_validate_1")).to.equal(
      "drop database if exists `db__sqlanvil_validate_1`",
    );
  });
});

// Upstream #2505: temp table names come from crypto.randomBytes, not Math.random.
suite("ExecutionSql default uniqueIdGenerator", () => {
  const executionSql = new ExecutionSql(
    { defaultDatabase: "project-id", defaultSchema: "dataset-id" },
    "2.0.0",
  );
  const tableMetadata: sqlanvil.ITableMetadata = {
    type: sqlanvil.TableMetadata.Type.TABLE,
    fields: [{ name: "id", primitive: sqlanvil.Field.Primitive.INTEGER }],
  };
  const baseTable: sqlanvil.ITable = {
    type: "incremental",
    enumType: sqlanvil.TableType.INCREMENTAL,
    target: { database: "project-id", schema: "dataset-id", name: "tbl" },
    query: "SELECT 1 AS id, TIMESTAMP '2024-01-01 00:00:00 UTC' AS ts",
    incrementalQuery: "SELECT 2 AS id, TIMESTAMP '2024-01-02 00:00:00 UTC' AS ts",
    incrementalStrategy: sqlanvil.IncrementalStrategy.INSERT_OVERWRITE,
    bigquery: { partitionBy: "DATE(ts)" },
  };

  test("generates 16-character lowercase hex temporary identifiers for onSchemaChange and staging tables", () => {
    const table: sqlanvil.ITable = {
      ...baseTable,
      onSchemaChange: sqlanvil.OnSchemaChange.EXTEND,
    };

    const sql = executionSql
      .publishTasks(table, { fullRefresh: false }, tableMetadata)
      .build()[0].statement;

    const emptyTempMatches = sql.match(/tbl_sa_temp_[0-9a-f]{16}_empty/g);
    const stagingMatches = sql.match(/`staging_table_temp_[0-9a-f]{16}`/g);

    expect(emptyTempMatches).to.have.lengthOf(4);
    expect(new Set(emptyTempMatches).size).to.equal(1);
    expect(stagingMatches).to.have.lengthOf(4);
    expect(new Set(stagingMatches).size).to.equal(1);

    const emptyTempId = emptyTempMatches[0].slice("tbl_sa_temp_".length, -"_empty".length);
    const stagingId = stagingMatches[0].slice("`staging_table_temp_".length, -"`".length);
    expect(stagingId).to.not.equal(emptyTempId);
  });

  test("generates distinct temporary identifiers across consecutive invocations", () => {
    const firstSql = executionSql
      .publishTasks(baseTable, { fullRefresh: false }, tableMetadata)
      .build()[0].statement;
    const secondSql = executionSql
      .publishTasks(baseTable, { fullRefresh: false }, tableMetadata)
      .build()[0].statement;

    const firstId = firstSql.match(/`staging_table_temp_([0-9a-f]{16})`/)?.[1];
    const secondId = secondSql.match(/`staging_table_temp_([0-9a-f]{16})`/)?.[1];

    expect(firstId).to.match(/^[0-9a-f]{16}$/);
    expect(secondId).to.match(/^[0-9a-f]{16}$/);
    expect(firstId).to.not.equal(secondId);
  });
});

// Upstream #2464: --full-refresh rebuilds a protected incremental table only with
// --override-protected. Checked on every warehouse; MySQL used to ignore `protected`.
suite("ExecutionSql protected incremental tables", () => {
  const tableMetadata: sqlanvil.ITableMetadata = {
    type: sqlanvil.TableMetadata.Type.TABLE,
    fields: [{ name: "id", primitive: sqlanvil.Field.Primitive.INTEGER }],
  };
  const table = (isProtected: boolean): sqlanvil.ITable => ({
    type: "incremental",
    enumType: sqlanvil.TableType.INCREMENTAL,
    target: { database: "db", schema: "sch", name: "inc" },
    query: "select 1 as id",
    incrementalQuery: "select 2 as id",
    protected: isProtected,
  });

  for (const warehouse of ["bigquery", "postgres", "supabase", "mysql"]) {
    const executionSql = new ExecutionSql(
      { warehouse, defaultDatabase: "db", defaultSchema: "sch" },
      "2.0.0",
      () => "test_uuid",
    );
    const sql = (isProtected: boolean, runConfig: sqlanvil.IRunConfig) =>
      executionSql
        .publishTasks(table(isProtected), runConfig, tableMetadata)
        .build()
        .map((task) => task.statement)
        .join("\n;\n");
    const append = sql(false, { fullRefresh: false });
    const rebuild = sql(false, { fullRefresh: true });

    test(`${warehouse}: a full refresh appends to a protected table`, () => {
      expect(append).to.not.equal(rebuild);
      expect(sql(true, { fullRefresh: true })).to.equal(append);
    });

    test(`${warehouse}: a full refresh with overrideProtected rebuilds a protected table`, () => {
      expect(sql(true, { fullRefresh: true, overrideProtected: true })).to.equal(rebuild);
    });

    test(`${warehouse}: overrideProtected without a full refresh changes nothing`, () => {
      expect(sql(true, { fullRefresh: false, overrideProtected: true })).to.equal(append);
    });
  }
});

suite("ExecutionSql table types and clean SQL (BigQuery)", () => {
  const executionSql = new ExecutionSql(
    {
      defaultDatabase: "project-id",
      defaultSchema: "dataset-id",
    },
    "3.0.0",
  );
  const target: sqlanvil.ITarget = {
    database: "project-id",
    schema: "dataset-id",
    name: "my_model",
  };
  const allExistingTypes = [
    sqlanvil.TableMetadata.Type.TABLE,
    sqlanvil.TableMetadata.Type.VIEW,
    sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
    sqlanvil.TableMetadata.Type.EXTERNAL,
    sqlanvil.TableMetadata.Type.SNAPSHOT,
    sqlanvil.TableMetadata.Type.UNKNOWN,
  ];

  test("emits no DROP or DECLARE/IF type-detection logic for table, view, or materialized view", () => {
    const actions: sqlanvil.ITable[] = [
      { target, type: "table", enumType: sqlanvil.TableType.TABLE, query: "select 1 as id" },
      { target, type: "view", enumType: sqlanvil.TableType.VIEW, query: "select 1 as id" },
      {
        target,
        type: "view",
        enumType: sqlanvil.TableType.VIEW,
        materialized: true,
        query: "select 1 as id",
      },
      {
        target,
        type: "incremental",
        enumType: sqlanvil.TableType.INCREMENTAL,
        query: "select 1 as id",
        incrementalQuery: "select 2 as id",
      },
    ];

    for (const action of actions) {
      for (const existingType of allExistingTypes) {
        const sql = executionSql
          .publishTasks(action, {}, { target, type: existingType, fields: [{ name: "id" }] })
          .build()
          .map((t) => t.statement)
          .join("\n")
          .toLowerCase();
        expect(sql).to.not.include("drop ");
        expect(sql).to.not.include("declare ");
        expect(sql).to.not.include("information_schema");
      }
    }
  });

  test("dropIfExists names every BigQuery object type the state reports", () => {
    const bigQueryExecutionSql = new BigQueryExecutionSql(
      { defaultDatabase: "project-id", defaultSchema: "dataset-id" },
      "3.0.0",
    );
    const cases: Array<[sqlanvil.TableMetadata.Type, string]> = [
      [sqlanvil.TableMetadata.Type.TABLE, "drop table if exists"],
      [sqlanvil.TableMetadata.Type.VIEW, "drop view if exists"],
      [sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW, "drop materialized view if exists"],
      [sqlanvil.TableMetadata.Type.EXTERNAL, "drop external table if exists"],
      [sqlanvil.TableMetadata.Type.SNAPSHOT, "drop snapshot table if exists"],
    ];
    for (const [type, prefix] of cases) {
      expect(bigQueryExecutionSql.dropIfExists(target, type)).equals(
        `${prefix} \`project-id.dataset-id.my_model\``,
      );
    }
  });

  test("shouldWriteIncrementally is true only when existing object is a TABLE", () => {
    const bigQueryExecutionSql = new BigQueryExecutionSql(
      { defaultDatabase: "project-id", defaultSchema: "dataset-id" },
      "3.0.0",
    );
    const incrementalTable: sqlanvil.ITable = {
      target,
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      query: "select 1 as id",
      incrementalQuery: "select 2 as id",
    };

    expect(
      bigQueryExecutionSql.shouldWriteIncrementally(
        incrementalTable,
        {},
        { target, type: sqlanvil.TableMetadata.Type.TABLE },
      ),
    ).to.equal(true);

    for (const nonTableType of [
      sqlanvil.TableMetadata.Type.VIEW,
      sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
      sqlanvil.TableMetadata.Type.EXTERNAL,
      sqlanvil.TableMetadata.Type.SNAPSHOT,
      sqlanvil.TableMetadata.Type.UNKNOWN,
    ]) {
      expect(
        bigQueryExecutionSql.shouldWriteIncrementally(
          incrementalTable,
          {},
          { target, type: nonTableType },
        ),
        `type ${sqlanvil.TableMetadata.Type[nonTableType]} should not write incrementally`,
      ).to.equal(false);
    }

    expect(bigQueryExecutionSql.shouldWriteIncrementally(incrementalTable, {}, undefined)).to.equal(
      false,
    );
  });

  test("incremental action over existing MATERIALIZED_VIEW uses non-incremental preOps and CREATE OR REPLACE TABLE", () => {
    const incrementalTable: sqlanvil.ITable = {
      target,
      type: "incremental",
      enumType: sqlanvil.TableType.INCREMENTAL,
      protected: true,
      query: "select 1 as id",
      incrementalQuery: "select 2 as id",
      preOps: ["select 'full_pre'"],
      incrementalPreOps: ["select 'inc_pre'"],
      postOps: ["select 'full_post'"],
      incrementalPostOps: ["select 'inc_post'"],
    };

    const sql = executionSql
      .publishTasks(
        incrementalTable,
        { fullRefresh: false },
        { target, type: sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW, fields: [{ name: "id" }] },
      )
      .build()[0].statement;

    expect(sql).to.equal(
      "select 'full_pre';\ncreate or replace table `project-id.dataset-id.my_model` as select 1 as id;\nselect 'full_post'",
    );
  });
});

suite("ExecutionSql table types (Postgres/Supabase)", () => {
  const target: sqlanvil.ITarget = { database: "db", schema: "sch", name: "my_model" };
  const resolved = '"db"."sch"."my_model"';
  const existingTypes = [
    sqlanvil.TableMetadata.Type.TABLE,
    sqlanvil.TableMetadata.Type.VIEW,
    sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
  ];
  const actions: Array<[string, sqlanvil.ITable, string]> = [
    [
      "table",
      { target, type: "table", enumType: sqlanvil.TableType.TABLE, query: "select 1 as id" },
      "table",
    ],
    [
      "view",
      { target, type: "view", enumType: sqlanvil.TableType.VIEW, query: "select 1 as id" },
      "view",
    ],
    [
      "materialized view",
      {
        target,
        type: "view",
        enumType: sqlanvil.TableType.VIEW,
        materialized: true,
        query: "select 1 as id",
      },
      "materialized view",
    ],
    [
      "incremental",
      {
        target,
        type: "incremental",
        enumType: sqlanvil.TableType.INCREMENTAL,
        query: "select 1 as id",
        incrementalQuery: "select 2 as id",
      },
      "table",
    ],
  ];

  for (const warehouse of ["postgres", "supabase"]) {
    const executionSql = new ExecutionSql(
      { warehouse, defaultDatabase: "db", defaultSchema: "sch" },
      "3.0.0",
    );

    // The runner drops a conflicting object before the action (upstream #2585), so the build
    // only ever drops the kind of object it creates.
    for (const [label, action, ownKind] of actions) {
      for (const existingType of existingTypes) {
        test(`${warehouse}: ${label} over an existing ${sqlanvil.TableMetadata.Type[existingType]} drops only a ${ownKind}`, () => {
          const drops = executionSql
            .publishTasks(action, {}, { target, type: existingType, fields: [{ name: "id" }] })
            .build()
            .map((t) => t.statement.toLowerCase())
            .filter((statement) => statement.startsWith("drop "));
          // An incremental over an existing table appends: it drops nothing.
          const appends =
            action.enumType === sqlanvil.TableType.INCREMENTAL &&
            existingType === sqlanvil.TableMetadata.Type.TABLE;
          expect(drops).to.deep.equal(
            appends ? [] : [`drop ${ownKind} if exists ${resolved} cascade`],
          );
        });
      }
    }

    test(`${warehouse}: an incremental appends only to an existing TABLE`, () => {
      const incremental = actions[3][1];
      const append = (type: sqlanvil.TableMetadata.Type) =>
        executionSql
          .publishTasks(
            incremental,
            { fullRefresh: false },
            { target, type, fields: [{ name: "id" }] },
          )
          .build()
          .map((t) => t.statement.toLowerCase());
      expect(append(sqlanvil.TableMetadata.Type.TABLE).join("\n")).to.include("insert into");
      for (const type of [
        sqlanvil.TableMetadata.Type.VIEW,
        sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
      ]) {
        expect(append(type)).to.deep.equal([
          'create table "db"."sch"."my_model__sa_new" as select 1 as id',
          `drop table if exists ${resolved} cascade`,
          'alter table "db"."sch"."my_model__sa_new" rename to "my_model"',
        ]);
      }
    });
  }
});
