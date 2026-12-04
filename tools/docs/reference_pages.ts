import * as path from "path";

import { API_REFERENCE_SPECS, generateApiReference } from "sa/tools/docs/api_reference_generator";
import {
  CONFIGS_REFERENCE_PAGE,
  generateConfigsReference,
} from "sa/tools/docs/configs_reference_generator";

export const UPDATE_REFERENCE_COMMAND = "bazel run //docs:update_reference";

// The site's reference directory, relative to the sqlanvil-com checkout.
export const SITE_REFERENCE_DIR = path.join("src", "content", "docs", "docs", "reference");

export interface IReferencePage {
  // The page, by its name in the site's reference directory.
  page: string;
  // Generates the body of the page from its sources in the given workspace.
  generate: (workspaceRoot: string) => string;
}

// The reference pages that update_reference generates.
export const REFERENCE_PAGES: IReferencePage[] = [
  ...API_REFERENCE_SPECS.map((spec) => ({
    page: spec.page,
    generate: (workspaceRoot: string) => generateApiReference(spec, workspaceRoot),
  })),
  {
    page: CONFIGS_REFERENCE_PAGE,
    generate: (workspaceRoot: string) =>
      generateConfigsReference(path.join(workspaceRoot, "protos")),
  },
];

// The content of a page: when the page exists and its first line is `---`, its lines up to and
// including the next `---` line, one empty line and the body; otherwise the body alone.
export function pageContent(currentContent: string | undefined, body: string): string {
  if (currentContent === undefined) {
    return body;
  }
  const lines = currentContent.split("\n");
  if (lines[0] !== "---") {
    return body;
  }
  const closing = lines.indexOf("---", 1);
  // A front matter that is never closed is kept whole, as scripts/regenerate_docs kept it.
  const frontMatter =
    closing !== -1
      ? lines.slice(0, closing + 1)
      : lines.slice(0, lines[lines.length - 1] === "" ? -1 : lines.length);
  return `${frontMatter.join("\n")}\n\n${body}`;
}
