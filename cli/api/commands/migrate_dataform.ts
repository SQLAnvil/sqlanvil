import * as fs from "fs";
import { dump as dumpYaml } from "js-yaml";
import * as path from "path";

import { agentsMdContents, claudeMdBridgeContents } from "sa/cli/api/commands/agents_md";
import { detectResidue, RESIDUE_CLASSES, ResidueSite } from "sa/cli/api/commands/bigquery_residue";
import {
  interpolationSpans,
  isWord,
  jsCommentSpans,
  jsTemplateSql,
  significant,
  tokenize,
} from "sa/cli/api/commands/sql_lex";
import {
  chooseStrategies,
  findStructArrays,
  suggestedSql,
} from "sa/cli/api/commands/struct_arrays";
import { version as sqlanvilVersion } from "sa/core/version";
import { loadYaml } from "sa/core/yaml";

/**
 * `sqlanvil migrate-dataform <srcDir> --out <dir>` — the OSS converter core of the migration
 * wizard (spec: new-project wizard §3): a pure directory→directory transform. A Dataform/
 * BigQuery project goes in; a sqlanvil-on-Postgres project plus a machine-readable migration
 * report come out.
 *
 * HARD GUARANTEE: the source directory is READ-ONLY. Every write goes through `writeOut`,
 * which refuses any path outside the output directory; the source is only ever read.
 *
 * Honest conversion policy (flag, don't guess):
 *   - Config/structure conversion is mechanical (workflow settings, declaration rewrites,
 *     bigquery-block neutralization).
 *   - SQL gets best-effort LEXICAL rewrites only where they're safe (SAFE_CAST → CAST,
 *     CURRENT_DATE() → CURRENT_DATE, `ident` → "ident", dataform.projectConfig →
 *     sqlanvil.projectConfig); everything else becomes an inline `SQLANVIL-MIGRATE:` marker +
 *     a report entry. `sqlanvil validate` is the completion loop.
 *   - Classification is by ACTION TYPE: `type: "declaration"` schemas are SOURCES (data stays
 *     in BigQuery; only the declaration config is rewritten to a named runner-extract
 *     connection); materializing actions are TARGETS (they move to Postgres and get the
 *     dialect pass).
 */

// ---------------------------------------------------------------------------------------------
// Options / report shapes
// ---------------------------------------------------------------------------------------------

export interface MigrateDataformOptions {
  srcDir: string;
  outDir: string;
  /** Pinned in the generated workflow_settings.yaml. Defaults to the running core version. */
  coreVersion?: string;
  /**
   * Where the CONVERTED project runs. `supabase` (default) / `postgres` = move off BigQuery:
   * declarations become named runner-extract connections and target SQL gets the dialect
   * pass. `bigquery` = tooling swap only — the project keeps running on the SAME warehouse,
   * so SQL bodies, `bigquery: {}` blocks, and declarations pass through untouched (only the
   * compile-global rename and the settings-file conversion apply).
   */
  targetWarehouse?: "supabase" | "postgres" | "bigquery";
}

export interface SourceConnection {
  name: string;
  project: string;
  datasets: string[];
  declarationCount: number;
  introspectExample: string;
}

export interface FileFinding {
  line: number;
  kind: "rewrite" | "flag";
  note: string;
  /** Stable class id, so the report can group findings by construct rather than by file. */
  class?: string;
}

/**
 * How much trouble an unconverted construct causes. The third is the one to shout about: it
 * neither fails to compile nor fails to run, it just returns different numbers.
 */
export type FindingSeverity = "blocks-compile" | "fails-at-run" | "changes-meaning";

/**
 * Who can finish the job. This is the distinction that matters when an agent and a person work
 * the report together: `mechanical` items an agent can port unattended, `needs-decision` items
 * cannot be answered from the SQL at all — they are questions about the business (is this feature
 * still wanted, was that silent NULL deliberate, should this array become a table).
 */
export type FindingOwner = "mechanical" | "needs-decision";

/** One construct, aggregated across every file it appears in — the unit of triage. */
export interface TodoClass {
  id: string;
  title: string;
  count: number;
  severity: FindingSeverity;
  owner: FindingOwner;
  /** What to write instead, when there is a known-good answer. */
  postgres?: string;
  /** Why it is not automatic — the reasoning a person needs to make the call. */
  why?: string;
  /**
   * Concrete SQL to write, per site, when the construct is specific enough to generate it.
   * Advice leaves the reader to work out the join key and field list; that is the slow part.
   */
  sql?: Array<{ file: string; line: number; note: string; sql: string }>;
  locations: Array<{ file: string; lines: number[] }>;
}

export interface ConvertedFile {
  file: string;
  action: "declaration" | "target" | "copied" | "includes" | "generated" | "updated";
  type?: string;
  status: "clean" | "rewritten" | "flagged";
  findings: FileFinding[];
  connection?: string;
}

export interface MigrationReport {
  targetWarehouse: string;
  generator: string;
  sourceDir: string;
  sourceConfig: Record<string, unknown>;
  inventory: { sqlxFiles: number; jsFiles: number; byType: Record<string, number> };
  connections: SourceConnection[];
  /** Schemas that appear on BOTH declarations and materializing actions — triage carefully. */
  overlappingSchemas: string[];
  files: ConvertedFile[];
  skippedForSafety: string[];
  warnings: string[];
  /**
   * What is left to do, grouped by construct and ordered worst-first — the handover. Triage
   * happens by class, not by file: the question driving every decision is "how many sites does
   * this have, and is it worth porting or descoping", which a per-file list cannot answer.
   */
  todo: TodoClass[];
  /** Rewrites the converter applied, by class — so the automatic changes can be reviewed. */
  applied: Array<{ id: string; title: string; count: number }>;
}

// ---------------------------------------------------------------------------------------------
// Read-only enforcement + fs helpers
// ---------------------------------------------------------------------------------------------

function containsPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

