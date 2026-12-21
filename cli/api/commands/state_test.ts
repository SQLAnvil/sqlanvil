import { expect } from "chai";
import { anything, instance, mock, when } from "ts-mockito";

import { state } from "sa/cli/api/commands/state";
import { IDbAdapter } from "sa/cli/api/dbadapters";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

suite("state", () => {
  test("preserves existing objects of all types including UNKNOWN and filters out null", async () => {
    const tTable = { database: "p", schema: "ds", name: "tbl" };
    const tMv = { database: "p", schema: "ds", name: "mv" };
    const tExternal = { database: "p", schema: "ds", name: "ext" };
    const tSnapshot = { database: "p", schema: "ds", name: "snap" };
    const tUnknown = { database: "p", schema: "ds", name: "unk" };
    const tMissing = { database: "p", schema: "ds", name: "missing" };

    const metadataByName = new Map<string, sqlanvil.ITableMetadata | null>([
      [
        "tbl",
        sqlanvil.TableMetadata.create({ target: tTable, type: sqlanvil.TableMetadata.Type.TABLE }),
      ],
      [
        "mv",
        sqlanvil.TableMetadata.create({
          target: tMv,
          type: sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW,
        }),
      ],
      [
        "ext",
        sqlanvil.TableMetadata.create({
          target: tExternal,
          type: sqlanvil.TableMetadata.Type.EXTERNAL,
        }),
      ],
      [
        "snap",
        sqlanvil.TableMetadata.create({
          target: tSnapshot,
          type: sqlanvil.TableMetadata.Type.SNAPSHOT,
        }),
      ],
      [
        "unk",
        sqlanvil.TableMetadata.create({
          target: tUnknown,
          type: sqlanvil.TableMetadata.Type.UNKNOWN,
          bigquery: { rawType: "FUTURE_TYPE" },
        }),
      ],
      ["missing", null],
    ]);

    const mockAdapter = mock<IDbAdapter>();
    when(mockAdapter.table(anything())).thenCall(async (target: sqlanvil.ITarget) =>
      metadataByName.get(target.name),
    );

    const warehouseState = await state(instance(mockAdapter), [
      tTable,
      tMv,
      tExternal,
      tSnapshot,
      tUnknown,
      tMissing,
    ]);

    expect(warehouseState.tables.map((t) => [t.target.name, t.type])).to.deep.equal([
      ["tbl", sqlanvil.TableMetadata.Type.TABLE],
      ["mv", sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW],
      ["ext", sqlanvil.TableMetadata.Type.EXTERNAL],
      ["snap", sqlanvil.TableMetadata.Type.SNAPSHOT],
      ["unk", sqlanvil.TableMetadata.Type.UNKNOWN],
    ]);
  });
});
