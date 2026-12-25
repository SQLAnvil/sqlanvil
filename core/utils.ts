import { Action, ActionProto } from "sa/core/actions";
import { Assertion } from "sa/core/actions/assertion";
import { DataPreparation } from "sa/core/actions/data_preparation";
import { Export } from "sa/core/actions/export";
import { Import } from "sa/core/actions/import";
import { IncrementalTable } from "sa/core/actions/incremental_table";
import { Notebook } from "sa/core/actions/notebook";
import { Operation } from "sa/core/actions/operation";
import { Script } from "sa/core/actions/script";
import { Table } from "sa/core/actions/table";
import { View } from "sa/core/actions/view";
import { Contextable, Resolvable } from "sa/core/contextables";
import * as Path from "sa/core/path";
import { Session } from "sa/core/session";
import { isResolvableArray } from "sa/core/targets";
import { sqlanvil } from "sa/protos/ts";

type actionsWithDependencies =
  | Table
  | View
  | IncrementalTable
  | Operation
  | Notebook
  | DataPreparation
  | Export
  | Import
  | Script;

export {
  nativeRequire,
  requireActionsConfigFile,
  resolveActionsConfigFilename,
} from "sa/core/project_files";

// Turns a selector pattern into an anchored RegExp in which "*" is a wildcard and
// everything else is literal text, e.g. "mrd*" -> /^mrd.*$/ and
// "*features*" -> /^.*features.*$/.
//
// Splitting on "*" first (after collapsing adjacent "*"s, so that ".*.*" is never emitted and
// can't backtrack catastrophically on a non-matching input; upstream #2500) is what keeps the
// rest simple: every "*" in a pattern is a
// wildcard by definition, so the pieces between them are pure literal text and can be
// escaped wholesale, then rejoined with ".*".
//
// The escape is needed because an action name is not regex-safe. Names are
// dot-separated - "schema.name", or "project.dataset.name" where the warehouse has a
// third part - and "." in a regex matches any character, so without escaping "schema.*"
// would also select "schemaXtable" (see the "literal dot" case in utils_test.ts). The
// set below is the usual list of JavaScript regex metacharacters with one deliberate
// omission: "*", which is left out because the split above has already consumed every
// "*", so none can reach here. ("]" and "\" carry backslashes for the character class's
// own syntax; "-" and "/" are not metacharacters outside a class and so need no
// escaping.)
//
// Note that "*" spans dots: "*.orders" selects every action whose name ends in
// ".orders", regardless of how many parts the name has. That is deliberate, since
// name length varies by warehouse (Postgres/MySQL give two parts, BigQuery three).
function globToRegExp(pattern: string): RegExp {
  const escapeLiteral = (literal: string) => literal.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${pattern.replace(/\*+/g, "*").split("*").map(escapeLiteral).join(".*")}$`);
}

/** @internal */
export interface IMatchCandidate {
  fullName: string;
  shortName?: string;
  key: string;
  disambiguatedName?: string;
}

/** @internal */
export function matchCandidatePatterns(
  patterns: string[],
  candidates: IMatchCandidate[],
): string[] {
  const matchedKeys: string[] = [];
  patterns.forEach((pattern) => {
    if (pattern.includes("*")) {
      // Wildcard selector: patterns containing "." match the full readable target string;
      // otherwise they match the unqualified action name, with no ambiguity error.
      const regExp = globToRegExp(pattern);
      const matchFullTarget = pattern.includes(".");
      candidates.forEach((candidate) => {
        const value = matchFullTarget ? candidate.fullName : candidate.shortName;
        if (value !== undefined && regExp.test(value)) {
          matchedKeys.push(candidate.key);
        }
      });
    } else if (pattern.includes(".")) {
      // Dotted selectors are already fully qualified in CLI syntax, so when distinct targets
      // render to the same dotted string, all matching targets are selected.
      candidates.forEach((candidate) => {
        if (candidate.fullName === pattern) {
          matchedKeys.push(candidate.key);
        }
      });
    } else {
      const matching = candidates.filter((candidate) => candidate.shortName === pattern);
      if (matching.length === 0) {
        return;
      }
      if (matching.length > 1) {
        const fullNames = matching.map((candidate) => candidate.fullName);
        const displayNames =
          new Set(fullNames).size < fullNames.length
            ? matching.map((candidate) => candidate.disambiguatedName || candidate.fullName)
            : fullNames;
        throw new Error(ambiguousActionNameMsg(pattern, displayNames));
      }
      matchedKeys.push(matching[0].key);
    }
  });
  return matchedKeys;
}

/** @internal */
export function matchPatterns(patterns: string[], values: string[]) {
  return matchCandidatePatterns(
    patterns,
    values.map((value) => ({
      fullName: value,
      shortName: value.split(".").slice(-1)[0],
      key: value,
    })),
  );
}

export function getCallerFile(rootDir: string) {
  let lastfile: string;
  const stack = getCurrentStack();
  while (stack.length) {
    const rawNextLastfile = stack.shift().getFileName();
    if (!rawNextLastfile) {
      continue;
    }
    const nextLastfile = Path.toPosixPath(rawNextLastfile);
    // An empty rootDir (a host that doesn't set projectDir) matches every file, as before.
    if (rootDir && !Path.startsWithPath(nextLastfile, rootDir)) {
      continue;
    }
    if (nextLastfile.includes("node_modules")) {
      continue;
    }
    // If it's in the root directory we'll take it, but keep searching
    // for a better match.
    lastfile = nextLastfile;
    if (!(nextLastfile.includes("definitions/") || nextLastfile.includes("models/"))) {
      continue;
    }
    break;
  }
  if (!lastfile) {
    if ((global as any).__sqlanvil_current_file) {
      lastfile = (global as any).__sqlanvil_current_file;
    } else {
      // This is likely caused by Session.compileError() being called inside Session.compile().
      // If so, explicitly pass the filename to Session.compileError().
      throw new Error("Unable to find valid caller file; please report this issue.");
    }
  }
  return Path.relativePath(lastfile, rootDir);
}

function getCurrentStack(): NodeJS.CallSite[] {
  const originalStackTraceLimit = Error.stackTraceLimit;
  const originalPrepareStackTrace = Error.prepareStackTrace;
  try {
    Error.stackTraceLimit = Number.POSITIVE_INFINITY;
    Error.prepareStackTrace = (err, stack) => {
      return stack;
    };
    return new Error().stack as unknown as NodeJS.CallSite[];
  } finally {
    Error.stackTraceLimit = originalStackTraceLimit;
    Error.prepareStackTrace = originalPrepareStackTrace;
  }
}

export function graphHasErrors(graph: sqlanvil.ICompiledGraph) {
  return graph.graphErrors?.compilationErrors.length > 0;
}

const invalidRefInputMessage =
  "Invalid input. Accepted inputs include: a single object containing " +
  "an (optional) 'database', (optional) 'schema', and 'name', " +
  "or 1-3 inputs consisting of an (optional) database, (optional) schema, and 'name'.";

export function toResolvable(ref: Resolvable | string[], rest: string[] = []): Resolvable {
  if (Array.isArray(ref) && rest.length > 0) {
    throw new Error(invalidRefInputMessage);
  }
  if (rest.length === 0 && !Array.isArray(ref)) {
    return ref;
  }
  const resolvableArray = Array.isArray(ref) ? ref.reverse() : [ref, ...rest].reverse();
  if (!isResolvableArray(resolvableArray)) {
    throw new Error(invalidRefInputMessage);
  }
  const [name, schema, database] = resolvableArray;
  return { database, schema, name };
}

export function resolvableAsTarget(
  resolvable: Resolvable | sqlanvil.ActionConfig.Target,
): sqlanvil.Target {
  if (typeof resolvable === "string") {
    return sqlanvil.Target.create({
      name: resolvable,
    });
  }
  const actionConfigTarget = resolvable as sqlanvil.ActionConfig.ITarget;
  if (
    actionConfigTarget instanceof sqlanvil.ActionConfig.Target ||
    actionConfigTarget.dataset !== undefined ||
    actionConfigTarget.project !== undefined
  ) {
    return sqlanvil.Target.create({
      name: actionConfigTarget.name,
      schema: actionConfigTarget.dataset,
      database: actionConfigTarget.project,
      includeDependentAssertions: actionConfigTarget.includeDependentAssertions,
    });
  }
  return sqlanvil.Target.create(resolvable);
}

export function stringifyResolvable(res: Resolvable) {
  return typeof res === "string" ? res : JSON.stringify(res);
}

export function ambiguousActionNameMsg(act: Resolvable, allActs: Action[] | string[]) {
  const allActNames =
    typeof allActs[0] === "string"
      ? allActs
      : (allActs as Array<Table | Operation | Assertion>).map(
          (r) => `${r.getTarget().schema}.${r.getTarget().name}`,
        );
  return `Ambiguous Action name: ${stringifyResolvable(
    act,
  )}. Did you mean one of: ${allActNames.join(", ")}.`;
}

/**
 * @deprecated use ActionBuilder.applySessionToTarget() instead.
 */
export function target(
  config: sqlanvil.IProjectConfig,
  name: string,
  schema?: string,
  database?: string,
): sqlanvil.ITarget {
  return sqlanvil.Target.create({
    name,
    schema: schema || config.defaultSchema || undefined,
    database: database || config.defaultDatabase || undefined,
  });
}

/**
 * Checks that the given list of keys completely covers all supported keys in the given interface.
 */
export function strictKeysOf<T>() {
  return <U extends Array<keyof T>>(
    array: U & ([keyof T] extends [U[number]] ? unknown : Array<["Needs to be all of", T]>),
  ) => array;
}

/**
 * Will throw an error if the provided object contains any properties that aren't in the provided list.
 * @deprecated verifyObjectMatchesProto will be replacing this soon.
 */
export function checkExcessProperties<T>(
  reportError: (e: Error) => void,
  object: T,
  supportedProperties: string[],
  name?: string,
) {
  const extraProperties = Object.keys(object).filter(
    (key) => !(supportedProperties as string[]).includes(key),
  );
  if (extraProperties.length > 0) {
    reportError(
      new Error(
        `Unexpected property "${extraProperties[0]}"${
          !!name ? ` in ${name}` : ""
        }. Supported properties are: ${JSON.stringify(supportedProperties)}`,
      ),
    );
  }
}

export function validateQueryString(session: Session, query: string, filename: string) {
  if (query?.trim().slice(-1) === ";") {
    session.compileError(
      new Error(
        "Semi-colons are not allowed at the end of SQL statements.",
        // This can break the statement because of appended adapter specific SQL.
      ),
      filename,
    );
  }
}

export function validateNoMixedCompilationMode(
  session: Session,
  filename: string,
  contextableQuery: Contextable<any, any>,
  contextableWhere: Contextable<any, any>,
  contextablePostOps: Array<Contextable<any, any>>,
  contextablePreOps: Array<Contextable<any, any>>,
) {
  let flattenPostOps: unknown[] = [];
  contextablePostOps.forEach((op) => {
    flattenPostOps = flattenPostOps.concat(typeof op === "object" ? op : [op]);
  });
  let flattenPreOps: unknown[] = [];
  contextablePreOps.forEach((op) => {
    flattenPreOps = flattenPreOps.concat(typeof op === "object" ? op : [op]);
  });
  const conflictingProperties: string[] = [];
  if (!!contextableQuery) {
    conflictingProperties.push("query");
  }
  if (!!contextableWhere) {
    conflictingProperties.push("where");
  }
  if (!!flattenPostOps.length) {
    conflictingProperties.push("postOps");
  }
  if (!!flattenPreOps.length) {
    conflictingProperties.push("preOps");
  }
  if (conflictingProperties.length) {
    const err = new Error(
      `Cannot mix AoT and JiT compilation in action. The following AoT properties were found: ${conflictingProperties.join(
        ", ",
      )}`,
    );
    session.compileError(err, filename);
    throw err;
  }
}

// sqlanvil has no run-time JiT compiler. The authoring surface (.jitCode() on table/view/
// incremental/operation/assertion, and jitData()) came in with upstream syncs (#2109/#2170/
// #2182), but the runtime that executes it — upstream #2211, released in dataform 3.0.64 —
// was deliberately not merged: its Runner rewrite drops the per-action `withClientLock`
// lease, which is a no-op for BigQuery's stateless REST client but would demote our postgres
// and mysql adapters from one pooled connection per action to one per statement, silently
// breaking temp tables, session GUCs, and transactions spanning pre_operations -> main ->
// post_operations. See the 3.0.64 note in version.bzl for the full rationale.
//
// Until a JiT runtime is written against the leased-connection model, reject JiT at compile
// time. The alternative is worse: build.ts never copies jitCode onto the ExecutionAction and
// run.ts has no JiT path, so a JiT action would compile clean and then quietly do nothing.
// Throwing (rather than only recording) matters — Session.compile() catches per action,
// attributes the error to the right file/target, and drops the action from the graph.
export function rejectJitCompilation(feature: string): never {
  throw new Error(
    `${feature} is not supported by sqlanvil: there is no run-time JiT compiler, so a JiT ` +
      `action would compile successfully and then never execute. Generate the SQL at ` +
      `compile time instead — use .query() (or a type: "operations" action).`,
  );
}

/**
 * Checks if the Cloud Resource connection has a valid format.
 * @param connection String to be validated.
 */
export function validateConnectionFormat(connection: string) {
  // Connection pattern of the form project.location.connection_id. Example:
  // my-project.us-central1.my-connection
  const dotPattern = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/;

  // Connection pattern of the form projects/<substring>/locations/<substring>/connections/<substring>
  // Example: projects/my-project/locations/us-central1/connections/my-connection
  // Substrings cannot contain '/'.
  const resourcePattern = /^projects\/[^/]+\/locations\/[^/]+\/connections\/[^/]+$/;

  const isValidFormat = dotPattern.test(connection) || resourcePattern.test(connection);

  if (connection !== "DEFAULT" && !isValidFormat) {
    throw new Error(
      "The connection must be in the format `{project}.{location}.{connection_id}` or `projects/{project}/locations/{location}/connections/{connection_id}`, or be set to `DEFAULT`.",
    );
  }
}

/**
 * Checks if the storageUri is a valid GCS path.
 * @param storageUri String to be validated.
 */
export function validateStorageUriFormat(storageUri: string) {
  // storageUri must have format gs://<bucket_name>/<path_to_data>
  const gcsPathPattern = /^gs:\/\/([^/]+)\/(.+)$/;

  if (!gcsPathPattern.test(storageUri)) {
    throw new Error("The storage URI must be in the format `gs://{bucket_name}/{path_to_data}`.");
  }
}

