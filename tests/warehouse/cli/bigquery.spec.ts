import { BigQuery } from "@google-cloud/bigquery";
import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

import * as dfapi from "sa/cli/api";
import { BigQueryDbAdapter } from "sa/cli/api/dbadapters/bigquery";
import { suite, test } from "sa/testing";
import {
  Case,
  coreProject,
  exists,
  expectContains,
  expectLeaksNone,
  expectLines,
  expectLineStarting,
  expectNoLeak,
  IFiles,
  inCase,
  installCore,
  IResult,
  IRunOptions,
  removeDir,
  runCli,
  runCliInTerminal,
  settingsOnlyProject,
  T1_SQLX,
} from "sa/tests/prd/cli/helpers";

const NO_COLOR = { NO_COLOR: "1" };

// testing.md Harness, Waits: a BigQuery case waits at most 5 minutes.
const WAIT = { timeout: 300000 };
const CHILD_TIMEOUT_MILLIS = 240000;

const CREDENTIALS_PATH = "test_credentials/bigquery.json";
const LOCATIONS = ["US", "EU"];

interface ICredentialsFile {
  projectId: string;
  location?: string;
  credentials: string;
}

interface IProjectOptions {
  // The defaultLocation of workflow_settings.yaml; null leaves it out.
  defaultLocation?: string | null;
  // The location of .df-credentials.json; null leaves it out.
  credentialsLocation?: string | null;
  files?: IFiles;
}

let datasetCount = 0;

