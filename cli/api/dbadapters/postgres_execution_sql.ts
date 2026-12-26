import { createHash } from "crypto";
import * as semver from "semver";

import { IExecutionSql } from "sa/cli/api/dbadapters/execution_sql";
import { concatenateQueries, Task, Tasks } from "sa/cli/api/dbadapters/tasks";
import { ErrorWithCause } from "sa/common/errors/errors";
import { CompilationSql, quotePostgresIdentifier } from "sa/core/compilation_sql";
import { tableTypeEnumToString } from "sa/core/utils";
import { sqlanvil } from "sa/protos/ts";

// Postgres cuts a longer identifier to this many bytes, with only a notice.
const MAX_IDENTIFIER_BYTES = 63;

/**
 * Returns `stem` and `suffix` joined. If Postgres would cut that name, `stem` is shortened and
 * followed by a hash of the whole name; `suffix` is always kept.
 */
function fitIdentifier(stem: string, suffix: string = ""): string {
  const name = stem + suffix;
  if (Buffer.byteLength(name) <= MAX_IDENTIFIER_BYTES) {
    return name;
  }
  const ending = `_${createHash("sha256").update(name).digest("hex").slice(0, 12)}${suffix}`;
  let prefix = "";
  for (const char of stem) {
    if (Buffer.byteLength(prefix + char + ending) > MAX_IDENTIFIER_BYTES) {
      break;
    }
    prefix += char;
  }
  return prefix + ending;
}

/** The name a relation or an index has until its build is swapped in under `finalName`. */
function temporaryName(finalName: string): string {
  return fitIdentifier(`${finalName}__sa_new`);
}

/** An index of a table that is being built. */
export interface IIndexBuild {
  /** The index's final name. Without one, it is derived from the table and `columns`. */
  name?: string;
  columns: string[];
  unique: boolean;
  /** The create statement, for a quoted index name and a resolved table. */
  createSql: (indexName: string, target: string) => string;
}

/** The statements that create and fill a relation under its temporary name. */
interface IRelationBuild {
  statements: string[];
  /** The final names of the relation's partitions, in the order they are created. */
  partitionNames: string[];
}

export class PostgresExecutionSql implements IExecutionSql {
  private readonly CompilationSql: CompilationSql;

  constructor(
    private readonly project: sqlanvil.IProjectConfig,
    private readonly sqlanvilCoreVersion: string,
    private readonly uniqueIdGenerator: () => string = () =>
      Math.random().toString(36).substring(2),
  ) {
    this.CompilationSql = new CompilationSql(project, sqlanvilCoreVersion);
  }

  public baseTableType(enumType: sqlanvil.TableType) {
    switch (enumType) {
      case sqlanvil.TableType.TABLE:
      case sqlanvil.TableType.INCREMENTAL:
        return sqlanvil.TableMetadata.Type.TABLE;
      case sqlanvil.TableType.VIEW:
        return sqlanvil.TableMetadata.Type.VIEW;
      default:
        throw new Error(`Unexpected table type: ${tableTypeEnumToString(enumType)}`);
    }
  }

  public tableTypeAsSql(type: sqlanvil.TableMetadata.Type) {
    switch (type) {
      case sqlanvil.TableMetadata.Type.TABLE:
        return "table";
      case sqlanvil.TableMetadata.Type.VIEW:
        return "view";
      default:
        throw new Error(`Unexpected table type: ${type}`);
    }
  }

  public resolveTarget(target: sqlanvil.ITarget) {
    return this.CompilationSql.resolveTarget(target);
  }

  public dropIfExists(target: sqlanvil.ITarget, type: sqlanvil.TableMetadata.Type) {
    const kind = type === sqlanvil.TableMetadata.Type.VIEW ? "view" : "table";
    return `drop ${kind} if exists ${this.resolveTarget(target)} cascade`;
  }

  // --- `sqlanvil validate`: empty, isolated shadow-schema stubs. ---

