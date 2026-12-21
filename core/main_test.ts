// tslint:disable tsr-detect-non-literal-fs-filename
import { expect } from "chai";
import * as fs from "fs-extra";
import { dump as dumpYaml } from "js-yaml";
import * as path from "path";

import { version } from "sa/core/version";
import { workflowSettingsAsProjectConfig } from "sa/core/workflow_settings";
import { sqlanvil, google } from "sa/protos/ts";
import { asPlainObject, suite, test } from "sa/testing";
import { TmpDirFixture } from "sa/testing/fixtures";
import {
  coreExecutionRequestFromPath,
  runMainInVm,
  VALID_WORKFLOW_SETTINGS_YAML,
  WorkflowSettingsTemplates,
  writeDefinitionFile,
  writeWorkflowSettingsFile,
} from "sa/testing/run_core";

const EMPTY_NOTEBOOK_CONTENTS = '{ "cells": [] }';

interface IVerifiableAction {
  type?: string | null;
  target?: sqlanvil.ITarget | null;
  canonicalTarget?: sqlanvil.ITarget | null;
  dependencyTargets?: sqlanvil.ITarget[] | null;
}

function toVerifiableAction(graph: sqlanvil.ICompiledGraph, actionType: string): IVerifiableAction {
  let action: sqlanvil.IAssertion | sqlanvil.ITable;
  switch (actionType) {
    case "assertion":
      action = graph.assertions[0];
      break;
    case "operations":
      action = graph.operations[0];
      break;
    default:
      action = graph.tables[0];
  }

  return {
    type: actionType,
    target: action.target,
    canonicalTarget: action.canonicalTarget,
    dependencyTargets: action.dependencyTargets,
  };
}

