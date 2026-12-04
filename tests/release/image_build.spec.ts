// FR-041 AC-041.5 (test-cases/release.yaml T-041.5).

import { expect } from "chai";
import { DOCS_TIMEOUT_MILLIS, env, makeDocsRepo, regenerate, run, withTemp } from "./docs_helpers";
import * as fs from "fs";
import * as path from "path";

import { suite, test } from "sa/testing";

const IMAGE = "sqlanvil-prd-test-protoc-gen-doc:absent";

async function imagePresent(): Promise<boolean> {
  const r = await run("docker", ["image", "inspect", IMAGE], { env: env() });
  return r.exitCode === 0;
}

async function removeImage() {
  await run("docker", ["image", "rm", "-f", IMAGE], { env: env() });
}

suite("release regenerate_docs image build", () => {});
