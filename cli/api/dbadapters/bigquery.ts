import {
  BigQuery,
  BigQueryOptions,
  GetTablesResponse,
  TableField,
  TableMetadata,
} from "@google-cloud/bigquery";
import { AuthClient, gaxios, GoogleAuth, Impersonated, OAuth2Client } from "google-auth-library";
import Long from "long";
import { PromisePoolExecutor } from "promise-pool-executor";

import { collectEvaluationQueries, QueryOrAction } from "sa/cli/api/dbadapters/execution_sql";
import {
  IBigQueryError,
  IDbAdapter,
  IDbClient,
  IExecutionResult,
  IExecutionResultRaw,
  OnCancel,
} from "sa/cli/api/dbadapters/index";
import { parseBigqueryEvalError } from "sa/cli/api/utils/error_parsing";
import { LimitedResultSet } from "sa/cli/api/utils/results";
import { coerceAsError } from "sa/common/errors/errors";
import { retry } from "sa/common/promises";
import { sqlanvil } from "sa/protos/ts";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
// Needed to query BigQuery external tables backed by Google Drive (Sheets, CSV files); they are
// only read, so read-only access is enough (upstream #2510).
export const BIGQUERY_EXTRA_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/drive.readonly",
];

/**
 * An AuthClient that delegates to a client resolved only when it's needed, e.g. Application Default
 * Credentials from `GoogleAuth.getClient()` (which caches the resolved client). This allows an
 * impersonated client to be created synchronously.
 */
export class DeferredAuthClient extends AuthClient {
  constructor(private readonly resolveClient: () => Promise<AuthClient>) {
    super();
  }

  public async getAccessToken(): Promise<{
    token?: string | null;
    res?: gaxios.GaxiosResponse | null;
  }> {
    return (await this.resolveClient()).getAccessToken();
  }

  public async getRequestHeaders(url?: string | URL): Promise<Headers> {
    return (await this.resolveClient()).getRequestHeaders(url);
  }

  public async request<T>(options: gaxios.GaxiosOptions): gaxios.GaxiosPromise<T> {
    return (await this.resolveClient()).request<T>(options);
  }
}

/** Creates a client that impersonates `targetPrincipal`, authenticating with `sourceClient`. */
export function createImpersonatedClient(
  targetPrincipal: string,
  sourceClient: AuthClient,
): Impersonated {
  return new Impersonated({
    sourceClient,
    targetPrincipal,
    targetScopes: [CLOUD_PLATFORM_SCOPE, ...BIGQUERY_EXTRA_SCOPES],
  });
}

/**
 * Returns a client that impersonates `credentials.impersonateServiceAccount`, or undefined if it
 * isn't set (or an `accessToken` is set — see bigQueryClientOptions). The service account key in
 * `credentials.credentials`, or Application Default Credentials if it's empty, is used as the
 * source credentials.
 */
export function createAuthClient(credentials: sqlanvil.IBigQuery): AuthClient | undefined {
  if (!credentials.impersonateServiceAccount || credentials.accessToken) {
    return undefined;
  }
  const sourceAuth = new GoogleAuth({
    credentials: credentials.credentials && JSON.parse(credentials.credentials),
    scopes: [CLOUD_PLATFORM_SCOPE],
  });
  return createImpersonatedClient(
    credentials.impersonateServiceAccount,
    new DeferredAuthClient(() => sourceAuth.getClient()),
  );
}

/**
 * Build the `@google-cloud/bigquery` client options for a set of credentials. Four auth modes, in
 * precedence order:
 *   1. `accessToken` — a short-lived OAuth2 token (the keyless SQLAnvil Cloud path: the runner mints
 *      it by impersonating a customer-selected service account). Wrapped in an `OAuth2Client` so the
 *      client authenticates as that SA. No key held anywhere.
 *   2. `impersonateServiceAccount` — the CLI itself impersonates that service account, using the
 *      `credentials` key or ADC as the source identity (upstream #2362). The caller passes the
 *      `authClient` from createAuthClient() so every project's client shares one impersonated token.
 *   3. `credentials` — a JSON service-account key.
 *   4. none — Application Default Credentials (the library's own fallback).
 * Exported for unit testing (the client itself is otherwise constructed lazily/mocked).
 */
