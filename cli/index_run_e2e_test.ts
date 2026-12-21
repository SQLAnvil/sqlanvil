import { expect } from "chai";
import { execFile } from "child_process";
import * as fs from "fs-extra";
import { dump as dumpYaml, load as loadYaml } from "js-yaml";
import * as path from "path";

import {
  cliEntryPointPath,
  CREDENTIALS_PATH,
  DEFAULT_DATABASE,
  DEFAULT_LOCATION,
  DEFAULT_RESERVATION,
} from "sa/cli/index_test_base";
import { version } from "sa/core/version";
import { sqlanvil } from "sa/protos/ts";
import { corePackageTarPath, getProcessResult, nodePath, npmPath, suite, test } from "sa/testing";
import { TmpDirFixture } from "sa/testing/fixtures";

suite("run e2e", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  test("golden path with package.json", async () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    const npmCacheDir = tmpDirFixture.createNewTmpDir();
    const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
    const packageJsonPath = path.join(projectDir, "package.json");

    // Initialize a project using the CLI, don't install packages.
    await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "init",
        projectDir,
        DEFAULT_DATABASE,
        DEFAULT_LOCATION,
        "--warehouse",
        "bigquery",
        "--bare",
      ]),
    );

    // Install packages manually to get around bazel read-only sandbox issues.
    const workflowSettings = sqlanvil.WorkflowSettings.create(
      loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
    );
    delete workflowSettings.sqlanvilCoreVersion;
    fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
    fs.writeFileSync(
      packageJsonPath,
      `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
    );
    await getProcessResult(
      execFile(npmPath, [
        "install",
        "--prefix",
        projectDir,
        "--cache",
        npmCacheDir,
        corePackageTarPath,
      ]),
    );

    // Write a simple file to the project.
    const filePath = path.join(projectDir, "definitions", "example.sqlx");
    fs.ensureFileSync(filePath);
    fs.writeFileSync(
      filePath,
      `
config { type: "table", tags: ["someTag"] }
select 1 as \${sqlanvil.projectConfig.vars.testVar2}
`,
    );

    // Compile the project using the CLI.
    const compileResult = await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "compile",
        projectDir,
        "--json",
        "--vars=testVar1=testValue1,testVar2=testValue2",
        "--schema-suffix=test_schema_suffix",
      ]),
    );

    expect(compileResult.exitCode).equals(0);

    expect(JSON.parse(compileResult.stdout)).deep.equals({
      tables: [
        {
          type: "table",
          enumType: "TABLE",
          target: {
            database: DEFAULT_DATABASE,
            schema: "sqlanvil_test_schema_suffix",
            name: "example",
          },
          canonicalTarget: {
            schema: "sqlanvil",
            name: "example",
            database: DEFAULT_DATABASE,
          },
          query: "\n\nselect 1 as testValue2\n",
          disabled: false,
          fileName: "definitions/example.sqlx",
          hermeticity: "NON_HERMETIC",
          tags: ["someTag"],
        },
      ],
      projectConfig: {
        warehouse: "bigquery",
        defaultSchema: "sqlanvil",
        assertionSchema: "sqlanvil_assertions",
        defaultDatabase: DEFAULT_DATABASE,
        defaultLocation: DEFAULT_LOCATION,
        vars: {
          testVar1: "testValue1",
          testVar2: "testValue2",
        },
        schemaSuffix: "test_schema_suffix",
      },
      graphErrors: {},
      jitData: {},
      sqlanvilCoreVersion: version,
      targets: [
        {
          database: DEFAULT_DATABASE,
          schema: "sqlanvil_test_schema_suffix",
          name: "example",
        },
      ],
    });

    // Dry run the project.
    const runResult = await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "run",
        projectDir,
        "--credentials",
        CREDENTIALS_PATH,
        "--build-only",
        "--json",
        "--vars=testVar1=testValue1,testVar2=testValue2",
        "--default-location=europe",
        "--tags=someTag,someOtherTag",
        "--actions=example,someOtherAction",
      ]),
    );

    if (runResult.exitCode !== 0 || runResult.stdout.trim().length === 0) {
      // tslint:disable-next-line:no-console
      console.error("GOLDEN PATH FAILED. STDERR:", runResult.stderr);
    }
    expect(runResult.exitCode).equals(0);

    expect(JSON.parse(runResult.stdout)).deep.equals({
      actions: [
        {
          fileName: "definitions/example.sqlx",
          hermeticity: "NON_HERMETIC",
          tableType: "table",
          target: {
            database: DEFAULT_DATABASE,
            name: "example",
            schema: "sqlanvil",
          },
          tasks: [
            {
              statement:
                // tslint:disable-next-line:tsr-detect-sql-literal-injection
                `create or replace table \`${DEFAULT_DATABASE}.sqlanvil.example\` as \n\nselect 1 as testValue2`,
              type: "statement",
            },
          ],
          type: "table",
        },
      ],
      projectConfig: {
        assertionSchema: "sqlanvil_assertions",
        defaultDatabase: DEFAULT_DATABASE,
        defaultLocation: "europe",
        defaultSchema: "sqlanvil",
        warehouse: "bigquery",
        vars: {
          testVar1: "testValue1",
          testVar2: "testValue2",
        },
      },
      runConfig: {
        fullRefresh: false,
        overrideProtected: false,
        tags: ["someTag", "someOtherTag"],
        actions: ["example", "someOtherAction"],
      },
      warehouseState: {},
    });
  });

  suite("disable-assertions flag (run)", ({ beforeEach }) => {
    const projectDir = tmpDirFixture.createNewTmpDir();

    async function setupTestProject(): Promise<void> {
      const npmCacheDir = tmpDirFixture.createNewTmpDir();
      const packageJsonPath = path.join(projectDir, "package.json");

      await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "init",
          projectDir,
          DEFAULT_DATABASE,
          DEFAULT_LOCATION,
          "--warehouse",
          "bigquery",
          "--bare",
        ]),
      );

      const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
      const workflowSettings = sqlanvil.WorkflowSettings.create(
        loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
      );
      delete workflowSettings.sqlanvilCoreVersion;
      fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));

      fs.writeFileSync(
        packageJsonPath,
        `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
      );
      await getProcessResult(
        execFile(npmPath, [
          "install",
          "--prefix",
          projectDir,
          "--cache",
          npmCacheDir,
          corePackageTarPath,
        ]),
      );

      const assertionFilePath = path.join(projectDir, "definitions", "test_assertion.sqlx");
      fs.ensureFileSync(assertionFilePath);
      fs.writeFileSync(
        assertionFilePath,
        `
config { type: "assertion" }
SELECT 1 WHERE FALSE
`,
      );

      const tableFilePath = path.join(projectDir, "definitions", "example_table.sqlx");
      fs.ensureFileSync(tableFilePath);
      fs.writeFileSync(
        tableFilePath,
        `
config {
  type: "table",
  assertions: {
    uniqueKey: ["id"]
  }
}
SELECT 1 as id
`,
      );
    }

    async function setUpWorkflowSettings(disableAssertions: boolean): Promise<void> {
      const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
      const workflowSettings = sqlanvil.WorkflowSettings.create(
        loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
      );
      delete workflowSettings.sqlanvilCoreVersion;
      workflowSettings.disableAssertions = disableAssertions;
      fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
    }

    beforeEach("setup test project", async () => await setupTestProject());

    const expectedRunResult = {
      actions: [
        {
          fileName: "definitions/example_table.sqlx",
          hermeticity: "NON_HERMETIC",
          tableType: "table",
          target: {
            database: DEFAULT_DATABASE,
            name: "example_table",
            schema: "sqlanvil",
          },
          tasks: [
            {
              statement:
                // tslint:disable-next-line:tsr-detect-sql-literal-injection
                `create or replace table \`${DEFAULT_DATABASE}.sqlanvil.example_table\` as \n\nSELECT 1 as id`,
              type: "statement",
            },
          ],
          type: "table",
        },
        {
          fileName: "definitions/test_assertion.sqlx",
          hermeticity: "HERMETIC",
          target: {
            database: DEFAULT_DATABASE,
            name: "test_assertion",
            schema: "sqlanvil_assertions",
          },
          type: "assertion",
        },
      ],
      projectConfig: {
        assertionSchema: "sqlanvil_assertions",
        defaultDatabase: DEFAULT_DATABASE,
        defaultLocation: DEFAULT_LOCATION,
        defaultSchema: "sqlanvil",
        disableAssertions: true,
        warehouse: "bigquery",
      },
      runConfig: {
        actions: ["test_assertion", "example_table"],
        fullRefresh: false,
        overrideProtected: false,
      },
      warehouseState: {},
    };

    test("with --disable-assertions flag", async () => {
      await setUpWorkflowSettings(false);

      const runResult = await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "run",
          projectDir,
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--json",
          "--disable-assertions",
          "--actions=test_assertion,example_table",
        ]),
      );

      if (runResult.exitCode !== 0 || runResult.stdout.trim().length === 0) {
        // tslint:disable-next-line:no-console
        console.error("ASSERTIONS TEST FAILED. STDERR:", runResult.stderr);
      }
      expect(runResult.exitCode).equals(0);
      expect(JSON.parse(runResult.stdout)).deep.equals(expectedRunResult);
    });

    test("with disableAssertions set in workflow_settings.yaml", async () => {
      await setUpWorkflowSettings(true);

      const runResult = await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "run",
          projectDir,
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--json",
          "--actions=test_assertion,example_table",
        ]),
      );

      if (runResult.exitCode !== 0 || runResult.stdout.trim().length === 0) {
        // tslint:disable-next-line:no-console
        console.error("ASSERTIONS TEST FAILED. STDERR:", runResult.stderr);
      }
      expect(runResult.exitCode).equals(0);
      expect(JSON.parse(runResult.stdout)).deep.equals(expectedRunResult);
    });

    test("with --job-labels flag", async () => {
      await setUpWorkflowSettings(false);

      const runResult = await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "run",
          projectDir,
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--json",
          "--disable-assertions",
          "--actions=test_assertion,example_table",
          "--job-labels=env=testing,team=sqlanvil",
        ]),
      );

      if (runResult.exitCode !== 0 || runResult.stdout.trim().length === 0) {
        // tslint:disable-next-line:no-console
        console.error("ASSERTIONS TEST FAILED. STDERR:", runResult.stderr);
      }
      expect(runResult.exitCode).equals(0);
      expect(JSON.parse(runResult.stdout)).deep.equals(expectedRunResult);
    });
  });

  suite("--default-reservation flag", ({ beforeEach }) => {
    const projectDir = tmpDirFixture.createNewTmpDir();

    beforeEach("setup test project", async () => {
      const npmCacheDir = tmpDirFixture.createNewTmpDir();
      const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
      const packageJsonPath = path.join(projectDir, "package.json");

      await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "init",
          projectDir,
          DEFAULT_DATABASE,
          DEFAULT_LOCATION,
          "--warehouse",
          "bigquery",
          "--bare",
        ]),
      );

      // Remove sqlanvilCoreVersion so we can use the local package.
      const workflowSettings = sqlanvil.WorkflowSettings.create(
        loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
      );
      delete workflowSettings.sqlanvilCoreVersion;
      fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));

      fs.writeFileSync(
        packageJsonPath,
        `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
      );
      await getProcessResult(
        execFile(npmPath, [
          "install",
          "--prefix",
          projectDir,
          "--cache",
          npmCacheDir,
          corePackageTarPath,
        ]),
      );

      const tableFilePath = path.join(projectDir, "definitions", "example_table.sqlx");
      fs.ensureFileSync(tableFilePath);
      fs.writeFileSync(
        tableFilePath,
        `
config { type: "table" }
SELECT 1 as id
`,
      );
    });

    test("--default-reservation flag is applied to projectConfig in compile output", async () => {
      const compileResult = await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "compile",
          projectDir,
          "--json",
          `--default-reservation=${DEFAULT_RESERVATION}`,
        ]),
      );

      expect(compileResult.exitCode).equals(0);
      const compiledGraph = JSON.parse(compileResult.stdout);
      expect(compiledGraph.projectConfig).deep.equals({
        warehouse: "bigquery",
        defaultSchema: "sqlanvil",
        assertionSchema: "sqlanvil_assertions",
        defaultDatabase: DEFAULT_DATABASE,
        defaultLocation: DEFAULT_LOCATION,
        defaultReservation: DEFAULT_RESERVATION,
      });
    });

    test("--default-reservation flag is applied to projectConfig in run --build-only output", async () => {
      const runResult = await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "run",
          projectDir,
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--json",
          `--default-reservation=${DEFAULT_RESERVATION}`,
          "--actions=example_table",
        ]),
      );

      expect(runResult.exitCode).equals(0);
      const executionGraph = JSON.parse(runResult.stdout);
      expect(executionGraph.projectConfig).deep.equals({
        warehouse: "bigquery",
        defaultSchema: "sqlanvil",
        assertionSchema: "sqlanvil_assertions",
        defaultDatabase: DEFAULT_DATABASE,
        defaultLocation: DEFAULT_LOCATION,
        defaultReservation: DEFAULT_RESERVATION,
      });
    });
  });

  test("golden with successful unit test", async () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    const npmCacheDir = tmpDirFixture.createNewTmpDir();
    const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
    const packageJsonPath = path.join(projectDir, "package.json");

    // Initialize a project using the CLI, don't install packages.
    await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "init",
        projectDir,
        DEFAULT_DATABASE,
        DEFAULT_LOCATION,
        "--warehouse",
        "bigquery",
        "--bare",
      ]),
    );

    // Install packages manually to get around bazel read-only sandbox issues.
    const workflowSettings = sqlanvil.WorkflowSettings.create(
      loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
    );
    delete workflowSettings.sqlanvilCoreVersion;
    fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
    fs.writeFileSync(
      packageJsonPath,
      `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
    );
    await getProcessResult(
      execFile(npmPath, [
        "install",
        "--prefix",
        projectDir,
        "--cache",
        npmCacheDir,
        corePackageTarPath,
      ]),
    );

    // Write a simple file to the project.
    const filePath = path.join(projectDir, "definitions", "example.sqlx");
    fs.ensureFileSync(filePath);
    fs.writeFileSync(
      filePath,
      `
config { type: "table" }
select 1
`,
    );
    // Write a simple test to the project.
    const unitTestPath = path.join(projectDir, "definitions", "example_test.sqlx");
    fs.ensureFileSync(unitTestPath);
    fs.writeFileSync(
      unitTestPath,
      `
config { type: "test", dataset: "example" }
select 1
`,
    );

    // Run tests using the CLI.
    const testResult = await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "test",
        projectDir,
        "--credentials",
        CREDENTIALS_PATH,
        "--json",
      ]),
    );

    expect(testResult.exitCode).equals(0);

    expect(JSON.parse(testResult.stdout)).deep.equals([
      {
        name: "example_test",
        successful: true,
      },
    ]);
  });

  test("golden with failed unit test", async () => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    const npmCacheDir = tmpDirFixture.createNewTmpDir();
    const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
    const packageJsonPath = path.join(projectDir, "package.json");

    // Initialize a project using the CLI, don't install packages.
    await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "init",
        projectDir,
        DEFAULT_DATABASE,
        DEFAULT_LOCATION,
        "--warehouse",
        "bigquery",
        "--bare",
      ]),
    );

    // Install packages manually to get around bazel read-only sandbox issues.
    const workflowSettings = sqlanvil.WorkflowSettings.create(
      loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
    );
    delete workflowSettings.sqlanvilCoreVersion;
    fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
    fs.writeFileSync(
      packageJsonPath,
      `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
    );
    await getProcessResult(
      execFile(npmPath, [
        "install",
        "--prefix",
        projectDir,
        "--cache",
        npmCacheDir,
        corePackageTarPath,
      ]),
    );

    // Write a simple file to the project.
    const filePath = path.join(projectDir, "definitions", "example.sqlx");
    fs.ensureFileSync(filePath);
    fs.writeFileSync(
      filePath,
      `
config { type: "table" }
select 1
`,
    );
    // Write a simple test to the project.
    const unitTestPath = path.join(projectDir, "definitions", "example_test.sqlx");
    fs.ensureFileSync(unitTestPath);
    fs.writeFileSync(
      unitTestPath,
      `
config { type: "test", dataset: "example" }
select 2
`,
    );

    // Run tests using the CLI.
    const testResult = await getProcessResult(
      execFile(nodePath, [
        cliEntryPointPath,
        "test",
        projectDir,
        "--credentials",
        CREDENTIALS_PATH,
        "--json",
      ]),
    );

    expect(testResult.exitCode).equals(1);

    expect(JSON.parse(testResult.stdout)).deep.equals([
      {
        name: "example_test",
        successful: false,
        messages: ['For row 0 and column "f0_": expected "2", but saw "1".'],
      },
    ]);
  });

  suite("onSchemaChange", ({ beforeEach }) => {
    const projectDir = tmpDirFixture.createNewTmpDir();
    const uniqueDataset = `sqlanvil_e2e_osc_${Math.random().toString(36).substring(7)}`;

    beforeEach("setup test project", async () => {
      const npmCacheDir = tmpDirFixture.createNewTmpDir();
      const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
      const packageJsonPath = path.join(projectDir, "package.json");

      await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "init",
          projectDir,
          DEFAULT_DATABASE,
          DEFAULT_LOCATION,
          "--warehouse",
          "bigquery",
          "--bare",
        ]),
      );

      const workflowSettings = sqlanvil.WorkflowSettings.create(
        loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
      );
      delete workflowSettings.sqlanvilCoreVersion;
      workflowSettings.defaultDataset = uniqueDataset;
      fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));

      fs.writeFileSync(
        packageJsonPath,
        `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
      );
      await getProcessResult(
        execFile(npmPath, [
          "install",
          "--prefix",
          projectDir,
          "--cache",
          npmCacheDir,
          corePackageTarPath,
        ]),
      );

      fs.ensureFileSync(path.join(projectDir, "definitions", "setup_table.sqlx"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "setup_table.sqlx"),
        `
config { 
  type: "operations"
}
-- Operations without an output don't get their dataset created (upstream #2408).
CREATE SCHEMA IF NOT EXISTS \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}\`;
CREATE OR REPLACE TABLE \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}.example_incremental\` AS SELECT 1 AS id, 'old' AS field1
`,
      );

      fs.ensureFileSync(path.join(projectDir, "definitions", "example_incremental.sqlx"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "example_incremental.sqlx"),
        `
config { 
  type: "incremental",
  onSchemaChange: "EXTEND"
}
SELECT 1 as id, 'new' as field1, 'new2' as field2
`,
      );

      fs.ensureFileSync(path.join(projectDir, "definitions", "teardown_schema.sqlx"));
      fs.writeFileSync(
        path.join(projectDir, "definitions", "teardown_schema.sqlx"),
        `
config { 
  type: "operations"
}
DROP SCHEMA IF EXISTS \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}\` CASCADE
`,
      );
    });

    test(
      "generates dynamic SQL for EXTEND when table exists in BigQuery",
      { timeout: 120000 },
      async () => {
        try {
          // Run setup operation to create the uniqueDataset schema and the table in BigQuery.
          await getProcessResult(
            execFile(nodePath, [
              cliEntryPointPath,
              "run",
              projectDir,
              "--credentials",
              CREDENTIALS_PATH,
              "--actions=setup_table",
            ]),
          );

          // Run the incremental table in dry-run mode.
          // sqlanvil will detect the table exists and generate the dynamic schema-change script.
          const runResult = await getProcessResult(
            execFile(nodePath, [
              cliEntryPointPath,
              "run",
              projectDir,
              "--credentials",
              CREDENTIALS_PATH,
              "--build-only",
              "--json",
              "--actions=example_incremental",
            ]),
          );

          expect(runResult.exitCode).equals(0);
          const executionGraph = JSON.parse(runResult.stdout);
          const statement = executionGraph.actions[0].tasks[0].statement;

          const expectedRunResult = {
            projectConfig: {
              warehouse: "bigquery",
              defaultSchema: uniqueDataset,
              assertionSchema: "sqlanvil_assertions",
              defaultDatabase: DEFAULT_DATABASE,
              defaultLocation: DEFAULT_LOCATION,
            },
            runConfig: {
              actions: ["example_incremental"],
              fullRefresh: false,
              overrideProtected: false,
            },
            actions: [
              {
                fileName: "definitions/example_incremental.sqlx",
                hermeticity: "NON_HERMETIC",
                tableType: "incremental",
                target: {
                  database: DEFAULT_DATABASE,
                  name: "example_incremental",
                  schema: uniqueDataset,
                },
                tasks: [
                  {
                    statement,
                    type: "statement",
                  },
                ],
                type: "table",
              },
            ],
            warehouseState: executionGraph.warehouseState,
          };

          expect(executionGraph).deep.equals(expectedRunResult);
          // One script block, no stored procedure (upstream #2503).
          expect(statement).to.match(/^BEGIN\n/);
          expect(statement).to.not.include("PROCEDURE");
          expect(statement).to.include(
            "Column removals are not allowed when on_schema_change = 'EXTEND'.",
          );
          expect(statement).to.include("ALTER TABLE");
          expect(statement).to.include("ADD COLUMN IF NOT EXISTS");
        } finally {
          // Teardown the schema completely, regardless of test success or failure.
          await getProcessResult(
            execFile(nodePath, [
              cliEntryPointPath,
              "run",
              projectDir,
              "--credentials",
              CREDENTIALS_PATH,
              "--actions=teardown_schema",
            ]),
          );
        }
      },
    );

    // Upstream #2320: the DML runs inside the schema-change script, after its ALTERs, so it uses
    // the new column list. These run the real thing against BigQuery and check the data.
    const runActions = (...actions: string[]) =>
      getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "run",
          projectDir,
          "--credentials",
          CREDENTIALS_PATH,
          `--actions=${actions.join(",")}`,
        ]),
      );
    const writeDefinition = (name: string, contents: string) =>
      fs.writeFileSync(path.join(projectDir, "definitions", name), contents);
    const qualified = (name: string) =>
      `\`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}.${name}\``;

    test("EXTEND fills the added column on the run that adds it", { timeout: 240000 }, async () => {
      try {
        expect((await runActions("setup_table")).exitCode).equals(0);
        // No row of this run may have field2 left NULL by a stale column list.
        writeDefinition(
          "check_extend.sqlx",
          `config { type: "assertion", schema: "${uniqueDataset}", dependencies: ["example_incremental"] }
SELECT * FROM ${qualified("example_incremental")} WHERE field1 = 'new' AND field2 IS NULL
UNION ALL
SELECT * FROM ${qualified("example_incremental")} WHERE (SELECT COUNT(*) FROM ${qualified("example_incremental")} WHERE field2 = 'new2') = 0`,
        );
        const result = await runActions("example_incremental", "check_extend");
        expect(result.exitCode, result.stdout + result.stderr).equals(0);
      } finally {
        await runActions("teardown_schema");
      }
    });

    test(
      "SYNCHRONIZE that drops a column succeeds on the run that drops it",
      { timeout: 240000 },
      async () => {
        try {
          writeDefinition(
            "setup_table.sqlx",
            `config { type: "operations" }
CREATE SCHEMA IF NOT EXISTS \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}\`;
CREATE OR REPLACE TABLE ${qualified("example_incremental")} AS SELECT 1 AS id, 'old' AS field1, 'gone' AS dropme`,
          );
          writeDefinition(
            "example_incremental.sqlx",
            `config { type: "incremental", uniqueKey: ["id"], onSchemaChange: "SYNCHRONIZE" }
SELECT 2 AS id, 'new' AS field1`,
          );
          expect((await runActions("setup_table")).exitCode).equals(0);
          const result = await runActions("example_incremental");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);
        } finally {
          await runActions("teardown_schema");
        }
      },
    );

    // An assertion that fails unless the table's columns, in order, are exactly `columns`.
    const columnsAssertion = (table: string, columns: string[]) =>
      `config { type: "assertion", schema: "${uniqueDataset}" }
SELECT cols FROM (
  SELECT STRING_AGG(column_name, ',' ORDER BY ordinal_position) AS cols
  FROM \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}.INFORMATION_SCHEMA.COLUMNS\`
  WHERE table_name = '${table}'
) WHERE cols IS NULL OR cols != '${columns.join(",")}'`;

    // Upstream #2498: added and dropped column names are quoted, and the SYNCHRONIZE unique-key
    // guard matches a backticked key case-insensitively.
    test(
      "adds, merges and drops reserved-word and hyphenated column names and guards a backticked uniqueKey",
      { timeout: 360000 },
      async () => {
        const writeIncremental = (onSchemaChange: string, query: string) =>
          writeDefinition(
            "quoted_columns.sqlx",
            `config { type: "incremental", uniqueKey: ["\`My-Id\`"], onSchemaChange: "${onSchemaChange}" }
${query}`,
          );
        try {
          writeDefinition(
            "setup_table.sqlx",
            `config { type: "operations" }
CREATE SCHEMA IF NOT EXISTS \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}\`;
CREATE OR REPLACE TABLE ${qualified("quoted_columns")} AS SELECT 1 AS \`my-id\`, 'v1' AS val`,
          );
          expect((await runActions("setup_table")).exitCode).equals(0);

          writeIncremental(
            "EXTEND",
            "SELECT 1 AS `my-id`, 'v2' AS val, 'ord' AS `order`, 'flex' AS `my-col`",
          );
          writeDefinition(
            "check_extended.sqlx",
            columnsAssertion("quoted_columns", ["my-id", "val", "order", "my-col"]),
          );
          writeDefinition(
            "check_extended_rows.sqlx",
            `config { type: "assertion", schema: "${uniqueDataset}" }
SELECT * FROM ${qualified("quoted_columns")}
WHERE NOT (\`my-id\` = 1 AND val = 'v2' AND \`order\` = 'ord' AND \`my-col\` = 'flex')
UNION ALL
SELECT * FROM ${qualified("quoted_columns")} WHERE (SELECT COUNT(*) FROM ${qualified("quoted_columns")}) != 1`,
          );
          let result = await runActions("quoted_columns");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);
          result = await runActions("check_extended", "check_extended_rows");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);

          writeIncremental("SYNCHRONIZE", "SELECT 1 AS `my-id`, 'v3' AS val");
          writeDefinition(
            "check_synced.sqlx",
            columnsAssertion("quoted_columns", ["my-id", "val"]),
          );
          result = await runActions("quoted_columns");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);
          result = await runActions("check_synced");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);

          writeIncremental("SYNCHRONIZE", "SELECT 'v4' AS val");
          result = await runActions("quoted_columns");
          expect(result.exitCode).equals(1);
          expect(result.stdout + result.stderr).to.include(
            'Cannot drop columns ["my-id"] as they are part of the unique key',
          );
          result = await runActions("check_synced");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);
        } finally {
          await runActions("teardown_schema");
        }
      },
    );

    // Upstream #2511: the incremental query is staged before the ALTERs, so a query that fails at
    // run time stops the script before the table's schema changes.
    test(
      "a query that fails at run time leaves the table's columns and rows untouched",
      { timeout: 360000 },
      async () => {
        try {
          expect((await runActions("setup_table")).exitCode).equals(0);
          writeDefinition(
            "check_untouched.sqlx",
            columnsAssertion("example_incremental", ["id", "field1"]),
          );
          writeDefinition(
            "check_untouched_rows.sqlx",
            `config { type: "assertion", schema: "${uniqueDataset}" }
SELECT * FROM ${qualified("example_incremental")} WHERE NOT (id = 1 AND field1 = 'old')
UNION ALL
SELECT * FROM ${qualified("example_incremental")} WHERE (SELECT COUNT(*) FROM ${qualified("example_incremental")}) != 1`,
          );
          for (const onSchemaChange of ["EXTEND", "SYNCHRONIZE"]) {
            writeDefinition(
              "example_incremental.sqlx",
              `config { type: "incremental", uniqueKey: ["id"], onSchemaChange: "${onSchemaChange}" }
SELECT 1 AS id, IF(1 = 1, ERROR('query runtime failure'), 'x') AS added_col`,
            );
            let result = await runActions("example_incremental");
            expect(result.exitCode, onSchemaChange).equals(1);
            expect(result.stdout + result.stderr, onSchemaChange).to.include(
              "query runtime failure",
            );
            result = await runActions("check_untouched", "check_untouched_rows");
            expect(result.exitCode, `${onSchemaChange}: ${result.stdout}${result.stderr}`).equals(
              0,
            );
          }
        } finally {
          await runActions("teardown_schema");
        }
      },
    );

    test(
      "insert_overwrite with EXTEND replaces partitions and fills the added column",
      { timeout: 240000 },
      async () => {
        try {
          writeDefinition(
            "setup_table.sqlx",
            `config { type: "operations" }
CREATE SCHEMA IF NOT EXISTS \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}\`;
CREATE OR REPLACE TABLE ${qualified("example_incremental")} PARTITION BY d AS
SELECT DATE '2024-01-01' AS d, 1 AS id, 'old' AS field1`,
          );
          writeDefinition(
            "example_incremental.sqlx",
            `config {
  type: "incremental",
  incrementalStrategy: "insert_overwrite",
  bigquery: { partitionBy: "d" },
  onSchemaChange: "EXTEND"
}
SELECT DATE '2024-01-01' AS d, 2 AS id, 'new' AS field1, 'new2' AS field2`,
          );
          // The replaced partition holds only this run's row, with field2 filled.
          writeDefinition(
            "check_overwrite.sqlx",
            `config { type: "assertion", schema: "${uniqueDataset}", dependencies: ["example_incremental"] }
SELECT * FROM ${qualified("example_incremental")} WHERE id = 1 OR field2 IS NULL`,
          );
          expect((await runActions("setup_table")).exitCode).equals(0);
          const result = await runActions("example_incremental", "check_overwrite");
          expect(result.exitCode, result.stdout + result.stderr).equals(0);
        } finally {
          await runActions("teardown_schema");
        }
      },
    );
  });

  suite("json output", ({ beforeEach, after }) => {
    const uniqueDataset = `sqlanvil_e2e_json_${Math.random().toString(36).substring(7)}`;
    let projectDir: string;

    const runCli = (args: string[]) =>
      getProcessResult(execFile(nodePath, [cliEntryPointPath, "run", projectDir, ...args]));

    const writeDefinition = (name: string, contents: string) => {
      fs.ensureFileSync(path.join(projectDir, "definitions", name));
      fs.writeFileSync(path.join(projectDir, "definitions", name), contents);
    };

    beforeEach("setup test project", async () => {
      projectDir = tmpDirFixture.createNewTmpDir();
      const npmCacheDir = tmpDirFixture.createNewTmpDir();
      const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
      await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "init",
          projectDir,
          DEFAULT_DATABASE,
          DEFAULT_LOCATION,
          "--warehouse",
          "bigquery",
          "--bare",
        ]),
      );
      const workflowSettings = sqlanvil.WorkflowSettings.create(
        loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
      );
      delete workflowSettings.sqlanvilCoreVersion;
      workflowSettings.defaultDataset = uniqueDataset;
      fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
      fs.writeFileSync(
        path.join(projectDir, "package.json"),
        `{ "dependencies": { "@sqlanvil/core": "${version}" } }`,
      );
      await getProcessResult(
        execFile(npmPath, [
          "install",
          "--prefix",
          projectDir,
          "--cache",
          npmCacheDir,
          corePackageTarPath,
        ]),
      );
      writeDefinition("example_table.sqlx", `config { type: "table" }\nSELECT 1 AS id\n`);
      writeDefinition(
        "teardown_schema.sqlx",
        `config { type: "operations" }
DROP SCHEMA IF EXISTS \`\${sqlanvil.projectConfig.defaultDatabase}.\${sqlanvil.projectConfig.defaultSchema}\` CASCADE
`,
      );
    });

    after("drop the test dataset", async () => {
      if (projectDir) {
        await runCli(["--credentials", CREDENTIALS_PATH, "--actions=teardown_schema"]);
      }
    });

    test("run --dry-run --json outputs a RunResult", { timeout: 120000 }, async () => {
      const result = await runCli([
        "--credentials",
        CREDENTIALS_PATH,
        "--dry-run",
        "--json",
        "--actions=example_table",
      ]);

      expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.status).equals(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
      expect(parsed.actions).to.have.lengthOf(1);
      expect(parsed.actions[0].target).deep.equals({
        database: DEFAULT_DATABASE,
        schema: uniqueDataset,
        name: "example_table",
      });
      expect(parsed.actions[0].status).equals(sqlanvil.ActionResult.ExecutionStatus.SUCCESSFUL);
      expect(parsed.actions[0].tasks).to.have.lengthOf(1);
      expect(parsed.actions[0].tasks[0].status).equals(
        sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
      );
      // Dry runs report the statistics of BigQuery's dry-run job (upstream #2433).
      const bigqueryMetadata = parsed.actions[0].tasks[0].metadata.bigquery;
      expect(bigqueryMetadata.totalBytesProcessed).deep.equals({
        low: 0,
        high: 0,
        unsigned: false,
      });
      expect(bigqueryMetadata.referencedTables).deep.equals([]);
      expect(bigqueryMetadata.schemaFields).deep.equals([{ name: "id", primitive: "INTEGER" }]);
    });

    test("run --json executes actions and outputs a RunResult", { timeout: 120000 }, async () => {
      const result = await runCli([
        "--credentials",
        CREDENTIALS_PATH,
        "--json",
        "--actions=example_table",
      ]);

      expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.status).equals(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
      expect(parsed.actions).to.have.lengthOf(1);
      expect(parsed.actions[0].status).equals(sqlanvil.ActionResult.ExecutionStatus.SUCCESSFUL);
      const bigqueryMetadata = parsed.actions[0].tasks[0].metadata?.bigquery;
      expect(bigqueryMetadata?.jobId).to.be.a("string").and.not.equal("");
      // Their contents depend on what BigQuery reports for the statement, so only check they're set.
      expect(bigqueryMetadata.referencedTables).to.be.an("array");
      expect(bigqueryMetadata.schemaFields).to.be.an("array");
    });

    test(
      "run --build-only without --json prints the warehouse state",
      { timeout: 120000 },
      async () => {
        writeDefinition("new_table.sqlx", `config { type: "table" }\nSELECT 1 AS id\n`);
        // Create example_table as a table, then make it a view locally.
        const created = await runCli([
          "--credentials",
          CREDENTIALS_PATH,
          "--actions=example_table",
        ]);
        expect(created.exitCode, created.stderr).equals(0);
        writeDefinition("example_table.sqlx", `config { type: "view" }\nSELECT 1 AS id\n`);

        const result = await runCli([
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--actions=example_table,new_table",
        ]);

        expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
        expect(result.stdout).to.include("2 dataset(s):");
        expect(result.stdout).to.match(
          new RegExp(
            `${uniqueDataset}\\.example_table.*\\[view\\] \\(type: table -> view, last modified: \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC\\)`,
          ),
        );
        expect(result.stdout).to.match(
          new RegExp(`${uniqueDataset}\\.new_table.*\\[table\\] \\(does not exist\\)`),
        );
      },
    );

    // Upstream #2492.
    test(
      "--filter selects actions by tag filter, plus their dependents",
      { timeout: 120000 },
      async () => {
        writeDefinition("both.sqlx", `config { type: "view", tags: ["a", "b"] }\nSELECT 1 AS id`);
        writeDefinition("only_a.sqlx", `config { type: "view", tags: ["a"] }\nSELECT 1 AS id`);
        writeDefinition(
          "a_and_c.sqlx",
          `config { type: "view", tags: ["a", "c"] }\nSELECT 1 AS id`,
        );
        writeDefinition(
          "both_child.sqlx",
          `config { type: "view" }\nSELECT * FROM \${ref("both")}`,
        );
        // Only selected if the filter were read as (tags:a AND tags:b) OR NOT tags:c.
        writeDefinition("untagged.sqlx", `config { type: "view" }\nSELECT 1 AS id`);

        const result = await runCli([
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--json",
          "--filter",
          "tags:a AND tags:b OR NOT tags:c",
          "--include-dependents",
        ]);

        // OR binds tighter: tags:a AND (tags:b OR NOT tags:c).
        expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
        const executionGraph = JSON.parse(result.stdout);
        expect(
          executionGraph.actions
            .map((action: sqlanvil.IExecutionAction) => action.target.name)
            .sort(),
        ).deep.equals(["both", "both_child", "only_a"]);
        expect(executionGraph.runConfig.filter).equals("tags:a AND tags:b OR NOT tags:c");

        // A filter that matches nothing selects nothing, never everything, and isn't an error.
        const emptyResult = await runCli([
          "--credentials",
          CREDENTIALS_PATH,
          "--build-only",
          "--json",
          "--filter",
          "tags:nope",
        ]);
        expect(emptyResult.exitCode, emptyResult.stderr).equals(0);
        expect(JSON.parse(emptyResult.stdout).actions ?? []).deep.equals([]);
      },
    );

    test("run --build-only notes that --dry-run and --run-tests are ignored", async () => {
      const result = await runCli([
        "--credentials",
        CREDENTIALS_PATH,
        "--build-only",
        "--dry-run",
        "--run-tests",
        "--json",
        "--actions=example_table",
      ]);

      expect(result.exitCode, result.stderr).equals(0);
      expect(JSON.parse(result.stdout).actions).to.have.lengthOf(1);
      expect(result.stderr).to.include("--dry-run is ignored because --build-only is set");
      expect(result.stderr).to.include("--run-tests is ignored because --build-only is set");
    });

    test("run --json with no matching actions outputs an empty RunResult", async () => {
      const result = await runCli([
        "--credentials",
        CREDENTIALS_PATH,
        "--json",
        "--actions=nonexistent_action",
      ]);

      expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.status).equals(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
      expect(parsed.actions).deep.equals([]);
    });

    test(
      "run --dry-run --json --run-tests keeps stdout valid JSON when tests pass",
      { timeout: 120000 },
      async () => {
        writeDefinition(
          "passing_test.sqlx",
          `config { type: "test", dataset: "example_table" }\nSELECT 1 AS id\n`,
        );

        const result = await runCli([
          "--credentials",
          CREDENTIALS_PATH,
          "--dry-run",
          "--json",
          "--run-tests",
          "--actions=example_table",
        ]);

        expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
        const parsed = JSON.parse(result.stdout);
        expect(parsed.status).equals(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        expect(parsed.actions).to.have.lengthOf(1);
      },
    );

    test(
      "run --dry-run --json --run-tests writes failed test details to stderr only",
      { timeout: 120000 },
      async () => {
        writeDefinition(
          "failing_test.sqlx",
          `config { type: "test", dataset: "example_table" }\nSELECT 2 AS id\n`,
        );

        const result = await runCli([
          "--credentials",
          CREDENTIALS_PATH,
          "--dry-run",
          "--json",
          "--run-tests",
          "--actions=example_table",
        ]);

        expect(result.exitCode).equals(1);
        expect(result.stdout).equals("");
        expect(result.stderr).to.include("failing_test: failed");
        expect(result.stderr).to.include("Unit tests did not pass; aborting run.");
      },
    );

    test(
      "warns when SET @@dataset_id is used and no location is configured",
      { timeout: 120000 },
      async () => {
        const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
        const workflowSettings = sqlanvil.WorkflowSettings.create(
          loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
        );
        delete workflowSettings.defaultLocation;
        fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
        const credentialsWithoutLocation = path.join(projectDir, ".df-credentials.json");
        const { location, ...rest } = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf8"));
        fs.writeFileSync(credentialsWithoutLocation, JSON.stringify(rest));
        writeDefinition(
          "sets_dataset.sqlx",
          `config { type: "operations" }\nSET @@dataset_id = 'sqlanvil';\nSELECT 1 AS id\n`,
        );

        const result = await runCli([
          "--credentials",
          credentialsWithoutLocation,
          "--dry-run",
          "--actions=sets_dataset",
        ]);

        expect(result.exitCode, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).equals(0);
        expect(result.stderr).to.include(
          "Warning: SET @@dataset_id is used without a configured location.",
        );
        expect(result.stderr, JSON.stringify(result.stderr)).to.include(
          `Affected actions: ${DEFAULT_DATABASE}.${uniqueDataset}.sets_dataset`,
        );
      },
    );
  });
});