/**
 * Returns a file format for an Iceberg table, as specified in the user's config file.
 * @param configFileFormat User-provided file format, if it exists.
 * @return File format used when creating an Iceberg table.
 */
export function getFileFormatValueForIcebergTable(
  configFileFormat?: string | sqlanvil.ActionConfig.IcebergTableConfig.FileFormat,
): sqlanvil.FileFormat {
  if (!configFileFormat) {
    // Default to PARQUET if fileFormat is undefined or FILE_FORMAT_UNSPECIFIED (0).
    return sqlanvil.FileFormat.PARQUET;
  }

  const normalizedFormat =
    typeof configFileFormat === "string" ? configFileFormat.toUpperCase() : configFileFormat;
  switch (normalizedFormat) {
    case "PARQUET":
    case sqlanvil.ActionConfig.IcebergTableConfig.FileFormat.PARQUET:
      return sqlanvil.FileFormat.PARQUET;

    default:
      throw new Error(`File format ${configFileFormat} is not supported.`);
  }
}

/**
 * Returns the connection for an Iceberg table, as specified in the user's config file.
 * Defaults to "DEFAULT" if no connection is provided.
 * @param configConnection defined in the config block
 * @param defaultConnection defined in workflow_settings.yaml.
 * @returns Connection used when creating an Iceberg table.
 */
