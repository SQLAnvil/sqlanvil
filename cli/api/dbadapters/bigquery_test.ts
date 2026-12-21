import { BigQuery, Dataset, Table, TableField, TableMetadata } from "@google-cloud/bigquery";
import { expect } from "chai";
import { EventEmitter } from "events";
import { AuthClient, gaxios, Impersonated } from "google-auth-library";
import Long from "long";
import { anything, deepEqual, instance, mock, verify, when } from "ts-mockito";

import {
  BigQueryDbAdapter,
  bigQueryClientOptions,
  createAuthClient,
  createBigQueryClientProvider,
  createImpersonatedClient,
  DeferredAuthClient,
  mapBigQueryTableType,
} from "sa/cli/api/dbadapters/bigquery";
import { prettyJsonStringify } from "sa/cli/api/utils";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

const TARGET_SERVICE_ACCOUNT = "target-sa@target-project.iam.gserviceaccount.com";
const TEST_POLICY_TAG = "projects/test-project/locations/us/taxonomies/1/policyTags/2";
const OTHER_POLICY_TAG = "projects/test-project/locations/us/taxonomies/1/policyTags/3";

async function setMetadataAndCaptureSchema(
  initialFields: TableField[],
  columns: sqlanvil.IColumnDescriptor[],
): Promise<TableField[]> {
  const mockBigQuery = mock<BigQuery>();
  const mockDataset = mock<Dataset>();
  const mockTable = mock<Table>();
  let capturedSchema: TableField[] = [];

  when(mockBigQuery.dataset("sch")).thenReturn(instance(mockDataset));
  when(mockDataset.table("tab")).thenReturn(instance(mockTable));
  when(mockTable.getMetadata()).thenResolve([{ schema: { fields: initialFields } }, undefined]);
  when(mockTable.setMetadata(anything())).thenCall(async (metadata: TableMetadata) => {
    capturedSchema = metadata.schema?.fields ?? (metadata.schema as TableField[]);
    return [{}, undefined];
  });

  const adapter = new BigQueryDbAdapter(
    sqlanvil.BigQuery.create({ projectId: "p", location: "US" }),
    {
      concurrencyLimit: 1,
      clientProvider: () => instance(mockBigQuery),
    },
  );

  await adapter.setMetadata(
    sqlanvil.ExecutionAction.create({
      target: { database: "db", schema: "sch", name: "tab" },
      actionDescriptor: { columns },
    }),
  );

  return capturedSchema;
}

/** A source AuthClient that records its requests and answers them with an impersonated token. */
class FakeSourceClient extends AuthClient {
  public readonly requests: gaxios.GaxiosOptions[] = [];

  public async getAccessToken() {
    return { token: "source-token" };
  }

  public async getRequestHeaders() {
    return new Headers({ authorization: "Bearer source-token" });
  }

  public async request<T>(options: gaxios.GaxiosOptions): gaxios.GaxiosPromise<T> {
    this.requests.push(options);
    return {
      data: { accessToken: "impersonated-token", expireTime: "2099-01-01T00:00:00Z" },
    } as any;
  }
}