suite("cli warehouse: BigQuery", ({ before, after }) => {
  let core: string;
  let credentials: ICredentialsFile;
  let privateKey: string;
  const adapters: { [location: string]: BigQueryDbAdapter } = {};

  before("install @sqlanvil/core and read the credentials", { timeout: 120000 }, async () => {
    core = await installCore();
    credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf8"));
    privateKey = JSON.parse(credentials.credentials).private_key;
    for (const location of LOCATIONS) {
      const read = dfapi.credentials.read(CREDENTIALS_PATH);
      read.location = location;
      adapters[location] = new BigQueryDbAdapter(read);
    }
  });
  after("remove the installed core", () => removeDir(core));

  async function query(location: string, sql: string): Promise<any[]> {
    return (await adapters[location].execute(sql)).rows;
  }

  function region(location: string): string {
    return `\`${credentials.projectId}\`.\`region-${location.toLowerCase()}\`.INFORMATION_SCHEMA`;
  }

  /** The datasets whose name starts with `prefix`, with their location. */
  async function datasetsStarting(prefix: string): Promise<{ location: string; name: string }[]> {
    const found: { location: string; name: string }[] = [];
    for (const location of LOCATIONS) {
      const rows = await query(
        location,
        `SELECT schema_name, location FROM ${region(location)}.SCHEMATA WHERE STARTS_WITH(schema_name, '${prefix}')`,
      );
      found.push(...rows.map((row) => ({ location: row.location, name: row.schema_name })));
    }
    return found;
  }

  /** Gives a test a dataset name of its own, and drops every dataset that starts with it. */
  function inDataset(fn: (c: Case, dataset: string) => Promise<void>): () => Promise<void> {
    return inCase(async (c) => {
      const dataset = `sa_prd_cli_${Date.now().toString(36)}_${++datasetCount}x`;
      try {
        await fn(c, dataset);
      } finally {
        for (const { location, name } of await datasetsStarting(dataset)) {
          await query(
            location,
            `DROP SCHEMA IF EXISTS \`${credentials.projectId}\`.\`${name}\` CASCADE`,
          );
        }
      }
    });
  }

  /** T-076.3's project. */
  function project(c: Case, dataset: string, options: IProjectOptions = {}): string {
    const { credentialsLocation, defaultLocation = "US", files } = options;
    const written: ICredentialsFile = { ...credentials };
    if (credentialsLocation === null) {
      delete written.location;
    } else if (credentialsLocation) {
      written.location = credentialsLocation;
    }
    return coreProject(
      c,
      core,
      [
        "warehouse: bigquery",
        `defaultProject: ${credentials.projectId}`,
        `defaultDataset: ${dataset}`,
        `defaultAssertionDataset: ${dataset}_assertions`,
        ...(defaultLocation === null ? [] : [`defaultLocation: ${defaultLocation}`]),
      ],
      {
        ".df-credentials.json": JSON.stringify(written),
        "definitions/t1.sqlx": T1_SQLX,
        ...files,
      },
    );
  }

  async function cli(c: Case, argv: string[], options: IRunOptions = {}): Promise<IResult> {
    c.hide(privateKey);
    const result = await runCli(c, argv, { timeoutMillis: CHILD_TIMEOUT_MILLIS, ...options });
    const P = argv.find((arg) => path.isAbsolute(arg));
    await expectLeaksNone(result, P, { private_key: privateKey });
    return result;
  }

  test(
    "@prd T-076.3 run --dry-run dry-runs on BigQuery and creates nothing",
    WAIT,
    inDataset(async (c, dataset) => {
      const result = await cli(c, ["run", project(c, dataset), "--dry-run"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        "Dry running (no changes to the warehouse will be applied)...",
      );
      expectLineStarting(result.stdout, `Table dry run success:  ${dataset}.t1 [table]`);
      const tables = await query(
        "US",
        `SELECT table_name FROM ${region("US")}.TABLES WHERE table_schema = '${dataset}' AND table_name = 't1'`,
      );
      expect(tables).to.deep.equal([]);
    }),
  );

  test(
    "@prd T-080.1 --job-prefix and --job-labels reach the BigQuery jobs",
    WAIT,
    inDataset(async (c, dataset) => {
      const result = await cli(c, [
        "run",
        project(c, dataset),
        "--json",
        "--job-prefix",
        "nightly",
        "--job-labels",
        "team=data,pipeline=nightly",
      ]);
      expect(result.exitCode).to.equal(0);
      const jobIds: string[] = [];
      for (const action of JSON.parse(result.stdout).actions) {
        for (const task of action.tasks) {
          jobIds.push(task.metadata.bigquery.jobId);
        }
      }
      expect(jobIds.length).to.be.at.least(1);
      for (const jobId of jobIds) {
        expect(jobId.startsWith("sqlanvil-nightly-"), jobId).to.equal(true);
        expect(await labelsOf(jobId)).to.include.members(["team=data", "pipeline=nightly"]);
      }
    }),
  );

  /** The labels of a job, as `key=value`, read by its ID: the test key may not list jobs. */
  async function labelsOf(jobId: string): Promise<string[]> {
    const client = new BigQuery({
      credentials: JSON.parse(credentials.credentials),
      projectId: credentials.projectId,
    });
    const [metadata] = await client.job(jobId, { location: "US" }).getMetadata();
    const labels = metadata.configuration.labels || {};
    return Object.keys(labels).map((key) => `${key}=${labels[key]}`);
  }

  test(
    "@prd T-080.2 a location that differs from the credentials' gets a warning",
    WAIT,
    inDataset(async (c, dataset) => {
      const P = project(c, dataset, { credentialsLocation: "US", defaultLocation: "EU" });
      const result = await cli(c, ["run", P, "--build-only"], { env: NO_COLOR });
      expectContains(
        result.stderr,
        'Warning: defaultLocation "EU" in the project config differs from location "US" in the credentials file. BigQuery jobs and new datasets will use "EU".',
      );
    }),
  );

  test(
    "@prd T-080.3 SET @@dataset_id without a location gets a warning",
    WAIT,
    inDataset(async (c, dataset) => {
      const P = project(c, dataset, {
        credentialsLocation: null,
        defaultLocation: null,
        files: {
          "definitions/op1.sqlx": `config { type: "operations" }\nSET @@dataset_id = '${dataset}'; SELECT 1\n`,
        },
      });
      const result = await cli(c, ["run", P, "--actions", "op1"], { env: NO_COLOR });
      expectContains(
        result.stderr,
        "Warning: SET @@dataset_id is used without a configured location.",
        "Affected actions: ",
      );
    }),
  );

  test(
    "@prd T-084.5 validate runs in the project's defaultLocation",
    WAIT,
    inDataset(async (c, dataset) => {
      const P = project(c, dataset, { credentialsLocation: "US", defaultLocation: "EU" });
      const result = await cli(c, ["validate", P, "--keep-shadow"]);
      expect(result.exitCode).to.equal(0);
      const shadows = await datasetsStarting(dataset);
      expect(shadows.length).to.be.at.least(1);
      expect(shadows.map((shadow) => shadow.location)).to.deep.equal(shadows.map(() => "EU"));
    }),
  );

  test(
    "@prd T-092.5 init-creds tests the connection before it writes",
    WAIT,
    inCase(async (c) => {
      c.hide(privateKey);
      const T = c.tempDir();
      const keyFile = path.join(T, "key.json");
      fs.writeFileSync(keyFile, credentials.credentials, { mode: 0o600 });
      const location = "Enter the location of your datasets [1...4]: ";
      const adcOrKey = "Do you wish to use Application Default Credentials or JSON Key [1/2]: ";
      const keyPrompt = "Enter the path to your Google Cloud private key file:";
      const impersonate =
        "Enter a service account to impersonate (optional, press Enter to skip):";

      const P = settingsOnlyProject(c);
      const ok = await runCliInTerminal(
        c,
        ["init-creds", P],
        [
          { after: location, type: "1" },
          { after: adcOrKey, type: "2" },
          { after: keyPrompt, type: `${keyFile}\r` },
          { after: impersonate, type: "\r" },
        ],
        { timeoutMillis: 140000 },
      );
      expectNoLeak(ok.output, { private_key: privateKey });
      expect(ok.exitCode).to.equal(0);
      expectContains(
        ok.output,
        "Running connection test...",
        "Credentials test query completed successfully.",
      );
      expect(exists(P, ".df-credentials.json")).to.equal(true);

      // `fresh_project: true`: ok's credentials file is not in the directory of the run bad.
      const P2 = settingsOnlyProject(c);
      const bad = await runCliInTerminal(
        c,
        ["init-creds", P2],
        [
          { after: location, type: "1" },
          { after: adcOrKey, type: "1" },
          { after: "Enter your billing project ID:", type: "no-such-project-092\r" },
          { after: impersonate, type: "\r" },
        ],
        { env: { GOOGLE_APPLICATION_CREDENTIALS: keyFile }, timeoutMillis: 140000 },
      );
      expectNoLeak(bad.output, { private_key: privateKey });
      expect(bad.exitCode).to.equal(1);
      expectContains(bad.output, "Credentials test query failed: ");
      expect(exists(P2, ".df-credentials.json")).to.equal(false);
    }),
  );
});
