import * as path from "path";

import { markdownCell, paddedTable } from "sa/common/markdown_docs";
import {
  extractClassDoc,
  IClassDoc,
  IClassMethodDoc,
  IClassPropertyDoc,
} from "sa/tools/docs/ts_extractor";

export interface IApiReferenceSpec {
  // The page, by its name in the site's reference directory.
  page: string;
  // The class's source file, relative to the workspace root.
  sourcePath: string;
  className: string;
}

// The JS-API pages. An action class gets a page only when it is added here.
export const API_REFERENCE_SPECS: readonly IApiReferenceSpec[] = [
  { page: "session.md", sourcePath: "core/session.ts", className: "Session" },
  { page: "assertion.md", sourcePath: "core/actions/assertion.ts", className: "Assertion" },
  { page: "table.md", sourcePath: "core/actions/table.ts", className: "Table" },
  { page: "view.md", sourcePath: "core/actions/view.ts", className: "View" },
  {
    page: "incrementaltable.md",
    sourcePath: "core/actions/incremental_table.ts",
    className: "IncrementalTable",
  },
  { page: "operation.md", sourcePath: "core/actions/operation.ts", className: "Operation" },
  { page: "notebook.md", sourcePath: "core/actions/notebook.ts", className: "Notebook" },
  { page: "test.md", sourcePath: "core/actions/test.ts", className: "Test" },
  { page: "declaration.md", sourcePath: "core/actions/declaration.ts", className: "Declaration" },
  { page: "export.md", sourcePath: "core/actions/export.ts", className: "Export" },
  { page: "import.md", sourcePath: "core/actions/import.ts", className: "Import" },
];

// Links between class pages use the page's slug, as the site's reference pages always have.
const CLASS_PAGE_LINKS: Record<string, string> = Object.fromEntries(
  API_REFERENCE_SPECS.map((spec) => [spec.className, path.basename(spec.page, ".md")]),
);

// Generates the body of a JS-API page from its TypeScript class definition.
export function generateApiReference(spec: IApiReferenceSpec, workspaceRoot: string): string {
  const doc = extractClassDoc(path.join(workspaceRoot, spec.sourcePath), spec.className);
  return renderApiReference(doc, spec.sourcePath);
}

export function renderApiReference(doc: IClassDoc, sourcePath: string): string {
  const lines: string[] = [
    `# Class: ${doc.name}`,
    "",
    `<!-- Generated from ${sourcePath} by \`bazel run //docs:update_reference\`. Do not edit. -->`,
    "",
  ];

  if (doc.descriptionMarkdown) {
    lines.push(doc.descriptionMarkdown, "");
  }

  lines.push(...renderIndex(doc));

  if (doc.properties.length > 0) {
    lines.push("## Properties", "");
    doc.properties.forEach((property, index) => {
      if (index > 0) {
        lines.push("___", "");
      }
      lines.push(...renderProperty(property));
    });
  }

  if (doc.methods.length > 0) {
    lines.push("## Methods", "");
    doc.methods.forEach((method, index) => {
      if (index > 0) {
        lines.push("___", "");
      }
      lines.push(...renderMethod(method));
    });
  }

  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function renderIndex(doc: IClassDoc): string[] {
  if (doc.properties.length === 0 && doc.methods.length === 0) {
    return [];
  }
  const lines: string[] = ["## Index", ""];
  if (doc.properties.length > 0) {
    lines.push(
      "### Properties",
      "",
      ...doc.properties.map(({ name }) => `* [${name}](#${memberAnchor(name)})`),
      "",
    );
  }
  if (doc.methods.length > 0) {
    lines.push(
      "### Methods",
      "",
      ...doc.methods.map(({ name }) => `* [${name}](#${memberAnchor(name)})`),
      "",
    );
  }
  return lines;
}

function renderProperty(property: IClassPropertyDoc): string[] {
  const lines: string[] = [
    `### ${property.name}`,
    "",
    `• **${property.name}**: ${formatTypeMarkdown(property.type)}`,
    "",
  ];
  lines.push(...renderMemberBody(property));
  return lines;
}

function renderMethod(method: IClassMethodDoc): string[] {
  const paramsSignature = method.parameters
    .map((param) => `\`${param.name}${param.optional ? "?" : ""}\`: ${formatTypeText(param.type)}`)
    .join(", ");
  const lines: string[] = [
    `### ${method.name}`,
    "",
    `▸ **${method.name}**(${paramsSignature}): ${formatTypeMarkdown(method.returnType)}`,
    "",
  ];
  lines.push(...renderMemberBody(method));

  if (method.parameters.length > 0) {
    const rows = method.parameters.map((param) => [
      `\`${param.name}${param.optional ? "?" : ""}\``,
      markdownCell(formatTypeCell(param.type)),
    ]);
    lines.push("**Parameters:**", "", ...paddedTable(["Name", "Type"], rows), "");
  }

  lines.push(`**Returns:** ${formatTypeMarkdown(method.returnType)}`, "");
  return lines;
}

function renderMemberBody(member: {
  descriptionMarkdown: string;
  deprecatedMarkdown: string[];
  seeMarkdown: string[];
}): string[] {
  const lines: string[] = [];
  for (const text of member.deprecatedMarkdown) {
    lines.push(`**\`deprecated\`** ${text}`, "");
  }
  if (member.descriptionMarkdown) {
    lines.push(member.descriptionMarkdown, "");
  }
  for (const text of member.seeMarkdown) {
    lines.push(`**\`see\`** ${text}`, "");
  }
  return lines;
}

// Formats a type for inline prose (signature / Returns), linking known API class names.
function formatTypeMarkdown(type: string): string {
  const linked = linkKnownClasses(type);
  return linked !== type ? linked : `\`${type}\``;
}

// Formats a type inside a signature parameter list without breaking HTML or markdown.
function formatTypeText(type: string): string {
  return `\`${type}\``;
}

// Formats a type for a GFM table cell. Types containing `|` use `<code>...</code>` with HTML
// entities so nested generic unions stay in one unbroken code span without breaking table columns.
function formatTypeCell(type: string): string {
  if (!type.includes("|")) {
    return `\`${type}\``;
  }
  const escaped = type
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;");
  return `<code>${escaped}</code>`;
}

function linkKnownClasses(type: string): string {
  const parts = type.split(/(\s*\|\s*)/);
  let changed = false;
  const rendered = parts.map((part) => {
    if (/^\s*\|\s*$/.test(part)) {
      return " | ";
    }
    const target = CLASS_PAGE_LINKS[part.trim()];
    if (target) {
      changed = true;
      return `[${part.trim()}](${target})`;
    }
    return `\`${part.trim()}\``;
  });
  return changed ? rendered.join("") : type;
}

function memberAnchor(name: string): string {
  return name.toLowerCase();
}