export function getConnectionForIcebergTable(
  configConnection?: string,
  defaultConnection?: string,
): string {
  if (configConnection) {
    return configConnection;
  } else if (defaultConnection) {
    return defaultConnection;
  } else {
    return "DEFAULT";
  }
}

/**
 * Constructs the storage URI for an Iceberg table from storageUri, bucketName,
 * tableFolderRoot, and tableFolderSubpath provided in the config file. Returns
 * undefined if a complete URI cannot be formed.
 * @returns Storage URI used when creating an Iceberg table.
 */
export function getStorageUriForIcebergTable(
  bucketName: string,
  tableFolderRoot: string,
  tableFolderSubpath: string,
): string {
  return `gs://${bucketName}/${tableFolderRoot}/${tableFolderSubpath}`;
}

/**
 * Returns the bucketName which will be used to construct storageUri for an
 * Iceberg table. If the bucketName is provided in the config block, that value
 * will be used. Otherwise, defaultBucketName defined in workflow_settings.yaml
 * will be used. If none of those two values are defined, we throw an error.
 * @param defaultBucketName defined in workflow_settings.yaml
 * @param configBucketName defined in the config block
 * @returns bucketName used to construct storageUri for Iceberg tables
 */
export function getEffectiveBucketName(
  defaultBucketName?: string,
  configBucketName?: string,
): string {
  if (configBucketName) {
    return configBucketName;
  } else if (defaultBucketName) {
    return defaultBucketName;
  } else {
    throw new Error(
      "When defining an Iceberg table, bucket name must be defined in workflow_settings.yaml or the config block.",
    );
  }
}

