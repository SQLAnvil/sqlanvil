// tslint:disable tsr-detect-non-literal-fs-filename
import { expect } from "chai";
import * as fs from "fs-extra";
import { dump as dumpYaml } from "js-yaml";
import * as path from "path";

import { sqlanvil } from "sa/protos/ts";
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

suite("assertion", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  suite("action configs", () => {
    test(`assertions can be loaded`, () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/actions.yaml"),
        // If change, then change test "sqlx config options checks for assertions".
        `
actions:
- assertion:
    name: name
    dataset: dataset
    project: project
    dependencyTargets:
      - name: operation
        dataset: defaultDataset
        project: defaultProject
    filename: action.sql
    tags:
      - tagA
      - tagB
    disabled: true,
    description: description
    hermetic: true
    dependOnDependencyAssertions: true
    reservation: reservation`,
      );
      fs.writeFileSync(path.join(projectDir, "definitions/action.sql"), "SELECT 1");
      fs.writeFileSync(path.join(projectDir, "definitions/operation.sqlx"), "SELECT 1");

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals(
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
            actionDescriptor: {
              description: "description",
              reservation: "reservation",
            },
            disabled: true,
            fileName: "definitions/action.sql",
            hermeticity: "HERMETIC",
            tags: ["tagA", "tagB"],
            query: "SELECT 1",
            dependencyTargets: [
              {
                name: "operation",
                schema: "defaultDataset",
                database: "defaultProject",
              },
            ],
          },
        ]),
      );
    });
  });

  suite("sqlx and JS API config options", () => {
    // If change, then change test "action configs assertions can be loaded".
    const assertionConfig = `{
  type: "assertion",
  name: "name",
  schema: "dataset",
  database: "project",
  dependencies: ["operation"],
  tags: ["tagA", "tagB"],
  disabled: true,
  description: "description",
  hermetic: true,
  dependOnDependencyAssertions: true,
  metadata: {
      overview: "assertion overview",
      extraProperties: {
          fields: {
              priority: { stringValue: "high" }
          }
      }
  }
}`;
    [
      {
        filename: "assertion.sqlx",
        fileContents: `
config ${assertionConfig}
SELECT 1`,
      },
      {
        filename: "assertion.js",
        fileContents: `assert("name", ${assertionConfig}).query(ctx => \`\n\nSELECT 1\`)`,
      },
    ].forEach((testParameters) => {
      test(`for assertions configured in a ${testParameters.filename} file`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(path.join(projectDir, "definitions/operation.sqlx"), "SELECT 1");
        fs.writeFileSync(
          path.join(projectDir, `definitions/${testParameters.filename}`),
          testParameters.fileContents,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals(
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
              actionDescriptor: {
                description: "description",
                metadata: {
                  overview: "assertion overview",
                  extraProperties: {
                    fields: {
                      priority: { stringValue: "high" },
                    },
                  },
                },
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  schema: "defaultDataset",
                  name: "operation",
                },
              ],
              disabled: true,
              fileName: `definitions/${testParameters.filename}`,
              hermeticity: "HERMETIC",
              tags: ["tagA", "tagB"],
              query: "\n\nSELECT 1",
            },
          ]),
        );
      });
    });

    test("assertions can be configured with a plain object for extraProperties", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      fs.writeFileSync(
        path.join(projectDir, "workflow_settings.yaml"),
        VALID_WORKFLOW_SETTINGS_YAML,
      );
      fs.mkdirSync(path.join(projectDir, "definitions"));
      fs.writeFileSync(
        path.join(projectDir, "definitions/assertion.sqlx"),
        `config {
    type: "assertion",
    metadata: {
        extraProperties: {
            priority: "high"
        }
    }
}
SELECT 1`,
      );

      const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

      expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
      expect(
        asPlainObject(result.compile.compiledGraph.assertions[0].actionDescriptor.metadata),
      ).deep.equals({
        extraProperties: {
          fields: {
            priority: { stringValue: "high" },
          },
        },
      });
    });

    ["table", "view", "incremental"].forEach((tableType) => {
      [`"fieldValue"`, `["fieldValue"]`].forEach((uniqueKeyField) => {
        test(`for ${tableType} built-in assertions uniqueKey with value ${uniqueKeyField}`, () => {
          // The `uniqueKey` built in assertion field cannot be present at the same time as
          // `uniqueKeys`, so it is tested separately here.
          const projectDir = tmpDirFixture.createNewTmpDir();
          fs.writeFileSync(
            path.join(projectDir, "workflow_settings.yaml"),
            VALID_WORKFLOW_SETTINGS_YAML,
          );
          fs.mkdirSync(path.join(projectDir, "definitions"));
          fs.writeFileSync(
            path.join(projectDir, "definitions/filename.sqlx"),
            `
config {
    type: "${tableType}",
    assertions: {
    uniqueKey: ${uniqueKeyField},
    },
}
SELECT 2`,
          );

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals([
            {
              target: {
                database: "defaultProject",
                schema: "defaultDataset",
                name: "defaultDataset_filename_assertions_uniqueKey_0",
              },
              canonicalTarget: {
                database: "defaultProject",
                schema: "defaultDataset",
                name: "defaultDataset_filename_assertions_uniqueKey_0",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  schema: "defaultDataset",
                  name: "filename",
                },
              ],
              fileName: "definitions/filename.sqlx",
              parentAction: {
                database: "defaultProject",
                schema: "defaultDataset",
                name: "filename",
              },
              query:
                "\nSELECT\n  *\nFROM (\n  SELECT\n    fieldValue,\n    COUNT(1) AS index_row_count\n  FROM `defaultProject.defaultDataset.filename`\n  GROUP BY fieldValue\n  ) AS data\nWHERE index_row_count > 1\n",
            },
          ]);
        });
      });
    });
  });

  test(`action config options`, () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(path.join(projectDir, "workflow_settings.yaml"), VALID_WORKFLOW_SETTINGS_YAML);
    fs.mkdirSync(path.join(projectDir, "definitions"));
    fs.writeFileSync(path.join(projectDir, "definitions/operation.sqlx"), "SELECT 1");
    fs.writeFileSync(path.join(projectDir, "definitions/filename.sql"), "SELECT 1");
    fs.writeFileSync(
      path.join(projectDir, "definitions/actions.yaml"),
      `
actions:
- assertion:
    name: name
    dataset: dataset
    project: project
    dependencyTargets:
    - name: operation
    filename: filename.sql
    tags:
    - tagA
    - tagB
    disabled: true
    description: description
    hermetic: true
    dependOnDependencyAssertions: true
`,
    );

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals(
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
          actionDescriptor: {
            description: "description",
          },
          dependencyTargets: [
            {
              database: "defaultProject",
              schema: "defaultDataset",
              name: "operation",
            },
          ],
          disabled: true,
          fileName: "definitions/filename.sql",
          hermeticity: "HERMETIC",
          tags: ["tagA", "tagB"],
          query: "SELECT 1",
        },
      ]),
    );
  });

  suite("Assertions as dependencies", ({ beforeEach }) => {
    [
      WorkflowSettingsTemplates.bigquery,
      WorkflowSettingsTemplates.bigqueryWithDatasetSuffix,
      WorkflowSettingsTemplates.bigqueryWithNamePrefix,
    ].forEach((testConfig) => {
      let projectDir: any;
      beforeEach("Create temporary dir and files", () => {
        projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          dumpYaml(sqlanvil.WorkflowSettings.create(testConfig)),
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, "definitions/A.sqlx"),
          `
config {
  type: "table",
  assertions: {rowConditions: ["test > 1"]}}
  SELECT 1 as test`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/A_assert.sqlx"),
          `
config {
  type: "assertion",
}
select test from \${ref("A")} where test > 3`,
        );
        fs.writeFileSync(path.join(projectDir, "definitions/B.sql"), "SELECT 1");
        fs.writeFileSync(path.join(projectDir, "definitions/C.sql"), "SELECT 1");
        fs.writeFileSync(
          path.join(projectDir, `definitions/notebook.ipynb`),
          EMPTY_NOTEBOOK_CONTENTS,
        );
      });

      test("When dependOnDependencyAssertions property is set to true, assertions from A are added as dependencies", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "table",
  dependOnDependencyAssertions: true,
  dependencies: ["A"]
}
select 1 as btest
`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables.find(
              (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
            ).dependencyTargets.length,
          ),
        ).equals(3);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables
              .find((table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"))
              .dependencyTargets.flatMap((dependencyTarget) => dependencyTarget.name),
          ),
        ).deep.equals([
          prefixAdjustedName(testConfig.namePrefix, "A"),
          prefixAdjustedName(testConfig.namePrefix, "defaultDataset_A_assertions_rowConditions"),
          prefixAdjustedName(testConfig.namePrefix, "A_assert"),
        ]);
      });

      test("Setting includeDependentAssertions to true in config.dependencies adds assertions from that dependency to dependencyTargets", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "table",
  dependencies: [{name: "A", includeDependentAssertions: true}, "C"]
}
select 1 as btest`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/C.sqlx"),
          `
config {
  type: "table",
  assertions: {
    rowConditions: ["test > 1"]
  }
}
SELECT 1 as test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables.find(
              (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
            ).dependencyTargets.length,
          ),
        ).equals(4);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables
              .find((table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"))
              .dependencyTargets.flatMap((dependencyTarget) => dependencyTarget.name),
          ),
        ).deep.equals([
          prefixAdjustedName(testConfig.namePrefix, "A"),
          prefixAdjustedName(testConfig.namePrefix, "defaultDataset_A_assertions_rowConditions"),
          prefixAdjustedName(testConfig.namePrefix, "A_assert"),
          prefixAdjustedName(testConfig.namePrefix, "C"),
        ]);
      });

      test("Setting includeDependentAssertions to true in ref, adds assertions from that dependency to dependencyTargets", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "table",
  dependencies: ["A"]
}
select * from \${ref({name: "C", includeDependentAssertions: true})}
select 1 as btest`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/C.sqlx"),
          `
config {
  type: "table",
    assertions: {
      rowConditions: ["test > 1"]
  }
}
SELECT 1 as test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables.find(
              (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
            ).dependencyTargets.length,
          ),
        ).equals(3);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables
              .find((table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"))
              .dependencyTargets.flatMap((dependencyTarget) => dependencyTarget.name),
          ),
        ).deep.equals([
          prefixAdjustedName(testConfig.namePrefix, "A"),
          prefixAdjustedName(testConfig.namePrefix, "C"),
          prefixAdjustedName(testConfig.namePrefix, "defaultDataset_C_assertions_rowConditions"),
        ]);
      });

      test("When dependOnDependencyAssertions=true and includeDependentAssertions=false, the assertions related to dependency should not be added to dependencyTargets", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "table",
  dependOnDependencyAssertions: true,
  dependencies: ["A"]
}
select * from \${ref({name: "C", includeDependentAssertions: false})}
select 1 as btest`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/C.sqlx"),
          `
config {
  type: "table",
    assertions: {
      rowConditions: ["test > 1"]
  }
}
SELECT 1 as test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables.find(
              (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
            ).dependencyTargets.length,
          ),
        ).equals(4);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables
              .find((table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"))
              .dependencyTargets.flatMap((dependencyTarget) => dependencyTarget.name),
          ),
        ).deep.equals([
          prefixAdjustedName(testConfig.namePrefix, "A"),
          prefixAdjustedName(testConfig.namePrefix, "defaultDataset_A_assertions_rowConditions"),
          prefixAdjustedName(testConfig.namePrefix, "A_assert"),
          prefixAdjustedName(testConfig.namePrefix, "C"),
        ]);
      });

      test("When dependOnDependencyAssertions=false and includeDependentAssertions=true, the assertions related to dependency should be added to dependencyTargets", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "operations",
  dependOnDependencyAssertions: false,
  dependencies: ["A"]
}
select * from \${ref({name: "C", includeDependentAssertions: true})}
select 1 as btest`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/C.sqlx"),
          `
config {
  type: "table",
    assertions: {
      rowConditions: ["test > 1"]
  }
}
SELECT 1 as test`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(
          asPlainObject(
            result.compile.compiledGraph.operations.find(
              (operation) =>
                operation.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
            ).dependencyTargets.length,
          ),
        ).equals(3);
        expect(
          asPlainObject(
            result.compile.compiledGraph.operations
              .find(
                (operation) =>
                  operation.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
              )
              .dependencyTargets.flatMap((dependencyTarget) => dependencyTarget.name),
          ),
        ).deep.equals([
          prefixAdjustedName(testConfig.namePrefix, "A"),
          prefixAdjustedName(testConfig.namePrefix, "C"),
          prefixAdjustedName(testConfig.namePrefix, "defaultDataset_C_assertions_rowConditions"),
        ]);
      });

      test("Assertions added through includeDependentAssertions and explicitly listed in dependencies are deduplicated.", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "table",
  dependencies: ["A_assert"]
}
select * from \${ref({name: "A", includeDependentAssertions: true})}
select 1 as btest`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables.find(
              (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
            ).dependencyTargets.length,
          ),
        ).equals(3);
        expect(
          asPlainObject(
            result.compile.compiledGraph.tables
              .find((table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"))
              .dependencyTargets.flatMap((dependencyTarget) => dependencyTarget.name),
          ),
        ).deep.equals([
          prefixAdjustedName(testConfig.namePrefix, "A_assert"),
          prefixAdjustedName(testConfig.namePrefix, "A"),
          prefixAdjustedName(testConfig.namePrefix, "defaultDataset_A_assertions_rowConditions"),
        ]);
      });

      test("When includeDependentAssertions property in config and ref are set differently for the same dependency, compilation error is thrown.", () => {
        fs.writeFileSync(
          path.join(projectDir, "definitions/B.sqlx"),
          `
