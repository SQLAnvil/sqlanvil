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
    const commaSeparatedColumns = indexCols.map(quoteCol).join(", ");
    return `
SELECT
  *
FROM (
  SELECT
    ${commaSeparatedColumns},
    COUNT(1) AS index_row_count
  FROM ${dataset}
  GROUP BY ${commaSeparatedColumns}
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
