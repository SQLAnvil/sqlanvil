import { expect } from "chai";
import {
  captureConsoleErrors,
  installCore,
  makeTempDir,
  rejection,
  removeDir,
  runProject,
  sleep,
  unique,
  waitUntil,
  withProject,
} from "./helpers";
import { knownFailing, SymptomSeen, unlessRejectedWith } from "./known_failing";

import { ExecutionSql } from "sa/cli/api/dbadapters/execution_sql";
import { PostgresDbAdapter } from "sa/cli/api/dbadapters/postgres";
import { SupabaseDbAdapter } from "sa/cli/api/dbadapters/supabase";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";
import { PostgresFixture } from "sa/tools/postgres/postgres_fixture";

const CASE = { timeout: 120000 };
const { TABLE, INCREMENTAL } = sqlanvil.TableType;
const MetadataType = sqlanvil.TableMetadata.Type;
const { SUCCESS, FAILURE } = sqlanvil.QueryEvaluation.QueryEvaluationStatus;

/** What a case gets: its new schema S, the adapter a, and a way to make more adapters. */
interface ICase {
  S: string;
  a: any;
  /** Runs one statement of the test's own, on a connection of its own, and gives its rows. */
  sql: (statement: string, params?: any[]) => Promise<any[]>;
  /** Makes another adapter, closed after the case. */
  adapter: (options?: any, credentials?: any) => Promise<any>;
  /** Registers a clean-up statement, run after the case, before S is dropped. */
  afterwards: (statement: string) => void;
}

function connection(): any {
  return {
    host: PostgresFixture.host,
    port: PostgresFixture.port,
    user: PostgresFixture.user,
    password: PostgresFixture.password,
    database: PostgresFixture.database,
    sslMode: "disable",
  };
}

/** Runs one case with a schema of its own, and cleans up after it whatever happens. */
async function inCase(fn: (context: ICase) => Promise<void>): Promise<void> {
  const S = `sa_prd_postgres_${unique()}`;
  const adapters: any[] = [];
  const cleanUps: string[] = [];
  const admin: any = await PostgresDbAdapter.create(connection());
  const sql = async (statement: string, params?: any[]): Promise<any[]> =>
    (await admin.execute(statement, params ? { params } : {})).rows;
  const adapter = async (options?: any, credentials: any = {}) => {
    const all = { ...connection(), ...credentials };
    const made = options
      ? await PostgresDbAdapter.create(all, options)
      : await PostgresDbAdapter.create(all);
    adapters.push(made);
    return made;
  };
  try {
    await sql(`create schema ${S}`);
    await fn({
      S,
      a: await adapter(),
      sql,
      adapter,
      afterwards: (statement) => cleanUps.push(statement),
    });
  } finally {
    for (const statement of [...cleanUps, `drop schema if exists ${S} cascade`]) {
      try {
        await sql(statement);
      } catch (e) {
        process.stdout.write(`clean-up failed: ${statement}: ${(e as Error).message}\n`);
      }
    }
    for (const made of [...adapters, admin]) {
      await made.close();
    }
  }
}

async function relationExists(context: ICase, name: string, schema = context.S): Promise<boolean> {
  const rows = await context.sql(
    "select 1 as found from pg_catalog.pg_class c join pg_catalog.pg_namespace n " +
      "on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2",
    [schema, name],
  );
  return rows.length > 0;
}

/** The names of all relations of S, of every kind, indexes included. */
async function relationNames(context: ICase): Promise<string[]> {
  const rows = await context.sql(
    "select c.relname::text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n " +
      "on n.oid = c.relnamespace where n.nspname = $1 order by 1",
    [context.S],
  );
  return rows.map((row) => row.name);
}

async function schemaExists(context: ICase, name: string): Promise<boolean> {
  const rows = await context.sql(
    "select 1 as found from pg_catalog.pg_namespace where nspname = $1",
    [name],
  );
  return rows.length > 0;
}

/** The comment of a relation of S, or null. */
async function relationComment(context: ICase, name: string): Promise<string | null> {
  const rows = await context.sql(
    "select pg_catalog.obj_description(c.oid, 'pg_class') as comment from pg_catalog.pg_class c " +
      "join pg_catalog.pg_namespace n on n.oid = c.relnamespace " +
      "where n.nspname = $1 and c.relname = $2",
    [context.S, name],
  );
  expect(rows.length, `relations named ${name}`).equals(1);
  return rows[0].comment;
}

/** The comment of a column of a relation of S, or null. */
async function columnComment(
  context: ICase,
  name: string,
  column: string,
): Promise<string | null> {
  const rows = await context.sql(
    "select pg_catalog.col_description(c.oid, a.attnum) as comment from pg_catalog.pg_class c " +
      "join pg_catalog.pg_namespace n on n.oid = c.relnamespace " +
      "join pg_catalog.pg_attribute a on a.attrelid = c.oid " +
      "where n.nspname = $1 and c.relname = $2 and a.attname = $3",
    [context.S, name, column],
  );
  expect(rows.length, `columns named ${column}`).equals(1);
  return rows[0].comment;
}

/** Makes one relation of each kind in S: t, p, v, m and f. */
async function makeKinds(context: ICase) {
  const { S, sql } = context;
  const server = `sa_prd_postgres_server_${unique()}`;
  await sql(`create table ${S}.t as select 1 as id`);
  await sql(`create table ${S}.p (id int) partition by range (id)`);
  await sql(`create view ${S}.v as select 1 as id`);
  await sql(`create materialized view ${S}.m as select 1 as id`);
  await sql("create extension if not exists postgres_fdw");
  context.afterwards(`drop server if exists ${server} cascade`);
  await sql(
    `create server ${server} foreign data wrapper postgres_fdw options (dbname 'postgres')`,
  );
  await sql(
    `create foreign table ${S}.f (id int) server ${server} options (table_name 'nothing_here')`,
  );
}

const KIND_TYPES: { [name: string]: number } = {
  t: MetadataType.TABLE,
  p: MetadataType.TABLE,
  v: MetadataType.VIEW,
  m: MetadataType.MATERIALIZED_VIEW,
  f: MetadataType.EXTERNAL,
};

/** A second schema S2, made and dropped like S, that holds the table other. */
async function makeSecondSchema(context: ICase): Promise<string> {
  const S2 = `sa_prd_postgres_${unique()}`;
  context.afterwards(`drop schema if exists ${S2} cascade`);
  await context.sql(`create schema ${S2}`);
  await context.sql(`create table ${S2}.other (id int)`);
  return S2;
}

function warehouseGenerator(): any {
  return new ExecutionSql({ warehouse: "postgres" } as any, "3.3.0");
}

/** Runs the statement of every task through the adapter, in order. */
async function runTasks(a: any, tasks: any[]) {
  for (const task of tasks) {
    await a.execute(task.statement);
  }
}

