import { BigQueryExecutionSql } from "sa/cli/api/dbadapters/bigquery_execution_sql";
import { MysqlExecutionSql } from "sa/cli/api/dbadapters/mysql_execution_sql";
import { PostgresExecutionSql } from "sa/cli/api/dbadapters/postgres_execution_sql";
import { SupabaseExecutionSql } from "sa/cli/api/dbadapters/supabase_execution_sql";
import { concatenateQueries, Tasks } from "sa/cli/api/dbadapters/tasks";
import { ErrorWithCause } from "sa/common/errors/errors";
import { sqlanvil } from "sa/protos/ts";

export type QueryOrAction = string | sqlanvil.Table | sqlanvil.Operation | sqlanvil.Assertion;

export interface IValidationQuery {
  query?: string;
  incremental?: boolean;
}

export interface IExecutionSql {
  resolveTarget(target: sqlanvil.ITarget): string;
  publishTasks(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Tasks;
  // The tasks to run in place of `publishTasks` if the target is gone by the time the action
  // starts, or undefined if the tasks of `publishTasks` don't need it.
  publishTasksIfMissing?(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Tasks | undefined;
  assertTasks(assertion: sqlanvil.IAssertion, projectConfig: sqlanvil.IProjectConfig): Tasks;
  dropIfExists(target: sqlanvil.ITarget, type: sqlanvil.TableMetadata.Type): string;
  createExportTasks(exp: sqlanvil.IExport): sqlanvil.IExecutionTask[];
  createImportTasks(imp: sqlanvil.IImport): sqlanvil.IExecutionTask[];
  // `sqlanvil validate`: empty, typed shadow-schema stub for a model so downstream
  // refs resolve at validation time; plus schema (database, on MySQL) create/drop.
  validationStubSql(table: sqlanvil.ITable): string;
  createSchemaSql(schema: string): string;
  dropSchemaCascadeSql(schema: string): string;
}

export class ExecutionSql implements IExecutionSql {
  private readonly delegate: IExecutionSql;

  constructor(
    private readonly project: sqlanvil.IProjectConfig,
    private readonly sqlanvilCoreVersion: string,
    uniqueIdGenerator?: () => string,
  ) {
    const warehouse = (project.warehouse || "bigquery").toLowerCase();
    if (warehouse === "supabase") {
      this.delegate = new SupabaseExecutionSql(project, sqlanvilCoreVersion, uniqueIdGenerator);
    } else if (warehouse === "postgres") {
      this.delegate = new PostgresExecutionSql(project, sqlanvilCoreVersion, uniqueIdGenerator);
    } else if (warehouse === "mysql") {
      this.delegate = new MysqlExecutionSql(project, sqlanvilCoreVersion, uniqueIdGenerator);
    } else {
      this.delegate = new BigQueryExecutionSql(project, sqlanvilCoreVersion, uniqueIdGenerator);
    }
  }

  public resolveTarget(target: sqlanvil.ITarget): string {
    return this.delegate.resolveTarget(target);
  }

  public publishTasks(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Tasks {
    return this.delegate.publishTasks(table, runConfig, tableMetadata);
  }

  public createTableTasks(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): sqlanvil.IExecutionTask[] {
    return table.disabled ? [] : this.publishTasks(table, runConfig, tableMetadata).build();
  }

  public createTableTasksIfMissing(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): sqlanvil.IExecutionTask[] {
    const tasks = table.disabled
      ? undefined
      : this.delegate.publishTasksIfMissing?.(table, runConfig, tableMetadata);
    return tasks ? tasks.build() : [];
  }

  public createOperationTasks(operation: sqlanvil.IOperation): sqlanvil.IExecutionTask[] {
    return operation.disabled
      ? []
      : operation.queries.map((statement) =>
          sqlanvil.ExecutionTask.create({ type: "statement", statement }),
        );
  }

  public createExportTasks(exp: sqlanvil.IExport): sqlanvil.IExecutionTask[] {
    return exp.disabled ? [] : this.delegate.createExportTasks(exp);
  }

  public createImportTasks(imp: sqlanvil.IImport): sqlanvil.IExecutionTask[] {
    return imp.disabled ? [] : this.delegate.createImportTasks(imp);
  }

  public createAssertionTasks(assertion: sqlanvil.IAssertion): sqlanvil.IExecutionTask[] {
    return assertion.disabled ? [] : this.assertTasks(assertion, this.project).build();
  }

  public assertTasks(
    assertion: sqlanvil.IAssertion,
    projectConfig: sqlanvil.IProjectConfig,
  ): Tasks {
    return this.delegate.assertTasks(assertion, projectConfig);
  }

  public dropIfExists(target: sqlanvil.ITarget, type: sqlanvil.TableMetadata.Type): string {
    return this.delegate.dropIfExists(target, type);
  }

  public validationStubSql(table: sqlanvil.ITable): string {
    return this.delegate.validationStubSql(table);
  }

  public createSchemaSql(schema: string): string {
    return this.delegate.createSchemaSql(schema);
  }

  public dropSchemaCascadeSql(schema: string): string {
    return this.delegate.dropSchemaCascadeSql(schema);
  }
}

export function collectEvaluationQueries(
  queryOrAction: QueryOrAction,
  concatenate: boolean,
  queryModifier: (mod: string) => string = (q: string) => q,
): IValidationQuery[] {
  const validationQueries = new Array<IValidationQuery>();
  if (typeof queryOrAction === "string") {
    validationQueries.push({ query: queryModifier(queryOrAction) });
  } else {
    try {
      if (queryOrAction instanceof sqlanvil.Table) {
        if (queryOrAction.enumType === sqlanvil.TableType.INCREMENTAL) {
          const incrementalTableQueries = queryOrAction.incrementalPreOps.concat(
            queryOrAction.incrementalQuery,
            queryOrAction.incrementalPostOps,
          );
          if (concatenate) {
            validationQueries.push({
              query: concatenateQueries(incrementalTableQueries, queryModifier),
              incremental: true,
            });
          } else {
            incrementalTableQueries.forEach((q) =>
              validationQueries.push({ query: queryModifier(q), incremental: true }),
            );
          }
        }
        const tableQueries = queryOrAction.preOps.concat(
          queryOrAction.query,
          queryOrAction.postOps,
        );
        if (concatenate) {
          validationQueries.push({
            query: concatenateQueries(tableQueries, queryModifier),
          });
        } else {
          tableQueries.forEach((q) => validationQueries.push({ query: queryModifier(q) }));
        }
      } else if (queryOrAction instanceof sqlanvil.Operation) {
        if (concatenate) {
          validationQueries.push({
            query: concatenateQueries(queryOrAction.queries, queryModifier),
          });
        } else {
          queryOrAction.queries.forEach((q) => validationQueries.push({ query: queryModifier(q) }));
        }
      } else if (queryOrAction instanceof sqlanvil.Assertion) {
        validationQueries.push({ query: queryModifier(queryOrAction.query) });
      } else {
        throw new Error("Unrecognized evaluate type.");
      }
    } catch (e) {
      throw new ErrorWithCause(`Error building tasks for evaluation. ${e.message}`, e);
    }
  }
  return validationQueries
    .map((validationQuery) => ({ query: validationQuery.query.trim(), ...validationQuery }))
    .filter((validationQuery) => !!validationQuery.query);
}
