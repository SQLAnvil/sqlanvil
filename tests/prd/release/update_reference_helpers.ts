// Runs update_reference, the js_binary //tools/docs:update_reference, for the release area's
// update_reference cases (FR-040, FR-041; testing.md, Harness, Layout and Waits). Every expected
// value lives in the spec files and comes from docs/prd/sqlanvil.

import { ProcessResult, run, runfile, runfilesRoot, testEnvWith, workspaceRoot } from "./helpers";

/** An update_reference case waits at most 120 s (testing.md, Harness, Waits). */
export const UPDATE_REFERENCE_TIMEOUT_MILLIS = 120000;

/** UPDATE_REFERENCE: the runfile tools/docs/update_reference_/update_reference. */
export const UPDATE_REFERENCE = "tools/docs/update_reference_/update_reference";

/** W: the workspace root of the commit under test. */
export function workspace(): string {
  return workspaceRoot();
}

/**
 * Runs UPDATE_REFERENCE from the runfiles root, never through `bazel run`, with the test's own
 * environment changed exactly as `env` says (an `undefined` value unsets the variable) and no
 * `BAZEL_BINDIR`.
 */
export async function updateReference(env: { [key: string]: string | undefined }): Promise<ProcessResult> {
  return run(runfile(UPDATE_REFERENCE), [], { cwd: runfilesRoot(), env: testEnvWith(env) });
}
