import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  Case,
  exists,
  expectContains,
  expectContainsNo,
  expectLines,
  expectLineStarting,
  IFiles,
  inCase,
  IResult,
  lines,
  read,
  runCli,
  settingsOnlyProject,
  snapshot,
  text,
} from "sa/tests/prd/cli/helpers";
import { failIfSeen, knownFailing } from "sa/tests/prd/cli/known_failing";

const NO_COLOR = { NO_COLOR: "1" };

const UNFORMATTED_SQLX = text("", 'config {   type:  "table"   }', "SELECT  1  as   test");
const UNFORMATTED_JS = text("var   x =  1");

const FORMAT_FILES: IFiles = {
  "definitions/unformatted.sqlx": UNFORMATTED_SQLX,
  "includes/u.js": UNFORMATTED_JS,
  "other/out.sqlx": UNFORMATTED_SQLX,
};

/** T-094.1's project. */
function formatProject(c: Case): string {
  return settingsOnlyProject(c, FORMAT_FILES);
}

/** Which of T-094.1's three files differ from what the project was made with. */
function changedFiles(P: string): string[] {
  return Object.keys(FORMAT_FILES).filter((name) => read(P, name) !== FORMAT_FILES[name]);
}

/** T-095.2's project: one formatted file with CRLF line endings. */
function formattedProject(c: Case): string {
  const formatted = ["config {", '  type: "table"', "}", "", "SELECT", "  1 AS test"];
  return settingsOnlyProject(c, {
    "definitions/formatted.sqlx": formatted.map((line) => `${line}\r\n`).join(""),
  });
}

const REFUSING = "Refusing to format file outside project directory";
const REFUSED_ON_STDOUT = "the refusal is on stdout, not on stderr";

/** E-037's symptom in T-096.1 and T-096.2. */
function refusedOnStdout(result: IResult): boolean {
  return result.stdout.includes(REFUSING) && !result.stderr.includes(REFUSING);
}

