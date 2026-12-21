import { IDbAdapter } from "sa/cli/api/dbadapters";
import { sqlanvil } from "sa/protos/ts";

export async function state(
  dbadapter: IDbAdapter,
  targets: sqlanvil.ITarget[],
): Promise<sqlanvil.IWarehouseState> {
  const allTables = await Promise.all(targets.map(async (target) => dbadapter.table(target)));

  // Filter out datasets that don't exist. Keep objects of any type (including UNKNOWN = 0), so
  // that the runner can refuse to replace BigQuery objects it doesn't manage (upstream #2585).
  const tablesWithValues = allTables.filter((table) => !!table);
  return { tables: tablesWithValues };
}
