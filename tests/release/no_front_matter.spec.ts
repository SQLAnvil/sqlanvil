// FR-041 AC-041.3 (test-cases/release.yaml T-041.3).

import { expect } from "chai";
import {
  DOCS_TIMEOUT_MILLIS,
  fileLines,
  makeDocsRepo,
  regenerate,
  withTemp,
  writeFile,
} from "./docs_helpers";
import * as fs from "fs";
import * as path from "path";

import { suite, test } from "sa/testing";

suite("release regenerate_docs no front matter", () => {});