config {
  type: "table",
  dependencies: [{name: "A", includeDependentAssertions: false}, {name: "C", includeDependentAssertions: true}]
}
select * from \${ref({name: "A", includeDependentAssertions: true})}
select * from \${ref({name: "C", includeDependentAssertions: false})}
select 1 as btest`,
        );
        fs.writeFileSync(
          path.join(projectDir, "definitions/C.sqlx"),
          `
config {
  type: "table",
    assertions: {
      rowConditions: ["test > 1"]
  }
}
SELECT 1 as test
}`,
        );

        const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

        expect(result.compile.compiledGraph.graphErrors.compilationErrors.length).deep.equals(2);
        expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).deep.equals(
          `Conflicting "includeDependentAssertions" properties are not allowed. Dependency A has different values set for this property.`,
        );
      });

      suite("Action configs", () => {
        test(`When dependOnDependencyAssertions property is set to true, assertions from A are added as dependencies`, () => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/actions.yaml"),
            `
actions:
- view:
    filename: B.sql
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
- operation:
    filename: C.sql
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
- notebook:
    filename: notebook.ipynb
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
`,
          );

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
          expect(
            asPlainObject(
              result.compile.compiledGraph.operations.find(
                (operation) =>
                  operation.target.name === prefixAdjustedName(testConfig.namePrefix, "C"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
          expect(
            asPlainObject(
              result.compile.compiledGraph.tables.find(
                (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
          expect(
            asPlainObject(
              result.compile.compiledGraph.notebooks.find(
                (notebook) =>
                  notebook.target.name === prefixAdjustedName(testConfig.namePrefix, "notebook"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
        });

        test(`Setting includeDependentAssertions to true in config.dependencies adds assertions from that dependency to dependencyTargets`, () => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/actions.yaml"),
            `
