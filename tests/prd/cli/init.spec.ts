import { expect } from "chai";
import * as fs from "fs";
import { load } from "js-yaml";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  Case,
  countOf,
  exists,
  expectContains,
  expectContainsNo,
  expectLastLines,
  expectLines,
  expectLineStarting,
  expectNoLeak,
  finish,
  IFiles,
  inCase,
  IResult,
  lines,
  read,
  runCli,
  runCliInTerminal,
  snapshot,
  startCli,
  text,
  writeFiles,
} from "sa/tests/prd/cli/helpers";
import { failIfSeen, knownFailing } from "sa/tests/prd/cli/known_failing";

const NO_COLOR = { NO_COLOR: "1" };

const PARSE_FAILED = "Failed to parse DATAFORM_CLI_TEST_INPUTS";

const BUCKET = "Enter the default Iceberg bucket name:";
const FOLDER_ROOT = "Enter the default Iceberg table folder root:";
const FOLDER_SUBPATH = "Enter the default Iceberg table folder subpath:";
const CONNECTION = "Enter the default connection:";
const BUCKET_LENGTH =
  "Validation Error: Bucket name must be between 3 and 63 characters long.";

// The prompts of init --interactive, as the cases' DATAFORM_CLI_TEST_INPUTS keys give them.
const FRESH_OR_CONVERT =
  "Start a fresh project, or convert an existing Dataform project? (fresh/convert) [fresh]";
const WAREHOUSE = "Which warehouse? (supabase/postgres/bigquery/mysql) [supabase]";
const SAMPLE =
  "Include the sample project (sources -> staging views -> outputs -> assertion)? [y]";
const CONFIGURE_CREDENTIALS =
  "Configure warehouse credentials now (written to the gitignored .df-credentials.json)? [y]";
const PASSWORD = "Password? (leave empty to fill in later)";
const BIGQUERY_AUTH =
  "How should local runs authenticate to BigQuery? (adc = gcloud Application Default Credentials, like Dataform local runs; key = service-account key file; later) [adc]";
const TARGET_WAREHOUSE =
  "Target warehouse? (bigquery = keep running on BigQuery, tooling swap only; supabase/postgres = move off BigQuery) [bigquery]";
const TEST_ENVIRONMENT =
  "Where should test runs land before you touch production? (suffix = same project, `<dataset>_test` datasets; project = a separate GCP project; none = no test environment) [suffix]";

interface IAnswers {
  [prompt: string]: string;
}

function settingsOf(dir: string): any {
  return load(read(dir, "workflow_settings.yaml"));
}

function filesUnder(dir: string): string[] {
  return Object.keys(snapshot(dir)).filter((name) => !name.endsWith("/"));
}

const ICEBERG_INIT = ["my-gcp-project", "--warehouse", "bigquery", "--iceberg"];

/** T-087.1's answers, for a postgres project in D with credentials. */
function postgresAnswers(D: string, overrides: IAnswers = {}): IAnswers {
  return {
    [FRESH_OR_CONVERT]: "fresh",
    [WAREHOUSE]: "postgres",
    [`Project directory? [${D}]`]: "",
    "Default schema for models? [public]": "",
    [SAMPLE]: "n",
    [CONFIGURE_CREDENTIALS]: "y",
    "Host? [localhost]": "",
    "Port? [5432]": "",
    "Database? [postgres]": "",
    "User? [postgres]": "",
    [PASSWORD]: "",
    "SSL mode? (disable/require) [disable]": "",
    ...overrides,
  };
}

/** Runs init --interactive for the project directory D = P/proj, P a new empty directory. */
async function freshInit(
  c: Case,
  answersFor: (D: string) => IAnswers,
  env: { [name: string]: string } = {},
): Promise<{ D: string; result: IResult }> {
  const P = c.tempDir();
  const D = path.join(P, "proj");
  const result = await runCli(c, ["init", D, "--interactive"], {
    cwd: P,
    env: { ...NO_COLOR, DATAFORM_CLI_TEST_INPUTS: JSON.stringify(answersFor(D)), ...env },
  });
  return { D, result };
}