// INFO: if you want to see an overview of the tests in this file, press cmd-k-3 while in
// VSCode, to collapse everything below the third level of indentation.
suite("@sqlanvil/core", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  suite("session", () => {
    suite("resolve succeeds", () => {
      [
        WorkflowSettingsTemplates.bigquery,
        WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
        WorkflowSettingsTemplates.bigqueryWithNamePrefix,
      ].forEach((testConfig) => {
        test(`resolve with name prefix "${testConfig.namePrefix}" and dataset suffix "${testConfig.datasetSuffix}"`, () => {
          const projectDir = tmpDirFixture.createNewTmpDir();
          fs.writeFileSync(
            path.join(projectDir, "workflow_settings.yaml"),
            dumpYaml(sqlanvil.WorkflowSettings.create(testConfig)),
          );
          fs.mkdirSync(path.join(projectDir, "definitions"));
          fs.writeFileSync(path.join(projectDir, "definitions/e.sqlx"), `config {type: "view"}`);
          fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('e')}");

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          const suffix = testConfig.datasetSuffix ? `_${testConfig.datasetSuffix}` : "";
          const prefix = testConfig.namePrefix ? `${testConfig.namePrefix}_` : "";
          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          expect(result.compile.compiledGraph.operations[0].queries[0]).deep.equals(
            `\`defaultDataset${suffix}.${prefix}e\``,
          );
        });
      });
    });

    test("schema suffix is not applied to declarations; refs to a declaration resolve unsuffixed", () => {
      const projectConfig = {
        ...WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
        defaultProject: "defaultProject",
      };
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(projectConfig)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/ext.sqlx"),
        `config { type: "declaration", schema: "raw", name: "ext_table" }`,
      );
      fs.writeFileSync(
        path.join(projectDir, "definitions/consumer.sqlx"),
        `config { type: "view" }\nSELECT * FROM \${ref("ext_table")}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);

      // The declaration's own target is NOT suffixed — it points at a fixed external table.
      expect(asPlainObject(result.compile.compiledGraph.declarations[0].target)).deep.equals({
        database: "defaultProject",
        schema: "raw",
        name: "ext_table",
      });

      // The consuming view IS suffixed.
      const consumer = result.compile.compiledGraph.tables[0];
      expect(consumer.target.schema).equals("defaultDataset_suffix");

      // A ref to the declaration resolves to the UNSUFFIXED declaration target, even under suffix.
      expect(asPlainObject(consumer.dependencyTargets[0])).deep.equals({
        database: "defaultProject",
        schema: "raw",
        name: "ext_table",
      });
      expect(consumer.query).to.contain("defaultProject.raw.ext_table");
      expect(consumer.query).to.not.contain("raw_suffix");
    });

    suite("warehouse config", () => {
      ["bigquery", "postgres", "supabase", "mysql"].forEach((warehouse) => {
        test(`accepts warehouse "${warehouse}"`, () => {
          const projectConfig = workflowSettingsAsProjectConfig(
            sqlanvil.WorkflowSettings.create({ warehouse, defaultDataset: "d" }),
          );
          expect(projectConfig.warehouse).equals(warehouse);
        });
      });

      test("defaults to bigquery when warehouse is unset", () => {
        const projectConfig = workflowSettingsAsProjectConfig(
          sqlanvil.WorkflowSettings.create({ defaultDataset: "d" }),
        );
        expect(projectConfig.warehouse).equals("bigquery");
      });

      test("rejects an unknown warehouse instead of silently defaulting", () => {
        expect(() =>
          workflowSettingsAsProjectConfig(
            sqlanvil.WorkflowSettings.create({ warehouse: "snowflake", defaultDataset: "d" }),
          ),
        ).to.throw(/Unsupported warehouse "snowflake"/);
      });
    });

    suite("resolve with legacy dependencies", () => {
      ["assertion", "incremental", "operations", "table", "view"].forEach((actionType) => {
        test(`for action type: "${actionType}"`, () => {
          const projectDir = tmpDirFixture.createNewTmpDir();
          fs.writeFileSync(
            path.join(projectDir, "workflow_settings.yaml"),
            VALID_WORKFLOW_SETTINGS_YAML,
          );
          fs.mkdirSync(path.join(projectDir, "definitions"));
          fs.writeFileSync(
            path.join(projectDir, "definitions/source_a.sqlx"),
            `
config {
type: "table",
schema: "schema_a",
name: "tbl",
}

SELECT 1`,
          );
          fs.writeFileSync(
            path.join(projectDir, "definitions/source_b.sqlx"),
            `
config {
type: "table",
schema: "schema_b",
name: "tbl",
}

SELECT 1`,
          );
          fs.writeFileSync(
            path.join(projectDir, "definitions/file_with_dependencies.sqlx"),
            `
config {
type: "${actionType}",
dependencies: ["schema_a.tbl"]
}

SELECT 1`,
          );

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          const compiledAction = toVerifiableAction(result.compile.compiledGraph, actionType);
          expect(asPlainObject(compiledAction)).deep.equals(
            asPlainObject({
              type: actionType,
              target: {
                database: "defaultProject",
                schema: "defaultDataset",
                name: "file_with_dependencies",
              },
              canonicalTarget: {
                database: "defaultProject",
                schema: "defaultDataset",
                name: "file_with_dependencies",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  schema: "schema_a",
                  name: "tbl",
                },
              ],
            }),
          );
        });
      });
    });

    test("fails when cannot resolve", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('e')}");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.operations[0].queries[0])).deep.equals(``);
      expect(
        asPlainObject(result.compile.compiledGraph.graphErrors.compilationErrors[0].message),
      ).deep.equals(`Could not resolve "e"`);
    });

    test("failed ref attributes the compilation error to the source sqlx file", () => {
      // Regression test (upstream #2271 / #2266): errors from Session.resolve must be
      // attributed to the action's source file, not to the entry point ("index.js"),
      // without relying on getCallerFile (which vm2 used to defeat by stripping file
      // paths from V8 CallSites). This test locks the fileName on the emitted
      // CompilationError to the sqlx file.
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/mytable.sqlx"),
        `config { type: "view" }\nSELECT 1 FROM \${ref("FOO")}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      const errors = result.compile.compiledGraph.graphErrors.compilationErrors;
      const resolveError = errors.find((e) => e.message === `Could not resolve "FOO"`);
      expect(resolveError, "expected a 'Could not resolve' error").to.not.equal(undefined);
      expect(resolveError.fileName).equals("definitions/mytable.sqlx");
    });

    test("fails when ambiguous resolve", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a", {"schema": "foo"})
publish("a", {"schema": "bar"})
publish("b", {"schema": "foo"}).dependencies("a")`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors?.map((error) => error.message),
      ).deep.equals([
        `Ambiguous Action name: {\"name\":\"a\",\"includeDependentAssertions\":false}. Did you mean one of: foo.a, bar.a.`,
      ]);
    });

    test("ambiguous resolve prefers the action in the default schema", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a", {"schema": "foo"})
publish("a")`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('a')}");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors.compilationErrors)).deep.equals(
        [],
      );
      expect(asPlainObject(result.compile.compiledGraph.operations[0].queries[0])).deep.equals(
        "`defaultProject.defaultDataset.a`",
      );
    });

    test("ambiguous resolve prefers the action in the default database", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a", {"database": "otherProject"})
publish("a")`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('a')}");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors.compilationErrors)).deep.equals(
        [],
      );
      expect(asPlainObject(result.compile.compiledGraph.operations[0].queries[0])).deep.equals(
        "`defaultProject.defaultDataset.a`",
      );
    });

    test("ambiguous dependency prefers the action in the default schema", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a", {"schema": "foo"})
publish("a")
publish("b", {"schema": "foo"}).dependencies("a")`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors.compilationErrors)).deep.equals(
        [],
      );
      const tableB = result.compile.compiledGraph.tables.find((table) => table.target.name === "b");
      expect(asPlainObject(tableB.dependencyTargets)).deep.equals([
        {
          database: "defaultProject",
          schema: "defaultDataset",
          name: "a",
        },
      ]);
    });

    test("still fails when no ambiguous candidate matches the defaults", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a", {"database": "projectFoo"})
publish("a", {"database": "projectBar"})`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('a')}");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      const errorMessages = result.compile.compiledGraph.graphErrors.compilationErrors?.map(
        (error) => error.message,
      );
      expect(errorMessages.length).equals(1);
      expect(errorMessages[0]).to.match(/^Ambiguous Action name/);
    });

    suite("context methods", () => {
      [
        WorkflowSettingsTemplates.bigqueryWithDefaultProjectAndDataset,
        {
          ...WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
          defaultProject: "defaultProject",
        },
        { ...WorkflowSettingsTemplates.bigqueryWithNamePrefix, defaultProject: "defaultProject" },
      ].forEach((testConfig) => {
        test(
          `assertions target context functions with project suffix '${testConfig.projectSuffix}', ` +
            `dataset suffix '${testConfig.datasetSuffix}', and name prefix '${testConfig.namePrefix}'`,
          () => {
            const projectDir = tmpDirFixture.createNewTmpDir();
            fs.writeFileSync(
              path.join(projectDir, "workflow_settings.yaml"),
              dumpYaml(sqlanvil.WorkflowSettings.create(testConfig)),
            );
            fs.mkdirSync(path.join(projectDir, "definitions"));
            fs.writeFileSync(
              path.join(projectDir, "definitions/file.js"),
              'assert("name", ctx => `${ctx.database()}.${ctx.schema()}.${ctx.name()}`)',
            );

            const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

            expect(
              asPlainObject(result.compile.compiledGraph.graphErrors.compilationErrors),
            ).deep.equals([]);
            expect(asPlainObject(result.compile.compiledGraph.assertions[0].query)).deep.equals(
              `defaultProject${testConfig.projectSuffix ? `_suffix` : ""}.` +
                `defaultDataset${testConfig.datasetSuffix ? `_suffix` : ""}.` +
                `${testConfig.namePrefix ? `prefix_` : ""}name`,
            );
          },
        );
      });

      test("assertions database function fails when database is undefined on the proto", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/file.js"),
          'assert("name", ctx => `${ctx.database()}.${ctx.schema()}.${ctx.name()}`)',
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(
          asPlainObject(result.compile.compiledGraph.graphErrors.compilationErrors?.[0]?.message),
        ).deep.equals("Warehouse does not support multiple databases");
      });
    });

    suite("filenames with multiple dots cause compilation errors", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(path.join(projectDir, "definitions/table1.extradot.sqlx"), "SELECT 1");
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:
- operation:
    dataset: "dataset.extradot"
    filename: table2.extradot.sql`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/table2.extradot.sql"), "SELECT 2");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors
          .map(({ message }) => message)
          .sort(),
      ).deep.equals([
        // Each invalid value is reported once (upstream #2488): the name of the table, and the
        // name and dataset of the operation.
        `Action target datasets cannot include '.'`,
        `Action target names cannot include '.'`,
        `Action target names cannot include '.'`,
      ]);
    });

    test("backslash file paths in the compile config are normalized to forward slashes", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/a.sqlx"),
        `config { type: "table" } SELECT 1 AS test`,
      );
      const coreExecutionRequest = sqlanvil.CoreExecutionRequest.create({
        compile: {
          compileConfig: {
            projectDir,
            filePaths: ["definitions\\a.sqlx"],
          },
        },
      });

      const result = runMainInVm(coreExecutionRequest);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables.map((table) => table.fileName)).deep.equals([
        "definitions/a.sqlx",
      ]);
    });

    test("fails when non-unique target", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("name")
publish("name")`,
      );

      const result = runMainInVm(
        coreExecutionRequestFromPath(
          projectDir,
          sqlanvil.ProjectConfig.create({
            defaultSchema: "otherDataset",
          }),
        ),
      );

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors?.map((error) => error.message),
      ).deep.equals([
        `Duplicate action name detected. Names within a schema must be unique across tables, declarations, assertions, and operations:\n\"{\"schema\":\"otherDataset\",\"name\":\"name\",\"database\":\"defaultProject\"}\"`,
        `Duplicate canonical target detected. Canonical targets must be unique across tables, declarations, assertions, and operations:\n\"{\"schema\":\"otherDataset\",\"name\":\"name\",\"database\":\"defaultProject\"}\"`,
        `Duplicate action name detected. Names within a schema must be unique across tables, declarations, assertions, and operations:\n\"{\"schema\":\"otherDataset\",\"name\":\"name\",\"database\":\"defaultProject\"}\"`,
        `Duplicate canonical target detected. Canonical targets must be unique across tables, declarations, assertions, and operations:\n\"{\"schema\":\"otherDataset\",\"name\":\"name\",\"database\":\"defaultProject\"}\"`,
      ]);
    });

    test("fails when circular dependencies", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a").dependencies("b")
publish("b").dependencies("a")`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors?.map((error) => error.message),
      ).deep.equals([
        `Circular dependency detected in chain: [{\"database\":\"defaultProject\",\"name\":\"a\",\"schema\":\"defaultDataset\"} > {\"database\":\"defaultProject\",\"name\":\"b\",\"schema\":\"defaultDataset\"} > defaultProject.defaultDataset.a]`,
      ]);
    });

    test("fails when missing dependency", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(path.join(projectDir, "definitions/file.sql"), "unused");
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a").dependencies("b")`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors?.map((error) => error.message),
      ).deep.equals([
        `Missing dependency detected: Action \"defaultProject.defaultDataset.a\" depends on \"{\"name\":\"b\",\"includeDependentAssertions\":false}\" which does not exist`,
      ]);
    });

    test("semi-colons at the end of SQL statements throws", () => {
      // If this didn't happen, then the generated SQL could be incorrect
      // because of being broken up by semi-colons.

      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.js"),
        `
publish("a", "SELECT 1;\\n");
publish("b", "SELECT 1;");`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors?.map((error) => error.message),
      ).deep.equals([
        "Semi-colons are not allowed at the end of SQL statements.",
        "Semi-colons are not allowed at the end of SQL statements.",
      ]);
    });
  });

  suite("sqlx special characters", () => {
    test("extract blocks", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "table"
}
js {
  var a = 1;
}
/*
A multiline comment
*/
pre_operations {
  SELECT 2;
}
post_operations {
  SELECT 3;
}
-- A single line comment.
SELECT \${a}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].query).equals(`


/*
A multiline comment
*/


-- A single line comment.
SELECT 1`);
      expect(result.compile.compiledGraph.tables[0].preOps[0]).equals(`
  SELECT 2;
`);
      expect(result.compile.compiledGraph.tables[0].postOps[0]).equals(`
  SELECT 3;
`);
    });

    test("backticks appear to users as written", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      const fileContents = `select
  "\`",
  """\`"",
from \`location\``;
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), fileContents);

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.operations[0].queries[0]).equals(fileContents);
    });

    test("backslashes appear to users as written", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      const sqlContents = `select
  regexp_extract('01a_data_engine', '^(\\d{2}\\w)'),
  regexp_extract('01a_data_engine', '^(\\\\d{2}\\\\w)'),
  regexp_extract('\\\\', ''),
  regexp_extract("", r"[0-9]\\"*"),
  """\\ \\? \\\\"""`;
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `config { type: "table" }` + sqlContents + `pre_operations { ${sqlContents} }`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].query.trim()).equals(sqlContents);
      expect(result.compile.compiledGraph.tables[0].preOps[0].trim()).equals(sqlContents);
    });

    test("strings appear to users as written", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      const sqlContents = `select
"""
triple
quotes
""",
"asd\\"123'def",
'asd\\'123"def',

select
"""
triple
quotes
""",
"asd\\"123'def",
'asd\\'123"def'`;
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `config { type: "table" }` + sqlContents + `post_operations { ${sqlContents} }`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].query.trim()).equals(sqlContents);
      expect(result.compile.compiledGraph.tables[0].postOps[0].trim()).equals(sqlContents);
    });

    test("backticks and dollar signs are escaped in sql comments", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      const sqlContents = `-- Evaluated interpolation inside comment: \${1 + 1}
-- Evaluated interpolation inside comment with backslashes: \\\${1+1}
-- Comment with backticks \`
-- Comment with backslash and backtick \\\`
SELECT 1`;
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `config { type: "table" }` + sqlContents + `pre_operations { ${sqlContents} }`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].query.trim()).equals(sqlContents);
      expect(result.compile.compiledGraph.tables[0].preOps[0].trim()).equals(sqlContents);
    });

    test("double-quoted SQL strings with JS placeholders compile without corrupting trailing comments", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      writeWorkflowSettingsFile(
        projectDir,
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      writeDefinitionFile(
        projectDir,
        "file.sqlx",
        [
          'config { type: "table" }',
          'SELECT "${`hello`}" AS greeting, "${\'a"b\'}" AS quoted',
          "-- comment with ${1 + 1}",
        ].join("\n"),
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors)).deep.equals(
        asPlainObject({}),
      );
      expect(asPlainObject(result.compile.compiledGraph.tables)).deep.equals(
        asPlainObject([
          {
            target: {
              schema: "defaultDataset",
              name: "file",
            },
            canonicalTarget: {
              schema: "defaultDataset",
              name: "file",
            },
            fileName: "definitions/file.sqlx",
            type: "table",
            query: '\nSELECT "hello" AS greeting, "a"b" AS quoted\n-- comment with ${1 + 1}',
            disabled: false,
            enumType: "TABLE",
            hermeticity: "NON_HERMETIC",
          },
        ]),
      );
    });

    test("JS template strings and escaped quoted strings in js and config blocks compile cleanly", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      writeWorkflowSettingsFile(
        projectDir,
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      writeDefinitionFile(
        projectDir,
        "file.sqlx",
        [
          'config { type: "table", description: "line1\\n}line2" }',
          "js {",
          "  const price = `price is \\${amount`;",
          "  const tick = `tick \\` and brace } end`;",
          '  const multiline = "a\\n}b";',
          "}",
          "SELECT '${price}' AS price, '${tick}' AS tick, '${multiline}' AS multiline",
        ].join("\n"),
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors)).deep.equals(
        asPlainObject({}),
      );
      expect(asPlainObject(result.compile.compiledGraph.tables)).deep.equals(
        asPlainObject([
          {
            target: {
              schema: "defaultDataset",
              name: "file",
            },
            canonicalTarget: {
              schema: "defaultDataset",
              name: "file",
            },
            fileName: "definitions/file.sqlx",
            type: "table",
            actionDescriptor: {
              description: "line1\n}line2",
            },
            query:
              "\n\nSELECT 'price is ${amount' AS price, 'tick ` and brace } end' AS tick, 'a\n}b' AS multiline",
            disabled: false,
            enumType: "TABLE",
            hermeticity: "NON_HERMETIC",
          },
        ]),
      );
    });

    test("triple-quoted SQL strings with escaped quotes preserve trailing comments", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      writeWorkflowSettingsFile(
        projectDir,
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      const sqlContents = [
        "SELECT",
        "  '''abc\\'''' AS a,",
        '  """abc\\"""" AS b,',
        "  '''a\\'''b''' AS c,",
        "  '''abc\\\\''' AS d,",
        "  r'''a\\'''' AS e",
        "-- comment with ${1 + 1}",
      ].join("\n");
      writeDefinitionFile(projectDir, "file.sqlx", `config { type: "table" }\n${sqlContents}`);

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors)).deep.equals(
        asPlainObject({}),
      );
      expect(asPlainObject(result.compile.compiledGraph.tables)).deep.equals(
        asPlainObject([
          {
            target: {
              schema: "defaultDataset",
              name: "file",
            },
            canonicalTarget: {
              schema: "defaultDataset",
              name: "file",
            },
            fileName: "definitions/file.sqlx",
            type: "table",
            query: `\n${sqlContents}`,
            disabled: false,
            enumType: "TABLE",
            hermeticity: "NON_HERMETIC",
          },
        ]),
      );
    });

    test("backtick-quoted identifiers preserve comment markers, escapes, and interpolation", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      writeWorkflowSettingsFile(
        projectDir,
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      const sqlContents = `# stray \` note
SELECT
  \`TEMPERATURE--BODY\`,
  \`a\\\`--b\`,
  \`c\\\\\`,
  \`d/*e*/f\`,
  \`col--\${suffix}\`
FROM \`my-project.\${dataset}.tbl\``;
      const expectedSql = `# stray \` note
SELECT
  \`TEMPERATURE--BODY\`,
  \`a\\\`--b\`,
  \`c\\\\\`,
  \`d/*e*/f\`,
  \`col--v1\`
FROM \`my-project.ds.tbl\``;
      writeDefinitionFile(
        projectDir,
        "file.sqlx",
        `config { type: "table" }
js { const suffix = "v1"; const dataset = "ds"; }
pre_operations {
  SELECT \`k}--\${suffix}\`
}
${sqlContents}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors)).deep.equals(
        asPlainObject({}),
      );
      expect(result.compile.compiledGraph.tables[0].query.trim()).equals(expectedSql);
      expect(result.compile.compiledGraph.tables[0].preOps[0].trim()).equals("SELECT `k}--v1`");
    });

    test("backtick-quoted identifiers keep comment markers and interpolation on MySQL", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      writeWorkflowSettingsFile(projectDir, "warehouse: mysql\ndefaultDataset: analytics\n");
      writeDefinitionFile(
        projectDir,
        "file.sqlx",
        `config { type: "table" }
js { const suffix = "v1"; }
SELECT \`order\`, \`price--\${suffix}\` FROM \`\${schema()}\`.\`src\``,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(asPlainObject(result.compile.compiledGraph.graphErrors)).deep.equals(
        asPlainObject({}),
      );
      expect(result.compile.compiledGraph.tables[0].query.trim()).equals(
        "SELECT `order`, `price--v1` FROM `analytics`.`src`",
      );
    });
  });

  suite("workflow settings", () => {
    test(`valid workflow_settings.yaml is present`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(result.compile.compiledGraph.projectConfig)).deep.equals(
        asPlainObject({
          warehouse: "bigquery",
          defaultDatabase: "defaultProject",
          defaultSchema: "defaultDataset",
          defaultLocation: "US",
        }),
      );
    });

    test(`fails when no workflow settings file is present`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "Failed to resolve workflow_settings.yaml",
      );
    });

    test(`fails when workflow_settings.yaml cannot be represented in JSON format`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), "&*19132sdS:asd:");

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "workflow_settings.yaml is invalid",
      );
    });

    test(`fails when workflow settings fails to be parsed`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
someKey: and an extra: colon
`,
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "workflow_settings.yaml is not a valid YAML file: YAMLException: bad indentation",
      );
    });

    test(`fails when a valid workflow_settings.yaml contains unknown fields`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        "notAProjectConfigField: value",
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        `Workflow settings error: Unexpected property "notAProjectConfigField", or property value type of "string" is incorrect. See https://sqlanvil.com/docs/reference/configs/#sqlanvil-WorkflowSettings for allowed properties.`,
      );
    });

    // Upstream #1846 (unmerged): a numeric defaultProject/defaultDataset used to surface as an
    // ERR_INVALID_ARG_TYPE from the proto encoder, long after the settings were read.
    test(`fails clearly when workflow_settings.yaml has a non-string defaultDataset`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
defaultProject: defaultProject
defaultDataset: 12345
defaultLocation: US
`,
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "Workflow settings error: defaultDataset must be a string (got 12345)",
      );
    });

    test(`fails clearly when workflow_settings.yaml has a non-string defaultProject`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
defaultProject: 12345
defaultDataset: defaultDataset
defaultLocation: US
`,
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "Workflow settings error: defaultProject must be a string (got 12345)",
      );
    });

    test(`fails when a valid workflow_settings.yaml base level is an array`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), "- someArrayEntry");

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "Expected a top-level object, but found an array",
      );
    });

    test(`does not fail when defaultLocation is not present in workflow_settings.yaml`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
sqlanvilCoreVersion: ${version}
defaultProject: project`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(result.compile.compiledGraph.projectConfig)).deep.equals(
        asPlainObject({
          warehouse: "bigquery",
          defaultDatabase: "project",
        }),
      );
    });

    test(`workflow settings and project config overrides are merged and applied within SQLX files`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
defaultProject: defaultProject
defaultDataset: defaultDataset
defaultLocation: locationInWorkflowSettings
vars:
  selectVar: selectVal
`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "table",
  database: sqlanvil.projectConfig.vars.projectVar,
}
select 1 AS \${sqlanvil.projectConfig.vars.selectVar}`,
      );
      const coreExecutionRequest = sqlanvil.CoreExecutionRequest.create({
        compile: {
          compileConfig: {
            projectDir,
            filePaths: ["definitions/file.sqlx"],
            projectConfigOverride: {
              defaultLocation: "locationInOverride",
              vars: {
                projectVar: "projectVal",
              },
            },
          },
        },
      });

      const result = runMainInVm(coreExecutionRequest);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(result.compile.compiledGraph)).deep.equals(
        asPlainObject({
          sqlanvilCoreVersion: version,
          graphErrors: {},
          jitData: {},
          projectConfig: {
            defaultDatabase: "defaultProject",
            defaultSchema: "defaultDataset",
            defaultLocation: "locationInOverride",
            vars: {
              projectVar: "projectVal",
              selectVar: "selectVal",
            },
            warehouse: "bigquery",
          },
          tables: [
            {
              canonicalTarget: {
                database: "projectVal",
                name: "file",
                schema: "defaultDataset",
              },
              disabled: false,
              enumType: "TABLE",
              fileName: "definitions/file.sqlx",
              hermeticity: "NON_HERMETIC",
              query: "\n\nselect 1 AS selectVal",
              target: {
                database: "projectVal",
                name: "file",
                schema: "defaultDataset",
              },
              type: "table",
            },
          ],
          targets: [
            {
              database: "projectVal",
              name: "file",
              schema: "defaultDataset",
            },
          ],
        }),
      );
    });

    suite("sqlanvil core version", () => {
      test(`main fails when the workflow settings version is not the installed current version`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          `
