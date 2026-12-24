import { expect } from "chai";
import { ChildProcess, execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { queryParquet } from "sa/cli/api/dbadapters/duckdb_artifacts";
import { cliEntryPointPath } from "sa/cli/index_test_base";
import { corePackageTarPath, getProcessResult, nodePath, npmPath } from "sa/testing";

export interface IResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface IRunOptions {
  cwd?: string;
  env?: { [name: string]: string };
  envWithout?: string[];
  timeoutMillis?: number;
}

// A child is stopped just before sa/testing's 30 s limit, so a hung CLI fails on its exit code.
const DEFAULT_CHILD_TIMEOUT_MILLIS = 28000;

/** The directories and child processes of one test, all removed when the test ends. */
export class Case {
  private readonly dirs: string[] = [];
  private readonly children: ChildProcess[] = [];
  private readonly results: string[] = [];
  private readonly secrets: string[] = [];

  /** Keeps a credential value out of this test's failure message. */
  public hide(secret: string): void {
    this.secrets.push(secret, JSON.stringify(secret).slice(1, -1));
  }

  public record(exitCode: number, stdout: string, stderr: string): void {
    const tail = (output: string) => JSON.stringify(output.slice(-1500));
    this.results.push(`exit ${exitCode}, stdout ${tail(stdout)}, stderr ${tail(stderr)}`);
  }

  /** What the test's CLI runs printed, for a failure message, without the hidden values. */
  public describe(): string {
    let description = this.results
      .map((result, index) => `\n    run ${index + 1}: ${result}`)
      .join("");
    for (const secret of this.secrets.filter((value) => value.length > 0)) {
      description = description.split(secret).join("<hidden>");
    }
    return description;
  }

  /** A new empty directory; its real path, so that it equals the paths the CLI prints. */
  public tempDir(prefix: string = "sa-prd-cli-"): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    this.dirs.push(dir);
    return dir;
  }

  public track(child: ChildProcess): ChildProcess {
    this.children.push(child);
    return child;
  }

  public cleanUp(): void {
    for (const child of this.children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
    for (const dir of this.dirs) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

export function inCase(fn: (c: Case) => Promise<void>): () => Promise<void> {
  return async () => {
    const c = new Case();
    try {
      await fn(c);
    } catch (e) {
      if (e instanceof Error) {
        e.message += c.describe();
      }
      throw e;
    } finally {
      c.cleanUp();
    }
  };
}

/** getProcessResult, without the copy of the child's output that it writes to the test log. */
export async function quietResult(child: ChildProcess): Promise<IResult> {
  const result = getProcessResult(child);
  child.stdout.unpipe(process.stdout);
  child.stderr.unpipe(process.stderr);
  child.stdout.resume();
  child.stderr.resume();
  return await result;
}

export function childEnv(options: IRunOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  for (const name of options.envWithout || []) {
    delete env[name];
  }
  return env;
}

export function startCli(c: Case, argv: string[], options: IRunOptions = {}): ChildProcess {
  return c.track(
    execFile(nodePath, [cliEntryPointPath, ...argv], {
      cwd: options.cwd,
      env: childEnv(options),
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024 * 1024,
      timeout: options.timeoutMillis || DEFAULT_CHILD_TIMEOUT_MILLIS,
    }),
  );
}

export async function runCli(
  c: Case,
  argv: string[],
  options: IRunOptions = {},
): Promise<IResult> {
  return await finish(c, startCli(c, argv, options));
}

/** Waits for a child process of the test to end, and records what it printed. */
export async function finish(c: Case, child: ChildProcess): Promise<IResult> {
  const result = await quietResult(child);
  c.record(result.exitCode, result.stdout, result.stderr);
  return result;
}

export function sleep(millis: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, millis));
}

/** Resolves once `isTrue` returns true, and throws when it has not within `millis`. */
export async function waitUntil(
  what: string,
  isTrue: () => boolean,
  millis: number = 25000,
): Promise<void> {
  const deadline = Date.now() + millis;
  while (!isTrue()) {
    if (Date.now() > deadline) {
      throw new Error(`Waited ${millis} ms for ${what}`);
    }
    await sleep(50);
  }
}

// ---------------------------------------------------------------------------------------------
// The workspace and its versions (testing.md Harness, Layout).

export function runfilesRoot(): string {
  return path.resolve(process.env.RUNFILES_DIR || process.env.TEST_SRCDIR, "_main");
}

export function workspaceRoot(): string {
  const found = path.join(runfilesRoot(), "version.bzl");
  const real = fs.realpathSync(found);
  if (fs.existsSync(path.join(path.dirname(real), ".git"))) {
    return path.dirname(real);
  }
  const inExecroot = found.includes("/execroot/") ? found : real;
  const outputBase = inExecroot
    .slice(0, inExecroot.indexOf("/execroot/"))
    .replace(/\/sandbox(\/.*)?$/, "");
  return path.dirname(fs.realpathSync(path.join(outputBase, "execroot/_main/version.bzl")));
}

function versionOf(name: string): string {
  const text = fs.readFileSync(path.join(workspaceRoot(), "version.bzl"), "utf8");
  const match = new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, "m").exec(text);
  if (!match) {
    throw new Error(`version.bzl holds no ${name}`);
  }
  return match[1];
}