/**
 * Returns the tableFolderRoot which will be used to construct storageUri for an
 * Iceberg table. If the tableFolderRoot is provided in the config block, that
 * value will be used. Otherwise, defaultTableFolderRoot defined in
 * workflow_settings.yaml will be used. If none of those two values are
 * defined, "_sqlanvil" will be used.
 * @param defaultTableFolderRoot defined in workflow_settings.yaml
 * @param configTableFolderRoot defined in the config block
 * @returns tableFolderRoot used to construct storageUri for Iceberg tables
 */
export function getEffectiveTableFolderRoot(
  defaultTableFolderRoot?: string,
  configTableFolderRoot?: string,
): string {
  if (configTableFolderRoot) {
    return configTableFolderRoot;
  } else if (defaultTableFolderRoot) {
    return defaultTableFolderRoot;
  } else {
    return "_sqlanvil";
  }
}

/**
 * Returns the tableFolderSubpath which will be used to construct storageUri for
 * an Iceberg table. If the tableFolderSubpath is provided in the config block,
 * that value will be used. Otherwise, defaultTableFolderSubpath defined in
 * workflow_settings.yaml will be used. If none of those two values are
 * defined, "{dataset_name}/{table_name}"" will be used.
 * @param datasetName Might be used to construct the tableFolderSubpath if no alternative value is available.
 * @param tableName Might be used to construct the tableFolderSubpath if no alternative value is available.
 * @param defaultTableFolderSubpath defined in workflow_settings.yaml
 * @param configTableFolderSubpath defined in the config block
 */
