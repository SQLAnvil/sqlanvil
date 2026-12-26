import * as pg from "pg";
import QueryStream from "pg-query-stream";

import { LimitedResultSet } from "sa/cli/api/utils/results";
import { sqlanvil } from "sa/protos/ts";

const maybeInitializePg = (() => {
  let initialized = false;
  return () => {
    if (!initialized) {
      initialized = true;
      // Decode BigInt types as Numbers, instead of strings.
      // TODO: This will truncate large values, but is consistent with other adapters. We should change these to all use Long.
      pg.types.setTypeParser(20, Number);
    }
  };
})();

/**
 * How long a cancelled call waits for the server to handle its cancel request. The call has to be
 * rejected within 5000 ms of the cancel, even if the server never answers the request.
 */
const CANCEL_REQUEST_TIMEOUT_MILLIS = 4000;

export class PgPoolExecutor {
  private pool: pg.Pool;
  constructor(clientConfig: pg.ClientConfig, options?: { concurrencyLimit?: number }) {
    maybeInitializePg();
    this.pool = new pg.Pool({
      ...clientConfig,
      max: options?.concurrencyLimit,
    });
    // https://node-postgres.com/api/pool#events
    // Idle clients in the pool are still connected to the remote host and as such can
    // emit errors. If/when they do, they will automatically be removed from the pool,
    // but we still need to handle the error to prevent crashing the process.
    this.pool.on("error", (err) => {
      // tslint:disable-next-line: no-console
      // eslint-disable-next-line no-console -- runtime diagnostics on the CLI's own stderr
      console.error("pg.Pool idle client error", err.message, err.stack);
    });
  }

  /**
   * Acquire a single connection and run a trivial query, to verify the
   * credentials/host before any real work fans out. Connecting is where auth
   * happens, so a bad password/host fails here with a single connection attempt
   * — important because the executor otherwise opens many connections in
   * parallel (Promise.all), and N simultaneous auth failures trip Supabase's
   * pooler circuit breaker.
   */
  public async verifyConnection(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("select 1");
    } finally {
      client.release();
    }
  }

  public async withClientLock<T>(
    callback: (client: {
      execute(
        statement: string,
        options?: {
          params?: any[];
          onCancel?: (handleCancel: () => void) => void;
          rowLimit?: number;
          byteLimit?: number;
          runToEnd?: boolean;
        },
      ): Promise<any[]>;
    }) => Promise<T>,
  ) {
    const client = await this.pool.connect();
    // The client can be released from several places: the client "error" handler,
    // the query "error" handler (which passes the error to release() so the bad
    // connection is closed, not returned to the pool), and the finally block.
    // Release exactly once -- otherwise pg-pool's throwOnDoubleRelease fires and a
    // confusing "Release called on client which has already been released" surfaces
    // ahead of the real error on every failing statement.
    let released = false;
    // Set once an error has closed the connection, while the callback may still use the client.
    let closedBy: Error | undefined;
    const releaseOnce = (err?: Error) => {
      if (released) {
        return;
      }
      released = true;
      closedBy = err;
      try {
        client.release(err);
      } catch (e) {
        // tslint:disable-next-line: no-console
        // eslint-disable-next-line no-console -- runtime diagnostics on the CLI's own stderr
        console.error("Error thrown when releasing pg.Client", e.message, e.stack);
      }
    };
    const onClientError = (err: Error) => {
      // tslint:disable-next-line: no-console
      // eslint-disable-next-line no-console -- runtime diagnostics on the CLI's own stderr
      console.error("pg.Client client error", err.message, err.stack);
      // Errored connections cause issues when released back to the pool. Instead, close the connection
      // by passing the error to release(). https://github.com/dataform-co/dataform/issues/914
      releaseOnce(err);
    };
    try {
      client.on("error", onClientError);

      return await callback({
        execute: async (
          statement: string,
          options: {
            params?: any[];
            onCancel?: (handleCancel: () => void) => void;
            rowLimit?: number;
            byteLimit?: number;
            runToEnd?: boolean;
          } = { rowLimit: 1000, byteLimit: 1024 * 1024 },
        ) => {
          if (closedBy) {
            // Closing the connection also rolled back any transaction that was open on it.
            throw closedBy;
          }
          return await new Promise<any[]>((resolve, reject) => {
            const query = client.query(new QueryStream(statement, options?.params));
            const results = new LimitedResultSet({
              rowLimit: options?.rowLimit,
              byteLimit: options?.byteLimit,
            });
            let settled = false;
            let cancelError: Error | undefined;
            const fail = (err: Error) => {
              if (settled) {
                return;
              }
              settled = true;
              // Errored connections cause issues when released back to the pool. Instead, close the
              // connection by passing the error to release().
              // https://github.com/dataform-co/dataform/issues/914
              releaseOnce(err);
              reject(err);
            };
            options?.onCancel?.(() => {
              // Callers may keep the handler after the statement has ended, when the connection may
              // already be running another one.
              if (settled || cancelError) {
                return;
              }
              const err = new Error("Query cancelled.");
              cancelError = err;
              // Don't destroy the stream here: closing its cursor sends a sync message, which
              // commits the statement if it ends before the cancel request arrives. Closing the
              // connection without one rolls the statement back, even if the request got lost.
              void sendCancelRequest(client).then(() => fail(err));
            });
            query.on("data", (row: any) => {
              try {
                verifyUniqueColumnNames((query as any).cursor._result.fields);
              } catch (e) {
                // This causes the "error" handler below to fire.
                query.destroy(e);
                return;
              }
              if (!results.push(row) && !options?.runToEnd) {
                // The correct way to stop processing data is to close the cursor itself.
                // This results in "end" firing below. https://node-postgres.com/api/cursor#close
                (query as any).cursor.close();
              }
            });
            query.on("error", (err) => {
              // Errors don't cause "end" to fire.
              fail(cancelError || err);
            });
            query.on("end", () => {
              if (cancelError) {
                fail(cancelError);
                return;
              }
              settled = true;
              resolve(results.rows);
            });
          });
        },
      });
    } finally {
      // The handler is scoped to this lock: pooled connections are REUSED, so a
      // per-call listener left behind accumulates one entry per statement on the
      // same physical client (MaxListenersExceededWarning on long batch loads).
      client.removeListener("error", onClientError);
      releaseOnce();
    }
  }

  public async close() {
    await this.pool.end();
  }
}