export function bigQueryClientOptions(
  credentials: sqlanvil.IBigQuery,
  projectId: string,
  authClient?: AuthClient,
): BigQueryOptions {
  const base: BigQueryOptions = {
    projectId,
    scopes: [...BIGQUERY_EXTRA_SCOPES],
    // Empty string is not a valid BigQuery location; omit it so the client/job auto-detects the
    // location from the referenced tables (e.g. a runner-extract source with no location set).
    location: credentials.location || undefined,
  };
  if (credentials.accessToken) {
    const tokenClient = new OAuth2Client();
    tokenClient.setCredentials({ access_token: credentials.accessToken });
    return { ...base, authClient: tokenClient };
  }
  if (authClient) {
    return { ...base, authClient };
  }
  return {
    ...base,
    credentials: credentials.credentials ? JSON.parse(credentials.credentials) : undefined,
  };
}

const BIGQUERY_DATE_RELATED_FIELDS = [
  "BigQueryDate",
  "BigQueryTime",
  "BigQueryTimestamp",
  "BigQueryDatetime",
];

const BIGQUERY_INTERNAL_ERROR_JOB_MAX_ATTEMPTS = 3;

export interface IBigQueryExecutionOptions {
  actionRetryLimit?: number;
  labels?: { [label: string]: string };
  location?: string;
  jobPrefix?: string;
  dryRun?: boolean;
  reservation?: string;
}

export type BigQueryClientProvider = (projectId?: string) => BigQuery;

export function createBigQueryClientProvider(
  credentials: sqlanvil.IBigQuery,
): BigQueryClientProvider {
  const clients = new Map<string, BigQuery>();
  // Shared by the clients of all projects, so that they reuse the same impersonated token.
  const authClient = createAuthClient(credentials);
  return (projectId?: string) => {
    projectId = projectId || credentials.projectId;
    if (!clients.has(projectId)) {
      // bigQueryClientOptions carries the accessToken > impersonation > JSON key > ADC precedence.
      clients.set(
        projectId,
        new BigQuery(bigQueryClientOptions(credentials, projectId, authClient)),
      );
    }
    return clients.get(projectId);
  };
}

/** Maps BigQuery REST API `Table.type` strings to `TableMetadata.Type`. */
export function mapBigQueryTableType(rawType?: string): sqlanvil.TableMetadata.Type {
  switch (rawType) {
    case "TABLE":
      return sqlanvil.TableMetadata.Type.TABLE;
    case "VIEW":
      return sqlanvil.TableMetadata.Type.VIEW;
    case "MATERIALIZED_VIEW":
      return sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW;
    case "EXTERNAL":
      return sqlanvil.TableMetadata.Type.EXTERNAL;
    case "SNAPSHOT":
      return sqlanvil.TableMetadata.Type.SNAPSHOT;
    default:
      return sqlanvil.TableMetadata.Type.UNKNOWN;
  }
}

export class BigQueryDbAdapter implements IDbAdapter {
  private bigQueryCredentials: sqlanvil.IBigQuery;
  private pool: PromisePoolExecutor;
  private clientProvider: BigQueryClientProvider;

  constructor(
    credentials: sqlanvil.IBigQuery,
    options?: {
      concurrencyLimit?: number;
      clientProvider?: BigQueryClientProvider;
    },
  ) {
    this.bigQueryCredentials = credentials;
    this.clientProvider = options?.clientProvider || createBigQueryClientProvider(credentials);

    // Bigquery allows 50 concurrent queries, and a rate limit of 100/user/second by default.
    // These limits should be safely low enough for most projects.
    this.pool = new PromisePoolExecutor({
      concurrencyLimit: options?.concurrencyLimit,
      frequencyWindow: 1000,
      frequencyLimit: 30,
    });
  }