class OutWriter {
  constructor(private readonly outDir: string) {}
  public write(relPath: string, contents: string | Buffer) {
    const full = path.resolve(this.outDir, relPath);
    if (!containsPath(path.resolve(this.outDir), full)) {
      throw new Error(`Refusing to write outside the output directory: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
}

/** Files never copied into the migrated repo — credentials and stale build artifacts. */
const SAFETY_SKIP = [
  /^\.git(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.df-credentials[^/]*\.json$/,
  /service_account[^/]*\.json$/i,
  /(^|\/)\.env([^/]*)$/,
  /\.pem$/,
  /(^|\/)compile_output\.json$/,
  /(^|\/)\.DS_Store$/,
  /(^|\/)target(\/|$)/,
];

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (SAFETY_SKIP.some((re) => re.test(relPath) || re.test(relPath + "/"))) {
        skippedForSafety.add(relPath);
        continue;
      }
      if (entry.isDirectory()) {
        walk(relPath);
      } else if (entry.isFile()) {
        out.push(relPath);
      }
    }
  };
  walk("");
  return out;
}

// Collected during a run (module-level for the walker; reset per invocation).
let skippedForSafety: Set<string>;

// ---------------------------------------------------------------------------------------------
// sqlx config-block parsing (lightweight — declarations and config extraction only)
// ---------------------------------------------------------------------------------------------

interface ConfigSpan {
  start: number; // index of "config"
  open: number; // index of "{"
  end: number; // index AFTER the closing "}"
  body: string; // between braces
}

/** Locate the sqlx `config { ... }` block with a quote-aware brace counter. */
export function findConfigBlock(source: string): ConfigSpan | null {
  const m = /(^|\n)\s*config\s*\{/.exec(source);
  if (!m) {
    return null;
  }
  const open = source.indexOf("{", m.index + m[0].indexOf("config"));
  let depth = 0;
  let inString: string | null = null;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    const prev = source[i - 1];
    if (inString) {
      if (ch === inString && prev !== "\\") {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inString = ch;
      continue;
    }
    if (ch === "{") {
      depth++;
    }
    if (ch === "}") {
      depth--;
      if (depth === 0) {
        return {
          start: m.index + (m[1] ? m[1].length : 0),
          open,
          end: i + 1,
          body: source.slice(open + 1, i),
        };
      }
    }
  }
  return null;
}

/** Line indexes (0-based) covered by sqlx `js { ... }` blocks — no inline markers there. */
export function jsBlockLines(source: string): Set<number> {
  const lines = new Set<number>();
  const re = /(^|\n)\s*js\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const open = source.indexOf("{", m.index + m[0].length - 1);
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i++) {
      if (source[i] === "{") {
        depth++;
      }
      if (source[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) {
      end = source.length - 1;
    }
    const startLine = source.slice(0, m.index + (m[1] ? m[1].length : 0)).split("\n").length - 1;
    const endLine = source.slice(0, end).split("\n").length - 1;
    for (let l = startLine; l <= endLine; l++) {
      lines.add(l);
    }
  }
  return lines;
}

/**
 * The config body with every nested `{…}` / `[…]` blanked, so only top-level keys remain. The
 * column docs are a nested object, and a column called `name` — or a `data_type` documented
 * before the action's own `type` — was otherwise read as the action's.
 */
function topLevelOnly(body: string): string {
  let out = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === quote && body[i - 1] !== "\\") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      out += depth === 0 ? ch : " ";
      continue;
    }
    out += depth > 0 && ch !== "\n" ? " " : ch;
  }
  return out;
}

const str = (field: string, body: string): string | null => {
  // A key starts an entry: at the start of the body, a line, or after a comma — so `field` is
  // never read off the tail of a longer key (`table_name`) or out of a description.
  const re = new RegExp(`(?:^|[\\n,{])\\s*${field}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`);
  const m = re.exec(topLevelOnly(body));
  return m ? m[1] : null;
};

export interface ParsedSqlxConfig {
  type: string | null;
  schema: string | null;
  database: string | null; // literal, or "<defaultDatabase>" for the projectConfig expression
  name: string | null;
  description: string | null;
}

export function parseSqlxConfig(body: string): ParsedSqlxConfig {
  let database = str("database", body);
  if (
    !database &&
    /database\s*:\s*(dataform|sqlanvil)\.projectConfig\.defaultDatabase/.test(body)
  ) {
    database = "<defaultDatabase>";
  }
  return {
    type: str("type", body),
    schema: str("schema", body),
    database,
    name: str("name", body),
    description: str("description", body),
  };
}

// ---------------------------------------------------------------------------------------------
// Lexical SQL / config rules
// ---------------------------------------------------------------------------------------------

interface Rule {
  pattern: RegExp;
  replacement?: string;
  kind: "rewrite" | "flag";
  note: string;
  /** Class id for report grouping; defaults to a slug of the note. */
  id?: string;
}

/**
 * Triage metadata per class. Kept in one table rather than spread across the rules because this
 * is the part a person reads whole — it is the difference between a list of complaints and a
 * plan of work.
 *
 * `owner: "needs-decision"` is doing real work here. Porting a large project, the residue that
 * actually blocked progress was never syntax; it was questions no tool can answer — should this
 * feature be migrated at all, was that silent NULL intentional, does this hash have to match the
 * values BigQuery produced. Marking those distinctly lets an agent work the mechanical items
 * unattended and bring only the genuine questions to the user.
 */
const CLASS_META: {
  [id: string]: {
    title: string;
    severity: FindingSeverity;
    owner: FindingOwner;
    postgres?: string;
    why?: string;
  };
} = {
  qualify: {
    title: "QUALIFY clause",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: "wrap the query and filter on the window function in an outer WHERE",
    why: "PostgreSQL has no QUALIFY; the window result must be computed in a subquery first.",
  },
  struct: {
    title: "STRUCT / ARRAY of STRUCT",
    severity: "blocks-compile",
    owner: "needs-decision",
    postgres: "a child table joined back, jsonb, or eliminate the array entirely",
    why:
      "An array of structs IS a one-to-many relationship. A child table is usually the better " +
      "model, and where the array is only ever UNNESTed straight back into a pivot it can be " +
      "dropped altogether — but which of the three is right depends on what reads it.",
  },
  unnest: {
    title: "UNNEST",
    severity: "blocks-compile",
    owner: "needs-decision",
    postgres: "cross join unnest(array) — but only for arrays of scalars",
    why: "PostgreSQL's unnest takes arrays only, so an UNNEST over structs depends on how the STRUCT above is resolved.",
  },
  "array-type": {
    title: "ARRAY<T> type syntax",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: "T[]",
  },
  "parse-date": {
    title: "PARSE_DATE / PARSE_TIMESTAMP",
    severity: "fails-at-run",
    owner: "mechanical",
    postgres: "to_date / to_timestamp, with the format tokens translated",
    why:
      "The format tokens differ (%B %Y → 'Month YYYY'). A wrong token does not fail the " +
      "statement — it fails on the rows that do not match, so verify against real data.",
  },
  "format-date": {
    title: "FORMAT_DATE / FORMAT_TIMESTAMP",
    severity: "fails-at-run",
    owner: "mechanical",
    postgres: "to_char, with the format tokens translated",
  },
  "date-diff-unit": {
    title: "DATE_DIFF with an unhandled unit",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: "date subtraction, or EXTRACT(EPOCH FROM …) scaled to the unit",
    why: "DAY and HOUR are converted automatically; other units need the right arithmetic per unit.",
  },
  "pseudo-column": {
    title: "BigQuery pseudo-column",
    severity: "blocks-compile",
    owner: "needs-decision",
    why: "_TABLE_SUFFIX / _PARTITIONTIME have no PostgreSQL analogue; the model usually needs restructuring.",
  },
  "export-data": {
    title: "EXPORT DATA statement",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: 'a sqlanvil `type: "export"` action',
  },
  scripting: {
    title: "BigQuery scripting (EXECUTE IMMEDIATE)",
    severity: "blocks-compile",
    owner: "needs-decision",
    postgres: "a PL/pgSQL DO block, or an operations action",
    why: "Dynamic SQL rarely ports mechanically — the shape of the rewrite depends on what it is generating.",
  },
  "generate-uuid": {
    title: "GENERATE_UUID()",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: "gen_random_uuid()",
  },
  "group-by-all": {
    title: "GROUP BY ALL",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: "`sqlanvil migrate-fix` rewrites it as ordinals (group by 1, 2, 5)",
    why:
      "Window functions must be excluded as well as aggregates — PostgreSQL rejects them in " +
      "GROUP BY, and an aggregate followed by OVER is a window function, not an aggregate.",
  },
  "star-except": {
    title: "SELECT * EXCEPT (…)",
    severity: "blocks-compile",
    owner: "mechanical",
    postgres: "`sqlanvil migrate-fix` expands it, once introspect has scaffolded the columns",
    why:
      "The column list comes from the source relation — a declaration's columnTypes, or another " +
      "action's select list resolved recursively. Enumerating also means a column added upstream " +
      "will no longer appear automatically.",
  },
  "not-enforced": {
    title: "NOT ENFORCED constraint (translated, left commented)",
    severity: "changes-meaning",
    owner: "needs-decision",
    postgres: "the constraint is written out above, commented",
    why:
      "BigQuery never checked these. Enforcing them may fail on data that has never been " +
      "validated; dropping them loses the declared model. Enable per table, deliberately.",
  },
  // BigQuery the rules above neither rewrite nor flag — see bigquery_residue.ts.
  ...RESIDUE_CLASSES,
};

/**
 * Collapse per-file findings into the class-first to-do list and the applied-rewrites audit.
 *
 * Ordering is the point: worst severity first, then largest. A silently-wrong construct outranks
 * a compile error however rare, because a compile error announces itself and a wrong number does
 * not; and within a severity, the biggest class is where the leverage is — that is the ordering
 * that turns an unbounded slog into a plan.
 */
/**
 * Replace the generic STRUCT flag with a per-site recommendation and the SQL to write.
 *
 * Runs over the CONVERTED project rather than per file, because the strategy depends on who reads
 * the column — which is a whole-project question and the reason the flag could never answer it.
 */
function analyseStructArrays(report: MigrationReport, outDir: string): void {
  const files = report.files
    .filter((f) => f.file.endsWith(".sqlx"))
    .map((f) => {
      try {
        return { file: f.file, source: fs.readFileSync(path.join(outDir, f.file), "utf8") };
      } catch {
        return null;
      }
    })
    .filter((f): f is { file: string; source: string } => f !== null);

  const raw = files.flatMap((f) => findStructArrays(f.file, f.source));
  if (!raw.length) {
    return;
  }
  const sites = chooseStrategies(raw, files);

  // The generic flag is replaced: it said "consider jsonb or a composite type" for every site,
  // which is the same sentence whether the array is dead weight or load-bearing.
  report.todo = report.todo.filter((t) => t.id !== "struct");
  const meta = CLASS_META.struct;
  report.todo.push({
    id: "struct",
    title: meta.title,
    count: sites.length,
    severity: meta.severity,
    owner: meta.owner,
    postgres: "per site below — collapse, a child table, or jsonb",
    why: meta.why,
    sql: sites.map((s) => ({
      file: s.file,
      line: s.line,
      note: `${s.strategy} — ${s.rationale}`,
      sql: suggestedSql(s),
    })),
    locations: sites.map((s) => ({ file: s.file, lines: [s.line] })),
  });
}

export function buildTriage(report: MigrationReport): void {
  const todo = new Map<string, TodoClass>();
  const applied = new Map<string, { id: string; title: string; count: number }>();

  for (const file of report.files) {
    for (const f of file.findings ?? []) {
      const id = f.class ?? classIdFor(f.note);
      const meta = CLASS_META[id];
      if (f.kind === "rewrite") {
        const seen = applied.get(id) ?? { id, title: meta?.title ?? f.note, count: 0 };
        seen.count++;
        applied.set(id, seen);
        // A rewrite that still needs a human eye (NOT ENFORCED is translated but left commented)
        // belongs on the to-do list as well as in the audit.
        if (!meta || meta.owner !== "needs-decision") {
          continue;
        }
      }
      const entry =
        todo.get(id) ??
        ({
          id,
          title: meta?.title ?? f.note,
          count: 0,
          severity: meta?.severity ?? "blocks-compile",
          owner: meta?.owner ?? "mechanical",
          postgres: meta?.postgres,
          why: meta?.why,
          locations: [],
        } as TodoClass);
      entry.count++;
      const loc = entry.locations.find((l) => l.file === file.file);
      if (loc) {
        loc.lines.push(f.line);
      } else {
        entry.locations.push({ file: file.file, lines: [f.line] });
      }
      todo.set(id, entry);
    }
  }

  const rank: { [k in FindingSeverity]: number } = {
    "changes-meaning": 0,
    "fails-at-run": 1,
    "blocks-compile": 2,
  };
  report.todo = [...todo.values()].sort(
    (a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count,
  );
  report.applied = [...applied.values()].sort((a, b) => b.count - a.count);
}

/** Fall back to a stable slug when a rule carries no explicit class id. */
function classIdFor(note: string): string {
  return note
    .slice(0, 40)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Applied everywhere (config, sql, js): the compile-global rename. */
const GLOBAL_RULES: Rule[] = [
  {
    pattern: /\bdataform\.projectConfig\b/g,
    replacement: "sqlanvil.projectConfig",
    kind: "rewrite",
    note: "dataform.projectConfig → sqlanvil.projectConfig (compile global renamed)",
  },
];

/**
 * Notes for the two sites `sqlanvil migrate-fix` owns. Exported because migrate-fix removes the
 * marker once it has rewritten the site — left in place, it tells the reader to run a step that
 * has already run.
 */
export const STAR_EXCEPT_NOTE =
  "SELECT * EXCEPT — run `sqlanvil migrate-fix` after introspect to expand it";
export const GROUP_BY_ALL_NOTE =
  "GROUP BY ALL — run `sqlanvil migrate-fix` after introspect to rewrite it";

/** SQL-body rules for TARGET files (materializing actions). Order matters. */
const SQL_RULES: Rule[] = [
  // SAFE_CAST, SAFE_DIVIDE, COLLATE, REGEXP_EXTRACT, SPLIT, DATE_SUB/ADD/DIFF and UNIX_SECONDS
  // are handled by CALL_RULES, which can reach their arguments. Do not add lexical rules for
  // them here: a per-line rewrite of SAFE_CAST → CAST silently removes the NULL-on-bad-input
  // behaviour that projects depend on.
  {
    pattern: /\bCURRENT_DATE\s*\(\s*\)/g,
    replacement: "CURRENT_DATE",
    kind: "rewrite",
    note: "CURRENT_DATE() → CURRENT_DATE",
  },
  {
    pattern: /\bCURRENT_DATE\s*\(\s*['"]/g,
    kind: "flag",
    note: "CURRENT_DATE('<tz>') — Postgres: (CURRENT_TIMESTAMP AT TIME ZONE '<tz>')::date",
  },
  // These two are fixed by `sqlanvil migrate-fix`, not here: both need the source columns, which
  // only exist once declarations have been introspected. Flagged so they appear in the report
  // immediately rather than surfacing later as a surprise.
  {
    pattern: /\*\s*except\s*\(/gi,
    kind: "flag",
    note: STAR_EXCEPT_NOTE,
    id: "star-except",
  },
  {
    pattern: /\bGROUP\s+BY\s+ALL\b/gi,
    kind: "flag",
    note: GROUP_BY_ALL_NOTE,
    id: "group-by-all",
  },
  {
    pattern: /\bQUALIFY\b/gi,
    kind: "flag",
    note: "QUALIFY — rewrite as a subquery/CTE filter on the window function",
    id: "qualify",
  },
  {
    pattern: /\bUNNEST\s*\(/g,
    kind: "flag",
    note: "UNNEST — Postgres unnest() works on arrays only (no STRUCT arrays); verify semantics",
    id: "unnest",
  },
  {
    pattern: /\bSTRUCT\s*[(<]/g,
    kind: "flag",
    note: "STRUCT — no Postgres equivalent; consider jsonb or a composite type",
    id: "struct",
  },
  {
    pattern: /\bARRAY\s*</g,
    kind: "flag",
    note: "ARRAY<T> type syntax — Postgres uses T[]",
    id: "array-type",
  },
  {
    pattern: /\bFORMAT_DATE\s*\(/g,
    kind: "flag",
    note: "FORMAT_DATE → TO_CHAR (different format tokens)",
    id: "format-date",
  },
  {
    pattern: /\bPARSE_DATE\s*\(/g,
    kind: "flag",
    note: "PARSE_DATE → TO_DATE (different format tokens)",
    id: "parse-date",
  },
  {
    pattern: /\bFORMAT_TIMESTAMP\s*\(/g,
    kind: "flag",
    note: "FORMAT_TIMESTAMP → TO_CHAR (different format tokens)",
    id: "format-date",
  },
  {
    pattern: /\b(DATE_ADD|DATE_SUB|TIMESTAMP_ADD|TIMESTAMP_SUB|DATETIME_ADD|DATETIME_SUB)\s*\(/g,
    kind: "flag",
    note: "BigQuery date arithmetic — Postgres uses interval arithmetic (x + INTERVAL '1 day')",
  },
  {
    pattern: /\bDATE_DIFF\s*\(/g,
    kind: "flag",
    note: "DATE_DIFF — Postgres: subtraction / EXTRACT(EPOCH FROM ...) depending on the part",
    id: "date-diff-unit",
  },
  {
    pattern: /_PARTITIONTIME|_PARTITIONDATE|_TABLE_SUFFIX/g,
    kind: "flag",
    note: "BigQuery pseudo-column has no Postgres equivalent",
    id: "pseudo-column",
  },
  {
    pattern: /\bEXPORT\s+DATA\b/gi,
    kind: "flag",
    note: 'EXPORT DATA — use a sqlanvil `type: "export"` action instead',
    id: "export-data",
  },
  {
    pattern: /\bEXECUTE\s+IMMEDIATE\b/gi,
    kind: "flag",
    note: "BigQuery scripting (EXECUTE IMMEDIATE) — rewrite as a PL/pgSQL DO block or operations",
    id: "scripting",
  },
  {
    pattern: /\bGENERATE_UUID\s*\(\s*\)/g,
    kind: "flag",
    note: "GENERATE_UUID() → gen_random_uuid()",
    id: "generate-uuid",
  },
  {
    pattern: /`[A-Za-z0-9_-]+\.[A-Za-z0-9_$]+\.[A-Za-z0-9_$]+`/g,
    kind: "flag",
    note: "backticked BigQuery FQN — use ${ref(...)} (declare it as a source) or a quoted Postgres name",
  },
];

/**
 * Config-block keys that don't apply on Postgres: commented out + flagged.
 * (`database:` is the BigQuery project qualifier — with defaultProject gone it resolves to an
 * empty string and fails config verification; partition/cluster keys translate to postgres:{}.)
 */
const CONFIG_BQ_KEYS =
  /^(\s*)(bigquery\s*:|partitionBy\s*:|clusterBy\s*:|requirePartitionFilter\s*:|partitionExpirationDays\s*:|database\s*:)/;

// ---------------------------------------------------------------------------------------------
// Per-file transforms
// ---------------------------------------------------------------------------------------------

const sanitize = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]/g, "_");
/** ONE connection per source GCP project — declarations carry their own dataset via schema:. */
export const connectionNameFor = (project: string) => `bq_${sanitize(project)}`;

/**
 * Rewrite one declaration .sqlx: same file, config regenerated to ride the named connection.
 * The BigQuery data stays where it is — this is the ONLY change a source file receives.
 */
export function convertDeclaration(
  source: string,
  parsed: ParsedSqlxConfig,
  connection: string,
  sourceDataset: string,
  filePath: string,
): { content: string; findings: FileFinding[] } {
  const span = findConfigBlock(source)!;
  const description = parsed.description
    ? `    description: ${JSON.stringify(parsed.description)},\n`
    : "";
  // `schema:` stays — it names the source dataset on the connection AND the Postgres schema
  // the extract materializes into, so schema-qualified refs keep resolving.
  const newConfig = `config {
    type: "declaration",
    connection: ${JSON.stringify(connection)},
    schema: ${JSON.stringify(sourceDataset)},
    name: ${JSON.stringify(parsed.name)},
${description}    columnTypes: {
        // SQLANVIL-MIGRATE(TODO): scaffold the columns from the live source:
        //   sqlanvil introspect ${connection} ${sourceDataset}.${parsed.name} --output ${filePath}
    },
}`;
  const content = source.slice(0, span.start) + newConfig + source.slice(span.end);
  return {
    content,
    findings: [
      {
        line: 1,
        kind: "rewrite",
        note: `declaration now reads BigQuery through connection "${connection}" (runner-extract); columnTypes need introspect`,
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Call rewrites
//
// The lexical rules above are per-line regex replacements, which cannot express a large class of
// BigQuery→PostgreSQL ports: those needing the call's ARGUMENTS (SAFE_DIVIDE(a, b) → a / nullif
// (b, 0)), those computing the replacement (arr[OFFSET(n)] → arr[n + 1]), and those spanning
// LINES — a real project writes DATETIME(\n  cast(x as timestamp),\n  'America/Chicago'\n), which
// a per-line matcher simply never sees. These run over the whole body instead.
// ---------------------------------------------------------------------------------------------

/** Replace a span with spaces so every offset in the string still lines up. */
function blankSpan(text: string, start: number, end: number): string {
  return text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
}

/**
 * A copy of `text` with everything a rule must not match blanked out, offsets preserved:
 * comments always, and string literals unless `keepStrings`.
 *
 * `keepStrings` exists because the two hazards pull in opposite directions. Blanking literals
 * stops a rule firing on SQL-looking text inside a string — but literal blanking depends on the
 * quotes pairing up, and one unpaired apostrophe upstream swallows live SQL for the rest of the
 * file. So tokens that cannot occur inside a literal (a `#` comment, an `r'…'` prefix) are
 * matched with the literals left alone.
 */
function maskSql(text: string, keepStrings = false): string {
  // The converter's own dollar-quoted strings (ported triple-quoted ones) first, and always: they
  // pair unambiguously, may hold any quote or `--`, and no rule may reach into one.
  let out = text.replace(DOLLAR_QUOTED, (m) => m.replace(/[^\n]/g, " "));
  out = out.replace(/--[^\n]*/g, (m) => " ".repeat(m.length));
  out = out.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length));
  if (!keepStrings) {
    out = out.replace(/'(?:[^']|'')*'/g, (m) => `'${" ".repeat(Math.max(0, m.length - 2))}'`);
  }
  return out;
}

/** Index of the `)` closing the `(` at `open`, or -1. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") {
      depth++;
    } else if (text[i] === ")" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Split an argument list on top-level commas, locating the boundaries in `mask` but slicing the
 * text from `src`. The two must be separate: a delimiter argument like `','` contains a comma,
 * and splitting the raw text would read it as an argument separator. In the mask, literal
 * contents are blanked, so only real separators remain.
 */
function splitArgs(src: string, mask: string, from: number, to: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const ch = mask[i];
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(src.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(src.slice(start, to).trim());
  return parts;
}

interface CallRule {
  /** Function name, matched case-insensitively. */
  name: string;
  /** PostgreSQL form, or null to leave the call alone (and flag it instead). */
  rewrite(args: string[]): string | null;
  note: string;
}

const INTERVAL_ARG = /^interval\s+(\d+)\s+([a-z]+)$/i;

/** BigQuery type names and their PostgreSQL spellings. */
const TYPE_NAMES: { [bq: string]: string } = {
  string: "text",
  int64: "bigint",
  float64: "double precision",
  numeric: "numeric",
  bignumeric: "numeric",
  bool: "boolean",
  bytes: "bytea",
  datetime: "timestamp",
  timestamp: "timestamptz",
};

/** The PostgreSQL spelling of a cast target, or the input unchanged. */
function pgType(bqType: string): string {
  const t = bqType.trim().toLowerCase();
  return TYPE_NAMES[t] ?? t;
}

const CALL_RULES: CallRule[] = [
  {
    // A plain CAST needs no guard, but its TARGET TYPE still has to be renamed — otherwise it
    // reaches PostgreSQL as `type "int64" does not exist`. Handled here rather than as a lexical
    // rule so the cast's argument can contain commas and newlines.
    name: "cast",
    note: "CAST(x AS <BigQuery type>) → the PostgreSQL type name",
    rewrite(args) {
      if (args.length !== 1) {
        return null;
      }
      const m = /^([\s\S]*?)\s+as\s+([A-Za-z][\w ]*)$/i.exec(args[0]);
      if (!m) {
        return null;
      }
      const t = pgType(m[2]);
      // Only rewrite when the name actually changes, so ordinary casts are left alone.
      return t === m[2].trim().toLowerCase() ? null : `cast(${m[1]} as ${t})`;
    },
  },
  {
    // SAFE_CAST returns NULL rather than raising. Rewriting it to a bare CAST turns a silent
    // NULL into a hard failure hours later, in code the converter itself wrote — and projects
    // rely on the NULL deliberately, for sources carrying Excel error strings and the like.
    // pg_input_is_valid (PostgreSQL 16+) asks exactly the question SAFE_CAST asks. The guard
    // tests the text form while the cast applies to the value, so an already-numeric value
    // converts normally rather than round-tripping through text.
    name: "safe_cast",
    note: "SAFE_CAST → guarded cast via pg_input_is_valid (NULL on bad input, as in BigQuery)",
    rewrite(args) {
      if (args.length !== 1) {
        return null;
      }
      const m = /^([\s\S]*?)\s+as\s+([A-Za-z][\w ]*)$/i.exec(args[0]);
      if (!m) {
        return null;
      }
      const [, expr, type] = m;
      const t = pgType(type);
      if (t === "text") {
        return `(${expr})::text`;
      } // anything renders as text; no guard needed
      return `(case when pg_input_is_valid((${expr})::text, '${t}') then (${expr})::${t} end)`;
    },
  },
  {
    name: "safe_divide",
    note: "SAFE_DIVIDE(a, b) → a / nullif(b, 0)",
    rewrite: (args) => (args.length === 2 ? `(${args[0]} / nullif(${args[1]}, 0))` : null),
  },
  {
    // BigQuery's COLLATE(x, spec) is a FUNCTION; PostgreSQL's COLLATE is an operator taking a
    // collation NAME, so the function form is a syntax error. An empty spec means "strip the
    // collation", which is a no-op here.
    name: "collate",
    note: "COLLATE(x, '') → x (collation stripping is a no-op in PostgreSQL)",
    rewrite: (args) =>
      args.length === 2 && (args[1] === "''" || args[1] === '""') ? args[0] : null,
  },
  {
    // Both return the first capture group when the pattern has one, and the whole match
    // otherwise — so this is a rename, not a reinterpretation.
    name: "regexp_extract",
    note: "REGEXP_EXTRACT(x, pattern) → substring(x from pattern)",
    rewrite: (args) => (args.length === 2 ? `substring(${args[0]} from ${args[1]})` : null),
  },
  {
    // An EMPTY delimiter splits per character in BigQuery. PostgreSQL spells that as a NULL
    // delimiter; an empty string would return the whole input as a single element instead.
    name: "split",
    note: "SPLIT(x, d) → string_to_array(x, d); an empty delimiter becomes NULL (per character)",
    rewrite(args) {
      if (args.length !== 2) {
        return null;
      }
      const d = args[1] === "''" || args[1] === '""' ? "NULL" : args[1];
      return `string_to_array(${args[0]}, ${d})`;
    },
  },
  {
    name: "date_sub",
    note: "DATE_SUB(d, INTERVAL n unit) → (d - interval 'n unit')",
    rewrite(args) {
      if (args.length !== 2) {
        return null;
      }
      const m = INTERVAL_ARG.exec(args[1]);
      return m ? `(${args[0]} - interval '${m[1]} ${m[2].toLowerCase()}')` : null;
    },
  },
  {
    name: "date_add",
    note: "DATE_ADD(d, INTERVAL n unit) → (d + interval 'n unit')",
    rewrite(args) {
      if (args.length !== 2) {
        return null;
      }
      const m = INTERVAL_ARG.exec(args[1]);
      return m ? `(${args[0]} + interval '${m[1]} ${m[2].toLowerCase()}')` : null;
    },
  },
  {
    name: "date_diff",
    note: "DATE_DIFF(a, b, DAY|HOUR) → PostgreSQL date/epoch arithmetic",
    rewrite(args) {
      if (args.length !== 3) {
        return null;
      }
      const unit = args[2].trim().toLowerCase();
      if (unit === "day") {
        return `(${args[0]}::date - ${args[1]}::date)`;
      }
      // BigQuery counts boundaries CROSSED, not whole hours elapsed, so both sides are
      // truncated before subtracting; dividing the raw interval is off by one whenever the
      // minutes do not line up.
      if (unit === "hour") {
        return (
          `(extract(epoch from date_trunc('hour', ${args[0]})` +
          ` - date_trunc('hour', ${args[1]})) / 3600)::bigint`
        );
      }
      return null;
    },
  },
  {
    name: "unix_seconds",
    note: "UNIX_SECONDS(ts) → extract(epoch from ts)::bigint",
    rewrite: (args) => (args.length === 1 ? `extract(epoch from ${args[0]})::bigint` : null),
  },
];

/**
 * `text` prepared for maskSql, which pairs single quotes only: regions the call rules may not
 * touch (the config block) and BigQuery double-quoted strings are blanked first, since an
 * apostrophe in either — `"the store's budget"` in a config description is enough — would pair
 * with the next real quote and hide every call between them. The call rules run before the
 * double-quoted strings are converted, so they meet them in BigQuery form.
 */
function callRuleView(text: string, isRewritableOffset: (offset: number) => boolean): string {
  // By UTF-16 unit, like the offsets: Array.from walks code points, so an emoji shifted the
  // predicate by one for every offset after it.
  const chars = text.split("").map((c, i) => (c === "\n" || isRewritableOffset(i) ? c : " "));
  for (const t of tokenize(chars.join(""))) {
    if (t.kind === "quoted-ident" && !t.text.includes("\n")) {
      for (let i = t.start + 1; i < t.end - 1; i++) {
        chars[i] = " ";
      }
    }
  }
  return chars.join("");
}

/**
 * Apply the call rules over a whole body, right-to-left so earlier offsets stay valid.
 * `mask` is the offset-preserving copy used for MATCHING; arguments are read from `text`
 * itself, since the mask blanks string literals and would hide a regex pattern, an interval
 * unit or a timezone name.
 */
export function applyCallRules(
  text: string,
  isRewritableOffset: (offset: number) => boolean,
  jsCommentsOf: (text: string) => Array<{ start: number; end: number }> = () => [],
): { text: string; applied: Array<{ line: number; note: string }> } {
  const applied: Array<{ line: number; note: string }> = [];
  interface Site {
    start: number;
    end: number;
    out: string;
    note: string;
  }
  let result = text;

  // Calls nest — SAFE_DIVIDE(CAST(a AS FLOAT64), b) is two sites, and the outer one encloses the
  // inner. Rewriting both in a single pass is not possible (the outer's offsets move), and
  // rewriting only the outermost leaves BigQuery syntax in its arguments. So: apply the
  // non-overlapping innermost sites, then rescan. Each pass strictly reduces the number of
  // BigQuery constructs, so this terminates; the cap is a backstop against a rule that rewrites
  // to something it matches again.
  for (let pass = 0; pass < 10; pass++) {
    // maskSql knows SQL comments only; a `//` comment in the JavaScript these rules reach is
    // blanked separately, recomputed each pass because the offsets move.
    const mask = blankSpans(
      maskSql(callRuleView(result, isRewritableOffset)),
      jsCommentsOf(result),
    );
    const sites: Site[] = [];
    for (const rule of CALL_RULES) {
      const finder = new RegExp(`\\b${rule.name}\\s*\\(`, "gi");
      let m: RegExpExecArray | null;
      while ((m = finder.exec(mask)) !== null) {
        const open = m.index + m[0].length - 1;
        const close = matchParen(mask, open);
        if (close < 0 || !isRewritableOffset(m.index)) {
          continue;
        }
        // `x.split(…)` is a method call — String.split in the JavaScript these rules also reach —
        // or a qualified name like SAFE.SPLIT; neither is the BigQuery function.
        if (/\.\s*$/.test(mask.slice(Math.max(0, m.index - 64), m.index))) {
          continue;
        }
        const out = rule.rewrite(splitArgs(result, mask, open + 1, close));
        if (out === null) {
          continue;
        }
        sites.push({ start: m.index, end: close + 1, out, note: rule.note });
      }
    }
    if (!sites.length) {
      break;
    }

    // Descending start = innermost first, so the enclosing call is left for the next pass and
    // reads arguments that have already been ported.
    sites.sort((a, b) => b.start - a.start);
    const seen: Site[] = [];
    for (const s of sites) {
      if (seen.some((p) => s.start < p.end && p.start < s.end)) {
        continue;
      } // overlaps one applied
      seen.push(s);
      applied.push({ line: result.slice(0, s.start).split("\n").length, note: s.note });
      result = result.slice(0, s.start) + s.out + result.slice(s.end);
    }
  }

  // Array subscripts: BigQuery is 0-based, PostgreSQL 1-based. SAFE_OFFSET needs no separate
  // handling — it differs from OFFSET only in returning NULL rather than erroring out of range,
  // which is what a PostgreSQL subscript already does.
  const before = result;
  result = result.replace(
    /\[\s*(?:SAFE_)?OFFSET\s*\(\s*([^()]*?)\s*\)\s*\]/gi,
    (_all, idx: string) => (/^\d+$/.test(idx) ? `[${Number(idx) + 1}]` : `[(${idx}) + 1]`),
  );
  if (result !== before) {
    applied.push({ line: 1, note: "array[OFFSET(n)] → array[n + 1] (PostgreSQL is 1-based)" });
  }

  // PostgreSQL will not subscript a function result: string_to_array(x, '@')[1] is a syntax
  // error and the call has to be parenthesised first. Worth doing here rather than in each
  // rule, since the subscript may be what a rule's own output ended up next to.
  result = parenthesiseSubscriptedCalls(result);

  return { text: result, applied };
}

/** Offset spans of `js { … }` blocks: there, backticks and double quotes are JavaScript. */
export function jsBlockSpans(source: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const re = /(^|\n)\s*js\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const open = source.indexOf("{", m.index + m[0].length - 1);
    const close = matchParenLike(source, open, "{", "}");
    spans.push({ start: m.index, end: close < 0 ? source.length : close + 1 });
  }
  return spans;
}

function matchParenLike(text: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === o) {
      depth++;
    } else if (text[i] === c && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/** `text` with every span blanked to spaces — newlines kept, so offsets and lines still line up. */
function blankSpans(text: string, spans: Array<{ start: number; end: number }>): string {
  if (spans.length === 0) {
    return text;
  }
  // By UTF-16 unit, like the offsets: Array.from walks code points, so an emoji in a blanked span
  // shortened the text and shifted every offset after it.
  return text
    .split("")
    .map((c, i) => (c !== "\n" && spans.some((s) => i >= s.start && i < s.end) ? " " : c))
    .join("");
}

/**
 * `pattern` replaced in `line`, with `code` — the same line with its comments blanked — kept
 * aligned with it, offset for offset. `codeOnly` restricts the matches to code: a rule that
 * rewrote or flagged text inside a `--` comment reported BigQuery that was never going to run.
 */
function replaceAligned(
  line: string,
  code: string,
  pattern: RegExp,
  replacement: string,
  codeOnly: boolean,
): { line: string; code: string; hits: number } {
  const one = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  pattern.lastIndex = 0; // matchAll starts from it, and a `.test()` just moved it
  const matches = [...(codeOnly ? code : line).matchAll(pattern)].reverse();
  for (const m of matches) {
    const start = m.index!;
    const end = start + m[0].length;
    const text = line.slice(start, end);
    const rep = text.replace(one, replacement);
    const inCode = code.slice(start, end) === text;
    line = line.slice(0, start) + rep + line.slice(end);
    code = code.slice(0, start) + (inCode ? rep : " ".repeat(rep.length)) + code.slice(end);
  }
  return { line, code, hits: matches.length };
}

const DQ_STRING_NOTE =
  "BigQuery \"string\" → 'string' (double quotes are identifiers in PostgreSQL)";
const TRIPLE_QUOTED_NOTE =
  "BigQuery '''string''' / \"\"\"string\"\"\" → $sa$string$sa$ (PostgreSQL has no triple-quoted strings)";

/** The dollar-quoted strings this converter writes: `$sa$…$sa$`, `$sa1$…$sa1$`, … */
const DOLLAR_QUOTED = /\$(sa\d*)\$[\s\S]*?\$\1\$/g;

/** BigQuery's single-character escapes, by the character after the backslash. */
const BQ_ESCAPES: { [c: string]: string } = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "?": "?",
  '"': '"',
  "'": "'",
  "`": "`",
};

/**
 * The BigQuery escape at `s[i]` (a backslash) as the character it stands for, with its length;
 * null for one BigQuery does not know, or one for NUL, which no PostgreSQL text value can hold.
 */
function bigQueryEscape(s: string, i: number): { out: string; len: number } | null {
  const c = s[i + 1];
  if (c in BQ_ESCAPES) {
    return { out: BQ_ESCAPES[c], len: 2 };
  }
  const code = (digits: string, radix: number, len: number) => {
    const n = parseInt(digits, radix);
    return n > 0 && n <= 0x10ffff ? { out: String.fromCodePoint(n), len } : null;
  };
  const octal = /^[0-7]{3}/.exec(s.slice(i + 1, i + 4));
  if (octal) {
    return code(octal[0], 8, 4);
  }
  const width = c === "x" || c === "X" ? 2 : c === "u" ? 4 : c === "U" ? 8 : 0;
  const hex = s.slice(i + 2, i + 2 + width);
  if (width && hex.length === width && /^[0-9a-fA-F]+$/.test(hex)) {
    return code(hex, 16, 2 + width);
  }
  return null;
}

/** `body` dollar-quoted, with a tag nothing in the body can close early. */
function dollarQuote(body: string): string {
  let tag = "$sa$";
  for (let n = 1; (body + tag).indexOf(tag) < body.length; n++) {
    tag = `$sa${n}$`;
  }
  return `${tag}${body}${tag}`;
}

/**
 * BigQuery's triple-quoted strings, `'''…'''` and `"""…"""`, raw or not → dollar-quoted.
 *
 * PostgreSQL has no triple quoting and reads both forms as something else. `'''a'''` is the
 * string `'a'`, quotes included; a `'''` holding SQL with quotes of its own — the usual reason
 * to write one — ends at the first of them, so the statement no longer parses, and every quote
 * after it pairs wrongly for the rules that follow. A dollar-quoted body holds any text as it
 * is, so this runs before every other rule, and the masks keep those rules out of the result.
 *
 * The scan follows BigQuery's lexing rather than `tokenize`, whose strings are PostgreSQL's: in
 * BigQuery `''` is an empty string, not an escaped quote, and the escape is a backslash. A raw
 * string keeps its backslashes; any other has BigQuery's escapes decoded, since a dollar-quoted
 * body has none (one BigQuery does not know is left as written). Byte strings (`b'''…'''`) are
 * left alone. A `${…}` inside is copied verbatim: it is JavaScript, interpolated before any SQL
 * is read.
 */
function convertTripleQuotedStrings(
  text: string,
  isSqlOffset: (offset: number) => boolean,
  note: (offset: number) => void,
): string {
  const view = text
    .split("")
    .map((c, i) => (c === "\n" || isSqlOffset(i) ? c : " "))
    .join("");
  const edits: Array<{ start: number; end: number; out: string }> = [];
  let i = 0;
  while (i < view.length) {
    const c = view[i];
    if ((c === "-" && view[i + 1] === "-") || c === "#") {
      while (i < view.length && view[i] !== "\n") {
        i++;
      }
      continue;
    }
    if ((c === "/" && view[i + 1] === "*") || c === "`") {
      const close = view.indexOf(c === "`" ? "`" : "*/", i + 2);
      i = close < 0 ? view.length : close + (c === "`" ? 1 : 2);
      continue;
    }
    if (c !== "'" && c !== '"') {
      i++;
      continue;
    }
    const prefix = /(?:^|[^A-Za-z0-9_])([rRbB]{1,2})$/.exec(view.slice(Math.max(0, i - 3), i));
    const p = prefix ? prefix[1] : "";
    const q3 = c.repeat(3);
    if (!view.startsWith(q3, i)) {
      // An ordinary BigQuery string: backslash escapes, and it cannot run past a newline.
      let j = i + 1;
      while (j < view.length && view[j] !== c && view[j] !== "\n") {
        j += view[j] === "\\" ? 2 : 1;
      }
      i = j + 1;
      continue;
    }
    let j = i + 3;
    while (j < view.length && !view.startsWith(q3, j)) {
      j += view[j] === "\\" ? 2 : 1;
    }
    if (j >= view.length) {
      break; // unterminated: leave it, and everything after it, as written
    }
    if (!/b/i.test(p)) {
      const raw = /r/i.test(p);
      let body = "";
      for (let k = i + 3; k < j; k++) {
        const esc = !raw && text[k] === "\\" && isSqlOffset(k) ? bigQueryEscape(text, k) : null;
        body += esc ? esc.out : text[k];
        k += esc ? esc.len - 1 : 0;
      }
      edits.push({ start: i - p.length, end: j + 3, out: dollarQuote(body) });
    }
    i = j + 3;
  }

  let out = text;
  for (const e of edits.reverse()) {
    note(e.start);
    out = out.slice(0, e.start) + e.out + out.slice(e.end);
  }
  return out;
}

/**
 * BigQuery double-quoted strings → PostgreSQL single-quoted ones, by token rather than by regex.
 *
 * The lexing happens on a copy with every non-SQL region (config, js blocks, `${…}`
 * interpolations) blanked to spaces, so a quote that belongs to JavaScript can never pair with
 * one in SQL — `"${ref("x")}"` is one string whose interpolation is kept verbatim. Blanking keeps
 * offsets, so edits splice straight back into `text`.
 *
 * An apostrophe inside is escaped as `''`, never a reason to skip: a skipped `"New Year's Day"`
 * is both an identifier to PostgreSQL and a stray apostrophe that mis-pairs every quote after it
 * for the rules that run later.
 *
 * Triple-quoted `"""…"""` strings are dollar-quoted by then (convertTripleQuotedStrings), and
 * `tokenize` reads those as strings, so nothing inside one is touched here.
 */
function convertDoubleQuotedStrings(
  text: string,
  isSqlOffset: (offset: number) => boolean,
  note: (offset: number, n: string) => void,
): string {
  const chars = text.split("").map((c, i) => (c === "\n" || isSqlOffset(i) ? c : " "));
  const edits: Array<{ start: number; end: number; out: string }> = [];

  const toks = significant(tokenize(chars.join("")));
  toks.forEach((t, k) => {
    // Unterminated or spanning a line: not a BigQuery string, so the pairing is already wrong.
    if (t.kind !== "quoted-ident" || t.text.length < 2 || !t.text.endsWith('"')) {
      return;
    }
    if (t.text.includes("\n")) {
      return;
    }
    // After AS the token is an ALIAS, not a string — `x as "key"` names a column. Converting it
    // to `x as 'key'` is not valid SQL anywhere, and quietly turns a column name into a string
    // literal in the one place a reader is least likely to look.
    if (isWord(toks[k - 1], "as")) {
      return;
    }
    let inner = "";
    for (let i = t.start + 1; i < t.end - 1; i++) {
      if (text[i] === "\\" && text[i + 1] === "'" && isSqlOffset(i)) {
        inner += "''"; // BigQuery's \' escape; a PostgreSQL literal leaves backslashes alone
        i++;
      } else {
        inner += text[i] === "'" && isSqlOffset(i) ? "''" : text[i];
      }
    }
    edits.push({ start: t.start, end: t.end, out: `'${inner}'` });
  });

  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    note(e.start, DQ_STRING_NOTE);
    out = out.slice(0, e.start) + e.out + out.slice(e.end);
  }
  return out;
}

/**
 * Lexical rewrites that need the whole body rather than a line, applied in a deliberate order.
 *
 * Two of these rest on BigQuery being unambiguous where PostgreSQL is not: a backtick always
 * quotes an IDENTIFIER, and a double quote always opens a STRING. That makes both mechanical —
 * but only in SQL. Inside a `js { … }` block or a .js file the same characters are JavaScript
 * (template literals and string literals), so `isSqlOffset` excludes those regions entirely.
 *
 * `sqlOffsetsOf` builds that predicate for a given text, and each rule asks for it afresh: the
 * rules change the text's length (`#` → `--` adds a character, a dropped raw prefix removes one),
 * so spans measured before the first rule are off by the time a later one runs.
 */
function applyTextRules(
  text: string,
  sqlOffsetsOf: (text: string) => (offset: number) => boolean,
  applied: Array<{ line: number; note: string }>,
): string {
  const note = (offset: number, n: string) =>
    applied.push({ line: text.slice(0, offset).split("\n").length, note: n });

  /**
   * Match `pattern` against `mask` — so a rule cannot fire inside a comment or a single-quoted
   * string — and splice the replacement into `src` at the same offsets. Captures can be taken
   * straight from the mask match: maskSql only blanks single-quoted contents and comments, so
   * anything a rule here captures (a backtick token, a double-quoted token) is intact, and a
   * match that WAS blanked simply never occurs.
   */
  const rewrite = (
    src: string,
    mask: string,
    pattern: RegExp,
    replace: (m: RegExpExecArray) => string | null,
    ruleNote: string,
  ): string => {
    const isSqlOffset = sqlOffsetsOf(src);
    const edits: Array<{ start: number; end: number; out: string }> = [];
    let m: RegExpExecArray | null;
    pattern.lastIndex = 0;
    while ((m = pattern.exec(mask)) !== null) {
      if (!isSqlOffset(m.index)) {
        continue;
      }
      const sub = replace(m);
      if (sub !== null) {
        edits.push({ start: m.index, end: m.index + m[0].length, out: sub });
      }
    }
    let out = src;
    for (const e of edits.reverse()) {
      note(e.start, ruleNote);
      out = out.slice(0, e.start) + e.out + out.slice(e.end);
    }
    return out;
  };

  let result = text;

  // 1. `#` line comments first, so the mask can blank them for every rule after this one.
  //    Matched with literals INTACT: a `#` cannot occur inside one, and blanking literals
  //    depends on the quotes pairing, which one stray apostrophe upstream breaks.
  result = rewrite(
    result,
    maskSql(result, true),
    /(?<![\w"'])#[^\n]*/g,
    (m) => `--${m[0].slice(1)}`,
    "# line comment → -- (PostgreSQL has no # comment)",
  );

  // 2. Raw-string prefixes. Also outside the literal, so literals stay intact here too.
  //    Dropping the prefix is correct rather than merely syntactic: with
  //    standard_conforming_strings a plain literal leaves backslashes alone, which is what the
  //    regex bodies these wrap actually want.
  result = rewrite(
    result,
    maskSql(result, true),
    /(?<![A-Za-z0-9_])[rR](?=['"])/g,
    () => "",
    "r'…' raw string → '…' (no raw-string prefix in PostgreSQL)",
  );

  // 3. Double-quoted strings → single-quoted. In BigQuery a double quote never quotes an
  //    identifier, so every one of these is a string; in PostgreSQL it never quotes a string, so
  //    leaving them produces `column "select" does not exist`.
  //
  //    MUST run before the backtick rule below, which PRODUCES double quotes — reverse the order
  //    and a `col` identifier becomes "col" and then 'col', silently turning a column reference
  //    into a string literal.
  result = convertDoubleQuotedStrings(result, sqlOffsetsOf(result), note);

  // 4. Backtick identifiers → double quotes. Skipped when the token is a qualified
  //    project.dataset.table name (PostgreSQL has no third level, so that is a reference to
  //    re-point, not a quoting fix) or contains a ${…} interpolation.
  result = rewrite(
    result,
    maskSql(result),
    /`([^`\n]+)`/g,
    (m) => (m[1].includes(".") || m[1].includes("${") ? null : `"${m[1]}"`),
    '`identifier` → "identifier"',
  );

  // 5. The OPERATOR form of collation stripping. (The function form, COLLATE(x, ''), is a call
  //    rule.) PostgreSQL's COLLATE takes a collation NAME, so an empty one is not expressible —
  //    and does not need to be, since stripping is a no-op here.
  result = rewrite(
    result,
    maskSql(result, true),
    /\s+collate\s+(''|"")/gi,
    () => "",
    "x COLLATE '' → x (collation stripping is a no-op in PostgreSQL)",
  );

  // 6. EXTRACT(DAYOFWEEK FROM x). BigQuery numbers from 1 = Sunday; PostgreSQL's dow from
  //    0 = Sunday — so the + 1 keeps existing comparisons against 1 and 7 meaning weekend.
  //    A match outside SQL (a config description, a js block) is stepped over, not a reason to
  //    stop: stopping there left every real one after it unconverted.
  const dayOfWeek = /\bextract\s*\(\s*dayofweek\s+from\s+/gi;
  for (let from = 0; ;) {
    const mask = maskSql(result);
    dayOfWeek.lastIndex = from;
    const m = dayOfWeek.exec(mask);
    if (!m) {
      break;
    }
    const close = matchParen(mask, mask.indexOf("(", m.index));
    if (!sqlOffsetsOf(result)(m.index) || close < 0) {
      from = m.index + 1;
      continue;
    }
    from = m.index; // the rewrite no longer matches here, and a nested one in `inner` still can
    const inner = result.slice(m.index + m[0].length, close).trim();
    note(m.index, "EXTRACT(DAYOFWEEK FROM x) → extract(dow from x) + 1 (BigQuery is 1-based)");
    result =
      result.slice(0, m.index) + `(extract(dow from ${inner}) + 1)` + result.slice(close + 1);
  }

  return rewriteUnenforcedConstraints(result, sqlOffsetsOf(result), applied);
}

const UNENFORCED_HEADER = [
  "BigQuery declared the constraint below NOT ENFORCED — advisory metadata for BI tools,",
  "never checked by the warehouse. PostgreSQL has no unenforced constraint, so the real",
  "equivalent is written out here and left commented: uncommenting enforces it, and it will",
  "fail if the data violates it. A foreign key also needs the referenced table's own key to",
  "exist, so enable those upstream first.",
];

/**
 * `ALTER TABLE … ADD … NOT ENFORCED` → the PostgreSQL form, commented out.
 *
 * BigQuery never checks these; they exist so BI tools can infer the join model. PostgreSQL has
 * no equivalent — a key is either real and enforced, or absent — so there is no faithful
 * automatic port. Enforcing them silently is the wrong default: a project that has run for years
 * with unchecked keys very likely has rows that violate them, and the migration would fail on
 * data rather than on syntax. Dropping them silently loses the declared model.
 *
 * So the constraint is translated and commented, which keeps the intent visible in the code and
 * makes enabling it a deliberate, per-table decision.
 *
 * Two things change while translating, so that uncommenting is not itself a trap:
 *   - NOT ENFORCED is removed (no such clause).
 *   - `DROP PRIMARY KEY IF EXISTS` / `DROP CONSTRAINT IF EXISTS` preambles are dropped:
 *     PostgreSQL has no `DROP PRIMARY KEY`, and these tables are rebuilt by each run anyway.
 */
function rewriteUnenforcedConstraints(
  text: string,
  isSqlOffset: (offset: number) => boolean,
  applied: Array<{ line: number; note: string }>,
): string {
  const mask = maskSql(text);
  const sites: Array<{ start: number; end: number; out: string }> = [];
  const finder = /\bALTER\s+TABLE\b/gi;
  let m: RegExpExecArray | null;

  while ((m = finder.exec(mask)) !== null) {
    // The statement runs to the first top-level semicolon.
    let depth = 0;
    let end = mask.length;
    for (let i = m.index; i < mask.length; i++) {
      if (mask[i] === "(") {
        depth++;
      } else if (mask[i] === ")") {
        depth--;
      } else if (mask[i] === ";" && depth === 0) {
        end = i + 1;
        break;
      }
    }
    finder.lastIndex = end; // never reconsider this statement
    const stmt = text.slice(m.index, end);
    if (!/NOT\s+ENFORCED/i.test(stmt) || !isSqlOffset(m.index)) {
      continue;
    }

    const body = stmt.replace(/;\s*$/, "").replace(/^ALTER\s+TABLE\s*/i, "");
    const firstAction = /\b(ADD|DROP|ALTER)\b/i.exec(body);
    if (!firstAction) {
      continue;
    }
    const target = body.slice(0, firstAction.index).trim();
    const actions = splitTopLevel(body.slice(firstAction.index))
      .map((a) => a.trim())
      .filter((a) => /^ADD\b/i.test(a))
      .map((a) => a.replace(/\s*\bNOT\s+ENFORCED\b/gi, "").trim());
    if (!actions.length) {
      continue;
    }

    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    const indent = /^[ \t]*/.exec(text.slice(lineStart))![0];
    const commented = [
      ...UNENFORCED_HEADER.map((l) => `-- ${l}`),
      ...(actions.length === 1
        ? [`-- ALTER TABLE ${target} ${actions[0]};`]
        : [
            `-- ALTER TABLE ${target}`,
            ...actions.map((a, i) => `--   ${a}${i === actions.length - 1 ? ";" : ","}`),
          ]),
    ].join(`\n${indent}`);
    sites.push({ start: m.index, end, out: commented });
  }

  let result = text;
  for (const s of sites.reverse()) {
    applied.push({
      line: text.slice(0, s.start).split("\n").length,
      note:
        "NOT ENFORCED constraint → PostgreSQL equivalent, commented out " +
        "(enforcing it may fail on data that has never been checked)",
    });
    result = result.slice(0, s.start) + s.out + result.slice(s.end);
  }
  return result;
}

/** Split on top-level commas (no string awareness needed: callers pass masked-safe input). */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    }
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

/** `f(...)[i]` → `(f(...))[i]`, which PostgreSQL requires. */
function parenthesiseSubscriptedCalls(text: string): string {
  const finder = /\b[A-Za-z_]\w*\s*\(/g;
  const spans: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = finder.exec(text)) !== null) {
    const close = matchParen(text, m.index + m[0].length - 1);
    if (close < 0) {
      continue;
    }
    if (/^\s*\[/.test(text.slice(close + 1))) {
      spans.push({ start: m.index, end: close + 1 });
    }
  }
  let out = text;
  for (const s of spans.reverse()) {
    out = `${out.slice(0, s.start)}(${out.slice(s.start, s.end)})${out.slice(s.end)}`;
  }
  return out;
}

/**
 * The dialect pass for TARGET files (and .js/includes with jsMode): safe lexical rewrites
 * applied in place; every rewrite and every recognized-but-untranslatable construct gets an
 * inline `SQLANVIL-MIGRATE:` marker above the line plus a report finding. BigQuery-only config
 * keys are commented out (with their block bodies).
 */
export function convertTarget(
  source: string,
  jsMode: boolean,
  dialect: "postgres" | "none" = "postgres",
): { content: string; findings: FileFinding[] } {
  // dialect "none" = same-warehouse conversion (bigquery target): only the compile-global
  // rename applies; SQL stays in its native dialect and BigQuery config keys stay valid.
  const dialectPass = dialect === "postgres";
  let span = jsMode ? null : findConfigBlock(source);
  const findings: FileFinding[] = [];

  // Regions of `text` that are not SQL at all. Lexing SQL across them is how a `don't` in a js
  // comment opens a phantom string that runs on into the query, so they are blanked first.
  const configAndJsSpans = (text: string): Array<{ start: number; end: number }> => {
    if (jsMode) {
      return [{ start: 0, end: text.length }];
    }
    const config = findConfigBlock(text);
    return [...(config ? [{ start: config.start, end: config.end }] : []), ...jsBlockSpans(text)];
  };

  // The JavaScript the dialect rules reach: js regions, and the `${…}` interpolations in the SQL.
  // Helpers build SQL there, in template literals.
  const jsCodeOf = (text: string): Array<{ start: number; end: number }> =>
    jsMode
      ? [{ start: 0, end: text.length }]
      : [
          ...jsBlockSpans(text).map((b) => ({
            start: text.indexOf("{", b.start) + 1,
            end: b.end - 1,
          })),
          ...interpolationSpans(blankSpans(text, configAndJsSpans(text))).map((t) => ({
            start: t.start + 2,
            end: t.end - 1,
          })),
        ];
  // Its comments, including the SQL comments inside its template literals.
  const jsCommentsOf = (text: string) =>
    jsCodeOf(text).flatMap((r) => jsCommentSpans(text, r.start, r.end));

  // Call rewrites go first, over the whole body: they need the arguments and can span lines,
  // neither of which the per-line rules below can do. Config keys are handled separately, so
  // the config block is excluded — but js regions are NOT, because shared helpers build SQL in
  // template literals and are otherwise invisible to the dialect pass entirely.
  if (dialectPass) {
    // Where the text rules may edit: SQL outside js regions and `${...}` interpolations — in both,
    // a backtick opens a template literal and a double quote a JS string. Built per text, since
    // every rule that runs moves the offsets.
    const sqlOffsetsOf = (text: string) => {
      const notSql = configAndJsSpans(text);
      const templates = interpolationSpans(blankSpans(text, notSql));
      return (off: number) =>
        !notSql.some((s) => off >= s.start && off < s.end) &&
        !templates.some((t) => off >= t.start && off < t.end);
    };

    // Triple-quoted strings before anything else reads the SQL: PostgreSQL has none, and every
    // rule after this one pairs quotes the PostgreSQL way.
    const tripleAt: number[] = [];
    source = convertTripleQuotedStrings(source, sqlOffsetsOf(source), (off) => tripleAt.push(off));
    for (const off of tripleAt) {
      findings.push({
        line: source.slice(0, off).split("\n").length,
        kind: "rewrite",
        note: TRIPLE_QUOTED_NOTE,
        class: classIdFor(TRIPLE_QUOTED_NOTE),
      });
    }

    const outsideConfig = (off: number) => {
      const s = jsMode ? null : findConfigBlock(source);
      return !s || off < s.start || off >= s.end;
    };
    const called = applyCallRules(source, outsideConfig, jsCommentsOf);
    if (called.text !== source) {
      source = called.text;
    }
    for (const a of called.applied) {
      findings.push({ line: a.line, kind: "rewrite", note: a.note, class: classIdFor(a.note) });
    }

    // Text rules additionally exclude js regions and `${...}` interpolations (sqlOffsetsOf).
    // Rewriting `${ref("x")}` to `${ref('x')}` happens to stay valid JavaScript, which is
    // precisely why it is worth excluding deliberately rather than relying on luck — a name
    // containing an apostrophe would not survive the same treatment.
    const textApplied: Array<{ line: number; note: string }> = [];
    source = applyTextRules(source, sqlOffsetsOf, textApplied);
    for (const a of textApplied) {
      findings.push({
        line: a.line,
        kind: "rewrite",
        note: a.note,
        class: a.note.startsWith("NOT ENFORCED") ? "not-enforced" : classIdFor(a.note),
      });
    }
    span = jsMode ? null : findConfigBlock(source);
  }

  const lines = source.split("\n");
  const jsLines = jsMode ? new Set<number>() : jsBlockLines(source);

  // Each line with its comments blanked, for the per-line rules to match against: SQL comments in
  // the SQL, and JavaScript ones — plus the SQL comments inside its template literals — in js
  // regions and `${…}` interpolations, where the rules also reach SQL built in JavaScript.
  const codeLines = (() => {
    const comments = [
      ...tokenize(blankSpans(source, configAndJsSpans(source))).filter((t) => t.kind === "comment"),
      ...jsCommentsOf(source),
    ];
    const chars = source.split("");
    for (const c of comments) {
      for (let k = c.start; k < c.end; k++) {
        if (chars[k] !== "\n") {
          chars[k] = " ";
        }
      }
    }
    return chars.join("").split("\n");
  })();

  // What is left of BigQuery after the rewrites, by line. Run on the converted text, so a
  // construct the rules above already turned into PostgreSQL is not reported again.
  const residue = new Map<number, ResidueSite[]>();
  if (dialectPass) {
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source[i] === "\n") {
        lineStarts.push(i + 1);
      }
    }
    // The SQL, then the SQL built in JavaScript: every template literal there, read the way a
    // .sqlx body is read. Those lines get report entries; markers only where the line is safe.
    const sites = jsMode ? [] : detectResidue(blankSpans(source, configAndJsSpans(source)));
    for (const r of jsCodeOf(source)) {
      for (const t of jsTemplateSql(source, r.start, r.end)) {
        sites.push(
          ...detectResidue(t.sql, true).map((x) => ({ ...x, offset: x.offset + t.start })),
        );
      }
    }
    for (const site of sites) {
      let line = lineStarts.length - 1;
      while (lineStarts[line] > site.offset) {
        line--;
      }
      residue.set(line, [...(residue.get(line) ?? []), site]);
    }
  }
  if (!jsMode) {
    // A line that STARTS inside a `${…}` interpolation (`${xs.map(x => \`…\`)}` spanning lines)
    // or a multi-line literal has no safe place for a marker either: above it is still inside the
    // JavaScript template or the string, where an inserted comment changes or breaks the code.
    const sql = blankSpans(source, configAndJsSpans(source));
    const spans = [
      ...interpolationSpans(sql),
      ...tokenize(sql).filter((t) => t.kind === "string" || t.kind === "quoted-ident"),
    ];
    let lineStart = 0;
    lines.forEach((line, i) => {
      if (spans.some((s) => lineStart > s.start && lineStart < s.end)) {
        jsLines.add(i);
      }
      lineStart += line.length + 1;
    });
  }

  let configStartLine = -1;
  let configEndLine = -1;
  if (span) {
    configStartLine = source.slice(0, span.start).split("\n").length - 1;
    configEndLine = source.slice(0, span.end).split("\n").length - 1;
  }

  const out: string[] = [];
  let commentingConfigBlockDepth = 0; // >0 while commenting out a multi-line bigquery: { ... }
  let swallowLeadingComma = false; // after a commented block: absorb an orphaned separator comma

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const inConfig = i >= configStartLine && i <= configEndLine && configStartLine >= 0;
    // Inside sqlx js{} blocks and .js files, inserted lines can land inside template literals
    // and break the JS — so those regions get rewrites + report findings but NO inline markers.
    const markersSafe = !jsMode && !jsLines.has(i);
    const marker = (note: string) =>
      inConfig ? `// SQLANVIL-MIGRATE: ${note}` : `-- SQLANVIL-MIGRATE: ${note}`;
    const lineNo = i + 1;
    const notesForLine: string[] = [];
    let code = codeLines[i];

    // Global rename rules apply everywhere, comments included (plain token replacement —
    // string-safe).
    for (const rule of GLOBAL_RULES) {
      const r = replaceAligned(line, code, rule.pattern, rule.replacement!, false);
      if (r.hits > 0) {
        ({ line, code } = r);
        findings.push({ line: lineNo, kind: "rewrite", note: rule.note });
      }
    }

    // Orphaned separator comma left when the preceding config entry was commented out.
    if (swallowLeadingComma) {
      swallowLeadingComma = false;
      if (/^\s*,\s*$/.test(line)) {
        out.push(`// ${line}`);
        continue;
      }
      if (/^\s*,/.test(line)) {
        line = line.replace(/,/, " ");
      }
    }

    // Postgres-inapplicable config keys: comment the key (and its {...} block) out.
    if (dialectPass && inConfig && commentingConfigBlockDepth === 0) {
      const m = CONFIG_BQ_KEYS.exec(line);
      if (m) {
        const note = `BigQuery-only setting — not applicable on Postgres (partitioning/clustering → postgres: {}; project qualifiers drop)`;
        findings.push({ line: lineNo, kind: "flag", note });
        out.push(marker(note));
        const opens = (line.match(/\{/g) || []).length;
        const closes = (line.match(/\}/g) || []).length;
        commentingConfigBlockDepth = Math.max(0, opens - closes);
        if (commentingConfigBlockDepth === 0) {
          swallowLeadingComma = !/,\s*$/.test(line) ? true : false;
        }
        out.push(`// ${line}`);
        continue;
      }
    } else if (commentingConfigBlockDepth > 0) {
      const opens = (line.match(/\{/g) || []).length;
      const closes = (line.match(/\}/g) || []).length;
      commentingConfigBlockDepth = Math.max(0, commentingConfigBlockDepth + opens - closes);
      if (commentingConfigBlockDepth === 0 && !/,\s*$/.test(line)) {
        swallowLeadingComma = true;
      }
      out.push(`// ${line}`);
      continue;
    }

    // SQL rules (SQL bodies + js regions; config lines only get the config handling above).
    if (dialectPass && (!inConfig || jsMode)) {
      // Matched against the code only: a commented-out QUALIFY is not BigQuery left to port.
      for (const rule of SQL_RULES) {
        rule.pattern.lastIndex = 0;
        if (!rule.pattern.test(code)) {
          continue;
        }
        const cls = rule.id ?? classIdFor(rule.note);
        if (rule.replacement !== undefined) {
          ({ line, code } = replaceAligned(line, code, rule.pattern, rule.replacement, true));
          findings.push({ line: lineNo, kind: "rewrite", note: rule.note, class: cls });
          if (markersSafe) {
            notesForLine.push(rule.note);
          }
        } else {
          findings.push({ line: lineNo, kind: "flag", note: rule.note, class: cls });
          if (markersSafe) {
            notesForLine.push(rule.note);
          }
        }
      }
    }

    for (const site of residue.get(i) ?? []) {
      findings.push({ line: lineNo, kind: "flag", note: site.note, class: site.class });
      if (markersSafe) {
        notesForLine.push(site.note);
      }
    }

    for (const note of new Set(notesForLine)) {
      out.push(marker(note));
    }
    out.push(line);
  }

  let content = out.join("\n");
  // .js files (and only they) get one safe top-of-file summary block instead of inline markers.
  if (jsMode && findings.length > 0) {
    const noted = findings.slice(0, 12).map((f) => ` *   L${f.line}: ${f.note}`);
    const more =
      findings.length > 12
        ? [` *   …and ${findings.length - 12} more (see migration-report.json)`]
        : [];
    content =
      [
        "/* SQLANVIL-MIGRATE — findings in this file (inline markers are unsafe in JS templates):",
        ...noted,
        ...more,
        " */",
      ].join("\n") +
      "\n" +
      content;
  }

  return { content, findings };
}

// ---------------------------------------------------------------------------------------------
// The converter
// ---------------------------------------------------------------------------------------------

interface SourceProjectConfig {
  defaultProject: string | null;
  defaultLocation: string | null;
  defaultDataset: string;
  defaultAssertionDataset: string | null;
  vars: Record<string, string> | null;
  raw: Record<string, unknown>;
}

function readSourceConfig(srcDir: string): SourceProjectConfig {
  const wsPath = path.join(srcDir, "workflow_settings.yaml");
  const djPath = path.join(srcDir, "dataform.json");
  let raw: Record<string, unknown>;
  if (fs.existsSync(wsPath)) {
    raw = (loadYaml(fs.readFileSync(wsPath, "utf8")) as Record<string, unknown>) || {};
  } else if (fs.existsSync(djPath)) {
    raw = JSON.parse(fs.readFileSync(djPath, "utf8"));
  } else {
    throw new Error(
      `${srcDir} does not look like a Dataform project (no workflow_settings.yaml or dataform.json).`,
    );
  }
  const s = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : null);
  return {
    defaultProject: s("defaultProject") ?? s("defaultDatabase"),
    defaultLocation: s("defaultLocation"),
    defaultDataset: s("defaultDataset") ?? s("defaultSchema") ?? "dataform",
    defaultAssertionDataset: s("defaultAssertionDataset") ?? s("assertionSchema"),
    vars: (raw.vars as Record<string, string>) ?? null,
    raw,
  };
}

