import { expect } from "chai";

import {
  createExecutedGraphPrinter,
  getIncrementallyUpdatedTargets,
} from "sa/cli/commands/run_command";
import { targetStringifier } from "sa/core/targets";
import { sqlanvil } from "sa/protos/ts";
import { captureStreams, suite, test } from "sa/testing";

// Upstream #2591: the run summary says "updated" for an incremental table that is written
// incrementally, and "created" for one that is (re)built.

suite("getIncrementallyUpdatedTargets", () => {
  const existingIncTarget: sqlanvil.ITarget = { database: "db", schema: "s", name: "inc_existing" };
  const protectedIncTarget: sqlanvil.ITarget = {
    database: "db",
    schema: "s",
    name: "inc_protected",
  };
  const disabledIncTarget: sqlanvil.ITarget = { database: "db", schema: "s", name: "inc_disabled" };
  const newIncTarget: sqlanvil.ITarget = { database: "db", schema: "s", name: "inc_new" };
  const viewToIncTarget: sqlanvil.ITarget = { database: "db", schema: "s", name: "inc_was_view" };
  const regularTableTarget: sqlanvil.ITarget = { database: "db", schema: "s", name: "regular" };

  const incremental = (target: sqlanvil.ITarget, tasks = 1): sqlanvil.IExecutionAction => ({
    type: "table",
    tableType: "incremental",
    target,
    tasks: Array.from({ length: tasks }, () => ({ type: "statement", statement: "SELECT 1" })),
  });

  const baseActions: sqlanvil.IExecutionAction[] = [
    incremental(existingIncTarget),
    incremental(protectedIncTarget),
    incremental(disabledIncTarget, 0),
    incremental(newIncTarget),
    incremental(viewToIncTarget),
    {
      type: "table",
      tableType: "table",
      target: regularTableTarget,
      tasks: [{ type: "statement", statement: "SELECT 1" }],
    },
  ];

  const baseWarehouseState: sqlanvil.IWarehouseState = {
    tables: [
      { target: existingIncTarget, type: sqlanvil.TableMetadata.Type.TABLE },
      { target: protectedIncTarget, type: sqlanvil.TableMetadata.Type.TABLE },
      { target: disabledIncTarget, type: sqlanvil.TableMetadata.Type.TABLE },
      { target: viewToIncTarget, type: sqlanvil.TableMetadata.Type.VIEW },
      { target: regularTableTarget, type: sqlanvil.TableMetadata.Type.TABLE },
    ],
  };

  const compiledTables: sqlanvil.ITable[] = [
    { target: existingIncTarget, protected: false },
    { target: protectedIncTarget, protected: true },
    { target: disabledIncTarget, protected: false },
  ];

  const keys = (...targets: sqlanvil.ITarget[]) =>
    targets.map((target) => targetStringifier.stringify(target)).sort();

  test("includes existing non-view incremental tables, disabled ones too, on a normal run", () => {
    const updated = getIncrementallyUpdatedTargets(
      { actions: baseActions, warehouseState: baseWarehouseState },
      compiledTables,
    );

    expect(Array.from(updated).sort()).deep.equals(
      keys(existingIncTarget, protectedIncTarget, disabledIncTarget),
    );
  });

  test("excludes incremental tables whose target exists as anything but a table (upstream #2585)", () => {
    const targetOf = (name: string): sqlanvil.ITarget => ({ database: "db", schema: "s", name });
    const nonTableTypes = [
      sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
      sqlanvil.TableMetadata.Type.EXTERNAL,
      sqlanvil.TableMetadata.Type.SNAPSHOT,
      sqlanvil.TableMetadata.Type.UNKNOWN,
    ];
    const updated = getIncrementallyUpdatedTargets(
      {
        actions: nonTableTypes.map((type) => incremental(targetOf(`inc_was_${type}`))),
        warehouseState: {
          tables: nonTableTypes.map((type) => ({ target: targetOf(`inc_was_${type}`), type })),
        },
      },
      nonTableTypes.map((type) => ({ target: targetOf(`inc_was_${type}`), protected: true })),
    );

    expect(Array.from(updated)).deep.equals([]);
  });

  test("only includes existing protected incremental tables on --full-refresh", () => {
    const updated = getIncrementallyUpdatedTargets(
      {
        actions: baseActions,
        warehouseState: baseWarehouseState,
        runConfig: { fullRefresh: true, overrideProtected: false },
      },
      compiledTables,
    );

    expect(Array.from(updated).sort()).deep.equals(keys(protectedIncTarget));
  });

  test("returns an empty set on --full-refresh with --override-protected", () => {
    const updated = getIncrementallyUpdatedTargets(
      {
        actions: baseActions,
        warehouseState: baseWarehouseState,
        runConfig: { fullRefresh: true, overrideProtected: true },
      },
      compiledTables,
    );

    expect(Array.from(updated)).deep.equals([]);
  });
});

suite("createExecutedGraphPrinter", () => {
  test("prints updated for existing incremental tables and created otherwise", () => {
    const existingIncTarget: sqlanvil.ITarget = { database: "proj", schema: "ds", name: "inc_old" };
    const newIncTarget: sqlanvil.ITarget = { database: "proj", schema: "ds", name: "inc_new" };
    const actions: sqlanvil.IExecutionAction[] = [existingIncTarget, newIncTarget].map(
      (target) => ({
        type: "table",
        tableType: "incremental",
        target,
        tasks: [{ type: "statement", statement: "SELECT 1" }],
      }),
    );
    const actionsByTarget = new Map(
      actions.map((action) => [targetStringifier.stringify(action.target), action]),
    );
    const print = createExecutedGraphPrinter(
      actionsByTarget,
      false,
      getIncrementallyUpdatedTargets({
        actions,
        warehouseState: {
          tables: [{ target: existingIncTarget, type: sqlanvil.TableMetadata.Type.TABLE }],
        },
      }),
    );

    const output = captureStreams(() =>
      print({
        actions: actions.map((action) => ({
          target: action.target,
          status: sqlanvil.ActionResult.ExecutionStatus.SUCCESSFUL,
          tasks: [{ status: sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL }],
        })),
      }),
    );

    expect(output.stdout.trim().split("\n")).deep.equals([
      "Table updated:  ds.inc_old [incremental]",
      "Table created:  ds.inc_new [incremental]",
    ]);
  });
});