  public async execute(
    statement: string,
    options: {
      params?: { [name: string]: any };
      onCancel?: OnCancel;
      interactive?: boolean;
      rowLimit?: number;
      byteLimit?: number;
      bigquery?: IBigQueryExecutionOptions;
    } = { interactive: false, rowLimit: 1000, byteLimit: 1024 * 1024 },
  ): Promise<IExecutionResult> {
    if (options?.interactive && options?.bigquery?.labels) {
      throw new Error("BigQuery job labels may not be set for interactive queries.");
    }

    if (!statement) {
      throw new Error("Query string cannot be empty");
    }
    return this.pool
      .addSingleTask({
        generator: () =>
          options?.interactive
            ? this.runQuery(
                statement,
                options?.params,
                options?.rowLimit,
                options?.byteLimit,
                options.bigquery?.location,
              )
            : this.createQueryJob(
                statement,
                options?.params,
                options?.rowLimit,
                options?.byteLimit,
                options?.onCancel,
                options?.bigquery?.labels,
                options?.bigquery?.location,
                options?.bigquery?.jobPrefix,
                options?.bigquery?.dryRun,
                options?.bigquery?.reservation,
              ),
      })
      .promise();
  }

  /**
   * Stream query results row-by-row (async-iterable, backpressure-aware) instead of buffering
   * the whole result set — used by runner-extract to bound memory on large sources. Rows are the
   * raw client rows (BigQuery date/numeric wrapper objects are NOT unwrapped here).
   */
  public queryStream(statement: string): NodeJS.ReadableStream {
    return this.getClient().createQueryStream({
      query: statement,
      location: this.bigQueryCredentials.location || undefined,
    });
  }

  public async executeRaw(
    statement: string,
    options: {
      params?: { [name: string]: any };
      rowLimit?: number;
      bigquery?: IBigQueryExecutionOptions;
    } = { rowLimit: 1000 },
  ): Promise<IExecutionResultRaw> {
    if (!statement) {
      throw new Error("Query string cannot be empty");
    }
    return this.pool
      .addSingleTask({
        generator: async () => {
          const [rows, , apiResponse] = await this.getClient().query({
            ...this.prepareQueryOptions(
              statement,
              options.rowLimit,
              options.bigquery,
              options.params,
            ),
            skipParsing: true,
          } as any);
          const schema = apiResponse?.schema?.fields?.map((field: any) => convertField(field));
          return { rows, schema, metadata: {} };
        },
      })
      .promise();
  }

  public async withClientLock<T>(callback: (client: IDbClient) => Promise<T>) {
    return await callback(this);
  }

  public async evaluate(queryOrAction: QueryOrAction) {
    const validationQueries = collectEvaluationQueries(queryOrAction, true);

    return await Promise.all(
      validationQueries.map(async ({ query, incremental }) => {
        try {
          await this.pool
            .addSingleTask({
              generator: () =>
                this.getClient().query({
                  useLegacySql: false,
                  query,
                  dryRun: true,
                }),
            })
            .promise();
          return sqlanvil.QueryEvaluation.create({
            status: sqlanvil.QueryEvaluation.QueryEvaluationStatus.SUCCESS,
            incremental,
            query,
          });
        } catch (e) {
          return {
            status: sqlanvil.QueryEvaluation.QueryEvaluationStatus.FAILURE,
            error: parseBigqueryEvalError(e),
            incremental,
            query,
          };
        }
      }),
    );
  }

  public async tables(database: string, schema?: string): Promise<sqlanvil.ITableMetadata[]> {
    const datasetIds = schema ? [schema] : await this.schemas(database);
    const tablesMetadata: sqlanvil.ITableMetadata[] = [];

    await Promise.all(
      datasetIds.map(async (datasetId) => {
        let tables: GetTablesResponse[0];
        try {
          [tables] = await this.getClient(database)
            .dataset(datasetId)
            .getTables({ autoPaginate: true, maxResults: 1000 });
        } catch (e) {
          if (e?.code === 404 || e?.errors?.[0]?.reason === "notFound") {
            // The dataset may not exist yet (it's created by the first task writing to it).
            return;
          }
          throw coerceAsError(e);
        }
        await Promise.all(
          tables.map(async (table) => {
            const metadata = await this.table({
              database,
              schema: datasetId,
              name: table.id,
            });
            if (metadata) {
              tablesMetadata.push(metadata);
            }
          }),
        );
      }),
    );

    return tablesMetadata;
  }