export async function migrateDataform(opts: MigrateDataformOptions): Promise<MigrationReport> {
  const srcDir = path.resolve(opts.srcDir);
  const outDir = path.resolve(opts.outDir);
  if (containsPath(srcDir, outDir)) {
    throw new Error("The output directory must not be inside the source project.");
  }
  if (containsPath(outDir, srcDir)) {
    throw new Error("The source project must not be inside the output directory.");
  }
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    throw new Error(`Output directory ${outDir} is not empty.`);
  }

  const targetWarehouse = opts.targetWarehouse ?? "supabase";
  const isBigQueryTarget = targetWarehouse === "bigquery";

  const sourceConfig = readSourceConfig(srcDir);
  const writer = new OutWriter(outDir);
  skippedForSafety = new Set<string>();
  const files = walkFiles(srcDir);

  const report: MigrationReport = {
    targetWarehouse,
    generator: `sqlanvil migrate-dataform ${sqlanvilVersion}`,
    sourceDir: srcDir,
    sourceConfig: sourceConfig.raw,
    inventory: { sqlxFiles: 0, jsFiles: 0, byType: {} },
    connections: [],
    overlappingSchemas: [],
    files: [],
    skippedForSafety: [],
    warnings: [],
    todo: [],
    applied: [],
  };

  // ---- Pass 1: inventory + classification (static scan of literal configs) ----------------
  interface SqlxInfo {
    rel: string;
    source: string;
    parsed: ParsedSqlxConfig;
  }
  const sqlxFiles: SqlxInfo[] = [];
  for (const rel of files) {
    if (!rel.endsWith(".sqlx")) {
      continue;
    }
    const source = fs.readFileSync(path.join(srcDir, rel), "utf8");
    const span = findConfigBlock(source);
    const parsed = span
      ? parseSqlxConfig(span.body)
      : { type: null, schema: null, database: null, name: null, description: null };
    sqlxFiles.push({ rel, source, parsed });
    report.inventory.sqlxFiles++;
    const t = parsed.type ?? "(none)";
    report.inventory.byType[t] = (report.inventory.byType[t] ?? 0) + 1;
  }

  const resolveDatabase = (db: string | null) =>
    !db || db === "<defaultDatabase>" ? (sourceConfig.defaultProject ?? "UNKNOWN_PROJECT") : db;

  // Source schemas (declarations) vs target schemas (materializing actions). Connections
  // only exist when MOVING warehouse — a bigquery target reads its declarations natively.
  const declarationSchemas = new Set<string>();
  const targetSchemas = new Set<string>();
  const connectionMap = new Map<string, SourceConnection>();
  // Every declaration's CONCRETE introspect command — aggregated into a ready-to-run
  // scripts/introspect_all.sh (the report used to show only per-connection templates,
  // which real users understandably tried to execute; found in the acuantia migrate test).
  const introspectCommands: string[] = [];
  for (const f of isBigQueryTarget ? [] : sqlxFiles) {
    if (f.parsed.type === "declaration") {
      const dataset = f.parsed.schema ?? sourceConfig.defaultDataset;
      const project = resolveDatabase(f.parsed.database);
      declarationSchemas.add(dataset);
      const name = connectionNameFor(project);
      const tableName = f.parsed.name ?? path.basename(f.rel, ".sqlx");
      introspectCommands.push(
        `sqlanvil introspect ${name} ${JSON.stringify(`${dataset}.${tableName}`)} --output ${JSON.stringify(f.rel)}`,
      );
      const existing = connectionMap.get(name);
      if (existing) {
        existing.declarationCount++;
        if (!existing.datasets.includes(dataset)) {
          existing.datasets.push(dataset);
        }
      } else {
        connectionMap.set(name, {
          name,
          project,
          datasets: [dataset],
          declarationCount: 1,
          introspectExample: `sqlanvil introspect ${name} <dataset>.<table> --output <declaration.sqlx>`,
        });
      }
    } else if (f.parsed.type) {
      targetSchemas.add(f.parsed.schema ?? sourceConfig.defaultDataset);
    }
  }
  report.connections = [...connectionMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  report.overlappingSchemas = [...declarationSchemas].filter((s) => targetSchemas.has(s)).sort();

  // ---- Pass 2: write the converted tree ----------------------------------------------------
  for (const rel of files) {
    const abs = path.join(srcDir, rel);

    if (rel === "workflow_settings.yaml" || rel === "dataform.json") {
      continue; // replaced below
    }

    if (rel.endsWith(".sqlx")) {
      const info = sqlxFiles.find((f) => f.rel === rel)!;
      if (isBigQueryTarget) {
        // Same-warehouse conversion: declarations AND targets pass through untouched apart
        // from the compile-global rename (dataform.projectConfig → sqlanvil.projectConfig).
        const { content, findings } = convertTarget(info.source, false, "none");
        writer.write(rel, content);
        report.files.push({
          file: rel,
          action: info.parsed.type === "declaration" ? "declaration" : "target",
          type: info.parsed.type ?? "(none)",
          status: findings.length === 0 ? "clean" : "rewritten",
          findings,
        });
        continue;
      }
      if (info.parsed.type === "declaration") {
        const dataset = info.parsed.schema ?? sourceConfig.defaultDataset;
        const project = resolveDatabase(info.parsed.database);
        const connection = connectionNameFor(project);
        const { content, findings } = convertDeclaration(
          info.source,
          info.parsed,
          connection,
          dataset,
          rel,
        );
        writer.write(rel, content);
        report.files.push({
          file: rel,
          action: "declaration",
          type: "declaration",
          status: "rewritten",
          findings,
          connection,
        });
      } else {
        const { content, findings } = convertTarget(info.source, false);
        writer.write(rel, content);
        report.files.push({
          file: rel,
          action: "target",
          type: info.parsed.type ?? "(none)",
          status:
            findings.length === 0
              ? "clean"
              : findings.some((f) => f.kind === "flag")
                ? "flagged"
                : "rewritten",
          findings,
        });
      }
      continue;
    }

    if (rel.endsWith(".js") && (rel.startsWith("definitions/") || rel.startsWith("includes/"))) {
      report.inventory.jsFiles++;
      const source = fs.readFileSync(abs, "utf8");
      const { content, findings } = convertTarget(
        source,
        true,
        isBigQueryTarget ? "none" : "postgres",
      );
      writer.write(rel, content);
      const isIncludes = rel.startsWith("includes/");
      if (isIncludes && findings.length > 0 && !isBigQueryTarget) {
        report.warnings.push(
          `includes helper ${rel} emits BigQuery-flavored SQL — review its ${findings.length} finding(s)`,
        );
      }
      report.files.push({
        file: rel,
        action: isIncludes ? "includes" : "target",
        type: "js",
        status:
          findings.length === 0
            ? "clean"
            : findings.some((f) => f.kind === "flag")
              ? "flagged"
              : "rewritten",
        findings,
      });
      continue;
    }

    // Everything else: byte-for-byte copy.
    writer.write(rel, fs.readFileSync(abs));
    report.files.push({ file: rel, action: "copied", status: "clean", findings: [] });
  }

  // ---- workflow_settings.yaml ---------------------------------------------------------------
  // bigquery target: same warehouse, so project/location carry through and dataset ids keep
  // their case (BigQuery datasets are case-sensitive; the lowercase fold is a PG-ism). The
  // `warehouse:` key is omitted — BigQuery is core's implicit default, matching `init`.
  const settings: Record<string, unknown> = isBigQueryTarget
    ? {
        ...(sourceConfig.defaultProject ? { defaultProject: sourceConfig.defaultProject } : {}),
        ...(sourceConfig.defaultLocation ? { defaultLocation: sourceConfig.defaultLocation } : {}),
        defaultDataset: sourceConfig.defaultDataset,
        defaultAssertionDataset: sourceConfig.defaultAssertionDataset ?? "sqlanvil_assertions",
        sqlanvilCoreVersion: opts.coreVersion ?? sqlanvilVersion,
      }
    : {
        warehouse: targetWarehouse,
        defaultDataset: sourceConfig.defaultDataset.toLowerCase(),
        defaultAssertionDataset: (
          sourceConfig.defaultAssertionDataset ?? "sqlanvil_assertions"
        ).toLowerCase(),
        sqlanvilCoreVersion: opts.coreVersion ?? sqlanvilVersion,
      };
  if (sourceConfig.vars) {
    settings.vars = sourceConfig.vars;
  }
  if (isBigQueryTarget) {
    // A ready-made TEST environment so the first real runs can't touch production datasets:
    // `sqlanvil run . --environment test` writes to `<dataset>_test`. Landing tests in a
    // separate GCP project instead is one field away (environments.test.defaultDatabase).
    settings.environments = { test: { schemaSuffix: "test" } };
  }
  if (report.connections.length > 0) {
    settings.connections = Object.fromEntries(
      report.connections.map((c) => [
        c.name,
        {
          platform: "bigquery",
          project: c.project,
          billingProject: sourceConfig.defaultProject ?? "REPLACE_WITH_YOUR_GCP_PROJECT",
          mode: "runner-extract",
        },
      ]),
    );
  }
  writer.write("workflow_settings.yaml", dumpYaml(settings));

  if (!isBigQueryTarget && introspectCommands.length > 0) {
    // Ready-to-run columnTypes scaffolding: one concrete command per declaration. Run on a
    // machine with BigQuery read access (gcloud ADC), then commit what it writes.
    writer.write(
      "scripts/introspect_all.sh",
      `#!/bin/sh\n` +
        `# Generated by sqlanvil migrate-dataform: scaffold columnTypes for every converted\n` +
        `# declaration (${introspectCommands.length} commands). Requires BigQuery read access\n` +
        `# (gcloud auth application-default login). Re-runnable; then commit the changes.\n` +
        `# Failures (e.g. stale declarations for dropped tables) are collected and\n` +
        `# summarized at the end instead of aborting the run.\n` +
        `failures=0\n` +
        `failed=""\n` +
        `run() {\n` +
        `  "$@" || {\n` +
        `    failures=$((failures + 1))\n` +
        `    failed="\${failed}\n  $*"\n` +
        `    printf 'FAILED: %s\\n' "$*" >&2\n` +
        `  }\n` +
        `}\n` +
        introspectCommands.map((c) => `run ${c}`).join("\n") +
        `\n` +
        `if [ "$failures" -gt 0 ]; then\n` +
        `  printf '\\n%s introspect command(s) failed:%s\\n' "$failures" "$failed" >&2\n` +
        `  printf 'Likely stale declarations (table dropped/renamed) - verify and remove them.\\n' >&2\n` +
        `  exit 1\n` +
        `fi\n` +
        `printf '\\nAll introspect commands succeeded.\\n'\n`,
    );
    report.files.push({
      file: "scripts/introspect_all.sh",
      action: "generated",
      status: "clean",
      findings: [],
    });
  }

  if (isBigQueryTarget && sourceConfig.defaultProject) {
    // Local runs authenticate the Dataform way: gcloud Application Default Credentials. The
    // ADC-mode credentials file holds NO secrets — just project + location — so generating it
    // is safe (source credentials are still never copied) and makes the converted project
    // immediately runnable for anyone with `gcloud auth application-default login`.
    const adcCredentials: Record<string, string> = { projectId: sourceConfig.defaultProject };
    if (sourceConfig.defaultLocation) {
      adcCredentials.location = sourceConfig.defaultLocation;
    }
    writer.write(".df-credentials.json", `${JSON.stringify(adcCredentials, null, 2)}\n`);
    report.files.push({
      file: ".df-credentials.json",
      action: "generated",
      status: "clean",
      findings: [],
    });
    // The generated file must never be committed — extend (or create) the repo's .gitignore.
    const gitignorePath = path.join(outDir, ".gitignore");
    const existingGitignore = fs.existsSync(gitignorePath)
      ? fs.readFileSync(gitignorePath, "utf8")
      : "";
    if (!existingGitignore.includes(".df-credentials")) {
      const separator = existingGitignore === "" || existingGitignore.endsWith("\n") ? "" : "\n";
      fs.writeFileSync(gitignorePath, `${existingGitignore}${separator}.df-credentials*.json\n`);
      report.files.push({
        file: ".gitignore",
        action: existingGitignore === "" ? "generated" : "updated",
        status: "clean",
        findings: [],
      });
    }
  }

  // Repo-scoped agent guidance for the CONVERTED project (with the converted-project
  // addendum pointing at the migration report). If the source shipped its own AGENTS.md /
  // CLAUDE.md, the walk copied it — keep the user's file and just note it.
  if (!fs.existsSync(path.join(outDir, "AGENTS.md"))) {
    writer.write(
      "AGENTS.md",
      agentsMdContents({
        warehouse: targetWarehouse,
        defaultDataset: settings.defaultDataset as string,
        version: opts.coreVersion ?? sqlanvilVersion,
        converted: true,
      }),
    );
    report.files.push({ file: "AGENTS.md", action: "generated", status: "clean", findings: [] });
  } else {
    report.warnings.push(
      "Source AGENTS.md copied as-is — its guidance targets Dataform; consider replacing it with the sqlanvil version (`sqlanvil init --bare` in an empty dir generates one).",
    );
  }
  if (!fs.existsSync(path.join(outDir, "CLAUDE.md"))) {
    writer.write("CLAUDE.md", claudeMdBridgeContents());
    report.files.push({ file: "CLAUDE.md", action: "generated", status: "clean", findings: [] });
  }

  report.skippedForSafety = [...skippedForSafety].sort();
  if (skippedForSafety.size > 0) {
    report.warnings.push(
      `Skipped ${skippedForSafety.size} file(s)/dir(s) for safety (credentials, build artifacts, VCS) — see skippedForSafety`,
    );
  }

  buildTriage(report);
  // After buildTriage: it rebuilds report.todo from the findings, so an entry pushed before
  // it would be discarded.
  analyseStructArrays(report, outDir);

  writer.write("migration-report.json", JSON.stringify(report, null, 2));
  writer.write("migration-report.md", renderReportMd(report));
  return report;
}

