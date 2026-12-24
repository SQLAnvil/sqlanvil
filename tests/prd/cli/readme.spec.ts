import { expect } from "chai";
import { execFile } from "child_process";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  Case,
  childEnv,
  expectContains,
  expectLines,
  finish,
  inCase,
  IResult,
  lines,
  read,
  runfilesRoot,
  text,
  workspaceRoot,
  writeFiles,
} from "sa/tests/prd/cli/helpers";
import { failIfSeen, knownFailing } from "sa/tests/prd/cli/known_failing";

const README = "cli/README.md";
const MIRROR = "sqlanvil-com/src/content/docs/docs/reference/cli.md";
const BEGIN_RUN_OPTIONS = "<!-- BEGIN GENERATED: options run -->";

/** Runs //cli:update_readme from the runfiles root, on the workspace given. */
async function updateReadme(
  c: Case,
  workspace: string | undefined,
  env: { [name: string]: string } = {},
): Promise<IResult> {
  const child = execFile(path.join(runfilesRoot(), "cli/update_readme_/update_readme"), [], {
    cwd: runfilesRoot(),
    env: childEnv({
      env: workspace === undefined ? env : { ...env, BUILD_WORKSPACE_DIRECTORY: workspace },
      envWithout: ["BAZEL_BINDIR", ...(workspace === undefined ? ["BUILD_WORKSPACE_DIRECTORY"] : [])],
    }),
    killSignal: "SIGKILL",
    timeout: 14000,
  });
  return await finish(c, c.track(child));
}

/** The text from the heading named to the next heading of the same or a higher level. */
function sectionOf(markdown: string, heading: string): string {
  const section: string[] = [];
  let level = 0;
  let fenced = false;
  for (const line of lines(markdown)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
    }
    const match = fenced ? null : /^(#+)\s+(.*?)\s*$/.exec(line);
    if (level > 0 && match && match[1].length <= level) {
      break;
    }
    if (level === 0 && match && match[2] === heading) {
      level = match[1].length;
    }
    if (level > 0) {
      section.push(line);
    }
  }
  return section.join("\n");
}

/** The lines after the line that closes the text's first HTML comment. */
function linesAfterFirstComment(markdown: string): string[] {
  const closes = markdown.indexOf("-->", markdown.indexOf("<!--"));
  return lines(markdown.slice(markdown.indexOf("\n", closes) + 1));
}

suite("cli: README and update_readme", () => {
  test(
    "@prd T-053.2 known-failing E-027 the README's Selecting actions section documents --filter",
    knownFailing(
      "E-027",
      inCase(async () => {
        const section = sectionOf(read(workspaceRoot(), README), "Selecting actions");
        failIfSeen(
          section !== "" && !section.includes("--filter"),
          "the Selecting actions section does not name --filter",
        );
        expectContains(section, "--filter");
      }),
    ),
  );

  test(
    "@prd T-100.1 update_readme refuses to run outside bazel run",
    inCase(async (c) => {
      const result = await updateReadme(c, undefined);
      expect(result.exitCode).to.equal(1);
      expectContains(
        result.stderr,
        "This script must be run with: bazel run //cli:update_readme",
      );
    }),
  );

  test(
    "@prd T-100.2 update_readme regenerates a stale block, then finds nothing to do",
    inCase(async (c) => {
      const w = path.join(c.tempDir(), "w");
      const current = read(workspaceRoot(), README);
      const stale = current.split("\n");
      const begin = stale.indexOf(BEGIN_RUN_OPTIONS);
      expect(begin, `${BEGIN_RUN_OPTIONS} is a line of ${README}`).to.be.at.least(0);
      stale[begin + 1] = "stale";
      writeFiles(w, { [README]: stale.join("\n") });

      const first = await updateReadme(c, w, { NO_COLOR: "1" });
      expect(first.exitCode).to.equal(0);
      expectLines(first.stdout, `Updated ${w}/cli/README.md: options run`);
      expect(read(w, README)).to.equal(current);

      const second = await updateReadme(c, w, { NO_COLOR: "1" });
      expect(second.exitCode).to.equal(0);
      expectLines(second.stdout, `${w}/cli/README.md is already up to date.`);
    }),
  );

  test(
    "@prd T-100.3 update_readme replaces the mirror's body, or says that it is missing",
    inCase(async (c) => {
      const current = read(workspaceRoot(), README);
      const T = c.tempDir();
      const header = ["---", "title: CLI", "---", "<!-- mirror header -->"];
      writeFiles(T, { [`w/${README}`]: current, [MIRROR]: text(...header, "old body") });
      const mirror = await updateReadme(c, path.join(T, "w"));
      expect(mirror.exitCode).to.equal(0);
      expect(lines(read(T, MIRROR))).to.deep.equal([...header, ...linesAfterFirstComment(current)]);

      const T2 = c.tempDir();
      writeFiles(T2, { [`w/${README}`]: current });
      const none = await updateReadme(c, path.join(T2, "w"));
      expect(none.exitCode).to.equal(0);
      expectContains(
        none.stderr,
        `${T2}/${MIRROR} not found; the sqlanvil.com mirror of cli/README.md was not updated. Copy the README body into sqlanvil-com src/content/docs/docs/reference/cli.md by hand.`,
      );
    }),
  );

  test(
    "@prd T-100.4 the committed README is up to date",
    inCase(async (c) => {
      const w = path.join(c.tempDir(), "w");
      const current = read(workspaceRoot(), README);
      writeFiles(w, { [README]: current });
      const result = await updateReadme(c, w, { NO_COLOR: "1" });
      expect(result.exitCode).to.equal(0);
      expectLines(result.stdout, `${w}/cli/README.md is already up to date.`);
      expect(read(w, README)).to.equal(current);
    }),
  );
});