  public validationStubSql(table: sqlanvil.ITable): string {
    const target = this.resolveTarget(table.target);
    if (table.enumType === sqlanvil.TableType.VIEW) {
      // A view stub validates its query and is referenceable by downstream models.
      return `create view ${target} as ${table.query}`;
    }
    // WITH NO DATA: the planner resolves all refs/columns/types but materializes no rows.
    return `create table ${target} as ${table.query} with no data`;
  }

  public createSchemaSql(schema: string): string {
    return `create schema if not exists ${quotePostgresIdentifier(schema)}`;
  }

  public dropSchemaCascadeSql(schema: string): string {
    return `drop schema if exists ${quotePostgresIdentifier(schema)} cascade`;
  }

  public createExportTasks(exp: sqlanvil.IExport): sqlanvil.IExecutionTask[] {
    // No SQL runs on Postgres; the runner performs the export via DuckDB. The "export"-type
    // task carries the SELECT, and the ExecutionAction carries the destination spec.
    return [sqlanvil.ExecutionTask.create({ type: "export", statement: exp.query })];
  }

  public createImportTasks(imp: sqlanvil.IImport): sqlanvil.IExecutionTask[] {
    // No SQL runs on Postgres; the runner performs the import via DuckDB (read the file, write into
    // the warehouse). The "import"-type task is a marker; the ExecutionAction carries the source
    // spec + destination target.
    return [sqlanvil.ExecutionTask.create({ type: "import" })];
  }

  public shouldWriteIncrementally(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ) {
    return (
      // A protected table is appended to even on a full refresh, unless --override-protected.
      (!runConfig.fullRefresh || (table.protected && !runConfig.overrideProtected)) &&
      // Only an existing TABLE is appended to; any other object type is rebuilt (the runner
      // drops it first, upstream #2585).
      tableMetadata?.type === sqlanvil.TableMetadata.Type.TABLE
    );
  }