export function sqlanvilVersion(): string {
  return versionOf("SQLANVIL_VERSION");
}

export function dfVersion(): string {
  return versionOf("DF_VERSION");
}

// ---------------------------------------------------------------------------------------------
// Projects.

/** The environment an npm run needs: Node.js and npm on PATH, an own cache and user config. */
export function npmEnv(dir: string): { [name: string]: string } {
  const userConfig = path.join(dir, "empty-npmrc");
  fs.writeFileSync(userConfig, "");
  const bins = [path.dirname(nodePath)];
  if (npmPath.includes("/")) {
    bins.unshift(path.dirname(path.resolve(npmPath)));
  }
  return {
    PATH: [...bins, process.env.PATH || "/usr/bin:/bin"].join(":"),
    npm_config_cache: path.join(dir, "npm-cache"),
    // npm's check for a newer npm would use the network.
    npm_config_update_notifier: "false",
    npm_config_userconfig: userConfig,
  };
}

/** Installs the local core tarball into a new directory, whose node_modules a case copies. */
export async function installCore(): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sa-prd-cli-core-")));
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
  const result = await quietResult(
    execFile(
      npmPath.includes("/") ? path.resolve(npmPath) : npmPath,
      ["install", "--offline", "--no-audit", "--no-fund", "--prefix", dir, corePackageTarPath],
      { cwd: dir, env: { ...process.env, ...npmEnv(dir) } },
    ),
  );
  if (!fs.existsSync(path.join(dir, "node_modules/@sqlanvil/core/bundle.js"))) {
    throw new Error(
      `npm did not install @sqlanvil/core (exit code ${result.exitCode}): ${result.stderr}`,
    );
  }
  return dir;
}

export function removeDir(dir: string | undefined): void {
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export interface IFiles {
  [relativePath: string]: string;
}

/** Writes `files` under `dir`; `<P>` in a file's text stands for `dir`. */
export function writeFiles(dir: string, files: IFiles): void {
  for (const relativePath of Object.keys(files)) {
    const file = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, files[relativePath].split("<P>").join(dir));
  }
}

export function text(...fileLines: string[]): string {
  return fileLines.map((line) => `${line}\n`).join("");
}

/** T-046.1's project: only a workflow_settings.yaml, no node_modules. */
export function settingsOnlyProject(c: Case, files: IFiles = {}, dir: string = c.tempDir()) {
  writeFiles(dir, {
    "workflow_settings.yaml": text("warehouse: postgres", "defaultDataset: analytics"),
    ...files,
  });
  return dir;
}

export const T1_SQLX = text('config { type: "table" }', "SELECT 1 AS id");

/** T-048.1's settings lines. */
export const P1_SETTINGS = [
  "warehouse: postgres",
  "defaultDataset: analytics",
  "defaultAssertionDataset: analytics_assertions",
];