/**
 * Asks the server to cancel the statement that `client` is running. PostgreSQL takes the request on
 * a connection of its own, which it closes once it has handled the request. Resolves then, when the
 * request could not be delivered, or after CANCEL_REQUEST_TIMEOUT_MILLIS; never rejects.
 */
function sendCancelRequest(client: pg.PoolClient): Promise<void> {
  // The typings of pg leave out the parts of its protocol API that are used here.
  const { host, port, ssl, processID, secretKey } = client as any;
  const connection = new pg.Connection({ ssl }) as any;
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      // A connection left open would keep the process alive.
      connection.stream.destroy();
      resolve();
    };
    const timeout = setTimeout(finish, CANCEL_REQUEST_TIMEOUT_MILLIS);
    const cancel = () => connection.cancel(processID, secretKey);
    connection.on("connect", () => (ssl ? connection.requestSsl() : cancel()));
    connection.on("sslconnect", cancel);
    connection.on("error", finish);
    connection.on("end", finish);
    if (host.startsWith("/")) {
      connection.connect(`${host}/.s.PGSQL.${port}`);
    } else {
      connection.connect(port, host);
    }
  });
}

function verifyUniqueColumnNames(fields: pg.FieldDef[]) {
  const colNames = new Set<string>();
  fields.forEach((field) => {
    if (colNames.has(field.name)) {
      throw new Error(`Ambiguous column name: ${field.name}`);
    }
    colNames.add(field.name);
  });
}

// See: https://docs.aws.amazon.com/redshift/latest/dg/c_Supported_data_types.html
export function convertFieldType(type: string) {
  switch (String(type).toUpperCase()) {
    case "FLOAT":
    case "FLOAT4":
    case "FLOAT8":
    case "DOUBLE PRECISION":
    case "REAL":
      return sqlanvil.Field.Primitive.FLOAT;
    case "INTEGER":
    case "INT":
    case "INT2":
    case "INT4":
    case "INT8":
    case "BIGINT":
    case "SMALLINT":
      return sqlanvil.Field.Primitive.INTEGER;
    case "DECIMAL":
    case "NUMERIC":
      return sqlanvil.Field.Primitive.NUMERIC;
    case "BOOLEAN":
    case "BOOL":
      return sqlanvil.Field.Primitive.BOOLEAN;
    case "STRING":
    case "VARCHAR":
    case "CHAR":
    case "CHARACTER":
    case "CHARACTER VARYING":
    case "NVARCHAR":
    case "TEXT":
    case "NCHAR":
    case "BPCHAR":
      return sqlanvil.Field.Primitive.STRING;
    case "DATE":
      return sqlanvil.Field.Primitive.DATE;
    case "TIMESTAMP":
    case "TIMESTAMPZ":
    case "TIMESTAMP WITHOUT TIME ZONE":
    case "TIMESTAMP WITH TIME ZONE":
      return sqlanvil.Field.Primitive.TIMESTAMP;
    default:
      return sqlanvil.Field.Primitive.UNKNOWN;
  }
}
