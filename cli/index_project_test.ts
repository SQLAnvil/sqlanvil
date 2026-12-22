import { expect } from "chai";
import { execFile } from "child_process";
import * as fs from "fs-extra";
import { load as loadYaml } from "js-yaml";
import * as path from "path";

import { cliEntryPointPath, DEFAULT_DATABASE, DEFAULT_LOCATION } from "sa/cli/index_test_base";
import { version } from "sa/core/version";
import { sqlanvil } from "sa/protos/ts";
import {
  corePackageTarPath,
  dumpYaml,
  getProcessResult,
  nodePath,
  npmPath,
  suite,
  test,
} from "sa/testing";
import { TmpDirFixture } from "sa/testing/fixtures";

function writeDefinitionFile(projectDir: string, filename: string, content: string) {
  fs.ensureFileSync(path.join(projectDir, "definitions", filename));
  fs.writeFileSync(path.join(projectDir, "definitions", filename), content);
}

// Upstream keeps these two in cli/index_test_base.ts; they live here until more tests need them.
async function runCli(cmd: string, options: string[] = []) {
  return getProcessResult(execFile(nodePath, [cliEntryPointPath, cmd, ...options]));
}

/** `sqlanvil init` plus a local install of the core package, without sqlanvilCoreVersion. */
async function setupProject(tmpDirFixture: TmpDirFixture, projectDir: string) {
  const npmCacheDir = tmpDirFixture.createNewTmpDir();
  const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
  await runCli("init", [projectDir, DEFAULT_DATABASE, DEFAULT_LOCATION]);
  const workflowSettings = sqlanvil.WorkflowSettings.create(
    loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
  );
  delete workflowSettings.sqlanvilCoreVersion;
  fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
  fs.writeFileSync(
    path.join(projectDir, "package.json"),
    `{\n  "dependencies":{\n    "@sqlanvil/core": "${version}"\n  }\n}`,
  );
  await getProcessResult(
    execFile(npmPath, [
      "install",
      "--prefix",
      projectDir,
      "--cache",
      npmCacheDir,
      corePackageTarPath,
    ]),
  );
}