suite("postgres warehouse", ({ before, after }) => {
  let coreDir: string;

  before("refuse a database that a variable names", () => {
    for (const name of ["PG_HOST", "PG_CONNECTION_STRING", "SUPABASE_HOST"]) {
      if (process.env[name]) {
        throw new Error(`${name} is set: this suite runs only on its own container`);
      }
    }
  });

  // One container on port 5436, started before the first case and stopped after the last.
  // tslint:disable-next-line: no-unused-expression
  new PostgresFixture(5436, before, after);

  before("install core once", CASE, async () => {
    coreDir = makeTempDir("sa-prd-postgres-core-");
    await installCore(coreDir);
  });

  after("remove the installed core", () => {
    if (coreDir) {
      removeDir(coreDir);
    }
  });

  test("@prd T-101.1 create resolves on a working connection", CASE, async () => {
    const a = await PostgresDbAdapter.create(connection());
    await a.close();
  });

  test("@prd T-101.5 known-failing E-058 defaultSchema comes first in the search path", CASE, () =>
    knownFailing("E-058", () =>
      inCase(async ({ S, a, sql, adapter }) => {
        await sql(`create table ${S}.t as select 5 as n`);
        const b = await adapter(undefined, { defaultSchema: S });
        const found = await unlessRejectedWith<any>(
          'relation "t" does not exist',
          b.execute("select n from t"),
        );
        expect(found.rows).deep.equals([{ n: 5 }]);
        const ofA = (await a.execute("show search_path")).rows[0].search_path;
        const ofB = (await b.execute("show search_path")).rows[0].search_path;
        const first = [S, `"${S}"`].find((name) => ofB.startsWith(`${name},`));
        expect(first, `b's search path starts with S and a comma: ${ofB}`).not.equals(undefined);
        expect(ofB.slice(first.length + 1).trimStart()).equals(ofA);
      }),
    ),
  );

  test("@prd T-101.9 a wait for a free connection has no 30 second limit", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 1 });
      const [, second] = await Promise.all([
        a.execute("select pg_sleep(35) as s"),
        a.execute("select 1 as n"),
      ]);
      expect(second.rows).deep.equals([{ n: 1 }]);
    }),
  );

  const distinctPids = async (a: any, times: number, statement: string): Promise<number> => {
    const results = await Promise.all(
      Array.from({ length: times }, () => a.execute(statement) as Promise<any>),
    );
    expect(results.length, "resolved").equals(times);
    return new Set(results.map((result) => result.rows[0].pid)).size;
  };

  test("@prd T-103.1 concurrencyLimit caps the connections", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 2 });
      const pids = await distinctPids(
        a,
        6,
        "select pg_backend_pid() as pid, pg_sleep(0.2) as s",
      );
      expect(pids).lte(2);
    }),
  );

  test("@prd T-103.2 without concurrencyLimit there are at most 10 connections", CASE, () =>
    inCase(async ({ a }) => {
      const statement = "select pg_backend_pid() as pid, pg_sleep(0.5) as s";
      expect(await distinctPids(a, 15, statement), "PostgresDbAdapter").lte(10);
      const supabase: any = await SupabaseDbAdapter.create(connection());
      try {
        expect(await distinctPids(supabase, 15, statement), "SupabaseDbAdapter").lte(10);
      } finally {
        await supabase.close();
      }
    }),
  );

  test("@prd T-104.1 rows are plain objects and metadata is empty", CASE, () =>
    inCase(async ({ a }) => {
      const result = await a.execute(
        "select 1 as id, 'x' as name union all select 2, 'y' order by id",
      );
      expect(result.rows).deep.equals([
        { id: 1, name: "x" },
        { id: 2, name: "y" },
      ]);
      expect(result.metadata).deep.equals({});
    }),
  );

  test("@prd T-104.2 without options at most 1000 rows and 1 MiB come back", CASE, () =>
    inCase(async ({ a }) => {
      const many = await a.execute("select g as n from generate_series(1, 1500) as g order by g");
      expect(many.rows.length).equals(1000);
      expect(many.rows[many.rows.length - 1]).deep.equals({ n: 1000 });
      const large = await a.execute(
        "select g as n, repeat('x', 600000) as pad from generate_series(1, 5) as g order by g",
      );
      expect(large.rows.length).lt(5);
    }),
  );

  const FIVE = "select g as n from generate_series(1, 5) as g order by g";

  test("@prd T-104.3 rowLimit gives the first rows", CASE, () =>
    inCase(async ({ a }) => {
      const result = await a.execute(FIVE, { rowLimit: 2 });
      expect(result.rows).deep.equals([{ n: 1 }, { n: 2 }]);
    }),
  );

  test("@prd T-104.4 byteLimit leaves out the row that reaches it", CASE, () =>
    inCase(async ({ a }) => {
      expect((await a.execute(FIVE, { byteLimit: 1 })).rows).deep.equals([]);
    }),
  );

  test("@prd T-104.5 options without limits give every row", CASE, () =>
    inCase(async ({ a }) => {
      const { rows } = await a.execute(
        "select g as n from generate_series(1, 1500) as g order by g",
        {},
      );
      expect(rows.length).equals(1500);
      expect(rows[rows.length - 1]).deep.equals({ n: 1500 });
    }),
  );

  test("@prd T-104.6 a params array is bound in order", CASE, () =>
    inCase(async ({ a }) => {
      const result = await a.execute("select $1::text as a, $2::int as b", {
        params: ["o'brien", 7],
      });
      expect(result.rows).deep.equals([{ a: "o'brien", b: 7 }]);
    }),
  );

  test("@prd T-104.7 a long statement has no time limit", CASE, () =>
    inCase(async ({ a }) => {
      await a.execute("select pg_sleep(35) as s");
    }),
  );

  test("@prd T-104.8 an operation that returns rows runs to its end", CASE, () =>
    inCase(async ({ S, sql }) => {
      await sql(`create table ${S}.log (n int)`);
      await sql(
        `create function ${S}.log_it(n int) returns int language sql volatile as ` +
          `'insert into ${S}.log values (n) returning n'`,
      );
      const result = await runProject({
        coreDir,
        warehouse: "postgres",
        dataset: S,
        connection: connection(),
        files: {
          "definitions/op.sqlx":
            'config { type: "operations" }\n' +
            `SELECT ${S}.log_it(g) AS n FROM generate_series(1, 1000) AS g`,
        },
      });
      const [{ rows }] = await sql(`select count(*)::int as rows from ${S}.log`);
      expect(result.exitCode, result.stderr).equals(0);
      expect(rows, "rows of S.log").equals(1000);
    }),
  );

  test("@prd T-104.9 pre- and post-operations that return rows run to the end", CASE, async () => {
    const hook = (S: string, block: string, what: string) =>
      `${block} { SELECT ${S}.log_it(g, ${what}) AS n FROM generate_series(1, 1000) AS g }`;
    const model = (S: string, config: string, pre: string, post: string) =>
      `config { ${config} }\nSELECT 1 AS id\n` +
      `${hook(S, "pre_operations", pre)}\n${hook(S, "post_operations", post)}`;
    const kinds: {
      [name: string]: {
        config: string;
        pre: string;
        post: string;
        times: number;
        logged: Array<{ what: string; rows: number }>;
      };
    } = {
      table: {
        config: 'type: "table"',
        pre: "'pre'",
        post: "'post'",
        times: 1,
        logged: [
          { what: "post", rows: 1000 },
          { what: "pre", rows: 1000 },
        ],
      },
      view: {
        config: 'type: "view"',
        pre: "'pre'",
        post: "'post'",
        times: 1,
        logged: [
          { what: "post", rows: 1000 },
          { what: "pre", rows: 1000 },
        ],
      },
      matview: {
        config:
          'type: "view", materialized: true, postgres: { refreshPolicy: "on_dependency_change" }',
        pre: "'pre'",
        post: "'post'",
        times: 2,
        logged: [
          { what: "post", rows: 2000 },
          { what: "pre", rows: 2000 },
        ],
      },
      incremental: {
        config: 'type: "incremental"',
        pre: `\${when(incremental(), "'inc pre'", "'pre'")}`,
        post: `\${when(incremental(), "'inc post'", "'post'")}`,
        times: 2,
        logged: [
          { what: "inc post", rows: 1000 },
          { what: "inc pre", rows: 1000 },
          { what: "post", rows: 1000 },
          { what: "pre", rows: 1000 },
        ],
      },
    };
    for (const name of Object.keys(kinds)) {
      const { config, pre, post, times, logged } = kinds[name];
      await inCase(async ({ S, sql }) => {
        await sql(`create table ${S}.log (n int, what text)`);
        await sql(
          `create function ${S}.log_it(n int, what text) returns int language sql volatile as ` +
            `'insert into ${S}.log values (n, what) returning n'`,
        );
        const project = {
          coreDir,
          warehouse: "postgres",
          dataset: S,
          connection: connection(),
          files: { "definitions/x.sqlx": model(S, config, pre, post) },
        };
        await withProject(project, async (run) => {
          for (let i = 1; i <= times; i++) {
            const { exitCode, stdout, stderr } = await run();
            expect(exitCode, `${name}, run ${i}: ${stdout}\n${stderr}`).equals(0);
          }
        });
        expect(
          await sql(
            `select what, count(*)::int as rows from ${S}.log group by what ` +
              `order by what collate "C"`,
          ),
          `${name}: the rows of S.log`,
        ).deep.equals(logged);
      });
    }
  });

  test("@prd T-104.10 an error in a late row of a hook fails the run", CASE, async () => {
    for (const block of ["pre_operations", "post_operations"]) {
      await inCase(async ({ S, sql }) => {
        await sql(
          `create function ${S}.check_it(n int) returns int language plpgsql as ` +
            `'begin if n = 500 then raise exception ''number 500 is bad''; end if; return n; end'`,
        );
        const result = await runProject({
          coreDir,
          warehouse: "postgres",
          dataset: S,
          connection: connection(),
          files: {
            "definitions/x.sqlx":
              'config { type: "table" }\nSELECT 1 AS id\n' +
              `${block} { SELECT ${S}.check_it(g) AS n FROM generate_series(1, 1000) AS g }`,
          },
        });
        expect(result.exitCode, `${block}: ${result.stdout}\n${result.stderr}`).equals(1);
        expect(result.stderr, block).contains("Dataset creation failed:");
        expect(result.stderr, block).contains("number 500 is bad");
      });
    }
  });

  test("@prd T-105.1 a rejected statement gives the database's message", CASE, () =>
    inCase(async ({ a }) => {
      const error = await rejection(a.execute("selct 1"), "selct 1");
      expect(error.message).equals(
        'Error executing postgres query: syntax error at or near "selct"',
      );
    }),
  );

  test("@prd T-105.2 includeQueryInError puts the statement in the message", CASE, () =>
    inCase(async ({ a }) => {
      const error = await rejection(
        a.execute("selct 1", { includeQueryInError: true }),
        "selct 1",
      );
      expect(error.message).equals(
        'Error encountered while running "selct 1": syntax error at or near "selct"',
      );
    }),
  );

  test("@prd T-105.3 the next statement runs after a failed one", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 1 });
      const calls = await captureConsoleErrors(async () => {
        await rejection(a.execute("selct 1"), "selct 1");
        expect((await a.execute("select 1 as n")).rows).deep.equals([{ n: 1 }]);
      });
      expect(calls.map((args) => args.map(String).join(" ")).join("\n")).not.contains(
        "already been released",
      );
    }),
  );

  test("@prd T-106.1 two columns of one name reject the call", CASE, () =>
    inCase(async ({ a }) => {
      const error = await rejection(a.execute("select 1 as a, 2 as a"), "the statement");
      expect(error.message).equals("Error executing postgres query: Ambiguous column name: a");
    }),
  );

  test("@prd T-106.2 two columns of one name without rows are no error", CASE, () =>
    inCase(async ({ a }) => {
      expect((await a.execute("select 1 as a, 2 as a where false")).rows).deep.equals([]);
    }),
  );

  /** Starts a statement, calls its cancel handler after some time, and gives the outcome. */
  const cancelled = async (a: any, statement: string, millis: number) => {
    let handler: () => void;
    const startedAt = Date.now();
    const settled = rejection(
      a.execute(statement, {
        onCancel: (given: () => void) => {
          handler = given;
        },
      }),
      statement,
    ).then(
      (error) => ({ error, at: Date.now(), failure: undefined as Error }),
      (failure: Error) => ({ error: undefined as Error, at: Date.now(), failure }),
    );
    await sleep(millis);
    if (!handler) {
      throw new Error("onCancel got no handler");
    }
    const cancelledAt = Date.now();
    handler();
    const { error, at, failure } = await settled;
    if (failure) {
      throw failure;
    }
    return { error, millisAfterStart: at - startedAt, millisAfterCancel: at - cancelledAt };
  };

  test("@prd T-107.1 a cancelled statement rejects the call", CASE, () =>
    inCase(async ({ a }) => {
      const { error } = await cancelled(a, "select pg_sleep(1) as s", 200);
      expect(error.message).equals("Error executing postgres query: Query cancelled.");
    }),
  );

  test("@prd T-107.2 a cancel stops the statement on the server", CASE, () =>
    inCase(async ({ a, adapter }) => {
      const statement = "select pg_sleep(20) as s107";
      const { error, millisAfterCancel } = await cancelled(a, statement, 500);
      expect(error.message).equals("Error executing postgres query: Query cancelled.");
      expect(millisAfterCancel).lte(5000);
      await sleep(2000);
      const second = await adapter();
      const { rows } = await second.execute(
        "select count(*)::int as n from pg_stat_activity where state = 'active' and query = $1",
        { params: [statement] },
      );
      expect(rows).deep.equals([{ n: 0 }]);
    }),
  );

  test("@prd T-107.3 a cancelled write leaves nothing behind", CASE, () =>
    inCase(async (context) => {
      const { S, a } = context;
      const started = Date.now();
      await cancelled(a, `create table ${S}.t as select 1 as id from pg_sleep(4)`, 500);
      await sleep(Math.max(0, started + 8000 - Date.now()));
      expect(await relationExists(context, "t"), "the table S.t exists").equals(false);
    }),
  );

  test("@prd T-108.1 executeRaw gives rows, an empty schema and empty metadata", CASE, () =>
    inCase(async ({ a }) => {
      const result = await a.executeRaw("select 1 as id");
      expect(result.rows).deep.equals([{ id: 1 }]);
      expect(result.schema).deep.equals([]);
      expect(result.metadata).deep.equals({});
    }),
  );

  test("@prd T-108.2 executeRaw without options gives at most 1000 rows", CASE, () =>
    inCase(async ({ a }) => {
      const result = await a.executeRaw(
        "select g as n from generate_series(1, 1500) as g order by g",
      );
      expect(result.rows.length).equals(1000);
    }),
  );

  const NAMED = "select $1::text as a, $2::text as b";
  const NAMED_PARAMS = { params: { first: "x", second: "y" } };

  test("@prd T-108.3 a held client binds named params in key order", CASE, () =>
    inCase(async ({ a }) => {
      const result = await a.withClientLock((client: any) =>
        client.executeRaw(NAMED, NAMED_PARAMS),
      );
      expect(result.rows).deep.equals([{ a: "x", b: "y" }]);
      expect(result.schema).deep.equals([]);
      expect(result.metadata).deep.equals({});
    }),
  );

  test("@prd T-108.4 known-failing E-053 the adapter binds named params in key order", CASE, () =>
    knownFailing("E-053", () =>
      inCase(async ({ a }) => {
        const result = await unlessRejectedWith<any>(
          "values.map is not a function",
          a.executeRaw(NAMED, NAMED_PARAMS),
        );
        expect(result.rows).deep.equals([{ a: "x", b: "y" }]);
        expect(result.schema).deep.equals([]);
        expect(result.metadata).deep.equals({});
      }),
    ),
  );

  test("@prd T-109.1 a lock keeps every statement on one connection", CASE, () =>
    inCase(async ({ a }) => {
      const [first, second] = await a.withClientLock(async (client: any) => {
        await client.execute("create temporary table t109 as select 5 as n");
        return [
          await client.execute("select n, pg_backend_pid() as pid from t109"),
          await client.execute("select pg_backend_pid() as pid"),
        ];
      });
      expect(first.rows[0].n).equals(5);
      expect(first.rows[0].pid).equals(second.rows[0].pid);
    }),
  );

  test("@prd T-109.2 a lock rethrows and gives the connection back", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 1 });
      const error = await rejection(
        a.withClientLock(async () => {
          throw new Error("boom-109");
        }),
        "withClientLock",
      );
      expect(error.message).equals("boom-109");
      expect((await a.execute("select 1 as n")).rows).deep.equals([{ n: 1 }]);
    }),
  );

  test("@prd T-109.3 the adapter survives losing an idle connection", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 1 });
      const second = await adapter();
      const calls = await captureConsoleErrors(async (soFar) => {
        const { pid } = (await a.execute("select pg_backend_pid() as pid")).rows[0];
        await second.execute(`select pg_terminate_backend(${pid})`);
        await waitUntil(() => soFar.length > 0, 10000, "console.error was called");
        expect((await a.execute("select 1 as n")).rows).deep.equals([{ n: 1 }]);
      });
      expect(calls[0][0]).equals("pg.Pool idle client error");
    }),
  );

  test("@prd T-109.4 the adapter survives losing a held connection", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 1 });
      const second = await adapter();
      const calls = await captureConsoleErrors(async (soFar) => {
        const result = await a.withClientLock(async (client: any) => {
          const { pid } = (await client.execute("select pg_backend_pid() as pid")).rows[0];
          await second.execute(`select pg_terminate_backend(${pid})`);
          await waitUntil(() => soFar.length > 0, 10000, "console.error was called");
          return "done";
        });
        expect(result).equals("done");
        expect((await a.execute("select 1 as n")).rows).deep.equals([{ n: 1 }]);
      });
      expect(calls[0][0]).equals("pg.Client client error");
    }),
  );

  test("@prd T-109.5 15 statements on 1 connection raise no listener warning", CASE, () =>
    inCase(async ({ adapter }) => {
      const a = await adapter({ concurrencyLimit: 1 });
      const warnings: string[] = [];
      const onWarning = (warning: Error) => {
        warnings.push(warning.name);
      };
      process.on("warning", onWarning);
      try {
        for (let i = 0; i < 15; i++) {
          await a.execute("select 1 as n");
        }
        await new Promise<void>((resolve) => setImmediate(() => resolve()));
      } finally {
        process.removeListener("warning", onWarning);
      }
      expect(warnings).not.contains("MaxListenersExceededWarning");
    }),
  );

  test("@prd T-110.1 a safe bigint is a number", CASE, () =>
    inCase(async ({ a }) => {
      const { rows } = await a.execute(
        "select 9007199254740991::bigint as hi, (-9007199254740991)::bigint as lo, " +
          "count(*) as c from (values (1), (2)) as v(x)",
      );
      expect(rows).deep.equals([{ hi: 9007199254740991, lo: -9007199254740991, c: 2 }]);
      for (const name of ["hi", "lo", "c"]) {
        expect(typeof rows[0][name], name).equals("number");
      }
    }),
  );

  test("@prd T-110.2 known-failing E-044 a larger bigint is a string of its digits", CASE, () =>
    knownFailing("E-044", () =>
      inCase(async ({ a }) => {
        const { rows } = await a.execute(
          "select 9007199254740993::bigint as hi, (-9223372036854775808)::bigint as lo",
        );
        if (rows.length === 1 && rows[0].hi === 9007199254740992) {
          throw new SymptomSeen("hi is the number 9007199254740992");
        }
        expect(rows).deep.equals([{ hi: "9007199254740993", lo: "-9223372036854775808" }]);
        for (const name of ["hi", "lo"]) {
          expect(typeof rows[0][name], name).equals("string");
        }
      }),
    ),
  );

  test("@prd T-111.1 SQL that can be planned evaluates to SUCCESS", CASE, () =>
    inCase(async ({ a }) => {
      const evaluations = await a.evaluate("select 1 as id");
      expect(evaluations.length).equals(1);
      expect(evaluations[0].status).equals(SUCCESS);
      expect(evaluations[0].query).equals("select 1 as id");
    }),
  );

  test("@prd T-111.2 a query that cannot be planned evaluates to FAILURE", CASE, () =>
    inCase(async ({ a }) => {
      const evaluations = await a.evaluate(
        sqlanvil.Operation.create({
          queries: ["select * from no_such_relation_111", "select 1 as id"],
        }),
      );
      expect(evaluations.length).equals(2);
      expect(evaluations[0].status).equals(FAILURE);
      expect(evaluations[0].query).equals("select * from no_such_relation_111");
      expect(evaluations[0].error.message).equals(
        'Error executing postgres query: relation "no_such_relation_111" does not exist',
      );
      expect(Object.keys(evaluations[0].error)).not.contains("errorLocation");
      expect(evaluations[1].status).equals(SUCCESS);
      expect(evaluations[1].query).equals("select 1 as id");
    }),
  );

  test("@prd T-111.3 evaluating a write changes nothing", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      await sql(`create table ${S}.t (id int)`);
      const query = `insert into ${S}.t values (1)`;
      const evaluations = await a.evaluate(query);
      expect(evaluations.length).equals(1);
      expect(evaluations[0].status).equals(SUCCESS);
      expect(evaluations[0].query).equals(query);
      expect(await sql(`select id from ${S}.t`)).deep.equals([]);
    }),
  );

  test("@prd T-111.4 an incremental table evaluates its incremental query first", CASE, () =>
    inCase(async ({ a }) => {
      const evaluations = await a.evaluate(
        sqlanvil.Table.create({
          enumType: INCREMENTAL,
          query: "select 1 as id",
          incrementalQuery: "select 2 as id",
        }),
      );
      expect(evaluations.length).equals(2);
      expect(evaluations[0].status).equals(SUCCESS);
      expect(evaluations[0].incremental).equals(true);
      expect(evaluations[0].query).equals("select 2 as id");
      expect(evaluations[1].status).equals(SUCCESS);
      expect(evaluations[1].incremental).equals(false);
      expect(evaluations[1].query).equals("select 1 as id");
    }),
  );

  test("@prd T-112.1 schemas leaves out the system schemas", CASE, () =>
    inCase(async ({ S, a }) => {
      const names: string[] = await a.schemas();
      expect(names).contains(S);
      expect(names).contains("public");
      for (const name of ["information_schema", "pg_catalog", "pg_toast"]) {
        expect(names).not.contains(name);
      }
      expect(names.filter((name) => name.startsWith("pg_"))).deep.equals([]);
    }),
  );

  test("@prd T-112.2 createSchema creates a schema", CASE, () =>
    inCase(async (context) => {
      const { S, a, sql } = context;
      await sql(`drop schema if exists ${S} cascade`);
      await a.createSchema("", S);
      expect(await schemaExists(context, S)).equals(true);
    }),
  );

  test("@prd T-112.3 createSchema keeps the tables of an existing schema", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      await sql(`create table ${S}.keep as select 1 as id`);
      await a.createSchema("", S);
      expect(await sql(`select id from ${S}.keep`)).deep.equals([{ id: 1 }]);
    }),
  );

  test("@prd T-112.4 createSchema keeps a double quote in the name", CASE, () =>
    inCase(async (context) => {
      const Q = `${context.S}"q`;
      context.afterwards(`drop schema if exists "${Q.replace(/"/g, '""')}" cascade`);
      await context.a.createSchema("", Q);
      expect(await schemaExists(context, Q)).equals(true);
    }),
  );

  test("@prd T-113.1 table gives the type of a relation", CASE, () =>
    inCase(async (context) => {
      const { S, a } = context;
      await makeKinds(context);
      for (const name of Object.keys(KIND_TYPES)) {
        const metadata = await a.table({ schema: S, name });
        expect(metadata, name).not.equals(null);
        expect(MetadataType[metadata.type], name).equals(MetadataType[KIND_TYPES[name]]);
      }
    }),
  );

  test("@prd T-113.2 table gives the primitive type of every column", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      await sql(
        `create table ${S}.t (a integer, b bigint, c smallint, d text, e varchar(5), ` +
          "f numeric(10,2), g double precision, h boolean, i date, j timestamp, " +
          "k timestamp with time zone, l jsonb, m uuid, n integer[])",
      );
      await sql(`create materialized view ${S}.mt as select * from ${S}.t`);
      for (const name of ["t", "mt"]) {
        const metadata = await a.table({ schema: S, name });
        const types: { [field: string]: string } = {};
        for (const field of metadata.fields) {
          types[field.name] = sqlanvil.Field.Primitive[field.primitive];
        }
        expect(types, name).deep.equals({
          a: "INTEGER",
          b: "INTEGER",
          c: "INTEGER",
          d: "STRING",
          e: "STRING",
          f: "NUMERIC",
          g: "FLOAT",
          h: "BOOLEAN",
          i: "DATE",
          j: "TIMESTAMP",
          k: "TIMESTAMP",
          l: "UNKNOWN",
          m: "UNKNOWN",
          n: "UNKNOWN",
        });
      }
    }),
  );

  test("@prd T-113.3 table gives the comments as descriptions", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      await sql(`create table ${S}.t (id int, name text)`);
      await sql(`comment on table ${S}.t is 'the table'`);
      await sql(`comment on column ${S}.t.name is 'the name'`);
      const metadata = await a.table({ schema: S, name: "t" });
      expect(metadata.description).equals("the table");
      const description = (name: string): string =>
        metadata.fields.find((field: any) => field.name === name).description;
      expect(description("name")).equals("the name");
      expect(description("id") || "").equals("");
    }),
  );

  test("@prd T-113.4 table gives null for a missing relation", CASE, () =>
    inCase(async ({ S, a }) => {
      expect(await a.table({ schema: S, name: "missing" })).equals(null);
    }),
  );

  test("@prd T-113.5 table gives the fields in column order", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      await sql(`create table ${S}.t (z int, a text, m date)`);
      await sql(`alter table ${S}.t add column b int`);
      await sql(`comment on column ${S}.t.a is 'changed after creation'`);
      await sql(`create materialized view ${S}.mv as select m, z, a from ${S}.t`);
      const names = async (name: string) =>
        (await a.table({ schema: S, name })).fields.map((field: any) => field.name);
      expect(await names("t")).deep.equals(["z", "a", "m", "b"]);
      expect(await names("mv")).deep.equals(["m", "z", "a"]);
    }),
  );

  test("@prd T-114.1 tables lists every kind of relation of one schema", CASE, () =>
    inCase(async (context) => {
      const { S, a } = context;
      await makeKinds(context);
      await makeSecondSchema(context);
      const found: any[] = await a.tables("", S);
      const types: { [name: string]: string } = {};
      for (const metadata of found) {
        expect(metadata.target.schema).equals(S);
        types[metadata.target.name] = MetadataType[metadata.type];
      }
      expect(found.length).equals(5);
      expect(types).deep.equals({
        t: "TABLE",
        p: "TABLE",
        v: "VIEW",
        m: "MATERIALIZED_VIEW",
        f: "EXTERNAL",
      });
    }),
  );

  test("@prd T-114.2 tables without a schema leaves out the system schemas", CASE, () =>
    inCase(async (context) => {
      const { S, a, sql } = context;
      await sql(`create table ${S}.t as select 1 as id`);
      await sql(`create materialized view ${S}.m as select 1 as id`);
      const S2 = await makeSecondSchema(context);
      const found: any[] = await a.tables("");
      const names = found.map(({ target }) => `${target.schema}.${target.name}`);
      expect(names).contains(`${S}.t`);
      expect(names).contains(`${S}.m`);
      expect(names).contains(`${S2}.other`);
      const schemas = new Set(found.map(({ target }) => target.schema));
      for (const name of ["information_schema", "pg_catalog", "pg_toast"]) {
        expect(schemas.has(name), name).equals(false);
      }
    }),
  );

  test("@prd T-115.1 deleteTable drops a relation and what depends on it", CASE, () =>
    inCase(async (context) => {
      const { S, a, sql } = context;
      await sql(`create table ${S}.t as select 1 as id`);
      await sql(`create view ${S}.on_t as select * from ${S}.t`);
      await sql(`create view ${S}.v as select 1 as id`);
      await sql(`create materialized view ${S}.m as select 1 as id`);
      for (const name of ["t", "v", "m"]) {
        await a.deleteTable({ schema: S, name });
      }
      for (const name of ["t", "on_t", "v", "m"]) {
        expect(await relationExists(context, name), name).equals(false);
      }
    }),
  );

  test("@prd T-115.2 deleteTable of a missing relation changes nothing", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      await sql(`create table ${S}.keep as select 1 as id`);
      await a.deleteTable({ schema: S, name: "missing" });
      expect(await sql(`select id from ${S}.keep`)).deep.equals([{ id: 1 }]);
    }),
  );

  test("@prd T-115.3 deleteTable refuses a foreign table", CASE, () =>
    inCase(async (context) => {
      const { S, a } = context;
      await makeKinds(context);
      const error = await rejection(a.deleteTable({ schema: S, name: "f" }), "deleteTable");
      expect(error.message).equals(
        `Not dropping "${S}"."f": SQLAnvil does not drop objects of this type.`,
      );
      expect(await relationExists(context, "f")).equals(true);
    }),
  );

  test("@prd T-115.4 deleteTable drops the relation of exactly that name", CASE, () =>
    inCase(async (context) => {
      const { S, a, sql } = context;
      await sql(`create table ${S}."a""b" as select 1 as id`);
      await sql(`create table ${S}.keep as select 1 as id`);
      await a.deleteTable({ schema: S, name: 'a"b' });
      expect(await relationExists(context, 'a"b')).equals(false);
      expect(await sql(`select id from ${S}.keep`)).deep.equals([{ id: 1 }]);
    }),
  );

  test("@prd T-116.1 a description becomes the relation's comment", CASE, () =>
    inCase(async (context) => {
      const { S, a, sql } = context;
      await sql(`create table ${S}.t as select 1 as id`);
      await sql(`create view ${S}.v as select 1 as id`);
      await sql(`create materialized view ${S}.m as select 1 as id`);
      const tableTypes: { [name: string]: string } = { t: "table", v: "view", m: "view" };
      for (const name of Object.keys(tableTypes)) {
        await a.setMetadata({
          target: { schema: S, name },
          tableType: tableTypes[name],
          actionDescriptor: { description: `Ann's ${name}` },
        });
      }
      for (const name of Object.keys(tableTypes)) {
        expect(await relationComment(context, name)).equals(`Ann's ${name}`);
      }
    }),
  );

  /** Calls setMetadata for a table of S. */
  const describe = ({ S, a }: ICase, name: string, actionDescriptor: any): Promise<void> =>
    a.setMetadata({ target: { schema: S, name }, tableType: "table", actionDescriptor });

  test("@prd T-116.2 a column's description becomes its comment", CASE, () =>
    inCase(async (context) => {
      await context.sql(`create table ${context.S}.t as select 1 as id, 'x' as name`);
      await describe(context, "t", {
        columns: [
          { path: ["id"], description: "the key" },
          { path: ["name"], description: "it's a name" },
        ],
      });
      expect(await columnComment(context, "t", "id")).equals("the key");
      expect(await columnComment(context, "t", "name")).equals("it's a name");
      expect(await relationComment(context, "t")).equals(null);
    }),
  );

  test("@prd T-116.3 a nested or missing column is skipped", CASE, () =>
    inCase(async (context) => {
      await context.sql(`create table ${context.S}.t as select 1 as id`);
      await describe(context, "t", {
        columns: [
          { path: ["gone"], description: "no such column" },
          { path: ["id", "part"], description: "nested" },
          { path: ["id"], description: "the key" },
        ],
      });
      expect(await columnComment(context, "t", "id")).equals("the key");
    }),
  );

  test("@prd T-116.4 a missing relation is no error", CASE, () =>
    inCase(async (context) => {
      await describe(context, "missing", { description: "d" });
      expect(await relationExists(context, "missing")).equals(false);
    }),
  );

  test("@prd T-116.5 without a description the comment stays", CASE, () =>
    inCase(async (context) => {
      await context.sql(`create table ${context.S}.t as select 1 as id`);
      await context.sql(`comment on table ${context.S}.t is 'by hand'`);
      await describe(context, "t", { columns: [{ path: ["id"], description: "the key" }] });
      expect(await relationComment(context, "t")).equals("by hand");
      expect(await columnComment(context, "t", "id")).equals("the key");
    }),
  );

  test("@prd T-116.6 an empty description clears the column's comment", CASE, () =>
    inCase(async (context) => {
      await context.sql(`create table ${context.S}.t as select 1 as id`);
      await context.sql(`comment on column ${context.S}.t.id is 'old'`);
      await describe(context, "t", { columns: [{ path: ["id"], description: "" }] });
      expect(await columnComment(context, "t", "id")).equals(null);
    }),
  );

  test("@prd T-116.7 comments reach names that hold a double quote", CASE, () =>
    inCase(async (context) => {
      await context.sql(`create table ${context.S}."a""b" as select 1 as "c""d"`);
      await describe(context, 'a"b', {
        description: "the table",
        columns: [{ path: ['c"d'], description: "the column" }],
      });
      expect(await relationComment(context, 'a"b')).equals("the table");
      expect(await columnComment(context, 'a"b', 'c"d')).equals("the column");
    }),
  );

  const failingRebuilds = async () => {
    const runs: { [name: string]: { before: string; definition: string } } = {
      table: {
        before: "create table S.t as select 7 as id",
        definition: 'config { type: "table" }\nSELECT 1/0 AS id',
      },
      late_failure: {
        before: "create table S.t as select 7 as id",
        definition:
          'config { type: "table", postgres: { indexes: [{ columns: ["id"], unique: true }] } }\n' +
          "SELECT 1 AS id UNION ALL SELECT 1",
      },
      partitioned: {
        before: "create table S.t as select 7 as id",
        definition:
          'config { type: "table", postgres: { partition: { kind: "range", columns: ["id"], ' +
          'partitions: [{ name: "low", values: "FROM (0) TO (10)" }] } } }\n' +
          "SELECT 1/(g-2) AS id FROM generate_series(1, 3) AS g",
      },
      incremental: {
        before: "create table S.t as select 7 as id",
        definition: 'config { type: "incremental" }\nSELECT 1/0 AS id',
      },
      view: {
        before: "create view S.t as select 7 as id",
        definition: 'config { type: "view" }\nSELECT no_such_column AS id FROM (SELECT 1 AS x) AS q',
      },
      matview: {
        before: "create materialized view S.t as select 7 as id",
        definition: 'config { type: "view", materialized: true }\nSELECT 1/0 AS id',
      },
    };
    const problems: string[] = [];
    for (const name of Object.keys(runs)) {
      await inCase(async (context) => {
        const { S, sql } = context;
        await sql(runs[name].before.replace("S.t", `${S}.t`));
        const result = await runProject(
          {
            coreDir,
            warehouse: "postgres",
            dataset: S,
            connection: connection(),
            files: { "definitions/t.sqlx": runs[name].definition },
          },
          ["--full-refresh"],
        );
        if (result.exitCode !== 1) {
          problems.push(`${name}: exit code ${result.exitCode}: ${result.stderr}`);
        }
        const names = await relationNames(context);
        if (!names.includes("t")) {
          problems.push(`${name}: S.t is gone; S holds ${JSON.stringify(names)}`);
          return;
        }
        const rows = JSON.stringify(await sql(`select id from ${S}.t`));
        if (rows !== '[{"id":7}]') {
          problems.push(`${name}: S.t holds ${rows}`);
        }
        const others = names.filter((other) => other !== "t");
        if (others.length > 0) {
          problems.push(`${name}: S also holds ${JSON.stringify(others)}`);
        }
      });
    }
    expect(problems).deep.equals([]);
  };

  test(
    "@prd T-117.4 a rebuild that fails keeps the old relation and its rows",
    CASE,
    failingRebuilds,
  );

  test("@prd T-117.5 pre- and post-operations run outside the transaction", CASE, () =>
    inCase(async (context) => {
      const { S, sql } = context;
      await sql(`create table ${S}.log (what text)`);
      const result = await runProject({
        coreDir,
        warehouse: "postgres",
        dataset: S,
        connection: connection(),
        files: {
          "definitions/bad.sqlx":
            'config { type: "table" }\nSELECT 1/0 AS id\n' +
            `pre_operations { INSERT INTO ${S}.log VALUES ('pre') }`,
          "definitions/good.sqlx":
            'config { type: "table" }\nSELECT 1 AS id\n' +
            `post_operations { SELECT ${S}.no_such_function() }`,
        },
      });
      expect(result.exitCode, result.stderr).equals(1);
      expect(await sql(`select what from ${S}.log`)).deep.equals([{ what: "pre" }]);
      expect(await relationExists(context, "good"), "S.good exists").equals(true);
      expect(await sql(`select id from ${S}.good`)).deep.equals([{ id: 1 }]);
    }),
  );

  /**
   * Asks every 100 ms until another connection sleeps in a query on S, then reads S.t once and gives
   * its rows and how long the read took. A failure is given as a text, never thrown.
   */
  const readDuringBuild = async ({ S, a }: ICase, finished: () => boolean): Promise<any> => {
    try {
      while (!finished()) {
        const { rows } = await a.execute(
          "select pid from pg_stat_activity where pid <> pg_backend_pid() and state = 'active' " +
            "and wait_event = 'PgSleep' and strpos(query, $1) > 0",
          { params: [S] },
        );
        if (rows.length > 0) {
          const startedAt = Date.now();
          const read = await a.execute(`select id from ${S}.t`);
          return { rows: read.rows, millis: Date.now() - startedAt };
        }
        await sleep(100);
      }
      return { failure: "the run ended and no connection was seen sleeping in a query on S" };
    } catch (e) {
      return { failure: (e as Error).message };
    }
  };

  test("@prd T-117.8 the old rows can be read while the new ones are computed", CASE, async () => {
    const table = "create table S.t as select 7 as id";
    const runs: { [name: string]: { before: string; definition: string } } = {
      table: {
        before: table,
        definition: 'config { type: "table" }\nSELECT 8 AS id FROM pg_sleep(5)',
      },
      partitioned: {
        before: table,
        definition:
          'config { type: "table", postgres: { partition: { kind: "range", columns: ["id"], ' +
          "includeDefault: true } } }\nSELECT 8 AS id FROM pg_sleep(5)",
      },
      incremental: {
        before: table,
        definition: 'config { type: "incremental" }\nSELECT 8 AS id FROM pg_sleep(5)',
      },
      matview: {
        before: "create materialized view S.t as select 7 as id",
        definition:
          'config { type: "view", materialized: true }\nSELECT 8 AS id FROM pg_sleep(5)',
      },
    };
    for (const name of Object.keys(runs)) {
      await inCase(async (context) => {
        const { S, sql } = context;
        await sql(runs[name].before.replace("S.t", `${S}.t`));
        let finished = false;
        const reading = readDuringBuild(context, () => finished);
        let result: any;
        let during: any;
        try {
          result = await runProject(
            {
              coreDir,
              warehouse: "postgres",
              dataset: S,
              connection: connection(),
              files: { "definitions/t.sqlx": runs[name].definition },
            },
            ["--full-refresh"],
          );
        } finally {
          finished = true;
          during = await reading;
        }
        expect(result.exitCode, `${name}: ${result.stderr}`).equals(0);
        expect(during.failure, `${name}: the read during the run`).equals(undefined);
        expect(during.rows, `${name}: rows during the run`).deep.equals([{ id: 7 }]);
        expect(during.millis, `${name}: milliseconds of the read`).lte(2000);
        expect(await sql(`select id from ${S}.t`), `${name}: rows after`).deep.equals([{ id: 8 }]);
      });
    }
  });

  test("@prd T-119.6 a partitioned table holds the rows in its children", CASE, () =>
    inCase(async (context) => {
      const { S, a, sql } = context;
      const table = {
        enumType: TABLE,
        target: { schema: S, name: "t" },
        query: "select g as id from generate_series(1, 3) as g",
        postgres: {
          partition: {
            kind: sqlanvil.PostgresOptions.Partition.Kind.RANGE,
            columns: ["id"],
            partitions: [{ name: "low", values: "FROM (0) TO (3)" }],
            includeDefault: true,
          },
        },
      };
      const tasks: any[] = warehouseGenerator().publishTasks(table, { fullRefresh: false }).build();
      await a.withClientLock(async (client: any) => {
        for (const task of tasks) {
          await client.execute(task.statement);
        }
      });
      const ids = async (name: string) =>
        (await sql(`select id from ${S}.${name} order by id`)).map((row) => row.id);
      expect(await ids("t")).deep.equals([1, 2, 3]);
      expect(await ids("t__low")).deep.equals([1, 2]);
      expect(await ids("t__default")).deep.equals([3]);
      expect(await relationExists(context, "t__sa_stage"), "S.t__sa_stage").equals(false);
      const names = await relationNames(context);
      expect(names.filter((name) => name.endsWith("__sa_new"))).deep.equals([]);
    }),
  );

  /** The oid of the materialized view S.m, as a text; a failure when S holds no such view. */
  const matviewOid = async ({ S, sql }: ICase, what: string): Promise<string> => {
    const rows = await sql(
      "select c.oid::text as oid, c.relkind::text as kind from pg_catalog.pg_class c " +
        "join pg_catalog.pg_namespace n on n.oid = c.relnamespace " +
        "where n.nspname = $1 and c.relname = 'm'",
      [S],
    );
    expect(
      rows.map((row) => row.kind),
      `${what}: the kind of S.m`,
    ).deep.equals(["m"]);
    return rows[0].oid;
  };

  test("@prd T-121.6 a view dropped earlier in the run is built, not refreshed", CASE, async () => {
    const runs: { [name: string]: (S: string) => { [file: string]: string } } = {
      table: (S) => ({
        "definitions/a.sqlx": `config { type: "table" }\nSELECT id FROM ${S}.src`,
      }),
      view: (S) => ({
        "definitions/a.sqlx": `config { type: "view" }\nSELECT id FROM ${S}.src`,
      }),
      matview: (S) => ({
        "definitions/a.sqlx": `config { type: "view", materialized: true }\nSELECT id FROM ${S}.src`,
      }),
      table_behind_a_view: (S) => ({
        "definitions/b.sqlx": `config { type: "table" }\nSELECT id FROM ${S}.src`,
        "definitions/a.sqlx": `config { type: "view" }\nSELECT id FROM \${ref("b")}`,
      }),
      appended: (S) => ({
        "definitions/a.sqlx":
          `config { type: "incremental" }\nSELECT id FROM ${S}.src ` +
          `\${when(incremental(), "WHERE id = 2")}`,
      }),
    };
    for (const name of Object.keys(runs)) {
      await inCase(async (context) => {
        const { S, sql } = context;
        await sql(`create table ${S}.src (id int)`);
        await sql(`insert into ${S}.src values (1)`);
        await sql(`create table ${S}.log (what text)`);
        const files = {
          ...runs[name](S),
          "definitions/m.sqlx":
            'config { type: "view", materialized: true, postgres: { ' +
            'refreshPolicy: "on_dependency_change", ' +
            'indexes: [{ name: "ix", columns: ["id"] }] } }\n' +
            `SELECT id FROM \${ref("a")}\n` +
            `pre_operations { INSERT INTO ${S}.log VALUES ('pre') }\n` +
            `post_operations { INSERT INTO ${S}.log VALUES ('post') }`,
        };
        const project = {
          coreDir,
          warehouse: "postgres",
          dataset: S,
          connection: connection(),
          files,
        };
        const oidBetween = await withProject(project, async (run) => {
          const first = await run();
          expect(first.exitCode, `${name}, run 1: ${first.stdout}\n${first.stderr}`).equals(0);
          const oid = await matviewOid(context, `${name}, between the runs`);
          await sql(`insert into ${S}.src values (2)`);
          const second = await run();
          expect(second.exitCode, `${name}, run 2: ${second.stdout}\n${second.stderr}`).equals(0);
          return oid;
        });

        const oidAfter = await matviewOid(context, `${name}, after run 2`);
        if (name === "appended") {
          expect(oidAfter, `${name}: the oid of S.m`).equals(oidBetween);
        }
        expect(
          await sql(`select id from ${S}.m order by id`),
          `${name}: the rows of S.m`,
        ).deep.equals([{ id: 1 }, { id: 2 }]);
        expect(
          await sql(
            "select indexname::text as name from pg_catalog.pg_indexes " +
              "where schemaname = $1 and tablename = 'm' and indexname = 'ix'",
            [S],
          ),
          `${name}: the index ix of S.m`,
        ).deep.equals([{ name: "ix" }]);
        const logged = (await sql(`select what from ${S}.log`)).map((row) => row.what).sort();
        expect(logged, `${name}: the rows of S.log`).deep.equals(["post", "post", "pre", "pre"]);
        const names = await relationNames(context);
        expect(
          names.filter((other) => other.endsWith("__sa_new")),
          `${name}: temporary names left in S`,
        ).deep.equals([]);
      });
    }
  });

  test("@prd T-125.4 an upsert keeps 1 row per key with the new values", CASE, () =>
    inCase(async ({ S, a, sql }) => {
      const table = {
        enumType: INCREMENTAL,
        target: { schema: S, name: "t" },
        uniqueKey: ["id"],
        query: "select * from (values (1, 'old1'), (2, 'old2')) as v(id, x)",
        incrementalQuery: "select * from (values (2, 'new2'), (3, 'new3')) as v(id, x)",
      };
      const runConfig = { fullRefresh: false };
      const generator = warehouseGenerator();
      await runTasks(a, generator.publishTasks(table, runConfig).build());
      const metadata = await a.table({ schema: S, name: "t" });
      await runTasks(a, generator.publishTasks(table, runConfig, metadata).build());
      expect(await sql(`select id, x from ${S}.t order by id`)).deep.equals([
        { id: 1, x: "old1" },
        { id: 2, x: "new2" },
        { id: 3, x: "new3" },
      ]);
    }),
  );

  test("@prd T-131.4 known-failing E-063 a table in public without enableRls prints a warning", CASE, () =>
    knownFailing("E-063", () =>
      inCase(async ({ S }) => {
        const suffix = unique();
        const OPEN = `sa_prd_postgres_open_${suffix}`;
        const CLOSED = `sa_prd_postgres_closed_${suffix}`;
        const result = await runProject({
          coreDir,
          warehouse: "supabase",
          dataset: S,
          connection: connection(),
          files: {
            "definitions/open.sqlx":
              `config { type: "table", schema: "public", name: "${OPEN}" }\nSELECT 1/0 AS id`,
            "definitions/closed.sqlx":
              `config { type: "table", schema: "public", name: "${CLOSED}", ` +
              "supabase: { enableRls: true } }\nSELECT 1/0 AS id",
            "definitions/inner.sqlx": 'config { type: "table" }\nSELECT 1 AS id',
          },
        });
        // Both texts show that the run reached the open table; without them it failed otherwise.
        const output = `${result.stdout}\n${result.stderr}`;
        for (const text of [OPEN, "division by zero"]) {
          expect(output, "stdout and stderr together").contains(text);
        }
        const lines = result.stderr.split("\n").filter((line) => line.includes("enableRls"));
        if (!lines.some((line) => line.includes(OPEN))) {
          throw new SymptomSeen(
            `no line of stderr holds both ${OPEN} and enableRls; exit code ${result.exitCode}`,
          );
        }
        expect(result.exitCode, result.stderr).equals(1);
        expect(lines.filter((line) => line.includes(CLOSED))).deep.equals([]);
        expect(lines.filter((line) => line.includes("inner"))).deep.equals([]);
      }),
    ),
  );

  // The last case: it is the only one that comes near the time limit.
  test("@prd T-114.3 known-failing E-065 tables gives all of more than 10000 relations", CASE, () =>
    knownFailing("E-065", () =>
      inCase(async ({ S, a, sql, afterwards }) => {
        const batches: Array<[number, number]> = [];
        for (let first = 1; first <= 10001; first += 1000) {
          batches.push([first, Math.min(first + 999, 10001)]);
        }
        const inBatch = ([first, last]: [number, number], statement: string) =>
          `do $$ begin for i in ${first}..${last} loop ` +
          `execute format('${statement}', i); end loop; end $$`;
        for (const batch of batches) {
          afterwards(inBatch(batch, `drop table if exists ${S}.t%s`));
        }
        for (const batch of batches) {
          await sql(inBatch(batch, `create table ${S}.t%s (id int)`));
        }
        const count = (await a.tables("", S)).length;
        if (count === 10000) {
          throw new SymptomSeen("tables gives 10000 relations");
        }
        expect(count).equals(10001);
      }),
    ),
  );
});