actions:
- view:
    filename: B.sql
    dependencyTargets:
      - name: A
        includeDependentAssertions: true 
- operation:
    filename: C.sql
    dependencyTargets:
      - name: A
        includeDependentAssertions: true
- notebook:
    filename: notebook.ipynb
    dependencyTargets:
      - name: A
        includeDependentAssertions: true
`,
          );

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          expect(
            asPlainObject(
              result.compile.compiledGraph.operations.find(
                (operation) =>
                  operation.target.name === prefixAdjustedName(testConfig.namePrefix, "C"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
          expect(
            asPlainObject(
              result.compile.compiledGraph.tables.find(
                (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
          expect(
            asPlainObject(
              result.compile.compiledGraph.notebooks.find(
                (notebook) =>
                  notebook.target.name === prefixAdjustedName(testConfig.namePrefix, "notebook"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
        });

        test(`When dependOnDependencyAssertions=true and includeDependentAssertions=false, the assertions related to dependency should not be added to dependencyTargets`, () => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/actions.yaml"),
            `
actions:
- view:
    filename: B.sql
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
        includeDependentAssertions: false
- assertion:
    filename: B_assert.sql
    dependencyTargets:
      - name: B
- operation:
    filename: C.sql
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
        includeDependentAssertions: false
- notebook:
    filename: notebook.ipynb
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
        includeDependentAssertions: false
      - name: B