suite("BigQueryDbAdapter", () => {
  test("tables() returns empty list when dataset does not exist yet", async () => {
    const mockBigQuery = mock<any>();
    const mockDataset = mock<Dataset>();

    const adapter = new BigQueryDbAdapter(
      sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
      { clientProvider: () => instance(mockBigQuery) },
    );

    when(mockBigQuery.dataset("missing_schema")).thenReturn(instance(mockDataset));
    when(mockDataset.getTables(anything())).thenReturn(
      Promise.reject({ errors: [{ reason: "notFound" }] }),
    );

    expect(await adapter.tables("project1", "missing_schema")).to.deep.equal([]);
  });

  test("tables() rethrows errors other than notFound", async () => {
    const mockBigQuery = mock<any>();
    const mockDataset = mock<Dataset>();

    const adapter = new BigQueryDbAdapter(
      sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
      { clientProvider: () => instance(mockBigQuery) },
    );

    when(mockBigQuery.dataset("restricted_schema")).thenReturn(instance(mockDataset));
    when(mockDataset.getTables(anything())).thenReturn(
      Promise.reject(new Error("Access Denied: Dataset project1:restricted_schema")),
    );

    let caughtError: Error | undefined;
    try {
      await adapter.tables("project1", "restricted_schema");
    } catch (e) {
      caughtError = e;
    }
    expect(caughtError?.message).to.equal("Access Denied: Dataset project1:restricted_schema");
  });

  test("tables() with schema filters correctly", async () => {
    const mockBigQuery = mock<any>();
    const mockDataset = mock<Dataset>();
    const mockTable = mock<Table>();

    const tableName = "table1";
    const schemaName = "schema1";
    const projectId = "project1";

    const credentials = sqlanvil.BigQuery.create({ projectId, location: "US" });
    const adapter = new BigQueryDbAdapter(credentials, {
      clientProvider: () => instance(mockBigQuery),
    });

    when(mockBigQuery.dataset(schemaName)).thenReturn(instance(mockDataset));
    // getTables returns an array where the first element is an array of tables.
    // Each table object needs an 'id' property.
    when(mockDataset.getTables(anything())).thenReturn(
      Promise.resolve([[{ id: tableName }]] as any),
    );
    when(mockDataset.table(tableName)).thenReturn(instance(mockTable));
    when(mockTable.getMetadata()).thenReturn(
      Promise.resolve([
        {
          type: "TABLE",
          tableReference: { projectId, datasetId: schemaName, tableId: tableName },
          schema: {
            fields: [
              { name: "col1", type: "STRING", mode: "NULLABLE" },
              { name: "bn", type: "BIGNUMERIC" },
              { name: "n", type: "NUMERIC" },
              { name: "j", type: "JSON" },
              { name: "iv", type: "INTERVAL" },
            ],
          },
          lastModifiedTime: "123456789",
        },
      ] as any),
    );

    const result = await adapter.tables(projectId, schemaName);

    expect(result.length).to.equal(1);
    expect(result[0].target.database).to.equal(projectId);
    expect(result[0].target.schema).to.equal(schemaName);
    expect(result[0].target.name).to.equal(tableName);
    expect(result[0].fields.map((field) => [field.name, field.primitive])).deep.equals([
      ["col1", sqlanvil.Field.Primitive.STRING],
      ["bn", sqlanvil.Field.Primitive.BIGNUMERIC],
      ["n", sqlanvil.Field.Primitive.NUMERIC],
      ["j", sqlanvil.Field.Primitive.JSON],
      ["iv", sqlanvil.Field.Primitive.INTERVAL],
    ]);
  });

  test("tables() without schema lists all datasets and tables", async () => {
    const mockBigQuery = mock<any>();
    const mockDataset = mock<Dataset>();
    const mockTable = mock<Table>();
    const schemaName = "schema1";
    const tableName = "table1";
    const projectId = "project";

    const credentials = sqlanvil.BigQuery.create({ projectId, location: "US" });
    const adapter = new BigQueryDbAdapter(credentials, {
      clientProvider: () => instance(mockBigQuery),
    });

    when(mockBigQuery.dataset(schemaName)).thenReturn(instance(mockDataset));
    when(mockDataset.getTables(anything())).thenReturn(
      Promise.resolve([[{ id: tableName }]] as any),
    );
    when(mockDataset.table(tableName)).thenReturn(instance(mockTable));
    when(mockTable.getMetadata()).thenReturn(
      Promise.resolve([
        {
          type: "TABLE",
          tableReference: { projectId, datasetId: schemaName, tableId: tableName },
          schema: { fields: [{ name: "col1", type: "STRING" }] },
          lastModifiedTime: "123456789",
        },
      ] as any),
    );

    when(mockBigQuery.getDatasets(anything())).thenReturn(
      Promise.resolve([[{ id: schemaName }]] as any),
    );

    const result = await adapter.tables(projectId);

    expect(result.length).to.equal(1);
    expect(result[0].target.database).to.equal(projectId);
    expect(result[0].target.schema).to.equal(schemaName);
    expect(result[0].target.name).to.equal(tableName);
  });

  suite("bigQueryClientOptions auth modes", () => {
    test("accessToken → OAuth2Client authClient (keyless), no JSON credentials", () => {
      const credentials = sqlanvil.BigQuery.create({
        projectId: "p",
        location: "US",
        accessToken: "ya29.test-token",
      });
      const opts = bigQueryClientOptions(credentials, "p") as any;
      expect(opts.projectId).to.equal("p");
      expect(opts.location).to.equal("US");
      expect(opts.authClient).to.be.ok;
      expect(opts.authClient.credentials.access_token).to.equal("ya29.test-token");
      expect(opts.credentials).to.be.undefined;
    });

    test("JSON key → parsed credentials, no authClient", () => {
      const key = JSON.stringify({
        client_email: "sa@proj.iam.gserviceaccount.com",
        private_key: "K",
      });
      const credentials = sqlanvil.BigQuery.create({
        projectId: "p",
        location: "EU",
        credentials: key,
      });
      const opts = bigQueryClientOptions(credentials, "p") as any;
      expect(opts.authClient).to.be.undefined;
      expect(opts.credentials.client_email).to.equal("sa@proj.iam.gserviceaccount.com");
    });

    test("neither → ADC fallback (no authClient, no credentials)", () => {
      const credentials = sqlanvil.BigQuery.create({ projectId: "p", location: "US" });
      const opts = bigQueryClientOptions(credentials, "p") as any;
      expect(opts.authClient).to.be.undefined;
      expect(opts.credentials).to.be.undefined;
    });

    test("accessToken takes precedence over a JSON key", () => {
      const key = JSON.stringify({
        client_email: "sa@proj.iam.gserviceaccount.com",
        private_key: "K",
      });
      const credentials = sqlanvil.BigQuery.create({
        projectId: "p",
        location: "US",
        credentials: key,
        accessToken: "ya29.override",
      });
      const opts = bigQueryClientOptions(credentials, "p") as any;
      expect(opts.authClient).to.be.ok;
      expect(opts.authClient.credentials.access_token).to.equal("ya29.override");
      expect(opts.credentials).to.be.undefined;
    });

    test("impersonateServiceAccount → Impersonated authClient over ADC, no JSON credentials", () => {
      const credentials = sqlanvil.BigQuery.create({
        projectId: "p",
        location: "US",
        impersonateServiceAccount: TARGET_SERVICE_ACCOUNT,
      });
      const opts = bigQueryClientOptions(credentials, "p", createAuthClient(credentials));
      expect(opts.authClient).to.be.instanceOf(Impersonated);
      expect((opts.authClient as Impersonated).getTargetPrincipal()).to.equal(
        TARGET_SERVICE_ACCOUNT,
      );
      expect(Boolean(opts.credentials)).to.equal(false);
    });

    test("createAuthClient is undefined without impersonateServiceAccount", () => {
      const credentials = sqlanvil.BigQuery.create({ projectId: "p", location: "US" });
      expect(createAuthClient(credentials)).to.equal(undefined);
      const opts = bigQueryClientOptions(credentials, "p", createAuthClient(credentials));
      expect(opts.authClient).to.be.undefined;
      expect(opts.credentials).to.be.undefined;
    });

    // Upstream #2510: Drive-backed external tables are only read.
    test("requests read-only Drive access, not full Drive access", () => {
      const credentials = sqlanvil.BigQuery.create({ projectId: "p", location: "US" });
      expect(bigQueryClientOptions(credentials, "p").scopes).to.deep.equal([
        "https://www.googleapis.com/auth/drive.readonly",
      ]);
    });

    test("accessToken takes precedence over impersonateServiceAccount", () => {
      const credentials = sqlanvil.BigQuery.create({
        projectId: "p",
        location: "US",
        accessToken: "ya29.minted",
        impersonateServiceAccount: TARGET_SERVICE_ACCOUNT,
      });
      expect(createAuthClient(credentials)).to.equal(undefined);
      const opts = bigQueryClientOptions(credentials, "p", createAuthClient(credentials)) as any;
      expect(opts.authClient).to.not.be.instanceOf(Impersonated);
      expect(opts.authClient.credentials.access_token).to.equal("ya29.minted");
    });
  });

  test("leaves the location undefined when it is not set, so BigQuery auto-selects it", () => {
    // Unset proto3 string fields read as "", which BigQuery rejects as a job location.
    const credentials = sqlanvil.BigQuery.create({ projectId: "default-project" });
    expect(credentials.location).to.equal("");
    expect(bigQueryClientOptions(credentials, "default-project").location).to.equal(undefined);
    expect(createBigQueryClientProvider(credentials)().location).to.equal(undefined);
  });

  test("createBigQueryClientProvider creates and caches one client per project", () => {
    const clientProvider = createBigQueryClientProvider(
      sqlanvil.BigQuery.create({ projectId: "default-project", location: "EU" }),
    );
    const defaultClient = clientProvider();
    expect(defaultClient.projectId).to.equal("default-project");
    expect(defaultClient.location).to.equal("EU");
    expect(clientProvider()).to.equal(defaultClient);
    expect(clientProvider("other-project").projectId).to.equal("other-project");
  });

  test("createBigQueryClientProvider shares one impersonated auth client between projects", async () => {
    const clientProvider = createBigQueryClientProvider(
      sqlanvil.BigQuery.create({
        projectId: "default-project",
        location: "US",
        impersonateServiceAccount: TARGET_SERVICE_ACCOUNT,
      }),
    );
    const defaultAuthClient = await clientProvider().authClient.getClient();
    expect(defaultAuthClient).to.be.instanceOf(Impersonated);
    expect((defaultAuthClient as Impersonated).getTargetPrincipal()).to.equal(
      TARGET_SERVICE_ACCOUNT,
    );
    expect(await clientProvider("other-project").authClient.getClient()).to.equal(
      defaultAuthClient,
    );
  });

  test("impersonated client exchanges the lazily resolved source credentials for a token", async () => {
    const sourceClient = new FakeSourceClient();
    let sourceResolved = false;
    const impersonatedClient = createImpersonatedClient(
      TARGET_SERVICE_ACCOUNT,
      new DeferredAuthClient(async () => {
        sourceResolved = true;
        return sourceClient;
      }),
    );
    expect(sourceResolved).to.equal(false);

    const { token } = await impersonatedClient.getAccessToken();

    expect(token).to.equal("impersonated-token");
    expect(sourceResolved).to.equal(true);
    expect(sourceClient.requests.length).to.equal(1);
    expect(sourceClient.requests[0]).to.deep.include({
      method: "POST",
      url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${TARGET_SERVICE_ACCOUNT}:generateAccessToken`,
      data: {
        delegates: [],
        scope: [
          "https://www.googleapis.com/auth/cloud-platform",
          "https://www.googleapis.com/auth/drive.readonly",
        ],
        lifetime: "3600s",
      },
    });
  });

  test("setMetadata handles action without columns", async () => {
    // Partial mock for BigQuery client to avoid real network calls
    const mockBigQuery: any = {
      dataset: () => ({
        table: () => ({
          getMetadata: () => Promise.resolve([{ schema: { fields: [] } }]),
          setMetadata: (metadata: any) => {
            expect(metadata.description).to.equal("test");
            return Promise.resolve([]);
          },
        }),
      }),
    };

    const credentials = sqlanvil.BigQuery.create({ projectId: "p", location: "US" });
    const adapter = new BigQueryDbAdapter(credentials, {
      concurrencyLimit: 1,
      clientProvider: () => mockBigQuery,
    });

    const action = sqlanvil.ExecutionAction.create({
      target: { database: "db", schema: "sch", name: "tab" },
      actionDescriptor: { description: "test" },
      // columns is missing/null in this action
    });

    // This should not throw "cannot read property 'find' of undefined"
    await adapter.setMetadata(action);
  });

  test("setMetadata correctly maps column descriptions", async () => {
    const mockBigQuery: any = {
      dataset: () => ({
        table: () => ({
          getMetadata: () =>
            Promise.resolve([
              {
                schema: {
                  fields: [{ name: "id", type: "INTEGER" }],
                },
              },
            ]),
          setMetadata: (metadata: any) => {
            expect(metadata.schema[0].description).to.equal("id desc");
            return Promise.resolve([]);
          },
        }),
      }),
    };

    const credentials = sqlanvil.BigQuery.create({ projectId: "p", location: "US" });
    const adapter = new BigQueryDbAdapter(credentials, {
      concurrencyLimit: 1,
      clientProvider: () => mockBigQuery,
    });

    const action = sqlanvil.ExecutionAction.create({
      target: { database: "db", schema: "sch", name: "tab" },
      actionDescriptor: {
        columns: [{ path: ["id"], description: "id desc" }],
      },
    });

    await adapter.setMetadata(action);
  });

  test("setMetadata distinguishes flat column from nested column when flat column is listed first", async () => {
    const schema = await setMetadataAndCaptureSchema(
      [
        { name: "userssn", type: "STRING" },
        { name: "user", type: "RECORD", fields: [{ name: "ssn", type: "STRING" }] },
      ],
      [
        { path: ["userssn"], description: "flat column" },
        { path: ["user"], description: "user record" },
        {
          path: ["user", "ssn"],
          description: "nested column",
          bigqueryPolicyTags: [TEST_POLICY_TAG],
        },
      ],
    );

    expect(schema).to.deep.equal([
      { name: "userssn", type: "STRING", description: "flat column" },
      {
        name: "user",
        type: "RECORD",
        description: "user record",
        fields: [
          {
            name: "ssn",
            type: "STRING",
            description: "nested column",
            policyTags: { names: [TEST_POLICY_TAG] },
          },
        ],
      },
    ]);
  });

  test("setMetadata distinguishes flat column from nested column when nested column is listed first", async () => {
    const schema = await setMetadataAndCaptureSchema(
      [
        { name: "userssn", type: "STRING" },
        { name: "user", type: "RECORD", fields: [{ name: "ssn", type: "STRING" }] },
      ],
      [
        {
          path: ["user", "ssn"],
          description: "nested column",
          bigqueryPolicyTags: [TEST_POLICY_TAG],
        },
        { path: ["userssn"], description: "flat column" },
      ],
    );

    expect(schema).to.deep.equal([
      { name: "userssn", type: "STRING", description: "flat column" },
      {
        name: "user",
        type: "RECORD",
        fields: [
          {
            name: "ssn",
            type: "STRING",
            description: "nested column",
            policyTags: { names: [TEST_POLICY_TAG] },
          },
        ],
      },
    ]);
  });

  test("setMetadata distinguishes nested columns with different segment boundaries", async () => {
    const schema = await setMetadataAndCaptureSchema(
      [
        { name: "ab", type: "RECORD", fields: [{ name: "c", type: "STRING" }] },
        { name: "a", type: "RECORD", fields: [{ name: "bc", type: "STRING" }] },
      ],
      [
        { path: ["ab", "c"], description: "ab.c desc", bigqueryPolicyTags: [TEST_POLICY_TAG] },
        { path: ["a", "bc"], description: "a.bc desc", bigqueryPolicyTags: [OTHER_POLICY_TAG] },
      ],
    );

    expect(schema).to.deep.equal([
      {
        name: "ab",
        type: "RECORD",
        fields: [
          {
            name: "c",
            type: "STRING",
            description: "ab.c desc",
            policyTags: { names: [TEST_POLICY_TAG] },
          },
        ],
      },
      {
        name: "a",
        type: "RECORD",
        fields: [
          {
            name: "bc",
            type: "STRING",
            description: "a.bc desc",
            policyTags: { names: [OTHER_POLICY_TAG] },
          },
        ],
      },
    ]);
  });

  test("setMetadata applies a record description and nested field policy tags", async () => {
    const schema = await setMetadataAndCaptureSchema(
      [{ name: "user", type: "RECORD", fields: [{ name: "ssn", type: "STRING" }] }],
      [
        { path: ["user"], description: "user record" },
        {
          path: ["user", "ssn"],
          description: "nested ssn",
          bigqueryPolicyTags: [TEST_POLICY_TAG],
        },
      ],
    );

    expect(schema).to.deep.equal([
      {
        name: "user",
        type: "RECORD",
        description: "user record",
        fields: [
          {
            name: "ssn",
            type: "STRING",
            description: "nested ssn",
            policyTags: { names: [TEST_POLICY_TAG] },
          },
        ],
      },
    ]);
  });

  test("setMetadata ignores a column descriptor without a path", async () => {
    const schema = await setMetadataAndCaptureSchema(
      [{ name: "id", type: "INTEGER" }],
      [
        { description: "missing path", bigqueryPolicyTags: [TEST_POLICY_TAG] },
        { path: ["id"], description: "id desc" },
      ],
    );

    expect(schema).to.deep.equal([{ name: "id", type: "INTEGER", description: "id desc" }]);
  });

  suite("dry runs", () => {
    function dryRunAdapter(
      jobMetadata: any,
      onCreateQueryJob: (options: any) => void = () => undefined,
    ) {
      let resultsRead = false;
      const mockBigQuery: any = {
        createQueryJob: async (options: any) => {
          onCreateQueryJob(options);
          return [
            {
              metadata: jobMetadata,
              getQueryResultsStream: () => {
                resultsRead = true;
                // Like BigQuery: dry-run jobs aren't saved, so reading their results fails.
                let ended = false;
                const stream = Object.assign(new EventEmitter(), { end: () => (ended = true) });
                process.nextTick(() => {
                  if (!ended) {
                    stream.emit("error", new Error("Not found: Job"));
                  }
                });
                return stream;
              },
            },
          ];
        },
      };
      const adapter = new BigQueryDbAdapter(sqlanvil.BigQuery.create({ projectId: "p" }), {
        clientProvider: () => mockBigQuery,
      });
      return { adapter, resultsRead: () => resultsRead };
    }

    test("returns the job statistics without reading the results", async () => {
      let dryRunOption: boolean;
      const { adapter, resultsRead } = dryRunAdapter(
        {
          jobReference: { projectId: "p", location: "US" },
          statistics: {
            query: {
              statementType: "CREATE_TABLE_AS_SELECT",
              totalBytesProcessed: "2650191",
              referencedTables: [
                { projectId: "bigquery-public-data", datasetId: "samples", tableId: "shakespeare" },
              ],
              schema: {
                fields: [
                  { name: "word", type: "STRING", mode: "NULLABLE" },
                  { name: "tags", type: "STRING", mode: "REPEATED" },
                  {
                    name: "stats",
                    type: "RECORD",
                    fields: [{ name: "c", type: "INTEGER" }],
                  },
                ],
              },
            },
          },
        },
        (options) => (dryRunOption = options.dryRun),
      );

      const result = await adapter.execute("CREATE TABLE t AS SELECT 1", {
        bigquery: { dryRun: true },
      });

      expect(dryRunOption).equals(true);
      expect(resultsRead()).equals(false);
      expect(result.rows).deep.equals([]);
      expect(result.metadata.bigquery.jobId).equals(undefined);
      expect(result.metadata.bigquery.totalBytesProcessed.toString()).equals("2650191");
      // Proto JSON form, which renders int64 as strings. `run --json` prints Long objects instead;
      // see the precision test.
      expect(sqlanvil.ExecutionMetadata.create(result.metadata).toJSON()).deep.equals({
        bigquery: {
          totalBytesProcessed: "2650191",
          referencedTables: [
            { database: "bigquery-public-data", schema: "samples", name: "shakespeare" },
          ],
          schemaFields: [
            { name: "word", primitive: "STRING" },
            { name: "tags", primitive: "STRING", flags: ["REPEATED"] },
            { name: "stats", struct: { fields: [{ name: "c", primitive: "INTEGER" }] } },
          ],
        },
      });
    });

    test("handles statistics without referenced tables or schema", async () => {
      // As returned for scripts whose estimation stops at a DDL statement.
      const { adapter } = dryRunAdapter({
        statistics: {
          query: {
            statementType: "SCRIPT",
            totalBytesProcessed: "0",
            totalBytesProcessedAccuracy: "LOWER_BOUND",
          },
        },
      });

      const result = await adapter.execute("CREATE TEMP TABLE t AS SELECT 1; SELECT * FROM t", {
        bigquery: { dryRun: true },
      });

      expect(result.rows).deep.equals([]);
      expect(result.metadata.bigquery.totalBytesProcessed.toString()).equals("0");
      expect(result.metadata.bigquery.referencedTables).deep.equals([]);
      expect(result.metadata.bigquery.schemaFields).deep.equals([]);
    });

    test("keeps the full precision of large byte counts", async () => {
      // Above both 2^32 and Number.MAX_SAFE_INTEGER.
      const { adapter } = dryRunAdapter({
        statistics: { query: { totalBytesProcessed: "9007199254740993" } },
      });

      const result = await adapter.execute("SELECT 1", { bigquery: { dryRun: true } });

      expect(result.metadata.bigquery.totalBytesProcessed.toString()).equals("9007199254740993");
      // As printed by `run --json`.
      const printed = JSON.parse(prettyJsonStringify({ metadata: result.metadata }));
      expect(Object.keys(printed.metadata.bigquery.totalBytesProcessed)).to.have.members([
        "low",
        "high",
        "unsigned",
      ]);
      expect(Long.fromValue(printed.metadata.bigquery.totalBytesProcessed).toString()).equals(
        "9007199254740993",
      );
    });

    test("reports 0 for byte counts BigQuery didn't report, like real runs", async () => {
      for (const jobMetadata of [{}, { statistics: {} }, { statistics: { query: {} } }]) {
        const { adapter } = dryRunAdapter(jobMetadata);

        const result = await adapter.execute("SELECT 1", { bigquery: { dryRun: true } });

        expect(JSON.parse(prettyJsonStringify(result.metadata))).deep.equals({
          bigquery: {
            totalBytesProcessed: { low: 0, high: 0, unsigned: false },
            referencedTables: [],
            schemaFields: [],
          },
        });
      }
    });

    test("maps nested repeated records and RANGE as UNKNOWN", async () => {
      const { adapter } = dryRunAdapter({
        statistics: {
          query: {
            totalBytesProcessed: "0",
            schema: {
              fields: [
                {
                  name: "events",
                  type: "RECORD",
                  mode: "REPEATED",
                  fields: [
                    { name: "amount", type: "NUMERIC" },
                    {
                      name: "items",
                      type: "STRUCT",
                      mode: "REPEATED",
                      fields: [{ name: "tags", type: "STRING", mode: "REPEATED" }],
                    },
                  ],
                },
                { name: "period", type: "RANGE", rangeElementType: { type: "DATE" } },
              ],
            },
          },
        },
      });

      const result = await adapter.execute("SELECT 1", { bigquery: { dryRun: true } });

      expect(
        sqlanvil.ExecutionMetadata.create(result.metadata).toJSON().bigquery.schemaFields,
      ).deep.equals([
        {
          name: "events",
          flags: ["REPEATED"],
          struct: {
            fields: [
              { name: "amount", primitive: "NUMERIC" },
              {
                name: "items",
                flags: ["REPEATED"],
                struct: {
                  fields: [{ name: "tags", primitive: "STRING", flags: ["REPEATED"] }],
                },
              },
            ],
          },
        },
        { name: "period", primitive: "UNKNOWN" },
      ]);
    });

    test("propagates errors from creating the job without retrying them", async () => {
      let attempts = 0;
      const { adapter, resultsRead } = dryRunAdapter({ statistics: { query: {} } }, () => {
        attempts++;
        throw new Error("Syntax error: Unexpected end of script at [1:7]");
      });

      let caughtError: Error;
      try {
        await adapter.execute("SELECT", { bigquery: { dryRun: true } });
      } catch (e) {
        caughtError = e;
      }

      expect(caughtError?.message).equals("Syntax error: Unexpected end of script at [1:7]");
      expect(attempts).equals(1);
      expect(resultsRead()).equals(false);
    });

    test("retries creating the job after a retryable error", async () => {
      let attempts = 0;
      const { adapter, resultsRead } = dryRunAdapter(
        { statistics: { query: { totalBytesProcessed: "42" } } },
        () => {
          attempts++;
          if (attempts === 1) {
            throw new Error("An internal error occurred. Retrying the job may solve the problem.");
          }
        },
      );

      const result = await adapter.execute("SELECT 1", { bigquery: { dryRun: true } });

      expect(attempts).equals(2);
      expect(result.metadata.bigquery.totalBytesProcessed.toString()).equals("42");
      expect(resultsRead()).equals(false);
    });

    test("rejects when cancelled while the job is being created", async () => {
      let cancel: () => void;
      const { adapter } = dryRunAdapter({ statistics: { query: {} } }, () => cancel());

      let caughtError: Error;
      try {
        await adapter.execute("SELECT 1", {
          bigquery: { dryRun: true },
          onCancel: (handleCancel) => (cancel = handleCancel),
        });
      } catch (e) {
        caughtError = e;
      }

      expect(caughtError?.message).equals("Query cancelled.");
    });
  });

  suite("real runs", () => {
    function realRunAdapter(jobMetadata: any) {
      const mockBigQuery: any = {
        createQueryJob: async () => [
          {
            getQueryResultsStream: () => {
              const stream = Object.assign(new EventEmitter(), { end: (): void => undefined });
              process.nextTick(() => {
                stream.emit("data", { id: 1 });
                stream.emit("end");
              });
              return stream;
            },
            getMetadata: async () => [jobMetadata],
          },
        ],
      };
      return new BigQueryDbAdapter(sqlanvil.BigQuery.create({ projectId: "p" }), {
        clientProvider: () => mockBigQuery,
      });
    }

    test("reports referenced tables and schema with the job ID and byte counts", async () => {
      const adapter = realRunAdapter({
        jobReference: { projectId: "p", jobId: "sqlanvil-123", location: "US" },
        status: { state: "DONE" },
        statistics: {
          query: {
            statementType: "CREATE_TABLE_AS_SELECT",
            totalBytesProcessed: "2650191",
            totalBytesBilled: "10485760",
            referencedTables: [
              { projectId: "bigquery-public-data", datasetId: "samples", tableId: "shakespeare" },
            ],
            schema: { fields: [{ name: "word", type: "STRING" }] },
          },
        },
      });

      const result = await adapter.execute("CREATE TABLE t AS SELECT 1");

      expect(result.rows).deep.equals([{ id: 1 }]);
      expect(sqlanvil.ExecutionMetadata.create(result.metadata).toJSON()).deep.equals({
        bigquery: {
          jobId: "sqlanvil-123",
          totalBytesProcessed: "2650191",
          totalBytesBilled: "10485760",
          referencedTables: [
            { database: "bigquery-public-data", schema: "samples", name: "shakespeare" },
          ],
          schemaFields: [{ name: "word", primitive: "STRING" }],
        },
      });
    });

    test("leaves out what BigQuery didn't report", async () => {
      // As returned for a real MERGE, which reports no schema.
      const adapter = realRunAdapter({
        jobReference: { projectId: "p", jobId: "sqlanvil-456", location: "US" },
        status: { state: "DONE" },
        statistics: {
          query: {
            statementType: "MERGE",
            referencedTables: [{ projectId: "p", datasetId: "s", tableId: "t" }],
          },
        },
      });

      const result = await adapter.execute("MERGE s.t USING (SELECT 1) ON FALSE");

      expect(JSON.parse(prettyJsonStringify(result.metadata))).deep.equals({
        bigquery: {
          jobId: "sqlanvil-456",
          totalBytesBilled: { low: 0, high: 0, unsigned: false },
          totalBytesProcessed: { low: 0, high: 0, unsigned: false },
          referencedTables: [{ database: "p", schema: "s", name: "t" }],
          schemaFields: [],
        },
      });
    });
  });

  suite("table type mapping and deleteTable", () => {
    const typeCases: Array<[string | undefined, sqlanvil.TableMetadata.Type]> = [
      ["TABLE", sqlanvil.TableMetadata.Type.TABLE],
      ["VIEW", sqlanvil.TableMetadata.Type.VIEW],
      ["MATERIALIZED_VIEW", sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW],
      ["EXTERNAL", sqlanvil.TableMetadata.Type.EXTERNAL],
      ["SNAPSHOT", sqlanvil.TableMetadata.Type.SNAPSHOT],
      ["FUTURE_BQ_TYPE", sqlanvil.TableMetadata.Type.UNKNOWN],
      ["", sqlanvil.TableMetadata.Type.UNKNOWN],
      [undefined, sqlanvil.TableMetadata.Type.UNKNOWN],
    ];

    for (const [rawType, expectedType] of typeCases) {
      test(`mapBigQueryTableType(${JSON.stringify(rawType)}) -> ${sqlanvil.TableMetadata.Type[expectedType]}`, () => {
        expect(mapBigQueryTableType(rawType)).to.equal(expectedType);
      });
    }

    for (const [rawType, expectedType] of [
      ["TABLE", sqlanvil.TableMetadata.Type.TABLE],
      ["VIEW", sqlanvil.TableMetadata.Type.VIEW],
      ["MATERIALIZED_VIEW", sqlanvil.TableMetadata.Type.MATERIALIZED_VIEW],
      ["EXTERNAL", sqlanvil.TableMetadata.Type.EXTERNAL],
      ["SNAPSHOT", sqlanvil.TableMetadata.Type.SNAPSHOT],
      ["FUTURE_BQ_TYPE", sqlanvil.TableMetadata.Type.UNKNOWN],
    ] as const) {
      test(`table() maps BigQuery type ${rawType} and stores rawType`, async () => {
        const mockBigQuery = mock<any>();
        const mockDataset = mock<Dataset>();
        const mockTable = mock<Table>();
        const target = { database: "project1", schema: "schema1", name: "obj1" };

        when(mockBigQuery.dataset("schema1")).thenReturn(instance(mockDataset));
        when(mockDataset.table("obj1")).thenReturn(instance(mockTable));
        when(mockTable.getMetadata()).thenResolve([
          {
            type: rawType,
            tableReference: {
              projectId: target.database,
              datasetId: target.schema,
              tableId: target.name,
            },
            schema: { fields: [{ name: "id", type: "INTEGER" }] },
            lastModifiedTime: "123456789",
          },
        ] as any);

        const adapter = new BigQueryDbAdapter(
          sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
          { clientProvider: () => instance(mockBigQuery) },
        );

        const result = await adapter.table(target);
        expect(result.type).to.equal(expectedType);
        expect(result.bigquery?.rawType).to.equal(rawType);
      });
    }

    test("table() handles missing schema and missing lastModifiedTime", async () => {
      const mockBigQuery = mock<any>();
      const mockDataset = mock<Dataset>();
      const mockTable = mock<Table>();
      const target = { database: "project1", schema: "schema1", name: "schemaless_obj" };

      when(mockBigQuery.dataset("schema1")).thenReturn(instance(mockDataset));
      when(mockDataset.table("schemaless_obj")).thenReturn(instance(mockTable));
      when(mockTable.getMetadata()).thenResolve([
        {
          type: "EXTERNAL",
          tableReference: {
            projectId: target.database,
            datasetId: target.schema,
            tableId: target.name,
          },
        },
      ] as any);

      const adapter = new BigQueryDbAdapter(
        sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
        { clientProvider: () => instance(mockBigQuery) },
      );

      const result = await adapter.table(target);
      expect(result.type).to.equal(sqlanvil.TableMetadata.Type.EXTERNAL);
      expect(result.bigquery?.rawType).to.equal("EXTERNAL");
      expect(result.fields).to.deep.equal([]);
    });

    test("table() returns null when BigQuery reports notFound", async () => {
      const mockBigQuery = mock<any>();
      const mockDataset = mock<Dataset>();
      const mockTable = mock<Table>();
      const target = { database: "project1", schema: "schema1", name: "missing" };

      when(mockBigQuery.dataset("schema1")).thenReturn(instance(mockDataset));
      when(mockDataset.table("missing")).thenReturn(instance(mockTable));
      when(mockTable.getMetadata()).thenReject({
        errors: [{ reason: "notFound", message: "Not found" }],
      } as any);

      const adapter = new BigQueryDbAdapter(
        sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
        { clientProvider: () => instance(mockBigQuery) },
      );

      expect(await adapter.table(target)).to.equal(null);
    });

    test("deleteTable() calls BigQuery table.delete with ignoreNotFound", async () => {
      const mockBigQuery = mock<any>();
      const mockDataset = mock<Dataset>();
      const mockTable = mock<Table>();
      const target = { database: "project1", schema: "schema1", name: "obj1" };

      when(mockBigQuery.dataset("schema1")).thenReturn(instance(mockDataset));
      when(mockDataset.table("obj1")).thenReturn(instance(mockTable));
      when(mockTable.delete(anything())).thenResolve([{}] as any);

      const adapter = new BigQueryDbAdapter(
        sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
        { clientProvider: () => instance(mockBigQuery) },
      );

      await adapter.deleteTable(target);
      verify(mockTable.delete(deepEqual({ ignoreNotFound: true }))).once();
    });

    test("deleteTable() propagates BigQuery errors", async () => {
      const mockBigQuery = mock<any>();
      const mockDataset = mock<Dataset>();
      const mockTable = mock<Table>();
      const target = { database: "project1", schema: "schema1", name: "obj1" };

      when(mockBigQuery.dataset("schema1")).thenReturn(instance(mockDataset));
      when(mockDataset.table("obj1")).thenReturn(instance(mockTable));
      when(mockTable.delete(anything())).thenReject(
        new Error("Access Denied: bigquery.tables.delete"),
      );

      const adapter = new BigQueryDbAdapter(
        sqlanvil.BigQuery.create({ projectId: "project1", location: "US" }),
        { clientProvider: () => instance(mockBigQuery) },
      );

      let caught: Error | undefined;
      try {
        await adapter.deleteTable(target);
      } catch (e) {
        caught = e as Error;
      }
      expect(caught?.message).to.include("Access Denied");
    });
  });
});