sqlanvilCoreVersion: 0.0.0
defaultProject: sqlanvil`,
        );

        expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
          `Version mismatch: workflow settings specifies version 0.0.0, but ${version} was found`,
        );
      });

      test(`main succeeds when workflow settings contains the matching version`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          `
sqlanvilCoreVersion: ${version}
defaultProject: project
defaultLocation: US`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph.projectConfig)).deep.equals(
          asPlainObject({
            warehouse: "bigquery",
            defaultDatabase: "project",
            defaultLocation: "US",
          }),
        );
      });
    });

    suite("variables", () => {
      test(`variables in workflow_settings.yaml must be strings`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          `
vars:
  intValue: 1
  strValue: "str"`,
        );

        expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
          "Custom variables defined in workflow settings can only be strings.",
        );
      });

      test(`variables can be referenced in SQLX`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          `
defaultDataset: "defaultDataset"
defaultLocation: "us"
vars:
  descriptionVar: descriptionValue
  columnVar: columnValue`,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/file.sqlx"),
          // Inline assertions follow the action's database and, with no defaultAssertionDataset,
          // its schema (upstream #2455; this was dataform-co/dataform#1295).
          `
config {
  type: "table",
  database: sqlanvil.projectConfig.vars.databaseVar,
  schema: "tableSchema",
  description: sqlanvil.projectConfig.vars.descriptionVar,
  assertions: {
    nonNull: [sqlanvil.projectConfig.vars.columnVar],
  }
}
select 1 AS \${sqlanvil.projectConfig.vars.columnVar}`,
        );
        const coreExecutionRequest = sqlanvil.CoreExecutionRequest.create({
          compile: {
            compileConfig: {
              projectDir,
              filePaths: ["definitions/file.sqlx"],
              projectConfigOverride: {
                vars: {
                  databaseVar: "databaseVal",
                },
              },
            },
          },
        });

        const result = runMainInVm(coreExecutionRequest);

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph)).deep.equals(
          asPlainObject({
            assertions: [
              {
                canonicalTarget: {
                  database: "databaseVal",
                  name: "tableSchema_file_assertions_rowConditions",
                  schema: "tableSchema",
                },
                dependencyTargets: [
                  {
                    database: "databaseVal",
                    name: "file",
                    schema: "tableSchema",
                  },
                ],
                fileName: "definitions/file.sqlx",
                parentAction: {
                  database: "databaseVal",
                  name: "file",
                  schema: "tableSchema",
                },
                query:
                  "\nSELECT\n  'columnValue IS NOT NULL' AS failing_row_condition,\n  *\nFROM `databaseVal.tableSchema.file`\nWHERE NOT (columnValue IS NOT NULL)\n",
                target: {
                  database: "databaseVal",
                  name: "tableSchema_file_assertions_rowConditions",
                  schema: "tableSchema",
                },
              },
            ],
            sqlanvilCoreVersion: version,
            graphErrors: {},
            jitData: {},
            projectConfig: {
              defaultSchema: "defaultDataset",
              defaultLocation: "us",
              vars: {
                databaseVar: "databaseVal",
                descriptionVar: "descriptionValue",
                columnVar: "columnValue",
              },
              warehouse: "bigquery",
            },
            tables: [
              {
                actionDescriptor: {
                  description: "descriptionValue",
                },
                canonicalTarget: {
                  database: "databaseVal",
                  name: "file",
                  schema: "tableSchema",
                },
                disabled: false,
                enumType: "TABLE",
                fileName: "definitions/file.sqlx",
                query: "\n\nselect 1 AS columnValue",
                target: {
                  database: "databaseVal",
                  name: "file",
                  schema: "tableSchema",
                },
                type: "table",
                hermeticity: "NON_HERMETIC",
              },
            ],
            targets: [
              {
                database: "databaseVal",
                name: "file",
                schema: "tableSchema",
              },
              {
                database: "databaseVal",
                name: "tableSchema_file_assertions_rowConditions",
                schema: "tableSchema",
              },
            ],
          }),
        );
      });
    });
  });

  suite("connections", ({ afterEach }) => {
    const tmpDirFixture = new TmpDirFixture(afterEach);

    test("connections are parsed into projectConfig and warehouse can name one", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: analytics
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  bigquery_public:
    platform: bigquery
    project: bigquery-public-data
    dataset: geo_us_boundaries
    saKeyId: vault-123`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      const pc = asPlainObject(result.compile.compiledGraph.projectConfig);
      expect(pc.warehouse).equals("supabase");
      expect(pc.warehouseConnection).equals("my_supabase");
      expect(pc.connections.bigquery_public.platform).equals("bigquery");
      expect(pc.connections.bigquery_public.saKeyId).equals("vault-123");
      expect(pc.connections.my_supabase.platform).equals("supabase");
    });

    test("legacy flat warehouse string still works with no connections", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: analytics\nwarehouse: postgres`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      const pc = asPlainObject(result.compile.compiledGraph.projectConfig);
      expect(pc.warehouse).equals("postgres");
      expect(pc.warehouseConnection).to.be.undefined;
    });

    test("connection without a platform errors", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: analytics\nwarehouse: postgres\nconnections:\n  bad:\n    project: some-project`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        /Connection "bad".*platform/,
      );
    });

    test("bigquery connection with billingProject bills the billing project and reads via a subquery", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: public
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  bigquery_public:
    platform: bigquery
    project: bigquery-public-data
    dataset: geo_us_boundaries
    billingProject: my-billing-project
    saKeyId: vault-123`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "zip_codes.sqlx"),
        `config {
  type: "declaration",
  connection: "bigquery_public",
  name: "zip_codes",
  columnTypes: { zip_code: "text", lat: "float8" }
}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      const operations = result.compile.compiledGraph.operations;
      const serverSql = operations
        .find((o) => o.target.name === "bigquery_public_srv")
        .queries.join("\n");
      const foreignTableSql = operations
        .find((o) => o.target.schema === "bigquery_public_ext" && o.target.name === "zip_codes")
        .queries.join("\n");
      // Bills the billing project, not the (unbillable) data project.
      expect(serverSql).to.contain("project_id 'my-billing-project'");
      // Reads the source via a full-FQN subquery so the job bills the billing project.
      expect(foreignTableSql).to.contain(
        "select zip_code, lat from `bigquery-public-data.geo_us_boundaries.zip_codes`",
      );
    });

    test("bigquery connection with mode runner-extract emits an Extract (no FDW server/foreign table)", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: public
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  bigquery_public:
    platform: bigquery
    project: bigquery-public-data
    dataset: geo_us_boundaries
    billingProject: my-billing-project
    mode: runner-extract`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "zip_codes.sqlx"),
        `config {
  type: "declaration",
  connection: "bigquery_public",
  name: "zip_codes",
  columnTypes: { zip_code: "text", lat: "float8" }
}`,
      );
      // Referenced — unreferenced extracts are pruned from the graph (Dataform-parity).
      fs.writeFileSync(
        path.join(projectDir, "definitions", "zip_view.sqlx"),
        `config { type: "view" }
select * from \${ref("zip_codes")}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      // No FDW bridge: no CREATE SERVER, no foreign table.
      const operations = result.compile.compiledGraph.operations;
      expect(operations.find((o) => o.target.name === "bigquery_public_srv")).to.be.undefined;
      expect(
        operations.find(
          (o) => o.target.schema === "bigquery_public_ext" && o.target.name === "zip_codes",
        ),
      ).to.be.undefined;
      // Instead, one Extract action carrying the source + columns, targeting the ref-able table.
      const extracts = result.compile.compiledGraph.extracts;
      expect(extracts.length).equals(1);
      const extract = extracts[0];
      expect(extract.target.schema).equals("bigquery_public_ext");
      expect(extract.target.name).equals("zip_codes");
      expect(extract.connectionName).equals("bigquery_public");
      expect(extract.platform).equals("bigquery");
      expect(extract.project).equals("bigquery-public-data");
      expect(extract.dataset).equals("geo_us_boundaries");
      expect(extract.sourceName).equals("zip_codes");
      expect(extract.billingProject).equals("my-billing-project");
      expect(extract.columnTypes).deep.equals({ zip_code: "text", lat: "float8" });
    });

    test("mysql connection emits an Extract by default (runner-extract is the only mysql mode)", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: public
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  shop_mysql:
    platform: mysql
    host: mysql.example.com
    port: 3306
    database: shop`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "orders.sqlx"),
        `config {
  type: "declaration",
  connection: "shop_mysql",
  name: "orders",
  columnTypes: { id: "bigint", total: "numeric" }
}`,
      );
      fs.writeFileSync(
        path.join(projectDir, "definitions", "customers.sqlx"),
        `config {
  type: "declaration",
  connection: "shop_mysql",
  schema: "legacy_db",
  name: "customers",
  columnTypes: { id: "bigint", email: "text" }
}`,
      );
      // Referenced — unreferenced extracts are pruned from the graph (Dataform-parity).
      fs.writeFileSync(
        path.join(projectDir, "definitions", "shop_summary.sqlx"),
        `config { type: "view" }
select * from \${ref("orders")} join \${ref("customers")} using (id)`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      // No FDW bridge for MySQL — no CREATE SERVER, no foreign table.
      const operations = result.compile.compiledGraph.operations;
      expect(operations.find((o) => o.target.name === "shop_mysql_srv")).to.be.undefined;
      const extracts = result.compile.compiledGraph.extracts;
      expect(extracts.length).equals(2);
      const orders = extracts.find((e) => e.target.name === "orders");
      expect(orders.target.schema).equals("shop_mysql_ext");
      expect(orders.connectionName).equals("shop_mysql");
      expect(orders.platform).equals("mysql");
      expect(orders.database).equals("shop");
      expect(orders.sourceName).equals("orders");
      expect(orders.columnTypes).deep.equals({ id: "bigint", total: "numeric" });
      // An explicit `schema:` on the declaration names the source database.
      const customers = extracts.find((e) => e.target.name === "customers");
      expect(customers.database).equals("legacy_db");
    });

    test("unreferenced runner-extract declarations are pruned (Dataform-parity: inert until referenced)", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: public
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  bq_src:
    platform: bigquery
    project: some-project
    dataset: ods
    mode: runner-extract`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      // Referenced, introspected: stays.
      fs.writeFileSync(
        path.join(projectDir, "definitions", "used.sqlx"),
        `config {
  type: "declaration",
  connection: "bq_src",
  name: "used",
  columnTypes: { id: "bigint" }
}`,
      );
      // Unreferenced, introspected: pruned (nobody reads it — don't materialize it).
      fs.writeFileSync(
        path.join(projectDir, "definitions", "unused.sqlx"),
        `config {
  type: "declaration",
  connection: "bq_src",
  name: "unused",
  columnTypes: { id: "bigint" }
}`,
      );
      // Unreferenced, empty columnTypes (source may not even exist yet): pruned, NOT an error.
      fs.writeFileSync(
        path.join(projectDir, "definitions", "future.sqlx"),
        `config {
  type: "declaration",
  connection: "bq_src",
  name: "future",
  columnTypes: {}
}`,
      );
      fs.writeFileSync(
        path.join(projectDir, "definitions", "consumer.sqlx"),
        `config { type: "view" }
select * from \${ref("used")}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      const extracts = result.compile.compiledGraph.extracts;
      expect(extracts.length).equals(1);
      expect(extracts[0].target.name).equals("used");
      // Pruned extracts also leave the graph's target list.
      const targetNames = result.compile.compiledGraph.targets.map((t) => t.name);
      expect(targetNames).to.contain("used");
      expect(targetNames).to.not.contain("unused");
      expect(targetNames).to.not.contain("future");
    });

    test("mysql connection with explicit mode fdw is a compile error", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: public
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  shop_mysql:
    platform: mysql
    host: mysql.example.com
    database: shop
    mode: fdw`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "orders.sqlx"),
        `config {
  type: "declaration",
  connection: "shop_mysql",
  name: "orders",
  columnTypes: { id: "bigint" }
}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      const errors = result.compile.compiledGraph.graphErrors.compilationErrors;
      expect(errors.length).equals(1);
      expect(errors[0].message).to.contain(
        'MySQL/MariaDB sources support only mode "runner-extract"',
      );
      expect(result.compile.compiledGraph.extracts ?? []).deep.equals([]);
    });

    test("bigquery connection without billingProject uses the plain table option (unchanged)", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `defaultDataset: public
warehouse: my_supabase
connections:
  my_supabase:
    platform: supabase
    defaultSchema: public
  my_bq:
    platform: bigquery
    project: my-project
    dataset: my_dataset
    saKeyId: vault-123`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "widgets.sqlx"),
        `config {
  type: "declaration",
  connection: "my_bq",
  name: "widgets",
  columnTypes: { id: "int8" }
}`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      const operations = result.compile.compiledGraph.operations;
      const serverSql = operations.find((o) => o.target.name === "my_bq_srv").queries.join("\n");
      const foreignTableSql = operations
        .find((o) => o.target.schema === "my_bq_ext" && o.target.name === "widgets")
        .queries.join("\n");
      expect(serverSql).to.contain("project_id 'my-project'");
      expect(foreignTableSql).to.contain("options (table 'widgets')");
    });
  });

  suite("action configs", () => {
    test(`fails when file is not found`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:
- operation:
    filename: doesnotexist.sql`,
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        "Cannot find module 'definitions/doesnotexist.sql'",
      );
    });

    test(`fails when properties belonging to other action config types are populated for an action config`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:
- table:
    filename: action.sql
    materialized: true`,
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        `Unexpected property "materialized", or property value type of "boolean" is incorrect. See https://sqlanvil.com/docs/reference/configs/#sqlanvil-ActionConfigs for allowed properties.`,
      );
    });

    test(`fails when empty objects are given`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:`,
      );

      expect(() => runMainInVm(coreExecutionRequestFromPath(projectDir))).to.throw(
        `Unexpected empty value for "actions". See https://sqlanvil.com/docs/reference/configs/#sqlanvil-ActionConfigs for allowed properties.`,
      );
    });

    suite(`.sqlx filenames in actions.yaml are rejected with a clear error`, () => {
      [
        {
          actionType: "table",
          yamlBody: `
actions:
- table:
    filename: table.sqlx`,
        },
        {
          actionType: "view",
          yamlBody: `
actions:
- view:
    filename: view.sqlx`,
        },
        {
          actionType: "incrementalTable",
          yamlBody: `
actions:
- incrementalTable:
    filename: incremental.sqlx`,
        },
        {
          actionType: "assertion",
          yamlBody: `
actions:
- assertion:
    filename: assertion.sqlx`,
        },
        {
          actionType: "operation",
          yamlBody: `
actions:
- operation:
    filename: operation.sqlx`,
        },
        {
          actionType: "declaration",
          yamlBody: `
actions:
- declaration:
    name: declaration
    filename: declaration.sqlx`,
        },
        {
          actionType: "notebook",
          yamlBody: `
actions:
- notebook:
    filename: notebook.sqlx`,
        },
      ].forEach(({ actionType, yamlBody }) => {
        test(`for action type "${actionType}"`, () => {
          const projectDir = tmpDirFixture.createNewTmpDir();
          fs.writeFileSync(
            path.join(projectDir, "workflow_settings.yaml"),
            VALID_WORKFLOW_SETTINGS_YAML,
          );
          fs.mkdirSync(path.join(projectDir, "definitions"));
          fs.writeFileSync(path.join(projectDir, "definitions/actions.yaml"), yamlBody);

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          const errorMessages = result.compile.compiledGraph.graphErrors.compilationErrors.map(
            ({ message }) => message,
          );
          expect(errorMessages).to.have.lengthOf(1);
          expect(errorMessages[0]).to.include(`Action config "${actionType}" has filename`);
          expect(errorMessages[0]).to.include(".sqlx files cannot be referenced from actions.yaml");
        });
      });

      test(`is case-insensitive`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/actions.yaml"),
          `
actions:
- table:
    filename: table.SQLX`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(
          result.compile.compiledGraph.graphErrors.compilationErrors.map(({ message }) => message),
        ).to.have.lengthOf(1);
      });

      test(`for data preparations referencing a .dp.sqlx file`, () => {
        // .dp.sqlx data preparations are compiled directly from the definitions/
        // directory, so referencing one from actions.yaml is the same mistake as
        // for any other action type and must produce the same clear error rather
        // than silently loading a malformed, duplicated action.
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/actions.yaml"),
          `
actions:
- dataPreparation:
    filename: prep.dp.sqlx`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        const errorMessages = result.compile.compiledGraph.graphErrors.compilationErrors.map(
          ({ message }) => message,
        );
        expect(errorMessages).to.have.lengthOf(1);
        expect(errorMessages[0]).to.include(`Action config "dataPreparation" has filename`);
        expect(errorMessages[0]).to.include(".sqlx files cannot be referenced from actions.yaml");
      });
    });

    test(`filenames with non-UTF8 characters are valid`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:
- operation:
    filename: utf8characters:私🙂 and some spaces.sql`,
      );
      fs.writeFileSync(
        path.join(projectDir, "definitions/utf8characters:私🙂 and some spaces.sql"),
        "SELECT 1",
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals(
        asPlainObject([
          {
            target: {
              database: "defaultProject",
              schema: "defaultDataset",
              name: "utf8characters:私🙂 and some spaces",
            },
            canonicalTarget: {
              database: "defaultProject",
              schema: "defaultDataset",
              name: "utf8characters:私🙂 and some spaces",
            },
            fileName: "definitions/utf8characters:私🙂 and some spaces.sql",
            queries: ["SELECT 1"],
            hermeticity: "NON_HERMETIC",
          },
        ]),
      );
    });

    test(`dependency targets are loaded`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:
- declaration:
    name: declaration
- table:
    filename: table.sql
    dependencyTargets:
    - name: declaration
      dataset: defaultDataset
      project: defaultProject
- incrementalTable:
    filename: incrementalTable.sql
    dependencyTargets:
    - name: table
      dataset: defaultDataset
      project: defaultProject
- view:
    filename: view.sql
    dependencyTargets:
    - name: incrementalTable
      dataset: defaultDataset
      project: defaultProject
- operation:
    filename: operation.sql
    dependencyTargets:
    - name: view
      dataset: defaultDataset
      project: defaultProject
- notebook:
    filename: notebook.ipynb
    dependencyTargets:
    - name: view
      dataset: defaultDataset
      project: defaultProject`,
      );
      ["table.sql", "incrementalTable.sql", "view.sql", "operation.sql"].forEach((filename) => {
        fs.writeFileSync(path.join(projectDir, `definitions/${filename}`), "SELECT 1");
      });
      fs.writeFileSync(
        path.join(projectDir, `definitions/notebook.ipynb`),
        EMPTY_NOTEBOOK_CONTENTS,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    });

    test(`dependency targets of actions with different types are loaded`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      // The dependency target for depending on a notebook currently hacks around the limitations of
      // the target proto, until proper target support for notebooks is added.
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        `
actions:
- notebook:
    name: notebook1
    location: location
    project: project
    filename: notebook.ipynb
- operation:
    name: operation1
    dataset: dataset
    project: project
    dependencyTargets:
    - name: notebook1
      dataset: location
      project: project
    filename: operation.sql`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/operation.sql"), "SELECT 1");
      fs.writeFileSync(
        path.join(projectDir, `definitions/notebook.ipynb`),
        EMPTY_NOTEBOOK_CONTENTS,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    });
  });

  suite("javascript API", () => {
    suite("publish", () => {
      ["table", "view", "incremental"].forEach((tableType) => {
        [
          WorkflowSettingsTemplates.bigqueryWithDefaultProjectAndDataset,
          {
            ...WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
            defaultProject: "defaultProject",
          },
          { ...WorkflowSettingsTemplates.bigqueryWithNamePrefix, defaultProject: "defaultProject" },
        ].forEach((projectConfig) => {
          test(
            `publish for table type ${tableType}, with project suffix ` +
              `'${projectConfig.projectSuffix}', dataset suffix ` +
              `'${projectConfig.datasetSuffix}', and name prefix '${projectConfig.namePrefix}'`,
            () => {
              const projectDir = tmpDirFixture.createNewTmpDir();
              fs.writeFileSync(
                path.join(projectDir, "workflow_settings.yaml"),
                dumpYaml(sqlanvil.WorkflowSettings.create(projectConfig)),
              );
              fs.mkdirSync(path.join(projectDir, "definitions"));
              fs.writeFileSync(
                path.join(projectDir, "definitions/publish.js"),
                `
publish("name", {
  type: "${tableType}",
}).query(_ => "SELECT 1")
  .preOps(_ => ["pre_op"])
  .postOps(_ => ["post_op"])
  .database("otherProject")
  .schema("otherDataset")`,
              );

              const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

              expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
              expect(asPlainObject(result.compile.compiledGraph.tables)).deep.equals(
                asPlainObject([
                  {
                    type: tableType,
                    hermeticity: "NON_HERMETIC",
                    target: {
                      database: projectConfig.projectSuffix
                        ? `otherProject_${projectConfig.projectSuffix}`
                        : "otherProject",
                      schema: projectConfig.datasetSuffix
                        ? `otherDataset_${projectConfig.datasetSuffix}`
                        : "otherDataset",
                      name: projectConfig.namePrefix ? `${projectConfig.namePrefix}_name` : "name",
                    },
                    canonicalTarget: {
                      database: "otherProject",
                      schema: "otherDataset",
                      name: "name",
                    },
                    disabled: false,
                    enumType: tableType.toUpperCase(),
                    fileName: "definitions/publish.js",
                    query: "SELECT 1",
                    postOps: ["post_op"],
                    preOps: ["pre_op"],
                    ...(tableType === "incremental"
                      ? {
                          incrementalPostOps: ["post_op"],
                          incrementalPreOps: ["pre_op"],
                          incrementalQuery: "SELECT 1",
                          incrementalStrategy: "INCREMENTAL_STRATEGY_UNSPECIFIED",
                          protected: false,
                          onSchemaChange: "IGNORE",
                        }
                      : {}),
                  },
                ]),
              );
            },
          );
        });

        test("ref resolved correctly", () => {
          const projectDir = tmpDirFixture.createNewTmpDir();
          fs.writeFileSync(
            path.join(projectDir, "workflow_settings.yaml"),
            VALID_WORKFLOW_SETTINGS_YAML,
          );
          fs.mkdirSync(path.join(projectDir, "definitions"));
          fs.writeFileSync(
            path.join(projectDir, "definitions/operation.sqlx"),
            `
config {
  hasOutput: true
}
SELECT 1`,
          );
          fs.writeFileSync(
            path.join(projectDir, "definitions/publish.js"),
            `
publish("name", {
  type: "${tableType}",
}).query(ctx => \`SELECT * FROM \${ctx.ref('operation')}\`)`,
          );

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          expect(asPlainObject(result.compile.compiledGraph.tables)).deep.equals([
            {
              canonicalTarget: {
                database: "defaultProject",
                name: "name",
                schema: "defaultDataset",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  name: "operation",
                  schema: "defaultDataset",
                },
              ],
              disabled: false,
              enumType: tableType.toUpperCase(),
              fileName: "definitions/publish.js",
              hermeticity: "NON_HERMETIC",
              query: "SELECT * FROM `defaultProject.defaultDataset.operation`",
              target: {
                database: "defaultProject",
                name: "name",
                schema: "defaultDataset",
              },
              type: tableType,
              ...(tableType === "incremental"
                ? {
                    incrementalQuery: "SELECT * FROM `defaultProject.defaultDataset.operation`",
                    incrementalStrategy: "INCREMENTAL_STRATEGY_UNSPECIFIED",
                    protected: false,
                    onSchemaChange: "IGNORE",
                  }
                : {}),
            },
          ]);
        });

        if (tableType === "incremental") {
          test("protected resolved correctly", () => {
            const projectDir = tmpDirFixture.createNewTmpDir();
            fs.writeFileSync(
              path.join(projectDir, "workflow_settings.yaml"),
              VALID_WORKFLOW_SETTINGS_YAML,
            );
            fs.mkdirSync(path.join(projectDir, "definitions"));
            fs.writeFileSync(
              path.join(projectDir, "definitions/publish.js"),
              `
publish("name", {
  type: "incremental",
}).query(_ => "SELECT 1")
  .protected()`,
            );

            const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

            expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
            expect(asPlainObject(result.compile.compiledGraph.tables)).deep.equals([
              {
                canonicalTarget: {
                  database: "defaultProject",
                  name: "name",
                  schema: "defaultDataset",
                },
                disabled: false,
                enumType: tableType.toUpperCase(),
                fileName: "definitions/publish.js",
                hermeticity: "NON_HERMETIC",
                query: "SELECT 1",
                target: {
                  database: "defaultProject",
                  name: "name",
                  schema: "defaultDataset",
                },
                type: tableType,
                incrementalQuery: "SELECT 1",
                protected: true,
                onSchemaChange: "IGNORE",
                incrementalStrategy: "INCREMENTAL_STRATEGY_UNSPECIFIED",
              },
            ]);
          });
        }
      });
    });

    suite("operate", () => {
      [
        WorkflowSettingsTemplates.bigqueryWithDefaultProjectAndDataset,
        {
          ...WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
          defaultProject: "defaultProject",
        },
        { ...WorkflowSettingsTemplates.bigqueryWithNamePrefix, defaultProject: "defaultProject" },
      ].forEach((projectConfig) => {
        test(
          `operate with project suffix ` +
            `'${projectConfig.projectSuffix}', dataset suffix ` +
            `'${projectConfig.datasetSuffix}', and name prefix '${projectConfig.namePrefix}'`,
          () => {
            const projectDir = tmpDirFixture.createNewTmpDir();
            fs.writeFileSync(
              path.join(projectDir, "workflow_settings.yaml"),
              dumpYaml(sqlanvil.WorkflowSettings.create(projectConfig)),
            );
            fs.mkdirSync(path.join(projectDir, "definitions"));
            fs.writeFileSync(
              path.join(projectDir, "definitions/operate.js"),
              `
operate("name", {
  type: "operations",
}).queries(_ => ["SELECT 1", "SELECT 2"])
  .database("otherProject")
  .schema("otherDataset")`,
            );

            const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

            expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
            expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals(
              asPlainObject([
                {
                  target: {
                    database: projectConfig.projectSuffix
                      ? `otherProject_${projectConfig.projectSuffix}`
                      : "otherProject",
                    schema: projectConfig.datasetSuffix
                      ? `otherDataset_${projectConfig.datasetSuffix}`
                      : "otherDataset",
                    name: projectConfig.namePrefix ? `${projectConfig.namePrefix}_name` : "name",
                  },
                  canonicalTarget: {
                    database: "otherProject",
                    schema: "otherDataset",
                    name: "name",
                  },
                  fileName: "definitions/operate.js",
                  hermeticity: "NON_HERMETIC",
                  queries: ["SELECT 1", "SELECT 2"],
                },
              ]),
            );
          },
        );
      });

      test("ref resolved correctly", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {type: "table"} SELECT 1`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/operate.js"),
          `
operate("name", {
  type: "operations",
}).queries(ctx => [\`SELECT * FROM \${ctx.ref('table')}\`])`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals([
          {
            canonicalTarget: {
              database: "defaultProject",
              name: "name",
              schema: "defaultDataset",
            },
            dependencyTargets: [
              {
                database: "defaultProject",
                name: "table",
                schema: "defaultDataset",
              },
            ],
            fileName: "definitions/operate.js",
            hermeticity: "NON_HERMETIC",
            queries: ["SELECT * FROM `defaultProject.defaultDataset.table`"],
            target: {
              database: "defaultProject",
              name: "name",
              schema: "defaultDataset",
            },
          },
        ]);
      });
    });

    suite("assert", () => {
      [
        WorkflowSettingsTemplates.bigqueryWithDefaultProjectAndDataset,
        {
          ...WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
          defaultProject: "defaultProject",
        },
        { ...WorkflowSettingsTemplates.bigqueryWithNamePrefix, defaultProject: "defaultProject" },
      ].forEach((projectConfig) => {
        test(
          `assert with project suffix ` +
            `'${projectConfig.projectSuffix}', dataset suffix ` +
            `'${projectConfig.datasetSuffix}', and name prefix '${projectConfig.namePrefix}'`,
          () => {
            const projectDir = tmpDirFixture.createNewTmpDir();
            fs.writeFileSync(
              path.join(projectDir, "workflow_settings.yaml"),
              dumpYaml(sqlanvil.WorkflowSettings.create(projectConfig)),
            );
            fs.mkdirSync(path.join(projectDir, "definitions"));
            fs.writeFileSync(
              path.join(projectDir, "definitions/assert.js"),
              `
assert("name", {
  type: "operations",
}).query(_ => "SELECT 1")
  .database("otherProject")
  .schema("otherDataset")`,
            );

            const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

            expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
            expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals(
              asPlainObject([
                {
                  target: {
                    database: projectConfig.projectSuffix
                      ? `otherProject_${projectConfig.projectSuffix}`
                      : "otherProject",
                    schema: projectConfig.datasetSuffix
                      ? `otherDataset_${projectConfig.datasetSuffix}`
                      : "otherDataset",
                    name: projectConfig.namePrefix ? `${projectConfig.namePrefix}_name` : "name",
                  },
                  canonicalTarget: {
                    database: "otherProject",
                    schema: "otherDataset",
                    name: "name",
                  },
                  fileName: "definitions/assert.js",
                  query: "SELECT 1",
                },
              ]),
            );
          },
        );
      });

      test("ref resolved correctly", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {type: "table"} SELECT 1`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/assert.js"),
          `
assert("name", {
  type: "assert",
}).query(ctx => \`SELECT * FROM \${ctx.ref('table')}\`)`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals([
          {
            canonicalTarget: {
              database: "defaultProject",
              name: "name",
              schema: "defaultDataset",
            },
            dependencyTargets: [
              {
                database: "defaultProject",
                name: "table",
                schema: "defaultDataset",
              },
            ],
            fileName: "definitions/assert.js",
            query: "SELECT * FROM `defaultProject.defaultDataset.table`",
            target: {
              database: "defaultProject",
              name: "name",
              schema: "defaultDataset",
            },
          },
        ]);
      });

      // sqlanvil has no run-time JiT compiler (upstream #2211 was deliberately not merged —
      // see the 3.0.64 note in version.bzl), so .jitCode() must fail loudly at compile time
      // rather than produce an assertion that compiles clean and then never executes.
      test("jitCode is rejected at compile time", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/assert.js"),
          `
assert("name").jitCode(ctx => "jit");`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(
          result.compile.compiledGraph.graphErrors.compilationErrors.some((e) =>
            e.message.includes("Assertion .jitCode() is not supported by sqlanvil"),
          ),
        ).equals(true);
        // The rejected action must not survive into the graph.
        expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals([]);
      });

      test("fails when both jitCode and query are set on an assertion", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/assert.js"),
          `
assert("name").query("SELECT 1").jitCode(ctx => "jit");`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(
          result.compile.compiledGraph.graphErrors.compilationErrors?.map((error) => error.message),
        ).deep.equals(["Assertion may set either .jitCode() or .query(), but not both."]);
      });

      test("assert API returns disabled assertions when disableAssertions is true", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {type: "table"} SELECT 1`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/assert.js"),
          `
assert("name", {
  type: "assert",
}).query(ctx => \`SELECT * FROM \${ctx.ref('table')}\`)`,
        );

        const coreRequest = coreExecutionRequestFromPath(
          projectDir,
          sqlanvil.ProjectConfig.create({
            disableAssertions: true,
          }),
        );
        const result = runMainInVm(coreRequest);

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals(
          asPlainObject([
            {
              canonicalTarget: {
                database: "defaultProject",
                name: "name",
                schema: "defaultDataset",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  name: "table",
                  schema: "defaultDataset",
                },
              ],
              disabled: true,
              fileName: "definitions/assert.js",
              query: "SELECT * FROM `defaultProject.defaultDataset.table`",
              target: {
                database: "defaultProject",
                name: "name",
                schema: "defaultDataset",
              },
            },
          ]),
        );
        expect(result.compile.compiledGraph.tables.length).equals(1);
      });
    });

    // jitData() only ever feeds the JiT compilation context, and sqlanvil has no JiT runtime
    // to consume it (upstream #2211 was deliberately not merged — see the 3.0.64 note in
    // version.bzl), so it is rejected at compile time alongside .jitCode().
    suite("jitData", () => {
      test("jitData is rejected at compile time", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/jit.js"),
          `
sqlanvil.jitData("key", {"number": 123});`,
        );
        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(
          result.compile.compiledGraph.graphErrors.compilationErrors.some((e) =>
            e.message.includes("jitData() is not supported by sqlanvil"),
          ),
        ).equals(true);
        // Nothing may reach the compiled graph's jit context.
        expect(result.compile.compiledGraph.jitData?.fields ?? {}).to.deep.equal({});
      });
    });
    suite("markdown in description", () => {
      test("markdown contents added to description in sqlx", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/descriptions.md"),
          `# This table contains data about`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {
            type: "table",
            description: getContents('./descriptions.md'),
          }
            SELECT 1 AS test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.tables[0].actionDescriptor.description).to.equal(
          `# This table contains data about`,
        );
      });

      test("throws error for invalid missing markedown", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {
            type: "table",
            description: getContents('./nonexistent.md'),
          }
            SELECT 1 AS test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).to.include(
          "nonexistent.md",
        );
      });

      test("throws error for file outisde of rootDir", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {
            type: "table",
            description: getContents('../../description.md'),
          }
            SELECT 1 AS test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).to.include(
          "outside the project directory",
        );
      });

      test("getContents resolves parent-relative paths that remain inside rootDir", () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "docs"));
        fs.writeFileSync(path.join(projectDir, "docs", "descriptions.md"), "# Shared description");
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {
            type: "table",
            description: getContents('../docs/descriptions.md'),
          }
            SELECT 1 AS test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(result.compile.compiledGraph.tables[0].actionDescriptor.description).to.equal(
          `# Shared description`,
        );
      });

      test("throws error for a sibling directory differing only by case", () => {
        // With root ".../Proj", "../../proj/secret.md" must not be readable on case-sensitive
        // file systems, even though it would be the same directory on Windows.
        const parentDir = tmpDirFixture.createNewTmpDir();
        const projectDir = path.join(parentDir, "Proj");
        fs.mkdirSync(projectDir);
        if (fs.existsSync(path.join(parentDir, "proj"))) {
          // Case-insensitive file system (macOS APFS by default): "proj" IS the project
          // directory, so there is no sibling to protect against. Nothing to test here.
          return;
        }
        fs.mkdirSync(path.join(parentDir, "proj"));
        fs.writeFileSync(path.join(parentDir, "proj", "secret.md"), "secret");
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {
            type: "table",
            description: getContents('../../proj/secret.md'),
          }
            SELECT 1 AS test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).to.include(
          "outside the project directory",
        );
      });
    });
    suite("invalid options", () => {
      [
        {
          testName: "partitionBy invalid for BigQuery non-materialized views",
          fileContents: `
publish("name", {
  type: "view",
  materialized: false,
  bigquery: {
    partitionBy: "some_partition"
  }
})`,
          expectedError: "partitionBy/clusterBy can be applied only to materialized views",
        },
        {
          testName: "clusterBy invalid for BigQuery non-materialized views",
          fileContents: `
publish("name", {
  type: "view",
  materialized: false,
  bigquery: {
    clusterBy: ["some_cluster"]
  }
})`,
          expectedError: "partitionBy/clusterBy can be applied only to materialized views",
        },
        {
          testName: "partitionExpirationDays invalid for BigQuery views",
          fileContents: `
publish("name", {
  type: "view",
  bigquery: {
    partitionExpirationDays: 7
  }
})`,
          expectedError:
            'Unexpected property "partitionExpirationDays" in BigQuery view config. Supported properties are: ["labels","additionalOptions","partitionBy","clusterBy"]',
        },
        {
          testName: "requirePartitionFilter invalid for BigQuery views",
          fileContents: `
publish("name", {
  type: "view",
  bigquery: {
    requirePartitionFilter: true
  }
})`,
          expectedError:
            'Unexpected property "requirePartitionFilter" in BigQuery view config. Supported properties are: ["labels","additionalOptions","partitionBy","clusterBy"]',
        },
        {
          testName: "partitionExpirationDays invalid for BigQuery materialized views",
          fileContents: `
publish("name", {
  type: "view",
  materialized: true,
  bigquery: {
    partitionExpirationDays: 7
  }
})`,
          expectedError:
            'Unexpected property "partitionExpirationDays" in BigQuery view config. Supported properties are: ["labels","additionalOptions","partitionBy","clusterBy"]',
        },
        {
          testName: "requirePartitionFilter invalid for BigQuery materialized views",
          fileContents: `
publish("name", {
  type: "view",
  materialized: true,
  bigquery: {
    requirePartitionFilter: true
  }
})`,
          expectedError:
            'Unexpected property "requirePartitionFilter" in BigQuery view config. Supported properties are: ["labels","additionalOptions","partitionBy","clusterBy"]',
        },
        {
          testName: "materialized invalid for BigQuery tables",
          fileContents: `
publish("name", {
  type: "table",
  materialized: true,
})`,
          expectedError:
            'Unexpected property "materialized", or property value type of "boolean" is incorrect. See https://sqlanvil.com/docs/reference/configs/#sqlanvil-ActionConfig-TableConfig for allowed properties.',
        },
        {
          testName: "partitionExpirationDays invalid for BigQuery tables",
          fileContents: `
publish("name", {
  type: "table",
  bigquery: {
    partitionExpirationDays: 7
  }
})`,
          expectedError:
            "requirePartitionFilter/partitionExpirationDays are not valid for non partitioned BigQuery tables",
        },
        {
          testName: "duplicate partitionExpirationDays is invalid",
          fileContents: `
publish("name", {
  type: "table",
  bigquery: {
    partitionBy: "partition",
    partitionExpirationDays: 1,
    additionalOptions: {
      partition_expiration_days: "7"
    }
  }
})`,
          expectedError: "partitionExpirationDays has been declared twice",
        },
        {
          testName: "duplicate requirePartitionFilter is invalid",
          fileContents: `
publish("name", {
  type: "table",
  bigquery: {
    partitionBy: "partition",
    requirePartitionFilter: true,
    additionalOptions: {
      require_partition_filter: "false"
    }
  }
})`,
          expectedError: "requirePartitionFilter has been declared twice",
        },
      ].forEach((testParameters) => {
        test(testParameters.testName, () => {
          const projectDir = tmpDirFixture.createNewTmpDir();
          fs.writeFileSync(
            path.join(projectDir, "workflow_settings.yaml"),
            VALID_WORKFLOW_SETTINGS_YAML,
          );
          fs.mkdirSync(path.join(projectDir, "definitions"));
          fs.writeFileSync(path.join(projectDir, "definitions/operation.sqlx"), "SELECT 1");
          fs.writeFileSync(
            path.join(projectDir, `definitions/file.js`),
            testParameters.fileContents,
          );

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(
            result.compile.compiledGraph.graphErrors.compilationErrors.map(
              (compilationError) => compilationError.message,
            ),
          ).deep.equals([testParameters.expectedError]);
        });
      });
    });

    suite(`legacy publish().type() can still be called`, () => {
      ["table", "incremental", "view"].forEach((fromType) => {
        ["table", "incremental", "view"].forEach((toType) => {
          test(`from type ${fromType} to ${toType}`, () => {
            const projectDir = tmpDirFixture.createNewTmpDir();
            fs.writeFileSync(
              path.join(projectDir, "workflow_settings.yaml"),
              dumpYaml(
                sqlanvil.WorkflowSettings.create(
                  WorkflowSettingsTemplates.bigqueryWithDefaultProjectAndDataset,
                ),
              ),
            );
            fs.mkdirSync(path.join(projectDir, "definitions"));
            fs.writeFileSync(
              path.join(projectDir, "definitions/publish.js"),
              `
publish("name", {type: "${fromType}", schema: "schemaOverride"}).type("${toType}")`,
            );

            const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

            expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
            const tables = asPlainObject(result.compile.compiledGraph.tables);
            expect(tables.length).equals(1);
            expect(tables[0].type).equals(toType);
            expect(tables[0].enumType).equals(toType.toUpperCase());

            // Config options are carried over to the new table type, where possible.
            expect(tables[0].target.schema).equals("schemaOverride");
          });
        });
      });
    });
  });

  suite("extensions interface", () => {
    function setUpProjectWithExtension() {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        dumpYaml(sqlanvil.WorkflowSettings.create(WorkflowSettingsTemplates.bigquery)),
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(path.join(projectDir, "definitions/e.sqlx"), `config {type: "view"}`);
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('e')}");

      return projectDir;
    }

    test("keeps regular compilation flow if unspecified", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(projectDir);

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals(["e", "file"]);
    });

    test("keeps regular compilation flow if extension is disabled", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(projectDir);
      request.compile.compileConfig.extension = {
        name: "some-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.COMPILATION_MODE_UNSPECIFIED,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals(["e", "file"]);
    });

    test("runs prologue before regular compilation", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(projectDir);
      request.compile.compileConfig.extension = {
        name: "@sqlanvil/sample-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.PROLOGUE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals([
        "sample-action",
        "e",
        "file",
      ]);
    });

    test("replaces regular compilation in application code mode", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(projectDir);
      request.compile.compileConfig.extension = {
        name: "@sqlanvil/sample-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.APPLICATION_CODE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals([
        "sample-action",
      ]);
    });

    test("works in application mode without workflow settings", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(path.join(projectDir, "definitions/e.sqlx"), `config {type: "view"}`);
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('e')}");

      const request = coreExecutionRequestFromPath(
        projectDir,
        sqlanvil.ProjectConfig.create({ defaultSchema: "defaultDataset" }),
      );
      request.compile.compileConfig.extension = {
        name: "@sqlanvil/sample-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.APPLICATION_CODE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals([
        "sample-action",
      ]);
    });

    test("works in prologue mode without workflow settings", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(path.join(projectDir, "definitions/e.sqlx"), `config {type: "view"}`);
      fs.writeFileSync(path.join(projectDir, "definitions/file.sqlx"), "${resolve('e')}");

      const request = coreExecutionRequestFromPath(
        projectDir,
        sqlanvil.ProjectConfig.create({ defaultSchema: "defaultDataset" }),
      );
      request.compile.compileConfig.extension = {
        name: "@sqlanvil/sample-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.PROLOGUE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals([
        "sample-action",
        "e",
        "file",
      ]);
    });

    test("catches extension import exceptions", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(projectDir);
      request.compile.compileConfig.extension = {
        name: "does-not-exist",
        compilationMode: sqlanvil.ExtensionCompilationMode.PROLOGUE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors.length).equals(1);
      expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).contains(
        "Cannot find module",
      );
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals(["e", "file"]);
    });

    test("catches exceptions thrown from extension", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(
        projectDir,
        sqlanvil.ProjectConfig.create({ vars: { "throw-error": "true" } }),
      );
      request.compile.compileConfig.extension = {
        name: "@sqlanvil/sample-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.PROLOGUE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors.length).equals(1);
      expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).contains(
        "throwing exception as requested!",
      );
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals(["e", "file"]);
    });

    test("persists extension compilation errors", () => {
      const projectDir = setUpProjectWithExtension();
      const request = coreExecutionRequestFromPath(
        projectDir,
        sqlanvil.ProjectConfig.create({ vars: { "store-compile-error": "true" } }),
      );
      request.compile.compileConfig.extension = {
        name: "@sqlanvil/sample-extension",
        compilationMode: sqlanvil.ExtensionCompilationMode.PROLOGUE,
      };

      const result = runMainInVm(request);

      expect(result.compile.compiledGraph.graphErrors.compilationErrors.length).equals(1);
      expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).contains(
        "storing compilation error as requested!",
      );
      expect(result.compile.compiledGraph.targets?.map((t) => t.name)).deep.equals([
        "sample-action",
        "e",
        "file",
      ]);
    });

    test("preserveGovernanceControls propagates to compiled graph", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "table",
  preserveGovernanceControls: true
}
select 1 as a`,
      );
      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].bigquery.preserveGovernanceControls).equals(
        true,
      );
    });

    // Upstream #2314: the flag existed on `table` but not on `incremental`, where a full refresh
    // recreates the table and is exactly when governance controls would be lost.
    test("preserveGovernanceControls on an incremental table propagates to compiled graph", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "incremental",
  preserveGovernanceControls: true
}
select 1 as a`,
      );
      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].bigquery.preserveGovernanceControls).equals(
        true,
      );
    });

    test("preserveGovernanceControls on an incremental table overrides workflow_settings.yaml", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
defaultProject: "project"
defaultDataset: "dataset"
preserveGovernanceControls: true`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "incremental",
  partitionBy: "somePartition",
  preserveGovernanceControls: false
}
select 1 as a`,
      );
      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].bigquery.preserveGovernanceControls).equals(
        false,
      );
    });

    test("preserveGovernanceControls in workflow_settings.yaml propagates to compiled graph", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
defaultProject: "project"
defaultDataset: "dataset"
preserveGovernanceControls: true`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "table"
}
select 1 as a`,
      );
      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].bigquery.preserveGovernanceControls).equals(
        true,
      );
    });

    test("preserveGovernanceControls on table overrides workflow_settings.yaml", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        `
defaultProject: "project"
defaultDataset: "dataset"
preserveGovernanceControls: true`,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/file.sqlx"),
        `
config {
  type: "table",
  partitionBy: "somePartition",
  preserveGovernanceControls: false
}
select 1 as a`,
      );
      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(result.compile.compiledGraph.tables[0].bigquery.preserveGovernanceControls).equals(
        false,
      );
    });
  });
});