`,
          );
          fs.writeFileSync(path.join(projectDir, "definitions/B_assert.sql"), "SELECT test from B");

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          expect(
            asPlainObject(
              result.compile.compiledGraph.operations.find(
                (operation) =>
                  operation.target.name === prefixAdjustedName(testConfig.namePrefix, "C"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(1);
          expect(
            asPlainObject(
              result.compile.compiledGraph.tables.find(
                (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(1);
          expect(
            asPlainObject(
              result.compile.compiledGraph.notebooks.find(
                (notebook) =>
                  notebook.target.name === prefixAdjustedName(testConfig.namePrefix, "notebook"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
        });

        test(`When dependOnDependencyAssertions=false and includeDependentAssertions=true, the assertions related to dependency should be added to dependencyTargets`, () => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/actions.yaml"),
            `
actions:
- view:
    filename: B.sql
    dependOnDependencyAssertions: false
    dependencyTargets:
      - name: A
        includeDependentAssertions: true
- assertion:
    filename: B_assert.sql
    dependencyTargets:
      - name: B
- operation:
    filename: C.sql
    dependOnDependencyAssertions: false
    dependencyTargets:
      - name: A
        includeDependentAssertions: true
      - name: B
- notebook:
    filename: notebook.ipynb
    dependOnDependencyAssertions: false
    dependencyTargets:
      - name: A
        includeDependentAssertions: true
      - name: B