  public async table(target: sqlanvil.ITarget): Promise<sqlanvil.ITableMetadata> {
    const metadata = await this.getMetadata(target);

    if (!metadata) {
      return null;
    }

    // Database isn't checked for equality as it's not always presented to the compiled graph, but
    // IS always available in the warehouse.
    if (
      metadata.tableReference.datasetId !== target.schema ||
      metadata.tableReference.tableId !== target.name
    ) {
      const metadataTarget = {
        database: metadata.tableReference.projectId,
        schema: metadata.tableReference.datasetId,
        name: metadata.tableReference.tableId,
      };
      throw new Error(
        `Target ${JSON.stringify(metadataTarget)} does not match requested target ${JSON.stringify(
          target,
        )}.`,
      );
    }

    return sqlanvil.TableMetadata.create({
      type: mapBigQueryTableType(metadata.type),
      target,
      fields: metadata.schema?.fields?.map((field) => convertField(field)),
      lastUpdatedMillis: metadata.lastModifiedTime
        ? Long.fromString(metadata.lastModifiedTime)
        : Long.ZERO,
      description: metadata.description,
      labels: metadata.labels,
      bigquery: {
        hasStreamingBuffer: !!metadata.streamingBuffer,
        rawType: metadata.type || undefined,
      },
    });
  }

  public async deleteTable(target: sqlanvil.ITarget): Promise<void> {
    await this.getClient(target.database)
      .dataset(target.schema)
      .table(target.name)
      .delete({ ignoreNotFound: true });
  }

  public async schemas(database?: string): Promise<string[]> {
    const data = await this.getClient(database).getDatasets({
      autoPaginate: true,
      maxResults: 1000,
    });
    return data[0].map((dataset) => dataset.id);
  }

  public async createSchema(database: string, schema: string, location?: string): Promise<void> {
    await this.execute(
      `create schema if not exists \`${database || this.bigQueryCredentials.projectId}.${schema}\``,
      { bigquery: { location: location || this.bigQueryCredentials.location || "US" } },
    );
  }

  public async setMetadata(action: sqlanvil.IExecutionAction): Promise<void> {
    const { target, actionDescriptor } = action;

    const metadata = await this.getMetadata(target);
    const schemaWithDescription = addDescriptionToMetadata(
      actionDescriptor.columns,
      metadata.schema.fields,
    );

    await this.getClient(target.database).dataset(target.schema).table(target.name).setMetadata({
      description: actionDescriptor.description,
      schema: schemaWithDescription,
      labels: actionDescriptor.bigqueryLabels,
    });
  }

  private async getMetadata(target: sqlanvil.ITarget): Promise<TableMetadata> {
    try {
      const table = await this.getClient(target.database)
        .dataset(target.schema)
        .table(target.name)
        .getMetadata();
      return table?.[0];
    } catch (e) {
      if (e?.errors?.[0]?.reason === "notFound") {
        // if the table can't be found, just return null
        return null;
      }
      // otherwise throw the error as normal
      throw coerceAsError(e);
    }
  }

  private getClient(projectId?: string) {
    return this.clientProvider(projectId);
  }

  private async runQuery(
    query: string,
    params?: { [name: string]: any },
    rowLimit?: number,
    byteLimit?: number,
    location?: string,
  ): Promise<IExecutionResult> {
    const results = await new Promise<any[]>((resolve, reject) => {
      const allRows = new LimitedResultSet({
        rowLimit,
        byteLimit,
      });
      const stream = this.getClient().createQueryStream({
        query,
        params,
        location,
      });
      stream
        .on("error", (e) => reject(coerceAsError(e)))
        .on("data", (row) => {
          if (!allRows.push(row)) {
            stream.end();
          }
        })
        .on("end", () => {
          resolve(allRows.rows);
        });
    });
    return { rows: cleanRows(results), metadata: {} };
  }

  private prepareQueryOptions(
    query: string,
    rowLimit?: number,
    bigqueryOptions?: IBigQueryExecutionOptions,
    params?: { [name: string]: any },
  ) {
    return {
      query,
      useLegacySql: false,
      jobPrefix: "sqlanvil-" + (bigqueryOptions?.jobPrefix ? `${bigqueryOptions.jobPrefix}-` : ""),
      location: bigqueryOptions?.location,
      maxResults: rowLimit,
      labels: bigqueryOptions?.labels,
      dryRun: bigqueryOptions?.dryRun,
      reservation: bigqueryOptions?.reservation,
      params,
    };
  }