/** T-089.5's answers, for a bigquery project in D. */
function bigQueryAnswers(D: string, overrides: IAnswers = {}): IAnswers {
  return {
    [FRESH_OR_CONVERT]: "",
    [WAREHOUSE]: "bigquery",
    [`Project directory? [${D}]`]: "",
    "Google Cloud project ID (the default project models build in)?": "my-gcp-project",
    "Default BigQuery location (e.g. US, us-central1; Enter to leave unset)?": "EU",
    "Default schema for models? [sqlanvil]": "",
    [SAMPLE]: "n",
    [BIGQUERY_AUTH]: "later",
    ...overrides,
  };
}

/** Converts T-090.1's Dataform project S into O with init --interactive. */
async function convertInit(
  c: Case,
  answers: IAnswers,
): Promise<{ O: string; S: string; result: IResult; sourceBefore: IFiles }> {
  const T = c.tempDir();
  const S = path.join(T, "source");
  const O = path.join(T, "converted");
  writeFiles(S, {
    "definitions/a.sqlx": text('config { type: "table" }', "SELECT 1 AS id"),
    "workflow_settings.yaml": text("defaultProject: my-gcp-project", "defaultDataset: dataform"),
  });
  const sourceBefore = snapshot(S);
  const result = await runCli(c, ["init", "--interactive"], {
    cwd: T,
    env: {
      ...NO_COLOR,
      DATAFORM_CLI_TEST_INPUTS: JSON.stringify({
        [FRESH_OR_CONVERT]: "convert",
        "Path to the Dataform project to convert (read-only, never modified)?": S,
        "Directory for the converted sqlanvil project (created; must be empty)?": O,
        ...answers,
      }),
    },
  });
  return { O, S, result, sourceBefore };
}

const CONVERT_TO_BIGQUERY: IAnswers = {
  [TARGET_WAREHOUSE]: "",
  [BIGQUERY_AUTH]: "later",
  [TEST_ENVIRONMENT]: "none",
};