export function getEffectiveTableFolderSubpath(
  datasetName: string,
  tableName: string,
  defaultTableFolderSubpath?: string,
  configTableFolderSubpath?: string,
): string {
  if (configTableFolderSubpath) {
    return configTableFolderSubpath;
  } else if (defaultTableFolderSubpath) {
    return defaultTableFolderSubpath;
  } else {
    return `${datasetName}/${tableName}`;
  }
}

export function tableTypeStringToEnum(type: string, throwIfUnknown: boolean) {
  switch (type) {
    case "table":
      return sqlanvil.TableType.TABLE;
    case "incremental":
      return sqlanvil.TableType.INCREMENTAL;
    case "view":
      return sqlanvil.TableType.VIEW;
    default: {
      if (throwIfUnknown) {
        throw new Error(`Unexpected table type: ${type}`);
      }
      return sqlanvil.TableType.UNKNOWN_TYPE;
    }
  }
}

export function tableTypeEnumToString(enumType: sqlanvil.TableType) {
  return sqlanvil.TableType[enumType].toLowerCase();
}

export function setOrValidateTableEnumType(table: sqlanvil.ITable) {
  let enumTypeFromStr: sqlanvil.TableType | null = null;
  if (table.type !== "" && table.type !== undefined) {
    enumTypeFromStr = tableTypeStringToEnum(table.type, true);
  }
  if (table.enumType === sqlanvil.TableType.UNKNOWN_TYPE || table.enumType === undefined) {
    table.enumType = enumTypeFromStr!;
  } else if (enumTypeFromStr !== null && table.enumType !== enumTypeFromStr) {
    throw new Error(
      `Table str type "${table.type}" and enumType "${tableTypeEnumToString(
        table.enumType,
      )}" are not equivalent.`,
    );
  }
}