  private async createQueryJob(
    query: string,
    params?: { [name: string]: any },
    rowLimit?: number,
    byteLimit?: number,
    onCancel?: OnCancel,
    labels?: { [label: string]: string },
    location?: string,
    jobPrefix?: string,
    dryRun?: boolean,
    reservation?: string,
  ): Promise<IExecutionResult> {
    let isCancelled = false;
    onCancel?.(() => (isCancelled = true));

    return retry(
      async () => {
        try {
          const job = await this.getClient().createQueryJob(
            this.prepareQueryOptions(
              query,
              rowLimit,
              {
                labels,
                location,
                jobPrefix,
                dryRun,
                reservation,
              },
              params,
            ) as any,
          );
          if (dryRun) {
            // Dry-run jobs aren't persisted, so their results can't be read. The job resource
            // returned on creation already has the statistics.
            if (isCancelled) {
              throw new Error("Query cancelled.");
            }
            return { rows: [], metadata: jobStatisticsMetadata(job[0].metadata) };
          }
          const resultStream = job[0].getQueryResultsStream();
          return new Promise<IExecutionResult>((resolve, reject) => {
            if (isCancelled) {
              resultStream.end();
              reject(new Error("Query cancelled."));
              return;
            }
            onCancel?.(() => {
              resultStream.end();
              reject(new Error("Query cancelled."));
            });

            const results = new LimitedResultSet({
              rowLimit,
              byteLimit,
            });
            resultStream
              .on("error", async (e: IBigQueryError) => {
                try {
                  const [jobMetadata] = await job[0].getMetadata();
                  if (!!jobMetadata.status?.errorResult) {
                    const error = createBigQueryError(jobMetadata);
                    reject(error);
                  }
                } catch (metadataError) {
                  reject(metadataError);
                }
                reject(e);
              })
              .on("data", (row) => {
                if (!results.push(row)) {
                  resultStream.end();
                }
              })
              .on("end", async () => {
                try {
                  const [jobMetadata] = await job[0].getMetadata();
                  if (!!jobMetadata.status?.errorResult) {
                    const error = createBigQueryError(jobMetadata);
                    reject(error);
                    return;
                  }
                  resolve({
                    rows: results.rows,
                    metadata: {
                      bigquery: {
                        jobId: jobMetadata.jobReference.jobId,
                        totalBytesBilled: jobMetadata.statistics.query.totalBytesBilled
                          ? Long.fromString(jobMetadata.statistics.query.totalBytesBilled)
                          : Long.ZERO,
                        ...jobStatisticsMetadata(jobMetadata).bigquery,
                      },
                    },
                  });
                } catch (e) {
                  reject(e);
                }
              });
          });
        } catch (e) {
          throw coerceAsError(e);
        }
      },
      BIGQUERY_INTERNAL_ERROR_JOB_MAX_ATTEMPTS,
      (e) => e.message?.includes("Retrying the job may solve the problem"),
    );
  }
}

function cleanRows(rows: any[]) {
  if (rows.length === 0) {
    return rows;
  }

  const sampleData = rows[0];
  const fieldsWithBigQueryDates = Object.keys(sampleData).filter(
    (key) =>
      sampleData[key] &&
      sampleData[key].constructor &&
      BIGQUERY_DATE_RELATED_FIELDS.includes(sampleData[key].constructor.name),
  );
  fieldsWithBigQueryDates.forEach((dateField) => {
    rows.forEach(
      (row) => (row[dateField] = row[dateField] ? row[dateField].value : row[dateField]),
    );
  });
  return rows;
}

function convertField(field: TableField): sqlanvil.IField {
  const result: sqlanvil.IField = {
    name: field.name,
    flags: field.mode === "REPEATED" ? [sqlanvil.Field.Flag.REPEATED] : [],
    description: field.description,
  };
  if (field.type === "RECORD" || field.type === "STRUCT") {
    result.struct = sqlanvil.Fields.create({
      fields: field.fields.map((innerField) => convertField(innerField)),
    });
  } else {
    result.primitive = convertFieldType(field.type);
  }
  return sqlanvil.Field.create(result);
}