/** A project with @sqlanvil/core installed, holding the settings lines and files given. */
export function coreProject(c: Case, core: string, settings: string[], files: IFiles): string {
  const dir = c.tempDir();
  fs.cpSync(path.join(core, "node_modules"), path.join(dir, "node_modules"), { recursive: true });
  writeFiles(dir, {
    "workflow_settings.yaml": text(...settings),
    "package.json": JSON.stringify({ dependencies: { "@sqlanvil/core": sqlanvilVersion() } }),
    ...files,
  });
  return dir;
}

/** T-048.1's project. */
export function p1(
  c: Case,
  core: string,
  extraFiles: IFiles = {},
  extraSettings: string[] = [],
): string {
  return coreProject(c, core, [...P1_SETTINGS, ...extraSettings], {
    "definitions/t1.sqlx": T1_SQLX,
    ...extraFiles,
  });
}

/** T-051.1's project: up, mid and down. */
export function p3(c: Case, core: string, extraFiles: IFiles = {}): string {
  return coreProject(c, core, P1_SETTINGS, {
    "definitions/up.sqlx": text('config { type: "table", tags: ["daily"] }', "SELECT 1 AS id"),
    "definitions/mid.sqlx": text('config { type: "table" }', 'SELECT * FROM ${ref("up")}'),
    "definitions/down.sqlx": text('config { type: "table" }', 'SELECT * FROM ${ref("mid")}'),
    ...extraFiles,
  });
}

// ---------------------------------------------------------------------------------------------
// Output (testing.md Harness, Assertions).

/** The lines of an output: split on `\n`, one final newline allowed. */
export function lines(output: string): string[] {
  const all = output.split("\n");
  if (all[all.length - 1] === "") {
    all.pop();
  }
  return all;
}

export function expectContains(output: string, ...parts: string[]): void {
  for (const part of parts) {
    expect(output).to.contain(part);
  }
}

export function expectContainsNo(output: string, ...parts: string[]): void {
  for (const part of parts) {
    expect(output).not.to.contain(part);
  }
}

export function expectLines(output: string, ...expected: string[]): void {
  expect(lines(output)).to.include.members(expected);
}

export function expectLineStarting(output: string, ...starts: string[]): void {
  for (const start of starts) {
    expect(
      lines(output).some((line) => line.startsWith(start)),
      `no line starts with ${JSON.stringify(start)} in ${JSON.stringify(lines(output))}`,
    ).to.equal(true);
  }
}

export function expectLineMatching(output: string, ...patterns: RegExp[]): void {
  for (const pattern of patterns) {
    expect(
      lines(output).some((line) => pattern.test(line)),
      `no line matches ${pattern} in ${JSON.stringify(lines(output))}`,
    ).to.equal(true);
  }
}

export function expectLastLines(output: string, ...expected: string[]): void {
  expect(lines(output).slice(-expected.length)).to.deep.equal(expected);
}

export function expectInOrder(output: string, parts: string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = output.indexOf(part, from);
    expect(at, `${JSON.stringify(part)} is missing or out of order`).to.be.at.least(0);
    from = at + part.length;
  }
}

export function countOf(output: string, part: string): number {
  return output.split(part).length - 1;
}

/** Fails with the name of a credential field whose value is in the output, never its value. */
export function expectNoLeak(
  output: string,
  secrets: { [field: string]: string },
  where: string = "the output",
): void {
  for (const field of Object.keys(secrets)) {
    const value = secrets[field];
    if (!value) {
      continue;
    }
    const escaped = JSON.stringify(value).slice(1, -1);
    if (output.includes(value) || output.includes(escaped)) {
      throw new Error(`${where} leaks the credential field ${field}`);
    }
  }
}

/**
 * A case's `leaks: none` (testing.md Harness, Leaks): no credential value is in the CLI's stdout or
 * stderr or, when the run left files under P/target/runs/, in the error_message of a row there.
 */
