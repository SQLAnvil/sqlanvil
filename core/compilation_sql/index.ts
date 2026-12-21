import { sqlanvil } from "sa/protos/ts";

/**
 * Returns `path` (for example `project.dataset.table`) as a GoogleSQL (BigQuery) quoted identifier.
 *
 * Backslashes and backticks are escaped so that a name cannot end the identifier early, and line
 * breaks are escaped because a quoted identifier cannot span lines. Valid BigQuery names contain
 * none of these characters, so their identifiers are unchanged.
 *
 * @internal
 */
export function quoteIdentifierPath(path: string): string {
  const escapedPath = path
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
  return `\`${escapedPath}\``;
}

/**
 * Returns `part` as a Postgres/Supabase quoted identifier: embedded double quotes are doubled. A
 * missing part prints as `undefined`, as it did before the escaping and as BigQuery's does.
 */
export function quotePostgresIdentifier(part: string): string {
  return `"${String(part).replace(/"/g, '""')}"`;
}

/**
 * Returns `part` as a MySQL/MariaDB quoted identifier: embedded backticks are doubled. A missing
 * part prints as `undefined`, as it did before the escaping and as BigQuery's does.
 */
export function quoteMysqlIdentifier(part: string): string {
  return `\`${String(part).replace(/`/g, "``")}\``;
}

const IDENTIFIER = "(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_]*)";
// A column, or a field of a struct column, such as `info.id` or `` `info`.`id` ``. Captures the
// last part.
const COLUMN_PATH_REGEX = new RegExp(`^(?:${IDENTIFIER}\\s*\\.\\s*)*(${IDENTIFIER})$`);

/** The name BigQuery gives a selected column path: its last part, without backticks. */
function columnPathName(key: string): string | undefined {
  const match = key.trim().match(COLUMN_PATH_REGEX);
  return match ? match[1].replace(/^`(.*)`$/, "$1") : undefined;
}

export class CompilationSql {
  constructor(
    private readonly project: sqlanvil.IProjectConfig,
    private readonly sqlanvilCoreVersion: string,
  ) {}

  private get warehouse(): string {
    return (this.project.warehouse || "bigquery").toLowerCase();
  }

  public resolveTarget(target: sqlanvil.ITarget) {
    const database = target.database || this.project.defaultDatabase;
    const schema = target.schema || this.project.defaultSchema;
    const name = target.name;

    if (this.warehouse === "postgres" || this.warehouse === "supabase") {
      // Postgres/Supabase standard double-quoting dialect: "schema"."name" or "database"."schema"."name"
      return (database ? [database, schema, name] : [schema, name])
        .map(quotePostgresIdentifier)
        .join(".");
    }

    if (this.warehouse === "mysql") {
      // MySQL/MariaDB backtick dialect. MySQL has no catalog level, so the schema
      // is the database: `schema`.`name`. Any `database` is ignored.
      return `${quoteMysqlIdentifier(schema)}.${quoteMysqlIdentifier(name)}`;
    }

    // Default to BigQuery backtick dialect: `database.schema.name`
    return quoteIdentifierPath(database ? `${database}.${schema}.${name}` : `${schema}.${name}`);
  }

  public sqlString(stringContents: string) {
    if (this.warehouse === "postgres" || this.warehouse === "supabase") {
      // Postgres/ANSI SQL standard single quote escaping (doubling up single quotes)
      return `'${stringContents.replace(/'/g, "''")}'`;
    }
    // BigQuery and MySQL/MariaDB both treat backslash as an escape char by default,
    // so escape backslashes then single quotes. Newlines/carriage-returns must also
    // be escaped: BigQuery single-quoted string literals cannot span multiple lines,
    // so a raw newline becomes the two-char \n escape (which parses back to a newline,
    // keeping the literal single-line). Backslash escaping runs first so the escape
    // sequences introduced here are not themselves doubled.
    return `'${stringContents
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")}'`;
  }

  public indexAssertion(dataset: string, indexCols: string[]) {
    const quoteCol = (col: string) => {
      if (this.warehouse === "postgres" || this.warehouse === "supabase") {
        // Double quote columns to handle case sensitivity and reserved SQL keywords
        return `"${col.replace(/"/g, '""')}"`;
      }
      if (this.warehouse === "mysql") {
        // MySQL/MariaDB backtick-quote columns; escape embedded backticks by doubling.
        return `\`${col.replace(/`/g, "``")}\``;
      }
      return col;
    };
    const quotedCols = indexCols.map(quoteCol);
    let selectedColumns = quotedCols.join(", ");
    let groupBy = selectedColumns;
    // The name each key gets as a column of the assertion's view. On BigQuery a key can be a
    // struct field path (`info.id` is named `id`); elsewhere each key is quoted as one column.
    // BigQuery and MySQL compare column names case-insensitively, Postgres quoted ones exactly.
    const isPostgres = this.warehouse === "postgres" || this.warehouse === "supabase";
    const names = indexCols.map((key) =>
      isPostgres || this.warehouse === "mysql" ? key : columnPathName(key),
    );
    if (names.every((name) => name !== undefined)) {
      const normalize = (name: string) => (isPostgres ? name : name.toLowerCase());
      // Collect every name before choosing aliases, so an alias can't take a later key's name.
      const usedNames = new Set<string>(["index_row_count"]);
      const clashes: boolean[] = [];
      for (const name of names) {
        clashes.push(usedNames.has(normalize(name)));
        usedNames.add(normalize(name));
      }
      if (clashes.some(Boolean)) {
        // The view can't have two columns with the same name, so alias the later of each clashing
        // pair (upstream #2605). Group by position, since `GROUP BY index_row_count` would refer to
        // the count.
        selectedColumns = quotedCols
          .map((col, i) => {
            if (!clashes[i]) {
              return col;
            }
            let n = i + 1;
            while (usedNames.has(`unique_key_${n}`)) {
              n++;
            }
            usedNames.add(`unique_key_${n}`);
            return `${col} AS unique_key_${n}`;
          })
          .join(", ");
        groupBy = indexCols.map((_, i) => i + 1).join(", ");
      }
    }
    return `
SELECT
  *
FROM (
  SELECT
    ${selectedColumns},
    COUNT(1) AS index_row_count
  FROM ${dataset}
  GROUP BY ${groupBy}
  ) AS data
WHERE index_row_count > 1
`;
  }

  public rowConditionsAssertion(dataset: string, rowConditions: string[]) {
    return rowConditions
      .map((rowCondition: string) => {
        // A condition ending in a line comment ("--" everywhere, "#" on BigQuery and MySQL) would
        // comment out a closing parenthesis on the same line, so close on a new line when the
        // condition has one or spans lines (upstream #2424). On Postgres "#" is an operator, and
        // the extra line break is harmless.
        const closingParenthesis = /\n|--|#/.test(rowCondition) ? "\n)" : ")";
        return `
SELECT
  ${this.sqlString(rowCondition)} AS failing_row_condition,
  *
FROM ${dataset}
WHERE NOT (${rowCondition}${closingParenthesis}
`;
      })
      .join(`UNION ALL`);
  }
}
