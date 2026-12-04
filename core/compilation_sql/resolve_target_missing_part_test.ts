import { expect } from "chai";
import { CompilationSql } from "sa/core/compilation_sql";
import { suite, test } from "sa/testing";

// E-023: a target with no schema, on a project with no default schema, resolves as it did before
// the identifier escaping of upstream #2520 (5923d271): the missing part prints as `undefined`,
// as BigQuery's resolveTarget still does, instead of throwing.
suite("resolveTarget with a missing schema", () => {
  test("Postgres: prints the missing schema as before", () => {
    const sql = new CompilationSql({ warehouse: "postgres" }, "1.4.8");
    expect(sql.resolveTarget({ schema: "", name: "t" })).to.equal('"undefined"."t"');
  });

  test("Supabase: prints the missing schema as before", () => {
    const sql = new CompilationSql({ warehouse: "supabase" }, "1.4.8");
    expect(sql.resolveTarget({ schema: "", name: "t", database: "db" })).to.equal(
      '"db"."undefined"."t"',
    );
  });

  test("MySQL: prints the missing schema as before", () => {
    const sql = new CompilationSql({ warehouse: "mysql" }, "1.4.8");
    expect(sql.resolveTarget({ schema: "", name: "t" })).to.equal("`undefined`.`t`");
  });

  test("BigQuery: prints the missing schema as before", () => {
    const sql = new CompilationSql({ warehouse: "bigquery" }, "1.4.8");
    expect(sql.resolveTarget({ schema: "", name: "t" })).to.equal("`undefined.t`");
  });
});
