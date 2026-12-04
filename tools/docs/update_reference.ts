import * as fs from "fs";
import * as path from "path";

import {
  pageContent,
  REFERENCE_PAGES,
  SITE_REFERENCE_DIR,
  UPDATE_REFERENCE_COMMAND,
} from "sa/tools/docs/reference_pages";

// Regenerates the reference pages of sqlanvil-com (the JS-API class pages and configs.md) from
// core/session.ts, core/actions/*.ts and protos/*.proto. Each page's front matter is kept.
// Usage: bazel run //docs:update_reference
// The site is ../sqlanvil-com beside the repository, or COM_REPO (relative to the directory
// `bazel run` was started from).
const workspaceDir = process.env.BUILD_WORKSPACE_DIRECTORY;
if (!workspaceDir) {
  process.stderr.write(`This script must be run with: ${UPDATE_REFERENCE_COMMAND}\n`);
  process.exit(1);
}

const comRepo = process.env.COM_REPO;
const site = comRepo
  ? path.resolve(process.env.BUILD_WORKING_DIRECTORY || "", comRepo)
  : path.resolve(workspaceDir, "..", "sqlanvil-com");
const referenceDir = path.join(site, SITE_REFERENCE_DIR);
if (!fs.existsSync(referenceDir) || !fs.statSync(referenceDir).isDirectory()) {
  process.stderr.write(
    `ERROR: ${referenceDir} not found. Clone the site repo: ` +
      `git clone git@github.com:SQLAnvil/sqlanvil-com.git ${site}\n`,
  );
  process.exit(1);
}

// Every body is generated before any page is written, so a source that fails to generate leaves
// the site as it was.
const bodies = REFERENCE_PAGES.map((page) => ({
  pagePath: path.join(referenceDir, page.page),
  body: page.generate(workspaceDir),
}));

for (const { pagePath, body } of bodies) {
  const currentContent = fs.existsSync(pagePath) ? fs.readFileSync(pagePath, "utf8") : undefined;
  const content = pageContent(currentContent, body);
  if (currentContent === content) {
    // Not written, to avoid touching the file's mtime (and triggering watchers or rebuilds).
    process.stdout.write(`${pagePath} is already up to date.\n`);
    continue;
  }
  fs.writeFileSync(pagePath, content);
  process.stdout.write(`Updated ${pagePath}\n`);
}
