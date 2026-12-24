import { expect } from "chai";
import { knownFailing, SymptomSeen } from "./known_failing";

import { ExecutionSql } from "sa/cli/api/dbadapters/execution_sql";
import { PostgresExecutionSql } from "sa/cli/api/dbadapters/postgres_execution_sql";
import { SupabaseDbAdapter } from "sa/cli/api/dbadapters/supabase";
import { SupabaseExecutionSql } from "sa/cli/api/dbadapters/supabase_execution_sql";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

const { TABLE, VIEW, INCREMENTAL } = sqlanvil.TableType;
const { BTREE, HASH, GIN, GIST, BRIN } = sqlanvil.PostgresOptions.Index.Method;
const Kind = sqlanvil.PostgresOptions.Partition.Kind;
const { HNSW, IVFFLAT } = sqlanvil.SupabaseOptions.VectorConfig.IndexType;
const MetadataType = sqlanvil.TableMetadata.Type;

const T = { schema: "public", name: "t" };
const NO_REFRESH = { fullRefresh: false };

function generator(warehouse = "postgres", coreVersion = "3.3.0"): any {
  return new ExecutionSql(
    { warehouse, defaultDatabase: "my_db", defaultSchema: "public" } as any,
    coreVersion,
  );
}

const G = generator();
const GS = generator("supabase");

/** The tasks of one publish, as the generator gives them. */
function publish(gen: any, table: any, runConfig: any = NO_REFRESH, tableMetadata?: any): any[] {
  return tableMetadata === undefined
    ? gen.publishTasks(table, runConfig).build()
    : gen.publishTasks(table, runConfig, tableMetadata).build();
}

/** The comparison form of a generated statement (the conventions of test-cases/postgres.yaml). */
function normalise(statement: string): string {
  return statement.replace(/\s+/g, " ").replace(/\s+\)/g, ")").trim();
}

function statements(gen: any, table: any, runConfig?: any, tableMetadata?: any): string[] {
  return publish(gen, table, runConfig, tableMetadata).map((task) => normalise(task.statement));
}

/** Each expected string equals one whole statement, and they appear in this order. */
function expectInOrder(actual: string[], expected: string[], what = "") {
  let next = 0;
  for (const text of expected) {
    const found = actual.indexOf(text, next);
    if (found < 0) {
      throw new Error(
        `${what} expected the statement, in this order:\n  ${JSON.stringify(text)}\n` +
          `in:\n  ${actual.map((statement) => JSON.stringify(statement)).join("\n  ")}`,
      );
    }
    next = found + 1;
  }
}

function expectNone(actual: string[], texts: string[], what = "") {
  for (const text of texts) {
    const holding = actual.filter((statement) => statement.includes(text));
    expect(holding, `${what} statements that hold ${text}`).deep.equals([]);
  }
}

function expectSome(actual: string[], holds: (statement: string) => boolean, what: string) {
  if (!actual.some(holds)) {
    throw new Error(
      `no statement ${what} in:\n  ` +
        actual.map((statement) => JSON.stringify(statement)).join("\n  "),
    );
  }
}

/** The names of the created indexes, in order, with doubled quotes undone. */
function indexNames(actual: string[]): string[] {
  return actual
    .map((text) => /^create (?:unique )?index (?:if not exists )?"((?:[^"]|"")*)"/.exec(text))
    .filter((match) => !!match)
    .map((match) => match[1].replace(/""/g, '"'));
}