`,
          );
          fs.writeFileSync(path.join(projectDir, "definitions/B_assert.sql"), "SELECT test from B");

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
          expect(
            asPlainObject(
              result.compile.compiledGraph.operations.find(
                (operation) =>
                  operation.target.name === prefixAdjustedName(testConfig.namePrefix, "C"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(4);
          expect(
            asPlainObject(
              result.compile.compiledGraph.tables.find(
                (table) => table.target.name === prefixAdjustedName(testConfig.namePrefix, "B"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(3);
          expect(
            asPlainObject(
              result.compile.compiledGraph.notebooks.find(
                (notebook) =>
                  notebook.target.name === prefixAdjustedName(testConfig.namePrefix, "notebook"),
              ).dependencyTargets.length,
            ),
          ).deep.equals(4);
        });

        test(`When includeDependentAssertions property in config and ref are set differently for the same dependency, compilation error is thrown.`, () => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/actions.yaml"),
            `
actions:
- view:
    filename: B.sql
    dependOnDependencyAssertions: true
    dependencyTargets:
      - name: A
- operation:
    filename: C.sql
    dependencyTargets:
      - name: A
        includeDependentAssertions: true
      - name: B
      - name: A
        includeDependentAssertions: false
`,
          );
          fs.writeFileSync(path.join(projectDir, "definitions/B_assert.sql"), "SELECT test from B");

          const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

          expect(result.compile.compiledGraph.graphErrors.compilationErrors.length).deep.equals(1);
          expect(result.compile.compiledGraph.graphErrors.compilationErrors[0].message).deep.equals(
            `Conflicting "includeDependentAssertions" properties are not allowed. Dependency A has different values set for this property.`,
          );
        });
      });
    });
  });

  suite("disableAssertions", () => {
    [
      {
        extension: "sqlx",
        setupFiles: (projectDir: string) => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/assertion.sqlx"),
            `config { type: "assertion" }SELECT 1 WHERE FALSE`,
          );
        },
      },
      {
        extension: "js",
        setupFiles: (projectDir: string) => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/assertion.js"),
            `assert("assertion").query("SELECT 1 WHERE FALSE");`,
          );
        },
      },
      {
        extension: "sql",
        setupFiles: (projectDir: string) => {
          fs.writeFileSync(
            path.join(projectDir, "definitions/actions.yaml"),
            `