// Upstream #2461 (3.1.6) and #2476 (3.1.7): every action that materializes something needs a
// dataset (schema), from defaultDataset or its own config.
suite("action targets need a dataset", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);
  const NO_DATASET_ERROR =
    "Action targets must have a dataset (schema). Set defaultDataset in workflow_settings.yaml " +
    "or dataset in the action config.";
  const NO_DATASET_SCHEMA_CALL_ERROR =
    "Action targets must have a dataset (schema) to call schema(). Set defaultDataset in " +
    "workflow_settings.yaml or dataset in the action config.";

  const setUpProject = (workflowSettings: string, definitions: { [file: string]: string }) => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), workflowSettings);
    fs.mkdirSync(path.join(projectDir, "definitions"));
    Object.entries(definitions).forEach(([file, contents]) =>
      fs.writeFileSync(path.join(projectDir, "definitions", file), contents),
    );
    return projectDir;
  };

  const errorsOf = (result: sqlanvil.CoreExecutionResponse) =>
    result.compile.compiledGraph.graphErrors.compilationErrors.map(
      ({ message, fileName, actionTarget }) => ({
        message,
        fileName,
        actionTarget: asPlainObject(actionTarget),
      }),
    );

  const NO_DEFAULT_DATASET = "defaultProject: defaultProject\ndefaultLocation: US\n";

  [
    { filename: "action.sqlx", contents: `config { type: "table" } SELECT 1` },
    { filename: "action.js", contents: `publish("action", { type: "table" }).query("SELECT 1")` },
    {
      filename: "operation.sqlx",
      contents: `config { type: "operations", name: "action", hasOutput: true } SELECT 1`,
    },
    {
      filename: "operation.js",
      contents: `operate("action", { hasOutput: true }).queries("SELECT 1")`,
    },
  ].forEach(({ filename, contents }) => {
    test(`fails when dataset is set neither in workflow settings nor in ${filename}`, () => {
      const projectDir = setUpProject(NO_DEFAULT_DATASET, { [filename]: contents });

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(errorsOf(result)).deep.equals([
        {
          message: NO_DATASET_ERROR,
          fileName: `definitions/${filename}`,
          actionTarget: { database: "defaultProject", name: "action" },
        },
      ]);
    });
  });

  test("fails for an operation with hasOutput in actions.yaml", () => {
    const projectDir = setUpProject(NO_DEFAULT_DATASET, {
      "actions.yaml": "actions:\n- operation:\n    filename: action.sql\n    hasOutput: true\n",
      "action.sql": "SELECT 1",
    });

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(errorsOf(result)).deep.equals([
      {
        message: NO_DATASET_ERROR,
        fileName: "definitions/action.sql",
        actionTarget: { database: "defaultProject", name: "action" },
      },
    ]);
  });

  test("passes when the action sets its own dataset", () => {
    const projectDir = setUpProject(NO_DEFAULT_DATASET, {
      "action.sqlx": `config { type: "table", schema: "own" } SELECT 1`,
    });

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors ?? []).deep.equals([]);
    expect(result.compile.compiledGraph.tables[0].target.schema).equals("own");
  });

  test("succeeds for operations without an output and no dataset", () => {
    const projectDir = setUpProject(`sqlanvilCoreVersion: ${version}`, {
      "actions.yaml": "actions:\n- operation:\n    filename: staged.sql\n",
      "staged.sql": "SELECT 1",
      "sqlx_op.sqlx": `config { type: "operations", database: "opProject" } SELECT 2`,
      "js_op.js": `operate("js_op").queries("SELECT 3")`,
    });

    const result = runMainInVm(
      coreExecutionRequestFromPath(
        projectDir,
        sqlanvil.ProjectConfig.create({
          databaseSuffix: "db",
          schemaSuffix: "ds",
          tablePrefix: "pre",
        }),
      ),
    );

    expect(result.compile.compiledGraph.graphErrors.compilationErrors ?? []).deep.equals([]);
    // No "undefined_ds" schema: a missing schema stays missing when suffixes apply.
    expect(
      result.compile.compiledGraph.operations
        .map((operation) => asPlainObject(operation.target))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).deep.equals([
      { name: "pre_js_op" },
      { name: "pre_sqlx_op", database: "opProject_db" },
      { name: "pre_staged" },
    ]);
  });

  test("fails when schema() is called in an operation without an output or a dataset", () => {
    const projectDir = setUpProject(NO_DEFAULT_DATASET, {
      "sqlx_op.sqlx": 'config { type: "operations" } SELECT * FROM `${schema()}.tbl`',
      "js_op.js": 'operate("js_op").queries(ctx => `SELECT * FROM \\`${ctx.schema()}.tbl\\``)',
    });

    const result = runMainInVm(
      coreExecutionRequestFromPath(
        projectDir,
        sqlanvil.ProjectConfig.create({ schemaSuffix: "ds" }),
      ),
    );

    expect(errorsOf(result).sort((a, b) => a.fileName.localeCompare(b.fileName))).deep.equals([
      {
        message: NO_DATASET_SCHEMA_CALL_ERROR,
        fileName: "definitions/js_op.js",
        actionTarget: { database: "defaultProject", name: "js_op" },
      },
      {
        message: NO_DATASET_SCHEMA_CALL_ERROR,
        fileName: "definitions/sqlx_op.sqlx",
        actionTarget: { database: "defaultProject", name: "sqlx_op" },
      },
    ]);
  });
});

