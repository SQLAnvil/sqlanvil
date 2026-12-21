import { expect } from "chai";

import { prune } from "sa/cli/api/commands/prune";
import { sqlanvil } from "sa/protos/ts";
import { asPlainObject, suite, test } from "sa/testing";

suite("prune", () => {
  // stg_zip_codes (view) reads the zip_codes extract; daily_sales reads stg_app_orders (view),
  // which reads the app_orders declaration.
  function graph(): sqlanvil.ICompiledGraph {
    return {
      tables: [
        {
          target: { schema: "public", name: "stg_app_orders" },
          enumType: sqlanvil.TableType.VIEW,
          query: "select 1",
          dependencyTargets: [{ schema: "public", name: "app_orders" }],
          tags: [],
        },
        {
          target: { schema: "public", name: "daily_sales" },
          enumType: sqlanvil.TableType.TABLE,
          query: "select 1",
          dependencyTargets: [{ schema: "public", name: "stg_app_orders" }],
          tags: [],
        },
        {
          target: { schema: "public", name: "stg_zip_codes" },
          enumType: sqlanvil.TableType.VIEW,
          query: "select 1",
          dependencyTargets: [{ schema: "bigquery_public_ext", name: "zip_codes" }],
          tags: [],
        },
      ],
      operations: [],
      assertions: [],
      exports: [],
      imports: [],
      scripts: [],
      declarations: [{ target: { schema: "public", name: "app_orders" } }],
      // `compile` prints this alongside the action lists, so pruning has to keep it in step.
      targets: [
        { schema: "public", name: "stg_app_orders" },
        { schema: "public", name: "daily_sales" },
        { schema: "public", name: "stg_zip_codes" },
        { schema: "bigquery_public_ext", name: "zip_codes" },
      ],
      extracts: [
        {
          target: { schema: "bigquery_public_ext", name: "zip_codes" },
          connectionName: "bigquery_public",
          platform: "bigquery",
          dependencyTargets: [],
          tags: [],
        },
      ],
    } as sqlanvil.ICompiledGraph;
  }

  const names = (actions: Array<{ target?: sqlanvil.ITarget }>) =>
    actions.map((a) => a.target.name).sort();

  test("no selectors: everything (including extracts) is kept", () => {
    const pruned = prune(graph(), {});
    expect(names(pruned.tables)).deep.equals(["daily_sales", "stg_app_orders", "stg_zip_codes"]);
    expect(names(pruned.extracts)).deep.equals(["zip_codes"]);
  });

  test("selecting an unrelated chain excludes the extract", () => {
    const pruned = prune(graph(), {
      actions: ["daily_sales"],
      includeDependencies: true,
    });
    expect(names(pruned.tables)).deep.equals(["daily_sales", "stg_app_orders"]);
    expect(pruned.extracts).deep.equals([]);
  });

  test("--include-deps pulls the extract in when a selected action reads it", () => {
    const pruned = prune(graph(), {
      actions: ["stg_zip_codes"],
      includeDependencies: true,
    });
    expect(names(pruned.tables)).deep.equals(["stg_zip_codes"]);
    expect(names(pruned.extracts)).deep.equals(["zip_codes"]);
  });

  test("selecting the extract directly works", () => {
    const pruned = prune(graph(), { actions: ["zip_codes"] });
    expect(pruned.tables).deep.equals([]);
    expect(names(pruned.extracts)).deep.equals(["zip_codes"]);
  });

  test("targets are pruned in step with the actions", () => {
    const pruned = prune(graph(), { actions: ["stg_zip_codes"], includeDependencies: true });
    // Without this, `compile --actions … --json` printed a filtered action list beside all four
    // targets — a graph that was never produced.
    expect(pruned.targets.map((target) => target.name)).deep.equals(["stg_zip_codes", "zip_codes"]);
  });

  test("no selection leaves targets whole", () => {
    expect(prune(graph(), {}).targets).deep.equals(graph().targets);
  });

  test("a graph with no targets prunes without throwing", () => {
    const withoutTargets: sqlanvil.ICompiledGraph = { ...graph(), targets: undefined };
    expect(prune(withoutTargets, { actions: ["daily_sales"] }).targets).deep.equals([]);
  });

  // Upstream's expectations list only tables, operations, assertions and targets; sqlanvil's prune
  // also returns its own action lists, which are empty in these graphs.
  const pruneUpstreamLists = (
    compiledGraph: sqlanvil.ICompiledGraph,
    runConfig: sqlanvil.IRunConfig,
  ) => {
    const pruned: any = prune(compiledGraph, runConfig);
    for (const list of ["exports", "imports", "extracts", "scripts"]) {
      if (!pruned[list]?.length) {
        delete pruned[list];
      }
    }
    return pruned;
  };

  suite("targets colliding under targetAsReadableString", () => {
    const DEP_TABLE_TARGET: sqlanvil.ITarget = { database: "proj", schema: "b", name: "dep_table" };
    const DEP_ASSERT_TARGET: sqlanvil.ITarget = {
      database: "proj",
      schema: "b",
      name: "dep_assert",
    };
    const COLLIDING_TABLE_TARGET: sqlanvil.ITarget = { database: "proj", schema: "b", name: "c" };
    const COLLIDING_ASSERT_TARGET: sqlanvil.ITarget = { schema: "proj", name: "b.c" };
    const AFTER_TABLE_TARGET: sqlanvil.ITarget = {
      database: "proj",
      schema: "b",
      name: "after_table",
    };
    const AFTER_ASSERT_TARGET: sqlanvil.ITarget = {
      database: "proj",
      schema: "b",
      name: "after_assert",
    };

    const DEP_TABLE: sqlanvil.ITable = {
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      target: DEP_TABLE_TARGET,
      canonicalTarget: DEP_TABLE_TARGET,
      query: "select 1",
      dependencyTargets: [],
    };
    const DEP_ASSERT: sqlanvil.ITable = {
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      target: DEP_ASSERT_TARGET,
      canonicalTarget: DEP_ASSERT_TARGET,
      query: "select 2",
      dependencyTargets: [],
    };
    const COLLIDING_TABLE: sqlanvil.ITable = {
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      target: COLLIDING_TABLE_TARGET,
      canonicalTarget: COLLIDING_TABLE_TARGET,
      query: "select 3",
      tags: ["tag_tbl"],
      dependencyTargets: [DEP_TABLE_TARGET],
    };
    const COLLIDING_ASSERT: sqlanvil.IAssertion = {
      target: COLLIDING_ASSERT_TARGET,
      canonicalTarget: COLLIDING_ASSERT_TARGET,
      query: "select 4",
      tags: ["tag_ass"],
      dependencyTargets: [DEP_ASSERT_TARGET],
    };
    const AFTER_TABLE: sqlanvil.ITable = {
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      target: AFTER_TABLE_TARGET,
      canonicalTarget: AFTER_TABLE_TARGET,
      query: "select 5",
      dependencyTargets: [COLLIDING_TABLE_TARGET],
    };
    const AFTER_ASSERT: sqlanvil.ITable = {
      type: "view",
      enumType: sqlanvil.TableType.VIEW,
      target: AFTER_ASSERT_TARGET,
      canonicalTarget: AFTER_ASSERT_TARGET,
      query: "select 6",
      dependencyTargets: [COLLIDING_ASSERT_TARGET],
    };

    function makeCollidingGraph(): sqlanvil.ICompiledGraph {
      return {
        tables: [DEP_TABLE, DEP_ASSERT, COLLIDING_TABLE, AFTER_TABLE, AFTER_ASSERT],
        operations: [],
        assertions: [COLLIDING_ASSERT],
        targets: [
          DEP_TABLE_TARGET,
          DEP_ASSERT_TARGET,
          COLLIDING_TABLE_TARGET,
          COLLIDING_ASSERT_TARGET,
          AFTER_TABLE_TARGET,
          AFTER_ASSERT_TARGET,
        ],
      };
    }

    test("unqualified --actions throws ambiguous error when another action shares its short name", () => {
      const otherC: sqlanvil.ITable = {
        type: "view",
        enumType: sqlanvil.TableType.VIEW,
        target: { schema: "proj.b", name: "c" },
        canonicalTarget: { schema: "proj.b", name: "c" },
        query: "select 7",
        dependencyTargets: [],
      };
      const graph: sqlanvil.ICompiledGraph = {
        tables: [COLLIDING_TABLE, otherC],
        operations: [],
        assertions: [],
        targets: [COLLIDING_TABLE_TARGET, otherC.target],
      };
      expect(() => prune(graph, { actions: ["c"] })).to.throw(
        'Ambiguous Action name: c. Did you mean one of: proj.b.c ({ database: "proj", schema: "b", name: "c" }), proj.b.c ({ schema: "proj.b", name: "c" }).',
      );
    });

    test("unqualified --actions keeps plain readable names when candidates do not collide", () => {
      const firstC: sqlanvil.ITable = {
        type: "view",
        enumType: sqlanvil.TableType.VIEW,
        target: { database: "proj", schema: "s1", name: "c" },
        canonicalTarget: { database: "proj", schema: "s1", name: "c" },
        query: "select 1",
        dependencyTargets: [],
      };
      const secondC: sqlanvil.ITable = {
        type: "view",
        enumType: sqlanvil.TableType.VIEW,
        target: { database: "proj", schema: "s2", name: "c" },
        canonicalTarget: { database: "proj", schema: "s2", name: "c" },
        query: "select 2",
        dependencyTargets: [],
      };
      const graph: sqlanvil.ICompiledGraph = {
        tables: [firstC, secondC],
        operations: [],
        assertions: [],
        targets: [firstC.target, secondC.target],
      };
      expect(() => prune(graph, { actions: ["c"] })).to.throw(
        "Ambiguous Action name: c. Did you mean one of: proj.s1.c, proj.s2.c.",
      );
    });

    test("dotted --actions selects all matching actions and walks all of their dependencies", () => {
      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            actions: ["proj.b.c"],
            includeDependencies: true,
          }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [DEP_TABLE, DEP_ASSERT, COLLIDING_TABLE],
          operations: [],
          assertions: [COLLIDING_ASSERT],
          targets: [
            DEP_TABLE_TARGET,
            DEP_ASSERT_TARGET,
            COLLIDING_TABLE_TARGET,
            COLLIDING_ASSERT_TARGET,
          ],
        }),
      );
    });

    test("dotted --actions with includeDependents walks dependents of all matching actions", () => {
      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            actions: ["proj.b.c"],
            includeDependents: true,
          }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [COLLIDING_TABLE, AFTER_TABLE, AFTER_ASSERT],
          operations: [],
          assertions: [COLLIDING_ASSERT],
          targets: [
            COLLIDING_TABLE_TARGET,
            COLLIDING_ASSERT_TARGET,
            AFTER_TABLE_TARGET,
            AFTER_ASSERT_TARGET,
          ],
        }),
      );
    });

    test("--tags selects only the tagged colliding action and walks only its dependencies", () => {
      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            tags: ["tag_tbl"],
            includeDependencies: true,
          }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [DEP_TABLE, COLLIDING_TABLE],
          operations: [],
          assertions: [],
          targets: [DEP_TABLE_TARGET, COLLIDING_TABLE_TARGET],
        }),
      );
    });

    test("--tags with includeDependents walks only dependents of the tagged colliding action", () => {
      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            tags: ["tag_tbl"],
            includeDependents: true,
          }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [COLLIDING_TABLE, AFTER_TABLE],
          operations: [],
          assertions: [],
          targets: [COLLIDING_TABLE_TARGET, AFTER_TABLE_TARGET],
        }),
      );
    });

    test("unqualified wildcard matches actual target.name without ambiguity and skips dotted names", () => {
      const otherC: sqlanvil.ITable = {
        type: "view",
        enumType: sqlanvil.TableType.VIEW,
        target: { schema: "proj.b", name: "c" },
        canonicalTarget: { schema: "proj.b", name: "c" },
        query: "select 7",
        dependencyTargets: [],
      };
      const graph: sqlanvil.ICompiledGraph = {
        tables: [COLLIDING_TABLE, otherC],
        operations: [],
        assertions: [COLLIDING_ASSERT],
        targets: [COLLIDING_TABLE_TARGET, otherC.target, COLLIDING_ASSERT_TARGET],
      };

      // "c*" matches target.name === "c" on both tables without throwing ambiguity, and does not
      // match COLLIDING_ASSERT whose target.name is "b.c" (even though its readable string ends in ".c").
      expect(asPlainObject(pruneUpstreamLists(graph, { actions: ["c*"] }))).deep.equals(
        asPlainObject({
          tables: [COLLIDING_TABLE, otherC],
          operations: [],
          assertions: [],
          targets: [COLLIDING_TABLE_TARGET, otherC.target],
        }),
      );

      // "*c" matches all three because "c" and "b.c" both end in "c".
      expect(asPlainObject(pruneUpstreamLists(graph, { actions: ["*c"] }))).deep.equals(
        asPlainObject({
          tables: [COLLIDING_TABLE, otherC],
          operations: [],
          assertions: [COLLIDING_ASSERT],
          targets: [COLLIDING_TABLE_TARGET, otherC.target, COLLIDING_ASSERT_TARGET],
        }),
      );
    });

    test("qualified wildcard selects all colliding targets and walks all of their dependencies and dependents", () => {
      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            actions: ["*.b.c"],
            includeDependencies: true,
          }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [DEP_TABLE, DEP_ASSERT, COLLIDING_TABLE],
          operations: [],
          assertions: [COLLIDING_ASSERT],
          targets: [
            DEP_TABLE_TARGET,
            DEP_ASSERT_TARGET,
            COLLIDING_TABLE_TARGET,
            COLLIDING_ASSERT_TARGET,
          ],
        }),
      );

      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            actions: ["proj.**c"],
            includeDependents: true,
          }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [COLLIDING_TABLE, AFTER_TABLE, AFTER_ASSERT],
          operations: [],
          assertions: [COLLIDING_ASSERT],
          targets: [
            COLLIDING_TABLE_TARGET,
            COLLIDING_ASSERT_TARGET,
            AFTER_TABLE_TARGET,
            AFTER_ASSERT_TARGET,
          ],
        }),
      );
    });

    test("overlapping wildcard, exact and tag selectors do not duplicate actions or targets", () => {
      expect(
        asPlainObject(
          pruneUpstreamLists(makeCollidingGraph(), {
            actions: ["*", "proj.b.c", "*table"],
            tags: ["tag_tbl", "tag_ass"],
          }),
        ),
      ).deep.equals(asPlainObject(makeCollidingGraph()));
    });

    test("literal '*' in a target name does not wildcard-expand during dependency or dependent walks", () => {
      const starTarget: sqlanvil.ITarget = { schema: "s", name: "op*" };
      const unrelatedTarget: sqlanvil.ITarget = { schema: "s", name: "op_unrelated" };
      const consumerTarget: sqlanvil.ITarget = { schema: "s", name: "consumer" };
      const starOp: sqlanvil.IOperation = {
        target: starTarget,
        canonicalTarget: starTarget,
        queries: ["select 1"],
        dependencyTargets: [],
      };
      const unrelatedOp: sqlanvil.IOperation = {
        target: unrelatedTarget,
        canonicalTarget: unrelatedTarget,
        queries: ["select 2"],
        dependencyTargets: [],
      };
      const consumerOp: sqlanvil.IOperation = {
        target: consumerTarget,
        canonicalTarget: consumerTarget,
        queries: ["select 3"],
        dependencyTargets: [starTarget],
      };
      const graph: sqlanvil.ICompiledGraph = {
        tables: [],
        operations: [starOp, unrelatedOp, consumerOp],
        assertions: [],
        targets: [starTarget, unrelatedTarget, consumerTarget],
      };

      expect(
        asPlainObject(
          pruneUpstreamLists(graph, { actions: ["consumer"], includeDependencies: true }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [],
          operations: [starOp, consumerOp],
          assertions: [],
          targets: [starTarget, consumerTarget],
        }),
      );

      expect(
        asPlainObject(
          pruneUpstreamLists(graph, { actions: ["op_unrelated"], includeDependents: true }),
        ),
      ).deep.equals(
        asPlainObject({
          tables: [],
          operations: [unrelatedOp],
          assertions: [],
          targets: [unrelatedTarget],
        }),
      );
    });
  });

  suite("filter", () => {
    const table = (name: string, tags: string[], dependencies: string[] = []): sqlanvil.ITable => ({
      type: "table",
      target: { database: "p", schema: "d", name },
      tags,
      dependencyTargets: dependencies.map((dependency) => ({
        database: "p",
        schema: "d",
        name: dependency,
      })),
    });
    // only_c <- ab_child; the others are independent.
    const graph = (): sqlanvil.ICompiledGraph => ({
      tables: [
        table("only_a", ["A"]),
        table("a_and_b", ["A", "B"]),
        table("only_c", ["C"]),
        table("ab_child", ["A", "B"], ["only_c"]),
        table("untagged", []),
      ],
    });
    const names = (pruned: sqlanvil.ICompiledGraph) =>
      pruned.tables.map((t) => t.target.name).sort();

    test("selects the actions matching the filter", () => {
      expect(names(prune(graph(), { filter: "tags:A AND tags:B" }))).deep.equals([
        "a_and_b",
        "ab_child",
      ]);
      expect(names(prune(graph(), { filter: "NOT tags:A" }))).deep.equals(["only_c", "untagged"]);
    });

    test("a filter that matches nothing selects nothing, not everything", () => {
      const pruned = prune(graph(), { filter: "tags:nope" });
      expect(pruned.tables).deep.equals([]);
      expect(pruned.operations).deep.equals([]);
      expect(pruned.assertions).deep.equals([]);
    });

    test("--include-deps expands after filtering, so it can re-add excluded actions", () => {
      expect(
        names(prune(graph(), { filter: "tags:A AND NOT tags:C", includeDependencies: true })),
      ).deep.equals(["a_and_b", "ab_child", "only_a", "only_c"]);
    });

    test("--include-dependents expands after filtering", () => {
      expect(names(prune(graph(), { filter: "tags:C", includeDependents: true }))).deep.equals([
        "ab_child",
        "only_c",
      ]);
    });

    test("can't be combined with actions or tags", () => {
      expect(() => prune(graph(), { filter: "tags:A", tags: ["B"] })).throws(
        "can't be combined with actions or tags",
      );
      expect(() => prune(graph(), { filter: "tags:A", actions: ["only_a"] })).throws(
        "can't be combined with actions or tags",
      );
    });
  });
});
