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

const TABLE_CREATED = /^create table "my_db"\."public"\."([^"]*)" as /;
const STAGING_CREATED = /^create unlogged table "my_db"\."public"\."([^"]*)" as /;
const PARTITION_CREATED = /^create (?:unlogged )?table "my_db"\."public"\."([^"]*)" partition of /;
const INDEX_CREATED = /^create (?:unique )?index "([^"]*)" on /;
const UNIQUE_INDEX_CREATED = /^create unique index "([^"]*)" on /;

/** The name each statement of one form creates, in order. */
function createdNames(actual: string[], form: RegExp): string[] {
  return actual
    .map((statement) => form.exec(statement))
    .filter((match) => !!match)
    .map((match) => match[1]);
}

/** The final name of each created relation: the one its `alter … rename to` statement gives. */
function finalNames(actual: string[], kind: "index" | "table", form: RegExp): string[] {
  return createdNames(actual, form).map((temporary) => {
    const start = `alter ${kind} "my_db"."public"."${temporary}" rename to "`;
    const rename = actual.find((statement) => statement.startsWith(start));
    if (!rename) {
      throw new Error(`no statement renames the ${kind} ${temporary}`);
    }
    return rename.slice(start.length, -1);
  });
}

function bytes(name: string): number {
  return Buffer.byteLength(name, "utf8");
}

const DROP_OLD = 'drop table if exists "my_db"."public"."t" cascade';
const RENAME_NEW = 'alter table "my_db"."public"."t__sa_new" rename to "t"';

/** The statement that gives an index its final name; the name is as SQL writes it. */
function renameIndex(name: string): string {
  return `alter index "my_db"."public"."${name}__sa_new" rename to "${name}"`;
}

/** The statement that gives a partition its final name. */
function renamePartition(name: string): string {
  return `alter table "my_db"."public"."${name}__sa_new" rename to "${name}"`;
}

