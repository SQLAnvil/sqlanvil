import { QueryOrAction } from "sa/cli/api/dbadapters/execution_sql";
import { sqlanvil } from "sa/protos/ts";

export type OnCancel = (handleCancel: () => void) => void;

export interface IExecutionResult {
  rows: any[];
  metadata: sqlanvil.IExecutionMetadata;
}

export interface IExecutionResultRaw extends IExecutionResult {
  schema?: sqlanvil.IField[];
}

export interface IBigQueryError extends Error {
  metadata?: sqlanvil.IExecutionMetadata;
}

export interface IDbClient {
  execute(
    statement: string,
    options?: {
      onCancel?: OnCancel;
      interactive?: boolean;
      rowLimit?: number;
      byteLimit?: number;
      // Runs the statement to its end even when a limit is reached; the limits then only bound the
      // rows returned. For Postgres and Supabase, which otherwise stop the statement at the limit;
      // the other adapters never stop it.
      runToEnd?: boolean;
      bigquery?: {
        labels?: { [label: string]: string };
        location?: string;
        jobPrefix?: string;
        dryRun?: boolean;
        reservation?: string;
      };
    },
  ): Promise<IExecutionResult>;

  executeRaw(
    statement: string,
    options?: {
      params?: { [name: string]: any };
      rowLimit?: number;
      bigquery?: {
        labels?: { [label: string]: string };
        location?: string;
        jobPrefix?: string;
        dryRun?: boolean;
        reservation?: string;
      };
    },
  ): Promise<IExecutionResultRaw>;
}

export interface IDbAdapter extends IDbClient {
  withClientLock<T>(callback: (client: IDbClient) => Promise<T>): Promise<T>;

  evaluate(queryOrAction: QueryOrAction): Promise<sqlanvil.IQueryEvaluation[]>;

  schemas(database?: string): Promise<string[]>;
  createSchema(database: string, schema: string, location?: string): Promise<void>;

  tables(database: string, schema?: string): Promise<sqlanvil.ITableMetadata[]>;
  table(target: sqlanvil.ITarget): Promise<sqlanvil.ITableMetadata>;
  deleteTable(target: sqlanvil.ITarget): Promise<void>;

  setMetadata(action: sqlanvil.IExecutionAction): Promise<void>;
}
