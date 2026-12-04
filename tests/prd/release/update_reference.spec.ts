// Release area: update_reference (the js_binary //tools/docs:update_reference) regenerating the
// reference pages into a sqlanvil-com checkout (FR-041; test-cases/release.yaml T-041.1 to
// T-041.3, T-041.6 to T-041.8). It reads the core/ and protos/ sources of the workspace root W and
// needs no Docker, no network and no build output.

import { expect } from "chai";
import * as fs from "fs";
import { allPaths, fileLines, withTemp, writeFile } from "./helpers";
import * as path from "path";
import { UPDATE_REFERENCE_TIMEOUT_MILLIS, updateReference, workspace } from "./update_reference_helpers";

import { suite, test } from "sa/testing";

// The twelve pages of AC-041.1, in its order.
const PAGES = [
  "session.md",
  "assertion.md",
  "table.md",
  "view.md",
  "incrementaltable.md",
  "operation.md",
  "notebook.md",
  "test.md",
  "declaration.md",
  "export.md",
  "import.md",
  "configs.md",
];

// The (page, class, source) triples of AC-041.7.
const JS_API_PAGES: Array<[string, string, string]> = [
  ["session.md", "Session", "core/session.ts"],
  ["assertion.md", "Assertion", "core/actions/assertion.ts"],
  ["table.md", "Table", "core/actions/table.ts"],
  ["view.md", "View", "core/actions/view.ts"],
  ["incrementaltable.md", "IncrementalTable", "core/actions/incremental_table.ts"],
  ["operation.md", "Operation", "core/actions/operation.ts"],
  ["notebook.md", "Notebook", "core/actions/notebook.ts"],
  ["test.md", "Test", "core/actions/test.ts"],
  ["declaration.md", "Declaration", "core/actions/declaration.ts"],
  ["export.md", "Export", "core/actions/export.ts"],
  ["import.md", "Import", "core/actions/import.ts"],
];

interface Site {
  site: string;
  reference: string;
}

/** T/site with T/site/src/content/docs/docs/reference/ made, empty. */
function makeSite(T: string): Site {
  const site = path.join(T, "site");
  const reference = path.join(site, "src", "content", "docs", "docs", "reference");
  fs.mkdirSync(reference, { recursive: true });
  return { site, reference };
}

/** UPDATE_REFERENCE with BUILD_WORKSPACE_DIRECTORY W, BUILD_WORKING_DIRECTORY T and COM_REPO T/site. */
function updateInto(T: string, site: Site) {
  return updateReference({
    BUILD_WORKSPACE_DIRECTORY: workspace(),
    BUILD_WORKING_DIRECTORY: T,
    COM_REPO: site.site,
  });
}

function pageLines(site: Site, page: string): string[] {
  return fileLines(fs.readFileSync(path.join(site.reference, page), "utf8"));
}

