import { expect } from "chai";

import { compile } from "sa/core/compilers";
import { suite, test } from "sa/testing";

suite("core/compilers", () => {
  suite("compile", () => {
    test("compiles sqlx to js", () => {
      const code = `config { type: "table" } select 1`;
      const path = "definitions/foo.sqlx";
      const result = compile(code, path);
      expect(result).to.include("sqlanvil.sqlxAction");
      expect(result).to.include('name: "foo"');
      expect(result).to.include('{ type: "table" }');
      // The sqlx compiler will format the query.
      expect(result).to.include("select 1");
    });

    test("escapes the action name derived from the file name", () => {
      const result = compile("select 1", 'definitions/a"b.sqlx');
      expect(result).to.include('name: "a\\"b"');
    });

    test("compiles yml to js", () => {
      const code = "foo: bar";
      const path = "definitions/foo.yml";
      const result = compile(code, path);
      expect(result).to.equal(`exports.asJson = {"foo":"bar"}`);
    });

    test("compiles yaml to js", () => {
      const code = `
- item1
- item2`;
      const path = "definitions/foo.yaml";
      const result = compile(code, path);
      expect(result).to.equal(`exports.asJson = ["item1","item2"]`);
    });

    test("throws error for invalid yaml", () => {
      const code = "foo: : bar";
      const path = "definitions/foo.yaml";
      expect(() => compile(code, path)).to.throw(
        `${path} is not a valid YAML file: YAMLException: bad indentation of a mapping entry (1:6)`,
      );
    });

    test("compiles empty and comment-only yaml to undefined", () => {
      expect(compile("", "definitions/empty.yaml")).to.equal("exports.asJson = undefined");
      expect(compile("  \n", "definitions/ws.yaml")).to.equal("exports.asJson = undefined");
      expect(compile("# only a comment\n", "definitions/comment.yaml")).to.equal(
        "exports.asJson = undefined",
      );
    });

    test("throws error for multi-document yaml", () => {
      const path = "definitions/multi.yaml";
      expect(() => compile("a: 1\n---\nb: 2", path)).to.throw(
        `${path} is not a valid YAML file: YAMLException: expected a single document in the stream, but found more`,
      );
    });

    test("compiles yaml with merge keys and keeps unquoted dates as strings", () => {
      const code = `
defaults: &defaults
  env: prod
  releaseDate: 2024-01-15
action:
  <<: *defaults
  enabled: yes
`;
      expect(compile(code, "definitions/foo.yaml")).to.equal(
        `exports.asJson = {"defaults":{"env":"prod","releaseDate":"2024-01-15"},"action":{"env":"prod","releaseDate":"2024-01-15","enabled":"yes"}}`,
      );
    });

    test("compiles ipynb to js", () => {
      const code = '{"cells": []}';
      const path = "definitions/foo.ipynb";
      const result = compile(code, path);
      expect(result).to.equal('exports.asJson = {"cells":[]}');
    });

    test("throws error for invalid ipynb json", () => {
      const code = '{"cells": [}';
      const path = "definitions/foo.ipynb";
      expect(() => compile(code, path)).to.throw(`Error parsing ${path} as JSON:`);
    });

    test("compiles sql to js", () => {
      const code = "select 1";
      const path = "definitions/foo.sql";
      const result = compile(code, path);
      expect(result).to.equal("exports.query = `select 1`;");
    });

    test("escapes backticks in sql", () => {
      const code = "select `a` from `b`";
      const path = "definitions/foo.sql";
      const result = compile(code, path);
      expect(result).to.equal("exports.query = `select \\`a\\` from \\`b\\``;");
    });

    test("escapes backslashes in sql", () => {
      const code = "select ''";
      const path = "definitions/foo.sql";
      const result = compile(code, path);
      expect(result).to.equal("exports.query = `select ''`;");
    });

    test("escapes template literals in sql", () => {
      const code = "select ${foo}";
      const path = "definitions/foo.sql";
      const result = compile(code, path);
      expect(result).to.equal("exports.query = `select \\${foo}`;");
    });

    test("returns raw code for other file types", () => {
      const code = "const a = 1;";
      const path = "definitions/foo.js";
      const result = compile(code, path);
      expect(result).to.equal(code);
    });

    test("returns raw code for files with no extension", () => {
      const code = "const a = 1;";
      const path = "definitions/foo";
      const result = compile(code, path);
      expect(result).to.equal(code);
    });

    test("compiles md to js contents export", () => {
      const code = "# this table defines";
      const path = "definitions/foo.md";
      const result = compile(code, path);
      expect(result).to.equal("exports.contents = `# this table defines`;");
    });

    test("escapes backslashes in md", () => {
      const code = "select ''";
      const path = "definitions/foo.md";
      const result = compile(code, path);
      expect(result).to.equal("exports.contents = `select ''`;");
    });
    test("escapes newlines in md", () => {
      const code = `
- item1
- item2`;
      const path = "definitions/foo.md";
      const result = compile(code, path);
      expect(result).to.equal("exports.contents = `\n- item1\n- item2`;");
    });
    test("escapes template literals in md", () => {
      const code = "select ${foo}";
      const path = "definitions/foo.md";
      const result = compile(code, path);
      expect(result).to.equal("exports.contents = `select \\${foo}`;");
    });
    test("escapes backslashes and backticks in md", () => {
      const code = "c = '\\'";
      const path = "definitions/foo.md";
      const result = compile(code, path);
      expect(result).to.equal("exports.contents = `c = '\\\\'`;");
    });
    test("escapes backticks in md", () => {
      const code = "select `a` from `b`";
      const path = "definitions/foo.md";
      const result = compile(code, path);
      expect(result).to.equal("exports.contents = `select \\`a\\` from \\`b\\``;");
    });

    test("compiles uppercase and mixed-case file extensions identically to lowercase", () => {
      expect(compile(`config { type: "table" } select 1`, "definitions/foo.SQLX")).to.equal(
        compile(`config { type: "table" } select 1`, "definitions/foo.sqlx"),
      );
      expect(compile("foo: bar", "definitions/foo.YAML")).to.equal(
        `exports.asJson = {"foo":"bar"}`,
      );
      expect(compile("foo: bar", "definitions/foo.Yml")).to.equal(`exports.asJson = {"foo":"bar"}`);
      expect(compile('{"cells": []}', "definitions/foo.IPYNB")).to.equal(
        'exports.asJson = {"cells":[]}',
      );
      expect(compile("select 1", "definitions/foo.SQL")).to.equal("exports.query = `select 1`;");
      expect(compile("# heading", "definitions/foo.MD")).to.equal(
        "exports.contents = `# heading`;",
      );
    });
  });
});