actions:
- assertion:
    name: assertion
    filename: assertion.sql`,
          );
          fs.writeFileSync(
            path.join(projectDir, "definitions/assertion.sql"),
            "SELECT 1 WHERE FALSE",
          );
        },
      },
    ].forEach((testCase) => {
      test(`disables ${testCase.extension} file assertions when disableAssertions is true`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));

        testCase.setupFiles(projectDir);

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
                name: "assertion",
                schema: "defaultDataset",
              },
              disabled: true,
              fileName: `definitions/assertion.${testCase.extension}`,
              query: "SELECT 1 WHERE FALSE",
              target: {
                database: "defaultProject",
                name: "assertion",
                schema: "defaultDataset",
              },
            },
          ]),
        );
      });
    });

    ["table", "view", "incremental"].forEach((tableType) => {
      test(`disables inline ${tableType} assertions when disableAssertions is true`, () => {
        const projectDir = tmpDirFixture.createNewTmpDir();
        fs.writeFileSync(
          path.join(projectDir, "workflow_settings.yaml"),
          VALID_WORKFLOW_SETTINGS_YAML,
        );
        fs.mkdirSync(path.join(projectDir, "definitions"));
        fs.writeFileSync(
          path.join(projectDir, `definitions/test.sqlx`),
          `config {
            type: "${tableType}",
            assertions: {
              uniqueKey: ["id"],
              nonNull: ["name"],
              rowConditions: ["id > 0"]
            }
          }
          SELECT 1 as id, 'test' as name`,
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
                name: "defaultDataset_test_assertions_uniqueKey_0",
                schema: "defaultDataset",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  name: "test",
                  schema: "defaultDataset",
                },
              ],
              disabled: true,
              fileName: "definitions/test.sqlx",
              parentAction: {
                database: "defaultProject",
                name: "test",
                schema: "defaultDataset",
              },
              query:
                "\nSELECT\n  *\nFROM (\n  SELECT\n    id,\n    COUNT(1) AS index_row_count\n  FROM `defaultProject.defaultDataset.test`\n  GROUP BY id\n  ) AS data\nWHERE index_row_count > 1\n",
              target: {
                database: "defaultProject",
                name: "defaultDataset_test_assertions_uniqueKey_0",
                schema: "defaultDataset",
              },
            },
            {
              canonicalTarget: {
                database: "defaultProject",
                name: "defaultDataset_test_assertions_rowConditions",
                schema: "defaultDataset",
              },
              dependencyTargets: [
                {
                  database: "defaultProject",
                  name: "test",
                  schema: "defaultDataset",
                },
              ],
              disabled: true,
              fileName: "definitions/test.sqlx",
              parentAction: {
                database: "defaultProject",
                name: "test",
                schema: "defaultDataset",
              },
              query:
                "\nSELECT\n  'id > 0' AS failing_row_condition,\n  *\nFROM `defaultProject.defaultDataset.test`\nWHERE NOT (id > 0)\nUNION ALL\nSELECT\n  'name IS NOT NULL' AS failing_row_condition,\n  *\nFROM `defaultProject.defaultDataset.test`\nWHERE NOT (name IS NOT NULL)\n",
              target: {
                database: "defaultProject",
                name: "defaultDataset_test_assertions_rowConditions",
                schema: "defaultDataset",
              },
            },
          ]),
        );
        expect(result.compile.compiledGraph.tables.length).equals(1);
      });
    });
  });
});

function prefixAdjustedName(prefix: string | undefined, name: string) {
  return prefix ? `${prefix}_${name}` : name;
}

// Upstream #2424 (3.1.7), which adopted the escaping fix sqlanvil carried for #42.
suite("rowConditions SQL generation", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  const setUpProject = (definitions: { [file: string]: string }, workflowSettings?: string) => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    fs.writeFileSync(
      path.join(projectDir, "workflow_settings.yaml"),
      workflowSettings ?? VALID_WORKFLOW_SETTINGS_YAML,
    );
    fs.mkdirSync(path.join(projectDir, "definitions"));
    Object.entries(definitions).forEach(([file, contents]) =>
      fs.writeFileSync(path.join(projectDir, "definitions", file), contents),
    );
    return projectDir;
  };

  const rowConditionsQuery = (projectDir: string, tableName = "test") => {
    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));
    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    return result.compile.compiledGraph.assertions.find(
      (assertion) =>
        assertion.target.name === `defaultDataset_${tableName}_assertions_rowConditions`,
    ).query;
  };

  const compileRowConditionsQuery = (rowConditionsSource: string, workflowSettings?: string) =>
    rowConditionsQuery(
      setUpProject(
        {
          "test.sqlx": `config {
  type: "table",
  assertions: {
    rowConditions: [${rowConditionsSource}]
  }
}
SELECT 1 AS a, 1 AS b`,
        },
        workflowSettings,
      ),
    );

  test("multiline conditions produce single-line failing_row_condition literals", () => {
    // BigQuery rejects single-quoted literals that span lines (#42, upstream #2201).
    const query = compileRowConditionsQuery("`a > 0\n  AND b > 0`");

    expect(query).contains("'a > 0\\n  AND b > 0' AS failing_row_condition");
    // The WHERE clause keeps the condition exactly as authored.
    expect(query).contains("WHERE NOT (a > 0\n  AND b > 0\n)");
  });

  test("carriage returns, quotes and backslashes are escaped in the literal", () => {
    const condition = "CAST(a AS STRING) = r'x\\y'\r\nOR b > 0";
    const query = compileRowConditionsQuery(JSON.stringify(condition));

    expect(query).contains(
      String.raw`'CAST(a AS STRING) = r\'x\\y\'\r\nOR b > 0' AS failing_row_condition`,
    );
    expect(query).contains(`WHERE NOT (${condition}\n)`);
  });

  test("trailing line comments do not swallow the closing parenthesis", () => {
    const query = compileRowConditionsQuery(`"a > 0 -- must be positive", "b > 0 # hash comment"`);

    expect(query).contains("WHERE NOT (a > 0 -- must be positive\n)");
    expect(query).contains("WHERE NOT (b > 0 # hash comment\n)");
  });

  test("a one-line condition without a comment closes on the same line", () => {
    expect(compileRowConditionsQuery(`"a > 0"`)).contains("WHERE NOT (a > 0)\n");
  });

  test("on Postgres a commented condition closes on a new line, and quotes double", () => {
    const query = compileRowConditionsQuery(
      `"a <> 'x' -- not x"`,
      "warehouse: postgres\ndefaultDataset: defaultDataset\n",
    );

    expect(query).contains("'a <> ''x'' -- not x' AS failing_row_condition");
    expect(query).contains("WHERE NOT (a <> 'x' -- not x\n)");
  });

  test("actions.yaml block scalar conditions compile to valid SQL", () => {
    // Plain YAML "|" keeps the final newline, so even a one-line condition hit #42.
    const projectDir = setUpProject({
      "test.sql": "SELECT 1 AS a",
      "actions.yaml": `