export function extractActionDetailsFromFileName(path: string): {
  fileExtension: string;
  fileNameAsTargetName: string;
} {
  const basename = Path.basename(path);
  const fileExtension = Path.fileExtension(path);
  return { fileExtension, fileNameAsTargetName: basename };
}

// protobufjs create() keeps an enum given by name (`method: "gin"`) as a plain string, and the
// binary encode the runner receives turns any string into 0, silently picking the first value.
// Resolve names (any case) and valid numbers here; an unset value stays unset.
function resolveEnum(
  enumType: { [name: string]: string | number },
  given: unknown,
  description: string,
): number | undefined {
  if (given === undefined || given === null || given === "") {
    return undefined;
  }
  if (typeof given === "number" && typeof enumType[given] === "string") {
    return given;
  }
  if (typeof given === "string") {
    const value = enumType[given.toUpperCase()];
    if (typeof value === "number") {
      return value;
    }
  }
  const names = Object.keys(enumType)
    .filter((name) => isNaN(Number(name)))
    .map((name) => name.toLowerCase());
  throw new Error(`Unknown ${description} "${given}"; use one of: ${names.join(", ")}.`);
}

function normalizePostgresPartition(
  partition: sqlanvil.PostgresOptions.IPartition,
): sqlanvil.PostgresOptions.IPartition {
  return {
    ...partition,
    kind: resolveEnum(
      sqlanvil.PostgresOptions.Partition.Kind,
      partition.kind,
      "postgres partition kind",
    ),
    partitions: (partition.partitions || []).map((bound) =>
      bound.subPartition
        ? { ...bound, subPartition: normalizePostgresPartition(bound.subPartition) }
        : bound,
    ),
  };
}

function postgresPartitionColumns(
  partition: sqlanvil.PostgresOptions.IPartition | null | undefined,
): string[] {
  // The generator ignores a partition without columns, and everything nested in it.
  if (!partition?.columns?.length) {
    return [];
  }
  return [
    ...partition.columns,
    ...(partition.partitions || []).flatMap((bound) =>
      postgresPartitionColumns(bound.subPartition),
    ),
  ];
}

// Postgres can only enforce a unique key on a partitioned table when the key holds every
// partition and sub-partition column.
export function validateUniqueKeyCoversPartition(
  uniqueKey: string[] | null | undefined,
  partition: sqlanvil.PostgresOptions.IPartition | null | undefined,
) {
  if (!uniqueKey?.length) {
    return;
  }
  const missing = new Set(
    postgresPartitionColumns(partition).filter((column) => !uniqueKey.includes(column)),
  );
  if (missing.size > 0) {
    const names = [...missing].map((column) => `"${column}"`).join(", ");
    throw new Error(
      `uniqueKey must include every postgres.partition column, sub-partitions included; ` +
        `missing: ${names}. Postgres cannot enforce the key without them.`,
    );
  }
}

const IN_PLACE_REFRESH_POLICY = "on_dependency_change";

// The generator takes any other text as unset, so a misspelled policy would rebuild the
// materialized view on every run without a word.
function validateRefreshPolicy(postgres: sqlanvil.IPostgresOptions) {
  // An unset field of a protobufjs message reads as "" from its prototype.
  const given = Object.prototype.hasOwnProperty.call(postgres, "refreshPolicy")
    ? postgres.refreshPolicy
    : undefined;
  if (given !== undefined && given !== null && given !== IN_PLACE_REFRESH_POLICY) {
    throw new Error(
      `Unknown postgres refreshPolicy "${given}"; use "${IN_PLACE_REFRESH_POLICY}", or leave it out.`,
    );
  }
}

// Validates a `postgres: {}` block's refreshPolicy and converts its enum names (index method,
// partition kind).
export function normalizePostgresOptions(
  postgres: sqlanvil.IPostgresOptions,
): sqlanvil.PostgresOptions {
  validateRefreshPolicy(postgres);
  return sqlanvil.PostgresOptions.create({
    ...postgres,
    indexes: (postgres.indexes || []).map((index) => ({
      ...index,
      method: resolveEnum(
        sqlanvil.PostgresOptions.Index.Method,
        index.method,
        "postgres index method",
      ),
    })),
    ...(postgres.partition ? { partition: normalizePostgresPartition(postgres.partition) } : {}),
  });
}

