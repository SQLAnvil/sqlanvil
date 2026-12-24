import { expect } from "chai";
import { fork } from "child_process";
import * as path from "path";

import { cliEntryPointPath } from "sa/cli/index_test_base";
import { nodePath, suite, test } from "sa/testing";
import {
  Case,
  coreProject,
  expectContains,
  expectContainsNo,
  inCase,
  installCore,
  p1,
  removeDir,
  runCli,
  sleep,
  sqlanvilVersion,
  T1_SQLX,
  text,
  waitUntil,
  writeFiles,
} from "sa/tests/prd/cli/helpers";

const CORE_NOT_FOUND =
  "Could not find a recent installed version of @sqlanvil/core in the project.";

/** T-069.1's project, with a stub core of the version given. */
function stubCoreProject(c: Case, version: string): string {
  const P = c.tempDir();
  writeFiles(P, {
    "node_modules/@sqlanvil/core/bundle.js": `module.exports = { compiler: (code) => code, version: "${version}", main: () => "" };`,
    "node_modules/@sqlanvil/core/package.json": JSON.stringify({
      main: "bundle.js",
      name: "@sqlanvil/core",
      version,
    }),
    "package.json": '{"dependencies":{}}',
    "workflow_settings.yaml": text("warehouse: postgres", "defaultDataset: analytics"),
  });
  return P;
}

/** T-070.2's project. */
function settingsOnly(c: Case): string {
  const P = c.tempDir();
  writeFiles(P, { "workflow_settings.yaml": text("warehouse: postgres") });
  return P;
}

/** Forks the packaged worker and collects the messages it sends. */
function startWorker(c: Case) {
  const worker = fork(path.join(path.dirname(cliEntryPointPath), "worker_bundle.js"), [], {
    execArgv: [],
    execPath: nodePath,
  });
  c.track(worker);
  const messages: any[] = [];
  worker.on("message", (message) => messages.push(message));
  return { messages, worker };
}

async function bootedWorker(c: Case) {
  const started = startWorker(c);
  await waitUntil("worker_booted", () => started.messages.length >= 1);
  expect(started.messages.shift()).to.deep.equal({ type: "worker_booted" });
  return started;
}

suite("cli: core version and worker process", ({ before, after }) => {
  let core: string;
  before("install @sqlanvil/core", { timeout: 120000 }, async () => {
    core = await installCore();
  });
  after("remove the installed core", () => removeDir(core));

  test(
    "@prd T-069.1 a core outside the supported range is refused",
    inCase(async (c) => {
      const C = sqlanvilVersion();
      const M = Number(C.split(".")[0]) + 1;
      const above = await runCli(c, [
        "compile",
        stubCoreProject(c, `${M}.0.0`),
        "--json",
        "--no-artifacts",
      ]);
      const below = await runCli(c, [
        "compile",
        stubCoreProject(c, "0.9.0"),
        "--json",
        "--no-artifacts",
      ]);
      expect(above.exitCode).to.equal(1);
      expect(below.exitCode).to.equal(1);
      expectContains(
        above.stderr,
        `@sqlanvil/core ${M}.0.0 is not compatible with @sqlanvil/cli ${C}. The CLI requires @sqlanvil/core >=1.0.0 <${M}.0.0. Set \`sqlanvilCoreVersion: ${C}\` in workflow_settings.yaml, or pin @sqlanvil/core in package.json and run \`sqlanvil install\`.`,
      );
      expectContains(
        below.stderr,
        `@sqlanvil/core 0.9.0 is not compatible with @sqlanvil/cli ${C}. The CLI requires @sqlanvil/core >=1.0.0 <${M}.0.0.`,
      );
    }),
  );

  test(
    "@prd T-069.2 a core inside the range is not refused for its version",
    inCase(async (c) => {
      const major = sqlanvilVersion().split(".")[0];
      for (const version of ["1.0.0", `${major}.99.0`]) {
        const result = await runCli(c, [
          "compile",
          stubCoreProject(c, version),
          "--json",
          "--no-artifacts",
        ]);
        expectContainsNo(result.stderr, "is not compatible with @sqlanvil/cli");
      }
    }),
  );

  test(
    "@prd T-069.3 the CLI's own core version compiles",
    inCase(async (c) => {
      const result = await runCli(c, ["compile", p1(c, core), "--json", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      expectContainsNo(result.stderr, "is not compatible");
    }),
  );

  test(
    "@prd T-070.1 the worker reports that it booted",
    inCase(async (c) => {
      const { messages } = startWorker(c);
      await waitUntil("the first message", () => messages.length >= 1);
      expect(messages[0]).to.deep.equal({ type: "worker_booted" });
    }),
  );

  test(
    "@prd T-070.2 a compile that throws sends the error's own properties",
    inCase(async (c) => {
      const { messages, worker } = await bootedWorker(c);
      worker.send({ projectDir: settingsOnly(c) });
      await waitUntil("a reply", () => messages.length >= 1);
      expect(messages[0].message).to.contain(CORE_NOT_FOUND);
      expect(Object.keys(messages[0])).not.to.include("type");
    }),
  );

  test(
    "@prd T-070.3 a JiT request for a project without core gets one jit_error",
    inCase(async (c) => {
      const { messages, worker } = await bootedWorker(c);
      worker.send({ projectDir: settingsOnly(c), request: {}, type: "jit_compile" });
      await waitUntil("a reply", () => messages.length >= 1);
      await sleep(2000);
      expect(messages.length).to.equal(1);
      expect(messages[0].type).to.equal("jit_error");
      expect(messages[0].error).to.contain(CORE_NOT_FOUND);
    }),
  );

  test(
    "@prd T-070.4 a second JiT request is rejected",
    inCase(async (c) => {
      const { messages, worker } = await bootedWorker(c);
      const message = { projectDir: settingsOnly(c), request: {}, type: "jit_compile" };
      worker.send(message);
      worker.send(message);
      const rejection = {
        error:
          "Worker process received multiple JiT compilation requests. Subsequent requests are rejected.",
        type: "jit_error",
      };
      await waitUntil("two replies", () => messages.length >= 2, 10000).catch(
        (): void => undefined,
      );
      expect(messages).to.deep.include(rejection);
    }),
  );

  test(
    "@prd T-070.5 core loads .yaml, .yml, .ipynb, .sql, .js, .sqlx and .md files",
    inCase(async (c) => {
      const P = coreProject(
        c,
        core,
        [
          "warehouse: bigquery",
          "defaultProject: my-gcp-project",
          "defaultLocation: US",
          "defaultDataset: analytics",
          "defaultAssertionDataset: analytics_assertions",
        ],
        {
          "definitions/about.md": "About t2",
          "definitions/actions.yaml":
            "actions:\n  - notebook:\n      filename: nb.ipynb\n  - operation:\n      filename: op1.sql\n",
          "definitions/described.js":
            'publish("t2", {description: getContents("about.md")}).query("SELECT 1 AS id");',
          "definitions/more.yml": "note: any",
          "definitions/nb.ipynb": '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":2}',
          "definitions/op1.sql": "SELECT 1",
          "definitions/t1.sqlx": T1_SQLX,
        },
      );
      const result = await runCli(c, ["compile", P, "--json", "--no-artifacts"]);
      expect(result.exitCode).to.equal(0);
      const graph = JSON.parse(result.stdout);
      expect(graph.notebooks[0].target.name).to.equal("nb");
      expect(graph.operations[0].target.name).to.equal("op1");
      const t2 = graph.tables.find((table: any) => table.target.name === "t2");
      expect(t2.actionDescriptor.description).to.contain("About t2");
    }),
  );
});
