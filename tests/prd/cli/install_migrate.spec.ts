import { expect } from "chai";
import * as path from "path";

import { suite, test } from "sa/testing";
import {
  Case,
  exists,
  expectContains,
  expectLastLines,
  expectLineMatching,
  expectLines,
  expectLineStarting,
  inCase,
  lines,
  npmEnv,
  runCli,
  settingsOnlyProject,
  snapshot,
  sqlanvilVersion,
  text,
  writeFiles,
} from "sa/tests/prd/cli/helpers";

const NO_COLOR = { NO_COLOR: "1" };

/** T-090.1's Dataform project S, and O, a path that does not exist. */
function dataformProject(c: Case): { O: string; S: string } {
  const T = c.tempDir();
  const S = path.join(T, "source");
  writeFiles(S, {
    "definitions/a.sqlx": text('config { type: "table" }', "SELECT 1 AS id"),
    "workflow_settings.yaml": text("defaultProject: my-gcp-project", "defaultDataset: dataform"),
  });
  return { O: path.join(T, "converted"), S };
}

suite("cli: install, migrate-dataform and migrate-fix", () => {
  test(
    "@prd T-093.1 install installs the package.json dependencies",
    inCase(async (c) => {
      const P = settingsOnlyProject(c, { "package.json": '{"dependencies":{}}' });
      const result = await runCli(c, ["install", P], {
        env: { ...npmEnv(c.tempDir()), ...NO_COLOR },
      });
      expect(result.exitCode).to.equal(0);
      expect(lines(result.stdout)).to.deep.equal([
        "Installing NPM dependencies...",
        "",
        "Project dependencies successfully installed.",
      ]);
    }),
  );

  test(
    "@prd T-093.2 install is refused when workflow_settings.yaml pins the core version",
    inCase(async (c) => {
      const P = settingsOnlyProject(c, {
        "workflow_settings.yaml": text(
          "warehouse: postgres",
          "defaultDataset: analytics",
          `sqlanvilCoreVersion: ${sqlanvilVersion()}`,
        ),
      });
      const result = await runCli(c, ["install", P], {
        env: { ...npmEnv(c.tempDir()), ...NO_COLOR },
      });
      expect(result.exitCode).to.equal(1);
      expect(lines(result.stdout)).to.deep.equal(["Installing NPM dependencies...", ""]);
      expectContains(
        result.stderr,
        "No installation is needed when using workflow_settings.yaml, as packages are installed at runtime.",
      );
      expect(exists(P, "node_modules")).to.equal(false);
    }),
  );

  test(
    "@prd T-098.1 migrate-dataform converts and leaves the source alone",
    inCase(async (c) => {
      const { O, S } = dataformProject(c);
      const sourceBefore = snapshot(S);
      const result = await runCli(
        c,
        ["migrate-dataform", S, O, "--target-warehouse", "bigquery"],
        { env: NO_COLOR },
      );
      expect(result.exitCode).to.equal(0);
      expectLineStarting(result.stdout, "Converted ");
      expectLastLines(
        result.stdout,
        `Report: ${O}/migration-report.md`,
        `Next: sqlanvil compile ${O}`,
      );
      expect(snapshot(S)).to.deep.equal(sourceBefore);
      expect(exists(O, "migration-report.md")).to.equal(true);
    }),
  );

  test(
    "@prd T-098.2 migrate-dataform refuses mysql as a target",
    inCase(async (c) => {
      const { O, S } = dataformProject(c);
      const result = await runCli(c, ["migrate-dataform", S, O, "--target-warehouse", "mysql"]);
      expect(result.exitCode).to.equal(1);
      expectContains(result.stderr, 'Given: "mysql"');
      expect(exists(O)).to.equal(false);
    }),
  );

  test(
    "@prd T-099.1 migrate-fix with nothing to fix",
    inCase(async (c) => {
      const P = settingsOnlyProject(c);
      const filesBefore = snapshot(P);
      const dry = await runCli(c, ["migrate-fix", P, "--dry-run"], { env: NO_COLOR });
      const write = await runCli(c, ["migrate-fix", P], { env: NO_COLOR });
      expect(dry.exitCode).to.equal(0);
      expect(write.exitCode).to.equal(0);
      expectLines(
        dry.stdout,
        "would rewrite 0 star-except site(s) and 0 GROUP BY ALL clause(s) across 0 file(s).",
      );
      expectLines(
        write.stdout,
        "rewrote 0 star-except site(s) and 0 GROUP BY ALL clause(s) across 0 file(s).",
      );
      expect(snapshot(P)).to.deep.equal(filesBefore);
    }),
  );

  test(
    "@prd T-099.2 migrate-fix reports the sites it cannot resolve",
    inCase(async (c) => {
      const P = settingsOnlyProject(c, {
        "definitions/m.sqlx": text(
          'config { type: "table" }',
          'SELECT * EXCEPT (id) FROM ${ref("no_such_declaration")}',
        ),
      });
      const filesBefore = snapshot(P);
      const result = await runCli(c, ["migrate-fix", P, "--dry-run"], { env: NO_COLOR });
      expect(result.exitCode).to.equal(1);
      expectLineMatching(
        result.stderr,
        /^\d+ site\(s\) need a look:$/,
        /^ {2}definitions\/m\.sqlx:\d+ — .+/,
      );
      expect(snapshot(P)).to.deep.equal(filesBefore);
    }),
  );
});