// Upstream #2463 (3.1.8): actions.yaml enums and declaration column paths survive the
// non-mutating Struct handling.
suite("actions.yaml enum and declaration column handling", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  const setUpProject = (definitions: { [file: string]: string }) => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), VALID_WORKFLOW_SETTINGS_YAML);
    fs.mkdirSync(path.join(projectDir, "definitions"));
    Object.entries(definitions).forEach(([file, contents]) =>
      fs.writeFileSync(path.join(projectDir, "definitions", file), contents),
    );
    return projectDir;
  };

  test("compiles table and incrementalTable with iceberg fileFormat PARQUET", () => {
    const projectDir = setUpProject({
      "actions.yaml": `
actions:
- table:
    filename: tbl.sql
    iceberg:
      bucketName: my-bucket
      fileFormat: PARQUET
- incrementalTable:
    filename: inc.sql
    iceberg:
      bucketName: my-bucket
      fileFormat: PARQUET`,
      "tbl.sql": "SELECT 1",
      "inc.sql": "SELECT 1",
    });

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    expect(
      result.compile.compiledGraph.tables.map((table) => [
        table.target.name,
        asPlainObject(table.bigquery).fileFormat,
        asPlainObject(table.bigquery).tableFormat,
      ]),
    ).deep.equals([
      ["tbl", "PARQUET", "ICEBERG"],
      ["inc", "PARQUET", "ICEBERG"],
    ]);
  });

  test("preserves declaration column paths", () => {
    const projectDir = setUpProject({
      "actions.yaml": `
actions:
- declaration:
    name: raw_users
    dataset: raw
    columns:
      - path:
          - user_id
        description: Primary user key
      - path:
          - profile
          - email
        description: Nested email`,
    });

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    expect(
      asPlainObject(result.compile.compiledGraph.declarations[0].actionDescriptor),
    ).deep.equals({
      columns: [
        { path: ["user_id"], description: "Primary user key" },
        { path: ["profile", "email"], description: "Nested email" },
      ],
    });
  });
});

