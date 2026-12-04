// FR-041 AC-041.1 (test-cases/release.yaml T-041.1).

import { expect } from "chai";
import { DOCS_TIMEOUT_MILLIS, makeDocsRepo, PAGES, regenerate, withTemp } from "./docs_helpers";
import * as fs from "fs";
import * as path from "path";

import { suite, test } from "sa/testing";

suite("release regenerate_docs pages", () => {});