  public preOps(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Task[] {
    let preOps = table.preOps;
    if (
      semver.gt(this.sqlanvilCoreVersion, "1.4.8") &&
      table.enumType === sqlanvil.TableType.INCREMENTAL &&
      this.shouldWriteIncrementally(table, runConfig, tableMetadata)
    ) {
      preOps = table.incrementalPreOps;
    }
    return (preOps || []).map((pre) => Task.statement(pre));
  }

  public postOps(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Task[] {
    let postOps = table.postOps;
    if (
      semver.gt(this.sqlanvilCoreVersion, "1.4.8") &&
      table.enumType === sqlanvil.TableType.INCREMENTAL &&
      this.shouldWriteIncrementally(table, runConfig, tableMetadata)
    ) {
      postOps = table.incrementalPostOps;
    }
    return (postOps || []).map((post) => Task.statement(post));
  }

  public getIncrementalQuery(table: sqlanvil.ITable): string {
    return table.incrementalQuery || table.query;
  }

  public publishTasks(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Tasks {
    const tasks = new Tasks();

    // Run Pre-operations
    this.preOps(table, runConfig, tableMetadata).forEach((statement) => tasks.add(statement));

    // An object of another type at the target (a view where a table goes, a table where a
    // materialized view goes, ...) is dropped by the runner right before this action runs
    // (upstream #2585), so each build below drops only the kind of object it creates.

    if (table.enumType === sqlanvil.TableType.INCREMENTAL) {
      if (!this.shouldWriteIncrementally(table, runConfig, tableMetadata)) {
        // Full Refresh / Table doesn't exist yet: Create table fresh
        this.tableBuildTasks(table, this.fullBuild(table), [
          ...this.uniqueKeyIndexes(table),
          ...this.configuredIndexes(table),
        ]).forEach((task) => tasks.add(task));
      } else {
        // Incremental Load: execute UPSERT or INSERT
        if (table.uniqueKey && table.uniqueKey.length > 0) {
          // UPSERT using standard Postgres INSERT ... ON CONFLICT DO UPDATE
          tasks.add(Task.statement(this.upsertInto(table, tableMetadata)));
        } else {
          // Standard positional column insert
          tasks.add(Task.statement(this.insertInto(table, tableMetadata)));
        }
      }
    } else if (table.enumType === sqlanvil.TableType.VIEW) {
      if (table.materialized) {
        // Refresh an existing matview in place when the user opted in via
        // refresh_policy (faster, preserves the matview's indexes). Otherwise
        // drop + recreate — the safe default that also picks up definition changes,
        // which REFRESH does not.
        if (this.refreshesInPlace(table, runConfig, tableMetadata)) {
          tasks.add(
            Task.statement(`refresh materialized view ${this.resolveTarget(table.target)}`),
          );
        } else {
          this.buildAndSwap(
            table.target,
            "materialized view",
            this.createMaterializedView(table),
            this.configuredIndexes(table),
          ).forEach((statement) => tasks.add(Task.statement(statement).inTransaction()));
        }
      } else {
        // Views in Postgres are dropped and re-created to allow safe column modifications
        tasks.add(
          Task.statement(
            this.dropIfExists(table.target, sqlanvil.TableMetadata.Type.VIEW),
          ).inTransaction(),
        );
        tasks.add(Task.statement(this.createView(table)).inTransaction());
      }
    } else {
      this.tableBuildTasks(table, this.fullBuild(table), this.configuredIndexes(table)).forEach(
        (task) => tasks.add(task),
      );
    }

    // Run Post-operations
    this.postOps(table, runConfig, tableMetadata).forEach((statement) => tasks.add(statement));

    return tasks;
  }

  // An earlier action of the run may drop a materialized view after its refresh was planned: the
  // rebuild of a relation that it reads ends in `drop ... cascade`. Then it has to be built.
  public publishTasksIfMissing(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): Tasks | undefined {
    return this.refreshesInPlace(table, runConfig, tableMetadata)
      ? this.publishTasks(table, runConfig)
      : undefined;
  }

  public assertTasks(
    assertion: sqlanvil.IAssertion,
    projectConfig: sqlanvil.IProjectConfig,
  ): Tasks {
    const tasks = new Tasks();
    const target = assertion.target;
    // Create view to check syntax of assertion query
    tasks.add(Task.statement(this.dropIfExists(target, sqlanvil.TableMetadata.Type.VIEW)));
    tasks.add(Task.statement(`create view ${this.resolveTarget(target)} as ${assertion.query}`));

    // Add assertion validation task
    tasks.add(Task.assertion(`select sum(1) as row_count from ${this.resolveTarget(target)}`));
    return tasks;
  }

  // Statements to run once a table has just been (re)created, after it has its final name and
  // before post-ops. Not run on incremental appends: the table, and anything set on it, persists.
  protected afterTableCreated(table: sqlanvil.ITable): string[] {
    return [];
  }

  // Statements to run before the transaction that builds a table.
  protected beforeTableBuild(table: sqlanvil.ITable): string[] {
    return [];
  }

  // Indexes to create on a new table after the ones of its `postgres.indexes` config.
  protected vectorIndexes(table: sqlanvil.ITable): IIndexBuild[] {
    return [];
  }

  // Whether the table is a materialized view that is refreshed rather than built again.
  private refreshesInPlace(
    table: sqlanvil.ITable,
    runConfig: sqlanvil.IRunConfig,
    tableMetadata?: sqlanvil.ITableMetadata,
  ): boolean {
    return (
      table.enumType === sqlanvil.TableType.VIEW &&
      table.materialized &&
      !runConfig.fullRefresh &&
      table.postgres?.refreshPolicy === "on_dependency_change" &&
      tableMetadata?.type === sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW
    );
  }

  // The full build of a table. A failed statement leaves the old table as it was.
  private tableBuildTasks(
    table: sqlanvil.ITable,
    relation: IRelationBuild,
    indexes: IIndexBuild[],
  ): Task[] {
    return [
      ...this.beforeTableBuild(table).map((statement) => Task.statement(statement)),
      ...[
        ...this.buildAndSwap(table.target, "table", relation, [
          ...indexes,
          ...this.vectorIndexes(table),
        ]),
        ...this.afterTableCreated(table),
      ].map((statement) => Task.statement(statement).inTransaction()),
    ];
  }

  // Builds a relation beside the one it replaces and swaps it in at the end. The drop locks out
  // every reader until the transaction ends, so nothing slow may come after it.
  private buildAndSwap(
    target: sqlanvil.ITarget,
    kind: "table" | "materialized view",
    relation: IRelationBuild,
    indexes: IIndexBuild[],
  ): string[] {
    const temporary = this.resolveTemporary(target, target.name);
    const indexNames = this.indexNames(target.name, indexes);
    const rename = (renamedKind: string, finalName: string) =>
      `alter ${renamedKind} ${this.resolveTemporary(target, finalName)} rename to ${quotePostgresIdentifier(finalName)}`;
    return [
      ...relation.statements,
      ...indexes.map((index, i) =>
        index.createSql(quotePostgresIdentifier(temporaryName(indexNames[i])), temporary),
      ),
      `drop ${kind} if exists ${this.resolveTarget(target)} cascade`,
      rename(kind, target.name),
      ...relation.partitionNames.map((name) => rename("table", name)),
      ...indexNames.map((name) => rename("index", name)),
    ];
  }

  // The temporary name of the relation or index `finalName`, in the schema of `target`.
  private resolveTemporary(target: sqlanvil.ITarget, finalName: string): string {
    return this.resolveTarget({ ...target, name: temporaryName(finalName) });
  }

  private fullBuild(table: sqlanvil.ITable): IRelationBuild {
    // CREATE TABLE AS can't PARTITION BY, so a partitioned table is bridged via a staging table.
    return table.postgres?.partition?.columns?.length > 0
      ? this.createPartitionedTable(table)
      : this.createTable(table);
  }

  private createTable(table: sqlanvil.ITable): IRelationBuild {
    // Postgres dialect: CREATE [UNLOGGED] TABLE target [WITH (...)] [TABLESPACE ...] AS query
    const target = this.resolveTemporary(table.target, table.target.name);
    const opts = table.postgres;
    const unlogged = opts?.unlogged ? "unlogged " : "";
    const withClause = opts?.fillfactor ? ` with (fillfactor=${opts.fillfactor})` : "";
    const tablespace = opts?.tablespace
      ? ` tablespace ${quotePostgresIdentifier(opts.tablespace)}`
      : "";
    return {
      statements: [`create ${unlogged}table ${target}${withClause}${tablespace} as ${table.query}`],
      partitionNames: [],
    };
  }

  // The unique index that an incremental table's `on conflict` appends need.
  private uniqueKeyIndexes(table: sqlanvil.ITable): IIndexBuild[] {
    if (!table.uniqueKey || table.uniqueKey.length === 0) {
      return [];
    }
    const columns = table.uniqueKey.map(quotePostgresIdentifier).join(", ");
    return [
      {
        name: fitIdentifier(`pk_${table.target.schema}_${table.target.name}`),
        columns: table.uniqueKey,
        unique: true,
        createSql: (indexName, target) =>
          `create unique index ${indexName} on ${target} (${columns})`,
      },
    ];
  }

  // The indexes of the table's `postgres.indexes` config.
  private configuredIndexes(table: sqlanvil.ITable): IIndexBuild[] {
    return (table.postgres?.indexes || []).map((index) => {
      const unique = index.unique ? "unique " : "";
      const method = this.indexMethodAsSql(index.method);
      const opclass = index.opclass ? ` ${index.opclass}` : "";
      const columns = (index.columns || [])
        .map((c) => `${quotePostgresIdentifier(c)}${opclass}`)
        .join(", ");
      const include =
        index.include && index.include.length > 0
          ? ` include (${index.include.map(quotePostgresIdentifier).join(", ")})`
          : "";
      const where = index.where ? ` where (${index.where})` : "";
      return {
        name: index.name,
        columns: index.columns || [],
        unique: !!index.unique,
        createSql: (indexName, target) =>
          `create ${unique}index ${indexName} on ${target} using ${method} (${columns})${include}${where}`,
      };
    });
  }

  // The final names of a table's indexes. An index without a name gets one from the table and
  // its columns, as Postgres does (`<table>_<columns>_idx`): `create index ""` is an error.
  // Equal derived names are numbered, so all of a table's indexes must be named together.
  private indexNames(tableName: string, indexes: IIndexBuild[]): string[] {
    const uses = new Map<string, number>();
    return indexes.map((index) => {
      if (index.name) {
        return index.name;
      }
      const stem = [tableName, ...index.columns].filter(Boolean).join("_");
      const suffix = index.unique ? "_key" : "_idx";
      const earlier = uses.get(stem + suffix) || 0;
      uses.set(stem + suffix, earlier + 1);
      return fitIdentifier(stem, earlier > 0 ? `${suffix}${earlier}` : suffix);
    });
  }

  private indexMethodAsSql(method?: sqlanvil.PostgresOptions.Index.Method): string {
    switch (method) {
      case sqlanvil.PostgresOptions.Index.Method.HASH:
        return "hash";
      case sqlanvil.PostgresOptions.Index.Method.GIN:
        return "gin";
      case sqlanvil.PostgresOptions.Index.Method.GIST:
        return "gist";
      case sqlanvil.PostgresOptions.Index.Method.BRIN:
        return "brin";
      case sqlanvil.PostgresOptions.Index.Method.BTREE:
      default:
        return "btree";
    }
  }

  // Builds a native-partitioned table. Postgres forbids CREATE TABLE AS with
  // PARTITION BY and needs explicit columns, so we stage the query (WITH NO DATA)
  // to learn column types, LIKE it into the partitioned parent, create the child
  // partitions, then INSERT the real query.
  private createPartitionedTable(table: sqlanvil.ITable): IRelationBuild {
    const partition = table.postgres.partition;
    const target = this.resolveTemporary(table.target, table.target.name);
    // Too long a name must be shortened here: Postgres would cut `<name>__sa_stage` to the
    // table's own name, and dropping the staging table would drop the table.
    const stage = this.resolveTarget({
      ...table.target,
      name: fitIdentifier(`${table.target.name}__sa_stage`),
    });
    const kind = this.partitionKindAsSql(partition.kind);
    const columns = (partition.columns || []).map(quotePostgresIdentifier).join(", ");
    // Tablespace on a partitioned parent sets the default placement inherited by
    // its child partitions (the parent itself stores no rows).
    const tablespace = table.postgres?.tablespace
      ? ` tablespace ${quotePostgresIdentifier(table.postgres.tablespace)}`
      : "";

    // The single INSERT into the parent cascades through every level of the
    // partition hierarchy, so only leaf partitions need to exist beforehand.
    const children = this.createChildPartitions(
      table.target,
      table.target.name,
      target,
      partition,
      !!table.postgres.unlogged,
    );
    const statements = [
      `drop table if exists ${stage} cascade`,
      `create unlogged table ${stage} as ${table.query} with no data`,
      `create table ${target} (like ${stage} including defaults) partition by ${kind} (${columns})${tablespace}`,
      ...children.statements,
      `insert into ${target} select * from (${table.query}) as q`,
      `drop table if exists ${stage} cascade`,
    ];
    return { statements, partitionNames: children.partitionNames };
  }

  // Emits CREATE TABLE statements for each child partition of `parentSql`. A child
  // carrying its own `subPartition` becomes a partitioned table (PARTITION BY ...)
  // and recurses to create its sub-partitions; a leaf child holds rows directly.
  // `parentName` is the parent's name before any shortening, so that the hash in a
  // shortened child name covers the whole path. Only the leaves hold rows, so only they
  // are created unlogged.
  private createChildPartitions(
    baseTarget: sqlanvil.ITarget,
    parentName: string,
    parentSql: string,
    partition: sqlanvil.PostgresOptions.IPartition,
    unlogged: boolean,
  ): IRelationBuild {
    const createLeaf = unlogged ? "create unlogged table" : "create table";
    const statements: string[] = [];
    const partitionNames: string[] = [];
    for (const bound of partition.partitions || []) {
      const childName = `${parentName}__${bound.name}`;
      const childSql = this.resolveTemporary(baseTarget, fitIdentifier(childName));
      partitionNames.push(fitIdentifier(childName));
      const sub = bound.subPartition;
      if (sub && (sub.columns || []).length > 0) {
        const subKind = this.partitionKindAsSql(sub.kind);
        const subColumns = (sub.columns || []).map(quotePostgresIdentifier).join(", ");
        statements.push(
          `create table ${childSql} partition of ${parentSql} for values ${bound.values} partition by ${subKind} (${subColumns})`,
        );
        const children = this.createChildPartitions(baseTarget, childName, childSql, sub, unlogged);
        statements.push(...children.statements);
        partitionNames.push(...children.partitionNames);
      } else {
        statements.push(
          `${createLeaf} ${childSql} partition of ${parentSql} for values ${bound.values}`,
        );
      }
    }
    if (partition.includeDefault) {
      const defaultName = fitIdentifier(`${parentName}__default`);
      const def = this.resolveTemporary(baseTarget, defaultName);
      statements.push(`${createLeaf} ${def} partition of ${parentSql} default`);
      partitionNames.push(defaultName);
    }
    return { statements, partitionNames };
  }

  private partitionKindAsSql(kind?: sqlanvil.PostgresOptions.Partition.Kind): string {
    switch (kind) {
      case sqlanvil.PostgresOptions.Partition.Kind.LIST:
        return "list";
      case sqlanvil.PostgresOptions.Partition.Kind.HASH:
        return "hash";
      case sqlanvil.PostgresOptions.Partition.Kind.RANGE:
      default:
        return "range";
    }
  }

  private createView(table: sqlanvil.ITable) {
    // Postgres dialect: CREATE VIEW target AS query
    const target = this.resolveTarget(table.target);
    return `create view ${target} as ${table.query}`;
  }

  private createMaterializedView(table: sqlanvil.ITable): IRelationBuild {
    // Postgres dialect: CREATE MATERIALIZED VIEW target AS query [WITH NO DATA].
    const target = this.resolveTemporary(table.target, table.target.name);
    const noData = table.postgres?.noData ? " with no data" : "";
    return {
      statements: [`create materialized view ${target} as ${table.query}${noData}`],
      partitionNames: [],
    };
  }

  private insertInto(table: sqlanvil.ITable, tableMetadata?: sqlanvil.ITableMetadata) {
    // Postgres dialect: INSERT INTO target (col1, col2) SELECT col1, col2 FROM (query) AS insertions
    const target = this.resolveTarget(table.target);
    const columns = tableMetadata?.fields.map((f) => quotePostgresIdentifier(f.name)) || [];
    const query = this.getIncrementalQuery(table);
    if (columns.length === 0) {
      return `insert into ${target} select * from (${query}) as insertions`;
    }
    return `insert into ${target} (${columns.join(", ")}) select ${columns.join(", ")} from (${query}) as insertions`;
  }

  private upsertInto(table: sqlanvil.ITable, tableMetadata?: sqlanvil.ITableMetadata) {
    // Postgres dialect: INSERT INTO target (col1, col2) SELECT col1, col2 FROM (query) AS insertions
    // ON CONFLICT (unique_keys) DO UPDATE SET col1 = EXCLUDED.col1, ...
    const target = this.resolveTarget(table.target);
    const columns = tableMetadata?.fields.map((f) => f.name) || [];
    const query = this.getIncrementalQuery(table);
    const uniqueKeys = table.uniqueKey.map(quotePostgresIdentifier).join(", ");

    if (columns.length === 0) {
      // If columns are unknown, we default to standard inserts
      return `insert into ${target} select * from (${query}) as insertions`;
    }

    const doubleQuotedCols = columns.map(quotePostgresIdentifier);
    const updateClauses = columns
      .filter((c) => !table.uniqueKey.includes(c))
      .map((c) => `${quotePostgresIdentifier(c)} = EXCLUDED.${quotePostgresIdentifier(c)}`)
      .join(", ");

    const onConflict =
      updateClauses.length > 0
        ? `on conflict (${uniqueKeys}) do update set ${updateClauses}`
        : `on conflict (${uniqueKeys}) do nothing`;

    return `insert into ${target} (${doubleQuotedCols.join(", ")}) select ${doubleQuotedCols.join(", ")} from (${query}) as insertions ${onConflict}`;
  }
}
