import type { IDbAdapter } from "sa/cli/api/dbadapters";
import { Timer } from "sa/cli/api/utils/timer";
import { targetAsReadableString } from "sa/core/targets";
import { sqlanvil } from "sa/protos/ts";

const TableType = sqlanvil.TableMetadata.Type;

const REPLACEABLE_TYPES = new Set<sqlanvil.TableMetadata.Type>([
  TableType.TABLE,
  TableType.VIEW,
  TableType.MATERIALIZED_VIEW,
]);

export const DELETE_TABLE_TASK_TYPE = "delete_table";

export function isReplaceableTableType(type: sqlanvil.TableMetadata.Type): boolean {
  return REPLACEABLE_TYPES.has(type);
}

function knownTypeLabel(type: sqlanvil.TableMetadata.Type, warehouse?: string): string | undefined {
  switch (type) {
    case TableType.TABLE:
      return "table";
    case TableType.VIEW:
      return "view";
    case TableType.MATERIALIZED_VIEW:
      return "materialized view";
    case TableType.EXTERNAL:
      // Postgres and Supabase call theirs foreign tables (FDW, Supabase Wrappers).
      return isPostgresLike(warehouse) ? "foreign table" : "external table";
    case TableType.SNAPSHOT:
      return "table snapshot";
    default:
      return undefined;
  }
}

function isPostgresLike(warehouse?: string): boolean {
  const name = (warehouse || "").toLowerCase();
  return name === "postgres" || name === "supabase";
}

/** Human-readable label for a `TableMetadata.Type` in log and error messages. */
export function typeLabel(
  type: sqlanvil.TableMetadata.Type,
  rawType?: string,
  warehouse?: string,
): string {
  return (
    knownTypeLabel(type, warehouse) ??
    (rawType ? `object of type "${rawType}"` : "unknown object type")
  );
}

/** Compact label for a BigQuery `TableMetadata.Type` in CLI summaries (e.g. `type: ...`). */
export function shortTypeLabel(type: sqlanvil.TableMetadata.Type, rawType?: string): string {
  return knownTypeLabel(type) ?? (rawType ? rawType.toLowerCase() : "unknown");
}

/** The warehouse object type the action creates, or undefined if the runner doesn't manage it. */
export function targetTypeOf(
  action: sqlanvil.IExecutionAction,
): sqlanvil.TableMetadata.Type | undefined {
  if (action.type !== "table") {
    return undefined;
  }
  switch (action.tableType) {
    case "table":
    case "incremental":
      return TableType.TABLE;
    case "view":
      return action.materialized ? TableType.MATERIALIZED_VIEW : TableType.VIEW;
    default:
      return undefined;
  }
}

export type TargetDecision =
  | { kind: "proceed" }
  | { kind: "delete"; existingType: sqlanvil.TableMetadata.Type }
  | { kind: "fail"; message: string };

export function decideTargetCleanup(input: {
  target: sqlanvil.ITarget;
  wanted: sqlanvil.TableMetadata.Type;
  /** Fresh `tables.get` result; null or undefined if nothing exists. */
  existing?: sqlanvil.ITableMetadata | null;
  /** Type of the object when the SQL was generated, set only if the SQL depends on it. */
  plannedType?: sqlanvil.TableMetadata.Type;
  /** The project's warehouse, for its own object names in messages. */
  warehouse?: string;
}): TargetDecision {
  const { target, wanted, existing, plannedType, warehouse } = input;
  if (!existing) {
    return { kind: "proceed" };
  }
  const existingType = existing.type ?? TableType.UNKNOWN;
  const name = targetAsReadableString(target);
  if (!isReplaceableTableType(existingType)) {
    return {
      kind: "fail",
      message:
        `Cannot create ${typeLabel(wanted)} "${name}": ` +
        `${typeLabel(existingType, existing.bigquery?.rawType, warehouse)} with this name already exists, ` +
        `and SQLAnvil does not replace objects of this type. Nothing was deleted.`,
    };
  }
  if (existingType === wanted) {
    return { kind: "proceed" };
  }
  if (plannedType === wanted) {
    return {
      kind: "fail",
      message:
        `"${name}" was ${typeLabel(wanted)} when this run was planned but is now ` +
        `${typeLabel(existingType)}, so its SQL is out of date. Nothing was deleted. Run again.`,
    };
  }
  return { kind: "delete", existingType };
}

export type FetchExistingTargetResult =
  | { status: "ok"; existing: sqlanvil.ITableMetadata | null }
  | { status: "failed" }
  | { status: "cancelled" };

/**
 * Fetches live metadata for `target` via `dbadapter.table()`. On failure, appends a `FAILED` or
 * `CANCELLED` task result with uniform wording (shared by AoT `prepareTarget` and JiT actions).
 */
export async function fetchExistingTarget(params: {
  target: sqlanvil.ITarget;
  dbadapter: IDbAdapter;
  actionResult: sqlanvil.IActionResult;
  isCancelled: () => boolean;
  timer?: Timer;
}): Promise<FetchExistingTargetResult> {
  const timer = params.timer ?? Timer.start();
  try {
    const existing = await params.dbadapter.table(params.target);
    return { status: "ok", existing: existing ?? null };
  } catch (e) {
    const cancelled = params.isCancelled();
    params.actionResult.tasks.push({
      status: cancelled
        ? sqlanvil.TaskResult.ExecutionStatus.CANCELLED
        : sqlanvil.TaskResult.ExecutionStatus.FAILED,
      errorMessage: `Could not check the existing object before running the action: ${e?.message || String(e)}`,
      timing: timer.end(),
    });
    return { status: cancelled ? "cancelled" : "failed" };
  }
}