actions:
- table:
    filename: test.sql
    assertions:
      rowConditions:
        - |
          a > 0 -- must be positive
`,
    });

    const query = rowConditionsQuery(projectDir);

    expect(query).contains("'a > 0 -- must be positive\\n' AS failing_row_condition");
    expect(query).contains("WHERE NOT (a > 0 -- must be positive\n\n)");
  });

  test("nonNull does not modify a rowConditions array shared between actions", () => {
    const projectDir = setUpProject({
      "tables.js": `
const sharedRowConditions = ["a > 0"];
publish("t1", { type: "table", assertions: { rowConditions: sharedRowConditions, nonNull: ["id"] } })
  .query("SELECT 1 AS a, 1 AS id");
publish("t2", { type: "table", assertions: { rowConditions: sharedRowConditions, nonNull: ["id"] } })
  .query("SELECT 1 AS a, 1 AS id");
publish("t3", { type: "table", assertions: { rowConditions: sharedRowConditions } })
  .query("SELECT 1 AS a");
`,
    });

    const failingRowConditions = (tableName: string) =>
      rowConditionsQuery(projectDir, tableName).match(/'[^']*' AS failing_row_condition/g);
    const expectedWithNonNull = [
      "'a > 0' AS failing_row_condition",
      "'id IS NOT NULL' AS failing_row_condition",
    ];
    expect(failingRowConditions("t1")).deep.equals(expectedWithNonNull);
    expect(failingRowConditions("t2")).deep.equals(expectedWithNonNull);
    expect(failingRowConditions("t3")).deep.equals(["'a > 0' AS failing_row_condition"]);
  });
});

suite("assertion fluent target setters", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  test("fluent .database() and .schema() update both target and canonicalTarget with suffixes and prefixes", () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    writeWorkflowSettingsFile(
      projectDir,
      `
defaultProject: defaultProject
defaultDataset: defaultDataset
defaultAssertionDataset: assertionDataset
projectSuffix: ps
datasetSuffix: ds
namePrefix: tp
`,
    );
    writeDefinitionFile(
      projectDir,
      "fluent_assertion.js",
      `
assert("custom_assert")
.database("customProject")
.schema("customAssertionDataset")
.query("SELECT 1 WHERE FALSE");
`,
    );

    const result = runMainInVm(coreExecutionRequestFromPath(projectDir));

    expect(result.compile.compiledGraph.graphErrors.compilationErrors).deep.equals([]);
    expect(asPlainObject(result.compile.compiledGraph.assertions)).deep.equals([
      {
        target: {
          database: "customProject_ps",
          schema: "customAssertionDataset_ds",
          name: "tp_custom_assert",
        },
        canonicalTarget: {
          database: "customProject",
          schema: "customAssertionDataset",
          name: "custom_assert",
        },
        fileName: "definitions/fluent_assertion.js",
        query: "SELECT 1 WHERE FALSE",
      },
    ]);
  });
});