// Converts the enum names in a `mysql: {}` block (partition kind).
export function normalizeMysqlOptions(mysql: sqlanvil.IMysqlOptions): sqlanvil.MysqlOptions {
  if (!mysql.partition) {
    return sqlanvil.MysqlOptions.create(mysql);
  }
  return sqlanvil.MysqlOptions.create({
    ...mysql,
    partition: {
      ...mysql.partition,
      kind: resolveEnum(
        sqlanvil.MysqlOptions.Partition.Kind,
        mysql.partition.kind,
        "mysql partition kind",
      ),
    },
  });
}

// Validates a table's `supabase: {}` block and converts its enum names (vector indexType, and
// those of a nested `postgres:` block). An omitted indexType means HNSW, matching vectorIndex().
export function normalizeSupabaseOptions(
  supabase: sqlanvil.ISupabaseOptions,
  warehouse: string | null | undefined,
): sqlanvil.SupabaseOptions {
  const resolvedWarehouse = (warehouse || "bigquery").toLowerCase();
  if (resolvedWarehouse !== "supabase") {
    throw new Error(
      `The supabase: {} block requires warehouse: supabase (this project uses ` +
        `"${resolvedWarehouse}"); on other warehouses it would be ignored.`,
    );
  }
  const IndexType = sqlanvil.SupabaseOptions.VectorConfig.IndexType;
  const vectors = (supabase.vectors || []).map((vector) => {
    if (!vector.column) {
      throw new Error(`Each supabase.vectors entry needs a 'column'.`);
    }
    const indexType = resolveEnum(IndexType, vector.indexType, "vector indexType");
    return { ...vector, indexType: indexType === undefined ? IndexType.HNSW : indexType };
  });
  return sqlanvil.SupabaseOptions.create({
    ...supabase,
    vectors,
    ...(supabase.postgres ? { postgres: normalizePostgresOptions(supabase.postgres) } : {}),
  });
}

// Converts the config proto's target proto to the compiled graph proto's representation.
export function configTargetToCompiledGraphTarget(configTarget: sqlanvil.ActionConfig.Target) {
  const compiledGraphTarget: sqlanvil.ITarget = { name: configTarget.name };
  if (configTarget.project) {
    compiledGraphTarget.database = configTarget.project;
  }
  if (configTarget.dataset) {
    compiledGraphTarget.schema = configTarget.dataset;
  }
  if (configTarget.hasOwnProperty("includeDependentAssertions")) {
    compiledGraphTarget.includeDependentAssertions = configTarget.includeDependentAssertions;
  }
  return sqlanvil.Target.create(compiledGraphTarget);
}

// Converts a config proto's action config proto to the compiled graph proto's representation.
// Action config protos roughly contain target protos fields.
export function actionConfigToCompiledGraphTarget(
  actionConfig:
    | sqlanvil.ActionConfig.TableConfig
    | sqlanvil.ActionConfig.ViewConfig
    | sqlanvil.ActionConfig.IncrementalTableConfig
    | sqlanvil.ActionConfig.OperationConfig
    | sqlanvil.ActionConfig.AssertionConfig
    | sqlanvil.ActionConfig.DeclarationConfig
    | sqlanvil.ActionConfig.NotebookConfig
    | sqlanvil.ActionConfig.DataPreparationConfig
    | sqlanvil.ActionConfig.DataPreparationConfig.ErrorTableConfig
    | sqlanvil.ActionConfig.Target,
): sqlanvil.Target {
  const compiledGraphTarget = sqlanvil.Target.create({ name: actionConfig.name });
  if ("project" in actionConfig && actionConfig.project !== undefined) {
    compiledGraphTarget.database = actionConfig.project;
  }
  if ("location" in actionConfig && actionConfig.location !== undefined) {
    // This is a hack around the limitations of the compiled graph's target proto not having a
    // "location" field.
    compiledGraphTarget.schema = actionConfig.location;
  }
  if ("dataset" in actionConfig && actionConfig.dataset !== undefined) {
    compiledGraphTarget.schema = actionConfig.dataset;
  }
  return compiledGraphTarget;
}