// Upstream #2455 (3.1.7) on Postgres: inline assertions follow the action, and
// `assertions: { dataset }` (or its legacy name `schema`) overrides defaultAssertionDataset.
suite("inline assertion placement on Postgres", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  const compileWith = (workflowSettings: string, sqlx: string) => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), workflowSettings);
    fs.mkdirSync(path.join(projectDir, "definitions"));
    fs.writeFileSync(path.join(projectDir, "definitions", "orders.sqlx"), sqlx);
    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
    expect(result.compile.compiledGraph.graphErrors.compilationErrors ?? []).deep.equals([]);
    return result.compile.compiledGraph.assertions.map((assertion) =>
      asPlainObject(assertion.target),
    );
  };

  const WITH_ASSERTION_SCHEMA =
    "warehouse: postgres\ndefaultDataset: analytics\ndefaultAssertionDataset: qa\n";

  test("defaultAssertionDataset places them, with no database", () => {
    expect(
      compileWith(
        WITH_ASSERTION_SCHEMA,
        `config { type: "table", assertions: { nonNull: ["id"] } }\nSELECT 1 AS id`,
      ),
    ).deep.equals([{ name: "analytics_orders_assertions_rowConditions", schema: "qa" }]);
  });

  test("assertions.dataset overrides defaultAssertionDataset", () => {
    expect(
      compileWith(
        WITH_ASSERTION_SCHEMA,
        `config { type: "table", assertions: { nonNull: ["id"], dataset: "checks" } }\nSELECT 1 AS id`,
      ),
    ).deep.equals([{ name: "analytics_orders_assertions_rowConditions", schema: "checks" }]);
  });

  test("assertions.schema is accepted as the legacy name for dataset", () => {
    expect(
      compileWith(
        WITH_ASSERTION_SCHEMA,
        `config { type: "table", assertions: { nonNull: ["id"], schema: "checks" } }\nSELECT 1 AS id`,
      ),
    ).deep.equals([{ name: "analytics_orders_assertions_rowConditions", schema: "checks" }]);
  });

  test("without defaultAssertionDataset they follow the action's schema", () => {
    expect(
      compileWith(
        "warehouse: postgres\ndefaultDataset: analytics\n",
        `config { type: "table", schema: "marts", assertions: { nonNull: ["id"] } }\nSELECT 1 AS id`,
      ),
    ).deep.equals([{ name: "marts_orders_assertions_rowConditions", schema: "marts" }]);
  });

  // Upstream #2506: compiledGraph.targets carries the same suffixes and prefix as the actions'
  // own targets.
  suite("compiledGraph targets", () => {
    const write = (projectDir: string, files: { [path: string]: string }) => {
      for (const [file, content] of Object.entries(files)) {
        fs.ensureFileSync(path.join(projectDir, file));
        fs.writeFileSync(path.join(projectDir, file), content);
      }
    };
    const compileWith = (projectDir: string, overrides: sqlanvil.IProjectConfig) =>
      runMainInVm(
        coreExecutionRequestFromPath(projectDir, sqlanvil.ProjectConfig.create(overrides)),
      ).compile.compiledGraph;

    test("applies schemaSuffix, databaseSuffix and tablePrefix to non-declaration targets", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      write(projectDir, {
        "workflow_settings.yaml": `
defaultProject: defaultProject
defaultDataset: defaultDataset
defaultAssertionDataset: defaultAssertions
defaultLocation: US
`,
        "definitions/source.sqlx": `config { type: "declaration", name: "ext_source" }`,
        "definitions/tbl.sqlx": `config { type: "table", assertions: { nonNull: ["id"] } }\nSELECT 1 AS id`,
        "definitions/op.sqlx": `config { type: "operations", hasOutput: true }\nSELECT 1`,
        "definitions/orders_in.sqlx": `config { type: "import", import: { location: "gs://b/orders/*.parquet", format: "parquet" } }`,
      });

      const graph = compileWith(projectDir, {
        databaseSuffix: "db",
        schemaSuffix: "ds",
        tablePrefix: "pre",
      });

      expect(graph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(graph.targets)).deep.equals([
        { database: "defaultProject_db", schema: "defaultDataset_ds", name: "pre_tbl" },
        {
          database: "defaultProject_db",
          schema: "defaultAssertions_ds",
          name: "pre_defaultDataset_tbl_assertions_rowConditions",
        },
        { database: "defaultProject_db", schema: "defaultDataset_ds", name: "pre_op" },
        { database: "defaultProject", schema: "defaultDataset", name: "ext_source" },
        { database: "defaultProject_db", schema: "defaultDataset_ds", name: "pre_orders_in" },
      ]);
      // Each entry is the action's own target.
      expect(asPlainObject(graph.targets[0])).deep.equals(asPlainObject(graph.tables[0].target));
    });

    test("omits actions removed for duplicate canonical targets", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      write(projectDir, {
        "workflow_settings.yaml": VALID_WORKFLOW_SETTINGS_YAML,
        "definitions/actions.js": `
declare({ name: "shared" });
publish("shared", { type: "table" }).query("SELECT 1");
`,
      });

      const graph = compileWith(projectDir, { schemaSuffix: "dev" });

      expect(graph.graphErrors.compilationErrors.length).equals(2);
      expect(asPlainObject(graph.targets)).deep.equals([]);
    });
  });

  // Upstream #2508: a file referenced explicitly (from actions.yaml, getContents or require) is
  // transpiled by its extension whatever its case; auto-discovery stays case-sensitive.
  suite("uppercase file extensions", () => {
    test("an uppercase .SQL file referenced from actions.yaml is transpiled as SQL", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const write = (file: string, content: string) => {
        fs.ensureFileSync(path.join(projectDir, file));
        fs.writeFileSync(path.join(projectDir, file), content);
      };
      write("workflow_settings.yaml", VALID_WORKFLOW_SETTINGS_YAML);
      write("definitions/actions.yaml", "actions:\n- table:\n    filename: upper_query.SQL\n");
      write("definitions/upper_query.SQL", `global.__upper_sql_ran_as_js = "RAN";\nSELECT 1 AS id`);
      write(
        "definitions/probe.sqlx",
        `config { type: "view" }\nSELECT '\${global.__upper_sql_ran_as_js || "SAFE"}' AS status`,
      );

      const graph = runMainInVm(coreExecutionRequestFromPath(projectDir)).compile.compiledGraph;

      expect(graph.graphErrors.compilationErrors).deep.equals([]);
      const byName = new Map(graph.tables.map((table) => [table.target.name, table]));
      expect(byName.get("upper_query").query).equals(
        `global.__upper_sql_ran_as_js = "RAN";\nSELECT 1 AS id`,
      );
      expect(byName.get("probe").query).equals("\nSELECT 'SAFE' AS status");
    });
  });
});
