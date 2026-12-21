import { expect } from "chai";
import { CompilationSql, quoteIdentifierPath } from "sa/core/compilation_sql";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

suite("CompilationSql", () => {
  suite("resolveTarget", () => {
    test("BigQuery: should format with backticks", () => {
      const config = sqlanvil.ProjectConfig.create({
        warehouse: "bigquery",
        defaultDatabase: "my-gcp-project",
        defaultSchema: "my_schema",
      });
      const compiler = new CompilationSql(config, "3.0.0");

      expect(
        compiler.resolveTarget({
          database: "my-gcp-project",
          schema: "my_schema",
          name: "my_table",
        }),
      ).to.equal("`my-gcp-project.my_schema.my_table`");

      expect(compiler.resolveTarget({ schema: "my_schema", name: "my_table" })).to.equal(
        "`my-gcp-project.my_schema.my_table`",
      );
    });

    test("Postgres: should format with double quotes", () => {
      const configWithDb = sqlanvil.ProjectConfig.create({
        warehouse: "postgres",
        defaultDatabase: "my_db",
        defaultSchema: "public",
      });
      const compilerWithDb = new CompilationSql(configWithDb, "3.0.0");
      expect(
        compilerWithDb.resolveTarget({ database: "my_db", schema: "public", name: "my_table" }),
      ).to.equal('"my_db"."public"."my_table"');

      const configNoDb = sqlanvil.ProjectConfig.create({
        warehouse: "postgres",
        defaultSchema: "public",
      });
      const compilerNoDb = new CompilationSql(configNoDb, "3.0.0");
      expect(compilerNoDb.resolveTarget({ schema: "public", name: "my_table" })).to.equal(
        '"public"."my_table"',
      );
    });

    test("Supabase: should format with double quotes", () => {
      const config = sqlanvil.ProjectConfig.create({
        warehouse: "supabase",
        defaultSchema: "public",
      });
      const compiler = new CompilationSql(config, "3.0.0");

      expect(compiler.resolveTarget({ schema: "public", name: "my_table" })).to.equal(
        '"public"."my_table"',
      );
    });

    test("MySQL: should format with backticks as `schema`.`name`", () => {
      const config = sqlanvil.ProjectConfig.create({
        warehouse: "mysql",
        defaultSchema: "my_db",
      });
      const compiler = new CompilationSql(config, "3.0.0");

      expect(compiler.resolveTarget({ schema: "my_db", name: "my_table" })).to.equal(
        "`my_db`.`my_table`",
      );

      // MySQL has no catalog level, so any database is ignored.
      expect(
        compiler.resolveTarget({ database: "ignored", schema: "my_db", name: "my_table" }),
      ).to.equal("`my_db`.`my_table`");
    });
  });

  suite("sqlString", () => {
    test("BigQuery: escapes using backslashes", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "bigquery" });
      const compiler = new CompilationSql(config, "3.0.0");
      expect(compiler.sqlString("it's a \\test")).to.equal("'it\\'s a \\\\test'");
    });

    test("Postgres/Supabase: escapes doubling single quotes", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "postgres" });
      const compiler = new CompilationSql(config, "3.0.0");
      expect(compiler.sqlString("it's a \\test")).to.equal("'it''s a \\test'");
    });

    test("MySQL: escapes using backslashes", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "mysql" });
      const compiler = new CompilationSql(config, "3.0.0");
      expect(compiler.sqlString("it's a \\test")).to.equal("'it\\'s a \\\\test'");
    });

    test("BigQuery: escapes newlines so quoted literals stay single-line", () => {
      // BigQuery single-quoted string literals cannot span multiple lines, so a
      // raw newline/carriage-return must become the two-char \n / \r escape.
      const config = sqlanvil.ProjectConfig.create({ warehouse: "bigquery" });
      const compiler = new CompilationSql(config, "3.0.0");
      expect(compiler.sqlString("line1\nline2")).to.equal("'line1\\nline2'");
      expect(compiler.sqlString("line1\r\nline2")).to.equal("'line1\\r\\nline2'");
    });

    test("MySQL: escapes newlines so quoted literals stay single-line", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "mysql" });
      const compiler = new CompilationSql(config, "3.0.0");
      expect(compiler.sqlString("line1\nline2")).to.equal("'line1\\nline2'");
      expect(compiler.sqlString("line1\r\nline2")).to.equal("'line1\\r\\nline2'");
    });

    test("Postgres/Supabase: preserves raw newlines (valid in standard SQL literals)", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "postgres" });
      const compiler = new CompilationSql(config, "3.0.0");
      expect(compiler.sqlString("line1\nline2")).to.equal("'line1\nline2'");
    });
  });

  suite("indexAssertion", () => {
    test("BigQuery: columns are unquoted", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "bigquery" });
      const compiler = new CompilationSql(config, "3.0.0");
      const result = compiler.indexAssertion("`my_schema.my_table`", ["col1", "col2"]);
      expect(result).to.contain("col1, col2");
      expect(result).to.contain("FROM `my_schema.my_table`");
    });

    test("Postgres: columns are double-quoted", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "postgres" });
      const compiler = new CompilationSql(config, "3.0.0");
      const result = compiler.indexAssertion('"my_schema"."my_table"', ["col1", "col2"]);
      expect(result).to.contain('"col1", "col2"');
      expect(result).to.contain('FROM "my_schema"."my_table"');
    });

    test("MySQL: columns are backtick-quoted", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "mysql" });
      const compiler = new CompilationSql(config, "3.0.0");
      const result = compiler.indexAssertion("`my_db`.`my_table`", ["col1", "col2"]);
      expect(result).to.contain("`col1`, `col2`");
      expect(result).to.contain("FROM `my_db`.`my_table`");
    });
  });

  suite("rowConditionsAssertion", () => {
    test("BigQuery: a multiline condition produces a single-line failing_row_condition literal", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "bigquery" });
      const compiler = new CompilationSql(config, "3.0.0");
      const result = compiler.rowConditionsAssertion("`db.schema.test`", ["a > 0\n  AND b > 0"]);

      // The label literal is escaped to a single line so BigQuery accepts it...
      expect(result).to.contain("'a > 0\\n  AND b > 0' AS failing_row_condition");
      // ...while the WHERE clause keeps the raw (newline-containing) expression, closed on a new
      // line so a trailing line comment can't swallow the parenthesis (upstream #2424).
      expect(result).to.contain("WHERE NOT (a > 0\n  AND b > 0\n)");
    });

    test("joins multiple conditions with UNION ALL", () => {
      const config = sqlanvil.ProjectConfig.create({ warehouse: "bigquery" });
      const compiler = new CompilationSql(config, "3.0.0");
      const result = compiler.rowConditionsAssertion("`db.schema.test`", [
        "id > 0",
        "name IS NOT NULL",
      ]);
      expect(result).to.contain("'id > 0' AS failing_row_condition");
      expect(result).to.contain("'name IS NOT NULL' AS failing_row_condition");
      expect(result).to.contain("UNION ALL");
    });
  });

  suite("quoteIdentifierPath", () => {
    test("leaves paths without special characters unchanged", () => {
      expect(quoteIdentifierPath("project.dataset.table")).equals("`project.dataset.table`");
      expect(quoteIdentifierPath("domain.com:project.dataset.my table-1")).equals(
        "`domain.com:project.dataset.my table-1`",
      );
    });

    test("escapes backticks", () => {
      expect(quoteIdentifierPath("project.dataset.ta`ble")).equals("`project.dataset.ta\\`ble`");
    });

    test("escapes backslashes before backticks", () => {
      expect(quoteIdentifierPath("table\\")).equals("`table\\\\`");
      expect(quoteIdentifierPath("ta\\`ble")).equals("`ta\\\\\\`ble`");
    });

    test("escapes line breaks", () => {
      expect(quoteIdentifierPath("ta\nb\rle")).equals("`ta\\nb\\rle`");
    });
  });

  suite("resolveTarget escaping (BigQuery)", () => {
    const compilationSql = new CompilationSql(
      { defaultDatabase: "default-project", defaultSchema: "default_dataset" },
      "3.0.0",
    );

    test("resolves the project, dataset and name of the target", () => {
      expect(
        compilationSql.resolveTarget({ database: "project", schema: "dataset", name: "table" }),
      ).equals("`project.dataset.table`");
    });

    test("falls back to the default project and dataset", () => {
      expect(compilationSql.resolveTarget({ name: "table" })).equals(
        "`default-project.default_dataset.table`",
      );
    });

    test("omits the project when neither the target nor the defaults set one", () => {
      expect(
        new CompilationSql({ defaultSchema: "default_dataset" }, "3.0.0").resolveTarget({
          name: "table",
        }),
      ).equals("`default_dataset.table`");
    });

    test("keeps a dataset containing '.' as is", () => {
      expect(
        compilationSql.resolveTarget({ database: "project", schema: "cata.log", name: "table" }),
      ).equals("`project.cata.log.table`");
    });

    [
      {
        field: "project",
        target: { database: "pro`ject\\", schema: "dataset", name: "table" },
        expected: "`pro\\`ject\\\\.dataset.table`",
      },
      {
        field: "dataset",
        target: { database: "project", schema: "data`set\\", name: "table" },
        expected: "`project.data\\`set\\\\.table`",
      },
      {
        field: "name",
        target: { database: "project", schema: "dataset", name: "ta`ble\\" },
        expected: "`project.dataset.ta\\`ble\\\\`",
      },
    ].forEach(({ field, target, expected }) => {
      test(`escapes backticks and backslashes in the ${field}`, () => {
        expect(compilationSql.resolveTarget(target)).equals(expected);
      });
    });
  });

  suite("resolveTarget escaping (Postgres, Supabase, MySQL)", () => {
    ["postgres", "supabase"].forEach((warehouse) => {
      test(`${warehouse}: leaves names without double quotes unchanged`, () => {
        const compilationSql = new CompilationSql({ warehouse, defaultSchema: "public" }, "3.0.0");
        expect(compilationSql.resolveTarget({ schema: "s", name: "my table" })).equals(
          '"s"."my table"',
        );
      });

      test(`${warehouse}: doubles double quotes in the database, schema and name`, () => {
        const compilationSql = new CompilationSql({ warehouse, defaultSchema: "public" }, "3.0.0");
        expect(
          compilationSql.resolveTarget({ database: 'd"b', schema: 's"c', name: 't"able' }),
        ).equals('"d""b"."s""c"."t""able"');
      });
    });

    test("mysql: doubles backticks in the schema and name", () => {
      const compilationSql = new CompilationSql(
        { warehouse: "mysql", defaultSchema: "app" },
        "3.0.0",
      );
      expect(compilationSql.resolveTarget({ schema: "sc`hema", name: "ta`ble\\" })).equals(
        "`sc``hema`.`ta``ble\\`",
      );
    });
  });

  suite("indexAssertion", () => {
    const compilationSql = new CompilationSql({ defaultSchema: "dataset" }, "3.0.0");
    const indexAssertion = (keys: string[]) => compilationSql.indexAssertion("`t`", keys);
    const expectedSql = (columns: string, groupBy: string, table = "`t`") => `
SELECT
  *
FROM (
  SELECT
    ${columns},
    COUNT(1) AS index_row_count
  FROM ${table}
  GROUP BY ${groupBy}
  ) AS data
WHERE index_row_count > 1
`;

    [
      ["user_id"],
      ["user_id", "info.id"],
      ["`info`.`id`", "other.name"],
      ["info . id", "event_ts"],
      ["unique_key_1"],
      ["a, b"],
      ["(info).id"],
      ["DATE(event_ts) AS event_date"],
      ["info.id", "other.id", "DATE(event_ts)"],
    ].forEach((keys) => {
      test(`keeps the SQL unchanged for ${keys.join(", ")}`, () => {
        expect(indexAssertion(keys)).equals(expectedSql(keys.join(", "), keys.join(", ")));
      });
    });

    [
      {
        description: "fields of different structs with the same name",
        keys: ["info.id", "other.id"],
        expected: expectedSql("info.id, other.id AS unique_key_2", "1, 2"),
      },
      {
        description: "field names that differ only in case",
        keys: ["info.id", "other.ID"],
        expected: expectedSql("info.id, other.ID AS unique_key_2", "1, 2"),
      },
      {
        description: "backticked field paths",
        keys: ["`info`.`id`", "other.id"],
        expected: expectedSql("`info`.`id`, other.id AS unique_key_2", "1, 2"),
      },
      {
        description: "a path with spaces around the dot",
        keys: ["info . id", "other.id"],
        expected: expectedSql("info . id, other.id AS unique_key_2", "1, 2"),
      },
      {
        description: "a column named index_row_count",
        keys: ["index_row_count"],
        expected: expectedSql("index_row_count AS unique_key_1", "1"),
      },
      {
        description: "a repeated key",
        keys: ["user_id", "user_id"],
        expected: expectedSql("user_id, user_id AS unique_key_2", "1, 2"),
      },
      {
        description: "an alias that would repeat a key's name in another case",
        keys: ["a.id", "b.id", "UNIQUE_KEY_2", "c.unique_key_3"],
        expected: expectedSql(
          "a.id, b.id AS unique_key_4, UNIQUE_KEY_2, c.unique_key_3",
          "1, 2, 3, 4",
        ),
      },
    ].forEach(({ description, keys, expected }) => {
      test(`aliases clashing keys and groups by position for ${description}`, () => {
        expect(indexAssertion(keys)).equals(expected);
      });
    });

    suite("on Postgres, each key is one quoted column, compared exactly", () => {
      const postgresSql = new CompilationSql(
        { defaultSchema: "dataset", warehouse: "postgres" },
        "3.0.0",
      );
      const postgresAssertion = (keys: string[]) => postgresSql.indexAssertion('"s"."t"', keys);

      test("keeps the SQL unchanged for distinct keys, and for keys differing in case", () => {
        expect(postgresAssertion(["info.id", "other.id", "ID", "id"])).equals(
          expectedSql(
            '"info.id", "other.id", "ID", "id"',
            '"info.id", "other.id", "ID", "id"',
            '"s"."t"',
          ),
        );
      });

      test("aliases a repeated key and a key named index_row_count", () => {
        expect(postgresAssertion(["user_id", "user_id", "index_row_count"])).equals(
          expectedSql(
            '"user_id", "user_id" AS unique_key_2, "index_row_count" AS unique_key_3',
            "1, 2, 3",
            '"s"."t"',
          ),
        );
      });
    });

    suite("on MySQL, each key is one quoted column, compared case-insensitively", () => {
      const mysqlSql = new CompilationSql(
        { defaultSchema: "dataset", warehouse: "mysql" },
        "3.0.0",
      );
      const mysqlAssertion = (keys: string[]) => mysqlSql.indexAssertion("`s`.`t`", keys);

      test("keeps the SQL unchanged for distinct keys", () => {
        expect(mysqlAssertion(["info.id", "other.id"])).equals(
          expectedSql("`info.id`, `other.id`", "`info.id`, `other.id`", "`s`.`t`"),
        );
      });

      test("aliases keys that differ only in case", () => {
        expect(mysqlAssertion(["id", "ID"])).equals(
          expectedSql("`id`, `ID` AS unique_key_2", "1, 2", "`s`.`t`"),
        );
      });
    });
  });
});