suite("project ops", ({ afterEach }) => {
  const tmpDirFixture = new TmpDirFixture(afterEach);

  suite("install command", () => {
    test("install throws an error when sqlanvilCoreVersion in workflow_settings.yaml", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();

      await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "init",
          projectDir,
          "--default-database=sqlanvil-database",
          "--default-location=us-central1",
        ]),
      );

      expect(
        (await getProcessResult(execFile(nodePath, [cliEntryPointPath, "install", projectDir])))
          .stderr,
      ).contains(
        "No installation is needed when using workflow_settings.yaml, as packages are installed at " +
          "runtime.",
      );
    });
  });

  suite("format command", () => {
    test("test for format command", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const npmCacheDir = tmpDirFixture.createNewTmpDir();
      const workflowSettingsPath = path.join(projectDir, "workflow_settings.yaml");
      const packageJsonPath = path.join(projectDir, "package.json");

      // Initialize a project using the CLI, don't install packages.
      await getProcessResult(
        execFile(nodePath, [
          cliEntryPointPath,
          "init",
          projectDir,
          DEFAULT_DATABASE,
          DEFAULT_LOCATION,
        ]),
      );

      // Install packages manually to get around bazel read-only sandbox issues.
      const workflowSettings = sqlanvil.WorkflowSettings.create(
        loadYaml(fs.readFileSync(workflowSettingsPath, "utf8")),
      );
      delete workflowSettings.sqlanvilCoreVersion;
      fs.writeFileSync(workflowSettingsPath, dumpYaml(workflowSettings));
      fs.writeFileSync(
        packageJsonPath,
        `{
  "dependencies":{
    "@sqlanvil/core": "${version}"
  }
}`,
      );
      await getProcessResult(
        execFile(npmPath, [
          "install",
          "--prefix",
          projectDir,
          "--cache",
          npmCacheDir,
          corePackageTarPath,
        ]),
      );

      // Create a correctly formatted file
      const formattedFilePath = path.join(projectDir, "definitions", "formatted.sqlx");
      fs.ensureFileSync(formattedFilePath);
      fs.writeFileSync(
        formattedFilePath,
        `
config {
  type: "table"
}

SELECT
  1 AS test
`,
      );

      // Create a file that needs formatting (extra spaces, inconsistent indentation)
      const unformattedFilePath = path.join(projectDir, "definitions", "unformatted.sqlx");
      fs.ensureFileSync(unformattedFilePath);
      fs.writeFileSync(
        unformattedFilePath,
        `
config {   type:  "table"   }
SELECT  1  as   test
`,
      );

      // Test with --check flag on a project with files needing formatting
      const beforeFormatCheckResult = await getProcessResult(
        execFile(nodePath, [cliEntryPointPath, "format", projectDir, "--check"]),
      );

      // Should exit with code 1 when files need formatting
      expect(beforeFormatCheckResult.exitCode).equals(1);
      expect(beforeFormatCheckResult.stderr).contains("Files that need formatting");
      expect(beforeFormatCheckResult.stderr).contains("unformatted.sqlx");

      // Format the files (without check flag)
      const formatCheckResult = await getProcessResult(
        execFile(nodePath, [cliEntryPointPath, "format", projectDir]),
      );
      expect(formatCheckResult.exitCode).equals(0);

      // Test with --check flag after formatting
      const afterFormatCheckResult = await getProcessResult(
        execFile(nodePath, [cliEntryPointPath, "format", projectDir, "--check"]),
      );

      // Should exit with code 0 when all files are properly formatted
      expect(afterFormatCheckResult.exitCode).equals(0);
      expect(afterFormatCheckResult.stdout).contains("All files are formatted correctly");

      // Same formatted content, but with Windows line endings (e.g. a Git checkout with
      // core.autocrlf=true): --check must still accept it.
      const formattedContent = fs.readFileSync(unformattedFilePath, "utf8");
      expect(formattedContent).not.contains("\r\n");
      fs.writeFileSync(unformattedFilePath, formattedContent.replace(/\n/g, "\r\n"));

      const crlfCheckResult = await getProcessResult(
        execFile(nodePath, [cliEntryPointPath, "format", projectDir, "--check"]),
      );
      expect(crlfCheckResult.exitCode).equals(0);
      expect(crlfCheckResult.stdout).contains("All files are formatted correctly");
    });

    test("format rejects a symlink in definitions pointing outside projectDir", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const outsideDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);

      const externalSqlxPath = path.join(outsideDir, "external_table.sqlx");
      const unformattedExternalSqlx = 'config {   type:  "table" }\nselect   1';
      fs.writeFileSync(externalSqlxPath, unformattedExternalSqlx);
      fs.symlinkSync(externalSqlxPath, path.join(projectDir, "definitions", "linked.sqlx"));

      const formatResult = await runCli("format", [projectDir]);

      expect(formatResult.exitCode).equals(1);
      expect(formatResult.stdout).contains(
        'Refusing to format file outside project directory: "definitions/linked.sqlx"',
      );
      expect(fs.readFileSync(externalSqlxPath, "utf8")).equals(unformattedExternalSqlx);
    });

    test("format --check rejects a symlink in includes without reading its target", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const outsideDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);

      const externalJsPath = path.join(outsideDir, "external_helper.js");
      const invalidExternalJs = "DIAGNOSTIC_MARKER_TEXT {{{ unparseable";
      fs.writeFileSync(externalJsPath, invalidExternalJs);
      fs.ensureDirSync(path.join(projectDir, "includes"));
      fs.symlinkSync(externalJsPath, path.join(projectDir, "includes", "linked_helper.js"));

      const checkResult = await runCli("format", [projectDir, "--check"]);
      const combinedOutput = `${checkResult.stdout}\n${checkResult.stderr}`;

      expect(checkResult.exitCode).equals(1);
      expect(combinedOutput).contains(
        'Refusing to format file outside project directory: "includes/linked_helper.js"',
      );
      expect(combinedOutput).not.contains("DIAGNOSTIC_MARKER_TEXT");
      expect(fs.readFileSync(externalJsPath, "utf8")).equals(invalidExternalJs);
    });

    test("format rejects files reached through a directory symlink to outside projectDir", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const outsideDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);

      const externalSqlxPath = path.join(outsideDir, "external_table.sqlx");
      const unformattedExternalSqlx = 'config {   type:  "table" }\nselect   1';
      fs.writeFileSync(externalSqlxPath, unformattedExternalSqlx);
      fs.symlinkSync(outsideDir, path.join(projectDir, "definitions", "ext"));

      const formatResult = await runCli("format", [
        projectDir,
        "--actions",
        "definitions/ext/*.sqlx",
      ]);

      expect(formatResult.exitCode).equals(1);
      expect(formatResult.stdout).contains(
        'Refusing to format file outside project directory: "definitions/ext/external_table.sqlx"',
      );
      expect(fs.readFileSync(externalSqlxPath, "utf8")).equals(unformattedExternalSqlx);
    });

    test("format rejects --actions patterns that leave projectDir", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const outsideDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);

      const externalJsPath = path.join(outsideDir, "outside.js");
      const unformattedJs = "const   x=1;const y=   2;";
      fs.writeFileSync(externalJsPath, unformattedJs);
      const relativeEscapeGlob = path
        .join(path.relative(projectDir, outsideDir), "*.js")
        .replace(/\\/g, "/");

      const traversalResult = await runCli("format", [projectDir, "--actions", relativeEscapeGlob]);

      expect(traversalResult.exitCode).equals(1);
      expect(traversalResult.stdout).contains("Refusing to format file outside project directory");
      expect(fs.readFileSync(externalJsPath, "utf8")).equals(unformattedJs);
    });

    test("format fails on a dangling symlink without creating its target", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const outsideDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);

      const missingExternalPath = path.join(outsideDir, "nonexistent.sqlx");
      fs.symlinkSync(missingExternalPath, path.join(projectDir, "definitions", "dangling.sqlx"));

      const danglingResult = await runCli("format", [projectDir]);

      expect(danglingResult.exitCode).equals(1);
      expect(danglingResult.stdout).contains("definitions/dangling.sqlx: ENOENT");
      expect(fs.existsSync(missingExternalPath)).equals(false);
    });

    test("format works when projectDir is itself a symlink to the project", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      const linkParentDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);
      writeDefinitionFile(projectDir, "table.sqlx", 'config {   type:  "table" }\nSELECT  1\n');
      const linkedProjectDir = path.join(linkParentDir, "project_link");
      fs.symlinkSync(projectDir, linkedProjectDir, "dir");

      const formatResult = await runCli("format", [linkedProjectDir]);

      expect(formatResult.exitCode).equals(0);
      expect(fs.readFileSync(path.join(projectDir, "definitions", "table.sqlx"), "utf8")).equals(
        'config {\n  type: "table"\n}\n\nSELECT\n  1\n',
      );
    });

    test("formats intra-project symlinks and dot-prefixed filenames inside projectDir", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      await setupProject(tmpDirFixture, projectDir);

      const sharedSqlxPath = path.join(projectDir, "includes", "shared_query.sqlx");
      fs.ensureFileSync(sharedSqlxPath);
      fs.writeFileSync(sharedSqlxPath, 'config {   type:  "view" }\nSELECT  1\n');
      fs.symlinkSync(
        path.join("..", "includes", "shared_query.sqlx"),
        path.join(projectDir, "definitions", "alias_query.sqlx"),
      );

      const dotPrefixedPath = path.join(projectDir, "definitions", "..dotprefixed.sqlx");
      fs.writeFileSync(dotPrefixedPath, 'config {   type:  "table" }\nSELECT  2\n');

      const formatResult = await runCli("format", [
        projectDir,
        "--actions",
        "definitions/alias_query.sqlx,definitions/..dotprefixed.sqlx",
      ]);

      expect(formatResult.exitCode).equals(0);
      expect(fs.readFileSync(sharedSqlxPath, "utf8")).equals(
        'config {\n  type: "view"\n}\n\nSELECT\n  1\n',
      );
      expect(fs.readFileSync(dotPrefixedPath, "utf8")).equals(
        'config {\n  type: "table"\n}\n\nSELECT\n  2\n',
      );
    });
  });

  // Upstream #2464.
  suite("run command", () => {
    test("--override-protected without --full-refresh is rejected", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      await runCli("init", [projectDir, DEFAULT_DATABASE, DEFAULT_LOCATION]);

      const result = await runCli("run", [projectDir, "--override-protected"]);

      expect(result.exitCode).not.equals(0);
      expect(result.stderr).contains(
        "The --override-protected flag can only be supplied along with --full-refresh.",
      );
    });

    // Upstream #2492.
    test("--filter is validated before compiling", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      await runCli("init", [projectDir, DEFAULT_DATABASE, DEFAULT_LOCATION]);

      for (const [args, message] of [
        [["--filter", "tags:a and tags:b"], "write AND instead of 'and'"],
        [["--filter", "tags:a", "--tags", "b"], "--filter cannot be combined with --tags"],
        [["--filter", "tags:a", "--actions", "b"], "--filter cannot be combined with --actions"],
      ]) {
        const result = await runCli("run", [projectDir, ...args]);
        expect(result.exitCode).not.equals(0);
        expect(result.stderr).contains(message);
        expect(result.stdout).not.contains("Compiling");
      }
    });

    test("a filter starting with '-' must be passed with '='", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      await runCli("init", [projectDir, DEFAULT_DATABASE, DEFAULT_LOCATION]);

      // yargs reads "-tags:a" as the short flags t, a, g and s.
      const result = await runCli("run", [projectDir, "--filter", "-tags:a"]);
      expect(result.exitCode).not.equals(0);
      expect(result.stderr).contains("Unknown arguments: t, a, g, s");
    });

    test("--include-deps without a selection names --filter", async () => {
      const projectDir = tmpDirFixture.createNewTmpDir();
      await runCli("init", [projectDir, DEFAULT_DATABASE, DEFAULT_LOCATION]);

      const result = await runCli("run", [projectDir, "--include-deps"]);
      expect(result.exitCode).not.equals(0);
      expect(result.stderr).contains("--actions, --tags or --filter");
    });
  });
});