suite("cli: init", () => {
  test(
    "@prd T-085.1 init creates a supabase project",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout).slice(0, 2)).to.deep.equal(["Writing project files...", ""]);
      expectContains(
        result.stdout,
        "Directories successfully created:",
        "Files successfully written:",
      );
      expectLines(read(P, "workflow_settings.yaml"), "warehouse: supabase");
    }),
  );

  test(
    "@prd T-085.2 init refuses an unknown warehouse",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P, "--warehouse", "oracle"]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        'Given: "oracle"',
        '"bigquery", "postgres", "supabase", "mysql"',
      );
      expect(snapshot(P)).to.deep.equal({});
    }),
  );

  test(
    "@prd T-085.3 init for bigquery needs the default database",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P, "--warehouse", "bigquery"]);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        'The default-database positional argument is required for BigQuery projects. Use "sqlanvil help init" for more info.',
      );
      expect(snapshot(P)).to.deep.equal({});
    }),
  );

  test(
    "@prd T-085.4 the database and location arguments are bigquery's alone",
    inCase(async (c) => {
      const P = c.tempDir();
      const P2 = c.tempDir();
      const args = ["my-gcp-project", "europe-west2", "--warehouse"];
      const bq = await runCli(c, ["init", P, ...args, "bigquery"]);
      const pg = await runCli(c, ["init", P2, ...args, "postgres"]);
      expect(bq.exitCode).to.equal(0);
      expect(pg.exitCode).to.equal(0);
      expectLines(
        read(P, "workflow_settings.yaml"),
        "defaultProject: my-gcp-project",
        "defaultLocation: europe-west2",
      );
      expectContainsNo(read(P2, "workflow_settings.yaml"), "my-gcp-project", "europe-west2");
    }),
  );

  test(
    "@prd T-085.5 --bare leaves out the sample files",
    inCase(async (c) => {
      const P = c.tempDir();
      const P2 = c.tempDir();
      const bare = await runCli(c, ["init", P, "--warehouse", "postgres", "--bare"]);
      const sample = await runCli(c, ["init", P2, "--warehouse", "postgres"]);
      expect(bare.exitCode).to.equal(0);
      expect(sample.exitCode).to.equal(0);
      const sqlxFiles = (dir: string) =>
        filesUnder(dir).filter(
          (name) => name.startsWith("definitions/") && name.endsWith(".sqlx"),
        );
      expect(sqlxFiles(P)).to.deep.equal([]);
      expect(sqlxFiles(P2).length).to.be.at.least(1);
    }),
  );

  test(
    "@prd T-086.1 --iceberg collects the Iceberg configuration",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P, ...ICEBERG_INIT], {
        env: {
          ...NO_COLOR,
          DATAFORM_CLI_TEST_INPUTS: JSON.stringify({
            [BUCKET]: "my-bucket",
            [FOLDER_ROOT]: "root1",
            [FOLDER_SUBPATH]: "sub/path1",
            [CONNECTION]: "DEFAULT",
          }),
        },
      });
      expect(result.exitCode).to.equal(0);
      expectContains(
        result.stdout,
        "--- Iceberg Configuration ---",
        "Enter the default Iceberg bucket name: my-bucket",
        "Iceberg configuration collected.",
      );
      expect(settingsOf(P).defaultIcebergConfig).to.deep.include({
        bucketName: "my-bucket",
        connection: "DEFAULT",
        tableFolderRoot: "root1",
        tableFolderSubpath: "sub/path1",
      });
    }),
  );

  test(
    "@prd T-086.2 empty Iceberg answers leave no defaultIcebergConfig",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P, ...ICEBERG_INIT], {
        env: {
          DATAFORM_CLI_TEST_INPUTS: JSON.stringify({
            [BUCKET]: "",
            [FOLDER_ROOT]: "",
            [FOLDER_SUBPATH]: "",
            [CONNECTION]: "",
          }),
        },
      });
      expect(result.exitCode).to.equal(0);
      expect(Object.keys(settingsOf(P))).not.to.include("defaultIcebergConfig");
    }),
  );

  test(
    "@prd T-086.3 an invalid Iceberg answer is asked again",
    inCase(async (c) => {
      const P = c.tempDir();
      const { exitCode, output } = await runCliInTerminal(
        c,
        ["init", P, ...ICEBERG_INIT],
        [
          { after: BUCKET, type: "ab\r" },
          { after: BUCKET, type: "my-bucket\r" },
          { after: FOLDER_ROOT, type: "\r" },
          { after: FOLDER_SUBPATH, type: "\r" },
          { after: CONNECTION, type: "\r" },
        ],
        { env: NO_COLOR },
      );
      expect(exitCode).to.equal(0);
      expectContains(output, BUCKET_LENGTH, "Please try again.");
      expect(countOf(output, BUCKET)).to.equal(2);
      expect(settingsOf(P).defaultIcebergConfig).to.deep.equal({ bucketName: "my-bucket" });
    }),
  );

  test(
    "@prd T-086.4 known-failing E-041 twenty invalid Iceberg answers fail init",
    knownFailing(
      "E-041",
      inCase(async (c) => {
        const P = c.tempDir();
        const child = startCli(c, ["init", P, ...ICEBERG_INIT], {
          env: { ...NO_COLOR, DATAFORM_CLI_TEST_INPUTS: JSON.stringify({ [BUCKET]: "ab" }) },
          timeoutMillis: 10000,
        });
        const result = await finish(c, child);
        failIfSeen(
          child.signalCode === "SIGKILL" && countOf(result.stdout, BUCKET) > 20,
          "init still asks for the bucket name after the 20th invalid answer and was stopped",
        );
        expect(result.exitCode).to.equal(1);
        expect(lines(result.stderr).filter((line) => line === BUCKET_LENGTH).length).to.equal(20);
        expectContains(result.stderr, `No valid answer provided for: ${BUCKET}`);
        expect(exists(P, "workflow_settings.yaml")).to.equal(false);
      }),
    ),
  );

  test(
    "@prd T-087.1 test inputs answer and echo the prompts",
    inCase(async (c) => {
      const { result } = await freshInit(c, postgresAnswers);
      expect(result.exitCode).to.equal(0);
      expectLines(result.stdout, `${WAREHOUSE} postgres`, `${PASSWORD} ********`);
    }),
  );

  test(
    "@prd T-087.2 known-failing E-033 a prompt with no test input fails",
    knownFailing(
      "E-033",
      inCase(async (c) => {
        const P = c.tempDir();
        const result = await runCli(c, ["init", P, "--interactive"], {
          env: { ...NO_COLOR, DATAFORM_CLI_TEST_INPUTS: "{}" },
        });
        failIfSeen(
          (lines(result.stderr)[0] || "").startsWith(
            `sqlanvil encountered an error: ${PARSE_FAILED}: [MISSING TEST_INPUT for "`,
          ),
          `the missing-answer error starts with ${PARSE_FAILED}`,
        );
        expect(result.exitCode).to.equal(1);
        expectContainsNo(result.stderr, "Failed to parse");
        expect(lines(result.stderr)[0]).to.equal(
          `sqlanvil encountered an error: [MISSING TEST_INPUT for "${FRESH_OR_CONVERT}"]`,
        );
        expect(snapshot(P)).to.deep.equal({});
      }),
    ),
  );

  test(
    "@prd T-087.3 known-failing E-032 a password answer is never printed",
    knownFailing(
      "E-032",
      inCase(async (c) => {
        c.hide("pw-087-3");
        const { result } = await freshInit(c, (D) =>
          postgresAnswers(D, { [PASSWORD]: "pw-087-3" }),
        );
        failIfSeen(
          lines(result.stdout).some(
            (line) => line.includes('[TEST_INPUT for "Password?') && line.includes("pw-087-3"),
          ),
          "stdout holds the password answer in a TEST_INPUT line",
        );
        expectNoLeak(result.stdout + result.stderr, { password: "pw-087-3" });
        expect(result.exitCode).to.equal(0);
        expectContains(result.stdout, `${PASSWORD} ********`);
      }),
    ),
  );

  test(
    "@prd T-087.4 known-failing E-033 test inputs that are not a JSON object fail",
    knownFailing(
      "E-033",
      inCase(async (c) => {
        const P = c.tempDir();
        const run = (inputs: string) =>
          runCli(c, ["init", P, "--interactive"], {
            env: { ...NO_COLOR, DATAFORM_CLI_TEST_INPUTS: inputs },
          });
        const array = await run("[]");
        const notJson = await run("not json");
        failIfSeen(
          countOf(lines(array.stderr)[0] || "", PARSE_FAILED) === 2,
          `for [], the error's first line holds ${PARSE_FAILED} twice`,
        );
        for (const result of [array, notJson]) {
          expect(result.exitCode).to.equal(1);
          const first = lines(result.stderr)[0];
          expectLineStarting(first, `sqlanvil encountered an error: ${PARSE_FAILED}: `);
          expect(countOf(first, PARSE_FAILED)).to.equal(1);
        }
        expect(snapshot(P)).to.deep.equal({});
      }),
    ),
  );

  test(
    "@prd T-088.1 --interactive needs a terminal",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P, "--interactive"], {
        env: NO_COLOR,
        envWithout: ["DATAFORM_CLI_TEST_INPUTS"],
      });
      expect(result.exitCode).to.equal(1);
      expectLines(
        result.stderr,
        'init --interactive needs an interactive terminal (stdin is not a TTY). Use the non-interactive form instead: sqlanvil init [project-dir] --warehouse=... (see "sqlanvil help init").',
      );
      expect(snapshot(P)).to.deep.equal({});
    }),
  );

  test(
    "@prd T-089.1 empty answers take the defaults",
    inCase(async (c) => {
      const { D, result } = await freshInit(c, (dir) => ({
        [FRESH_OR_CONVERT]: "",
        [WAREHOUSE]: "",
        [`Project directory? [${dir}]`]: "",
        "Default schema for models? [analytics]": "",
        [SAMPLE]: "",
        "Include the cross-warehouse BigQuery sample source (Google public ZIP data)? [y]": "n",
        [CONFIGURE_CREDENTIALS]: "n",
      }));
      expect(result.exitCode).to.equal(0);
      expectLines(
        read(D, "workflow_settings.yaml"),
        "warehouse: supabase",
        "defaultDataset: analytics",
      );
    }),
  );

  test(
    "@prd T-089.2 supabase credentials are written, with a warning for the direct host",
    inCase(async (c) => {
      const { D, result } = await freshInit(c, (dir) => ({
        [FRESH_OR_CONVERT]: "",
        [WAREHOUSE]: "",
        [`Project directory? [${dir}]`]: "",
        "Default schema for models? [analytics]": "",
        [SAMPLE]: "n",
        [CONFIGURE_CREDENTIALS]: "",
        "Host? [aws-1-<region>.pooler.supabase.com]": "db.abc.supabase.co",
        "Port? [5432]": "",
        "Database? [postgres]": "",
        "User? [postgres.<your-project-ref>]": "",
        [PASSWORD]: "",
        "SSL mode? (disable/require) [require]": "",
      }));
      expect(result.exitCode).to.equal(0);
      expectContains(
        result.stdout,
        "Use the SESSION POOLER connection (Supabase Dashboard -> Connect -> Session pooler)",
      );
      expectContains(
        result.stderr,
        "Warning: that is the DIRECT Supabase host, which is IPv6-only",
      );
      // The key order is the case's, so the text is built from a JSON string.
      const expected = JSON.parse(
        '{"host":"db.abc.supabase.co","port":5432,"database":"postgres","user":"postgres.<your-project-ref>","password":"","sslMode":"require","defaultSchema":"public"}',
      );
      expect(read(D, ".df-credentials.json")).to.equal(`${JSON.stringify(expected, null, 2)}\n`);
    }),
  );

  test(
    "@prd T-089.3 twenty answers outside the choices fail",
    inCase(async (c) => {
      const P = c.tempDir();
      const result = await runCli(c, ["init", P, "--interactive"], {
        env: {
          ...NO_COLOR,
          DATAFORM_CLI_TEST_INPUTS: JSON.stringify({ [FRESH_OR_CONVERT]: "maybe" }),
        },
      });
      expect(result.exitCode).to.equal(1);
      expect(
        lines(result.stderr).filter((line) => line === "Please answer one of: fresh, convert.")
          .length,
      ).to.equal(20);
      expectContains(
        result.stderr,
        "No valid answer provided for: Start a fresh project, or convert an existing Dataform project? (fresh/convert)",
      );
      expect(snapshot(P)).to.deep.equal({});
    }),
  );

  test(
    "@prd T-089.4 the next steps of a project without credentials",
    inCase(async (c) => {
      const { D, result } = await freshInit(c, (dir) => ({
        [FRESH_OR_CONVERT]: "",
        [WAREHOUSE]: "postgres",
        [`Project directory? [${dir}]`]: "",
        "Default schema for models? [public]": "",
        [SAMPLE]: "n",
        [CONFIGURE_CREDENTIALS]: "n",
      }));
      expect(result.exitCode).to.equal(0);
      expectLastLines(
        result.stdout,
        "",
        "Next steps:",
        "  1. Edit .df-credentials.json (gitignored) with your warehouse credentials.",
        `  2. sqlanvil compile ${D}`,
        `  3. sqlanvil validate ${D}  (checks every model against the warehouse without executing)`,
      );
    }),
  );

  test(
    "@prd T-089.5 a bigquery project gets projectId and location",
    inCase(async (c) => {
      const { D, result } = await freshInit(c, bigQueryAnswers);
      expect(result.exitCode).to.equal(0);
      expect(read(D, ".df-credentials.json")).to.equal(
        '{\n  "projectId": "my-gcp-project",\n  "location": "EU"\n}\n',
      );
    }),
  );

  test(
    "@prd T-089.6 known-failing E-039 a number prompt refuses text after the digits",
    knownFailing(
      "E-039",
      inCase(async (c) => {
        const { result } = await freshInit(c, (D) =>
          postgresAnswers(D, { "Port? [5432]": "5432x" }),
        );
        const refusals = lines(result.stderr).filter(
          (line) => line === "Entered value must be an integer.",
        ).length;
        failIfSeen(
          result.exitCode === 0 && refusals === 0,
          "the port answer 5432x is accepted and init exits 0",
        );
        expect(result.exitCode).to.equal(1);
        expect(refusals).to.equal(20);
        expectContains(result.stderr, "No valid answer provided for: Port?");
      }),
    ),
  );

  test(
    "@prd T-090.1 the convert path converts and leaves the source alone",
    inCase(async (c) => {
      const { O, S, result, sourceBefore } = await convertInit(c, CONVERT_TO_BIGQUERY);
      expect(result.exitCode).to.equal(0);
      expectContains(result.stdout, "Converting...", `Report: ${O}/migration-report.md`);
      expectLineStarting(result.stdout, "Converted ");
      expect(snapshot(S)).to.deep.equal(sourceBefore);
      expect(exists(O, "workflow_settings.yaml")).to.equal(true);
    }),
  );

  test(
    "@prd T-090.2 the next steps of a conversion to bigquery",
    inCase(async (c) => {
      const { O, result } = await convertInit(c, CONVERT_TO_BIGQUERY);
      expect(result.exitCode).to.equal(0);
      expectLastLines(
        result.stdout,
        "Next steps:",
        `  1. sqlanvil compile ${O}`,
        `  2. sqlanvil validate ${O}  (read-only dry-run of every model; all-PASS = swap complete)`,
        `  3. sqlanvil run ${O}`,
      );
    }),
  );

  test(
    "@prd T-090.3 the next steps of a conversion to postgres",
    inCase(async (c) => {
      const { O, result } = await convertInit(c, {
        [TARGET_WAREHOUSE]: "postgres",
        [CONFIGURE_CREDENTIALS]: "n",
      });
      expect(result.exitCode).to.equal(0);
      expectLastLines(
        result.stdout,
        "Next steps:",
        `  1. sqlanvil compile ${O}`,
        `  2. Review ${O}/migration-report.md — BigQuery source connections need columnTypes (the introspect commands are in the report).`,
        `  3. sqlanvil validate ${O}  (PASS/FAILURE/BLOCKED per model = the migration to-do list)`,
      );
    }),
  );

  test(
    "@prd T-091.1 the authentication answer later prints how to authenticate",
    inCase(async (c) => {
      const { result } = await freshInit(c, bigQueryAnswers);
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        "Skipped. Before `sqlanvil validate` / `run`: `gcloud auth application-default login`, or add a service-account key as the `credentials` field of .df-credentials.json.",
      );
    }),
  );

  test(
    "@prd T-091.2 the authentication answer adc, with no login, runs no gcloud",
    inCase(async (c) => {
      const bin = c.tempDir();
      const calls = path.join(bin, "gcloud-calls");
      fs.writeFileSync(
        path.join(bin, "gcloud"),
        `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`,
        { mode: 0o755 },
      );
      const { result } = await freshInit(
        c,
        (D) =>
          bigQueryAnswers(D, {
            [BIGQUERY_AUTH]: "adc",
            "No Application Default Credentials found. Run `gcloud auth application-default login` now? [y]":
              "n",
          }),
        { PATH: `${bin}:${process.env.PATH}` },
      );
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        "Run `gcloud auth application-default login` before `sqlanvil validate` / `run` — no other credential setup is needed.",
      );
      expect(fs.existsSync(calls)).to.equal(false);
    }),
  );

  test(
    "@prd T-091.3 the authentication answer key embeds the key file",
    inCase(async (c) => {
      const K = path.join(c.tempDir(), "key.json");
      const key =
        '{"type":"service_account","client_email":"sa@example.com","private_key":"pk-091-3-synthetic"}';
      fs.writeFileSync(K, key);
      const { D, result } = await freshInit(c, (dir) =>
        bigQueryAnswers(dir, {
          [BIGQUERY_AUTH]: "key",
          "Path to the service-account key JSON file?": K,
        }),
      );
      expectNoLeak(result.stdout + result.stderr, { private_key: "pk-091-3-synthetic" });
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        "Runs authenticate as sa@example.com (key embedded in the gitignored .df-credentials.json).",
      );
      // Compared as a boolean, so that a failure does not print the key.
      const written = JSON.parse(read(D, ".df-credentials.json"));
      expect(Object.keys(written).sort()).to.deep.equal(["credentials", "location", "projectId"]);
      expect(written.projectId).to.equal("my-gcp-project");
      expect(written.location).to.equal("EU");
      expect(written.credentials === key, "credentials is K's text").to.equal(true);
      expect(
        lines(read(D, ".gitignore")).some((line) => line.includes(".df-credentials")),
      ).to.equal(true);
    }),
  );

  test(
    "@prd T-091.4 the test-environment answer suffix sets environments.test",
    inCase(async (c) => {
      const { O, result } = await convertInit(c, {
        ...CONVERT_TO_BIGQUERY,
        [TEST_ENVIRONMENT]: "suffix",
        "Dataset suffix for the test environment? [test]": "",
      });
      expect(result.exitCode).to.equal(0);
      expectLines(
        result.stdout,
        "Test runs write to `<dataset>_test` datasets (sqlanvil run . --environment test).",
      );
      expectContains(
        result.stdout,
        `  3. sqlanvil run ${O} --environment test  (first real run — production untouched)`,
        `  4. sqlanvil run ${O}  (once the test run is verified)`,
      );
      expect(settingsOf(O).environments.test.schemaSuffix).to.equal("test");
    }),
  );
});