suite("postgres generator", () => {
  test("@prd T-117.1 a table is dropped and created from its query", () => {
    const table = {
      enumType: TABLE,
      target: { schema: "public", name: "t" },
      query: "select 1 as id",
    };
    const tasks = publish(G, table, { fullRefresh: false });
    expectInOrder(
      tasks.map((task) => normalise(task.statement)),
      [
        'drop table if exists "my_db"."public"."t" cascade',
        'create table "my_db"."public"."t" as select 1 as id',
      ],
    );
    for (const task of tasks) {
      expect(task.type, task.statement).equals("statement");
    }
  });

  test("@prd T-117.2 unlogged, fillfactor and tablespace are in the create statement", () => {
    const table = { enumType: TABLE, target: T, query: "select 1 as id" };
    expectInOrder(
      statements(G, {
        ...table,
        postgres: { unlogged: true, fillfactor: 70, tablespace: "disk2" },
      }),
      [
        'create unlogged table "my_db"."public"."t" with (fillfactor=70) tablespace "disk2" ' +
          "as select 1 as id",
      ],
      "all:",
    );
    expectInOrder(
      statements(G, { ...table, postgres: { fillfactor: 80 } }),
      ['create table "my_db"."public"."t" with (fillfactor=80) as select 1 as id'],
      "fill_only:",
    );
  });

  test("@prd T-117.3 known-failing E-043 a double quote in a name is doubled", () =>
    knownFailing("E-043", () => {
      const common = { target: T, query: "select 1 as id" };
      const indexed = statements(G, {
        ...common,
        enumType: TABLE,
        postgres: {
          tablespace: 'd"k',
          indexes: [{ name: 'i"x', columns: ['c"d'], include: ['e"f'] }],
        },
      });
      const unescaped = indexed.find((statement) => statement.includes('tablespace "d"k"'));
      if (unescaped) {
        throw new SymptomSeen(unescaped);
      }
      expectInOrder(
        indexed,
        [
          'create table "my_db"."public"."t" tablespace "d""k" as select 1 as id',
          'create index "i""x" on "my_db"."public"."t" using btree ("c""d") include ("e""f")',
        ],
        "indexed:",
      );
      const partitioned = statements(G, {
        ...common,
        enumType: TABLE,
        postgres: {
          partition: {
            kind: Kind.RANGE,
            columns: ['c"d'],
            partitions: [{ name: 'p"0', values: "FROM (0) TO (1)" }],
          },
        },
      });
      for (const text of ['partition by range ("c""d")', '"t__p""0"']) {
        expectSome(partitioned, (statement) => statement.includes(text), `holds ${text}`);
      }
      const uniqueKey = ['k"y'];
      const keyColumns = 'on "my_db"."public"."t" ("k""y")';
      expectSome(
        statements(G, { ...common, enumType: INCREMENTAL, uniqueKey }),
        (statement) => statement.endsWith(keyColumns),
        `ends with ${keyColumns}`,
      );
      expect(
        statements(G, { ...common, enumType: INCREMENTAL, uniqueKey }, NO_REFRESH, {
          type: MetadataType.TABLE,
          fields: [{ name: 'k"y' }, { name: 'c"d' }],
        }),
      ).deep.equals([
        'insert into "my_db"."public"."t" ("k""y", "c""d") select "k""y", "c""d" from ' +
          '(select 1 as id) as insertions on conflict ("k""y") do update set ' +
          '"c""d" = EXCLUDED."c""d"',
      ]);
      expectInOrder(
        statements(GS, {
          ...common,
          enumType: TABLE,
          supabase: { ownerRole: 'r"o', vectors: [{ column: 'v"c', indexType: HNSW }] },
        }),
        [
          'alter table "my_db"."public"."t" owner to "r""o"',
          'create index "t_v""c_idx" on "my_db"."public"."t" using hnsw ("v""c" vector_cosine_ops)',
        ],
        "supabase:",
      );
      expect([
        normalise(G.createSchemaSql('s"h')),
        normalise(G.dropSchemaCascadeSql('s"h')),
      ]).deep.equals([
        'create schema if not exists "s""h"',
        'drop schema if exists "s""h" cascade',
      ]);
    }),
  );

  test("@prd T-118.1 indexes come after the create and before the post-operations", () => {
    const common = {
      target: T,
      query: "select 1 as id, 2 as n",
      postOps: ["select 'post'"],
      postgres: {
        indexes: [
          { name: "ix_a", columns: ["id"] },
          { name: "ix_b", columns: ["n"] },
        ],
      },
    };
    const rest = [
      'create index "ix_a" on "my_db"."public"."t" using btree ("id")',
      'create index "ix_b" on "my_db"."public"."t" using btree ("n")',
      "select 'post'",
    ];
    for (const enumType of [TABLE, INCREMENTAL]) {
      expectInOrder(
        statements(G, { ...common, enumType }),
        ['create table "my_db"."public"."t" as select 1 as id, 2 as n', ...rest],
        `${sqlanvil.TableType[enumType]}:`,
      );
    }
    expectInOrder(
      statements(G, { ...common, enumType: VIEW, materialized: true }),
      ['create materialized view "my_db"."public"."t" as select 1 as id, 2 as n', ...rest],
      "matview:",
    );
  });

  test("@prd T-118.2 the index method is written in lower case, btree when unset", () => {
    const columns = ["id"];
    expectInOrder(
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id",
        postgres: {
          indexes: [
            { name: "i0", columns },
            { name: "i1", columns, method: BTREE },
            { name: "i2", columns, method: HASH },
            { name: "i3", columns, method: GIN },
            { name: "i4", columns, method: GIST },
            { name: "i5", columns, method: BRIN },
          ],
        },
      }),
      [
        'create index "i0" on "my_db"."public"."t" using btree ("id")',
        'create index "i1" on "my_db"."public"."t" using btree ("id")',
        'create index "i2" on "my_db"."public"."t" using hash ("id")',
        'create index "i3" on "my_db"."public"."t" using gin ("id")',
        'create index "i4" on "my_db"."public"."t" using gist ("id")',
        'create index "i5" on "my_db"."public"."t" using brin ("id")',
      ],
    );
  });

  test("@prd T-118.3 unique, opclass, include and where are written", () => {
    expectInOrder(
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id, 'a' as x, 'b' as y",
        postgres: {
          indexes: [
            { name: "i1", columns: ["x", "y"], method: GIN, opclass: "gin_trgm_ops" },
            {
              name: "i2",
              columns: ["id"],
              unique: true,
              include: ["x", "y"],
              where: "x is not null",
            },
          ],
        },
      }),
      [
        'create index "i1" on "my_db"."public"."t" using gin ("x" gin_trgm_ops, "y" gin_trgm_ops)',
        'create unique index "i2" on "my_db"."public"."t" using btree ("id") ' +
          'include ("x", "y") where (x is not null)',
      ],
    );
  });

  test("@prd T-118.4 an index without a name gets a derived one", () => {
    expectInOrder(
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id, 2 as n",
        postgres: { indexes: [{ columns: ["id"] }, { columns: ["n", "id"], unique: true }] },
      }),
      [
        'create index "t_id_idx" on "my_db"."public"."t" using btree ("id")',
        'create unique index "t_n_id_key" on "my_db"."public"."t" using btree ("n", "id")',
      ],
    );
  });

  test("@prd T-118.5 known-failing E-051 long derived names are shortened and stay different", () =>
    knownFailing("E-051", () => {
      const names = indexNames(
        statements(G, {
          enumType: TABLE,
          target: { schema: "public", name: "t".repeat(60) },
          query: "select 1 as id, 2 as n",
          postgres: {
            indexes: [{ columns: ["id"] }, { columns: ["n"] }, { columns: ["n"], unique: true }],
          },
        }),
      );
      expect(names.length, "create index statements").equals(3);
      if (Buffer.byteLength(names[0], "utf8") <= 63 && !names[0].endsWith("_idx")) {
        throw new SymptomSeen(`the shortened index name ${names[0]} does not end in _idx`);
      }
      for (const name of names) {
        expect(Buffer.byteLength(name, "utf8"), name).lte(63);
        expect(name.startsWith("tttttttttt"), name).equals(true);
      }
      expect(names[0].endsWith("_idx"), names[0]).equals(true);
      expect(names[1].endsWith("_idx"), names[1]).equals(true);
      expect(names[2].endsWith("_key"), names[2]).equals(true);
      expect(new Set(names).size, "different names").equals(3);
    }),
  );

  test("@prd T-118.6 known-failing E-051 the later of 2 equal derived names gets a number", () =>
    knownFailing("E-051", () => {
      const actual = statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id",
        postgres: { indexes: [{ columns: ["id"] }, { columns: ["id"], method: HASH }] },
      });
      const names = indexNames(actual);
      if (names.length === 2 && names.every((name) => name === "t_id_idx")) {
        throw new SymptomSeen("both indexes are named t_id_idx");
      }
      expectInOrder(actual, [
        'create index "t_id_idx" on "my_db"."public"."t" using btree ("id")',
        'create index "t_id_idx1" on "my_db"."public"."t" using hash ("id")',
      ]);
    }),
  );

  test("@prd T-119.1 a partitioned table is built through a staging table", () => {
    expectInOrder(
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id",
        postgres: {
          partition: {
            kind: Kind.RANGE,
            columns: ["id"],
            partitions: [{ name: "p0", values: "FROM (0) TO (100)" }],
          },
        },
      }),
      [
        'drop table if exists "my_db"."public"."t__sa_stage" cascade',
        'create unlogged table "my_db"."public"."t__sa_stage" as select 1 as id with no data',
        'drop table if exists "my_db"."public"."t" cascade',
        'create table "my_db"."public"."t" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id")',
        'create table "my_db"."public"."t__p0" partition of "my_db"."public"."t" ' +
          "for values FROM (0) TO (100)",
        'insert into "my_db"."public"."t" select * from (select 1 as id) as q',
        'drop table if exists "my_db"."public"."t__sa_stage" cascade',
      ],
    );
  });

  const usRegion = {
    kind: Kind.LIST,
    columns: ["region"],
    partitions: [{ name: "us", values: "IN ('us')" }],
  };

  test("@prd T-119.2 a sub-partition is created under its parent", () => {
    expectInOrder(
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id, 'us' as region",
        postgres: {
          partition: {
            kind: Kind.RANGE,
            columns: ["id"],
            partitions: [{ name: "p0", values: "FROM (0) TO (100)", subPartition: usRegion }],
          },
        },
      }),
      [
        'create table "my_db"."public"."t__p0" partition of "my_db"."public"."t" ' +
          'for values FROM (0) TO (100) partition by list ("region")',
        'create table "my_db"."public"."t__p0__us" partition of "my_db"."public"."t__p0" ' +
          "for values IN ('us')",
      ],
    );
  });

  test("@prd T-119.3 includeDefault creates a default child", () => {
    const withDefault = (includeDefault: boolean) =>
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id",
        postgres: { partition: { kind: Kind.RANGE, columns: ["id"], includeDefault } },
      });
    expectInOrder(withDefault(true), [
      'create table "my_db"."public"."t__default" partition of "my_db"."public"."t" default',
    ]);
    expectNone(withDefault(false), ["__default"]);
  });

  test("@prd T-119.4 the partition kind is range, list or hash, range when unset", () => {
    const kinds: Array<[any, string]> = [
      [undefined, 'partition by range ("id")'],
      [Kind.RANGE, 'partition by range ("id")'],
      [Kind.LIST, 'partition by list ("id")'],
      [Kind.HASH, 'partition by hash ("id")'],
    ];
    for (const [kind, ending] of kinds) {
      const partition: any = { columns: ["id"], includeDefault: false };
      if (kind !== undefined) {
        partition.kind = kind;
      }
      expectSome(
        statements(G, {
          enumType: TABLE,
          target: T,
          query: "select 1 as id",
          postgres: { partition },
        }),
        (statement) => statement.endsWith(ending),
        `ends with ${ending}`,
      );
    }
  });

  test("@prd T-119.5 the tablespace is on the partitioned parent", () => {
    expectInOrder(
      statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id",
        postgres: { tablespace: "disk2", partition: { kind: Kind.RANGE, columns: ["id"] } },
      }),
      [
        'create table "my_db"."public"."t" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id") tablespace "disk2"',
      ],
    );
  });

  test("@prd T-119.7 known-failing E-048 unlogged is on the leaf partitions only", () =>
    knownFailing("E-048", () => {
      const actual = statements(G, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id, 'us' as region",
        postgres: {
          unlogged: true,
          partition: {
            kind: Kind.RANGE,
            columns: ["id"],
            includeDefault: true,
            partitions: [
              { name: "p0", values: "FROM (0) TO (100)", subPartition: usRegion },
              { name: "p1", values: "FROM (100) TO (200)" },
            ],
          },
        },
      });
      const logged = actual.find((statement) =>
        statement.startsWith('create table "my_db"."public"."t__p0__us" '),
      );
      if (logged) {
        throw new SymptomSeen(logged);
      }
      expectInOrder(actual, [
        'create table "my_db"."public"."t" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id")',
        'create table "my_db"."public"."t__p0" partition of "my_db"."public"."t" ' +
          'for values FROM (0) TO (100) partition by list ("region")',
        'create unlogged table "my_db"."public"."t__p0__us" partition of ' +
          "\"my_db\".\"public\".\"t__p0\" for values IN ('us')",
        'create unlogged table "my_db"."public"."t__p1" partition of "my_db"."public"."t" ' +
          "for values FROM (100) TO (200)",
        'create unlogged table "my_db"."public"."t__default" partition of ' +
          '"my_db"."public"."t" default',
      ]);
    }),
  );

  test("@prd T-120.1 a view is dropped and created from its query", () => {
    expectInOrder(statements(G, { enumType: VIEW, target: T, query: "select 1 as id" }), [
      'drop view if exists "my_db"."public"."t" cascade',
      'create view "my_db"."public"."t" as select 1 as id',
    ]);
  });

  const matview = (postgres: any, more: any = {}) => ({
    enumType: VIEW,
    materialized: true,
    target: T,
    query: "select 1 as id",
    ...more,
    postgres,
  });

  test("@prd T-121.1 a materialized view is dropped, created and indexed", () => {
    expectInOrder(
      statements(G, matview({ indexes: [{ name: "ix", columns: ["id"] }] }), NO_REFRESH, {
        type: MetadataType.MATERIALIZED_VIEW,
      }),
      [
        'drop materialized view if exists "my_db"."public"."t" cascade',
        'create materialized view "my_db"."public"."t" as select 1 as id',
        'create index "ix" on "my_db"."public"."t" using btree ("id")',
      ],
    );
  });

  test("@prd T-121.2 noData ends the create statement with no data", () => {
    expectInOrder(statements(G, matview({ noData: true })), [
      'create materialized view "my_db"."public"."t" as select 1 as id with no data',
    ]);
  });

  test("@prd T-121.3 on_dependency_change refreshes an existing view in place", () => {
    expect(
      statements(
        G,
        matview(
          {
            refreshPolicy: "on_dependency_change",
            indexes: [{ name: "ix", columns: ["id"] }],
          },
          { preOps: ["select 'pre'"], postOps: ["select 'post'"] },
        ),
        NO_REFRESH,
        { type: MetadataType.MATERIALIZED_VIEW },
      ),
    ).deep.equals([
      "select 'pre'",
      'refresh materialized view "my_db"."public"."t"',
      "select 'post'",
    ]);
  });

  test("@prd T-121.4 a full refresh or no materialized view there means a rebuild", () => {
    const runs: { [name: string]: [any, any] } = {
      full_refresh: [{ fullRefresh: true }, { type: MetadataType.MATERIALIZED_VIEW }],
      nothing_there: [NO_REFRESH, undefined],
      a_table_there: [NO_REFRESH, { type: MetadataType.TABLE }],
    };
    for (const name of Object.keys(runs)) {
      const [runConfig, tableMetadata] = runs[name];
      const actual = statements(
        G,
        matview({ refreshPolicy: "on_dependency_change" }),
        runConfig,
        tableMetadata,
      );
      expectInOrder(
        actual,
        [
          'drop materialized view if exists "my_db"."public"."t" cascade',
          'create materialized view "my_db"."public"."t" as select 1 as id',
        ],
        `${name}:`,
      );
      expectNone(actual, ["refresh materialized view"], `${name}:`);
    }
  });

  const INC = {
    enumType: INCREMENTAL,
    target: T,
    query: "select 1 as id",
    incrementalQuery: "select 2 as id",
  };
  const PROTECTED = { ...INC, protected: true };
  const ID_METADATA = { type: MetadataType.TABLE, fields: [{ name: "id" }] };

  const expectAppended = (actual: string[]) => {
    expectInOrder(actual, [
      'insert into "my_db"."public"."t" ("id") select "id" from (select 2 as id) as insertions',
    ]);
    expectNone(actual, ["drop table", "create table"]);
  };
  const expectRebuilt = (actual: string[], what = "") => {
    expectInOrder(
      actual,
      [
        'drop table if exists "my_db"."public"."t" cascade',
        'create table "my_db"."public"."t" as select 1 as id',
      ],
      what,
    );
    expectNone(actual, ["insert into"], what);
  };

  test("@prd T-122.1 an existing table is appended to", () => {
    expectAppended(statements(G, INC, NO_REFRESH, ID_METADATA));
  });

  test("@prd T-122.2 nothing there, or no table, means the full build", () => {
    expectRebuilt(statements(G, INC, NO_REFRESH), "not passed:");
    for (const type of [MetadataType.VIEW, MetadataType.MATERIALIZED_VIEW]) {
      expectRebuilt(
        statements(G, INC, NO_REFRESH, { type, fields: [{ name: "id" }] }),
        `${MetadataType[type]}:`,
      );
    }
  });

  test("@prd T-122.3 a full refresh means the full build", () => {
    expectRebuilt(statements(G, INC, { fullRefresh: true }, ID_METADATA));
  });

  test("@prd T-122.4 a protected table is appended to in a full refresh", () => {
    expectAppended(statements(G, PROTECTED, { fullRefresh: true }, ID_METADATA));
  });

  test("@prd T-122.5 overrideProtected rebuilds a protected table", () => {
    expectRebuilt(
      statements(G, PROTECTED, { fullRefresh: true, overrideProtected: true }, ID_METADATA),
    );
  });

  test("@prd T-123.1 the full build uses the full-build query", () => {
    const actual = statements(G, INC);
    expectInOrder(actual, [
      'drop table if exists "my_db"."public"."t" cascade',
      'create table "my_db"."public"."t" as select 1 as id',
    ]);
    expectNone(actual, ["select 2 as id", "unique index"]);
  });

  test("@prd T-123.2 uniqueKey creates a unique index before the configured ones", () => {
    expectInOrder(
      statements(G, {
        enumType: INCREMENTAL,
        target: T,
        query: "select 1 as id, 2 as n",
        uniqueKey: ["id", "n"],
        postgres: { indexes: [{ name: "ix", columns: ["n"] }] },
      }),
      [
        'create table "my_db"."public"."t" as select 1 as id, 2 as n',
        'create unique index if not exists "pk_public_t" on "my_db"."public"."t" ("id", "n")',
        'create index "ix" on "my_db"."public"."t" using btree ("n")',
      ],
    );
  });

  test("@prd T-123.3 known-failing E-047 a partitioned incremental table is built as a partitioned table", () =>
    knownFailing("E-047", () => {
      const actual = statements(G, {
        ...INC,
        postgres: {
          partition: {
            kind: Kind.RANGE,
            columns: ["id"],
            partitions: [{ name: "p0", values: "FROM (0) TO (100)" }],
          },
        },
      });
      const plain = actual.find((statement) =>
        statement.startsWith('create table "my_db"."public"."t" as'),
      );
      if (plain && !actual.some((statement) => statement.includes("partition"))) {
        throw new SymptomSeen(`no partition in the full build: ${plain}`);
      }
      expectInOrder(actual, [
        'create unlogged table "my_db"."public"."t__sa_stage" as select 1 as id with no data',
        'drop table if exists "my_db"."public"."t" cascade',
        'create table "my_db"."public"."t" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id")',
        'create table "my_db"."public"."t__p0" partition of "my_db"."public"."t" ' +
          "for values FROM (0) TO (100)",
        'insert into "my_db"."public"."t" select * from (select 1 as id) as q',
        'drop table if exists "my_db"."public"."t__sa_stage" cascade',
      ]);
      expectNone(actual, ['create table "my_db"."public"."t" as', "select 2 as id"]);
    }),
  );

  test("@prd T-123.5 known-failing E-050 a long unique index name is shortened with a stable hash", () =>
    knownFailing("E-050", () => {
      const uniqueIndexName = (name: string): string => {
        const names = indexNames(
          statements(G, {
            enumType: INCREMENTAL,
            target: { schema: "public", name },
            query: "select 1 as id",
            uniqueKey: ["id"],
          }).filter((statement) => statement.startsWith("create unique index")),
        );
        expect(names.length, "unique indexes").equals(1);
        return names[0];
      };
      const first = `${"a".repeat(60)}x`;
      const second = `${"a".repeat(60)}y`;
      const ofFirst = [uniqueIndexName(first), uniqueIndexName(first)];
      const ofSecond = [uniqueIndexName(second), uniqueIndexName(second)];
      const bytes = Buffer.byteLength(ofFirst[0], "utf8");
      if (bytes > 63) {
        throw new SymptomSeen(`the unique index name is ${bytes} bytes long`);
      }
      for (const name of [...ofFirst, ...ofSecond]) {
        expect(Buffer.byteLength(name, "utf8"), name).lte(63);
        expect(name.startsWith("pk_public_aaaaaaaaaa"), name).equals(true);
      }
      expect(ofFirst[0]).equals(ofFirst[1]);
      expect(ofSecond[0]).equals(ofSecond[1]);
      expect(ofFirst[0]).not.equals(ofSecond[0]);
    }),
  );

  test("@prd T-124.1 an append names the existing columns in metadata order", () => {
    expect(
      statements(
        G,
        {
          enumType: INCREMENTAL,
          target: T,
          query: "select 1 as id, 2 as n, 3 as extra",
          incrementalQuery: "select 4 as n, 5 as id, 6 as extra",
        },
        NO_REFRESH,
        { type: MetadataType.TABLE, fields: [{ name: "id" }, { name: "n" }] },
      ),
    ).deep.equals([
      'insert into "my_db"."public"."t" ("id", "n") select "id", "n" from ' +
        "(select 4 as n, 5 as id, 6 as extra) as insertions",
    ]);
  });

  test("@prd T-124.2 without an incremental query the full-build query is appended", () => {
    expect(
      statements(
        G,
        { enumType: INCREMENTAL, target: T, query: "select 1 as id" },
        NO_REFRESH,
        ID_METADATA,
      ),
    ).deep.equals([
      'insert into "my_db"."public"."t" ("id") select "id" from (select 1 as id) as insertions',
    ]);
  });

  test("@prd T-124.3 metadata without columns selects everything", () => {
    expect(
      statements(G, INC, NO_REFRESH, { type: MetadataType.TABLE, fields: [] }),
    ).deep.equals(['insert into "my_db"."public"."t" select * from (select 2 as id) as insertions']);
  });

  test("@prd T-124.4 onSchemaChange changes nothing", () => {
    const { IGNORE, FAIL, EXTEND, SYNCHRONIZE } = sqlanvil.OnSchemaChange;
    for (const onSchemaChange of [undefined, IGNORE, FAIL, EXTEND, SYNCHRONIZE]) {
      const table = onSchemaChange === undefined ? INC : { ...INC, onSchemaChange };
      expect(
        statements(G, table, NO_REFRESH, ID_METADATA),
        `onSchemaChange ${onSchemaChange}`,
      ).deep.equals([
        'insert into "my_db"."public"."t" ("id") select "id" from (select 2 as id) as insertions',
      ]);
    }
  });

  test("@prd T-124.5 known-failing E-049 SQL after a query that ends in a line comment starts a new line", () =>
    knownFailing("E-049", () => {
      const common = { target: T, query: "select 1 as id -- note" };
      const fields = (...names: string[]) => ({
        type: MetadataType.TABLE,
        fields: names.map((name) => ({ name })),
      });
      const raw = (table: any, tableMetadata?: any): string[] =>
        publish(G, { ...common, ...table }, NO_REFRESH, tableMetadata).map(
          (task) => task.statement,
        );
      const each: { [name: string]: string[] } = {
        append: raw({ enumType: INCREMENTAL }, fields("id")),
        append_no_fields: raw({ enumType: INCREMENTAL }, fields()),
        upsert: raw({ enumType: INCREMENTAL, uniqueKey: ["id"] }, fields("id", "n")),
        partitioned: raw({
          enumType: TABLE,
          postgres: { partition: { kind: Kind.RANGE, columns: ["id"], includeDefault: true } },
        }),
        no_data_matview: raw({ enumType: VIEW, materialized: true, postgres: { noData: true } }),
        stub: [G.validationStubSql({ ...common, enumType: TABLE })],
      };
      const moreOnTheLine = (statement: string) => /-- note[^\r\n]/.test(statement);
      const swallowed = each.append.find(moreOnTheLine);
      if (swallowed) {
        throw new SymptomSeen(`the append holds more SQL after the note: ${swallowed}`);
      }
      for (const name of Object.keys(each)) {
        expectSome(
          each[name],
          (statement) => statement.includes("-- note"),
          `of ${name} holds the note`,
        );
        expect(each[name].filter(moreOnTheLine), `${name}: SQL after the note`).deep.equals([]);
      }
    }),
  );

  test("@prd T-125.1 a unique key makes the append an upsert", () => {
    expect(
      statements(
        G,
        {
          enumType: INCREMENTAL,
          target: T,
          query: "select 1 as id, 2 as a, 3 as b",
          uniqueKey: ["id"],
        },
        NO_REFRESH,
        { type: MetadataType.TABLE, fields: [{ name: "id" }, { name: "a" }, { name: "b" }] },
      ),
    ).deep.equals([
      'insert into "my_db"."public"."t" ("id", "a", "b") select "id", "a", "b" from ' +
        '(select 1 as id, 2 as a, 3 as b) as insertions on conflict ("id") do update set ' +
        '"a" = EXCLUDED."a", "b" = EXCLUDED."b"',
    ]);
  });

  const KEYED = { enumType: INCREMENTAL, target: T, query: "select 1 as id", uniqueKey: ["id"] };

  test("@prd T-125.2 an upsert with only key columns does nothing on conflict", () => {
    expect(statements(G, KEYED, NO_REFRESH, ID_METADATA)).deep.equals([
      'insert into "my_db"."public"."t" ("id") select "id" from (select 1 as id) as insertions ' +
        'on conflict ("id") do nothing',
    ]);
  });

  test("@prd T-125.3 metadata without columns gives no on conflict clause", () => {
    expect(
      statements(G, KEYED, NO_REFRESH, { type: MetadataType.TABLE, fields: [] }),
    ).deep.equals(['insert into "my_db"."public"."t" select * from (select 1 as id) as insertions']);
  });

  test("@prd T-126.1 pre-operations come before the build and post-operations after it", () => {
    for (const enumType of [TABLE, VIEW, INCREMENTAL]) {
      const what = sqlanvil.TableType[enumType];
      const actual = statements(G, {
        enumType,
        target: T,
        query: "select 1 as id",
        preOps: ["select 'pre1'", "select 'pre2'"],
        postOps: ["select 'post1'", "select 'post2'"],
      });
      expect(actual.slice(0, 2), what).deep.equals(["select 'pre1'", "select 'pre2'"]);
      expect(actual.slice(-2), what).deep.equals(["select 'post1'", "select 'post2'"]);
      const creates = actual
        .map((statement, index) => (statement.startsWith("create ") ? index : -1))
        .filter((index) => index >= 0);
      expect(creates.length, `${what}: create statements`).gte(1);
      for (const index of creates) {
        expect(index, what).gte(2);
        expect(index, what).lt(actual.length - 2);
      }
    }
  });

  const OPS = {
    enumType: INCREMENTAL,
    target: T,
    query: "select 1 as id",
    preOps: ["select 'pre'"],
    postOps: ["select 'post'"],
    incrementalPreOps: ["select 'inc pre'"],
    incrementalPostOps: ["select 'inc post'"],
  };
  const INCREMENTAL_OPS_STATEMENTS = [
    "select 'inc pre'",
    'insert into "my_db"."public"."t" ("id") select "id" from (select 1 as id) as insertions',
    "select 'inc post'",
  ];

  test("@prd T-126.2 an append runs the incremental operations", () => {
    expect(statements(G, OPS, NO_REFRESH, ID_METADATA)).deep.equals(INCREMENTAL_OPS_STATEMENTS);
  });

  test("@prd T-126.3 known-failing E-068 the core version does not change the operations", () =>
    knownFailing("E-068", () => {
      const actual = statements(generator("postgres", "1.4.8"), OPS, NO_REFRESH, ID_METADATA);
      if (actual.includes("select 'pre'") && !actual.includes("select 'inc pre'")) {
        throw new SymptomSeen("the statements hold select 'pre' and not select 'inc pre'");
      }
      expect(actual).deep.equals(INCREMENTAL_OPS_STATEMENTS);
    }),
  );

  test("@prd T-127.1 an assertion is a view and a count of its rows", () => {
    const built = G.createAssertionTasks({
      target: { schema: "checks", name: "a1" },
      query: "select 1 as bad where false",
    });
    expect(
      built.map((task: any) => ({ type: task.type, statement: normalise(task.statement) })),
    ).deep.equals([
      { type: "statement", statement: 'drop view if exists "my_db"."checks"."a1" cascade' },
      {
        type: "statement",
        statement: 'create view "my_db"."checks"."a1" as select 1 as bad where false',
      },
      {
        type: "assertion",
        statement: 'select sum(1) as row_count from "my_db"."checks"."a1"',
      },
    ]);
  });

  test("@prd T-128.1 an export is 1 export task with its query", () => {
    const tasks = G.createExportTasks({ query: "select 1 as id" });
    expect(
      tasks.map((task: any) => ({ type: task.type, statement: normalise(task.statement) })),
    ).deep.equals([{ type: "export", statement: "select 1 as id" }]);
  });

  test("@prd T-128.2 an import is 1 import task without a statement", () => {
    const tasks = G.createImportTasks({ target: T, location: "s3://b/f.csv" });
    expect(tasks.length, "tasks").equals(1);
    expect(tasks[0].type).equals("import");
    // The statement is absent (no such key) or an empty text.
    if ("statement" in tasks[0]) {
      expect(tasks[0].statement).equals("");
    }
  });

  const SHADOW = { target: { schema: "shadow", name: "t" }, query: "select 1 as id" };

  test("@prd T-129.1 the stub of a view or a materialized view is a view", () => {
    for (const kind of [{ enumType: VIEW }, { enumType: VIEW, materialized: true }]) {
      expect(normalise(G.validationStubSql({ ...SHADOW, ...kind }))).equals(
        'create view "my_db"."shadow"."t" as select 1 as id',
      );
    }
  });

  test("@prd T-129.2 the stub of a table is an empty table", () => {
    for (const enumType of [TABLE, INCREMENTAL]) {
      expect(normalise(G.validationStubSql({ ...SHADOW, enumType }))).equals(
        'create table "my_db"."shadow"."t" as select 1 as id with no data',
      );
    }
  });

  test("@prd T-129.3 a shadow schema is created and dropped", () => {
    expect([
      normalise(G.createSchemaSql("shadow")),
      normalise(G.dropSchemaCascadeSql("shadow")),
    ]).deep.equals([
      'create schema if not exists "shadow"',
      'drop schema if exists "shadow" cascade',
    ]);
  });

  const SUPABASE_POSTGRES = {
    postgres: { fillfactor: 70, indexes: [{ name: "ix", columns: ["id"] }] },
  };

  test("@prd T-130.1 supabase.postgres is used when there is no postgres block", () => {
    expectInOrder(
      statements(GS, {
        enumType: TABLE,
        target: T,
        query: "select 1 as id",
        supabase: SUPABASE_POSTGRES,
      }),
      [
        'create table "my_db"."public"."t" with (fillfactor=70) as select 1 as id',
        'create index "ix" on "my_db"."public"."t" using btree ("id")',
      ],
    );
  });

  test("@prd T-130.2 a postgres block wins over supabase.postgres", () => {
    const actual = statements(GS, {
      enumType: TABLE,
      target: T,
      query: "select 1 as id",
      postgres: { fillfactor: 80 },
      supabase: SUPABASE_POSTGRES,
    });
    expectInOrder(actual, [
      'create table "my_db"."public"."t" with (fillfactor=80) as select 1 as id',
    ]);
    expectNone(actual, ["fillfactor=70", "create index"]);
  });

  const SB = {
    target: T,
    query: "select 1 as id, null::vector(3) as emb",
    postOps: ["select 'post'"],
    postgres: { indexes: [{ name: "ix", columns: ["id"] }] },
    supabase: {
      ownerRole: "service_role",
      enableRls: true,
      publishToRealtime: true,
      vectors: [{ column: "emb", indexType: HNSW }],
    },
  };

  test("@prd T-131.1 the supabase block is applied after the indexes", () => {
    for (const enumType of [TABLE, INCREMENTAL]) {
      expectInOrder(
        statements(GS, { ...SB, enumType }),
        [
          'create index "ix" on "my_db"."public"."t" using btree ("id")',
          'alter table "my_db"."public"."t" owner to "service_role"',
          'alter table "my_db"."public"."t" enable row level security',
          "create extension if not exists vector cascade",
          'create index "t_emb_idx" on "my_db"."public"."t" using hnsw ("emb" vector_cosine_ops)',
          'alter table "my_db"."public"."t" replica identity full',
          'alter publication supabase_realtime add table "my_db"."public"."t"',
          "select 'post'",
        ],
        `${sqlanvil.TableType[enumType]}:`,
      );
    }
  });

  test("@prd T-131.2 an append applies nothing of the supabase block", () => {
    expectNone(
      statements(GS, { ...SB, enumType: INCREMENTAL }, NO_REFRESH, {
        type: MetadataType.TABLE,
        fields: [{ name: "id" }, { name: "emb" }],
      }),
      ["alter table", "alter publication", "create extension", "create index"],
    );
  });

  test("@prd T-131.3 unset or false settings give no statement", () => {
    const table = { enumType: TABLE, target: T, query: "select 1 as id" };
    for (const supabase of [
      undefined,
      {},
      { enableRls: false, publishToRealtime: false, vectors: [] as any[] },
    ]) {
      expectNone(
        statements(GS, supabase === undefined ? table : { ...table, supabase }),
        ["alter table", "alter publication", "create extension"],
        `${JSON.stringify(supabase)}:`,
      );
    }
  });

  const withVectors = (vectors: any[]) => ({
    enumType: TABLE,
    target: T,
    query: "select 1 as id",
    supabase: { vectors },
  });

  test("@prd T-132.1 the vector extension is created once, then 1 index per entry", () => {
    const actual = statements(
      GS,
      withVectors([
        { column: "e1", indexType: HNSW },
        { column: "e2", indexType: HNSW },
      ]),
    );
    expectInOrder(actual, [
      "create extension if not exists vector cascade",
      'create index "t_e1_idx" on "my_db"."public"."t" using hnsw ("e1" vector_cosine_ops)',
      'create index "t_e2_idx" on "my_db"."public"."t" using hnsw ("e2" vector_cosine_ops)',
    ]);
    expect(actual.filter((statement) => statement.includes("create extension")).length).equals(1);
  });

  test("@prd T-132.2 the index type is ivfflat or hnsw", () => {
    expectInOrder(
      statements(GS, withVectors([{ column: "emb", indexType: IVFFLAT }])),
      ['create index "t_emb_idx" on "my_db"."public"."t" using ivfflat ("emb" vector_cosine_ops)'],
      "ivf:",
    );
    expectInOrder(
      statements(GS, withVectors([{ column: "emb", indexType: HNSW }])),
      ['create index "t_emb_idx" on "my_db"."public"."t" using hnsw ("emb" vector_cosine_ops)'],
      "hnsw:",
    );
  });

  test("@prd T-132.3 params.opclass is the operator class", () => {
    expectInOrder(
      statements(
        GS,
        withVectors([
          { column: "e1", indexType: HNSW, params: { opclass: "vector_l2_ops" } },
          { column: "e2", indexType: HNSW, params: {} },
        ]),
      ),
      [
        'create index "t_e1_idx" on "my_db"."public"."t" using hnsw ("e1" vector_l2_ops)',
        'create index "t_e2_idx" on "my_db"."public"."t" using hnsw ("e2" vector_cosine_ops)',
      ],
    );
  });

  test("@prd T-132.4 the other params are in the with clause", () => {
    expectInOrder(
      statements(
        GS,
        withVectors([
          {
            column: "emb",
            indexType: HNSW,
            params: { opclass: "vector_l2_ops", m: "16", ef_construction: "64" },
          },
        ]),
      ),
      [
        'create index "t_emb_idx" on "my_db"."public"."t" using hnsw ("emb" vector_l2_ops) ' +
          "with (m = 16, ef_construction = 64)",
      ],
    );
  });

  test("@prd T-132.5 known-failing E-051 vector index names are derived as the other index names are", () =>
    knownFailing("E-051", () => {
      const sameColumn = statements(GS, {
        ...withVectors([{ column: "emb", indexType: HNSW }]),
        postgres: { indexes: [{ columns: ["emb"] }] },
      });
      const sameColumnNames = indexNames(sameColumn);
      if (
        sameColumnNames.length === 2 &&
        sameColumnNames.every((name) => name === "t_emb_idx")
      ) {
        throw new SymptomSeen("the vector index is named t_emb_idx, as the first index is");
      }
      expectInOrder(
        sameColumn,
        [
          'create index "t_emb_idx" on "my_db"."public"."t" using btree ("emb")',
          'create index "t_emb_idx1" on "my_db"."public"."t" using hnsw ("emb" vector_cosine_ops)',
        ],
        "same_column:",
      );
      const names = indexNames(
        statements(GS, {
          ...withVectors([{ column: "emb", indexType: HNSW }]),
          target: { schema: "public", name: "t".repeat(60) },
        }),
      );
      expect(names.length, "long_name: indexes").equals(1);
      expect(Buffer.byteLength(names[0], "utf8"), names[0]).lte(63);
      expect(names[0].endsWith("_idx"), names[0]).equals(true);
    }),
  );

  test("@prd T-133.2 known-failing E-067 the unused functions are gone", () =>
    knownFailing("E-067", () => {
      const values: string[] = [
        typeof (SupabaseDbAdapter.prototype as any).validatePublicationState,
        typeof (PostgresExecutionSql.prototype as any).baseTableType,
        typeof (PostgresExecutionSql.prototype as any).tableTypeAsSql,
        typeof (SupabaseExecutionSql.prototype as any).baseTableType,
        typeof (SupabaseExecutionSql.prototype as any).tableTypeAsSql,
      ];
      if (values[0] === "function") {
        throw new SymptomSeen("the value of validatePublicationState is function");
      }
      expect(values).deep.equals([
        "undefined",
        "undefined",
        "undefined",
        "undefined",
        "undefined",
      ]);
    }),
  );
});
