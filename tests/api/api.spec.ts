import { assert, config, expect } from "chai";
import * as fs from "fs-extra";
import Long from "long";
import * as path from "path";
import { anyString, anything, capture, instance, mock, verify, when } from "ts-mockito";

import { Builder, credentials, prune, Runner } from "sa/cli/api";
import { DELETE_TABLE_TASK_TYPE } from "sa/cli/api/commands/target_type";
import { IDbAdapter } from "sa/cli/api/dbadapters";
import { BigQueryDbAdapter } from "sa/cli/api/dbadapters/bigquery";
import { MySqlDbAdapter } from "sa/cli/api/dbadapters/mysql";
import { PostgresDbAdapter } from "sa/cli/api/dbadapters/postgres";
import { dryRunValidationQueryKey } from "sa/cli/api/utils/dry_run_validation";
import { wrapWithCreateSchemaIfNotExists } from "sa/cli/api/utils/query_transforms";
import { sleep, sleepUntil } from "sa/common/promises";
import { equals } from "sa/common/protos";
import { targetAsReadableString } from "sa/core/targets";
import { sqlanvil } from "sa/protos/ts";
import { asPlainObject, cleanSql, suite, test } from "sa/testing";
import { TmpDirFixture } from "sa/testing/fixtures";

config.truncateThreshold = 0;