export async function expectLeaksNone(
  result: IResult,
  P: string,
  secrets: { [field: string]: string },
): Promise<void> {
  expectNoLeak(result.stdout + result.stderr, secrets);
  const runs = path.join(P, "target/runs");
  if (!fs.existsSync(runs) || fs.readdirSync(runs).length === 0) {
    return;
  }
  const rows = await queryParquet("SELECT error_message FROM runs", [
    { glob: path.join(runs, "*.parquet"), name: "runs" },
  ]);
  for (const row of rows as any[]) {
    expectNoLeak(String(row.error_message), secrets, "runs.error_message");
  }
}

/** `_line_2_starts_with`: how a case checks the indentation of a JSON document. */
export function expectSecondLineStarts(output: string, start: string): void {
  const second = lines(output)[1];
  expect(
    second !== undefined && second.startsWith(start),
    `line 2 is ${JSON.stringify(second)}, not a line starting ${JSON.stringify(start)}`,
  ).to.equal(true);
}

export function sortedTableNames(stdout: string): string[] {
  const graph = JSON.parse(stdout);
  return (graph.tables || []).map((table: any) => table.target.name).sort();
}

// ---------------------------------------------------------------------------------------------
// Files (testing.md Harness, Effects).

/** Every path under `dir`, at every depth, with its bytes (or a link's target). */
export function snapshot(dir: string): { [relativePath: string]: string } {
  const found: { [relativePath: string]: string } = {};
  const visit = (relativeDir: string) => {
    for (const name of fs.readdirSync(path.join(dir, relativeDir)).sort()) {
      const relativePath = path.join(relativeDir, name);
      const full = path.join(dir, relativePath);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        found[`${relativePath}/`] = "directory";
        visit(relativePath);
      } else if (stat.isSymbolicLink()) {
        found[relativePath] = `link to ${fs.readlinkSync(full)}`;
      } else {
        found[relativePath] = `file ${fs.readFileSync(full).toString("base64")}`;
      }
    }
  };
  visit("");
  return found;
}

export function read(...parts: string[]): string {
  return fs.readFileSync(path.join(...parts), "utf8");
}

export function exists(...parts: string[]): boolean {
  return fs.existsSync(path.join(...parts));
}

// ---------------------------------------------------------------------------------------------
// Pseudo-terminal runs (testing.md Harness, Lifecycle).

export interface IAnswer {
  // The prompt to wait for. Without one, the driver waits for new output that then goes quiet.
  after?: string;
  // The keys to type, "\r" being Enter.
  type: string;
}

export interface ITerminalResult {
  exitCode: number;
  output: string;
}

/** Runs the CLI under a pseudo-terminal and types each answer after its prompt has appeared. */
export async function runCliInTerminal(
  c: Case,
  argv: string[],
  answers: IAnswer[],
  options: IRunOptions = {},
): Promise<ITerminalResult> {
  const dir = c.tempDir("sa-prd-cli-pty-");
  const timeoutMillis = options.timeoutMillis || 26000;
  const spec = path.join(dir, "spec.json");
  const report = path.join(dir, "report.json");
  const env = childEnv({
    env: { TERM: "xterm", ...options.env },
    envWithout: ["DATAFORM_CLI_TEST_INPUTS", ...(options.envWithout || [])],
  });
  fs.writeFileSync(
    spec,
    JSON.stringify({
      answers,
      argv: [nodePath, cliEntryPointPath, ...argv],
      cwd: options.cwd || dir,
      env,
      report,
      timeoutSeconds: timeoutMillis / 1000,
    }),
  );
  const driver = path.join(runfilesRoot(), "tests/prd/cli/pty_run.py");
  const result = await quietResult(
    c.track(
      execFile("python3", [driver, spec], {
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMillis + 2000,
      }),
    ),
  );
  if (!fs.existsSync(report)) {
    throw new Error(`the pseudo-terminal driver failed: ${result.stderr}`);
  }
  const { exitCode, error } = JSON.parse(fs.readFileSync(report, "utf8"));
  c.record(exitCode, result.stdout, "");
  if (error) {
    throw new Error(error);
  }
  return { exitCode, output: result.stdout };
}
