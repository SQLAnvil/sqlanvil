// Release area: update_reference (the js_binary //tools/docs:update_reference) refusing to run
// outside bazel run or without the site (FR-040; test-cases/release.yaml T-040.1, T-040.4 to
// T-040.6). It runs from the runfiles root with the case's env: and needs no Docker or network.

import { expect } from "chai";
import * as fs from "fs";
import { allPaths, fileContents, fileLines, mapsEqual, withTemp, writeFile } from "./helpers";
import * as path from "path";
import { UPDATE_REFERENCE_TIMEOUT_MILLIS, updateReference, workspace } from "./update_reference_helpers";

import { suite, test } from "sa/testing";

const CLONE = "Clone the site repo: git clone git@github.com:SQLAnvil/sqlanvil-com.git";

function reference(site: string): string {
  return path.join(site, "src", "content", "docs", "docs", "reference");
}

suite("release update_reference refusals", () => {
  test(
    "@prd T-040.1 a missing site stops with its error and writes nothing",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = path.join(T, "site");
        const before = allPaths(T);
        const r = await updateReference({
          BUILD_WORKSPACE_DIRECTORY: workspace(),
          BUILD_WORKING_DIRECTORY: T,
          COM_REPO: site,
        });
        expect(r.exitCode, `exit code (${r.stderr})`).equals(1);
        expect(fileLines(r.stderr), "stderr_line").to.include(`ERROR: ${reference(site)} not found. ${CLONE} ${site}`);
        const added = allPaths(T).filter((p) => !before.includes(p));
        expect(added, "T gains no new file or directory").deep.equals([]);
      });
    },
  );

  test(
    "@prd T-040.4 with COM_REPO unset, the site is looked for beside BUILD_WORKSPACE_DIRECTORY",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        fs.mkdirSync(path.join(T, "ws", "repo"), { recursive: true });
        fs.mkdirSync(path.join(T, "other", "sub"), { recursive: true });
        fs.mkdirSync(reference(path.join(T, "other", "sqlanvil-com")), { recursive: true });
        const beforePaths = allPaths(T);
        const beforeFiles = fileContents(T);
        const r = await updateReference({
          BUILD_WORKSPACE_DIRECTORY: path.join(T, "ws", "repo"),
          BUILD_WORKING_DIRECTORY: path.join(T, "other", "sub"),
          COM_REPO: undefined,
        });
        const site = path.join(T, "ws", "sqlanvil-com");
        expect(r.exitCode, `exit code (${r.stderr})`).equals(1);
        expect(fileLines(r.stderr), "stderr_line").to.include(`ERROR: ${reference(site)} not found. ${CLONE} ${site}`);
        const added = allPaths(T).filter((p) => !beforePaths.includes(p));
        expect(added, "T gains no new file or directory").deep.equals([]);
        expect(mapsEqual(fileContents(T), beforeFiles), "the files under T are unchanged").equals(true);
      });
    },
  );

  test(
    "@prd T-040.5 without BUILD_WORKSPACE_DIRECTORY, update_reference refuses and writes nothing",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = path.join(T, "site");
        writeFile(path.join(reference(site), "table.md"), "old\n");
        const beforePaths = allPaths(T);
        const beforeSite = fileContents(site);
        const r = await updateReference({
          BUILD_WORKSPACE_DIRECTORY: undefined,
          BUILD_WORKING_DIRECTORY: T,
          COM_REPO: site,
        });
        expect(r.exitCode, `exit code (${r.stderr})`).equals(1);
        expect(fileLines(r.stderr), "stderr_line").to.include(
          "This script must be run with: bazel run //docs:update_reference",
        );
        const added = allPaths(T).filter((p) => !beforePaths.includes(p));
        expect(added, "T gains no new file or directory").deep.equals([]);
        expect(mapsEqual(fileContents(site), beforeSite), "the files under T/site are unchanged").equals(true);
      });
    },
  );

  test(
    "@prd T-040.6 a relative COM_REPO is resolved against BUILD_WORKING_DIRECTORY",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        fs.mkdirSync(path.join(T, "a"), { recursive: true });
        fs.mkdirSync(reference(path.join(T, "site")), { recursive: true });
        const beforePaths = allPaths(T);
        const beforeFiles = fileContents(T);
        const r = await updateReference({
          BUILD_WORKSPACE_DIRECTORY: workspace(),
          BUILD_WORKING_DIRECTORY: path.join(T, "a"),
          COM_REPO: "site",
        });
        const site = path.join(T, "a", "site");
        expect(r.exitCode, `exit code (${r.stderr})`).equals(1);
        expect(fileLines(r.stderr), "stderr_line").to.include(`ERROR: ${reference(site)} not found. ${CLONE} ${site}`);
        const added = allPaths(T).filter((p) => !beforePaths.includes(p));
        expect(added, "T gains no new file or directory").deep.equals([]);
        expect(mapsEqual(fileContents(T), beforeFiles), "the files under T are unchanged").equals(true);
      });
    },
  );
});
