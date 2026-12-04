// FR-041 AC-041.4 (test-cases/release.yaml T-041.4).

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

/**
 * Adds an @hidden tag to the doc comment of `export class Notebook` in the given file, keeping the
 * file (so the code still compiles). When the class has a doc comment, the tag goes on its own line
 * before the comment's closing; when it has none, a doc comment holding only the tag is put in
 * front of the declaration.
 */
function hideNotebookClass(file: string) {
  const text = fs.readFileSync(file, "utf8");
  const decl = /^([ \t]*)export class Notebook\b/gm;
  const matches: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = decl.exec(text)) !== null) {
    matches.push(m);
  }
  if (matches.length !== 1) {
    throw new Error(`expected one 'export class Notebook' in ${file}, found ${matches.length}`);
  }
  const at = matches[0].index;
  const indent = matches[0][1];
  const before = text.substring(0, at);
  const trimmed = before.replace(/\s+$/, "");
  let out: string;
  if (trimmed.endsWith("*/")) {
    const open = trimmed.lastIndexOf("/*");
    if (open >= 0 && trimmed.substring(open, open + 3) === "/**") {
      const close = trimmed.length - 2;
      out =
        trimmed.substring(0, close).replace(/[ \t]*$/, "") +
        `\n${indent} * @hidden\n${indent} */` +
        before.substring(trimmed.length) +
        text.substring(at);
    } else {
      out = before + `${indent}/** @hidden */\n` + text.substring(at);
    }
  } else {
    out = before + `${indent}/** @hidden */\n` + text.substring(at);
  }
  fs.writeFileSync(file, out);
}

suite("release regenerate_docs missing page", () => {});