suite("postgres generator", () => {
  test("@prd T-117.1 a table is built beside the old one, which is dropped before the rename", () => {
    const table = {
      enumType: TABLE,
      target: { schema: "public", name: "t" },
      query: "select 1 as id",
    };
    const tasks = publish(G, table, { fullRefresh: false });
    expectInOrder(
      tasks.map((task) => normalise(task.statement)),
      [
        'create table "my_db"."public"."t__sa_new" as select 1 as id',
        'drop table if exists "my_db"."public"."t" cascade',
        'alter table "my_db"."public"."t__sa_new" rename to "t"',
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
        'create unlogged table "my_db"."public"."t__sa_new" with (fillfactor=70) ' +
          'tablespace "disk2" as select 1 as id',
      ],
      "three_options:",
    );
    expectInOrder(
      statements(G, { ...table, postgres: { fillfactor: 80 } }),
      ['create table "my_db"."public"."t__sa_new" with (fillfactor=80) as select 1 as id'],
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
          'create table "my_db"."public"."t__sa_new" tablespace "d""k" as select 1 as id',
          'create index "i""x__sa_new" on "my_db"."public"."t__sa_new" using btree ("c""d") ' +
            'include ("e""f")',
          'alter index "my_db"."public"."i""x__sa_new" rename to "i""x"',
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
      for (const text of [
        'partition by range ("c""d")',
        '"t__p""0__sa_new"',
        'rename to "t__p""0"',
      ]) {
        expectSome(partitioned, (statement) => statement.includes(text), `holds ${text}`);
      }
      const uniqueKey = ['k"y'];
      const keyColumns = 'on "my_db"."public"."t__sa_new" ("k""y")';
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
          'create index "t_v""c_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
            '("v""c" vector_cosine_ops)',
          'alter index "my_db"."public"."t_v""c_idx__sa_new" rename to "t_v""c_idx"',
          'alter table "my_db"."public"."t" owner to "r""o"',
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

  test("@prd T-117.6 a relation, its partitions and its indexes are renamed after the drop", () => {
    const common = { enumType: TABLE, target: T, query: "select 1 as id" };
    const indexes = [
      { name: "ix", columns: ["id"] },
      { columns: ["id"], unique: true },
    ];
    expectInOrder(
      statements(G, { ...common, postgres: { indexes } }),
      [
        'create table "my_db"."public"."t__sa_new" as select 1 as id',
        'create index "ix__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'create unique index "t_id_key__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'drop table if exists "my_db"."public"."t" cascade',
        'alter table "my_db"."public"."t__sa_new" rename to "t"',
        'alter index "my_db"."public"."ix__sa_new" rename to "ix"',
        'alter index "my_db"."public"."t_id_key__sa_new" rename to "t_id_key"',
      ],
      "plain:",
    );
    expectInOrder(
      statements(G, {
        ...common,
        postgres: {
          indexes,
          partition: {
            kind: Kind.RANGE,
            columns: ["id"],
            partitions: [{ name: "p0", values: "FROM (0) TO (100)" }],
            includeDefault: true,
          },
        },
      }),
      [
        'insert into "my_db"."public"."t__sa_new" select * from (select 1 as id) as q',
        'create index "ix__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'create unique index "t_id_key__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'drop table if exists "my_db"."public"."t" cascade',
        'alter table "my_db"."public"."t__sa_new" rename to "t"',
        'alter table "my_db"."public"."t__p0__sa_new" rename to "t__p0"',
        'alter table "my_db"."public"."t__default__sa_new" rename to "t__default"',
        'alter index "my_db"."public"."ix__sa_new" rename to "ix"',
        'alter index "my_db"."public"."t_id_key__sa_new" rename to "t_id_key"',
      ],
      "partitioned:",
    );
  });

  test("@prd T-117.7 long temporary names are shortened, stay different and are stable", () => {
    const tableName = "a".repeat(60);
    const indexNames = [`${"i".repeat(60)}x`, `${"i".repeat(60)}y`];
    const table = {
      enumType: TABLE,
      target: { schema: "public", name: tableName },
      query: "select 1 as id",
      postgres: { indexes: indexNames.map((name) => ({ name, columns: ["id"] })) },
    };
    const actual = statements(G, table);
    const temporaryTables = createdNames(actual, TABLE_CREATED);
    const temporaryIndexes = createdNames(actual, INDEX_CREATED);
    expect(temporaryTables.length, "create table statements").equals(1);
    expect(temporaryIndexes.length, "create index statements").equals(2);
    const temporary = [...temporaryTables, ...temporaryIndexes];
    for (const name of temporary) {
      expect(bytes(name), name).lte(63);
      expect([tableName, ...indexNames].includes(name), `${name} is a final name`).equals(false);
    }
    expect(new Set(temporary).size, "different names").equals(3);
    expect(actual.filter((statement) => statement.includes(" rename to "))).deep.equals([
      `alter table "my_db"."public"."${temporary[0]}" rename to "${tableName}"`,
      `alter index "my_db"."public"."${temporary[1]}" rename to "${indexNames[0]}"`,
      `alter index "my_db"."public"."${temporary[2]}" rename to "${indexNames[1]}"`,
    ]);
    expect(statements(G, table), "the second publish").deep.equals(actual);
  });

  test("@prd T-118.1 indexes come after the create and before the drop of the old relation", () => {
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
    const indexes = [
      'create index "ix_a__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
      'create index "ix_b__sa_new" on "my_db"."public"."t__sa_new" using btree ("n")',
    ];
    for (const enumType of [TABLE, INCREMENTAL]) {
      expectInOrder(
        statements(G, { ...common, enumType }),
        [
          'create table "my_db"."public"."t__sa_new" as select 1 as id, 2 as n',
          ...indexes,
          'drop table if exists "my_db"."public"."t" cascade',
          "select 'post'",
        ],
        `${sqlanvil.TableType[enumType]}:`,
      );
    }
    expectInOrder(
      statements(G, { ...common, enumType: VIEW, materialized: true }),
      [
        'create materialized view "my_db"."public"."t__sa_new" as select 1 as id, 2 as n',
        ...indexes,
        'drop materialized view if exists "my_db"."public"."t" cascade',
        "select 'post'",
      ],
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
        'create index "i0__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'create index "i1__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'create index "i2__sa_new" on "my_db"."public"."t__sa_new" using hash ("id")',
        'create index "i3__sa_new" on "my_db"."public"."t__sa_new" using gin ("id")',
        'create index "i4__sa_new" on "my_db"."public"."t__sa_new" using gist ("id")',
        'create index "i5__sa_new" on "my_db"."public"."t__sa_new" using brin ("id")',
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
        'create index "i1__sa_new" on "my_db"."public"."t__sa_new" using gin ' +
          '("x" gin_trgm_ops, "y" gin_trgm_ops)',
        'create unique index "i2__sa_new" on "my_db"."public"."t__sa_new" using btree ("id") ' +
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
        'create index "t_id_idx__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'create unique index "t_n_id_key__sa_new" on "my_db"."public"."t__sa_new" using btree ' +
          '("n", "id")',
        renameIndex("t_id_idx"),
        renameIndex("t_n_id_key"),
      ],
    );
  });

  test("@prd T-118.5 long derived names are shortened and stay different", () => {
    const names = finalNames(
      statements(G, {
        enumType: TABLE,
        target: { schema: "public", name: "t".repeat(60) },
        query: "select 1 as id, 2 as n",
        postgres: {
          indexes: [{ columns: ["id"] }, { columns: ["n"] }, { columns: ["n"], unique: true }],
        },
      }),
      "index",
      INDEX_CREATED,
    );
    expect(names.length, "create index statements").equals(3);
    for (const name of names) {
      expect(bytes(name), name).lte(63);
      expect(name.startsWith("tttttttttt"), name).equals(true);
    }
    expect(names[0].endsWith("_idx"), names[0]).equals(true);
    expect(names[1].endsWith("_idx"), names[1]).equals(true);
    expect(names[2].endsWith("_key"), names[2]).equals(true);
    expect(new Set(names).size, "different names").equals(3);
  });

  test("@prd T-118.6 the later of 2 equal derived names gets a number", () => {
    const actual = statements(G, {
      enumType: TABLE,
      target: T,
      query: "select 1 as id",
      postgres: { indexes: [{ columns: ["id"] }, { columns: ["id"], method: HASH }] },
    });
    expectInOrder(actual, [
      'create index "t_id_idx__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
      'create index "t_id_idx1__sa_new" on "my_db"."public"."t__sa_new" using hash ("id")',
      renameIndex("t_id_idx"),
      renameIndex("t_id_idx1"),
    ]);
  });

  test("@prd T-118.7 a shortened name has a stable hash that differs between tables", () => {
    /** The final index names of a table, the same in 2 publishes by 2 new generators. */
    const indexNames = (name: string, indexes: any[]): string[] => {
      const table = {
        enumType: TABLE,
        target: { schema: "public", name },
        query: "select 1 as id",
        postgres: { indexes },
      };
      const [first, second] = [generator(), generator()].map((gen) =>
        finalNames(statements(gen, table), "index", INDEX_CREATED),
      );
      expect(first.length, `indexes of ${name}`).equals(indexes.length);
      expect(second, `the second publish of ${name}`).deep.equals(first);
      for (const indexName of first) {
        expect(bytes(indexName), indexName).lte(63);
      }
      return first;
    };

    const [ofFirst] = indexNames(`${"u".repeat(60)}x`, [{ columns: ["id"] }]);
    const [ofSecond] = indexNames(`${"u".repeat(60)}y`, [{ columns: ["id"] }]);
    for (const name of [ofFirst, ofSecond]) {
      expect(name.startsWith("uuuuuuuuuu"), name).equals(true);
      expect(name.endsWith("_idx"), name).equals(true);
    }
    expect(ofFirst).not.equals(ofSecond);

    const sameColumn = indexNames("t".repeat(60), [
      { columns: ["id"] },
      { columns: ["id"], method: HASH },
    ]);
    for (const name of sameColumn) {
      expect(name.startsWith("tttttttttt"), name).equals(true);
    }
    expect(sameColumn[0].endsWith("_idx"), sameColumn[0]).equals(true);
    expect(sameColumn[1].endsWith("_idx1"), sameColumn[1]).equals(true);

    const [twoByteLetters] = indexNames("\u00e9".repeat(30), [{ columns: ["id"], unique: true }]);
    expect(twoByteLetters.startsWith("\u00e9".repeat(10)), twoByteLetters).equals(true);
    expect(twoByteLetters.endsWith("_key"), twoByteLetters).equals(true);
    expect(twoByteLetters.includes("\ufffd"), twoByteLetters).equals(false);
  });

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
        'create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id")',
        'create table "my_db"."public"."t__p0__sa_new" partition of "my_db"."public"."t__sa_new" ' +
          "for values FROM (0) TO (100)",
        'insert into "my_db"."public"."t__sa_new" select * from (select 1 as id) as q',
        'drop table if exists "my_db"."public"."t__sa_stage" cascade',
        DROP_OLD,
        RENAME_NEW,
        renamePartition("t__p0"),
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
        'create table "my_db"."public"."t__p0__sa_new" partition of "my_db"."public"."t__sa_new" ' +
          'for values FROM (0) TO (100) partition by list ("region")',
        'create table "my_db"."public"."t__p0__us__sa_new" partition of ' +
          "\"my_db\".\"public\".\"t__p0__sa_new\" for values IN ('us')",
        renamePartition("t__p0"),
        renamePartition("t__p0__us"),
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
      'create table "my_db"."public"."t__default__sa_new" partition of ' +
        '"my_db"."public"."t__sa_new" default',
      renamePartition("t__default"),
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
        'create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" ' +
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
        statement.startsWith('create table "my_db"."public"."t__p0__us__sa_new" '),
      );
      if (logged) {
        throw new SymptomSeen(logged);
      }
      expectInOrder(actual, [
        'create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id")',
        'create table "my_db"."public"."t__p0__sa_new" partition of "my_db"."public"."t__sa_new" ' +
          'for values FROM (0) TO (100) partition by list ("region")',
        'create unlogged table "my_db"."public"."t__p0__us__sa_new" partition of ' +
          "\"my_db\".\"public\".\"t__p0__sa_new\" for values IN ('us')",
        'create unlogged table "my_db"."public"."t__p1__sa_new" partition of ' +
          '"my_db"."public"."t__sa_new" for values FROM (100) TO (200)',
        'create unlogged table "my_db"."public"."t__default__sa_new" partition of ' +
          '"my_db"."public"."t__sa_new" default',
      ]);
    }),
  );

  test("@prd T-119.8 long staging and partition names are shortened and stay different", () => {
    /** Publishes a table twice and gives its staging name and the final names of its partitions. */
    const namesOf = (name: string, partition: any) => {
      const table = {
        enumType: TABLE,
        target: { schema: "public", name },
        query: "select 1 as id, 'eu' as region",
        postgres: { partition: { kind: Kind.LIST, columns: ["region"], ...partition } },
      };
      const actual = statements(G, table);
      expect(statements(G, table), `${name}: the second publish`).deep.equals(actual);
      const staging = createdNames(actual, STAGING_CREATED);
      expect(staging.length, `${name}: create unlogged table statements`).equals(1);
      const partitions = finalNames(actual, "table", PARTITION_CREATED);
      for (const each of [...staging, ...partitions]) {
        expect(bytes(each), each).lte(63);
      }
      return { staging: staging[0], partitions };
    };
    const eu = { name: "eu", values: "IN ('eu')" };

    const longTable = "a".repeat(63);
    const long = namesOf(longTable, { partitions: [eu], includeDefault: true });
    expect(long.partitions.length, "long: partitions").equals(2);
    const longNames = [long.staging, ...long.partitions];
    expect(new Set(longNames).size, "long: different names").equals(3);
    for (const name of longNames) {
      expect(name, "long: a name").not.equals(longTable);
      expect(name.startsWith("aaaaaaaaaa"), name).equals(true);
    }

    const clash = namesOf("b".repeat(50), {
      partitions: [
        { name: "region_north_1", values: "IN ('n1')" },
        { name: "region_north_2", values: "IN ('n2')" },
      ],
    });
    expect(clash.partitions.length, "clash: partitions").equals(2);
    expect(new Set(clash.partitions).size, "clash: different names").equals(2);
    for (const name of clash.partitions) {
      expect(name.startsWith("bbbbbbbbbb"), name).equals(true);
    }

    expect(namesOf("t", { partitions: [eu] })).deep.equals({
      staging: "t__sa_stage",
      partitions: ["t__eu"],
    });
  });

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

  test("@prd T-121.1 a materialized view is built and indexed beside the old one", () => {
    expectInOrder(
      statements(G, matview({ indexes: [{ name: "ix", columns: ["id"] }] }), NO_REFRESH, {
        type: MetadataType.MATERIALIZED_VIEW,
      }),
      [
        'create materialized view "my_db"."public"."t__sa_new" as select 1 as id',
        'create index "ix__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
        'drop materialized view if exists "my_db"."public"."t" cascade',
        'alter materialized view "my_db"."public"."t__sa_new" rename to "t"',
        renameIndex("ix"),
      ],
    );
  });

  test("@prd T-121.2 noData ends the create statement with no data", () => {
    expectInOrder(statements(G, matview({ noData: true })), [
      'create materialized view "my_db"."public"."t__sa_new" as select 1 as id with no data',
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
          'create materialized view "my_db"."public"."t__sa_new" as select 1 as id',
          'drop materialized view if exists "my_db"."public"."t" cascade',
          'alter materialized view "my_db"."public"."t__sa_new" rename to "t"',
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
      ['create table "my_db"."public"."t__sa_new" as select 1 as id', DROP_OLD, RENAME_NEW],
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
      'create table "my_db"."public"."t__sa_new" as select 1 as id',
      DROP_OLD,
      RENAME_NEW,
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
        'create table "my_db"."public"."t__sa_new" as select 1 as id, 2 as n',
        'create unique index "pk_public_t__sa_new" on "my_db"."public"."t__sa_new" ("id", "n")',
        'create index "ix__sa_new" on "my_db"."public"."t__sa_new" using btree ("n")',
        DROP_OLD,
        RENAME_NEW,
        renameIndex("pk_public_t"),
        renameIndex("ix"),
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
        statement.startsWith('create table "my_db"."public"."t__sa_new" as'),
      );
      if (plain && !actual.some((statement) => statement.includes("partition"))) {
        throw new SymptomSeen(`no partition in the full build: ${plain}`);
      }
      expectInOrder(actual, [
        'create unlogged table "my_db"."public"."t__sa_stage" as select 1 as id with no data',
        'create table "my_db"."public"."t__sa_new" (like "my_db"."public"."t__sa_stage" ' +
          'including defaults) partition by range ("id")',
        'create table "my_db"."public"."t__p0__sa_new" partition of "my_db"."public"."t__sa_new" ' +
          "for values FROM (0) TO (100)",
        'insert into "my_db"."public"."t__sa_new" select * from (select 1 as id) as q',
        'drop table if exists "my_db"."public"."t__sa_stage" cascade',
        DROP_OLD,
        RENAME_NEW,
        renamePartition("t__p0"),
      ]);
      expectNone(actual, [
        'create table "my_db"."public"."t" as',
        'create table "my_db"."public"."t__sa_new" as',
        "select 2 as id",
      ]);
    }),
  );

  test("@prd T-123.5 a long unique index name is shortened with a stable hash", () => {
    const uniqueIndexName = (name: string): string => {
      const names = finalNames(
        statements(G, {
          enumType: INCREMENTAL,
          target: { schema: "public", name },
          query: "select 1 as id",
          uniqueKey: ["id"],
        }),
        "index",
        UNIQUE_INDEX_CREATED,
      );
      expect(names.length, "unique indexes").equals(1);
      return names[0];
    };
    const first = `${"a".repeat(60)}x`;
    const second = `${"a".repeat(60)}y`;
    const ofFirst = [uniqueIndexName(first), uniqueIndexName(first)];
    const ofSecond = [uniqueIndexName(second), uniqueIndexName(second)];
    for (const name of [...ofFirst, ...ofSecond]) {
      expect(bytes(name), name).lte(63);
      expect(name.startsWith("pk_public_aaaaaaaaaa"), name).equals(true);
    }
    expect(ofFirst[0]).equals(ofFirst[1]);
    expect(ofSecond[0]).equals(ofSecond[1]);
    expect(ofFirst[0]).not.equals(ofSecond[0]);
  });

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
        'create table "my_db"."public"."t__sa_new" with (fillfactor=70) as select 1 as id',
        'create index "ix__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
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
      'create table "my_db"."public"."t__sa_new" with (fillfactor=80) as select 1 as id',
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

  test("@prd T-131.1 the supabase block is applied after the renames", () => {
    for (const enumType of [TABLE, INCREMENTAL]) {
      expectInOrder(
        statements(GS, { ...SB, enumType }),
        [
          "create extension if not exists vector cascade",
          'create table "my_db"."public"."t__sa_new" as select 1 as id, null::vector(3) as emb',
          'create index "ix__sa_new" on "my_db"."public"."t__sa_new" using btree ("id")',
          'create index "t_emb_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
            '("emb" vector_cosine_ops)',
          DROP_OLD,
          RENAME_NEW,
          renameIndex("ix"),
          renameIndex("t_emb_idx"),
          'alter table "my_db"."public"."t" owner to "service_role"',
          'alter table "my_db"."public"."t" enable row level security',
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
        [
          "owner to",
          "row level security",
          "replica identity",
          "alter publication",
          "create extension",
        ],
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
    const actual = statements(GS, {
      ...withVectors([
        { column: "e1", indexType: HNSW },
        { column: "e2", indexType: HNSW },
      ]),
      preOps: ["select 'pre'"],
    });
    expectInOrder(actual, [
      "select 'pre'",
      "create extension if not exists vector cascade",
      'create table "my_db"."public"."t__sa_new" as select 1 as id',
      'create index "t_e1_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
        '("e1" vector_cosine_ops)',
      'create index "t_e2_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
        '("e2" vector_cosine_ops)',
      DROP_OLD,
      RENAME_NEW,
      renameIndex("t_e1_idx"),
      renameIndex("t_e2_idx"),
    ]);
    expect(actual.filter((statement) => statement.includes("create extension")).length).equals(1);
  });

  test("@prd T-132.2 the index type is ivfflat or hnsw", () => {
    expectInOrder(
      statements(GS, withVectors([{ column: "emb", indexType: IVFFLAT }])),
      [
        'create index "t_emb_idx__sa_new" on "my_db"."public"."t__sa_new" using ivfflat ' +
          '("emb" vector_cosine_ops)',
      ],
      "ivf:",
    );
    expectInOrder(
      statements(GS, withVectors([{ column: "emb", indexType: HNSW }])),
      [
        'create index "t_emb_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
          '("emb" vector_cosine_ops)',
      ],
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
        'create index "t_e1_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
          '("e1" vector_l2_ops)',
        'create index "t_e2_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
          '("e2" vector_cosine_ops)',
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
        'create index "t_emb_idx__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
          '("emb" vector_l2_ops) with (m = 16, ef_construction = 64)',
      ],
    );
  });

  test("@prd T-132.5 vector index names are derived as the other index names are", () => {
    const sameColumn = statements(GS, {
      ...withVectors([{ column: "emb", indexType: HNSW }]),
      postgres: { indexes: [{ columns: ["emb"] }] },
    });
    expectInOrder(
      sameColumn,
      [
        'create index "t_emb_idx__sa_new" on "my_db"."public"."t__sa_new" using btree ("emb")',
        'create index "t_emb_idx1__sa_new" on "my_db"."public"."t__sa_new" using hnsw ' +
          '("emb" vector_cosine_ops)',
        renameIndex("t_emb_idx"),
        renameIndex("t_emb_idx1"),
      ],
      "same_column:",
    );
    const names = finalNames(
      statements(GS, {
        ...withVectors([{ column: "emb", indexType: HNSW }]),
        target: { schema: "public", name: "t".repeat(60) },
      }),
      "index",
      INDEX_CREATED,
    );
    expect(names.length, "long_name: indexes").equals(1);
    expect(bytes(names[0]), names[0]).lte(63);
    expect(names[0].endsWith("_idx"), names[0]).equals(true);
  });

  test("@prd T-132.6 shortened vector index names differ between tables", () => {
    const [ofFirst, ofSecond] = ["x", "y"].map((last) => {
      const names = finalNames(
        statements(GS, {
          ...withVectors([{ column: "emb", indexType: HNSW }]),
          target: { schema: "public", name: `${"u".repeat(60)}${last}` },
        }),
        "index",
        INDEX_CREATED,
      );
      expect(names.length, `indexes of the table that ends in ${last}`).equals(1);
      return names[0];
    });
    for (const name of [ofFirst, ofSecond]) {
      expect(bytes(name), name).lte(63);
      expect(name.startsWith("uuuuuuuuuu"), name).equals(true);
      expect(name.endsWith("_idx"), name).equals(true);
    }
    expect(ofFirst).not.equals(ofSecond);
  });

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
