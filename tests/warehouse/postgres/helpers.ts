import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { queryParquet } from "sa/cli/api/dbadapters/duckdb_artifacts";
import { cliEntryPointPath } from "sa/cli/index_test_base";
import { corePackageTarPath, getProcessResult, nodePath, npmPath } from "sa/testing";

export interface ICliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function sleep(millis: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, millis));
}

/** Waits for a promise to reject and gives the error; a promise that resolves is a failure. */
export async function rejection(promise: Promise<any>, what: string): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e as Error;
  }
  throw new Error(`${what}: expected a rejection, but it resolved`);
}

export async function waitUntil(done: () => boolean, millis: number, what: string) {
  const end = Date.now() + millis;
  while (!done()) {
    if (Date.now() > end) {
      throw new Error(`waited ${millis} ms in vain until ${what}`);
    }
    await sleep(20);
  }
}

/* eslint-disable no-console -- this helper replaces console.error to record its calls */
/** Records the arguments of every console.error call during one call. */
export async function captureConsoleErrors(
  fn: (calls: any[][]) => Promise<void>,
): Promise<any[][]> {
  const calls: any[][] = [];
  const original = console.error;
  console.error = (...args: any[]) => {
    calls.push(args);
  };
  try {
    await fn(calls);
  } finally {
    console.error = original;
  }
  return calls;
}
/* eslint-enable no-console */

let uniqueCount = 0;

/** A text unique to one case, of lower-case letters and digits. */
export function unique(): string {
  uniqueCount++;
  return `${Date.now().toString(36)}${process.pid.toString(36)}x${uniqueCount}`;
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** SQLANVIL_VERSION, read from the //:version.bzl runfile. */
function sqlanvilVersion(): string {
  const runfiles = process.env.RUNFILES_DIR || process.env.TEST_SRCDIR;
  const text = fs.readFileSync(path.join(runfiles, "_main", "version.bzl"), "utf8");
  const match = /^SQLANVIL_VERSION\s*=\s*"([^"]+)"/m.exec(text);
  if (!match) {
    throw new Error("version.bzl holds no SQLANVIL_VERSION line");
  }
  return match[1];
}

/** Installs the local core tarball once, into a directory whose node_modules the cases copy. */
export async function installCore(dir: string): Promise<void> {
  const cache = path.join(dir, "npm-cache");
  const userConfig = path.join(dir, "npmrc");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(userConfig, "");
  const result = await getProcessResult(
    execFile(
      npmPath,
      ["install", "--offline", "--prefix", dir, path.resolve(corePackageTarPath)],
      {
        env: {
          ...process.env,
          npm_config_cache: cache,
          npm_config_userconfig: userConfig,
          npm_config_update_notifier: "false",
        },
      },
    ),
  );
  if (result.exitCode !== 0) {
    throw new Error(`npm install of the core tarball failed: ${result.stdout}\n${result.stderr}`);
  }
}

export interface IProjectOptions {
  coreDir: string;
  warehouse: string;
  dataset: string;
  connection: any;
  files: { [relativePath: string]: string };
}

/**
 * Makes a new project P as T-104.8 describes it, gives the callback a function that runs
 * `sqlanvil run P` and scans what came out for the password of the connection (testing.md, Leaks),
 * and removes P afterwards. The callback may run P as often as it needs.
 */
export async function withProject<Result>(
  options: IProjectOptions,
  fn: (run: (flags?: string[]) => Promise<ICliResult>) => Promise<Result>,
): Promise<Result> {
  const projectDir = makeTempDir("sa-prd-postgres-");
  try {
    fs.cpSync(path.join(options.coreDir, "node_modules"), path.join(projectDir, "node_modules"), {
      recursive: true,
    });
    const files: { [relativePath: string]: string } = {
      "workflow_settings.yaml":
        `warehouse: ${options.warehouse}\n` +
        `defaultDataset: ${options.dataset}\n` +
        `defaultAssertionDataset: ${options.dataset}\n`,
      "package.json": JSON.stringify({ dependencies: { "@sqlanvil/core": sqlanvilVersion() } }),
      ".df-credentials.json": JSON.stringify(options.connection),
      ...options.files,
    };
    for (const relativePath of Object.keys(files)) {
      const file = path.join(projectDir, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, files[relativePath]);
    }
    return await fn(async (flags: string[] = []) => {
      const done = await getProcessResult(
        execFile(nodePath, [cliEntryPointPath, "run", projectDir, ...flags], {
          env: { ...process.env, NO_COLOR: "1" },
        }),
      );
      const result = {
        exitCode: done.exitCode,
        stdout: `${done.stdout}`,
        stderr: `${done.stderr}`,
      };
      await checkLeaks(projectDir, options.connection.password, result);
      return result;
    });
  } finally {
    removeDir(projectDir);
  }
}

/** Makes a new project P, runs `sqlanvil run P` once in it and removes P. */
export async function runProject(
  options: IProjectOptions,
  flags: string[] = [],
): Promise<ICliResult> {
  return withProject(options, (run) => run(flags));
}

async function checkLeaks(projectDir: string, password: string, result: ICliResult) {
  const sinks: { [name: string]: string } = { stdout: result.stdout, stderr: result.stderr };
  const runs = path.join(projectDir, "target", "runs");
  if (fs.existsSync(runs) && fs.readdirSync(runs).some((name) => name.endsWith(".parquet"))) {
    const rows: any[] = await queryParquet("select error_message from runs", [
      { name: "runs", glob: path.join(runs, "*.parquet") },
    ]);
    sinks["runs.error_message"] = rows.map((row) => row.error_message || "").join("\n");
  }
  for (const name of Object.keys(sinks)) {
    if (sinks[name].includes(password)) {
      throw new Error(`leak: the credentials field password appears in ${name}`);
    }
  }
}