export type PrepareTargetResult =
  { status: "ready"; dryRunTypeConflict: boolean } | { status: "failed" } | { status: "cancelled" };

export interface IPrepareTargetParams {
  action: sqlanvil.IExecutionAction;
  actionResult: sqlanvil.IActionResult;
  dbadapter: IDbAdapter;
  dryRun?: boolean;
  plannedType?: sqlanvil.TableMetadata.Type;
  existingMetadata?: sqlanvil.ITableMetadata | null;
  /** The project's warehouse, for its own object names in messages. */
  warehouse?: string;
  isStopped: () => boolean;
  isCancelled: () => boolean;
  notifyListeners: () => void;
}

/**
 * BigQuery, Postgres and Supabase (upstream #2585; MySQL drops conflicting objects in its SQL).
 * Checks the live object type right before running a table/view/materialized-view action.
 * Deletes replaceable conflicting objects via BigQuery API (or reports what would be deleted in
 * `--dry-run`), and fails loudly for unsupported existing object types or stale incremental plans
 * without deleting anything.
 */
export async function prepareTarget(params: IPrepareTargetParams): Promise<PrepareTargetResult> {
  const {
    action,
    actionResult,
    dbadapter,
    dryRun,
    plannedType,
    existingMetadata,
    warehouse,
    isStopped,
    isCancelled,
    notifyListeners,
  } = params;

  const wanted = targetTypeOf(action);
  // Skip only if a SQL task has already run or a delete_table step already succeeded.
  // Any non-SUCCESSFUL delete_table entry (e.g. RUNNING from a mid-delete snapshot) is dropped
  // and retried; BigQueryDbAdapter.deleteTable() uses ignoreNotFound: true.
  const hasCompletedPreparation = actionResult.tasks.some(
    (taskResult) =>
      taskResult.type !== DELETE_TABLE_TASK_TYPE ||
      taskResult.status === sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
  );
  if (wanted === undefined || hasCompletedPreparation || isStopped() || isCancelled()) {
    return { status: "ready", dryRunTypeConflict: false };
  }

  while (
    actionResult.tasks.length > 0 &&
    actionResult.tasks[actionResult.tasks.length - 1].type === DELETE_TABLE_TASK_TYPE &&
    actionResult.tasks[actionResult.tasks.length - 1].status !==
      sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL
  ) {
    actionResult.tasks.pop();
  }

  const timer = Timer.start();
  let existing: sqlanvil.ITableMetadata | null;
  if (existingMetadata !== undefined) {
    existing = existingMetadata;
  } else {
    const lookup = await fetchExistingTarget({
      target: action.target,
      dbadapter,
      actionResult,
      isCancelled,
      timer,
    });
    if (lookup.status !== "ok") {
      return { status: lookup.status };
    }
    existing = lookup.existing;
  }

  if (isStopped() || isCancelled()) {
    return { status: "ready", dryRunTypeConflict: false };
  }

  const decision = decideTargetCleanup({
    target: action.target,
    wanted,
    existing,
    plannedType,
    warehouse,
  });
  if (decision.kind === "proceed") {
    return { status: "ready", dryRunTypeConflict: false };
  }
  if (decision.kind === "fail") {
    actionResult.tasks.push({
      status: sqlanvil.TaskResult.ExecutionStatus.FAILED,
      errorMessage: decision.message,
      timing: timer.end(),
    });
    return { status: "failed" };
  }

  const targetName = targetAsReadableString(action.target);
  const existingDesc = typeLabel(decision.existingType, undefined, warehouse);
  const wantedDesc = typeLabel(wanted);

  if (dryRun) {
    actionResult.tasks.push({
      type: DELETE_TABLE_TASK_TYPE,
      status: sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL,
      timing: timer.end(),
      message: `Would delete existing ${existingDesc} ${targetName} to create ${wantedDesc} (dry run: nothing was deleted).`,
    });
    notifyListeners();
    return { status: "ready", dryRunTypeConflict: true };
  }

  const deleteTaskResult: sqlanvil.ITaskResult = {
    type: DELETE_TABLE_TASK_TYPE,
    status: sqlanvil.TaskResult.ExecutionStatus.RUNNING,
    timing: timer.current(),
  };
  actionResult.tasks.push(deleteTaskResult);
  notifyListeners();
  try {
    await dbadapter.deleteTable(action.target);
    deleteTaskResult.status = sqlanvil.TaskResult.ExecutionStatus.SUCCESSFUL;
    deleteTaskResult.message = `Deleted existing ${existingDesc} ${targetName} to create ${wantedDesc}.`;
    deleteTaskResult.timing = timer.end();
    notifyListeners();
    return { status: "ready", dryRunTypeConflict: false };
  } catch (e) {
    const cancelled = isCancelled();
    deleteTaskResult.status = cancelled
      ? sqlanvil.TaskResult.ExecutionStatus.CANCELLED
      : sqlanvil.TaskResult.ExecutionStatus.FAILED;
    deleteTaskResult.errorMessage = `Failed to delete existing ${existingDesc} "${targetName}": ${e?.message || String(e)}`;
    deleteTaskResult.timing = timer.end();
    return { status: cancelled ? "cancelled" : "failed" };
  }
}
