// tslint:disable tsr-detect-non-literal-fs-filename
import { expect } from "chai";
import * as fs from "fs-extra";
import * as path from "path";

import { exampleActionDescriptor } from "sa/core/actions/index_test";
import { asPlainObject, suite, test } from "sa/testing";
import { TmpDirFixture } from "sa/testing/fixtures";
import {
  coreExecutionRequestFromPath,
  runMainInVm,
  VALID_WORKFLOW_SETTINGS_YAML,
} from "sa/testing/run_core";

suite("operation", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  suite("action configs", () => {
    test(`operations can be loaded`, () => {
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
    filename: action.sql`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/action.sql"), "SELECT 1");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals(
        asPlainObject([
          {
            target: {
              database: "defaultProject",
              schema: "defaultDataset",
              name: "action",
            },
            canonicalTarget: {
              database: "defaultProject",
              schema: "defaultDataset",
              name: "action",
            },
            fileName: "definitions/action.sql",
            queries: ["SELECT 1"],
            hermeticity: "NON_HERMETIC",
          },
        ]),
      );
    });
  });

  suite("sqlx and JS API config options", () => {
    const operationConfig = `{
    type: "operations",
    name: "name",
    schema: "dataset",
    database: "project",
    dependencies: ["table"],
    tags: ["tagA", "tagB"],
    disabled: true,
    description: "description",
    hermetic: true,
    hasOutput: true,
    dependOnDependencyAssertions: true,
    reservation: "reservation",
    ${exampleActionDescriptor.inputSqlxConfigBlock}
}`;

    [
      {
        filename: "operation.sqlx",
        fileContents: `
config ${operationConfig}
SELECT 1`,
      },
      {
        filename: "operation.js",
        fileContents: `operate("name", ${operationConfig}).queries(ctx => \`\n\nSELECT 1\`)`,
      },
    ].forEach((testParameters) => {
      test(`for operations configured in a ${testParameters.filename} file`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/table.sqlx"),
          `config {type: "view"} SELECT 1`,
        );
        fs.writeFileSync(
          path.join(projectDir, `definitions/${testParameters.filename}`),
          testParameters.fileContents,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals(
          asPlainObject([
            {
              target: {
                database: "project",
                schema: "dataset",
                name: "name",
              },
              canonicalTarget: {
                database: "project",
                schema: "dataset",
                name: "name",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  schema: "defaultDataset",
                  name: "table",
                },
              ],
              disabled: true,
              fileName: `definitions/${testParameters.filename}`,
              hermeticity: "HERMETIC",
              hasOutput: true,
              tags: ["tagA", "tagB"],
              queries: ["\n\nSELECT 1"],
              actionDescriptor: {
                ...exampleActionDescriptor.outputActionDescriptor,
                reservation: "reservation",
              },
            },
          ]),
        );
      });
    });
  });

  test(`action config options`, () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), VALID_WORKFLOW_SETTINGS_YAML);
    fs.mkdirSync(path.join(projectDir, "definitions"));
    fs.writeFileSync(
      path.join(projectDir, "definitions/table.sqlx"),
      `config {type: "view"} SELECT 1`,
    );
    fs.writeFileSync(path.join(projectDir, "definitions/filename.sql"), "SELECT 1");
    fs.writeFileSync(
      path.join(projectDir, "definitions/actions.yaml"),
      `
actions:
- operation:
    name: name
    dataset: dataset
    project: project
    dependencyTargets:
    - name: table
    filename: filename.sql
    tags:
    - tagA
    - tagB
    disabled: true
    hasOutput: true
    description: description
    dependOnDependencyAssertions: true
    hermetic: true
    reservation: reservation
`,
    );

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals(
      asPlainObject([
        {
          target: {
            database: "project",
            schema: "dataset",
            name: "name",
          },
          canonicalTarget: {
            database: "project",
            schema: "dataset",
            name: "name",
          },
          dependencyTargets: [
            {
              database: "defaultProject",
              schema: "defaultDataset",
              name: "table",
            },
          ],
          disabled: true,
          fileName: "definitions/filename.sql",
          hermeticity: "HERMETIC",
          hasOutput: true,
          tags: ["tagA", "tagB"],
          queries: ["SELECT 1"],
          actionDescriptor: {
            description: "description",
            reservation: "reservation",
          },
        },
      ]),
    );
  });

  // sqlanvil has no run-time JiT compiler (upstream #2211 was deliberately not merged — see
  // the 3.0.64 note in version.bzl), so .jitCode() must fail loudly at compile time rather
  // than produce an action that compiles clean and then silently never executes.
  suite("jit compilation", () => {
    test("jitCode is rejected at compile time", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/op.js"),
        `operate("op").jitCode((ctx) => Promise.resolve("select 1"))`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors.some((e) =>
          e.message.includes("Operation .jitCode() is not supported by sqlanvil"),
        ),
      ).equals(true);
      // The rejected action must not survive into the graph.
      expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals([]);
    });

    test("jitCode is rejected even when queries are also provided", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/op.js"),
        `operate("op").jitCode((ctx) => "select 1").queries("select 1")`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(
        result.compile.compiledGraph.graphErrors.compilationErrors.some((e) =>
          e.message.includes("Operation .jitCode() is not supported by sqlanvil"),
        ),
      ).equals(true);
    });
  });

  test("fluent .database() and .schema() update both target and canonicalTarget with suffixes and prefixes", () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(
      path.join(projectDir, "workflow_settings.yaml"),
      `
defaultProject: defaultProject
defaultDataset: defaultDataset
projectSuffix: ps
datasetSuffix: ds
namePrefix: tp
`,
    );
    fs.mkdirSync(path.join(projectDir, "definitions"));
    fs.writeFileSync(
      path.join(projectDir, "definitions/fluent_op.js"),
      `
operate("custom_op")
  .hasOutput(true)
  .database("customProject")
  .schema("customDataset")
  .queries(ctx => \`CREATE OR REPLACE TABLE \${ctx.self()} AS SELECT 1 AS id\`);
`,
    );

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    expect(asPlainObject(result.compile.compiledGraph.operations)).deep.equals([
      {
        target: {
          database: "customProject_ps",
          schema: "customDataset_ds",
          name: "tp_custom_op",
        },
        canonicalTarget: {
          database: "customProject",
          schema: "customDataset",
          name: "custom_op",
        },
        fileName: "definitions/fluent_op.js",
        hasOutput: true,
        hermeticity: "NON_HERMETIC",
        queries: [
          "CREATE OR REPLACE TABLE `customProject_ps.customDataset_ds.tp_custom_op` AS SELECT 1 AS id",
        ],
      },
    ]);
  });
});