suite("@sqlanvil/api", () => {
  // c +-> b +-> a
  //       ^
  //       d
  // Made with asciiflow.com
  const TEST_GRAPH: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
    projectConfig: { warehouse: "bigquery" },
    tables: [
      {
        type: "table",
        target: {
          schema: "schema",
          name: "a",
        },
        query: "query",
        dependencyTargets: [{ schema: "schema", name: "b" }],
      },
      {
        type: "table",
        target: {
          schema: "schema",
          name: "b",
        },
        query: "query",
        dependencyTargets: [{ schema: "schema", name: "c" }],
        disabled: true,
      },
      {
        type: "table",
        target: {
          schema: "schema",
          name: "c",
        },
        query: "query",
      },
    ],
    assertions: [
      {
        target: {
          schema: "schema",
          name: "d",
        },
        parentAction: {
          schema: "schema",
          name: "b",
        },
      },
    ],
  });

  const TEST_STATE = sqlanvil.WarehouseState.create({ tables: [] });

  suite("build", () => {
    test("exclude_disabled", () => {
      const builder = new Builder(TEST_GRAPH, { includeDependencies: true }, TEST_STATE);
      const executionGraph = builder.build();

      const actionA = executionGraph.actions.find(
        (n) => targetAsReadableString(n.target) === "schema.a",
      );
      const actionB = executionGraph.actions.find(
        (n) => targetAsReadableString(n.target) === "schema.b",
      );
      const actionC = executionGraph.actions.find(
        (n) => targetAsReadableString(n.target) === "schema.c",
      );

      assert.exists(actionA);
      assert.exists(actionB);
      assert.exists(actionC);

      expect(actionA.tasks.length).greaterThan(0);
      expect(actionB.tasks).deep.equal([]);
      expect(actionC.tasks.length).greaterThan(0);
    });

    test("build_with_errors", () => {
      expect(() => {
        const graphWithErrors: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
          projectConfig: { warehouse: "bigquery" },
          graphErrors: { compilationErrors: [{ message: "Some critical error" }] },
          tables: [{ target: { schema: "schema", name: "a" } }],
        });

        const builder = new Builder(graphWithErrors, {}, TEST_STATE);
        builder.build();
      }).to.throw();
    });

    test("action_types", () => {
      const graph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery" },
        tables: [
          { target: { schema: "schema", name: "a" }, type: "table" },
          {
            target: { schema: "schema", name: "b" },
            type: "incremental",
            where: "test",
          },
          { target: { schema: "schema", name: "c" }, type: "view" },
        ],
        operations: [
          {
            target: { schema: "schema", name: "d" },
            queries: ["create or replace view schema.someview as select 1 as test"],
          },
        ],
        assertions: [{ target: { schema: "schema", name: "e" } }],
      });

      const builder = new Builder(graph, {}, TEST_STATE);
      const executedGraph = builder.build();

      expect(executedGraph.actions.length).greaterThan(0);

      graph.tables.forEach((t: sqlanvil.ITable) => {
        const action = executedGraph.actions.find((item) =>
          equals(sqlanvil.Target, item.target, t.target),
        );
        expect(action).to.include({ type: "table", target: t.target, tableType: t.type });
      });

      graph.operations.forEach((o: sqlanvil.IOperation) => {
        const action = executedGraph.actions.find((item) =>
          equals(sqlanvil.Target, item.target, o.target),
        );
        expect(action).to.include({ type: "operation", target: o.target });
      });

      graph.assertions.forEach((a: sqlanvil.IAssertion) => {
        const action = executedGraph.actions.find((item) =>
          equals(sqlanvil.Target, item.target, a.target),
        );
        expect(action).to.include({ type: "assertion" });
      });
    });

    test("operations carry hasOutput into the execution graph", () => {
      const graph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery" },
        operations: [
          {
            target: { schema: "schema", name: "with_output" },
            queries: ["select 1"],
            hasOutput: true,
          },
          { target: { schema: "schema", name: "without_output" }, queries: ["select 1"] },
        ],
      });

      const executedGraph = new Builder(graph, {}, TEST_STATE).build();

      const byName = (name: string) =>
        executedGraph.actions.find((action) => action.target.name === name);
      expect(byName("with_output").hasOutput).equals(true);
      expect(!!byName("without_output").hasOutput).equals(false);
    });

    test("table_enum_types", () => {
      const graph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery" },
        tables: [
          { target: { schema: "schema", name: "a" }, enumType: sqlanvil.TableType.TABLE },
          {
            target: { schema: "schema", name: "b" },
            enumType: sqlanvil.TableType.INCREMENTAL,
            where: "test",
          },
          { target: { schema: "schema", name: "c" }, enumType: sqlanvil.TableType.VIEW },
        ],
      });

      const builder = new Builder(graph, {}, TEST_STATE);
      const executedGraph = builder.build();

      expect(executedGraph.actions.length).greaterThan(0);

      graph.tables.forEach((t: sqlanvil.ITable) => {
        const action = executedGraph.actions.find((item) =>
          equals(sqlanvil.Target, item.target, t.target),
        );
        expect(action).to.include({
          type: "table",
          target: t.target,
          tableType: sqlanvil.TableType[t.enumType].toLowerCase(),
        });
      });
    });

    test("table_enum_and_str_types_should_match", () => {
      const graph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery" },
        tables: [
          {
            target: { schema: "schema", name: "a" },
            enumType: sqlanvil.TableType.TABLE,
            type: "incremental",
          },
        ],
      });

      expect(() => new Builder(graph, {}, TEST_STATE)).to.throw(
        /Table str type "incremental" and enumType "table" are not equivalent/,
      );
    });

    suite("pre and post ops", () => {
      for (const warehouse of ["bigquery"]) {
        const graph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
          projectConfig: { warehouse: "bigquery" },
          tables: [
            {
              target: { schema: "schema", name: "a" },
              type: "incremental",
              query: "foo",
              incrementalQuery: "incremental foo",
              preOps: ["preOp"],
              incrementalPreOps: ["incremental preOp"],
              postOps: ["postOp"],
              incrementalPostOps: ["incremental postOp"],
            },
          ],
          sqlanvilCoreVersion: "1.4.9",
        });

        test(`${warehouse} when running non incrementally`, () => {
          const action = new Builder(graph, {}, TEST_STATE).build().actions[0];
          expect(action.tasks).eql([
            sqlanvil.ExecutionTask.create({
              type: "statement",
              statement: "preOp;\ncreate or replace table `schema.a` as foo;\npostOp",
            }),
          ]);
        });

        test(`${warehouse} when running incrementally`, () => {
          const action = new Builder(
            graph,
            {},
            sqlanvil.WarehouseState.create({
              tables: [
                {
                  target: graph.tables[0].target,
                  type: sqlanvil.TableMetadata.Type.TABLE,
                  fields: [],
                },
              ],
            }),
          ).build().actions[0];
          expect(action.tasks).eql([
            sqlanvil.ExecutionTask.create({
              type: "statement",
              statement:
                "incremental preOp;\ninsert into `schema.a`\n()\nselect \nfrom (incremental foo\n) as insertions;\nincremental postOp",
            }),
          ]);
        });
      }
    });
  });

  suite("prune", () => {
    //        +-> op_b
    // op_a +-+
    //        +-> op_c
    //
    // op_d +---> tab_a
    const TEST_GRAPH_WITH_TAGS: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
      projectConfig: { warehouse: "bigquery", defaultLocation: "US" },
      operations: [
        {
          target: { schema: "schema", name: "op_a" },
          tags: ["tag1"],
          queries: ["create or replace view schema.someview as select 1 as test"],
        },
        {
          target: { schema: "schema", name: "op_b" },
          dependencyTargets: [{ schema: "schema", name: "op_a" }],
          tags: ["tag2"],
          queries: ["create or replace view schema.someview as select 1 as test"],
        },
        {
          target: { schema: "schema", name: "op_c" },
          dependencyTargets: [{ schema: "schema", name: "op_a" }],
          tags: ["tag3"],
          queries: ["create or replace view schema.someview as select 1 as test"],
        },
        {
          target: { schema: "schema", name: "op_d" },
          tags: ["tag3"],
          queries: ["create or replace view schema.someview as select 1 as test"],
        },
      ],
      tables: [
        {
          target: { schema: "schema", name: "tab_a" },
          dependencyTargets: [{ schema: "schema", name: "op_d" }],
          tags: ["tag1", "tag2"],
        },
      ],
    });

    test("prune actions with --tags (with dependencies)", () => {
      const prunedGraph = prune(TEST_GRAPH_WITH_TAGS, {
        actions: ["op_b", "op_d"],
        tags: ["tag1", "tag2", "tag4"],
        includeDependencies: true,
      });
      const actionNames = [
        ...prunedGraph.tables.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.operations.map((action) => targetAsReadableString(action.target)),
      ];
      expect(actionNames).includes("schema.op_a");
      expect(actionNames).includes("schema.op_b");
      expect(actionNames).not.includes("schema.op_c");
      expect(actionNames).includes("schema.op_d");
      expect(actionNames).includes("schema.tab_a");
    });

    test("prune actions with --tags (with dependents)", () => {
      const prunedGraph = prune(TEST_GRAPH_WITH_TAGS, {
        tags: ["tag2"],
        includeDependents: true,
      });
      const actionNames = [
        ...prunedGraph.tables.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.operations.map((action) => targetAsReadableString(action.target)),
      ];
      expect(actionNames).not.includes("schema.op_a");
      expect(actionNames).includes("schema.op_b");
      expect(actionNames).not.includes("schema.op_c");
      expect(actionNames).not.includes("schema.op_d");
      expect(actionNames).includes("schema.tab_a");
    });

    test("prune actions with dependents", () => {
      const prunedGraph = prune(TEST_GRAPH, {
        actions: ["schema.c"],
        includeDependents: true,
      });
      const actionNames = [
        ...prunedGraph.tables.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.operations.map((action) => targetAsReadableString(action.target)),
      ];
      expect(actionNames).includes("schema.a");
      expect(actionNames).includes("schema.b");
      expect(actionNames).includes("schema.c");
    });

    test("prune actions with --tags but without --actions (without dependencies or dependents)", () => {
      const prunedGraph = prune(TEST_GRAPH_WITH_TAGS, {
        tags: ["tag1", "tag2", "tag4"],
        includeDependencies: false,
        includeDependents: false,
      });
      const actionNames = [
        ...prunedGraph.tables.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.operations.map((action) => targetAsReadableString(action.target)),
      ];
      expect(actionNames).includes("schema.op_a");
      expect(actionNames).includes("schema.op_b");
      expect(actionNames).not.includes("schema.op_c");
      expect(actionNames).not.includes("schema.op_d");
      expect(actionNames).includes("schema.tab_a");
    });

    test("prune actions with --actions with dependencies", () => {
      const prunedGraph = prune(TEST_GRAPH, { actions: ["schema.a"], includeDependencies: true });
      const actionNames = [
        ...prunedGraph.tables.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.operations.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.assertions.map((action) => targetAsReadableString(action.target)),
      ];
      expect(actionNames).includes("schema.a");
      expect(actionNames).includes("schema.b");
    });

    test("prune actions with --actions without dependencies", () => {
      const prunedGraph = prune(TEST_GRAPH, { actions: ["schema.a"], includeDependencies: false });
      const actionNames = [
        ...prunedGraph.tables.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.operations.map((action) => targetAsReadableString(action.target)),
        ...prunedGraph.assertions.map((action) => targetAsReadableString(action.target)),
      ];
      expect(actionNames).includes("schema.a");
      expect(actionNames).not.includes("schema.b");
      expect(actionNames).not.includes("schema.d");
    });
  });

  suite("sql_generating", () => {
    suite("bigquery_incremental", () => {
      const projectConfig = {
        warehouse: "bigquery",
        defaultDatabase: "deeb",
        defaultLocation: "US",
      };
      const incrementalTable = {
        target: {
          schema: "schema",
          name: "incremental",
        },
        type: "incremental",
        query: "select 1 as test",
        where: "true",
      };
      const warehouseState = sqlanvil.WarehouseState.create({
        tables: [
          {
            target: {
              schema: "schema",
              name: "incremental",
            },
            type: sqlanvil.TableMetadata.Type.TABLE,
            fields: [
              {
                name: "existing_field",
              },
            ],
          },
        ],
      });

      test("incremental_mode", () => {
        const graph = sqlanvil.CompiledGraph.create({
          projectConfig,
          tables: [incrementalTable],
        });

        const executionGraph = new Builder(graph, {}, warehouseState).build();

        expect(
          cleanSql(
            executionGraph.actions.filter(
              (n) => targetAsReadableString(n.target) === "schema.incremental",
            )[0].tasks[0].statement,
          ),
        ).equals(
          cleanSql(
            `insert into \`deeb.schema.incremental\` (\`existing_field\`)
            select \`existing_field\` from (
              select * from (select 1 as test) as subquery
              where true
            ) as insertions`,
          ),
        );
      });

      test("full refresh", () => {
        const graph = sqlanvil.CompiledGraph.create({
          projectConfig,
          tables: [incrementalTable],
        });

        const executionGraph = new Builder(graph, { fullRefresh: true }, warehouseState).build();

        expect(
          cleanSql(
            executionGraph.actions.filter(
              (n) => targetAsReadableString(n.target) === "schema.incremental",
            )[0].tasks[0].statement,
          ),
        ).equals(cleanSql("create or replace table `deeb.schema.incremental` as select 1 as test"));
      });

      test("full refresh of a protected dataset", () => {
        const protectedIncrementalTable = {
          ...incrementalTable,
          protected: true,
        };
        const graph = sqlanvil.CompiledGraph.create({
          projectConfig,
          tables: [protectedIncrementalTable],
        });

        const executionGraph = new Builder(graph, { fullRefresh: true }, warehouseState).build();

        expect(
          cleanSql(
            executionGraph.actions.filter(
              (n) => targetAsReadableString(n.target) === "schema.incremental",
            )[0].tasks[0].statement,
          ),
        ).equals(
          cleanSql(
            `insert into \`deeb.schema.incremental\` (\`existing_field\`)
            select \`existing_field\` from (
              select * from (select 1 as test) as subquery
              where true
            ) as insertions`,
          ),
        );
      });
    });

    test("bigquery_materialized", () => {
      const testGraph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery", defaultDatabase: "deeb", defaultLocation: "US" },
        tables: [
          {
            target: {
              schema: "schema",
              name: "materialized",
            },
            type: "view",
            query: "select 1 as test",
            materialized: true,
          },
          {
            target: {
              schema: "schema",
              name: "plain",
            },
            type: "view",
            query: "select 1 as test",
          },
        ],
      });
      const expectedExecutionActions: sqlanvil.IExecutionAction[] = [
        {
          type: "table",
          tableType: "view",
          materialized: true,
          target: {
            schema: "schema",
            name: "materialized",
          },
          tasks: [
            {
              type: "statement",
              statement:
                "create or replace materialized view `deeb.schema.materialized` as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
        {
          type: "table",
          tableType: "view",
          target: {
            schema: "schema",
            name: "plain",
          },
          tasks: [
            {
              type: "statement",
              statement: "create or replace view `deeb.schema.plain` as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
      ];
      const executionGraph = new Builder(testGraph, {}, sqlanvil.WarehouseState.create({})).build();
      expect(asPlainObject(executionGraph.actions)).deep.equals(
        asPlainObject(expectedExecutionActions),
      );
    });

    test("bigquery_partitionby", () => {
      const testGraph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery", defaultDatabase: "deeb", defaultLocation: "US" },
        tables: [
          {
            target: {
              schema: "schema",
              name: "partitionby",
            },
            type: "table",
            query: "select 1 as test",
            bigquery: {
              partitionBy: "DATE(test)",
              clusterBy: [],
            },
          },
          {
            target: {
              schema: "schema",
              name: "plain",
            },
            type: "table",
            query: "select 1 as test",
          },
        ],
      });
      const expectedExecutionActions: sqlanvil.IExecutionAction[] = [
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "partitionby",
          },
          tasks: [
            {
              type: "statement",
              statement:
                "create or replace table `deeb.schema.partitionby` partition by DATE(test) as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "plain",
          },
          tasks: [
            {
              type: "statement",
              statement: "create or replace table `deeb.schema.plain` as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
      ];
      const executionGraph = new Builder(testGraph, {}, sqlanvil.WarehouseState.create({})).build();
      expect(asPlainObject(executionGraph.actions)).deep.equals(
        asPlainObject(expectedExecutionActions),
      );
    });

    test("bigquery_options", () => {
      const testGraph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery", defaultDatabase: "deeb", defaultLocation: "US" },
        tables: [
          {
            target: {
              schema: "schema",
              name: "partitionby",
            },
            type: "table",
            query: "select 1 as test",
            bigquery: {
              partitionBy: "DATE(test)",
              clusterBy: [],
              partitionExpirationDays: 1,
              requirePartitionFilter: true,
            },
          },
          {
            target: {
              schema: "schema",
              name: "plain",
            },
            type: "table",
            query: "select 1 as test",
          },
        ],
      });
      const expectedExecutionActions: sqlanvil.IExecutionAction[] = [
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "partitionby",
          },
          tasks: [
            {
              type: "statement",
              statement:
                "create or replace table `deeb.schema.partitionby` partition by DATE(test) OPTIONS(partition_expiration_days=1,require_partition_filter=true)as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "plain",
          },
          tasks: [
            {
              type: "statement",
              statement: "create or replace table `deeb.schema.plain` as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
      ];
      const executionGraph = new Builder(testGraph, {}, sqlanvil.WarehouseState.create({})).build();
      expect(asPlainObject(executionGraph.actions)).deep.equals(
        asPlainObject(expectedExecutionActions),
      );
    });

    test("bigquery_clusterby", () => {
      const testGraph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery", defaultDatabase: "deeb", defaultLocation: "US" },
        tables: [
          {
            target: {
              schema: "schema",
              name: "partitionby",
            },
            type: "table",
            query: "select 1 as test",
            bigquery: {
              partitionBy: "DATE(test)",
              clusterBy: ["name", "revenue"],
            },
          },
          {
            target: {
              schema: "schema",
              name: "plain",
            },
            type: "table",
            query: "select 1 as test",
          },
        ],
      });
      const expectedExecutionActions: sqlanvil.IExecutionAction[] = [
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "partitionby",
          },
          tasks: [
            {
              type: "statement",
              statement:
                "create or replace table `deeb.schema.partitionby` partition by DATE(test) cluster by name, revenue as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "plain",
          },
          tasks: [
            {
              type: "statement",
              statement: "create or replace table `deeb.schema.plain` as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
      ];
      const executionGraph = new Builder(testGraph, {}, sqlanvil.WarehouseState.create({})).build();
      expect(asPlainObject(executionGraph.actions)).deep.equals(
        asPlainObject(expectedExecutionActions),
      );
    });

    test("bigquery_additional_options", () => {
      const testGraph: sqlanvil.ICompiledGraph = sqlanvil.CompiledGraph.create({
        projectConfig: { warehouse: "bigquery", defaultDatabase: "deeb", defaultLocation: "US" },
        tables: [
          {
            target: {
              schema: "schema",
              name: "additional_options",
            },
            type: "table",
            query: "select 1 as test",
            bigquery: {
              additionalOptions: {
                partition_expiration_days: "1",
                require_partition_filter: "true",
                friendly_name: '"friendlyName"',
              },
            },
          },
          {
            target: {
              schema: "schema",
              name: "plain",
            },
            type: "table",
            query: "select 1 as test",
          },
        ],
      });
      const expectedExecutionActions: sqlanvil.IExecutionAction[] = [
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "additional_options",
          },
          tasks: [
            {
              type: "statement",
              statement:
                'create or replace table `deeb.schema.additional_options` OPTIONS(partition_expiration_days=1,require_partition_filter=true,friendly_name="friendlyName")as select 1 as test',
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
        {
          type: "table",
          tableType: "table",
          target: {
            schema: "schema",
            name: "plain",
          },
          tasks: [
            {
              type: "statement",
              statement: "create or replace table `deeb.schema.plain` as select 1 as test",
            },
          ],
          dependencyTargets: [],
          hermeticity: sqlanvil.ActionHermeticity.HERMETIC,
        },
      ];
      const executionGraph = new Builder(testGraph, {}, sqlanvil.WarehouseState.create({})).build();
      expect(asPlainObject(executionGraph.actions)).deep.equals(
        asPlainObject(expectedExecutionActions),
      );
    });
  });

  suite("credentials_config", ({ afterEach }) => {
    const tmpDirFixture = new TmpDirFixture(afterEach);

    test("bigquery blank credentials file", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const credentialsPath = path.join(projectDir, "credentials.json");
      fs.writeFileSync(credentialsPath, "");
      expect(() => credentials.read(credentialsPath)).to.throw(
        /Error reading credentials file: Unexpected end of JSON input/,
      );
    });

    test("bigquery empty credentials file", () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const credentialsPath = path.join(projectDir, "credentials.json");
      fs.writeFileSync(credentialsPath, "{}");
      expect(() => credentials.read(credentialsPath)).to.throw(
        /Error reading credentials file: the projectId field is required/,
      );
    });
  });

  suite("run", () => {
    const RUN_TEST_GRAPH: sqlanvil.IExecutionGraph = sqlanvil.ExecutionGraph.create({
      projectConfig: {
        warehouse: "bigquery",
        defaultSchema: "foo",
        assertionSchema: "bar",
        defaultDatabase: "database",
        defaultLocation: "US",
      },
      runConfig: {
        fullRefresh: true,
      },
      warehouseState: {
        tables: [
          {
            type: sqlanvil.TableMetadata.Type.TABLE,
            target: {
              schema: "schema1",
              name: "target1",
            },
          },
        ],
      },
      actions: [
        {
          tasks: [
            {
              type: "executionTaskType",
              statement: "SELECT foo FROM bar",
            },
            {
              type: "executionTaskType",
              statement: "SELECT 42",
            },
          ],
          type: "table",
          target: {
            schema: "schema1",
            name: "target1",
          },
          tableType: "someTableType",
          dependencyTargets: [],
        },
        {
          tasks: [
            {
              type: "executionTaskType2",
              statement: "SELECT bar FROM baz",
            },
          ],
          type: "assertion",
          target: {
            database: "database2",
            schema: "schema2",
            name: "target2",
          },
          tableType: "someTableType",
          dependencyTargets: [
            {
              schema: "schema1",
              name: "target1",
            },
          ],
        },
      ],
    });

    const EXPECTED_RUN_RESULT = sqlanvil.RunResult.create({
      status: sqlanvil.RunResult.ExecutionStatus.FAILED,
      actions: [
        {
          target: RUN_TEST_GRAPH.actions[0].target,

          tasks: [
            {
              status: sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
              compiledSql: "SELECT foo FROM bar",
              metadata: {
                bigquery: {
                  jobId: "abc",
                  totalBytesBilled: Long.fromNumber(0),
                  totalBytesProcessed: Long.fromNumber(0),
                },
              },
            },
            {
              status: sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
              compiledSql: "SELECT 42",
              metadata: {},
            },
          ],
          status: sqlanvil.ActionResult.ExecutionStatus.SUCCESSFUL,
        },
        {
          target: RUN_TEST_GRAPH.actions[1].target,
          tasks: [
            {
              status: sqlanvil.TaskResult.ExecutionStatus.FAILED,
              compiledSql: "SELECT bar FROM baz",
              metadata: {},
              errorMessage: "bigquery error: bad statement",
            },
          ],
          status: sqlanvil.ActionResult.ExecutionStatus.FAILED,
        },
      ],
    });

    test("execute", async () => {
      const mockedDbAdapter = mock(BigQueryDbAdapter);
      when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
      when(
        mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
      ).thenResolve({
        rows: [],
        metadata: {
          bigquery: {
            jobId: "abc",
            totalBytesBilled: Long.fromNumber(0),
            totalBytesProcessed: Long.fromNumber(0),
          },
        },
      });
      when(
        mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
      ).thenResolve({
        rows: [],
        metadata: {},
      });
      when(
        mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[1].tasks[0].statement, anything()),
      ).thenReject(new Error("bad statement"));

      const mockDbAdapterInstance = instance(mockedDbAdapter);
      mockDbAdapterInstance.withClientLock = async (callback) =>
        await callback(mockDbAdapterInstance);

      const runner = new Runner(mockDbAdapterInstance, RUN_TEST_GRAPH);

      expect(
        sqlanvil.RunResult.create(cleanTiming(await runner.execute().result())).toJSON(),
      ).to.deep.equal(EXPECTED_RUN_RESULT.toJSON());
    });

    test("execute passes projectConfig.defaultLocation to BigQuery jobs, including the ones creating datasets", async () => {
      const graph = sqlanvil.ExecutionGraph.create({
        projectConfig: {
          warehouse: "bigquery",
          defaultDatabase: "db",
          defaultLocation: "europe-west1",
        },
        runConfig: {},
        warehouseState: {},
        actions: [
          {
            tasks: [{ type: "statement", statement: "SELECT 1" }],
            type: "table",
            target: { database: "db", schema: "s", name: "t" },
            tableType: "table",
            dependencyTargets: [],
          },
        ],
      });
      const mockedDbAdapter = mock(BigQueryDbAdapter);
      when(mockedDbAdapter.schemas(anyString())).thenResolve([]);
      when(mockedDbAdapter.execute(anyString(), anything())).thenResolve({
        rows: [],
        metadata: {},
      });

      const mockDbAdapterInstance = instance(mockedDbAdapter);
      mockDbAdapterInstance.withClientLock = async (callback) =>
        await callback(mockDbAdapterInstance);

      await new Runner(mockDbAdapterInstance, graph).execute().result();

      const [statement, options] = capture(mockedDbAdapter.execute).last();
      expect(statement).to.equal(wrapWithCreateSchemaIfNotExists("db", "s", "SELECT 1"));
      expect(options.bigquery?.location).to.equal("europe-west1");
    });

    test("stop and then resume", async () => {
      let firstQueryInProgress = false;
      let stopWasCalled = false;

      const mockedDbAdapter = mock(BigQueryDbAdapter);
      when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
      when(
        mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
      ).thenCall(async () => {
        firstQueryInProgress = true;
        await sleepUntil(() => stopWasCalled);
        return {
          rows: [],
          metadata: {
            bigquery: {
              jobId: "abc",
              totalBytesBilled: Long.fromNumber(0),
              totalBytesProcessed: Long.fromNumber(0),
            },
          },
        };
      });
      when(
        mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
      ).thenResolve({
        rows: [],
        metadata: {},
      });
      when(
        mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[1].tasks[0].statement, anything()),
      ).thenReject(new Error("bad statement"));

      const mockDbAdapterInstance = instance(mockedDbAdapter);
      mockDbAdapterInstance.withClientLock = async (callback) =>
        await callback(mockDbAdapterInstance);

      let runner = new Runner(mockDbAdapterInstance, RUN_TEST_GRAPH);
      runner.execute();
      await sleepUntil(() => firstQueryInProgress);
      runner.stop();
      stopWasCalled = true;
      const result = cleanTiming(await runner.result());

      expect(sqlanvil.RunResult.create(result).toJSON()).to.deep.equal(
        sqlanvil.RunResult.create({
          status: sqlanvil.RunResult.ExecutionStatus.RUNNING,
          actions: [
            {
              target: EXPECTED_RUN_RESULT.actions[0].target,
              status: sqlanvil.ActionResult.ExecutionStatus.RUNNING,
              tasks: [EXPECTED_RUN_RESULT.actions[0].tasks[0]],
            },
          ],
        }).toJSON(),
      );

      runner = new Runner(mockDbAdapterInstance, RUN_TEST_GRAPH, undefined, result);

      expect(
        sqlanvil.RunResult.create(cleanTiming(await runner.execute().result())).toJSON(),
      ).to.deep.equal(EXPECTED_RUN_RESULT.toJSON());
    });

    suite("execute with retry", () => {
      test("should fail when execution fails too many times for the retry setting", async () => {
        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const NEW_TEST_GRAPH = RUN_TEST_GRAPH;
        when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
        when(
          mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
        ).thenResolve({
          rows: [],
          metadata: {
            bigquery: {
              jobId: "abc",
              totalBytesBilled: Long.fromNumber(0),
              totalBytesProcessed: Long.fromNumber(0),
            },
          },
        });
        when(
          mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
        ).thenResolve({
          rows: [],
          metadata: {},
        });
        when(mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[1].tasks[0].statement, anything()))
          .thenReject(new Error("bad statement"))
          .thenReject(new Error("bad statement"))
          .thenResolve({ rows: [], metadata: {} });

        const mockDbAdapterInstance = instance(mockedDbAdapter);
        mockDbAdapterInstance.withClientLock = async (callback) =>
          await callback(mockDbAdapterInstance);

        const runner = new Runner(mockDbAdapterInstance, NEW_TEST_GRAPH, {
          bigquery: { actionRetryLimit: 1 },
        });

        expect(
          sqlanvil.RunResult.create(cleanTiming(await runner.execute().result())).toJSON(),
        ).to.deep.equal(EXPECTED_RUN_RESULT.toJSON());
      });

      test("should pass when execution fails initially, then passes with the number of allowed retries", async () => {
        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const NEW_TEST_GRAPH = RUN_TEST_GRAPH;
        when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
        when(
          mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
        ).thenResolve({
          rows: [],
          metadata: {
            bigquery: {
              jobId: "abc",
              totalBytesBilled: Long.fromNumber(0),
              totalBytesProcessed: Long.fromNumber(0),
            },
          },
        });
        when(
          mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
        ).thenResolve({
          rows: [],
          metadata: {},
        });
        when(mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[1].tasks[0].statement, anything()))
          .thenReject(new Error("bad statement"))
          .thenReject(new Error("bad statement"))
          .thenResolve({ rows: [], metadata: {} });

        const mockDbAdapterInstance = instance(mockedDbAdapter);
        mockDbAdapterInstance.withClientLock = async (callback) =>
          await callback(mockDbAdapterInstance);

        const runner = new Runner(mockDbAdapterInstance, NEW_TEST_GRAPH, {
          bigquery: { actionRetryLimit: 2 },
        });

        expect(
          sqlanvil.RunResult.create(cleanTiming(await runner.execute().result())).toJSON(),
        ).to.deep.equal(
          sqlanvil.RunResult.create({
            status: sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL,
            actions: [
              EXPECTED_RUN_RESULT.actions[0],
              {
                target: NEW_TEST_GRAPH.actions[1].target,
                tasks: [
                  {
                    status: sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
                    compiledSql: "SELECT bar FROM baz",
                    metadata: {},
                  },
                ],
                status: sqlanvil.ActionResult.ExecutionStatus.SUCCESSFUL,
              },
            ],
          }).toJSON(),
        );
      });

      test("should not retry when the task is an operation", async () => {
        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const NEW_TEST_GRAPH_WITH_OPERATION = RUN_TEST_GRAPH;
        NEW_TEST_GRAPH_WITH_OPERATION.actions[1].tasks[0].type = "operation";

        when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
        when(
          mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
        ).thenResolve({
          rows: [],
          metadata: {
            bigquery: {
              jobId: "abc",
              totalBytesBilled: Long.fromNumber(0),
              totalBytesProcessed: Long.fromNumber(0),
            },
          },
        });
        when(
          mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
        ).thenResolve({
          rows: [],
          metadata: {},
        });
        when(
          mockedDbAdapter.execute(
            NEW_TEST_GRAPH_WITH_OPERATION.actions[1].tasks[0].statement,
            anything(),
          ),
        )
          .thenReject(new Error("bad statement"))
          .thenReject(new Error("bad statement"))
          .thenResolve({ rows: [], metadata: {} });

        const mockDbAdapterInstance = instance(mockedDbAdapter);
        mockDbAdapterInstance.withClientLock = async (callback) =>
          await callback(mockDbAdapterInstance);

        const runner = new Runner(mockDbAdapterInstance, NEW_TEST_GRAPH_WITH_OPERATION, {
          bigquery: { actionRetryLimit: 3 },
        });

        expect(
          sqlanvil.RunResult.create(cleanTiming(await runner.execute().result())).toJSON(),
        ).to.deep.equal(EXPECTED_RUN_RESULT.toJSON());
      });
    });

    test("execute_with_cancel", async () => {
      const CANCEL_TEST_GRAPH: sqlanvil.IExecutionGraph = sqlanvil.ExecutionGraph.create({
        projectConfig: {
          warehouse: "bigquery",
          defaultSchema: "foo",
          assertionSchema: "bar",
          defaultLocation: "US",
        },
        warehouseState: {
          tables: [],
        },
        actions: [
          {
            tasks: [
              {
                type: "statement",
                statement: "some statement",
              },
            ],
            type: "table",
            target: {
              schema: "schema1",
              name: "target1",
            },
            tableType: "table",
            dependencyTargets: [],
          },
        ],
      });

      let wasCancelled = false;
      const mockDbAdapter = {
        execute: (_, { onCancel }) =>
          new Promise((__, reject) => {
            onCancel(() => {
              wasCancelled = true;
              reject(new Error("Run cancelled"));
            });
          }),
        withClientLock: (callback) => callback(mockDbAdapter),
        schemas: (_) => Promise.resolve([]),
        createSchema: (_, __) => Promise.resolve(),
        table: (_) => undefined,
      } as IDbAdapter;

      const runner = new Runner(mockDbAdapter, CANCEL_TEST_GRAPH);
      const execution = runner.execute().result();
      // We want to await the return promise before we actually call cancel.
      // Waiting a short (10ms) time before calling cancel accomplishes this.
      await sleep(10);
      runner.cancel();
      const result = await execution;
      expect(wasCancelled).equals(true);
      // Cancelling a run doesn't actually throw at the top level.
      // The action should fail, and have an appropriate error message.
      expect(result.actions[0].tasks[0].status).equal(
        sqlanvil.TaskResult.ExecutionStatus.CANCELLED,
      );
      expect(result.actions[0].tasks[0].errorMessage).to.match(/cancelled/);
    });

    suite("execute with bigquery labels", () => {
      test("should pass labels to executeTask", async () => {
        const executionOptions: Array<{ bigquery?: any }> = [];

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const NEW_TEST_GRAPH = RUN_TEST_GRAPH;
        when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
        when(
          mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
        ).thenCall((statement: string, options: any) => {
          executionOptions.push(options);
          return Promise.resolve({
            rows: [],
            metadata: {
              bigquery: {
                jobId: "abc",
                totalBytesBilled: Long.fromNumber(0),
                totalBytesProcessed: Long.fromNumber(0),
              },
            },
          });
        });
        when(
          mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
        ).thenCall((statement: string, options: any) => {
          executionOptions.push(options);
          return Promise.resolve({ rows: [], metadata: {} });
        });
        when(
          mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[1].tasks[0].statement, anything()),
        ).thenCall((statement: string, options: any) => {
          executionOptions.push(options);
          return Promise.resolve({ rows: [], metadata: {} });
        });

        const mockDbAdapterInstance = instance(mockedDbAdapter);
        mockDbAdapterInstance.withClientLock = async (callback) =>
          await callback(mockDbAdapterInstance);

        const labels = { env: "testing", team: "sqlanvil" };
        const runner = new Runner(mockDbAdapterInstance, NEW_TEST_GRAPH, {
          bigquery: { labels },
        });

        const result = await runner.execute().result();
        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);

        // Verify that execute was called at least 3 times (for both tasks in first action and assertion)
        expect(executionOptions.length).to.equal(3);

        // Verify that at least some calls included labels in the options
        const callsWithLabels = executionOptions.filter(
          (opts) =>
            opts?.bigquery?.labels &&
            opts.bigquery.labels.env === "testing" &&
            opts.bigquery.labels.team === "sqlanvil",
        );
        expect(callsWithLabels.length).to.equal(
          3,
          "Expected 3 execute calls to include the labels in options",
        );
      });

      test("should merge global and action-level labels", async () => {
        const executionOptions: Array<{ bigquery?: any }> = [];

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const NEW_TEST_GRAPH = RUN_TEST_GRAPH;
        // Set action-level labels on the first action
        NEW_TEST_GRAPH.actions[0].actionDescriptor = {
          bigqueryLabels: { action_level: "specific_value" },
        };

        when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
        when(
          mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[0].tasks[0].statement, anything()),
        ).thenCall((statement: string, options: any) => {
          executionOptions.push(options);
          return Promise.resolve({
            rows: [],
            metadata: {
              bigquery: {
                jobId: "abc",
                totalBytesBilled: Long.fromNumber(0),
                totalBytesProcessed: Long.fromNumber(0),
              },
            },
          });
        });
        when(
          mockedDbAdapter.execute(RUN_TEST_GRAPH.actions[0].tasks[1].statement, anything()),
        ).thenCall((statement: string, options: any) => {
          executionOptions.push(options);
          return Promise.resolve({ rows: [], metadata: {} });
        });
        when(
          mockedDbAdapter.execute(NEW_TEST_GRAPH.actions[1].tasks[0].statement, anything()),
        ).thenCall((statement: string, options: any) => {
          executionOptions.push(options);
          return Promise.resolve({ rows: [], metadata: {} });
        });

        const mockDbAdapterInstance = instance(mockedDbAdapter);
        mockDbAdapterInstance.withClientLock = async (callback) =>
          await callback(mockDbAdapterInstance);

        const globalLabels = { env: "testing", team: "sqlanvil" };
        const runner = new Runner(mockDbAdapterInstance, NEW_TEST_GRAPH, {
          bigquery: { labels: globalLabels },
        });

        const result = await runner.execute().result();
        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);

        // Verify that execute was called 3 times
        expect(executionOptions.length).to.equal(3);

        // For the first two calls (action with both task types), verify merged labels
        const firstActionCalls = executionOptions.slice(0, 2);
        firstActionCalls.forEach((opts, index) => {
          expect(opts?.bigquery?.labels).to.not.equal(undefined);
          // Should have global labels
          expect(opts.bigquery.labels.env).to.equal(
            "testing",
            `Call ${index} should have global label 'env'`,
          );
          expect(opts.bigquery.labels.team).to.equal(
            "sqlanvil",
            `Call ${index} should have global label 'team'`,
          );
          // Should have action-level label
          expect(opts.bigquery.labels.action_level).to.equal(
            "specific_value",
            `Call ${index} should have action-level label 'action_level'`,
          );
        });

        // For the second action (assertion), verify only global labels (no action-level labels)
        const assertionCall = executionOptions[2];
        expect(assertionCall?.bigquery?.labels).to.not.equal(undefined);
        expect(assertionCall.bigquery.labels.env).to.equal("testing");
        expect(assertionCall.bigquery.labels.team).to.equal("sqlanvil");
        // This action doesn't have action-level labels
        expect(assertionCall.bigquery.labels.action_level).to.equal(undefined);
      });
    });

    test("continues after setMetadata fails", async () => {
      const METADATA_TEST_GRAPH: sqlanvil.IExecutionGraph = sqlanvil.ExecutionGraph.create({
        projectConfig: {
          warehouse: "bigquery",
          defaultSchema: "foo",
          assertionSchema: "bar",
          defaultLocation: "US",
        },
        warehouseState: {
          tables: [],
        },
        actions: [
          {
            tasks: [
              {
                type: "statement",
                statement: "some statement",
              },
            ],
            type: "table",
            target: {
              schema: "schema1",
              name: "target1",
            },
            actionDescriptor: {
              description: "desc",
            },
            tableType: "table",
            dependencyTargets: [],
          },
        ],
      });
      const mockedDbAdapter = mock(BigQueryDbAdapter);
      when(mockedDbAdapter.schemas(anything())).thenResolve(["schema1", "schema2"]);
      when(mockedDbAdapter.execute(anything(), anything())).thenResolve({
        rows: [],
        metadata: {},
      });
      when(mockedDbAdapter.setMetadata(anything())).thenReject(
        new Error("Error during setMetadata"),
      );

      const mockDbAdapterInstance = instance(mockedDbAdapter);
      mockDbAdapterInstance.withClientLock = async (callback) =>
        await callback(mockDbAdapterInstance);

      const runner = new Runner(mockDbAdapterInstance, METADATA_TEST_GRAPH);

      expect(
        sqlanvil.RunResult.create(cleanTiming(await runner.execute().result())).toJSON(),
      ).to.deep.equal({
        actions: [
          {
            status: "FAILED",
            target: {
              name: "target1",
              schema: "schema1",
            },
            tasks: [
              {
                compiledSql: "some statement",
                errorMessage: "Error setting metadata: Error during setMetadata",
                metadata: {},
                status: "FAILED",
              },
            ],
          },
        ],
        status: "FAILED",
      });
    });

    suite("target type reconciliation on Postgres and Supabase", () => {
      // Upstream #2585, extended to Postgres: the runner reads the target right before the
      // action and drops a conflicting table, view or materialized view first.
      const target = { database: "db", schema: "sch", name: "model" };
      const graphFor = (warehouse: string) =>
        sqlanvil.ExecutionGraph.create({
          projectConfig: { warehouse, defaultDatabase: "db", defaultSchema: "sch" },
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                { type: "statement", statement: 'create table "db"."sch"."model" as select 1' },
              ],
              dependencyTargets: [],
            },
          ],
        });
      const adapterWith = (
        mocked: PostgresDbAdapter | MySqlDbAdapter,
        existingType: sqlanvil.TableMetadata.Type | undefined,
        callOrder: string[],
      ) => {
        when(mocked.schemas(anything())).thenResolve(["sch"]);
        when(mocked.table(anything())).thenCall(async () => {
          callOrder.push("table");
          return existingType === undefined
            ? null
            : sqlanvil.TableMetadata.create({ target, type: existingType });
        });
        when(mocked.deleteTable(anything())).thenCall(async () => {
          callOrder.push("deleteTable");
        });
        when(mocked.execute(anything(), anything())).thenCall(async () => {
          callOrder.push("execute");
          return { rows: [], metadata: {} };
        });
        const adapter = instance(mocked);
        adapter.withClientLock = async (callback) => await callback(adapter);
        return adapter;
      };

      for (const warehouse of ["postgres", "supabase"]) {
        test(`${warehouse}: drops a conflicting materialized view before the SQL and logs delete_table`, async () => {
          const callOrder: string[] = [];
          const adapter = adapterWith(
            mock(PostgresDbAdapter),
            sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
            callOrder,
          );

          const result = await new Runner(adapter, graphFor(warehouse)).execute().result();

          expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
          expect(callOrder).to.deep.equal(["table", "deleteTable", "execute"]);
          expect(result.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
          expect(result.actions[0].tasks[0].message).to.equal(
            "Deleted existing materialized view db.sch.model to create table.",
          );
        });
      }

      test("postgres: an existing table of the same type is kept", async () => {
        const callOrder: string[] = [];
        const adapter = adapterWith(
          mock(PostgresDbAdapter),
          sqlanvil.TableMetadata.Type.TABLE,
          callOrder,
        );

        const result = await new Runner(adapter, graphFor("postgres")).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        expect(callOrder).to.deep.equal(["table", "execute"]);
      });

      test("postgres: a foreign table at the target fails the action and deletes nothing", async () => {
        const callOrder: string[] = [];
        const adapter = adapterWith(
          mock(PostgresDbAdapter),
          sqlanvil.TableMetadata.Type.EXTERNAL,
          callOrder,
        );

        const result = await new Runner(adapter, graphFor("postgres")).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        expect(callOrder).to.deep.equal(["table"]);
        expect(result.actions[0].tasks[0].errorMessage).to.equal(
          'Cannot create table "db.sch.model": foreign table with this name already exists, ' +
            "and SQLAnvil does not replace objects of this type. Nothing was deleted.",
        );
      });

      test("mysql: keeps dropping conflicting objects in its own SQL (no live lookup)", async () => {
        const callOrder: string[] = [];
        const adapter = adapterWith(
          mock(MySqlDbAdapter),
          sqlanvil.TableMetadata.Type.VIEW,
          callOrder,
        );

        const result = await new Runner(adapter, graphFor("mysql")).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        expect(callOrder).to.deep.equal(["execute"]);
      });
    });

    suite("target type reconciliation via BigQuery API", () => {
      // Our Runner runs an action's tasks inside withClientLock, which a mock doesn't call.
      const lockedInstance = (mocked: BigQueryDbAdapter) => {
        const adapter = instance(mocked);
        adapter.withClientLock = async (callback) => await callback(adapter);
        return adapter;
      };

      const baseProjectConfig: sqlanvil.IProjectConfig = {
        warehouse: "bigquery",
        defaultDatabase: "proj",
        defaultSchema: "ds",
        defaultLocation: "US",
      };

      test("deletes conflicting object via API before running SQL and logs delete_table step", async () => {
        const target = { database: "proj", schema: "ds", name: "model" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.model` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const callOrder: string[] = [];
        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenCall(async () => {
          callOrder.push("table");
          return sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
            bigquery: { rawType: "MATERIALIZED_VIEW" },
          });
        });
        when(mockedDbAdapter.deleteTable(anything())).thenCall(async () => {
          callOrder.push("deleteTable");
        });
        when(mockedDbAdapter.execute(anything(), anything())).thenCall(async () => {
          callOrder.push("execute");
          return { rows: [], metadata: {} };
        });

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        expect(callOrder).to.deep.equal(["table", "deleteTable", "execute"]);
        expect(result.actions[0].tasks.length).to.equal(2);
        expect(result.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
        expect(result.actions[0].tasks[0].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
        );
        expect(result.actions[0].tasks[0].message).to.equal(
          "Deleted existing materialized view proj.ds.model to create table.",
        );
        expect(result.actions[0].tasks[1].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
        );
        expect(result.actions[0].tasks[1].compiledSql).to.equal(
          "create or replace table `proj.ds.model` as select 1",
        );
      });

      test("does not delete when existing object has the same type (MV -> MV)", async () => {
        const target = { database: "proj", schema: "ds", name: "my_mv" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "view",
              materialized: true,
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace materialized view `proj.ds.my_mv` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
            bigquery: { rawType: "MATERIALIZED_VIEW" },
          }),
        );
        when(mockedDbAdapter.execute(anything(), anything())).thenResolve({
          rows: [],
          metadata: {},
        });

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        expect(result.actions[0].tasks.length).to.equal(1);
      });

      test("fails loudly without deleting or running SQL for unsupported existing types and skips dependents", async () => {
        const target = { database: "proj", schema: "ds", name: "ext_model" };
        const downstreamTarget = { database: "proj", schema: "ds", name: "downstream" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.ext_model` as select 1",
                },
              ],
              dependencyTargets: [],
            },
            {
              type: "table",
              tableType: "table",
              target: downstreamTarget,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.downstream` as select 1",
                },
              ],
              dependencyTargets: [target],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.EXTERNAL,
            bigquery: { rawType: "EXTERNAL" },
          }),
        );

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        verify(mockedDbAdapter.execute(anything(), anything())).never();
        expect(result.actions[0].status).to.equal(sqlanvil.ActionResult.ExecutionStatus.FAILED);
        expect(result.actions[0].tasks.length).to.equal(1);
        expect(result.actions[0].tasks[0].type).to.equal(undefined);
        expect(result.actions[0].tasks[0].errorMessage).to.include("proj.ds.ext_model");
        expect(result.actions[0].tasks[0].errorMessage).to.include("external table");
        expect(result.actions[0].tasks[0].errorMessage).to.include("Nothing was deleted.");
        expect(result.actions[1].status).to.equal(sqlanvil.ActionResult.ExecutionStatus.SKIPPED);
      });

      test("fails without deleting when AoT incremental plan became stale mid-run", async () => {
        const target = { database: "proj", schema: "ds", name: "inc_model" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: {
            tables: [
              {
                target,
                type: sqlanvil.TableMetadata.Type.TABLE,
              },
            ],
          },
          actions: [
            {
              type: "table",
              tableType: "incremental",
              target,
              tasks: [{ type: "statement", statement: "insert into `proj.ds.inc_model` select 1" }],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        // Object changed from TABLE (at build time) to VIEW (at execution time).
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.VIEW,
            bigquery: { rawType: "VIEW" },
          }),
        );

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        verify(mockedDbAdapter.execute(anything(), anything())).never();
        expect(result.actions[0].tasks[0].errorMessage).to.include("out of date");
        expect(result.actions[0].tasks[0].errorMessage).to.include("Nothing was deleted.");
      });

      test("dry-run never deletes, logs would-delete step, and validates via validation query keeping DDL in compiledSql", async () => {
        const target = { database: "proj", schema: "ds", name: "model" };
        const ddl = "create or replace table `proj.ds.model` as select 1 as a";
        const validationSql = "select 1 as a";
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [{ type: "statement", statement: ddl }],
              dependencyTargets: [],
            },
          ],
        });

        const executedQueries: string[] = [];
        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
            bigquery: { rawType: "MATERIALIZED_VIEW" },
          }),
        );
        when(mockedDbAdapter.execute(anything(), anything())).thenCall(async (sql: string) => {
          executedQueries.push(sql);
          return {
            rows: [],
            metadata: {
              bigquery: {
                jobId: "dry-job-1",
                totalBytesProcessed: Long.fromNumber(1024),
                totalBytesBilled: Long.fromNumber(0),
              },
            },
          };
        });

        const validationQueries = new Map([[dryRunValidationQueryKey(target), validationSql]]);
        const result = await new Runner(lockedInstance(mockedDbAdapter), graph, {
          bigquery: { dryRun: true },
          dryRunValidationQueries: validationQueries,
        })
          .execute()
          .result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        expect(executedQueries).to.deep.equal([validationSql]);
        expect(result.actions[0].tasks.length).to.equal(2);
        expect(result.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
        expect(result.actions[0].tasks[0].message).to.include(
          "Would delete existing materialized view",
        );
        expect(result.actions[0].tasks[1].compiledSql).to.equal(ddl);
        expect(result.actions[0].tasks[1].metadata?.bigquery?.jobId).to.equal("dry-job-1");
      });

      test("dry-run still fails loudly for unsupported existing types", async () => {
        const target = { database: "proj", schema: "ds", name: "snap" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.snap` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.SNAPSHOT,
            bigquery: { rawType: "SNAPSHOT" },
          }),
        );

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph, {
          bigquery: { dryRun: true },
        })
          .execute()
          .result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        verify(mockedDbAdapter.execute(anything(), anything())).never();
        expect(result.actions[0].tasks[0].errorMessage).to.include("table snapshot");
      });

      test("does not skip SQL task when resuming after delete_table step", async () => {
        const target = { database: "proj", schema: "ds", name: "resumed_model" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.resumed_model` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const runner = new Runner(lockedInstance(mockedDbAdapter), graph);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.VIEW,
          }),
        );
        when(mockedDbAdapter.deleteTable(anything())).thenCall(async () => {
          runner.stop();
        });
        when(mockedDbAdapter.execute(anything(), anything())).thenResolve({
          rows: [],
          metadata: {},
        });

        const stoppedResult = await runner.execute().result();
        expect(stoppedResult.actions[0].tasks.length).to.equal(1);
        expect(stoppedResult.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
        verify(mockedDbAdapter.execute(anything(), anything())).never();

        const resumedResult = await new Runner(
          lockedInstance(mockedDbAdapter),
          graph,
          {},
          stoppedResult,
        )
          .execute()
          .result();

        expect(resumedResult.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        verify(mockedDbAdapter.deleteTable(anything())).once();
        verify(mockedDbAdapter.execute(anything(), anything())).once();
        expect(resumedResult.actions[0].tasks.length).to.equal(2);
      });

      test("retries target cleanup when resuming a snapshot taken mid-delete", async () => {
        const target = { database: "proj", schema: "ds", name: "mid_delete_model" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.mid_delete_model` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const midDeleteSnapshot: sqlanvil.IRunResult = {
          status: sqlanvil.RunResult.ExecutionStatus.RUNNING,
          actions: [
            {
              target,
              status: sqlanvil.ActionResult.ExecutionStatus.RUNNING,
              tasks: [
                {
                  type: DELETE_TABLE_TASK_TYPE,
                  status: sqlanvil.TaskResult.ExecutionStatus.RUNNING,
                },
              ],
            },
          ],
        };

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({
            target,
            type: sqlanvil.TableMetadata.Type.VIEW,
          }),
        );
        when(mockedDbAdapter.deleteTable(anything())).thenResolve();
        when(mockedDbAdapter.execute(anything(), anything())).thenResolve({
          rows: [],
          metadata: {},
        });

        const resumedResult = await Runner.resume(
          lockedInstance(mockedDbAdapter),
          graph,
          midDeleteSnapshot,
        )
          .execute()
          .result();

        expect(resumedResult.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        verify(mockedDbAdapter.table(anything())).once();
        verify(mockedDbAdapter.deleteTable(anything())).once();
        verify(mockedDbAdapter.execute(anything(), anything())).once();
        expect(resumedResult.actions[0].tasks.length).to.equal(2);
        expect(resumedResult.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
        expect(resumedResult.actions[0].tasks[0].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
        );
        expect(resumedResult.actions[0].tasks[1].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
        );
      });

      test("checks fresh table() before each action, not only initial warehouseState", async () => {
        const opTarget = { database: "proj", schema: "ds", name: "create_view_op" };
        const mvTarget = { database: "proj", schema: "ds", name: "target_mv" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "operation",
              target: opTarget,
              tasks: [
                { type: "statement", statement: "create view `proj.ds.target_mv` as select 1" },
              ],
              dependencyTargets: [],
            },
            {
              type: "table",
              tableType: "view",
              materialized: true,
              target: mvTarget,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace materialized view `proj.ds.target_mv` as select 1",
                },
              ],
              dependencyTargets: [opTarget],
            },
          ],
        });

        let viewCreated = false;
        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.execute(anything(), anything())).thenCall(async (sql: string) => {
          if (sql.startsWith("create view")) {
            viewCreated = true;
          }
          return { rows: [], metadata: {} };
        });
        when(mockedDbAdapter.table(anything())).thenCall(async () =>
          viewCreated
            ? sqlanvil.TableMetadata.create({
                target: mvTarget,
                type: sqlanvil.TableMetadata.Type.VIEW,
              })
            : null,
        );
        when(mockedDbAdapter.deleteTable(anything())).thenResolve();

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        // Operation should not trigger table() check; MV action should see the view created mid-run and delete it.
        verify(mockedDbAdapter.table(anything())).once();
        verify(mockedDbAdapter.deleteTable(anything())).once();
      });

      test("fails action without running SQL when deleteTable throws", async () => {
        const target = { database: "proj", schema: "ds", name: "model" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.model` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({ target, type: sqlanvil.TableMetadata.Type.VIEW }),
        );
        when(mockedDbAdapter.deleteTable(anything())).thenReject(
          new Error("Access Denied: bigquery.tables.delete"),
        );

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        verify(mockedDbAdapter.execute(anything(), anything())).never();
        expect(result.actions[0].tasks.length).to.equal(1);
        expect(result.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
        expect(result.actions[0].tasks[0].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.FAILED,
        );
        expect(result.actions[0].tasks[0].errorMessage).to.include("Access Denied");
      });

      test("fails action without deleting or running SQL when table() throws", async () => {
        const target = { database: "proj", schema: "ds", name: "model" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.model` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenReject(
          new Error("Access Denied: bigquery.tables.get"),
        );

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        verify(mockedDbAdapter.execute(anything(), anything())).never();
        expect(result.actions[0].tasks.length).to.equal(1);
        expect(result.actions[0].tasks[0].type).to.equal(undefined);
        expect(result.actions[0].tasks[0].errorMessage).to.include("Access Denied");
      });

      test("allows mid-run type change on AoT incremental when fullRefresh and overrideProtected are both set", async () => {
        const target = { database: "proj", schema: "ds", name: "inc_full_refresh_override" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          runConfig: { fullRefresh: true, overrideProtected: true },
          warehouseState: {
            tables: [{ target, type: sqlanvil.TableMetadata.Type.TABLE }],
          },
          actions: [
            {
              type: "table",
              tableType: "incremental",
              target,
              tasks: [
                {
                  type: "statement",
                  statement:
                    "create or replace table `proj.ds.inc_full_refresh_override` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({ target, type: sqlanvil.TableMetadata.Type.VIEW }),
        );
        when(mockedDbAdapter.deleteTable(anything())).thenResolve();
        when(mockedDbAdapter.execute(anything(), anything())).thenResolve({
          rows: [],
          metadata: {},
        });

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.SUCCESSFUL);
        verify(mockedDbAdapter.deleteTable(anything())).once();
        verify(mockedDbAdapter.execute(anything(), anything())).once();
      });

      test("keeps stale-plan guard on AoT incremental when fullRefresh is set without overrideProtected", async () => {
        const target = { database: "proj", schema: "ds", name: "inc_full_refresh_only" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          runConfig: { fullRefresh: true },
          warehouseState: {
            tables: [{ target, type: sqlanvil.TableMetadata.Type.TABLE }],
          },
          actions: [
            {
              type: "table",
              tableType: "incremental",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "insert into `proj.ds.inc_full_refresh_only` select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({ target, type: sqlanvil.TableMetadata.Type.VIEW }),
        );

        const result = await new Runner(lockedInstance(mockedDbAdapter), graph).execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.FAILED);
        verify(mockedDbAdapter.deleteTable(anything())).never();
        verify(mockedDbAdapter.execute(anything(), anything())).never();
        expect(result.actions[0].tasks[0].errorMessage).to.include("out of date");
        expect(result.actions[0].tasks[0].errorMessage).to.include("Nothing was deleted.");
      });

      test("reports CANCELLED when table() rejects after cancellation", async () => {
        const target = { database: "proj", schema: "ds", name: "cancel_on_table" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.cancel_on_table` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const runner = new Runner(lockedInstance(mockedDbAdapter), graph);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenCall(async () => {
          runner.cancel();
          throw new Error("request aborted");
        });

        const result = await runner.execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.CANCELLED);
        expect(result.actions[0].status).to.equal(sqlanvil.ActionResult.ExecutionStatus.CANCELLED);
        expect(result.actions[0].tasks.length).to.equal(1);
        expect(result.actions[0].tasks[0].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.CANCELLED,
        );
        verify(mockedDbAdapter.deleteTable(anything())).never();
        verify(mockedDbAdapter.execute(anything(), anything())).never();
      });

      test("reports CANCELLED when deleteTable() rejects after cancellation", async () => {
        const target = { database: "proj", schema: "ds", name: "cancel_on_delete" };
        const graph = sqlanvil.ExecutionGraph.create({
          projectConfig: baseProjectConfig,
          warehouseState: { tables: [] },
          actions: [
            {
              type: "table",
              tableType: "table",
              target,
              tasks: [
                {
                  type: "statement",
                  statement: "create or replace table `proj.ds.cancel_on_delete` as select 1",
                },
              ],
              dependencyTargets: [],
            },
          ],
        });

        const mockedDbAdapter = mock(BigQueryDbAdapter);
        const runner = new Runner(lockedInstance(mockedDbAdapter), graph);
        when(mockedDbAdapter.schemas(anything())).thenResolve(["ds"]);
        when(mockedDbAdapter.table(anything())).thenResolve(
          sqlanvil.TableMetadata.create({ target, type: sqlanvil.TableMetadata.Type.VIEW }),
        );
        when(mockedDbAdapter.deleteTable(anything())).thenCall(async () => {
          runner.cancel();
          throw new Error("request aborted");
        });

        const result = await runner.execute().result();

        expect(result.status).to.equal(sqlanvil.RunResult.ExecutionStatus.CANCELLED);
        expect(result.actions[0].status).to.equal(sqlanvil.ActionResult.ExecutionStatus.CANCELLED);
        expect(result.actions[0].tasks.length).to.equal(1);
        expect(result.actions[0].tasks[0].type).to.equal(DELETE_TABLE_TASK_TYPE);
        expect(result.actions[0].tasks[0].status).to.equal(
          sqlanvil.TaskResult.ExecutionStatus.CANCELLED,
        );
        verify(mockedDbAdapter.execute(anything(), anything())).never();
      });
    });
  });
});

function cleanTiming(runResult: sqlanvil.IRunResult) {
  const newRunResult = sqlanvil.RunResult.create(runResult);
  delete newRunResult.timing;
  newRunResult.actions.forEach((actionResult) => {
    delete actionResult.timing;
    actionResult.tasks.forEach((taskResult) => {
      delete taskResult.timing;
    });
  });
  return newRunResult;
}