suite("cli: format", () => {
  test(
    "@prd T-094.1 format rewrites the .sqlx and .js files of definitions and includes",
    inCase(async (c) => {
      const all = formatProject(c);
      const allResult = await runCli(c, ["format", all]);
      expect(allResult.exitCode).to.equal(0);
      expect(changedFiles(all)).to.deep.equal(["definitions/unformatted.sqlx", "includes/u.js"]);

      const sqlxOnly = formatProject(c);
      const sqlxResult = await runCli(c, ["format", sqlxOnly, "--ignore-js-files"]);
      expect(sqlxResult.exitCode).to.equal(0);
      expect(changedFiles(sqlxOnly)).to.deep.equal(["definitions/unformatted.sqlx"]);
    }),
  );

  test(
    "@prd T-094.2 --actions names the files to format instead",
    inCase(async (c) => {
      const P = formatProject(c);
      const result = await runCli(c, ["format", P, "--actions", "other/*.sqlx"]);
      expect(result.exitCode).to.equal(0);
      expect(changedFiles(P)).to.deep.equal(["other/out.sqlx"]);
    }),
  );

  test(
    "@prd T-094.3 format lists the files it formatted",
    inCase(async (c) => {
      const result = await runCli(c, ["format", formatProject(c)], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "Successfully formatted:",
        "  definitions/unformatted.sqlx",
        "  includes/u.js",
      ]);
    }),
  );

  test(
    "@prd T-094.4 known-failing E-037 a file that cannot be formatted is reported on stderr",
    knownFailing(
      "E-037",
      inCase(async (c) => {
        const T = c.tempDir();
        const P = settingsOnlyProject(c, {}, path.join(T, "project"));
        const target = path.join(T, "missing-target.sqlx");
        fs.mkdirSync(path.join(P, "definitions"));
        fs.symlinkSync(target, path.join(P, "definitions/dangling.sqlx"));
        const result = await runCli(c, ["format", P], { env: NO_COLOR });
        const fileLine = "  definitions/dangling.sqlx: ENOENT";
        const holdsFileLine = (output: string) =>
          lines(output).some((line) => line.startsWith(fileLine));
        failIfSeen(
          holdsFileLine(result.stdout) && !holdsFileLine(result.stderr),
          "the failed file's line is on stdout, not on stderr",
        );
        expect(result.exitCode).to.equal(1);
        expectContains(
          result.stderr,
          "Errors encountered during formatting:",
          "1 file(s) failed to format.",
        );
        expectLineStarting(result.stderr, fileLine);
        expect(exists(target)).to.equal(false);
      }),
    ),
  );

  test(
    "@prd T-095.1 --check reports unformatted files and changes nothing",
    inCase(async (c) => {
      const P = formatProject(c);
      const filesBefore = snapshot(P);
      const result = await runCli(c, ["format", P, "--check"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "Files that need formatting:",
        "  definitions/unformatted.sqlx",
        "file(s) would be reformatted. Run the format command without --check to update.",
      );
      expect(snapshot(P)).to.deep.equal(filesBefore);
    }),
  );

  test(
    "@prd T-095.2 --check counts CRLF and LF line endings equal",
    inCase(async (c) => {
      const P = formattedProject(c);
      const filesBefore = snapshot(P);
      const result = await runCli(c, ["format", P, "--check"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(0);
      expectContains(result.stdout, "All files are formatted correctly!");
      expect(snapshot(P)).to.deep.equal(filesBefore);
    }),
  );

  test(
    "@prd T-095.3 known-failing E-042 --check lists the files that are already formatted",
    knownFailing(
      "E-042",
      inCase(async (c) => {
        const P = formattedProject(c);
        const filesBefore = snapshot(P);
        const result = await runCli(c, ["format", P, "--check"], { env: NO_COLOR });
        const stdout = lines(result.stdout);
        const heading = stdout.indexOf("Successfully formatted:");
        failIfSeen(
          heading >= 0 && stdout[heading + 1] === "  definitions/formatted.sqlx",
          "stdout lists the unchanged file under Successfully formatted:",
        );
        expect(result.exitCode).to.equal(0);
        expectLines(result.stdout, "Already formatted:", "  definitions/formatted.sqlx");
        expectContainsNo(result.stdout, "Successfully formatted:");
        expect(snapshot(P)).to.deep.equal(filesBefore);
      }),
    ),
  );

  test(
    "@prd T-096.1 known-failing E-037 a link to a file outside the project is refused",
    knownFailing(
      "E-037",
      inCase(async (c) => {
        const P = settingsOnlyProject(c);
        const external = path.join(c.tempDir(), "external.sqlx");
        const externalText = text('config {   type:  "table" }', "select   1");
        fs.writeFileSync(external, externalText);
        fs.mkdirSync(path.join(P, "definitions"));
        fs.symlinkSync(external, path.join(P, "definitions/linked.sqlx"));
        const write = await runCli(c, ["format", P], { env: NO_COLOR });
        const check = await runCli(c, ["format", P, "--check"], { env: NO_COLOR });
        failIfSeen(refusedOnStdout(write) || refusedOnStdout(check), REFUSED_ON_STDOUT);
        for (const result of [write, check]) {
          expect(result.exitCode).to.equal(1);
          expectContains(result.stderr, `${REFUSING}: "definitions/linked.sqlx"`);
        }
        expect(read(external)).to.equal(externalText);
      }),
    ),
  );

  test(
    "@prd T-096.2 known-failing E-037 --actions cannot reach a file outside the project",
    knownFailing(
      "E-037",
      inCase(async (c) => {
        const T = c.tempDir();
        const P = settingsOnlyProject(c, {}, path.join(T, "project"));
        const file = path.join(T, "beside", "q.js");
        const fileText = text("var   y =  2");
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, fileText);
        const result = await runCli(c, ["format", P, "--actions", "../beside/q.js"], {
          env: NO_COLOR,
        });
        failIfSeen(refusedOnStdout(result), REFUSED_ON_STDOUT);
        expect(result.exitCode).to.equal(1);
        expectContains(result.stderr, REFUSING);
        expect(read(file)).to.equal(fileText);
      }),
    ),
  );
});
