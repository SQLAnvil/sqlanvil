import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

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

/** Sets variables on process.env for one call and restores the old values after it. */
export async function withEnv<T>(
  env: { [name: string]: string },
  fn: () => Promise<T>,
): Promise<T> {
  const before: { [name: string]: string | undefined } = {};
  for (const name of Object.keys(env)) {
    before[name] = process.env[name];
    process.env[name] = env[name];
  }
  try {
    return await fn();
  } finally {
    for (const name of Object.keys(env)) {
      if (before[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = before[name];
      }
    }
  }
}

/** Records everything written to stderr during one call. */
export async function captureStderr(fn: () => Promise<any>): Promise<string> {
  const written: string[] = [];
  const original = process.stderr.write;
  (process.stderr as any).write = (chunk: any, ...rest: any[]): boolean => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const callback = rest.find((item) => typeof item === "function");
    if (callback) {
      callback();
    }
    return true;
  };
  try {
    await fn();
  } finally {
    (process.stderr as any).write = original;
  }
  return written.join("");
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** SQLANVIL_VERSION, read from the //:version.bzl runfile. */
export function sqlanvilVersion(): string {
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
  files: { [relativePath: string]: string };
}

/** Makes a new project P as T-104.8 describes it, without a credentials file. */
export function makeProject(options: IProjectOptions): string {
  const projectDir = makeTempDir("sa-prd-postgres-");
  fs.cpSync(path.join(options.coreDir, "node_modules"), path.join(projectDir, "node_modules"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(projectDir, "workflow_settings.yaml"),
    `warehouse: ${options.warehouse}\n` +
      `defaultDataset: ${options.dataset}\n` +
      `defaultAssertionDataset: ${options.dataset}\n`,
  );
  fs.writeFileSync(
    path.join(projectDir, "package.json"),
    JSON.stringify({ dependencies: { "@sqlanvil/core": sqlanvilVersion() } }),
  );
  for (const relativePath of Object.keys(options.files)) {
    const file = path.join(projectDir, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, options.files[relativePath]);
  }
  return projectDir;
}

export async function runCli(
  argv: string[],
  env: { [name: string]: string },
): Promise<ICliResult> {
  const result = await getProcessResult(
    execFile(nodePath, [cliEntryPointPath, ...argv], { env: { ...process.env, ...env } }),
  );
  return { exitCode: result.exitCode, stdout: `${result.stdout}`, stderr: `${result.stderr}` };
}