suite("release update_reference pages", () => {
  test(
    "@prd T-041.1 update_reference writes the twelve reference pages and names each",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = makeSite(T);
        const r = await updateInto(T, site);
        expect(r.exitCode, `exit code (${r.stderr})`).equals(0);
        const out = fileLines(r.stdout);
        for (const page of PAGES) {
          expect(out, `stdout line for ${page}`).to.include(`Updated ${path.join(site.reference, page)}`);
        }
        expect(allPaths(site.reference), "the reference directory holds exactly the 12 pages").deep.equals(
          [...PAGES].sort(),
        );
        for (const page of PAGES) {
          const st = fs.lstatSync(path.join(site.reference, page));
          expect(st.isFile(), `${page} is a file`).equals(true);
          expect(st.size, `${page} is non-empty`).to.be.greaterThan(0);
        }
      });
    },
  );

  test(
    "@prd T-041.2 a page's front matter is kept and the body replaced",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = makeSite(T);
        const table = path.join(site.reference, "table.md");
        writeFile(table, ["---", 'title: "Table"', "---", "", "OLD BODY"].join("\n") + "\n");
        const r = await updateInto(T, site);
        expect(r.exitCode, `exit code (${r.stderr})`).equals(0);
        expect(fileLines(r.stdout), "stdout_line").to.include(`Updated ${table}`);
        const text = fs.readFileSync(table, "utf8");
        const lines = fileLines(text);
        expect(lines.slice(0, 3), "table.md lines 1 to 3").deep.equals(["---", 'title: "Table"', "---"]);
        expect(lines[3], "table.md line 4").equals("");
        expect(lines[4], "table.md line 5").equals("# Class: Table");
        expect(text, "table.md does not contain 'OLD BODY'").not.to.include("OLD BODY");
      });
    },
  );

  test(
    "@prd T-041.3 a page without front matter, or absent, is replaced whole",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = makeSite(T);
        const session = path.join(site.reference, "session.md");
        const view = path.join(site.reference, "view.md");
        writeFile(session, "OLD SESSION\n");
        expect(fs.existsSync(view), "view.md is absent before").equals(false);
        const r = await updateInto(T, site);
        expect(r.exitCode, `exit code (${r.stderr})`).equals(0);
        const sessionText = fs.readFileSync(session, "utf8");
        expect(sessionText, "session.md does not contain 'OLD SESSION'").not.to.include("OLD SESSION");
        expect(fileLines(sessionText)[0], "session.md first line").equals("# Class: Session");
        expect(fs.existsSync(view), "view.md exists").equals(true);
        expect(pageLines(site, "view.md")[0], "view.md first line").equals("# Class: View");
      });
    },
  );

  test(
    "@prd T-041.6 a page that already holds the generated text is left as it is, its mtime included",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      // The runs share T (the case's shared_state).
      await withTemp(async (T) => {
        const site = makeSite(T);
        const first = await updateInto(T, site);
        expect(first.exitCode, `first: exit code (${first.stderr})`).equals(0);

        const when = new Date("2020-01-01T00:00:00Z");
        const after = new Map<string, Buffer>();
        for (const page of PAGES) {
          const file = path.join(site.reference, page);
          after.set(page, fs.readFileSync(file));
          fs.utimesSync(file, when, when);
        }

        const second = await updateInto(T, site);
        expect(second.exitCode, `second: exit code (${second.stderr})`).equals(0);
        const out = fileLines(second.stdout);
        for (const page of PAGES) {
          expect(out, `second: stdout line for ${page}`).to.include(
            `${path.join(site.reference, page)} is already up to date.`,
          );
        }
        expect(
          out.filter((line) => line.includes("Updated ")),
          "second: no stdout line holds 'Updated '",
        ).deep.equals([]);

        for (const page of PAGES) {
          const file = path.join(site.reference, page);
          expect(fs.statSync(file).mtime.getTime(), `${page} modification time`).equals(when.getTime());
          expect(Buffer.compare(fs.readFileSync(file), after.get(page)), `${page} content unchanged`).equals(0);
        }
      });
    },
  );

  test(
    "@prd T-041.7 each JS-API page starts with its class heading and the generated-from comment",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = makeSite(T);
        const r = await updateInto(T, site);
        expect(r.exitCode, `exit code (${r.stderr})`).equals(0);
        for (const [page, cls, source] of JS_API_PAGES) {
          expect(pageLines(site, page).slice(0, 3), `${page} lines 1 to 3`).deep.equals([
            `# Class: ${cls}`,
            "",
            `<!-- Generated from ${source} by \`bazel run //docs:update_reference\`. Do not edit. -->`,
          ]);
        }
      });
    },
  );

  test(
    "@prd T-041.8 configs.md starts with the protocol heading and the generated-from comment",
    { timeout: UPDATE_REFERENCE_TIMEOUT_MILLIS },
    async () => {
      await withTemp(async (T) => {
        const site = makeSite(T);
        const r = await updateInto(T, site);
        expect(r.exitCode, `exit code (${r.stderr})`).equals(0);
        expect(pageLines(site, "configs.md").slice(0, 3), "configs.md lines 1 to 3").deep.equals([
          "# Protocol Documentation",
          "",
          "<!-- Generated from protos/*.proto by `bazel run //docs:update_reference`. Do not edit. -->",
        ]);
      });
    },
  );
});