// ---------------------------------------------------------------------------------------------
// Report rendering
// ---------------------------------------------------------------------------------------------

export function renderReportMd(r: MigrationReport): string {
  const targets = r.files.filter((f) => f.action === "target");
  const flagged = targets.filter((f) => f.status === "flagged");
  const rewritten = targets.filter((f) => f.status === "rewritten");
  const clean = targets.filter((f) => f.status === "clean");
  const declarations = r.files.filter((f) => f.action === "declaration");

  const lines: string[] = [];
  lines.push(`# Dataform → SQLAnvil migration report`);
  lines.push("");
  lines.push(`Generated by ${r.generator} from \`${r.sourceDir}\` (source untouched).`);
  lines.push("");
  lines.push(`## Inventory`);
  lines.push("");
  lines.push(`- ${r.inventory.sqlxFiles} .sqlx, ${r.inventory.jsFiles} .js`);
  for (const [t, n] of Object.entries(r.inventory.byType).sort((a, b) => b[1] - a[1])) {
    lines.push(`  - ${t}: ${n}`);
  }
  lines.push("");
  if (r.targetWarehouse === "bigquery") {
    lines.push(`## Same-warehouse conversion (BigQuery → BigQuery)`);
    lines.push("");
    lines.push(
      `This is a tooling swap: the project keeps running on the SAME BigQuery warehouse. SQL ` +
        `bodies, \`bigquery: {}\` config blocks, and declarations passed through untouched; ` +
        `only the compile global was renamed (\`dataform.projectConfig\` → ` +
        `\`sqlanvil.projectConfig\`) and the settings file converted.`,
    );
  } else {
    lines.push(`## Source connections (${r.connections.length})`);
    lines.push("");
    lines.push(
      `Declarations keep reading BigQuery through named \`connections:\` in workflow_settings.yaml ` +
        `(mode: runner-extract — no Vault, no wrappers). Each declaration needs \`columnTypes\` ` +
        `before it can extract. **Every concrete command is in the generated ` +
        `\`scripts/introspect_all.sh\`** — run it on a machine with BigQuery read access ` +
        `(\`gcloud auth application-default login\`), then commit what it writes:`,
    );
    lines.push("");
    lines.push("```sh");
    lines.push(
      "sh scripts/introspect_all.sh && git add -A && git commit -m 'columnTypes' && git push",
    );
    lines.push("```");
    lines.push("");
    for (const c of r.connections) {
      lines.push(
        `- **${c.name}** — project \`${c.project}\`, ${c.declarationCount} declaration(s) across ` +
          `${c.datasets.length} dataset(s): ${c.datasets
            .slice(0, 8)
            .map((d) => `\`${d}\``)
            .join(", ")}` +
          (c.datasets.length > 8 ? ", …" : ""),
      );
      lines.push(`  - \`${c.introspectExample}\``);
    }
    if (r.overlappingSchemas.length > 0) {
      lines.push("");
      lines.push(`## ⚠ Schemas that are BOTH source and target`);
      lines.push("");
      lines.push(
        `These schemas have declarations AND materializing actions: ${r.overlappingSchemas
          .map((s) => `\`${s}\``)
          .join(", ")}. ` +
          `Their declared tables are probably produced by this pipeline (or a sibling) — once those ` +
          `producers move to Postgres, convert the declarations to plain local declarations instead ` +
          `of BigQuery connections.`,
      );
    }
  }
  // ---- The handover: what is left, grouped by construct, worst first ----------------------
  if (r.todo.length) {
    const needing = r.todo.filter((t) => t.owner === "needs-decision");
    const mechanical = r.todo.filter((t) => t.owner === "mechanical");
    lines.push("");
    lines.push(`## What is left to do`);
    lines.push("");
    lines.push(
      `${r.todo.reduce((n, t) => n + t.count, 0)} site(s) across ${r.todo.length} construct(s). ` +
        `Work them largest-first within each section — the ordering below already does that.`,
    );
    lines.push("");
    lines.push(
      `**${mechanical.reduce((n, t) => n + t.count, 0)} site(s) are mechanical** — one correct ` +
        `answer, no judgement needed. **${needing.reduce((n, t) => n + t.count, 0)} site(s) need a ` +
        `decision** that cannot be read off the SQL: whether a feature is still wanted, what a ` +
        `structure should become, whether a behaviour was deliberate.`,
    );

    const severityLabel: { [k in FindingSeverity]: string } = {
      "changes-meaning": "⚠ runs, but may return DIFFERENT RESULTS",
      "fails-at-run": "fails when the action runs",
      "blocks-compile": "fails to compile",
    };
    const section = (title: string, items: TodoClass[], preamble: string) => {
      if (!items.length) {
        return;
      }
      lines.push("");
      lines.push(`### ${title}`);
      lines.push("");
      lines.push(preamble);
      for (const t of items) {
        lines.push("");
        lines.push(`- [ ] **${t.title}** — ${t.count} site(s) · ${severityLabel[t.severity]}`);
        if (t.postgres) {
          lines.push(`      - PostgreSQL: ${t.postgres}`);
        }
        if (t.why) {
          lines.push(`      - ${t.why}`);
        }
        const shown = t.locations.slice(0, 8);
        for (const l of shown) {
          lines.push(`      - \`${l.file}\` L${l.lines.slice(0, 6).join(", L")}`);
        }
        if (t.locations.length > shown.length) {
          lines.push(`      - …and ${t.locations.length - shown.length} more file(s)`);
        }
        for (const s of t.sql ?? []) {
          lines.push("");
          lines.push(`      \`${s.file}\` L${s.line} — ${s.note}`);
          lines.push("");
          lines.push("      ```sql");
          for (const l of s.sql.split("\n")) {
            lines.push(`      ${l}`);
          }
          lines.push("      ```");
        }
      }
    };
    section(
      "Needs a decision",
      needing,
      "Start here — these gate the rest, and each is a question for whoever owns the data, not " +
        "something to work out from the code.",
    );
    section(
      "Mechanical",
      mechanical,
      "These have one correct answer and can be worked through without further input.",
    );
  }

  if (r.applied.length) {
    lines.push("");
    lines.push(`## Rewrites applied automatically`);
    lines.push("");
    lines.push(
      `Listed so they can be reviewed rather than trusted — a converted project is worth reading ` +
        `before it is run.`,
    );
    lines.push("");
    for (const a of r.applied) {
      lines.push(`- ${a.title} — ${a.count}`);
    }
  }

  lines.push("");
  lines.push(`## Target files (${targets.length})`);
  lines.push("");
  lines.push(`- clean: ${clean.length}`);
  lines.push(`- rewritten (safe lexical changes only): ${rewritten.length}`);
  lines.push(
    `- **flagged (need dialect review): ${flagged.length}** — every location is marked ` +
      `inline with \`SQLANVIL-MIGRATE:\``,
  );
  lines.push("");
  for (const f of flagged) {
    lines.push(`- \`${f.file}\` (${f.type})`);
    for (const finding of f.findings.filter((x) => x.kind === "flag").slice(0, 6)) {
      lines.push(`  - L${finding.line}: ${finding.note}`);
    }
    const more = f.findings.filter((x) => x.kind === "flag").length - 6;
    if (more > 0) {
      lines.push(`  - …and ${more} more (see migration-report.json)`);
    }
  }
  lines.push("");
  lines.push(`## Declarations (${declarations.length})`);
  lines.push("");
  lines.push(
    r.targetWarehouse === "bigquery"
      ? `Declarations are unchanged — the sources are native to the warehouse.`
      : `Every declaration was rewritten to ride its connection. The BigQuery data does not move.`,
  );
  if (r.warnings.length > 0) {
    lines.push("");
    lines.push(`## Warnings`);
    lines.push("");
    for (const w of r.warnings) {
      lines.push(`- ${w}`);
    }
  }
  lines.push("");
  lines.push(`## Finish the migration`);
  lines.push("");
  if (r.targetWarehouse === "bigquery") {
    lines.push(`1. \`sqlanvil compile\` — should already succeed.`);
    lines.push(
      `2. Authenticate the same way Dataform runs locally: \`gcloud auth application-default ` +
        `login\` (ADC). A secretless \`.df-credentials.json\` (project + location only) was ` +
        `generated for you — nothing else is needed. Service-account keys and keyless ` +
        `\`accessToken\` auth are supported for CI (see the BigQuery guide).`,
    );
    lines.push(
      `3. \`sqlanvil validate\` — read-only: dry-runs every model against BigQuery without ` +
        `executing; all-PASS means the swap is complete.`,
    );
    lines.push(
      `4. First real run in the scaffolded TEST environment — \`sqlanvil run . --environment ` +
        `test\` writes to \`<dataset>_test\` datasets, leaving production untouched. To land ` +
        `tests in a separate GCP project instead, set \`environments.test.defaultDatabase\` in ` +
        `workflow_settings.yaml. Once verified: \`sqlanvil run .\`.`,
    );
    lines.push(
      `5. Compare \`sqlanvil compile\` output with \`dataform compile\` on the source for a ` +
        `sample of actions — they should match apart from the compile-global rename.`,
    );
  } else {
    lines.push(`1. \`sqlanvil compile\` — should already succeed.`);
    lines.push(
      `2. Scaffold \`columnTypes\`: \`sh scripts/introspect_all.sh\` (every declaration's ` +
        `concrete command, generated), then commit what it writes.`,
    );
    lines.push(
      `3. \`sqlanvil validate\` against your Postgres/Supabase warehouse — PASS/FAILURE/BLOCKED per ` +
        `model is the migration to-do list. Work the flagged files until validate is green.`,
    );
    lines.push(
      `4. This report is machine-readable (migration-report.json) — pointing an AI agent at it plus ` +
        `the \`SQLANVIL-MIGRATE:\` markers is the fastest path through the dialect work.`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