export function checkAssertionsForDependency(
  action: actionsWithDependencies,
  resolvable: Resolvable,
): sqlanvil.Target {
  const dependencyTarget = resolvableAsTarget(resolvable);
  if (
    !dependencyTarget.hasOwnProperty("includeDependentAssertions") &&
    !(action instanceof DataPreparation)
  ) {
    // dependency `includeDependentAssertions` takes precedence over the config's `dependOnDependencyAssertions`
    dependencyTarget.includeDependentAssertions = action.dependOnDependencyAssertions;
  }

  // check if same dependency already exist in this action but with opposite value for includeDependentAssertions
  const dependencyTargetString = action.session.compilationSql().resolveTarget(dependencyTarget);
  if (action.includeAssertionsForDependency.has(dependencyTargetString)) {
    if (
      action.includeAssertionsForDependency.get(dependencyTargetString) !==
      dependencyTarget.includeDependentAssertions
    ) {
      action.session.compileError(
        `Conflicting "includeDependentAssertions" properties are not allowed. Dependency ${dependencyTarget.name} has different values set for this property.`,
        action.getFileName(),
        action.getTarget(),
      );
      return;
    }
  }
  action.includeAssertionsForDependency.set(
    dependencyTargetString,
    dependencyTarget.includeDependentAssertions,
  );
  return dependencyTarget;
}

/**
 * Multimap of resolvable targets to values.
 * Allows the lookup by name/schema/database and their subsets.
 */
export class ResolvableMap<T> {
  private byName: Map<string, T[]> = new Map();
  private bySchemaAndName: Map<string, Map<string, T[]>> = new Map();
  private byDatabaseAndName: Map<string, Map<string, T[]>> = new Map();
  private byDatabaseSchemaAndName: Map<string, Map<string, Map<string, T[]>>> = new Map();

  public constructor(values?: Array<{ actionTarget: sqlanvil.ITarget; value: T }>) {
    if (values) {
      for (const { actionTarget, value } of values) {
        this.set(actionTarget, value);
      }
    }
  }

  public set(actionTarget: sqlanvil.ITarget, value: T) {
    this.setByNameLevel(this.byName, actionTarget.name, value);

    if (!!actionTarget.schema) {
      this.setBySchemaLevel(this.bySchemaAndName, actionTarget, value);
    }

    if (!!actionTarget.database) {
      if (!this.byDatabaseAndName.has(actionTarget.database)) {
        this.byDatabaseAndName.set(actionTarget.database, new Map());
      }
      const forDatabaseNoSchema = this.byDatabaseAndName.get(actionTarget.database);
      this.setByNameLevel(forDatabaseNoSchema, actionTarget.name, value);

      if (!!actionTarget.schema) {
        if (!this.byDatabaseSchemaAndName.has(actionTarget.database)) {
          this.byDatabaseSchemaAndName.set(actionTarget.database, new Map());
        }
        const forDatabase = this.byDatabaseSchemaAndName.get(actionTarget.database);
        this.setBySchemaLevel(forDatabase, actionTarget, value);
      }
    }
  }

  public find(actionTarget: sqlanvil.ITarget): T[] {
    if (!!actionTarget.database) {
      if (!!actionTarget.schema) {
        return (
          this.byDatabaseSchemaAndName
            .get(actionTarget.database)
            ?.get(actionTarget.schema)
            ?.get(actionTarget.name) || []
        );
      }
      return this.byDatabaseAndName.get(actionTarget.database)?.get(actionTarget.name) || [];
    }
    if (!!actionTarget.schema) {
      return this.bySchemaAndName.get(actionTarget.schema)?.get(actionTarget.name) || [];
    }
    return this.byName.get(actionTarget.name) || [];
  }

  private setByNameLevel(targetMap: Map<string, T[]>, name: string, value: T) {
    if (!targetMap.has(name)) {
      targetMap.set(name, []);
    }
    targetMap.get(name).push(value);
  }

  private setBySchemaLevel(
    targetMap: Map<string, Map<string, T[]>>,
    actionTarget: sqlanvil.ITarget,
    value: T,
  ) {
    if (!targetMap.has(actionTarget.schema)) {
      targetMap.set(actionTarget.schema, new Map());
    }
    const forSchema = targetMap.get(actionTarget.schema);
    this.setByNameLevel(forSchema, actionTarget.name, value);
  }
}
