// Release area: the CLI bundle refusing to run on Node.js below 24.15.0 (FR-043;
// test-cases/release.yaml T-043.1 to T-043.3). Each run extracts CLI_TAR into its own fresh T and
// runs `node --require T/preload.js T/package/bundle.js` from T with the Node.js that runs the test
// (process.execPath), in the test's own environment; the preload fakes the version the bundle sees.

import { expect } from "chai";
import * as fs from "fs";
import { ownerCheckout, ProcessResult, run, runfile, withTemp, writeFile } from "./helpers";
import * as path from "path";
import { CLI_TAR, extractTarGz } from "./tar";

import { suite, test } from "sa/testing";

/**
 * Runs the bundle in a fresh T whose T/preload.js sets `process.versions.node` to `v`, given as
 * JavaScript source (a string literal or `undefined`); with `linkNodeModules`, T/node_modules is a
 * symlink to the owner's checkout's root node_modules.
 */
async function runBundle(v: string, linkNodeModules = false): Promise<ProcessResult> {
  return withTemp(async (T) => {
    extractTarGz(runfile(CLI_TAR), T);
    const preload = path.join(T, "preload.js");
    writeFile(
      preload,
      `Object.defineProperty(process, "versions", { value: { ...process.versions, node: ${v} }, configurable: true });\n`,
    );
    if (linkNodeModules) {
      fs.symlinkSync(path.join(ownerCheckout(), "node_modules"), path.join(T, "node_modules"), "dir");
    }
    // The child gets the test's own environment (testing.md, Harness, Layout: a binary a release
    // case runs gets the test's own environment plus the case's env:, and this case has none).
    return run(process.execPath, ["--require", preload, path.join(T, "package", "bundle.js")], {
      cwd: T,
      env: { ...process.env },
    });
  });
}

function refusal(detected: string): string {
  return [
    `Error: @sqlanvil/cli requires Node.js 24.15.0 or later (detected ${detected}).`,
    "Please upgrade Node.js to 24.15.0 or later and try again.",
  ]
    .map((line) => `${line}\n`)
    .join("");
}

suite("release CLI Node.js version guard", () => {
  test("@prd T-043.1 a version below 24.15.0, or not a version, is refused with the detected value", async () => {
    const runs: Array<[string, string, string]> = [
      ["v20_19_0", JSON.stringify("20.19.0"), "v20.19.0"],
      ["v22_12_0", JSON.stringify("22.12.0"), "v22.12.0"],
      ["v24_14_1", JSON.stringify("24.14.1"), "v24.14.1"],
      ["not_a_version", JSON.stringify("abc"), "vabc"],
    ];
    for (const [name, v, detected] of runs) {
      const r = await runBundle(v);
      expect(r.exitCode, `${name}: exit code (${r.stderr})`).equals(1);
      expect(r.stderr, `${name}: stderr_lines`).equals(refusal(detected));
    }
  });

  test("@prd T-043.2 a missing or empty version is refused as unknown", async () => {
    const runs: Array<[string, string]> = [
      ["missing", "undefined"],
      ["empty", JSON.stringify("")],
    ];
    for (const [name, v] of runs) {
      const r = await runBundle(v);
      expect(r.exitCode, `${name}: exit code (${r.stderr})`).equals(1);
      expect(r.stderr, `${name}: stderr_lines`).equals(refusal("unknown"));
    }
  });

  test("@prd T-043.3 24.15.0 or later runs the CLI, which prints its usage", async () => {
    const runs: Array<[string, string]> = [
      ["v24_15_0", JSON.stringify("24.15.0")],
      ["v26_0_0", JSON.stringify("26.0.0")],
    ];
    for (const [name, v] of runs) {
      const r = await runBundle(v, true);
      expect(r.exitCode, `${name}: exit code (${r.stderr})`).equals(0);
      expect(r.stderr, `${name}: stderr_contains`).to.include("sqlanvil [command]");
      expect(r.stderr, `${name}: stderr_not_contains`).not.to.include("requires Node.js");
    }
  });
});
