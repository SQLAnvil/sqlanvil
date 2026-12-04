// Helpers that render GitHub-Flavored Markdown (GFM) tables and markdown taken from source
// comments, for the generated reference pages (upstream #2523). Upstream refuses a comment that
// these would change; here they escape it, so that the comments in protos/ render as written.

// Markdown written for a table cell is used as is, except that line breaks become spaces and an
// unescaped `|`, which would end the cell, is escaped (GFM honours `\|` in code spans too).
export function markdownCell(markdown: string): string {
  return markdown
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/\\?\|/g, (match) => (match === "|" ? "\\|" : match));
}

// Markdown written in a source comment is used as is, except that an HTML-like tag outside a code
// span (e.g. "<job-prefix>"), which a markdown renderer would drop, is escaped so it is shown.
export function escapeInlineHtml(markdown: string): string {
  return markdown
    .split(/(`[^`]*`)/)
    .map((part, index) =>
      // split() with a capturing group puts the code spans at odd indexes.
      index % 2 === 1
        ? part
        : part.replace(/<(\/?[A-Za-z][A-Za-z0-9-]*(\s[^<>]*)?\/?)>/g, "&lt;$1&gt;"),
    )
    .join("");
}

export function tableRow(cells: string[]): string {
  return `| ${cells.join(" | ")} |`;
}

// Renders a GFM table whose columns are padded to the width of their widest cell, so that the
// markdown source reads as a table too. Cells must already be valid cell markdown (see
// markdownCell()).
export function paddedTable(headers: string[], rows: string[][]): string[] {
  rows.forEach((row) => {
    if (row.length !== headers.length) {
      throw new Error(
        `Table row has ${row.length} cells, expected ${headers.length}: ${JSON.stringify(row)}`,
      );
    }
  });
  const widths = headers.map((header, column) =>
    Math.max(header.length, 3, ...rows.map((row) => row[column].length)),
  );
  const padded = (cells: string[]) => tableRow(cells.map((cell, i) => cell.padEnd(widths[i])));
  return [padded(headers), tableRow(widths.map((width) => "-".repeat(width))), ...rows.map(padded)];
}