// Statistics shared by dry and real runs, filled in whenever BigQuery reports them. Which ones
// BigQuery reports depends on the statement and on whether it's a dry run.
// See: https://cloud.google.com/bigquery/docs/reference/rest/v2/Job#JobStatistics2
function jobStatisticsMetadata(jobMetadata: any): sqlanvil.IExecutionMetadata {
  const statistics = jobMetadata?.statistics?.query || {};
  return {
    bigquery: {
      totalBytesProcessed: statistics.totalBytesProcessed
        ? Long.fromString(statistics.totalBytesProcessed)
        : Long.ZERO,
      // BigQuery leaves out empty lists, so a missing list can't be told apart from an empty one.
      // Either way, [] means none were reported.
      referencedTables: (statistics.referencedTables || []).map(
        (table: { projectId: string; datasetId: string; tableId: string }) =>
          sqlanvil.Target.create({
            database: table.projectId,
            schema: table.datasetId,
            name: table.tableId,
          }),
      ),
      schemaFields: (statistics.schema?.fields || []).map((field: TableField) =>
        convertField(field),
      ),
    },
  };
}

// See: https://cloud.google.com/bigquery/docs/reference/rest/v2/tables#TableFieldSchema
function convertFieldType(type: string) {
  switch (String(type).toUpperCase()) {
    case "FLOAT":
    case "FLOAT64":
      return sqlanvil.Field.Primitive.FLOAT;
    case "INTEGER":
    case "INT64":
      return sqlanvil.Field.Primitive.INTEGER;
    case "NUMERIC":
      return sqlanvil.Field.Primitive.NUMERIC;
    case "BOOL":
    case "BOOLEAN":
      return sqlanvil.Field.Primitive.BOOLEAN;
    case "STRING":
      return sqlanvil.Field.Primitive.STRING;
    case "DATE":
      return sqlanvil.Field.Primitive.DATE;
    case "DATETIME":
      return sqlanvil.Field.Primitive.DATETIME;
    case "TIMESTAMP":
      return sqlanvil.Field.Primitive.TIMESTAMP;
    case "TIME":
      return sqlanvil.Field.Primitive.TIME;
    case "BYTES":
      return sqlanvil.Field.Primitive.BYTES;
    case "GEOGRAPHY":
      return sqlanvil.Field.Primitive.GEOGRAPHY;
    case "BIGNUMERIC":
      return sqlanvil.Field.Primitive.BIGNUMERIC;
    case "JSON":
      return sqlanvil.Field.Primitive.JSON;
    case "INTERVAL":
      return sqlanvil.Field.Primitive.INTERVAL;
    default:
      return sqlanvil.Field.Primitive.UNKNOWN;
  }
}

/**
 * Whether two column paths have the same segments in the same order. Joining them with no
 * separator conflated `["user", "id"]` with a flat `userid` column (upstream #2484).
 */
function isSameColumnPath(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

function addDescriptionToMetadata(
  columnDescriptions: sqlanvil.IColumnDescriptor[],
  metadataArray: TableField[],
): TableField[] {
  if (!columnDescriptions) {
    return metadataArray;
  }
  const findDescription = (path: string[]) =>
    columnDescriptions.find((column) => isSameColumnPath(column.path ?? [], path));

  const mapDescriptionToMetadata = (metadata: TableField, path: string[]) => {
    const description = findDescription(path);
    if (description) {
      metadata.description = description.description;
      if (description.bigqueryPolicyTags?.length > 0) {
        metadata.policyTags = {
          names: description.bigqueryPolicyTags,
        };
      }
    }

    if (metadata.fields) {
      metadata.fields = metadata.fields.map((nestedMetadata) =>
        mapDescriptionToMetadata(nestedMetadata, [...path, nestedMetadata.name]),
      );
    }

    return metadata;
  };

  const newMetadata = metadataArray.map((metaItem) =>
    mapDescriptionToMetadata(metaItem, [metaItem.name]),
  );
  return newMetadata;
}

function createBigQueryError(jobMetadata: any): IBigQueryError {
  const error: IBigQueryError = new Error(jobMetadata.status.errorResult.message);
  if (jobMetadata.jobReference && jobMetadata.jobReference.jobId) {
    error.metadata = {
      bigquery: {
        jobId: jobMetadata.jobReference.jobId,
      },
    };
  }
  return error;
}
